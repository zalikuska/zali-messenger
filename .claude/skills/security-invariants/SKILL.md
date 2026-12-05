---
name: security-invariants
description: Секьюрити-инварианты — origin pin нативных мостов, аутентификация, секреты. Использовать при правках навигации WebView/WRY/Android, auth.rs или хранения ключей.
---

# Безопасность — инварианты, которые нельзя терять

`./scripts/security_doctor/run.sh` проверяет их статически, `tests/security.rs`
— поведением. Запускать после правок в нативных шеллах, в `server/src/auth.rs`
и в рендеринге веб-UI.

## Origin pin: чужая страница не должна попасть на нативный мост

Нативный мост привязан к **вебвью, а не к документу**:
`window.webkit.messageHandlers` (macOS/iOS), `window.ipc` (WebView2/WRY),
`addJavascriptInterface` (Android) достаются любой странице, оказавшейся во
фрейме. Через мост доступны токен сессии, ключи разговоров, отправка
сообщений и запись на диск. Поэтому навигация в каждом шелле ограничена
собственным документом, всё остальное уходит в ОС:

| Шелл | Где | Что разрешено во фрейме |
|---|---|---|
| macOS | `WebView.swift` → `decidePolicyFor` + `isAppOriginURL` | `http://localhost`, `about:`, `blob:` |
| iOS | `WebView.swift` → `decidePolicyFor` | `file:` (бандл), `about:`, `blob:` |
| Android | `MainActivity.kt` → `shouldOverrideUrlLoading` + `isBundledOrigin` | `file:///android_asset/web/` |
| Windows/Rust | `main.rs` → `with_navigation_handler` + `with_new_window_req_handler` | `zali://localhost`, `https://zali.localhost` |

**Политика запрещает по умолчанию.** Правило, которое перечисляет плохое и
падает в `allow`, не пинит ничего. `http/https/mailto/tel` отдаются
системному браузеру (`NSWorkspace` / `UIApplication` / `Intent.ACTION_VIEW` /
`open_external_url`), остальное отменяется.

До 2026-08-22 навигация не была ограничена нигде. На Android хватало обычной
ссылки в сообщении: `openExternalLink` там no-op (нет capability
`openExternalUrl`), тап уводил вебвью на страницу атакующего вместе с
`ZaliAndroidBridge`.

Там же: доступ к камере/микрофону выдаётся только главному фрейму известного
origin, на Android — ещё и по списку ресурсов (было `request.grant(request.resources)`
— выдавал что попросят и кому попросят).

## «Общий браузер»: вебвью без моста

Активность звонка «Общий браузер» (`SharedBrowser.swift`, `native/media/shared_browser.rs`) — **отдельный**
WKWebView/WebView2, который ходит на любые сайты. Он обязан оставаться без моста: ни
`WKScriptMessageHandler`/`with_ipc_handler`, ни init/user-скриптов приложения, ни общего хранилища с
главным вебвью (свой `WKWebsiteDataStore` / каталог WebView2). Туда же: только http(s), закрыты loopback и
локальная сеть (иначе участники звонка ходили бы по сети запустившего и к мосту медиа на 127.0.0.1),
загрузки, файлы, разрешения; ввод участников фильтруется дважды (без вставки/копирования буфера
обмена запустившего). Подробности — `voice-calls/native-capture.md`.

## Вложенные фреймы: мост и document-start только верхнему

Origin pin не защищает от фрейма, который собирает сам UI: песочница аддона —
`<iframe sandbox="allow-scripts" srcdoc>` внутри того же вебвью. Мост виден и ей,
а WebView2 (`with_initialization_script`) и Android
(`addDocumentStartJavaScript(…, setOf("*"))`) выполняют document-start скрипты во
**всех** фреймах — а они кладут в `window` токен сессии, ключи переписок и
приватный ключ устройства. Поэтому (с 0.2a49.13):

| Шелл | Как |
|---|---|
| macOS Swift | все `WKUserScript` с `forMainFrameOnly: true`, хендлер отбрасывает `!isMainFrame` |
| Windows/WRY | init-скрипт завёрнут `top_frame_only_script` (`native/frame_guard.rs`), `handle_ipc_message` требует `bridgeNonce` |
| Android | `documentStartScript()` выходит при `window.top !== window`, `postMessage` требует `bridgeNonce` |
| веб | `bootstrap.js` забирает `__ZALI_BRIDGE_NONCE__` в замыкание, удаляет из `window` и шлёт в каждом сообщении |

Шелл, где это сделано, объявляет capability `addonFrames`; без неё веб аддоны не
запускает. iOS её не объявляет (хендлер там `isMainFrame` не проверяет).
Проверяет `security_doctor`, раздел «Frame isolation».

## Учётные данные

- **JWT не принимается из query-строки.** Query попадает в логи обратного
  прокси, историю браузера и `Referer`, токен живёт 7 дней. Для WS —
  одноразовый тикет (`/api/auth/ws-ticket`, 30 секунд, сгорает при первом
  использовании) — существует ровно потому, что браузер не может поставить
  `Authorization` на WS-хендшейк.
- **Два независимых бюджета логина.** По (логин, IP) — против подбора пароля
  к одному аккаунту. По IP отдельно и только по неудачам — против password
  spray по списку логинов, который первый бюджет не видит вообще (каждая
  попытка в своей корзине), а список аккаунтов и так отдаётся любому
  залогиненному через `/api/users`.
- **Длина пароля не логируется.**
- `ALLOW_GUEST_MODE=true` — это не «упрощённый вход», а отключение
  аутентификации: любой запрос без токена выполняется от имени `Zalikus`.
  Сервер пишет предупреждение при каждом старте. В `.env.example` значение по
  умолчанию было `true` до 2026-08-22 — проверять env боевого сервера (см.
  `CLAUDE.local.md`).
  **Деньги гостю недоступны:** любой хендлер, который двигает монеты (`coins.rs`,
  `treasury.rs`, `raffles.rs`, `addons.rs`, `addon_store.rs`), берёт экстрактор
  `VerifiedUser` (`auth.rs`, без гостевого фолбэка), а не `AuthenticatedUser`. Новый
  денежный маршрут — тоже `VerifiedUser`; проверяют `tests/guest_money.rs` (список
  денежных маршрутов дополнять там же) и `security_doctor` (`money handlers never take
  the guest-capable extractor`). Сервер не стартует с `ALLOW_GUEST_MODE=true` на не-loopback
  `BIND_ADDR`/сокете systemd (`guest_mode_bind_allowed`, обход — `ZALI_GUEST_MODE_I_UNDERSTAND=true`).
- `null` в `ALLOWED_ORIGINS` отфильтровывается на старте: это origin
  песочничного iframe, `data:`- и `file:`-документа, а CORS работает с
  `allow_credentials(true)`. В `.env.example` он тоже стоял.

## Инварианты `server/src/` (auth/servers/roles/devices)

Модули по доменам (`auth.rs`, `contacts.rs`, `servers.rs`, `channels.rs`,
`roles.rs`, `messages.rs`, `assets.rs`, `realtime.rs`, `storage.rs`, `util.rs`,
`devices.rs`, `voice.rs`, `push.rs`, `updates.rs`, `conversation_keys.rs`,
`hash_chain.rs`); реэкспортируются в корень крейта (`pub(crate) use x::*;`),
`use crate::{...}` работает отовсюду. Инварианты, установленные недавними
security-фиксами — не ломать при рефакторинге:
- `ensure_server_member` использует `ON CONFLICT DO NOTHING` — никогда не
  понижает существующие роли; для явного обновления роли — `upsert_server_member`.
- `revoke_device` оборачивает проверку счётчика активных устройств + UPDATE в
  `BEGIN IMMEDIATE`-транзакцию.
- SQL `join_server_link` не содержит `OR id = ?`; приватные серверы
  (`is_public == 0`) не находятся вовсе: запрос ищет только `is_public = 1`, ответ 404 (с 2026-11-18).
- Пароли ограничены 72 байтами при регистрации (защита от тихой обрезки bcrypt).
- `approve_device` отклоняет самоодобрение (`target_id == actor_id`).
- Удаление файлов в `delete_server` происходит **после** коммита транзакции.

## Секреты на сервере

Сервер не хранит ключей переписок. Реестр (`conversation_key_registry`)
держит SHA-256-отпечаток, не ключ. Легаси-таблица `conversation_keys` с
колонкой `key_value` (настоящий AES-ключ, открытым текстом, рядом с
шифротекстом, который он открывает) удаляется при старте, а не просто не
используется — неиспользуемая таблица всё равно читаемая.

## Что остаётся незакрытым (осознанно)

Список известных, осознанно не закрытых слабостей — в приватном скилле `zali-ops-open-risks` (не в
git, репозиторий публичный). Сверяться с ним перед любой правкой в крипто,
релизах и авторстве сообщений.


## Аудит 2026-10-11: что закрыто и как не потерять

Проверяет `security_doctor` (раздел `audit 2026-10-11`, `app frames and releases`)
и `tests/security.rs`, `tests/addons.rs`.

- **`JWT_SECRET`-заглушка.** Релизный бинарник паникует на `CHANGE_ME…`,
  повторяющихся символах (`is_weak_jwt_secret`). `.env.example` держит пустой.
  Релизный `ALLOWED_ORIGINS` по умолчанию — только `https://msgs.zalikus.org` и
  `zali://localhost` (localhost-порты — только debug-сборка).
- **Cookie без Origin-чека — это CSRF и CSWSH с соседних поддоменов.** Запрос с
  cookie допускается без `Origin` или с `Origin` из allowlist
  (`cookie_origin_allowed` в `auth.rs`, до проверки токена). Bearer не затронут.
- **Пароль = парольная фраза облачного vault — только у аккаунтов старой схемы
  (`password`).** Смена пароля там (`POST /api/auth/password`, `changePassword()` в
  `auth.js`) обязана: синхронизировать vault под старым паролем, сменить на сервере,
  затем опубликовать vault под новым (`syncCloudVaultPackage({ force: true })`) и
  перезапечатать unlock-secret новым токеном. У переведённых (`derived-v1`, ниже) фраза
  vault — из DEK, смена пароля её не трогает, но `applySession` на новом токене её
  сбрасывает — вернуть (`accountVaultSecret`) и перезапечатать.
- **Политика пароля** — `password_policy_error` (≥ 8, ≤ 72 байт, не логин, не из
  `COMMON_PASSWORDS`); один и тот же код на регистрации и при смене. У `derived-v1`
  сервер пароля не видит — та же политика на клиенте (`localPasswordPolicyError`).

## Вход без пароля на сервере (`derived-v1`, 2026-12-04)

`docs/ACCOUNT_KEYS_PLAN.md`, сервер — `server/src/account_keys.rs`, клиент —
`web/src/interface/account_keys.js`, проверки — `tests/account_keys.rs` и
`scripts/crypto_doctor/check_account_keys.mjs`.

- **Пароль не покидает веб-слой.** Клиент выводит `Argon2id(NFC(пароль), соль)` →
  HKDF → `authKey` (уходит в поле `password`, сервер хранит его bcrypt) и `vaultKey`
  (только на устройстве, открывает DEK связки ключей аккаунта). Нативный мост
  `AUTH_REQUEST` получает готовое тело (`body`), пароля в нём нет; macOS свой путь
  входа больше не имеет.
- **Откат схемы отвергается до отправки.** Клиент запоминает схему и параметры по
  логину (`zali_auth_kdf_v1`): `scheme: password` для уже переведённого аккаунта, `m`/`t`
  слабее запомненных, ниже нижней границы (`19 MiB, t=2`) или выше верхней — вход
  отменяется (`checkAuthParams`). Пока путь `password`/`upgrade` существует, захваченный
  сервер может выманить пароль у не переведённого или нового устройства — закрывает
  фаза 9.
- **`/api/auth/params` не раскрывает существование логина:** незнакомому имени —
  стабильная фальшивая соль `HMAC(jwt_secret, …)` и параметры по умолчанию.
- **Старый клиент на переведённом аккаунте получает 426**, а не 401: вход
  (`authScheme` обязателен), смена и сброс пароля без `kdf`.
- **Связка — только по ревизии** (`expectedRevision`, 409 при гонке); новая версия ключа
  аккаунта = max+1. Ключ восстановления оборачивает тот же DEK; ротация меняет DEK и
  сбрасывает его (`wrapRecovery: "-"`).
- **Конверт v4** сервер принимает аккаунту только с ключом аккаунта и сам пишет
  отправителем `account:<логин>` — подделать отправителя телом нельзя.
- **Коды приглашений** — 64 бита, провалы считаются на человека
  (`invite_attempt_reserve` — слот резервируется до проверки, `invite_attempt_release` на успехе); старые 8-символьные коды продолжают работать.
- **WS:** кадр ≤ 256 КиБ, ≤ 24 соединений на человека, ≤ 400 входящих событий за
  10 с на соединение. Загрузки/аватары/ws-ticket — `rate_allow` на человека.
- **IPv6-лимиты считаются по /64** (`rate_bucket_ip`).
- **Push endpoint** проверяется и по имени, и по резолву (`endpoint_resolves_public`).
- **Релизы подписаны.** `/api/version` отдаёт `signature` (ES256 официального
  ключа над `zali-release-sig:v1\n<платформа>\n<версия>\n<sha256>\n<url>`).
  Клиент (`updates.js` → `verifyReleaseSignature`) не выдаёт ссылку на скачивание
  без валидной подписи и перепроверяет её перед загрузкой. Подписывает
  `scripts/release_sign.py`; формат держат вместе: он, `updates.rs`, `updates.js`.
- **Фреймы страницы** — `frame-src about: blob: data:` в `index.html`: политика
  родителя блокирует навигацию фрейма аддона на внешний адрес (проверено в браузере:
  `securitypolicyviolation frame-src`). Не добавлять в приложение `<iframe>` с
  внешним адресом без пересмотра этого правила.

## Аудит 2026-11-16: что закрыто и как не потерять

- **Секрет устройства.** `X-Zali-Device-ID` публичен, поэтому одобрение, отзыв,
  перерегистрация существующего устройства и `GET /api/key-envelopes` требуют
  `X-Zali-Device-Secret` (SHA-256 в `account_devices.secret_hash`, TOFU —
  `verify_device_secret` в `devices.rs`). Клиент держит секрет в identity
  (`deviceSecret`), шлёт его в `apiHeaders` при `includeDeviceId`. Отозванное
  устройство повторной регистрацией не воскресает (`device_revoked`); на 403 клиент
  заводит новый deviceId (`bootstrapDeviceTrust`). `get_key_envelopes` требует `deviceId`.
- **Выплата из аддона** — только свои незрелые взносы (`user_payout_allowance`);
  особого права у официального аддона нет. `register_official` отвергает подпись
  старше `addon_registry.official_signed_at` (`stale_signature`).
- **Иерархия сервера:** над менеджерами и правами `can_manage`/`can_manage_roles`/
  `can_manage_treasury` властен только владелец (`is_server_owner`,
  `role_change_needs_owner`). Роль меняется только существующему участнику.
  Инвайт гаснет, когда автор больше не может приглашать.
- **Архив .zali:** `e_size` сверяется с остатком до выделения памяти; при заданном
  пароле незашифрованный архив отвергается (Rust и обе копии Swift). PBKDF2 в
  `ZALIENCv3` — не больше 1 000 000 итераций.
- **Нативные шеллы:** адрес API из `NETWORK_CONFIG` — https или http только для
  частной сети; смена хоста сбрасывает токен. Подпись релиза macOS/Windows
  проверяется нативно (ключ вшит), хэш сверяется повторно перед установкой; скрипт
  перезапуска macOS получает пути аргументами.
- **Звонки:** сервер не ретранслирует offer/answer/ICE в звонящей `dm`-комнате;
  клиент отвергает ранний offer и в `calling`. DM-комната — не больше трёх сегментов.
- **Аддон-песочница:** каждый RPC несёт случайный `token` экземпляра
  (`rpcToken`), `<script>` SDK удаляет себя до кода аддона.
- `TRUSTED_PROXY_MODE` верит `X-Real-IP` только от loopback-пира.

## Аудит 2026-11-18: что закрыто и как не потерять

Проверяет `security_doctor`, раздел `audit 2026-11-18` (server, web, native shells).

- **Цвета — только hex на сервере** (`util::hex_color`, роли и серверы, при записи и
  выдаче), а на клиенте `safeCssColor` не пропускает `" ' ; { } < > \` и всё равно
  оборачивается в `esc()`. Цвет роли уходил в `style` сырым — XSS менеджера на владельца.
- **Властные права** (`can_manage`, `can_manage_roles`, `can_manage_treasury`) —
  `role_grants_manage`/`member_is_privileged`: назначает, снимает и правит только владелец.
- **Кастомная роль в канале** наследует строку базовой роли (`admin`, если есть
  «Управление», иначе `member`) и не больше своих серверных прав —
  `resolve_channel_role_perms` в проверке доступа, списке каналов и живой доставке.
- **`join_server_link`** ищет только `is_public = 1`, двумя запросами, без `OR id = ?`.
- **Голос**: `revalidate_server_voice` после kick/leave, смены роли и прав роли/канала,
  удаления канала/сервера; выселенному — `voice_error` `access_revoked`.
- **Живые сокеты**: смена пароля, `/api/auth/logout`, отзыв устройства и блокировка
  закрывают WS (`disconnect_user_sockets`); отозванное устройство не открывает новый;
  блокированному голосовые WS-события не принимаются (`moderation::is_suspended`).
- **Жалоба на ЛС** (`verification = "reporter"`) не наказывает автоматически — только review.
- **Лимиты**: неудачный вход резервирует слот до bcrypt (по IP и по аккаунту); счётчик
  неверных инвайтов так же; правка сообщения — `rate_allow` + общий бюджет МиБ; профили,
  контакты, диагностика — `rate_allow`; FCM — не больше 20 токенов на аккаунт; Web Push —
  только известные пуш-сервисы (`is_known_push_service`); ws-тикет — только на `/ws`.
- **Звонок из URL** (`?call=`) принимается только с одноразовым nonce service worker'а
  (Cache API `zali-call-nonce`); на Android — с секретом установки в PendingIntent
  (`CallNotifier.isTrustedCallIntent`), MainActivity экспортирована.
- **Адрес сервера**: WS только на хосте API (web, macOS, Windows); смена хоста API при
  входе — подтверждение и выход (`networkHostChangeNeedsLogout`).
- **Выход** шлёт `SET_SESSION` в шелл (иначе тот подставлял токен при перезапуске) и по
  выбору забывает быстрый вход.
- **Нативные шеллы**: origin сравнивается целиком (Windows `strip_prefix`, macOS
  `http://localhost` без порта); старый подписанный релиз не ставится
  (`is_newer_version`/`isNewerVersion`); `ControlServer` отвергает отрицательную длину;
  фильтр общего браузера macOS — `inet_aton`.
- **RPC аддона — только через `MessageChannel`**: SDK передаёт порт до кода аддона
  (`zali-addon-port`, один раз, с `rpcToken`), хост отвечает только в порт. Ответ через
  `window.postMessage(…, '*')` доставался документу, на который фрейм успел уйти.

## Почта аккаунта и сброс пароля (2026-11-19)

`server/src/account_email.rs`, `mailer.rs`, клиент — `web/src/interface/account_email.js`,
публичное описание — `docs/MAIL.md`. Проверяют `tests/account_email.rs`, `tests/history_recovery.rs`.

- В `users.email` — только подтверждённый кодом адрес, уникальный (частичный индекс);
  занятость адреса раскрывается только после кода из этого ящика (409 на confirm).
- Привязка/смена почты — только с текущим паролем; смена гасит заявку сброса
  (`delete_challenge(PURPOSE_RESET)`) и шлёт уведомление на прежний адрес.
- Код — HMAC (ключ из `JWT_SECRET`, в сообщении id заявки), сравнение за постоянное
  время, 5 попыток на код, 15 минут. Попытка списывается одним `UPDATE … RETURNING`.
- Сброс: ответ на запрос одинаков и мгновенен (поиск и письмо — `tokio::spawn`);
  неверный/устаревший/сгоревший код — один текст. Верный код → одноразовый токен
  (SHA-256 в базе), гасится `DELETE` в той же транзакции, что меняет пароль.
- Новый пароль по почте: `token_version + 1`, `disconnect_user_sockets`, удаление
  `account_vault_events` (зашифрованы забытым паролем — иначе `syncCloudVaultPackage`
  навсегда отказывался бы публиковать ключи).
- Лимиты писем — в таблице `email_send_log`, а не в `login_attempts`: свип `login()`
  чистит записи старше `RATE_LIMIT_WINDOW_SECS`, часовой бюджет там не жил бы.
- Прямая доставка (`MAIL_TRANSPORT=direct`) соединяется только с публичными адресами
  MX (`push::is_public_ip`), на проверенный IP, имя — только для TLS. Relay без TLS —
  только loopback. Битая настройка выключает почту целиком.
- В письмах нет ссылок; коды и токены не логируются, адреса — маской.
- «Восстановить переписку» (`history_recovery.rs`): клиент собеседника отвечает только
  если `scope === dm:<я>:<спросивший>`; тот же контроль добавлен в
  `handleKeyRepublishRequest` — раньше подменённый кадр с чужим `requester` увёл бы
  ключи личной переписки.
- Значки сайтов (`server/src/favicons.rs`, `GET /api/favicon/:host`) — исходящие запросы по
  адресу из чужого ввода, то есть SSRF. Держится на пяти вещах, ни одну не снимать: хост
  отдаётся только если он сейчас в ссылках чьего-то профиля (не открытый прокси); имя
  резолвится в публичные адреса (`push::is_public_ip`) и соединение идёт на проверенный
  IP, порты только 80/443; редиректы ручные, до трёх, каждый проверяется заново; потолки
  (страница 256 КБ, значок 128 КБ, 12 с, 4 одновременно, 60 в минуту на человека); отдаётся
  только растр, тип — по первым байтам, SVG отбрасывается (скрипты с нашего домена).
  `ZALI_FAVICON_TEST_ORIGIN` читается только при `debug_assertions` — в релизе не работает.
  Клиент на чужие сайты не ходит сам: favicon оттуда был бы «пикселем слежки».
- Обложки игр (`server/src/game_art.rs`, `GET /api/game-art/:name`) — тот же класс, что значки
  сайтов: название берётся только из `user_game_history` (произвольный поиск по SteamGridDB
  и расход его лимитов закрыты), без `STEAMGRIDDB_API_KEY` ручка молча отвечает 404, ключ
  уходит заголовком `Authorization` и в клиент не попадает, картинка — только с
  `*.steamgriddb.com` через `fetch_public_with` (публичные адреса, ручные редиректы,
  потолки), отдаётся только растр.
