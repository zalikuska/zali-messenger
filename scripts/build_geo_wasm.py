#!/usr/bin/env python3
"""Собирает математику «Карты» (geo/wasm, Rust → wasm32) и встраивает модуль в бандл.

Пишет web/src/modules/geo_wasm.js: base64 модуля + его SHA-256. Файл лежит в git
(~50 КБ), чтобы bundle_web.py и сборки оболочек не требовали Rust-тулчейна для wasm32.
Обёртка — web/src/modules/geo_core.js. `--check` — пересобрать и сверить с репозиторием.
Сборка воспроизводимая так же, как у build_kdf_wasm.py (пути машины вырезаются).
"""
import base64
import hashlib
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_kdf_wasm import reproducible_env  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
CRATE = os.path.join(ROOT, "geo", "wasm")
WASM = os.path.join(CRATE, "target", "wasm32-unknown-unknown", "release", "zali_geo_wasm.wasm")
OUT = os.path.join(ROOT, "web", "src", "modules", "geo_wasm.js")


def render(data: bytes) -> str:
    b64 = base64.b64encode(data).decode("ascii")
    lines = [b64[i:i + 120] for i in range(0, len(b64), 120)]
    body = "\n".join(f"    '{line}' +" for line in lines)
    return (
        "// СГЕНЕРИРОВАНО scripts/build_geo_wasm.py из geo/wasm — руками не править.\n"
        "// След, стоянки, сжатие трека, проекция (Rust → wasm32); подключает geo_core.js.\n"
        f"// sha256: {hashlib.sha256(data).hexdigest()}  size: {len(data)}\n"
        "const ZALI_GEO_WASM_BASE64 =\n"
        f"{body}\n"
        "    '';\n"
    )


def main() -> int:
    subprocess.run(
        ["cargo", "build", "--release", "--target", "wasm32-unknown-unknown"],
        cwd=CRATE, check=True, env=reproducible_env(),
    )
    with open(WASM, "rb") as f:
        data = f.read()
    text = render(data)
    if "--check" in sys.argv:
        current = open(OUT, encoding="utf-8").read() if os.path.exists(OUT) else ""
        if current != text:
            print(f"собрано: sha256={hashlib.sha256(data).hexdigest()} size={len(data)}", file=sys.stderr)
            print(f"закоммичено: {current.splitlines()[2] if len(current.splitlines()) > 2 else '—'}", file=sys.stderr)
            print("geo_wasm.js устарел: python3 scripts/build_geo_wasm.py", file=sys.stderr)
            return 1
        print("geo_wasm.js совпадает со сборкой")
        return 0
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(text)
    print(f"✅ {os.path.relpath(OUT, ROOT)} ({len(data)} байт)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
