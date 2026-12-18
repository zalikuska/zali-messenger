# «Войти через Zali» — OAuth 2.0 / OpenID Connect

Zali работает как провайдер входа для сторонних сайтов и приложений — так же, как
«Войти через Google». Сервер — `server/src/oauth.rs`, экран согласия и настройки —
`web/src/interface/oauth.js`, тесты — `tests/oauth.rs`.

## Для разработчика сайта

1. Зарегистрируйте приложение: Zali → Настройки → «Для разработчиков» → «Свои
   приложения» → «Зарегистрировать приложение». Укажите название (его увидят на экране
   входа) и адреса возврата. Получите `client_id` и — для приложения с сервером —
   `client_secret` (показывается один раз; «Секрет» выпускает новый).
2. Подключите любую библиотеку OpenID Connect по адресу discovery:

   ```
   https://msgs.zalikus.org/.well-known/openid-configuration
   ```

| | |
|---|---|
| issuer | `https://msgs.zalikus.org` |
| authorization | `GET /oauth/authorize` |
| token | `POST /oauth/token` |
| userinfo | `GET /oauth/userinfo` |
| JWKS | `GET /oauth/jwks` (RS256) |
| grant | только `authorization_code` |
| PKCE | `S256`; обязателен для приложений «без секрета» |
| аутентификация клиента | `client_secret_basic`, `client_secret_post`, `none` (PKCE) |

### Кнопка

Готовая кнопка «Войти через Zali» (тёмная, лаймовая, светлая; размеры и вариант
«только знак»): `https://msg.zalikus.org/signin-button/` — демо и код для вставки.
Исходники — `site/signin-button/` (`zali-signin.css`, `zali-mark.svg`).

### Scope и что приходит

| scope | claims |
|---|---|
| `openid` | `sub` — постоянный непрозрачный идентификатор (не ник). Плюс `id_token` |
| `profile` | `preferred_username` (ник), `name`, `picture` (если есть аватар), `profile` |
| `email` | `email`, `email_verified: true` — только если почта подтверждена |

Без `scope` — `openid profile`. Других scope нет: переписку, контакты, ключи и монеты
через этот вход получить нельзя. Access-токен живёт час и годится только для
`/oauth/userinfo`. Refresh-токенов нет.

### Пример (Auth.js / NextAuth)

```js
{
  id: 'zali',
  name: 'Zali',
  type: 'oidc',
  issuer: 'https://msgs.zalikus.org',
  clientId: process.env.ZALI_CLIENT_ID,
  clientSecret: process.env.ZALI_CLIENT_SECRET,
  authorization: { params: { scope: 'openid profile email' } },
}
```

### Вручную

```
GET https://msgs.zalikus.org/oauth/authorize
    ?response_type=code&client_id=zc_…&redirect_uri=https://site/cb
    &scope=openid%20profile&state=…&nonce=…
    [&code_challenge=…&code_challenge_method=S256] [&prompt=consent|none]

→ https://site/cb?code=…&state=…&iss=https://msgs.zalikus.org
   (или ?error=access_denied / consent_required / invalid_scope …)

POST https://msgs.zalikus.org/oauth/token   (application/x-www-form-urlencoded)
     grant_type=authorization_code&code=…&redirect_uri=https://site/cb
     + Basic client_id:client_secret  или  client_id=…&code_verifier=…
→ { access_token, token_type: "Bearer", expires_in: 3600, scope, id_token? }

GET https://msgs.zalikus.org/oauth/userinfo   Authorization: Bearer zat_…
```

Код одноразовый, живёт 5 минут. `redirect_uri` сравнивается побайтно с
зарегистрированным; исключение — `http://127.0.0.1`/`localhost` (порт может быть любым,
RFC 8252). Разрешены адреса `https://…`, `http://localhost…` и своя схема в обратной
доменной записи (`org.example.app:/callback`).

`token`, `userinfo`, discovery и JWKS отвечают с CORS для любого сайта (без cookie) —
SPA с PKCE может звать их из браузера.

## Как это устроено

- `GET /oauth/authorize` проверяет клиента и адрес возврата. Не совпало — страница с
  ошибкой (на незарегистрированный адрес мы никого не отправляем). Совпало —
  перенаправление на веб-клиент: `OAUTH_WEB_CLIENT_URL?oauth=<исходный запрос>`.
- Веб-клиент запоминает запрос до входа (в `sessionStorage`, переживает регистрацию),
  после входа показывает экран согласия и отправляет решение `POST /api/oauth/authorize`.
  Повторный вход с тем же набором данных — без вопроса (если нет `prompt=consent`).
  В чужой рамке (`iframe`) экран не показывается.
- Отзыв: Настройки → Аккаунт → «Вход через Zali» → «Отозвать». Выход из Zali и смена
  пароля (`token_version`) тоже гасят выданные access-токены.
- Ключ подписи `id_token` — `oidc_signing_key.pem` в `ZALI_DATA_DIR`, создаётся при
  первом обращении. Не удалять: с новым ключом сайты перечитают JWKS, но токены,
  выданные старым, станут недействительными.

## Настройка сервера

| переменная | по умолчанию (release) | по умолчанию (debug) |
|---|---|---|
| `OAUTH_ISSUER` | `https://msgs.zalikus.org` | `http://localhost:3000` |
| `OAUTH_WEB_CLIENT_URL` | `https://msg.zalikus.org/web/` | `http://localhost:8090/` |

nginx перед API должен пропускать `/oauth/*` и `/.well-known/openid-configuration`
к серверу (а не только `/api/*`).
