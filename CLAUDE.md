# CLAUDE.md

Инструкции для Claude Code в этом репозитории. Здесь — только то, что нужно
знать в **любой** задаче. Всё специфичное для конкретной подсистемы вынесено в
ситуативные скиллы (таблица в конце) — они не занимают контекст, пока задача их
не касается; вызывай их явно через Skill, когда работаешь в соответствующей области.

## Агенты

Агентов (инструмент Agent/Task) не использовать вообще. Всю работу выполнять
самостоятельно, без делегирования в сабагентов.

## Скриншоты нового и изменённого UI

Любое новое или изменённое UI (экран, окно, меню, строка списка, шапка) сначала
проверяется в живом клиенте (скилл `verify`), а затем **скриншот присылается
пользователю** — `SendUserFile` с `display: 'render'`, не только описание словами.
Если менялось состояние (блокировка, ник, ошибка), снимок показывает именно его.
Если запустить UI нельзя — прямо сказать об этом, а не молчать.

## graphify

`graphify-out/graph.json` есть в репозитории. Хук уже требует `graphify
query/explain/path` перед каждым Read/Grep по исходникам — повторять это
правило прозой не нужно. После правок: `graphify update .`.

## Любая правка кода: проверь остальные версии

Репозиторий держит **несколько параллельных реализаций одной и той же логики**.
Почти любой фикс в одном месте нужен и в других. Перед тем как считать задачу
законченной, явно назови пользователю, какие пары ниже затронуты, и подтверди
по каждой «нужно / не нужно / уже есть» — не пропускай этот шаг, даже если фикс
выглядит локальным.

| Пара | Канонический источник | Замечание |
|---|---|---|
| Web UI ↔ все нативные шеллы | `web/src/` (`ZaliInterface`, порядок — `web/src/manifest.json`) | После правки — **всегда** `python3 scripts/bundle_web.py`, иначе не попадёт в macOS/Windows/Android |
| macOS Swift (`apps/macos/`) ↔ Windows/Rust (`apps/windows/src/native.rs`) | — | Один нативный слой (IPC-бридж, ключи, реконнект WS, HTTP, голосовой транспорт), но **не 1:1** — платформенные различия (Keychain vs `keyring`) |
| Локальный `server/src/` ↔ серверный репозиторий `zali-server` | серверный репо | Правки нужно пушить и деплоить (команды — приватный скилл `zali-ops-deploy`, чеклист — `ops/RELEASE.md`). **Сервер выкатывается раньше клиента**, см. скилл `release-management` |
| `sdk/Rust/` (сервер+Windows) ↔ `sdk/Swift/` (macOS) | — | Зеркальные реализации формата `.zali` — менять формат/крипто в обоих |
| Android (`NativeBridge.kt`+`ZaliCoreBridge.kt`) | — | Четвёртая независимая реализация нативного слоя, её **систематически забывают**. При правке `core/` — пересобрать ядро: `ANDROID_NDK_HOME=... ./apps/android/build_android_core.sh` (Gradle этого не делает и не предупреждает) |

**Исключение — голосовые звонки.** Вся WebRTC-логика живёт только в
`web/src/interface/voice_*.js` и исполняется в WebView; нативные шеллы лишь
ретранслируют события по WS. Дублировать правки голоса в нативный код не нужно
— достаточно `bundle_web.py`. Сверять с нативным слоем нужно только транспорт
(реконнект WS, heartbeat) и разрешение микрофона. Подробности — скилл `voice-calls`.

## Коммиты и пуши: только номер версии

Заголовок каждого коммита/пуша — номер версии в схеме `MAJOR.MINOR{a|b|r}BUILD`
(например `0.2b22`), без описания в заголовке — детали идут в теле коммита.
Перед коммитом бампни все места одной командой `python3 scripts/bump_version.py 0.2b46`
(`--check` — только сверка), иначе заголовок соврёт о содержимом сборки. Скрипт пишет:

- `APP_VERSION` в `scripts/build_app.sh` (macOS)
- `APP_DISPLAY_VERSION` в `apps/windows/src/native.rs` (Windows — отображаемая/сравниваемая версия)
- `version` в `apps/windows/Cargo.toml` (отдельное SemVer-значение только для Cargo: `0.2b22` → `0.2.22`, его никто не сравнивает)
- `versionName`/`versionCode` в `apps/android/app/build.gradle.kts` (`versionCode = MAJOR*10000 + MINOR*1000 + BUILD`; по `versionCode` апдейтер Android проверяет, что скачанный APK новее установленного)

Серверные коммиты идут тем же номером в `zali-server` — история обоих
репозиториев должна читаться как один ряд версий. Публикация релиза
(`POST /api/version`) — отдельный шаг, коммит его не заменяет. Полная процедура
и ловушки — скилл `release-management`.

## Production Server

> **Статус на 2026-11-27: прод доступен, сервер и клиенты (macOS/Windows/Android) — `0.2b85`.**
> Windows-сборка — кросс-сборка с Mac, на живой Windows не прогонялась.

- API: `https://msgs.zalikus.org`; сайт: `https://msg.zalikus.org`; standalone веб-клиент: `https://msg.zalikus.org/web/`
  (ссылки `msg.zalikus.org/server/<код>` и `/profile/<имя>` nginx перенаправляет в `/web/…`).
- Серверный репозиторий: https://github.com/zalikuska/zali-messenger-server (ветка `zali-server`).
- Хост, SSH, systemd, соседние сервисы, coturn, деплой — в `CLAUDE.local.md`, `ops/` и
  приватных скиллах `zali-ops-*` (всё в `.gitignore`). Репозитории публичные — **не возвращать эти
  подробности** сюда, в `docs/` или в комментарии кода.
- Сервер запускается только через systemd (`systemctl restart zali-server.service`),
  не через `nohup`/`pkill`.
- TURN проверять живым пробоем: `python3 scripts/voice_doctor/check_turn.py`.

## Build Commands

```bash
# Server (имя пакета zali_server, с подчёркиванием)
cargo check --manifest-path server/Cargo.toml -p zali_server
cargo run --manifest-path server/Cargo.toml   # http://localhost:3000

# Сервер в Docker (контекст — корень репо, подробности — docs/DOCKER.md)
docker compose up -d --build

# Archiver SDK (Rust)
cargo check --manifest-path sdk/Rust/Cargo.toml

# Windows client
cargo check --manifest-path apps/windows/Cargo.toml

# Веб-ассеты — обязательно ДО сборки macOS/Windows, иначе в бинарник попадёт старый JS
python3 scripts/bundle_web.py

# Standalone browser/PWA — запускать перед bundle_web.py, чтобы web/wasm-pkg/ уже был на месте
scripts/build_web_wasm.sh

# Дерево msg.zalikus.org: сайт (site/) на корне, веб-клиент в /web/, сервис-воркер в корне → dist/site/
# (после build_web_wasm.sh и bundle_web.py; --web-root — собрать из другого чекаута, например чистого worktree)
python3 scripts/build_site_dist.py

# macOS (Swift, основной клиент) — core собирается первым
cd core && cargo build --release && cd ..
swift build --package-path apps/macos
./scripts/build_app.sh                  # ZaliMessenger.app
./scripts/run_macos_app.sh              # удобный все-в-одном скрипт
```

Тесты:
```bash
cd core && cargo test
cargo test --manifest-path server/Cargo.toml   # интеграционные, живут в tests/
# Новый файл в tests/ НЕ подхватывается сам — нужен свой [[test]] (name+path) в server/Cargo.toml
```

Проверки области — `./scripts/{voice,notify,perf,security,crypto,memory,activity}_doctor/run.sh`
(подсказка, какой запускать, приходит хуком при открытии файла области). Данные с живых
устройств: клиенты сами шлют отчёты (кнопка «Отправить диагностику» и автоматически при
сбое звонка/доставки/WS/JS — `web/src/interface/diagnostic_reports.js`), читать —
`python3 scripts/diag_reports.py metrics|list|show` (`ZALI_API_URL`, `ZALI_ADMIN_TOKEN` =
`RELEASE_ADMIN_TOKEN` сервера; `show --cat voice|keys|net|msg|update|app|perf|cache`, `--warn` — срез трейса;
раз в минуту трейс пишет сводки `stats <кат> …` — промахи кеша, версии конвертов, сбои расшифровки,
длительности, — `countStat`/`perfMeasure` в `native_bridge.js`). Логи
шеллов: macOS `zali-debug.log`, Windows `zali-win.log` (оба с ротацией в `.1` на 8 МБ) и рядом только
WARN/ERROR — `zali-errors.log` / `zali-win-errors.log`. Сервер: без `ZALI_LOG_DIR` всё в stdout, с ним —
`server`/`access`/`errors` с суточной ротацией (`server/src/logging.rs`); паники и SQL дольше 250 мс — WARN/ERROR
в журнал. После правки
скиллов, `CLAUDE.md` или констант, на которые они ссылаются, — `python3 scripts/check_docs.py`.

Хуки проекта (`.claude/settings.json`, код в `scripts/hooks/`): `graphify_hint.py` требует graphify
перед поиском/чтением (полный текст первые 2 раза за сессию, потом короткое напоминание);
`skill_hint.py` подсказывает скилл (и подфайл многофайловых скиллов — `voice-calls`, `performance`)
по пути файла; `auto_bundle.py` в конце хода сам пересобирает `bundle_web.py`, если
`web/src` новее бандла; `android_core_reminder.py` после правки `core/`/`sdk/Rust` напоминает
пересобрать `.so` для Android. Версию ставить `python3 scripts/bump_version.py <версия>`.
Сгенерированные `web/app.js`, `Assets.swift` и `Resources/Web/*` **не лежат в git** (`.gitignore`): каждый
коммит тянул за собой по ~2,5 МБ дублей бандла. На свежем клоне — `python3 scripts/bundle_web.py`; сборочные
скрипты (`build_app.sh`, `run_macos_app.sh`, `build_windows_app.ps1`, `build_macos_rust_app.sh`) делают это
сами. В git остались крошечные `BridgeProtocol.generated.swift` и `web/src/modules/native_types.js` — их читают
doctor-проверки и `bridge_check.sh`. От поиска все они скрыты файлом `.ignore`; правь `web/src/`, а сами файлы
читаются по прямому пути как обычно.

Копировать `.env.example` → `.env`, задать реальный `JWT_SECRET` для любого
не-локального деплоя. В git не должны попадать: `zali_messenger.db`, `uploads/`,
`target/`, `apps/macos/.build/`, `dist/`. При странностях SwiftPM после переноса
проекта — удалить `apps/macos/.build` и пересобрать.

## Project Structure

| Path | Role |
|---|---|
| `server/src/` | Axum-сервер, модули по доменам (`auth`, `messages`, `voice`, `updates`, `hash_chain`, `coins`, `treasury`, `realtime`, ...) |
| `web/src/interface.js` + `web/src/interface/` | Весь веб-UI (`ZaliInterface`), общий для браузера и всех нативных WebView. Порядок частей — `web/src/manifest.json` |
| `apps/macos/` | Основной macOS-клиент (AppKit, без SwiftUI) |
| `apps/windows/src/native.rs` + `native/` | Windows-клиент (WRY/TAO); тот же крейт умеет собираться и как экспериментальный macOS Rust-шелл |
| `apps/android/` | Android-шелл — 4-я независимая реализация нативного слоя |
| `core/` | Rust core, статическая `.a` для macOS FFI |
| `sdk/Rust/` / `sdk/Swift/` | Зеркальные реализации формата `.zali` |
| `brand/logo/` | Логотип и генератор иконок всех шеллов: `python3 brand/logo/gen_logo.py --export` пишет web/iOS/macOS `.icns`/Windows `.ico`+RGBA/Android mipmap — руками эти файлы не править |

Подробнее об архитектуре — `docs/ARCHITECTURE.md`. Любой новый или переделываемый экран —
по `docs/UI_GUIDELINES.md` (язык «Фокус», эталоны, токены, чек-лист); остальные дизайн-доки
в `docs/` устарели.

## Backlog: следующие задачи

Записанные пользователем следующие разделы (семейные группы в хабе, группы и каналы
как в Telegram, режим хронологии-«ленты» в зоне ввода) — с желаемым поведением и
открытыми вопросами — в [`docs/TASKS_BACKLOG.md`](docs/TASKS_BACKLOG.md). Прежде чем
браться за пункт, читать его там и обновлять статус в том же файле.

## Git Safety

`git checkout -f` / `pull --ff-only` между ветками с разным набором
отслеживаемых путей уже однажды стёр реально нужный код с диска (файлы жили
только в рабочей копии). Перед такой операцией между ветками — сравнить
`git ls-tree -r <a> --name-only` с `<b>` и насторожиться при исчезающих
директориях или секции `# Legacy ... kept only in the workspace` в
`.gitignore`. Полный разбор инцидента и процедура восстановления — скилл `git-safety`.

## Ситуативные скиллы

Вызывай явно (`Skill`), когда задача касается соответствующей области —
без вызова их содержимое не грузится в контекст:

| Когда | Скилл |
|---|---|
| Публикация релиза, версии, апдейтер, сборка macOS/Windows-дистрибутива | `release-management` |
| Формат `.zali`, доставка сообщений, бинарный мост `API_REQUEST`, обмен ключами (E2E/каналы) | `messaging-protocol` |
| Редактирование/удаление/ответ на сообщение, hash chain переписки | `message-lifecycle` |
| ZaliCoin-карточки, казна сервера | `zalicoin-treasury` |
| macOS Swift-клиент, экспериментальный macOS Rust-шелл | `macos-client` |
| Windows-клиент (`native.rs`) | `windows-client` |
| Android-шелл | `android-client` |
| Структура `web/src/interface.js` (миксины, манифест) и мелкие веб-инварианты | `web-ui-architecture` |
| Голосовые звонки (WebRTC), WS keepalive/heartbeat | `voice-calls` |
| Standalone browser/PWA клиент | `browser-pwa-client` |
| Уведомления (push, toast, badge, focus-детект) | `notifications` |
| Игровой статус «Играет в …» (детектор, `client_activity`, каталог игр) | `game-activity` |
| Производительность (рендер, кеш, память, путь отправки) | `performance` |
| Секьюрити-инварианты (origin pin, креды, секреты) | `security-invariants` |
| Сборка/дистрибуция Windows: cross-compile, installer, трей, автозапуск | `windows-build-distribution` |
| Восстановление после git-инцидента (потеря нетрекаемых файлов) | `git-safety` |
| Проверка изменения в реальном UI | `verify` |
