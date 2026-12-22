#!/usr/bin/env python3
import json
import os
import shutil
import re

def main():
    print("📦 Начинаем сборку веб-модулей...")

    project_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    web_dir = os.path.join(project_root, "web")
    src_dir = os.path.join(web_dir, "src")

    bridge_protocol_path = os.path.join(web_dir, "bridge_protocol.json")
    with open(bridge_protocol_path, "r", encoding="utf-8") as f:
        bridge_protocol = json.load(f)

    native_types = bridge_protocol.get("messages", {})
    if not isinstance(native_types, dict) or not native_types:
        raise RuntimeError("bridge_protocol.json must define bridge messages")

    native_types_path = os.path.join(src_dir, "modules", "native_types.js")
    native_types_content = (
        "(function() {\n"
        "    'use strict';\n\n"
        "    /**\n"
        "     * @enum {string}\n"
        "     */\n"
        "    const ZaliNativeMessageTypes = Object.freeze({\n"
    )
    for key in sorted(native_types.keys()):
        native_types_content += f"        {key}: {json.dumps(key, ensure_ascii=False)},\n"
    native_types_content += (
        "    });\n\n"
        "    window.ZaliNativeMessageTypes = ZaliNativeMessageTypes;\n"
        "})();\n"
    )
    with open(native_types_path, "w", encoding="utf-8") as f:
        f.write(native_types_content)

    swift_protocol_dir = os.path.join(project_root, "apps", "macos", "Sources", "ZaliMessenger")
    if os.path.isdir(swift_protocol_dir):
        swift_protocol_path = os.path.join(swift_protocol_dir, "BridgeProtocol.generated.swift")
        def swift_case_name(key):
            parts = key.lower().split("_")
            if not parts:
                return key.lower()
            first, *rest = parts
            return first + "".join(piece[:1].upper() + piece[1:] for piece in rest)

        swift_protocol_content = (
            "import Foundation\n\n"
            "enum BridgeProtocolMessageType: String, CaseIterable {\n"
        )
        for key in sorted(native_types.keys()):
            swift_protocol_content += f"    case {swift_case_name(key)} = {json.dumps(key, ensure_ascii=False)}\n"
        swift_protocol_content += "}\n"
        with open(swift_protocol_path, "w", encoding="utf-8") as f:
            f.write(swift_protocol_content)
    else:
        # Windows-only source drops (see zali-windows-source.zip) don't include macOS/ —
        # nothing there needs the generated Swift file, so skip it instead of failing the build.
        print("ℹ️  apps/macos/ not present, skipping BridgeProtocol.generated.swift")

    # Порядок сборки живёт в web/src/manifest.json — единственном месте, где он
    # описан. Раньше тот же список был продублирован здесь и в каждом харнессе
    # (scripts/*_doctor), и новый модуль приходилось вписывать в пять файлов.
    manifest_path = os.path.join(src_dir, "manifest.json")
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)
    js_files = [
        os.path.join(src_dir, *rel.split("/"))
        for group in ("vendor", "modules", "core", "interface", "boot")
        for rel in manifest.get(group, [])
    ]

    # 2. Чтение и объединение JS модулей
    bundled_js = ""
    for js_path in js_files:
        if not os.path.exists(js_path):
            # Раньше здесь был `return`: скрипт завершался с кодом 0, сборщики
            # (build_app.sh / build_windows_app.ps1) считали бандлинг успешным и
            # вкомпиливали ПРОШЛЫЙ app.js. Опечатка в манифесте обязана падать.
            raise SystemExit(f"❌ Ошибка: файл {js_path} из web/src/manifest.json не найден")

        name = os.path.relpath(js_path, src_dir)
        print(f"  -> Добавление JS модуля: {name}")
        with open(js_path, "r", encoding="utf-8") as f:
            bundled_js += f"// --- MODULE: {name} ---\n"
            bundled_js += f.read()
            bundled_js += "\n\n"
    bundled_js = bundled_js.rstrip() + "\n"

    # Ленивые группы (manifest.json → "lazy"): код строкой, исполняет ZaliLazy.load(имя) при
    # первой надобности. MapLibre (~1 МБ) иначе разбирался бы на каждом запуске, а карту
    # открывают не все. ensure_ascii — без U+2028 в литерале; «</» → «<\/» — строка лежит
    # внутри <script> встроенного HTML оболочек, и «</script» в ней закрыл бы тег.
    lazy_sources = {}
    for name, rels in (manifest.get("lazy") or {}).items():
        parts = []
        for rel in rels:
            lazy_path = os.path.join(src_dir, *rel.split("/"))
            if not os.path.exists(lazy_path):
                raise SystemExit(f"❌ Ошибка: файл {lazy_path} из web/src/manifest.json (lazy) не найден")
            print(f"  -> Ленивый модуль {name}: {rel}")
            with open(lazy_path, "r", encoding="utf-8") as f:
                parts.append(f"// --- LAZY MODULE: {rel} ---\n" + f.read())
        lazy_sources[name] = "\n;\n".join(parts)
    if lazy_sources:
        lazy_literal = json.dumps(lazy_sources, ensure_ascii=True).replace("</", "<\\/")
        bundled_js = (
            "// --- GENERATED: lazy modules (web/src/manifest.json) ---\n"
            f"window.__ZALI_LAZY_SRC = {lazy_literal};\n\n" + bundled_js
        )

    # Правила сообщества — единственный источник docs/legal/RULES.md; экран
    # регистрации показывает их и требует согласия (web/src/interface/rules.js).
    # Встраиваются в бандл, а не грузятся по сети: регистрация должна работать и
    # во всех нативных шеллах, где страница открыта из локального HTML.
    rules_path = os.path.join(project_root, "docs", "legal", "RULES.md")
    with open(rules_path, "r", encoding="utf-8") as f:
        rules_md = f.read()
    # ensure_ascii=True: в JS-строке не окажется U+2028/U+2029 и прочих сюрпризов.
    bundled_js = (
        "// --- GENERATED: docs/legal/RULES.md ---\n"
        f"window.ZALI_RULES_MD = {json.dumps(rules_md, ensure_ascii=True)};\n\n"
        + bundled_js
    )

    # 3. Чтение CSS и HTML
    css_path = os.path.join(web_dir, "style.css")
    with open(css_path, "r", encoding="utf-8") as f:
        css_content = f.read()

    html_path = os.path.join(web_dir, "index.html")
    with open(html_path, "r", encoding="utf-8") as f:
        html_content = f.read()

    # 4. Inject CSS and JS inline into HTML so it works as a self-contained string
    # (no external file loading needed in WKWebView)
    inline_html = html_content

    # Replace <link rel="stylesheet" href="style.css"> with an inline <style> block.
    # Tolerates a cache-busting query string (e.g. style.css?v=...) the same way
    # the app.js replacement below does — a plain .replace() silently no-ops on
    # mismatch, leaving an unresolvable <link> in loadHTMLString's fake baseURL.
    inline_html, css_replaced = re.subn(
        r'<link\s+rel="stylesheet"\s+href="style\.css(?:\?[^"]*)?"\s*>',
        lambda _: f'<style id="zali-base-style">\n{css_content}\n</style>',
        inline_html,
        count=1,
    )
    if not css_replaced:
        raise RuntimeError("Could not find <link rel=\"stylesheet\" href=\"style.css...\"> in index.html to inline")


    def parse_ice_servers(raw):
        if not raw:
            return None
        try:
            value = json.loads(raw)
        except Exception:
            return None
        return value if isinstance(value, list) else None

    def parse_bool(raw):
        if raw is None:
            return None
        value = str(raw).strip().lower()
        if value in ("1", "true", "yes", "on"):
            return True
        if value in ("0", "false", "no", "off"):
            return False
        return None

    turn_url = os.environ.get("ZALI_TURN_URL", "").strip()
    turn_username = os.environ.get("ZALI_TURN_USERNAME", "").strip()
    turn_credential = os.environ.get("ZALI_TURN_CREDENTIAL", "").strip()
    turn_relay_only = parse_bool(os.environ.get("ZALI_TURN_RELAY_ONLY", "").strip())

    zali_config = {
        "apiBaseUrl": os.environ.get("ZALI_API_BASE_URL", "").strip(),
        "wsBaseUrl": os.environ.get("ZALI_WS_BASE_URL", "").strip(),
        "iceServers": parse_ice_servers(os.environ.get("ZALI_ICE_SERVERS_JSON", "").strip())
            or parse_ice_servers(os.environ.get("ZALI_ICE_SERVERS", "").strip()),
    }
    if turn_url:
        turn_cfg = {"url": turn_url}
        if turn_username:
            turn_cfg["username"] = turn_username
        if turn_credential:
            turn_cfg["credential"] = turn_credential
        if turn_relay_only is not None:
            turn_cfg["relayOnly"] = turn_relay_only
        zali_config["turn"] = turn_cfg
    zali_config = {k: v for k, v in zali_config.items() if v}
    # indent=2 is load-bearing, not cosmetic. Compact json.dumps() put the whole
    # bridge protocol on ONE line, and that line lands in Assets.swift as a single
    # Swift string literal. Swift emits it as one __cstring atom whose *name* is its
    # own contents, and ld64 asserts on names past a fixed cap
    # (`name.size() <= maxLength` in makeSymbolStringInPlace/SymbolString.cpp) —
    # so the macOS app silently stopped linking once the protocol grew past roughly
    # 1.8 KB, which it did when START_SCREEN_CAPTURE/STOP_SCREEN_CAPTURE were added.
    # Pretty-printing spreads it over many short lines, which is equally valid JS
    # inside a <script> tag and keeps every literal well under the cap no matter how
    # many bridge messages get added later.
    config_loader = f"""
    <script>
    window.__ZALI_CONFIG = {json.dumps(zali_config, ensure_ascii=False, indent=2)};
    </script>"""
    inline_html = inline_html.replace('</head>', config_loader + '\n</head>')

    protocol_loader = f"""
    <script>
    window.__ZALI_BRIDGE_PROTOCOL__ = {json.dumps(bridge_protocol, ensure_ascii=False, indent=2)};
    </script>"""
    inline_html = inline_html.replace('</head>', protocol_loader + '\n</head>')

    # Replace app.js script tag even if it carries a cache-busting query string.
    inline_html, replaced = re.subn(
        r'<script\s+src="app\.js(?:\?[^"]*)?"\s*></script>',
        lambda _: f'<script>\n{bundled_js}\n</script>',
        inline_html,
        count=1,
    )
    if not replaced:
        # Inject before </body> if no explicit app.js reference
        inline_html = inline_html.replace(
            '</body>',
            f'<script>\n{bundled_js}\n</script>\n</body>'
        )

    # 5. Формирование содержимого Assets.swift
    # Using raw string literals (#""" ... """#) so JS/CSS content with backslashes is safe.
    #
    # The bundle is split across several literals instead of one. Swift compiles a
    # multi-line literal into a single __cstring atom, and ld64 names each such atom
    # by its own contents — `makeNamedAtom` -> `makeSymbolStringInPlace` asserts on
    # `name.size() <= maxLength` (SymbolString.cpp), with the cap around 1 MiB. The
    # whole HTML+CSS+JS bundle sailed past that as it grew (1 098 746 bytes still
    # linked, 1 185 134 did not) and the macOS app simply stopped linking, with an
    # ld assertion that names neither the file nor the symbol. Splitting on line
    # boundaries keeps every atom far below the cap however large the bundle gets.
    #
    # Exactness matters here: "\n".join(lines) reconstructs the input byte for byte,
    # so chunks carry no trailing newline of their own and are rejoined with "\n" at
    # runtime. That also sidesteps multi-line literals dropping the newline that sits
    # right before the closing delimiter.
    html_lines = inline_html.split('\n')
    max_chunk_chars = 200_000
    chunks: list[str] = []
    current: list[str] = []
    current_len = 0
    for line in html_lines:
        # +1 for the "\n" that rejoining will put back between lines.
        if current and current_len + len(line) + 1 > max_chunk_chars:
            chunks.append('\n'.join(current))
            current, current_len = [], 0
        current.append(line)
        current_len += len(line) + 1
    if current:
        chunks.append('\n'.join(current))

    # The closing delimiter must sit at column 0: Swift strips exactly as much
    # indentation from every content line as the closing delimiter carries, and the
    # bundle's own lines start at column 0.
    literals = ''.join(f'    #"""\n{chunk}\n"""#,\n' for chunk in chunks)
    assets_swift_content = (
        'import Foundation\n\n'
        'struct WebAssets {\n\n'
        '    // MARK: - Inline HTML (with embedded CSS + JS)\n\n'
        '    static let html: String = htmlChunks.joined(separator: "\\n")\n\n'
        '    // Split so no single string literal becomes a >1 MiB __cstring atom,\n'
        '    // which trips an ld64 assertion at link time. See bundle_web.py.\n'
        '    private static let htmlChunks: [String] = [\n'
        + literals +
        '    ]\n'
        '}\n'
    )
    print(f"   HTML разбит на литералов: {len(chunks)}")

    # Paths where Assets.swift lives
    dest_paths = [
        os.path.join(project_root, "apps", "macos", "Sources", "ZaliMessenger", "Assets.swift"),
    ]

    for dest in dest_paths:
        dest_dir = os.path.dirname(dest)
        if os.path.exists(dest_dir):
            print(f"💾 Запись Assets.swift в: {dest}")
            with open(dest, "w", encoding="utf-8") as f:
                f.write(assets_swift_content)

    # 6. Копирование ресурсов в ресурсы SPM пакета (если они есть)
    resources_web_dir = os.path.join(project_root, "apps", "macos", "Sources", "ZaliMessenger", "Resources", "Web")
    if os.path.exists(resources_web_dir):
        print(f"📂 Копирование файлов в ресурсы бандла: {resources_web_dir}")
        shutil.copy2(html_path, os.path.join(resources_web_dir, "index.html"))
        shutil.copy2(css_path, os.path.join(resources_web_dir, "style.css"))
        shutil.copy2(bridge_protocol_path, os.path.join(resources_web_dir, "bridge_protocol.json"))
        shutil.copy2(native_types_path, os.path.join(resources_web_dir, "native_types.js"))
        with open(os.path.join(resources_web_dir, "app.js"), "w", encoding="utf-8") as f:
            f.write(bundled_js)

    # 6b. Android грузит тот же UI как file:///android_asset/web/index.html
    # (MainActivity.kt). Раньше эти три файла копировались руками и никем не
    # проверялись: на 2026-08-18 они отставали на две недели — в них не было ни
    # composerContext, ни стилей меню ответа/редактирования, то есть фича вышла
    # на macOS и Windows и молча миновала Android. Копируем здесь же.
    android_web_dir = os.path.join(project_root, "apps", "android", "app", "src", "main", "assets", "web")
    if os.path.isdir(android_web_dir):
        print(f"📂 Копирование файлов в ассеты Android: {android_web_dir}")
        # Без <link rel="icon">: значка вкладки в оболочке нет, а вебвью на каждую смену своей высоты
        # (клавиатура) заново загружал icon.svg и рисовал его в главном потоке — 290–330 мс зависания
        # на каждое открытие и закрытие клавиатуры (V2036, 2026-12-22).
        with open(html_path, "r", encoding="utf-8") as f:
            android_html = f.read()
        android_html, icon_links = re.subn(r'[ \t]*<link rel="icon"[^>]*>\n', "", android_html)
        if icon_links != 1:
            raise SystemExit('❌ Ошибка: в web/index.html не найден <link rel="icon"> — проверь шаг 6b')
        with open(os.path.join(android_web_dir, "index.html"), "w", encoding="utf-8") as f:
            f.write(android_html)
        shutil.copy2(css_path, os.path.join(android_web_dir, "style.css"))
        stale_icon = os.path.join(android_web_dir, "icon.svg")
        if os.path.isfile(stale_icon):
            os.remove(stale_icon)
        with open(os.path.join(android_web_dir, "app.js"), "w", encoding="utf-8") as f:
            f.write(bundled_js)

    # 7. Также сохраняем собранный app.js в папке Web для отладки в браузере
    with open(os.path.join(web_dir, "app.js"), "w", encoding="utf-8") as f:
        f.write(bundled_js)

    print("✅ Сборка успешно завершена!")
    print(f"   JS модулей в бандле: {len(js_files)}")
    print(f"   Криптография и сеть: Rust backend (Core)")
    print(f"   Фронтенд модули: ZaliStyler + ZaliInterface")

if __name__ == "__main__":
    main()
