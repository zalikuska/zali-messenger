#!/usr/bin/env python3
"""RUSTC_WRAPPER для build_kdf_wasm.py: одинаковые байты wasm на любой машине.

Cargo считает `-C metadata` крейта (а из него — хеши символов и порядок функций в модуле)
с учётом тройки хоста, если среди зависимостей есть build-скрипты (у нас это
generic-array и num-traits). Поэтому один и тот же rustc на Mac и на Linux CI давал
разные байты, и `build_kdf_wasm.py --check` падал на верном коммите. Здесь для
wasm-крейтов metadata заменяется на «имя-версия»; сборку под хост не трогаем.
"""
import os
import sys


def main() -> None:
    args = sys.argv[1:]  # путь к rustc и его аргументы
    wasm = any(a.startswith("wasm32") for a in args) and "--crate-name" in args
    if wasm:
        stable = f"metadata={args[args.index('--crate-name') + 1]}-{os.environ.get('CARGO_PKG_VERSION', '')}"
        args = [
            stable if a.startswith("metadata=") else f"-C{stable}" if a.startswith("-Cmetadata=") else a
            for a in args
        ]
    os.execv(args[0], args)


if __name__ == "__main__":
    main()
