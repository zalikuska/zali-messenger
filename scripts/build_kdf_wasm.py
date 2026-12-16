#!/usr/bin/env python3
"""Собирает Argon2id и ML-KEM-768 (crypto/kdf_wasm, Rust → wasm32) и встраивает модуль в бандл.

Пишет web/src/interface/pq_kdf_wasm.js: base64 модуля + его SHA-256. Файл лежит в git
(~85 КБ), чтобы bundle_web.py и сборки оболочек не требовали Rust-тулчейна для wasm32.
`--check` — пересобрать и сверить с тем, что в репозитории (без записи).
"""
import base64
import hashlib
import os
import subprocess
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
CRATE = os.path.join(ROOT, "crypto", "kdf_wasm")
WASM = os.path.join(CRATE, "target", "wasm32-unknown-unknown", "release", "zali_kdf_wasm.wasm")
OUT = os.path.join(ROOT, "web", "src", "interface", "pq_kdf_wasm.js")


def render(data: bytes) -> str:
    b64 = base64.b64encode(data).decode("ascii")
    lines = [b64[i:i + 120] for i in range(0, len(b64), 120)]
    body = "\n".join(f"    '{line}' +" for line in lines)
    return (
        "// СГЕНЕРИРОВАНО scripts/build_kdf_wasm.py из crypto/kdf_wasm — руками не править.\n"
        "// Argon2id (RustCrypto argon2 0.5) и ML-KEM-768 (ml-kem 0.3) в wasm32; подключает pq_kdf.js.\n"
        f"// sha256: {hashlib.sha256(data).hexdigest()}  size: {len(data)}\n"
        "const ZALI_KDF_WASM_BASE64 =\n"
        f"{body}\n"
        "    '';\n"
    )


def reproducible_env() -> dict:
    """Пути машины не должны попадать в модуль.

    В wasm попадают пути исходников зависимостей (строки мест паники): на Mac
    `/Users/<имя>/.cargo/registry/…`, в CI `/home/runner/.cargo/…`. Из-за этого тот же
    rustc давал разные байты локально и в CI, и `--check` падал на верном коммите (так
    0.2b107 уронил crypto-doctor). Переписываем оба корня на постоянные.
    """
    cargo_home = os.path.abspath(os.environ.get("CARGO_HOME") or os.path.expanduser("~/.cargo"))
    flags = [
        f"--remap-path-prefix={cargo_home}=/cargo",
        f"--remap-path-prefix={ROOT}=/zali",
    ]
    env = dict(os.environ)
    env["RUSTFLAGS"] = " ".join(filter(None, [env.get("RUSTFLAGS", ""), *flags]))
    # И платформа сборки не должна: см. rustc_stable_metadata.py.
    env["RUSTC_WRAPPER"] = os.path.join(ROOT, "scripts", "rustc_stable_metadata.py")
    return env


def main() -> int:
    subprocess.run(
        ["cargo", "build", "--release", "--target", "wasm32-unknown-unknown"],
        cwd=CRATE, check=True, env=reproducible_env(),
    )
    with open(WASM, "rb") as f:
        data_of_build = f.read()
    text = render(data_of_build)
    if "--check" in sys.argv:
        current = open(OUT, encoding="utf-8").read() if os.path.exists(OUT) else ""
        if current != text:
            # Диагностика: какой sha у этой сборки и какой закоммичен (разные rustc/хост дают
            # разные байты — по этим строкам видно, что именно разошлось).
            print(f"собрано: sha256={hashlib.sha256(data_of_build).hexdigest()} size={len(data_of_build)}", file=sys.stderr)
            print(f"закоммичено: {current.splitlines()[2] if len(current.splitlines()) > 2 else '—'}", file=sys.stderr)
            rustc = subprocess.run(["rustc", "-V"], cwd=CRATE, capture_output=True, text=True).stdout.strip()
            print(f"компилятор: {rustc} (нужен тот же, что закреплён в .github/workflows/ci.yml)", file=sys.stderr)
            print("pq_kdf_wasm.js устарел: python3 scripts/build_kdf_wasm.py", file=sys.stderr)
            return 1
        print("pq_kdf_wasm.js совпадает со сборкой")
        return 0
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(text)
    print(f"✅ {os.path.relpath(OUT, ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
