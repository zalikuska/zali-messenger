#!/usr/bin/env python3
"""Выкладка на VPS: сервер из CI-сборки и релизы клиентов — подписанным пакетом.

    python3 scripts/deploy.py keys                         # ключи выкладки и строки для VPS
    python3 scripts/deploy.py status
    python3 scripts/deploy.py server [--commit SHA | --run ID]   # CI-сборка (по умолчанию — origin/main)
    python3 scripts/deploy.py rollback 0.2b98-0123456789ab
    python3 scripts/deploy.py release --platform macos --version 0.2b100 --file ZaliMessenger-0.2b100.zip \\
        [--notes "…"] [--patch-notes docs/patchnotes/0.2b100.md] [--mandatory] [--critical]
    python3 scripts/deploy.py site [--commit SHA | --run ID | --file site.tar.gz --version V]
    python3 scripts/deploy.py auto [--commit SHA] [--dry-run DIR]   # то, что делает deploy.yml

Автовыкладка (с 2026-12-05, решение владельца): `.github/workflows/deploy.yml` после
успешных server.yml/build.yml на main зовёт `auto` — сервер, сайт msg.zalikus.org и релизы
macOS/Windows/Android, если версия коммита новее опубликованной. Патчноут релиза —
`docs/patchnotes/<версия>.md` (без него релиз уходит без описания).

Кто чему доверяет:
  * Сервер, клиенты и дерево сайта собирает GitHub Actions (server.yml, build.yml) и
    подписывает attestation'ом происхождения (Sigstore). Здесь проверяется, что артефакт —
    из этого репозитория, из этого workflow, с ветки main и нужного коммита; без
    attestation сборка не выкладывается (`--allow-unattested` — только для прогонов до неё).
  * Пакет (манифест с SHA-256 каждого файла, хост, срок 15 мин, одноразовый nonce)
    подписывается ключом выкладки `ops/keys/deploy-signing-ed25519`. Он, ключ подписи
    релизов и ключ доставки лежат ещё и в секретах окружения `production` GitHub (только
    ветка main) — ради автовыкладки. Цена: взлом GitHub-аккаунта или шага CI с доступом к
    этим секретам = подписанное обновление всем клиентам (скилл zali-ops-open-risks).
  * Отправка — SSH-ключом `ops/keys/deploy-ssh-ed25519` пользователя `deploy`, которому
    разрешена одна команда: приёмник `scripts/deploy/zali-receive-release`. Ключ доставки
    без ключа подписи бесполезен, и наоборот.
  * Релизы клиентов, как и раньше, подписываются офлайн-ключом разработчиков
    (`release_sign.py`); токен публикации не покидает сервер.

Настройки — `ops/deploy.env` (не в git): ZALI_DEPLOY_HOST (адрес VPS), ZALI_DEPLOY_TARGET
(`hostname` VPS, к нему привязан пакет), ZALI_DEPLOY_PUBLIC_URL (база ссылок на артефакты).
Отпечаток хоста — `ops/deploy_known_hosts`. `--out FILE` пишет пакет в файл вместо отправки.
"""
import argparse
import hashlib
import json
import os
import re
import secrets
import struct
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_sign  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
OPS = ROOT / "ops"
MAGIC = b"ZALIDEPLOY1\n"
FORMAT = "zali-deploy/1"
NAMESPACE = "zali-deploy@zalikus"
PRINCIPAL = "zali-deploy"
WORKFLOW = ".github/workflows/server.yml"
BUILD_WORKFLOW = ".github/workflows/build.yml"
MACOS_WORKFLOW = ".github/workflows/build-macos.yml"
ARTIFACT = "zali_server-linux-x86_64"
PLATFORM_EXT = {"macos": "zip", "windows": "exe", "android": "apk"}
PATCH_NOTES_DIR = ROOT / "docs" / "patchnotes"
SAFE_NAME = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$")


class Fail(Exception):
    pass


def run(cmd, **kw):
    kw.setdefault("check", True)
    kw.setdefault("text", True)
    kw.setdefault("capture_output", True)
    try:
        return subprocess.run(cmd, **kw)
    except subprocess.CalledProcessError as e:
        raise Fail(f"{' '.join(map(str, cmd[:3]))}…: {(e.stderr or e.stdout or '').strip()[:800]}")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_config():
    path = Path(os.environ.get("ZALI_DEPLOY_CONFIG", OPS / "deploy.env"))
    cfg = {
        "ZALI_DEPLOY_USER": "deploy",
        "ZALI_DEPLOY_SSH_KEY": str(OPS / "keys" / "deploy-ssh-ed25519"),
        "ZALI_DEPLOY_SIGN_KEY": str(OPS / "keys" / "deploy-signing-ed25519"),
        "ZALI_DEPLOY_KNOWN_HOSTS": str(OPS / "deploy_known_hosts"),
        "ZALI_RELEASE_SIGNING_KEY": str(release_sign.DEFAULT_KEY),
    }
    if path.is_file():
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                cfg[k.strip()] = v.strip().strip("\"'")
    cfg["_path"] = str(path)
    return cfg


def need(cfg, key):
    if not cfg.get(key):
        raise Fail(f"не задан {key} в {cfg['_path']}")
    return cfg[key]


# ---------------------------------------------------------------------------
# Пакет

def manifest(cfg, action, files=(), **extra):
    doc = {
        "format": FORMAT,
        "target": need(cfg, "ZALI_DEPLOY_TARGET"),
        "created": int(time.time()),
        "nonce": secrets.token_hex(16),
        "action": action,
        "files": [{"name": name, "size": path.stat().st_size, "sha256": sha256_file(path), "kind": kind}
                  for name, path, kind in files],
    }
    doc.update(extra)
    return doc


def sign(cfg, manifest_bytes):
    key = Path(need(cfg, "ZALI_DEPLOY_SIGN_KEY"))
    if not key.is_file():
        raise Fail(f"нет ключа подписи {key} — python3 scripts/deploy.py keys")
    with tempfile.TemporaryDirectory(prefix="zali-deploy-") as tmp:
        path = Path(tmp) / "manifest.json"
        path.write_bytes(manifest_bytes)
        run(["ssh-keygen", "-q", "-Y", "sign", "-f", str(key), "-n", NAMESPACE, str(path)])
        return (Path(tmp) / "manifest.json.sig").read_bytes()


def frames(cfg, doc, files):
    body = json.dumps(doc, ensure_ascii=False, sort_keys=True).encode()
    sig = sign(cfg, body)
    yield MAGIC + struct.pack(">I", len(body)) + body + struct.pack(">I", len(sig)) + sig
    for _, path, _ in files:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                yield chunk


def ssh_command(cfg):
    key = need(cfg, "ZALI_DEPLOY_SSH_KEY")
    known = need(cfg, "ZALI_DEPLOY_KNOWN_HOSTS")
    if not Path(key).is_file():
        raise Fail(f"нет SSH-ключа выкладки {key} — python3 scripts/deploy.py keys")
    if not Path(known).is_file():
        raise Fail(f"нет {known}: отпечаток хоста (ssh-keyscan, сверить с панелью хостера)")
    return ["ssh", "-T", "-F", "/dev/null", "-i", key, "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
            "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={known}",
            "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15",
            "-l", cfg["ZALI_DEPLOY_USER"], need(cfg, "ZALI_DEPLOY_HOST")]


def deliver(cfg, doc, files, out=None, capture=False):
    """Код возврата приёмника; с capture=True — ещё и его вывод (не печатается: в CI лог
    публичный, а status показывает пути и процессы хоста)."""
    summary = {k: doc[k] for k in ("action", "target") if k in doc}
    print(f"Пакет: {json.dumps(summary, ensure_ascii=False)}; файлов {len(files)}, "
          f"{sum(p.stat().st_size for _, p, _ in files) / 1048576:.1f} МБ", flush=True)
    if out:
        with open(out, "wb") as f:
            for chunk in frames(cfg, doc, files):
                f.write(chunk)
        print(f"Записан в {out}")
        return (0, "") if capture else 0
    # Передача с раннера GitHub на VPS уже не раз обрывалась на середине: ssh молчит, приёмник
    # ждёт данных без таймаута, и выкладка висела десятки минут. Следим за прогрессом записи и
    # при остановке рвём соединение и повторяем с новым nonce (обрезанный пакет приёмник
    # отвергает целиком, ничего не применив).
    last = None
    for attempt in range(1, SEND_ATTEMPTS + 1):
        try:
            return _send_once(cfg, doc, files, capture)
        except StalledUpload as e:
            last = e
            print(f"Передача оборвалась ({e}); попытка {attempt}/{SEND_ATTEMPTS}", flush=True)
            doc["nonce"] = secrets.token_hex(16)
            doc["created"] = int(time.time())
            time.sleep(5)
    raise Fail(f"передача не удалась за {SEND_ATTEMPTS} попытки: {last}")


SEND_ATTEMPTS = 3
STALL_SECONDS = 60       # ни одного принятого байта за это время — передача оборвана
RECEIVE_SECONDS = 900    # потолок на обработку пакета приёмником после передачи


class StalledUpload(Exception):
    pass


def _send_once(cfg, doc, files, capture):
    proc = subprocess.Popen(ssh_command(cfg), stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE if capture else None, text=False)
    progress = [time.monotonic()]
    sent = [0]
    done = threading.Event()

    def pump():
        try:
            for chunk in frames(cfg, doc, files):
                proc.stdin.write(chunk)
                proc.stdin.flush()
                sent[0] += len(chunk)
                progress[0] = time.monotonic()
            proc.stdin.close()
        except (BrokenPipeError, ValueError, OSError):
            pass
        finally:
            done.set()

    threading.Thread(target=pump, daemon=True).start()
    while not done.wait(5):
        if time.monotonic() - progress[0] > STALL_SECONDS:
            proc.kill()
            proc.wait()
            raise StalledUpload(f"{STALL_SECONDS} с без прогресса, отправлено {sent[0] / 1048576:.1f} МБ")
    # Всё отправлено — дальше работает приёмник (распаковка, рестарт сервиса и т.п.).
    try:
        if not capture:
            return proc.wait(timeout=RECEIVE_SECONDS)
        text = proc.stdout.read().decode(errors="replace")
        return proc.wait(timeout=RECEIVE_SECONDS), text
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        raise Fail(f"приёмник не ответил за {RECEIVE_SECONDS} с после передачи")


# ---------------------------------------------------------------------------
# CI-сборка сервера

def origin_repo():
    url = run(["git", "-C", str(ROOT), "remote", "get-url", "origin"]).stdout.strip()
    m = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?$", url)
    if not m:
        raise Fail(f"origin не на GitHub: {url}")
    return m.group(1)


def gh_json(*args):
    return json.loads(run(["gh", "api", *args]).stdout)


def origin_main_head():
    run(["git", "-C", str(ROOT), "fetch", "-q", "origin", "main"])
    return run(["git", "-C", str(ROOT), "rev-parse", "origin/main"]).stdout.strip()


def find_run(repo, run_id=None, commit=None, workflow=WORKFLOW):
    if run_id:
        data = gh_json(f"repos/{repo}/actions/runs/{int(run_id)}")
    else:
        commit = commit or origin_main_head()
        name = workflow.rsplit("/", 1)[-1]
        runs = gh_json(f"repos/{repo}/actions/workflows/{name}/runs?head_sha={commit}&status=success&per_page=5")
        candidates = [r for r in runs.get("workflow_runs", []) if r.get("event") in ("push", "workflow_dispatch")]
        if not candidates:
            raise Fail(f"нет успешного прогона {name} для {commit[:12]} — запушьте или запустите workflow")
        data = candidates[0]
    check_run(repo, data, workflow)
    return data


def check_run(repo, data, workflow):
    checks = {
        "workflow": data.get("path", "").split("@")[0] == workflow,
        "репозиторий": data.get("repository", {}).get("full_name") == repo
        and data.get("head_repository", {}).get("full_name") == repo,
        "ветка main": data.get("head_branch") == "main",
        "событие push/dispatch": data.get("event") in ("push", "workflow_dispatch"),
        "успех": data.get("conclusion") == "success",
    }
    bad = [k for k, ok in checks.items() if not ok]
    if bad:
        raise Fail(f"прогон {data.get('id')} не годится: {', '.join(bad)}")


def commit_version(commit):
    if run(["git", "-C", str(ROOT), "cat-file", "-e", f"{commit}^{{commit}}"], check=False).returncode:
        run(["git", "-C", str(ROOT), "fetch", "-q", "origin"])
    text = run(["git", "-C", str(ROOT), "show", f"{commit}:scripts/build_app.sh"]).stdout
    m = re.search(r'^APP_VERSION="?([0-9]+\.[0-9]+[abr][0-9]+)"?', text, re.M)
    if not m:
        raise Fail(f"не найден APP_VERSION в {commit[:12]}")
    return m.group(1)


def is_artifact_wrapper(path, name):
    """Zip-обёртка upload-artifact без `archive: false`. Артефакты macOS (.zip) и Android
    (.apk) — тоже zip, но у обёртки внутри ровно один файл с именем самого артефакта."""
    import zipfile
    with open(path, "rb") as f:
        if f.read(4) != b"PK\x03\x04":
            return False
    try:
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
    except zipfile.BadZipFile:
        return False
    return names == [name]


def download_artifact(repo, run_id, name, workdir):
    """Артефакт без zip-обёртки (`archive: false`): `gh run download` такие не распаковывает.
    Хеш сверяется с тем, что GitHub записал при загрузке артефакта (`digest`)."""
    listing = gh_json(f"repos/{repo}/actions/runs/{int(run_id)}/artifacts?per_page=100")
    found = [a for a in listing.get("artifacts", []) if a.get("name") == name and not a.get("expired")]
    if len(found) != 1:
        raise Fail(f"артефакт {name} в прогоне {run_id} не найден или истёк")
    art = found[0]
    path = workdir / name
    with open(path, "wb") as out:
        proc = subprocess.run(["gh", "api", f"repos/{repo}/actions/artifacts/{art['id']}/zip"], stdout=out,
                              stderr=subprocess.PIPE, text=False)
    if proc.returncode:
        raise Fail(f"не скачан {name}: {proc.stderr.decode(errors='replace')[:400]}")
    if is_artifact_wrapper(path, name):
        raise Fail(f"{name} пришёл zip-обёрткой GitHub — в workflow должен быть archive: false")
    expected = (art.get("digest") or "").removeprefix("sha256:")
    if not expected or sha256_file(path) != expected:
        raise Fail(f"{name}: SHA-256 не совпадает с digest артефакта на GitHub")
    return path


def ci_server_binary(repo, data, workdir, allow_unattested):
    binary = download_artifact(repo, data["id"], ARTIFACT, workdir)
    listed = download_artifact(repo, data["id"], f"{ARTIFACT}.sha256", workdir).read_text().split()[0]
    digest = sha256_file(binary)
    if digest != listed:
        raise Fail("SHA-256 артефакта не совпадает с .sha256 из того же прогона")
    if binary.read_bytes()[:4] != b"\x7fELF":
        raise Fail("артефакт — не ELF")
    verify_attestation(repo, binary, WORKFLOW, data, allow_unattested)
    return binary, digest


def verify_attestation(repo, path, workflow, data, allow_unattested):
    """Sigstore: файл собран этим workflow этого репозитория с main на нужном коммите."""
    attest = run(["gh", "attestation", "verify", str(path), "-R", repo,
                  "--signer-workflow", f"{repo}/{workflow}", "--source-ref", "refs/heads/main",
                  "--source-digest", data["head_sha"], "--deny-self-hosted-runners", "--format", "json"],
                 check=False)
    if attest.returncode == 0:
        print(f"Происхождение {path.name} подтверждено: {workflow} @ {data['head_sha'][:12]} (Sigstore)")
    elif allow_unattested:
        print(f"ВНИМАНИЕ: у {path.name} нет attestation — доверие только к метаданным прогона GitHub "
              f"(прогон {data['id']}, коммит {data['head_sha'][:12]})")
    else:
        raise Fail(f"attestation {path.name} не подтверждена: " + (attest.stderr or attest.stdout).strip()[:600]
                   + "\n(прогоны до появления attestation — только с --allow-unattested)")


# ---------------------------------------------------------------------------
# Команды

def cmd_keys(cfg, _args):
    for key, comment in ((cfg["ZALI_DEPLOY_SSH_KEY"], "zali-deploy-ssh"),
                         (cfg["ZALI_DEPLOY_SIGN_KEY"], "zali-deploy-signing")):
        path = Path(key)
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", str(path)])
            os.chmod(path, 0o600)
            print(f"Создан {path}")
    ssh_pub = Path(cfg["ZALI_DEPLOY_SSH_KEY"] + ".pub").read_text().strip()
    sign_pub = Path(cfg["ZALI_DEPLOY_SIGN_KEY"] + ".pub").read_text().strip()
    print("\n# /etc/zali-deploy/allowed_signers на VPS:")
    print(f'{PRINCIPAL} namespaces="{NAMESPACE}" {sign_pub}')
    print("\n# ~deploy/.ssh/authorized_keys на VPS:")
    print(f'restrict,command="sudo -n /usr/local/sbin/zali-receive-release" {ssh_pub}')
    return 0


def cmd_status(cfg, args):
    return deliver(cfg, manifest(cfg, "status"), [], args.out)


def cmd_rollback(cfg, args):
    return deliver(cfg, manifest(cfg, "rollback", rollback={"to": args.to}), [], args.out)


def cmd_server(cfg, args):
    with tempfile.TemporaryDirectory(prefix="zali-deploy-") as tmp:
        workdir = Path(tmp)
        if args.file:
            if not args.version:
                raise Fail("--file требует --version")
            print("ВНИМАНИЕ: локальный бинарник, не из CI — происхождение не проверяется")
            binary, commit, version, source = Path(args.file), args.commit or "", args.version, "local"
            if binary.read_bytes()[:4] != b"\x7fELF":
                raise Fail("файл — не ELF")
        else:
            repo = origin_repo()
            data = find_run(repo, args.run, args.commit)
            binary, _ = ci_server_binary(repo, data, workdir, args.allow_unattested)
            commit = data["head_sha"]
            version = args.version or commit_version(commit)
            source = f"ci-run {data['id']}"
        print(f"Сервер {version} @ {commit[:12] or '—'}, SHA-256 {sha256_file(binary)}")
        files = [("zali_server", binary, "server")]
        doc = manifest(cfg, "server", files, server={"version": version, "commit": commit, "source": source})
        return deliver(cfg, doc, files, args.out)


def cmd_release(cfg, args):
    artifact = Path(args.file)
    if not artifact.is_file() or not SAFE_NAME.match(artifact.name):
        raise Fail(f"артефакт {artifact} не найден или имя не из [A-Za-z0-9._-]")
    if args.version not in artifact.name:
        raise Fail("в имени артефакта должна быть версия (иначе GC и откат его не различат)")
    base = args.url_base or need(cfg, "ZALI_DEPLOY_PUBLIC_URL")
    url = f"{base.rstrip('/')}/releases/{artifact.name}"
    try:
        body, media = release_sign.signed_release(
            args.platform, args.version, url, file=str(artifact), notes=args.notes,
            patch_notes_path=args.patch_notes, mandatory=args.mandatory, critical=args.critical,
            key=cfg["ZALI_RELEASE_SIGNING_KEY"],
        )
    except release_sign.ReleaseError as e:
        raise Fail(str(e))
    files = [(artifact.name, artifact, "artifact")] + [(m.name, m, "media") for m in media]
    print(f"Релиз {args.platform} {args.version} → {url}"
          + (" [КРИТИЧЕСКИЙ]" if args.critical else " [обязательный]" if args.mandatory else ""))
    return deliver(cfg, manifest(cfg, "release", files, releases=[body]), files, args.out)


def site_package(cfg, archive, version, commit):
    if not archive.name.endswith(".tar.gz") or not SAFE_NAME.match(archive.name):
        raise Fail(f"{archive}: нужен tar.gz дерева dist/site с безопасным именем")
    files = [(archive.name, archive, "site")]
    return manifest(cfg, "site", files, site={"version": version, "commit": commit}), files


def cmd_site(cfg, args):
    """Сайт и веб-клиент msg.zalikus.org: tar.gz из CI (build.yml, job web) или локальный."""
    with tempfile.TemporaryDirectory(prefix="zali-deploy-") as tmp:
        if args.file:
            if not args.version:
                raise Fail("--file требует --version")
            print("ВНИМАНИЕ: локальное дерево сайта, не из CI — происхождение не проверяется")
            archive, version, commit = Path(args.file), args.version, args.commit or ""
        else:
            repo = origin_repo()
            data = find_run(repo, args.run, args.commit, BUILD_WORKFLOW)
            commit = data["head_sha"]
            version = args.version or commit_version(commit)
            archive = download_artifact(repo, data["id"], f"zali-site-{version}.tar.gz", Path(tmp))
            verify_attestation(repo, archive, BUILD_WORKFLOW, data, args.allow_unattested)
        doc, files = site_package(cfg, archive, version, commit)
        return deliver(cfg, doc, files, args.out)


# ---------------------------------------------------------------------------
# Автовыкладка после CI (.github/workflows/deploy.yml)

def parse_version(text):
    """Как compareVersions в web/src/interface/updates.js: major, minor, канал, сборка."""
    m = re.match(r"^(\d+)\.(\d+)([abr])(\d+)(?:\.(\d+))?$", str(text or "").strip(), re.I)
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), m.group(3).lower(), int(m.group(4)), int(m.group(5) or 0))


def published_version(cfg, platform):
    import urllib.error
    import urllib.request
    base = need(cfg, "ZALI_DEPLOY_PUBLIC_URL").rstrip("/")
    try:
        with urllib.request.urlopen(f"{base}/api/version?platform={platform}", timeout=20) as r:
            return json.loads(r.read().decode()).get("version") or None
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise Fail(f"/api/version?platform={platform}: HTTP {e.code}")
    except (urllib.error.URLError, ValueError) as e:
        raise Fail(f"/api/version?platform={platform}: {e}")


def runs_for_commit(repo, commit):
    """Последний push-прогон server.yml и build.yml на этом коммите; None — workflow не
    запускался (его пути не менялись). Незавершённые не ждём: их окончание само запустит
    deploy.yml ещё раз."""
    found = {}
    for workflow in (WORKFLOW, BUILD_WORKFLOW, MACOS_WORKFLOW):
        name = workflow.rsplit("/", 1)[-1]
        listing = gh_json(f"repos/{repo}/actions/workflows/{name}/runs?head_sha={commit}&per_page=10")
        runs = [r for r in listing.get("workflow_runs", [])
                if r.get("event") in ("push", "workflow_dispatch") and r.get("head_branch") == "main"]
        found[workflow] = max(runs, key=lambda r: r.get("id", 0), default=None)
    return found


def is_ancestor(older, newer):
    """older == newer или предок newer. Неизвестный коммит — не предок."""
    if not older or not newer:
        return False
    return run(["git", "-C", str(ROOT), "merge-base", "--is-ancestor", older, newer], check=False).returncode == 0


def artifact_names(repo, run_id):
    listing = gh_json(f"repos/{repo}/actions/runs/{int(run_id)}/artifacts?per_page=100")
    return {a.get("name") for a in listing.get("artifacts", []) if not a.get("expired")}


def status_field(text, prefix, field):
    for line in text.splitlines():
        if line.startswith(prefix):
            m = re.search(rf"\b{field}=(\S+)", line)
            return m.group(1) if m else ""
    return ""


def patch_notes_for(version):
    path = PATCH_NOTES_DIR / f"{version}.md"
    if not path.is_file():
        return None, ""
    first = next((line[2:].strip() for line in path.read_text(encoding="utf-8").splitlines()
                  if line.startswith(("- ", "* "))), "")
    return path, re.sub(r"\*\*(.+?)\*\*", r"\1", first)[:300]


def cmd_auto(cfg, args):
    """Всё, что собрал CI для коммита main, — на прод по порядку: сервер, сайт, релизы
    клиентов. deploy.yml зовёт это после КАЖДОГО из server.yml/build.yml, поэтому шаг,
    чей прогон ещё идёт, просто откладывается до следующего вызова, а сделанный —
    пропускается. Старый коммит не выкладывается поверх более нового (сверка по истории
    main); релиз платформы публикуется, только если версия коммита новее опубликованной."""
    repo = origin_repo()
    head = origin_main_head()
    commit = run(["git", "-C", str(ROOT), "rev-parse", args.commit or head]).stdout.strip()
    if not is_ancestor(commit, head):
        raise Fail(f"{commit[:12]} не в истории origin/main")
    version = commit_version(commit)
    print(f"Автовыкладка {version} @ {commit[:12]} (голова main {head[:12]})", flush=True)
    runs = runs_for_commit(repo, commit)
    outdir = Path(args.dry_run) if args.dry_run else None
    if outdir:
        outdir.mkdir(parents=True, exist_ok=True)
        print(f"ПРОБНЫЙ ПРОГОН: пакеты пишутся в {outdir}, на сервер уходит только status")
    out = (lambda name: str(outdir / name)) if outdir else (lambda name: None)
    rc, status = deliver(cfg, manifest(cfg, "status"), [], capture=True)
    if rc:
        raise Fail("приёмник не ответил на status: " + status.strip()[-300:])
    print(f"На проде: сервер {status_field(status, 'Текущая сборка:', 'версия') or '?'} "
          f"({status_field(status, 'Текущая сборка:', 'commit')[:12] or '—'}), "
          f"сайт {status_field(status, 'Сайт:', 'версия') or '?'} "
          f"({status_field(status, 'Сайт:', 'commit')[:12] or '—'})", flush=True)

    with tempfile.TemporaryDirectory(prefix="zali-deploy-") as tmp:
        workdir = Path(tmp)
        server_run = runs[WORKFLOW]
        if server_run:
            if server_run.get("status") != "completed":
                print(f"Сборка сервера {server_run['id']} ещё идёт — выложу всё после неё")
                return 0
            if server_run.get("conclusion") != "success":
                raise Fail(f"сборка сервера {server_run['id']}: {server_run.get('conclusion')} — ничего не выкладываю")
            check_run(repo, server_run, WORKFLOW)
            deployed = status_field(status, "Текущая сборка:", "commit")
            if is_ancestor(commit, deployed):
                print(f"Сервер уже на {deployed[:12]} — этот коммит или новее")
            else:
                binary, _ = ci_server_binary(repo, server_run, workdir, args.allow_unattested)
                files = [("zali_server", binary, "server")]
                doc = manifest(cfg, "server", files, server={
                    "version": version, "commit": commit, "source": f"ci-run {server_run['id']}"})
                if deliver(cfg, doc, files, out("server.pkg")):
                    raise Fail("сервер не выложен — сайт и релизы не трогаю")
        else:
            print("server.yml для этого коммита не запускался — сервер не менялся")

        build_run = runs[BUILD_WORKFLOW]
        if not build_run:
            print("build.yml для этого коммита не запускался — клиенты не менялись")
            return 0
        if build_run.get("status") != "completed":
            print(f"Сборка клиентов {build_run['id']} ещё идёт — сайт и релизы после неё")
            return 0
        if build_run.get("conclusion") == "cancelled":
            print(f"Сборка клиентов {build_run['id']} отменена (пришёл новый коммит) — пропускаю")
            return 0
        if build_run.get("conclusion") != "success":
            raise Fail(f"сборка клиентов {build_run['id']}: {build_run.get('conclusion')} — сайт и релизы не выкладываю")
        check_run(repo, build_run, BUILD_WORKFLOW)
        names = artifact_names(repo, build_run["id"])

        site_name = f"zali-site-{version}.tar.gz"
        deployed = status_field(status, "Сайт:", "commit")
        if is_ancestor(commit, deployed):
            print(f"Сайт уже на {deployed[:12]} — этот коммит или новее")
        elif site_name not in names:
            print(f"ВНИМАНИЕ: в прогоне {build_run['id']} нет {site_name} — сайт не выкладываю")
        else:
            archive = download_artifact(repo, build_run["id"], site_name, workdir)
            verify_attestation(repo, archive, BUILD_WORKFLOW, build_run, args.allow_unattested)
            doc, files = site_package(cfg, archive, version, commit)
            if deliver(cfg, doc, files, out("site.pkg")):
                raise Fail("сайт не выложен — релизы не публикую")

        notes_path, notes = patch_notes_for(version)
        base = need(cfg, "ZALI_DEPLOY_PUBLIC_URL").rstrip("/")
        # Каждая платформа — отдельным пакетом: пакет меньше — обрыв передачи реже, а повтор
        # перезаливает только его. Медиа патчноута едет с первым пакетом (дальше уже на сервере).
        packages, media_seen = [], set()
        for platform, ext in PLATFORM_EXT.items():
            current = published_version(cfg, platform)
            if current and parse_version(current) and parse_version(current) >= parse_version(version):
                print(f"{platform}: опубликована {current} — {version} не новее, пропускаю")
                continue
            name = f"ZaliMessenger-{version}.{ext}"
            if platform == "macos":
                # macOS собирает отдельный workflow: не готов — остальное выходит без него,
                # а его завершение само запустит deploy.yml ещё раз.
                mac_run = runs[MACOS_WORKFLOW]
                if not mac_run:
                    print("macos: build-macos.yml для этого коммита не запускался — пропускаю")
                    continue
                if mac_run.get("status") != "completed":
                    print(f"macos: сборка {mac_run['id']} ещё идёт — выложу, когда закончится")
                    continue
                if mac_run.get("conclusion") != "success":
                    print(f"ВНИМАНИЕ: macos: сборка {mac_run['id']}: {mac_run.get('conclusion')} — не публикую")
                    continue
                check_run(repo, mac_run, MACOS_WORKFLOW)
                src_run, src_workflow = mac_run, MACOS_WORKFLOW
                src_names = artifact_names(repo, mac_run["id"])
            else:
                src_run, src_workflow, src_names = build_run, BUILD_WORKFLOW, names
            if name not in src_names:
                unsigned = f"ZaliMessenger-{version}-unsigned.{ext}"
                why = "собрана без ключа подписи (секрет не задан)" if unsigned in src_names else "артефакта нет"
                print(f"ВНИМАНИЕ: {platform}: {name} — {why}, не публикую")
                continue
            path = download_artifact(repo, src_run["id"], name, workdir)
            verify_attestation(repo, path, src_workflow, src_run, args.allow_unattested)
            try:
                body, media = release_sign.signed_release(
                    platform, version, f"{base}/releases/{name}", file=str(path), notes=notes,
                    patch_notes_path=str(notes_path) if notes_path else None,
                    key=cfg["ZALI_RELEASE_SIGNING_KEY"],
                )
            except release_sign.ReleaseError as e:
                raise Fail(str(e))
            files = [(name, path, "artifact")]
            for m in media:
                if m.name not in media_seen:
                    media_seen.add(m.name)
                    files.append((m.name, m, "media"))
            packages.append((platform, body, files))
            print(f"{platform}: {current or '—'} → {version}")
        if not packages:
            print("Релизы: публиковать нечего")
            return 0
        if not notes_path:
            print(f"ВНИМАНИЕ: нет {PATCH_NOTES_DIR.relative_to(ROOT)}/{version}.md — релиз без патчноута")
        failed = []
        for platform, body, files in packages:
            rc = deliver(cfg, manifest(cfg, "release", files, releases=[body]), files, out(f"release-{platform}.pkg"))
            if rc:
                failed.append(platform)
                print(f"ВНИМАНИЕ: релиз {platform} не выложен (код {rc}) — остальные платформы продолжаю", flush=True)
        return 1 if failed else 0


def main():
    parser = argparse.ArgumentParser(description="Подписанная выкладка ZaliMessenger на VPS.")
    parser.add_argument("--out", help="записать пакет в файл вместо отправки по SSH")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("keys", help="создать ключи выкладки и показать строки для VPS")
    sub.add_parser("status", help="что выложено и как здоровье сервиса")
    p = sub.add_parser("rollback", help="вернуть ранее выложенную сборку сервера")
    p.add_argument("to", help="каталог сборки, как его показывает status")
    p = sub.add_parser("server", help="выложить бинарник сервера")
    p.add_argument("--commit", help="коммит main, чья CI-сборка выкладывается (по умолчанию origin/main)")
    p.add_argument("--run", help="id прогона server.yml")
    p.add_argument("--version", help="версия (по умолчанию APP_VERSION этого коммита)")
    p.add_argument("--allow-unattested", action="store_true", help="прогон без attestation (до её появления)")
    p.add_argument("--file", help="локальный ELF вместо CI (без проверки происхождения)")
    p = sub.add_parser("release", help="выложить и опубликовать релиз клиента")
    p.add_argument("--platform", required=True, choices=release_sign.PLATFORMS)
    p.add_argument("--version", required=True)
    p.add_argument("--file", required=True)
    p.add_argument("--notes", default="")
    p.add_argument("--patch-notes")
    p.add_argument("--mandatory", action="store_true")
    p.add_argument("--critical", action="store_true")
    p.add_argument("--url-base", help="база ссылки (по умолчанию ZALI_DEPLOY_PUBLIC_URL)")
    p = sub.add_parser("site", help="выложить сайт и веб-клиент msg.zalikus.org")
    p.add_argument("--commit", help="коммит main, чья CI-сборка выкладывается (по умолчанию origin/main)")
    p.add_argument("--run", help="id прогона build.yml")
    p.add_argument("--version", help="версия (по умолчанию APP_VERSION этого коммита)")
    p.add_argument("--allow-unattested", action="store_true", help="прогон без attestation")
    p.add_argument("--file", help="локальный tar.gz дерева dist/site вместо CI")
    p = sub.add_parser("auto", help="всё, что собрал CI для коммита main: сервер, сайт, релизы")
    p.add_argument("--commit", help="коммит main (по умолчанию голова origin/main)")
    p.add_argument("--allow-unattested", action="store_true", help="прогоны без attestation")
    p.add_argument("--dry-run", metavar="DIR", help="ничего не выкладывать: пакеты — в DIR")
    args = parser.parse_args()
    cfg = load_config()
    handler = {"keys": cmd_keys, "status": cmd_status, "rollback": cmd_rollback,
               "server": cmd_server, "release": cmd_release, "site": cmd_site, "auto": cmd_auto}[args.cmd]
    try:
        return handler(cfg, args)
    except Fail as e:
        print(f"Ошибка: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
