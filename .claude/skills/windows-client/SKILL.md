---
name: windows-client
description: Windows-клиент, apps/windows/src/native.rs — центральный IPC-мост, HTTP-запросы, таймауты, лимиты скачивания. Использовать при правках handle_ipc_message или API_REQUEST на Windows.
---

# Windows client (`apps/windows/src/native.rs`)

- `handle_ipc_message` — центральная точка входа нативного моста.
- URL path segments для динамических значений — только через
  `reqwest::Url::path_segments_mut().push()`, никогда `format!()`-интерполяция.
- `perform_api_request` блокирует `..`, `%2F`, `%5C` в путях.
- **`API_REQUEST` обязан учитывать `timeoutMs` из payload**
  (`api_request_timeout` → `perform_api_request_with_timeout`), как macOS
  `performApiRequest` и Android `NativeBridge`. До этого любой мостовой запрос
  на Windows обрывался через 12 с `api_http_client()`, хотя веб для бинарных
  тел просит 120 с (`TRANSFER_REQUEST_TIMEOUT_MS`) — на медленном канале
  аватар и баннер сервера после выбора файла просто не ставились.
- **Отправка сообщения — две попытки** (`upload_message_with_progress`, 2026-12-07): первая по
  своему пулу `upload_http_client()` с потолком `upload_attempt_timeout` (10 с + тело при
  256 КБ/с), транспортный сбой → вторая по `fresh_upload_client()` без пула (60 с + тело при
  32 КБ/с). Раньше таймаута у отправки не было вовсе: запрос в соединение, умершее без FIN,
  висел до TCP-таймаута ядра. Дубль склеивает сервер по `client_id`. Зеркало — macOS
  `NetworkService.uploadMessage`, Android `startUploadAttempt`.
- Скачивание аватара и файлов сообщений — стриминговые байтовые счётчики
  (потолки 100 МБ и 512 МБ соответственно).
- `decode_data_url` — жёсткий потолок 100 МБ до любого разбора.
- **Кеш сообщений — не в `native_config.json`** (2026-12-08, `native/attachment_store.rs`): текстовая копия —
  `MessageCache/<ключ>.json`, байты вложений — `ATTACHMENT_STORE` по файлу, всё на потоке `zali-cache-io`
  (`enqueue`). Возможность — `save_message_cache` (в JSON `saveMessageCache`), не `message_cache`: под
  прежним именем веб копию не слал. Поля `message_cache*` в `PersistedConfig` — `skip_serializing`, только
  перенос. Тесты не пишут в данные приложения (`tests::BASE`): на macOS их делит Swift-клиент.
- Для форматов бинарного ответа (`is_textual_content_type`) и общего протокола
  `.zali`/E2E-ключей — скилл `messaging-protocol`. Для origin pin навигации в
  WRY — скилл `security-invariants`. Для сборки/дистрибуции (installer, трей,
  автозапуск, cross-compile) — скилл `windows-build-distribution`.

- **Геопозиция «Карты» — `native/geo.rs`** (2026-12-18, `GEO_WATCH`, возможность `nativeGeo`, фича
  `Devices_Geolocation` крейта `windows`). `Geolocator` живёт в своём потоке `zali-geo` с MTA: ждать
  `RequestAccessAsync().get()` в потоке окна (STA) нельзя. Точки — `AppEvent::EvaluateScript` в
  `window.receiveNativeGeo`. Проверено только `cargo xwin check`; у неупакованного Win32-приложения
  доступ даёт переключатель «Разрешить классическим приложениям доступ к расположению» — выключен →
  `denied`, веб показывает отказ.

## Кружок непрочитанного на панели задач (`native/taskbar_badge.rs`)

Растеризация вынесена в `native/badge_render.rs` (чистый код, `cargo test badge_render`
работает на любой платформе); `taskbar_badge.rs` отдаёт ей только размер по DPI
окна и маску цифр из GDI.

- **Цвет — парами (r, g, b), упаковка в одном месте (`pack`).** DIB 32 bpp — это
  `0xAARRGGBB`; прежняя константа `0xFF2A2AE6` («красный» в голове автора) была
  R=0x2A, B=0xE6, то есть синей. Тест `the_badge_is_red_not_blue` держит это.
- **Размер от DPI окна** (`GetDpiForWindow` → `badge_size_for_dpi`: 16/20/24/32),
  а не константа 16: на 150–200 % оболочка растягивала 16 px и значок был
  «пиксельным».
- **Края и цифры сглажены:** круг — суперсэмплинг 4×4, цифры — Segoe UI Bold через
  GDI (`ANTIALIASED_QUALITY`, серый на чёрном → карта покрытия). Блоки 3×5 не
  возвращать. Пиксели в DIB — **предумноженные**.
- Живой Windows этот рендер не видел (проверено только компиляцией под
  `x86_64-pc-windows-msvc` и тестами `badge_render`).
