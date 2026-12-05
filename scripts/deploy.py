#!/usr/bin/env python3
"""Выкладка на VPS: сервер из CI-сборки и релизы клиентов — подписанным пакетом.

    python3 scripts/deploy.py keys                         # ключи выкладки и строки для VPS
    python3 scripts/deploy.py status
    python3 scripts/deploy.py server [--commit SHA | --run ID]   # CI-сборка (по умолчанию — origin/main)
    python3 scripts/deploy.py rollback 0.2b98-0123456789ab
    python3 scripts/deploy.py release --platform macos --version 0.2b100 --file ZaliMessenger-0.2b100.zip \\
        [--notes "…"] [--patch-notes ops/patchnotes/0.2b100.md] [--mandatory] [--critical]

Кто чему доверяет:
  * Бинарник сервера собирает GitHub Actions (`.github/workflows/server.yml`) и подписывает
    attestation'ом происхождения (Sigstore). Здесь проверяется, что артефакт — из этого
    репозитория, из этого workflow, с ветки main и нужного коммита; без attestation
    сборка не выкладывается (`--allow-unattested` — только для прогонов до неё).
  * Пакет (манифест с SHA-256 каждого файла, хост, срок 15 мин, одноразовый nonce)
    подписывается ключом выкладки `ops/keys/deploy-signing-ed25519` — он есть только здесь.
    В GitHub секретов нет: взлом репозитория или CI не даёт выложить что-либо на VPS.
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
ARTIFACT = "zali_server-linux-x86_64"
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


def deliver(cfg, doc, files, out=None):
    summary = {k: doc[k] for k in ("action", "target") if k in doc}
    print(f"Пакет: {json.dumps(summary, ensure_ascii=False)}; файлов {len(files)}, "
          f"{sum(p.stat().st_size for _, p, _ in files) / 1048576:.1f} МБ", flush=True)
    if out:
        with open(out, "wb") as f:
            for chunk in frames(cfg, doc, files):
                f.write(chunk)
        print(f"Записан в {out}")
        return 0
    proc = subprocess.Popen(ssh_command(cfg), stdin=subprocess.PIPE)
    try:
        for chunk in frames(cfg, doc, files):
            proc.stdin.write(chunk)
        proc.stdin.close()
    except BrokenPipeError:
        pass
    return proc.wait()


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


def find_run(repo, run_id=None, commit=None):
    if run_id:
        data = gh_json(f"repos/{repo}/actions/runs/{int(run_id)}")
    else:
        if not commit:
            run(["git", "-C", str(ROOT), "fetch", "-q", "origin", "main"])
            commit = run(["git", "-C", str(ROOT), "rev-parse", "origin/main"]).stdout.strip()
        runs = gh_json(f"repos/{repo}/actions/workflows/server.yml/runs?head_sha={commit}&status=success&per_page=5")
        candidates = [r for r in runs.get("workflow_runs", []) if r.get("event") in ("push", "workflow_dispatch")]
        if not candidates:
            raise Fail(f"нет успешной CI-сборки сервера для {commit[:12]} — запушьте или запустите workflow")
        data = candidates[0]
    checks = {
        "workflow": data.get("path", "").split("@")[0] == WORKFLOW,
        "репозиторий": data.get("repository", {}).get("full_name") == repo
        and data.get("head_repository", {}).get("full_name") == repo,
        "ветка main": data.get("head_branch") == "main",
        "событие push/dispatch": data.get("event") in ("push", "workflow_dispatch"),
        "успех": data.get("conclusion") == "success",
    }
    bad = [k for k, ok in checks.items() if not ok]
    if bad:
        raise Fail(f"прогон {data.get('id')} не годится: {', '.join(bad)}")
    return data


def commit_version(commit):
    if run(["git", "-C", str(ROOT), "cat-file", "-e", f"{commit}^{{commit}}"], check=False).returncode:
        run(["git", "-C", str(ROOT), "fetch", "-q", "origin"])
    text = run(["git", "-C", str(ROOT), "show", f"{commit}:scripts/build_app.sh"]).stdout
    m = re.search(r'^APP_VERSION="?([0-9]+\.[0-9]+[abr][0-9]+)"?', text, re.M)
    if not m:
        raise Fail(f"не найден APP_VERSION в {commit[:12]}")
    return m.group(1)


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
    if path.read_bytes()[:4] == b"PK\x03\x04":
        raise Fail(f"{name} пришёл zip-архивом — в workflow должен быть archive: false")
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
    attest = run(["gh", "attestation", "verify", str(binary), "-R", repo,
                  "--signer-workflow", f"{repo}/{WORKFLOW}", "--source-ref", "refs/heads/main",
                  "--source-digest", data["head_sha"], "--deny-self-hosted-runners", "--format", "json"],
                 check=False)
    if attest.returncode == 0:
        print(f"Происхождение подтверждено: {repo} {WORKFLOW} @ {data['head_sha'][:12]} (Sigstore)")
    elif allow_unattested:
        print("ВНИМАНИЕ: у сборки нет attestation — доверие только к метаданным прогона GitHub "
              f"(прогон {data['id']}, коммит {data['head_sha'][:12]})")
    else:
        raise Fail("attestation не подтверждена: " + (attest.stderr or attest.stdout).strip()[:600]
                   + "\n(прогоны до появления attestation — только с --allow-unattested)")
    return binary, digest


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
        )
    except release_sign.ReleaseError as e:
        raise Fail(str(e))
    files = [(artifact.name, artifact, "artifact")] + [(m.name, m, "media") for m in media]
    print(f"Релиз {args.platform} {args.version} → {url}"
          + (" [КРИТИЧЕСКИЙ]" if args.critical else " [обязательный]" if args.mandatory else ""))
    return deliver(cfg, manifest(cfg, "release", files, releases=[body]), files, args.out)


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
    args = parser.parse_args()
    cfg = load_config()
    handler = {"keys": cmd_keys, "status": cmd_status, "rollback": cmd_rollback,
               "server": cmd_server, "release": cmd_release}[args.cmd]
    try:
        return handler(cfg, args)
    except Fail as e:
        print(f"Ошибка: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
