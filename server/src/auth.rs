//! Authentication: JWT issuing/validation, the AuthenticatedUser extractor,
//! register/login/logout, /me endpoints, WS tickets, and login rate limiting.

use crate::{
    is_valid_username, AppState, AuthPayload, AuthResponse, Claims, CloudVaultSyncPayload,
    MeResponse, WsTicketRecord, WsTicketResponse,
};
use axum::{
    extract::ConnectInfo,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::IntoResponse,
    Json,
};
use chrono::Utc;
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use sqlx::{sqlite::SqlitePool, Row};
use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::task;
use tracing::{error, info, warn};
use uuid::Uuid;

pub(crate) const AUTH_COOKIE_NAME: &str = "zali_auth";
pub(crate) const JWT_ISSUER: &str = "zali-server";
pub(crate) const JWT_AUDIENCE: &str = "zali-messenger";
pub(crate) const DUMMY_BCRYPT_HASH: &str =
    "$2b$12$C6UzMDM.H6dfI/f/IKcEeOe6uT6yQWQfC1k1j6fQJxE1u3N0EdD6W";
// ============================================================
// AUTH EXTRACTOR
// ============================================================

pub(crate) struct AuthenticatedUser(pub(crate) String);

#[axum::async_trait]
impl axum::extract::FromRequestParts<Arc<AppState>> for AuthenticatedUser {
    type Rejection = (StatusCode, &'static str);

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let username = authenticate_parts(parts, state, true).await?;
        // Временные ограничения и приостановка аккаунта (moderation.rs): изменяющий
        // запрос отклоняется здесь, до любого обработчика. Чтение не проверяется.
        if let Some(code) =
            crate::moderation::blocked_action(state, &username, &parts.method, parts.uri.path())
        {
            return Err((StatusCode::FORBIDDEN, code));
        }
        crate::logging::note_user(&parts.extensions, &username);
        Ok(AuthenticatedUser(username))
    }
}

/// Как `AuthenticatedUser`, но **без гостевого фолбэка**: допускает только запрос
/// с настоящим токеном (Bearer, cookie, WS-тикет). Нужен каждому обработчику, который
/// двигает деньги (ZaliCoin, казна сервера и аддонов, розыгрыши, магазин аддонов):
/// при `ALLOW_GUEST_MODE=true` анонимный запрос иначе превращался бы в `Zalikus` со
/// всем его балансом. Новый денежный хендлер берёт этот тип, а не `AuthenticatedUser`.
pub(crate) struct VerifiedUser(pub(crate) String);

#[axum::async_trait]
impl axum::extract::FromRequestParts<Arc<AppState>> for VerifiedUser {
    type Rejection = (StatusCode, &'static str);

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let username = authenticate_parts(parts, state, false).await?;
        if let Some(code) =
            crate::moderation::blocked_action(state, &username, &parts.method, parts.uri.path())
        {
            return Err((StatusCode::FORBIDDEN, code));
        }
        crate::logging::note_user(&parts.extensions, &username);
        Ok(VerifiedUser(username))
    }
}

/// Предупреждение об отвергнутом токене — не чаще раза в 5 минут на IP: клиент с
/// протухшим токеном опрашивает сервер каждые несколько секунд и раньше давал
/// сотни одинаковых строк в минуту. `repeats` — сколько таких же было подавлено.
fn warn_throttled(parts: &axum::http::request::Parts, kind: &str, message: &str) {
    let ip = parts
        .extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|c| c.0.ip().to_string())
        .unwrap_or_default();
    if let Some(repeats) = crate::logging::throttled(&format!("{kind}:{ip}"), std::time::Duration::from_secs(300)) {
        warn!(ip = %ip, repeats, "{message}");
    }
}

async fn authenticate_parts(
    parts: &mut axum::http::request::Parts,
    state: &Arc<AppState>,
    allow_guest: bool,
) -> Result<String, (StatusCode, &'static str)> {
    {
        async fn validate_token(token: &str, state: &Arc<AppState>) -> Result<String, StatusCode> {
            let validation = jwt_validation();
            let token_data = decode::<Claims>(
                token,
                &DecodingKey::from_secret(&state.config.jwt_secret),
                &validation,
            )
            .map_err(|_| StatusCode::UNAUTHORIZED)?;
            let claims = token_data.claims;
            if claims.iss != JWT_ISSUER || claims.aud != JWT_AUDIENCE {
                return Err(StatusCode::UNAUTHORIZED);
            }
            let token_version =
                sqlx::query_scalar::<_, i64>("SELECT token_version FROM users WHERE username = ?")
                    .bind(&claims.sub)
                    .fetch_optional(&state.db)
                    .await
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
                    .ok_or(StatusCode::UNAUTHORIZED)?;
            if token_version != claims.token_version {
                return Err(StatusCode::UNAUTHORIZED);
            }
            Ok(claims.sub)
        }

        // 1. Try Authorization: Bearer <token> header
        if let Some(auth_header) = parts.headers.get("Authorization") {
            if let Ok(auth_str) = auth_header.to_str() {
                if let Some(token) = auth_str.strip_prefix("Bearer ") {
                    match validate_token(token, state).await {
                        Ok(username) => return Ok(username),
                        Err(_) => {
                            warn_throttled(parts, "jwt", "Получен невалидный JWT-токен");
                            return Err((StatusCode::UNAUTHORIZED, "Invalid or expired token"));
                        }
                    }
                }
            }
        }

        // 2. Try HttpOnly cookie
        if let Some(cookie_header) = parts.headers.get(header::COOKIE) {
            if let Ok(cookie_str) = cookie_header.to_str() {
                if let Some(token) = cookie_str
                    .split(';')
                    .find_map(|part| part.trim().strip_prefix(&format!("{}=", AUTH_COOKIE_NAME)))
                {
                    // Cookie уходит браузером и со страниц «своего» сайта (соседние
                    // поддомены того же домена): SameSite=Lax их не отсекает. Без
                    // этой проверки такая страница слала бы от имени человека
                    // multipart-загрузки (простой content-type, без preflight) и
                    // открывала WebSocket с его cookie. Bearer-заголовок страница
                    // чужого происхождения подставить не может, его не трогаем.
                    if !cookie_origin_allowed(&parts.headers, &state.config.allowed_origins) {
                        warn!("Cookie-запрос с недоверенным Origin отклонён");
                        return Err((StatusCode::FORBIDDEN, "Origin not allowed"));
                    }
                    match validate_token(token, state).await {
                        Ok(username) => return Ok(username),
                        Err(_) => {
                            warn_throttled(parts, "jwt-cookie", "Получен невалидный JWT-cookie");
                            return Err((StatusCode::UNAUTHORIZED, "Invalid or expired token"));
                        }
                    }
                }
            }
        }

        // 3. Single-use WS ticket in the query string.
        //
        // Only the ticket is accepted here, never the JWT itself. A query string
        // is the one place a credential must not be: it is written verbatim into
        // the reverse proxy's access log, kept in browser history, and forwarded
        // in `Referer` — and this JWT is a 7-day full-account bearer credential,
        // so one log line is a week of account takeover. The ticket exists
        // precisely because a browser cannot set `Authorization` on a WebSocket
        // handshake: it is single-use, expires in 30 seconds, and is consumed
        // by `take_valid_ws_ticket` on first sight.
        //
        // `token`/`auth`/`access_token` used to be accepted here too. No client in
        // this repo has ever sent them (macOS, Windows, Android, iOS and the
        // browser build all use the header, the cookie or a ticket), so this is
        // removal of an unused path, not a behaviour change — see
        // tests/security.rs::jwt_in_query_string_is_rejected.
        // Тикет — только для WS-хендшейка: на остальных маршрутах он попадал бы в
        // access-лог прокси вместе с путём запроса (аудит 2026-11-18).
        let ws_route = parts.uri.path() == "/ws";
        if let Some(query) = parts.uri.query().filter(|_| ws_route) {
            for pair in query.split('&') {
                if let Some((key, value)) = pair.split_once('=') {
                    if key == "ticket" && !value.trim().is_empty() {
                        if let Some(username) = take_valid_ws_ticket(state, value) {
                            return Ok(username);
                        }
                        warn_throttled(parts, "ws-ticket", "Получен невалидный ws-ticket");
                        return Err((StatusCode::UNAUTHORIZED, "Invalid or expired token"));
                    }
                }
            }
        }

        // 2. Guest fallback only when explicitly enabled
        if allow_guest && state.config.allow_guest_mode {
            return Ok("Zalikus".to_string());
        }

        Err((StatusCode::UNAUTHORIZED, "Authentication required"))
    }
}

/// Запрос с cookie допускается без `Origin` (не браузерный клиент или запрос того
/// же происхождения) либо с `Origin` из `ALLOWED_ORIGINS`.
pub(crate) fn cookie_origin_allowed(headers: &HeaderMap, allowed: &[String]) -> bool {
    match headers.get(header::ORIGIN).and_then(|value| value.to_str().ok()) {
        Some(origin) => allowed.iter().any(|candidate| candidate == origin.trim()),
        None => !headers.contains_key(header::ORIGIN),
    }
}

/// Скользящее окно (то же, что у входа, `RATE_LIMIT_WINDOW_SECS`): `false`, если
/// ключ уже исчерпал `max` обращений. Ключи с префиксом не пересекаются со
/// счётчиками входа.
pub(crate) fn rate_allow(state: &AppState, key: String, max: usize) -> bool {
    let window = Duration::from_secs(state.config.rate_limit_window_secs);
    let now = Instant::now();
    let mut attempts = state.login_attempts.entry(key).or_default();
    attempts.retain(|t| now.duration_since(*t) < window);
    if attempts.len() >= max {
        return false;
    }
    attempts.push_back(now);
    true
}

/// Бюджет с весом и своим окном: `weight` обращений разом (например, мегабайты
/// загрузки). Хранится в тех же счётчиках, что и `rate_allow`, ключи с префиксом.
pub(crate) fn rate_allow_weighted(state: &AppState, key: String, weight: usize, max: usize, window: Duration) -> bool {
    let now = Instant::now();
    let mut attempts = state.login_attempts.entry(key).or_default();
    attempts.retain(|t| now.duration_since(*t) < window);
    if attempts.len().saturating_add(weight) > max {
        return false;
    }
    for _ in 0..weight {
        attempts.push_back(now);
    }
    true
}

/// Адрес для счётчиков частоты: IPv6 сводится к своей /64. Один человек обычно
/// владеет всей подсетью, и смена младших 64 бит иначе давала бы ему новый
/// «адрес» на каждый запрос.
pub(crate) fn rate_bucket_ip(ip: std::net::IpAddr) -> std::net::IpAddr {
    match ip {
        std::net::IpAddr::V4(_) => ip,
        std::net::IpAddr::V6(v6) => {
            let mut segments = v6.segments();
            for part in segments.iter_mut().skip(4) {
                *part = 0;
            }
            std::net::IpAddr::V6(std::net::Ipv6Addr::from(segments))
        }
    }
}

const COMMON_PASSWORDS: &[&str] = &[
    "12345678", "123456789", "1234567890", "11111111", "00000000", "87654321", "password",
    "password1", "password12", "password123", "passw0rd", "qwerty123", "qwertyui", "qwertyuiop",
    "1q2w3e4r", "1q2w3e4r5t", "iloveyou", "abc12345", "abcd1234", "zaq12wsx", "letmein1",
    "welcome1", "admin123", "monkey123", "dragon123", "football1", "q1w2e3r4", "123qweasd",
    "qazwsxedc", "666666666", "zalimessenger",
];

/// Политика пароля при регистрации и смене: от 8 символов, до 72 байт (предел
/// bcrypt), не логин и не из списка самых частых.
pub(crate) fn password_policy_error(username: &str, password: &str) -> Option<&'static str> {
    if password.chars().count() < 8 {
        return Some("Пароль должен быть не менее 8 символов");
    }
    if password.len() > 72 {
        return Some("Пароль не должен превышать 72 байта");
    }
    let lower = password.to_lowercase();
    if lower == username.trim().to_lowercase() {
        return Some("Пароль не должен совпадать с логином");
    }
    if COMMON_PASSWORDS.contains(&lower.as_str()) {
        return Some("Этот пароль слишком распространён — выберите другой");
    }
    None
}

pub(crate) async fn me(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AuthenticatedUser(username): AuthenticatedUser,
) -> impl IntoResponse {
    // Восстановление сессии: человек вошёл раньше (или до антифрода) — сверяем
    // устройство и адрес с приостановленными аккаунтами (antifraud.rs).
    crate::antifraud::observe_auth(&state, &username, remote_addr, &headers).await;
    match load_cloud_vault_sync_enabled(&state.db, &username).await {
        Ok(enabled) => Json(MeResponse {
            username,
            cloud_vault_sync_enabled: enabled,
        })
        .into_response(),
        Err(e) => {
            error!("Ошибка чтения настроек аккаунта {}: {}", username, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn update_me(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(username): AuthenticatedUser,
    Json(payload): Json<CloudVaultSyncPayload>,
) -> impl IntoResponse {
    let response_username = username.clone();
    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            error!("Ошибка начала транзакции для {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    if let Err(e) = sqlx::query("UPDATE users SET cloud_vault_sync_enabled = ? WHERE username = ?")
        .bind(if payload.cloud_vault_sync_enabled {
            1
        } else {
            0
        })
        .bind(&username)
        .execute(&mut *tx)
        .await
    {
        error!(
            "Ошибка обновления cloud_vault_sync_enabled для {}: {}",
            username, e
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    if !payload.cloud_vault_sync_enabled {
        if let Err(e) = sqlx::query("DELETE FROM account_vault_events WHERE owner = ?")
            .bind(&username)
            .execute(&mut *tx)
            .await
        {
            error!("Ошибка очистки vault events для {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        if let Err(e) = sqlx::query("DELETE FROM history_tickets WHERE owner = ?")
            .bind(&username)
            .execute(&mut *tx)
            .await
        {
            error!("Ошибка очистки history tickets для {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    if let Err(e) = tx.commit().await {
        error!("Ошибка фиксации update_me для {}: {}", username, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    match load_cloud_vault_sync_enabled(&state.db, &username).await {
        Ok(enabled) => Json(MeResponse {
            username: response_username,
            cloud_vault_sync_enabled: enabled,
        })
        .into_response(),
        Err(e) => {
            error!(
                "Ошибка чтения настроек аккаунта {} после обновления: {}",
                username, e
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Сколько после истечения токен ещё можно продлить (`refresh_session`). Человек, не
/// заходивший неделю, не должен терять сессию на первом же запросе.
const REFRESH_GRACE_SECS: i64 = 30 * 24 * 60 * 60;

/// `POST /api/auth/refresh` — новый токен взамен действующего или истёкшего не
/// дольше `REFRESH_GRACE_SECS` назад. Подпись, issuer/audience и `token_version`
/// проверяются как обычно, поэтому выход и смена пароля по-прежнему отзывают сессию:
/// продление не обходит отзыв. Только Bearer, без cookie: ответ с токеном не должен
/// уходить со страниц чужого происхождения.
pub(crate) async fn refresh_session(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let Some(token) = headers
        .get("Authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let mut validation = jwt_validation();
    // Истечение проверяем сами: истёкший токен продлевается только в пределах grace.
    validation.validate_exp = false;
    let claims = match decode::<Claims>(
        token,
        &DecodingKey::from_secret(&state.config.jwt_secret),
        &validation,
    ) {
        Ok(data) => data.claims,
        Err(_) => return StatusCode::UNAUTHORIZED.into_response(),
    };
    if (claims.exp as i64).saturating_add(REFRESH_GRACE_SECS) < Utc::now().timestamp() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !rate_allow(&state, format!("auth-refresh:{}", claims.sub), 30) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let current_version: Option<i64> =
        match sqlx::query_scalar("SELECT token_version FROM users WHERE username = ?")
            .bind(&claims.sub)
            .fetch_optional(&state.db)
            .await
        {
            Ok(version) => version,
            Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        };
    if current_version != Some(claims.token_version) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let cloud_vault_sync_enabled = match load_cloud_vault_sync_enabled(&state.db, &claims.sub).await
    {
        Ok(enabled) => enabled,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    match issue_auth_response(
        claims.sub.clone(),
        claims.token_version,
        cloud_vault_sync_enabled,
        &state.config.jwt_secret,
    ) {
        Ok(auth) => {
            auth_response_with_cookie_and_secure(StatusCode::OK, auth, state.config.auth_cookie_secure)
        }
        Err(e) => {
            error!("Ошибка генерации JWT при продлении: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn logout(
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
) -> impl IntoResponse {
    match sqlx::query("UPDATE users SET token_version = token_version + 1 WHERE username = ?")
        .bind(&auth_user)
        .execute(&state.db)
        .await
    {
        Ok(_) => {
            state.ws_tickets.retain(|_, record| record.username != auth_user);
            crate::disconnect_user_sockets(&state, &auth_user);
            let mut response = StatusCode::NO_CONTENT.into_response();
            let expired_cookie = format!(
                "{}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
                AUTH_COOKIE_NAME
            );
            if let Ok(value) = HeaderValue::from_str(&expired_cookie) {
                response.headers_mut().insert(header::SET_COOKIE, value);
            }
            response
        }
        Err(e) => {
            error!("Ошибка logout для {}: {}", auth_user, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn hash_password(password: String) -> Result<String, String> {
    task::spawn_blocking(move || bcrypt::hash(password, bcrypt::DEFAULT_COST))
        .await
        .map_err(|e| format!("bcrypt hash task failed: {}", e))?
        .map_err(|e| e.to_string())
}

pub(crate) async fn verify_password(password: String, hash: String) -> Result<bool, String> {
    task::spawn_blocking(move || bcrypt::verify(password, &hash))
        .await
        .map_err(|e| format!("bcrypt verify task failed: {}", e))?
        .map_err(|e| e.to_string())
}

pub(crate) fn issue_auth_response(
    username: String,
    token_version: i64,
    cloud_vault_sync_enabled: bool,
    jwt_secret: &[u8],
) -> Result<AuthResponse, jsonwebtoken::errors::Error> {
    let exp = Utc::now()
        .checked_add_signed(chrono::Duration::days(7))
        .expect("valid timestamp")
        .timestamp() as usize;

    let claims = Claims {
        sub: username.clone(),
        iss: JWT_ISSUER.to_string(),
        aud: JWT_AUDIENCE.to_string(),
        token_version,
        jti: Uuid::new_v4().to_string(),
        exp,
    };
    let token = encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(jwt_secret),
    )?;

    Ok(AuthResponse {
        token,
        username,
        cloud_vault_sync_enabled,
    })
}

pub(crate) async fn issue_ws_ticket(
    state: &Arc<AppState>,
    username: &str,
) -> Result<WsTicketResponse, StatusCode> {
    let ticket = Uuid::new_v4().to_string();
    let expires_at = Instant::now()
        .checked_add(Duration::from_secs(30))
        .unwrap_or_else(|| Instant::now() + Duration::from_secs(30));
    state.ws_tickets.insert(
        ticket.clone(),
        WsTicketRecord {
            username: username.to_string(),
            expires_at,
        },
    );
    Ok(WsTicketResponse { ticket })
}

pub(crate) async fn create_ws_ticket(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(username): AuthenticatedUser,
) -> impl IntoResponse {
    if !rate_allow(&state, format!("wsticket:{}", username.to_lowercase()), 60) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    match issue_ws_ticket(&state, &username).await {
        Ok(response) => Json(response).into_response(),
        Err(status) => status.into_response(),
    }
}

pub(crate) fn take_valid_ws_ticket(state: &Arc<AppState>, ticket: &str) -> Option<String> {
    let ticket = ticket.trim();
    if ticket.is_empty() {
        return None;
    }
    let entry = state.ws_tickets.remove(ticket)?;
    let (_, record) = entry;
    if Instant::now() <= record.expires_at {
        Some(record.username)
    } else {
        None
    }
}

pub(crate) async fn load_cloud_vault_sync_enabled(
    pool: &SqlitePool,
    username: &str,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE(cloud_vault_sync_enabled, 1) FROM users WHERE username = ? LIMIT 1",
    )
    .bind(username)
    .fetch_one(pool)
    .await
    .map(|value| value != 0)
}

pub(crate) fn jwt_validation() -> Validation {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.set_issuer(&[JWT_ISSUER]);
    validation.set_audience(&[JWT_AUDIENCE]);
    validation.validate_exp = true;
    validation.sub = None;
    validation
}

pub(crate) fn auth_cookie_value(token: &str, secure: bool) -> Result<HeaderValue, ()> {
    let secure_flag = if secure { "; Secure" } else { "" };
    let cookie = format!(
        "{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800{}",
        AUTH_COOKIE_NAME, token, secure_flag
    );
    HeaderValue::from_str(&cookie).map_err(|_| ())
}

pub(crate) fn auth_response_with_cookie_and_secure(
    status: StatusCode,
    auth: AuthResponse,
    secure: bool,
) -> axum::response::Response {
    let mut response = (status, Json(auth.clone())).into_response();
    if let Ok(value) = auth_cookie_value(&auth.token, secure) {
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    response
}

pub(crate) async fn register(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(payload): Json<AuthPayload>,
) -> impl IntoResponse {
    // --- Rate limiting by IP ---
    let client_ip = rate_bucket_ip(extract_client_ip(remote_addr, &headers));
    let reg_rate_key = format!("reg:{}", client_ip);
    let window = Duration::from_secs(state.config.rate_limit_window_secs);
    let max_attempts = state.config.rate_limit_max_attempts;
    let now = Instant::now();
    {
        let mut attempts = state.login_attempts.entry(reg_rate_key).or_default();
        attempts.retain(|t| now.duration_since(*t) < window);
        if attempts.len() >= max_attempts {
            warn!("Rate limit exceeded при регистрации ip={}", client_ip);
            return (
                StatusCode::TOO_MANY_REQUESTS,
                "Слишком много попыток регистрации. Повторите позже.",
            )
                .into_response();
        }
        attempts.push_back(now);
    }

    // Deliberately no password_len here (nor in the rejection branches below).
    // The exact length of a rejected-then-corrected password, sitting next to the
    // username in a log file that is read casually while debugging, is a real
    // narrowing of that account's search space and buys nothing diagnostically —
    // "too short" is already conveyed by the response.
    info!("Попытка регистрации: username='{}'", payload.username);

    if payload.username.trim().is_empty() || payload.password.is_empty() {
        warn!("Регистрация отклонена: пустой логин или пароль");
        return (
            StatusCode::BAD_REQUEST,
            "Логин и пароль не могут быть пустыми",
        )
            .into_response();
    }

    let username = payload.username.trim();
    if username.len() < 3 || username.len() > 32 {
        warn!(
            "Регистрация отклонена: username '{}' слишком длинный ({} символов)",
            username,
            username.len()
        );
        return (
            StatusCode::BAD_REQUEST,
            "Логин должен быть длиной от 3 до 32 символов",
        )
            .into_response();
    }

    if !is_valid_username(username) {
        warn!(
            "Регистрация отклонена: username '{}' не прошёл валидацию",
            username
        );
        return (
            StatusCode::BAD_REQUEST,
            "Логин может содержать только латинские буквы, цифры, _ и -",
        )
            .into_response();
    }
    if crate::util::is_reserved_username(username) {
        return (StatusCode::BAD_REQUEST, "Этот логин зарезервирован").into_response();
    }

    // Регистрация сразу в derived-v1: в `password` — ключ входа, политику пароля
    // проверил клиент (сервер пароля не видит). Без ключа аккаунта и связки такой
    // аккаунт не создаётся — иначе первое устройство осталось бы без ключей.
    let derived = match (&payload.kdf, &payload.account) {
        (None, None) => None,
        (Some(kdf), Some(account)) => {
            if let Err(reason) = kdf.validate() {
                return (StatusCode::BAD_REQUEST, reason).into_response();
            }
            if payload.auth_scheme.as_deref() != Some(crate::account_keys::AUTH_SCHEME_DERIVED)
                || !crate::account_keys::is_auth_key_string(&payload.password)
            {
                return (StatusCode::BAD_REQUEST, "Некорректный ключ входа").into_response();
            }
            Some((kdf.clone(), account.clone()))
        }
        _ => return (StatusCode::BAD_REQUEST, "Нужны и параметры ключа, и ключ аккаунта").into_response(),
    };
    if let Some(reason) = password_policy_error(username, &payload.password) {
        warn!("Регистрация отклонена: username '{}' — пароль не прошёл политику", username);
        return (StatusCode::BAD_REQUEST, reason).into_response();
    }

    // `users.username` is a case-sensitive PRIMARY KEY, so `Pivovarca` and
    // `pivovarca` could both be registered as separate accounts. Conversation
    // scopes name their participants in lowercase (see
    // conversation_keys::canonical_scope), so two such accounts would share one
    // scope — and therefore one conversation key. Reject the collision at the only
    // point where it can be created.
    match sqlx::query_scalar::<_, String>("SELECT username FROM users WHERE lower(username) = ?")
        .bind(username.to_lowercase())
        .fetch_optional(&state.db)
        .await
    {
        Ok(Some(_)) => {
            // Plain text, not Json(...) — every other rejection in this handler
            // (empty/too-long/invalid username, weak password) responds with a
            // plain string, and the client reads the body via res.text() without
            // parsing JSON. A JSON body here used to surface to the user as the
            // literal string `{"error":"..."}` instead of readable text.
            return (StatusCode::CONFLICT, "Такой логин уже занят").into_response();
        }
        Ok(None) => {}
        Err(e) => {
            error!("Ошибка проверки занятости логина: {}", e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    info!("Хэширование пароля для нового пользователя '{}'", username);
    let hashed = match hash_password(payload.password.clone()).await {
        Ok(h) => h,
        Err(e) => {
            error!("Ошибка хэширования пароля: {}", e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    // Проверка регистра выше — до bcrypt, и два одновременных запроса `Alice`/`alice`
    // проходили её оба. Окончательная проверка — в самой вставке, одним оператором.
    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            error!("Регистрация: ошибка транзакции: {}", e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let (scheme, salt, params) = match &derived {
        Some((kdf, _)) => (
            crate::account_keys::AUTH_SCHEME_DERIVED,
            Some(kdf.salt.trim().to_string()),
            Some(kdf.params_json()),
        ),
        None => (crate::account_keys::AUTH_SCHEME_PASSWORD, None, None),
    };
    let inserted = sqlx::query(
        "INSERT INTO users (username, password_hash, auth_scheme, auth_salt, auth_params)
         SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(username) = ?)",
    )
        .bind(username)
        .bind(&hashed)
        .bind(scheme)
        .bind(salt)
        .bind(params)
        .bind(username.to_lowercase())
        .execute(&mut *tx)
        .await;
    if let (Ok(done), Some((_, account))) = (&inserted, &derived) {
        if done.rows_affected() == 1 {
            if let Err(e) = crate::account_keys::store_account_key_bundle(&mut tx, username, account).await {
                return e.into_response("Регистрация: связка ключей");
            }
        }
    }
    let inserted = match inserted {
        Ok(done) => match tx.commit().await {
            Ok(()) => Ok(done),
            Err(e) => Err(e),
        },
        Err(e) => Err(e),
    };
    match inserted {
        Ok(done) if done.rows_affected() == 0 => {
            (StatusCode::CONFLICT, "Такой логин уже занят").into_response()
        }
        Ok(_) => {
            info!(
                "Регистрация успешно завершена для пользователя '{}'",
                username
            );
            match issue_auth_response(username.to_string(), 0, true, &state.config.jwt_secret) {
                Ok(auth) => {
                    // Новый аккаунт на устройстве/адресе приостановленного — обход блокировки.
                    crate::antifraud::observe_auth(&state, username, remote_addr, &headers).await;
                    auth_response_with_cookie_and_secure(
                        StatusCode::CREATED,
                        auth,
                        state.config.auth_cookie_secure,
                    )
                }
                Err(e) => {
                    error!("Ошибка генерации JWT после регистрации: {}", e);
                    StatusCode::INTERNAL_SERVER_ERROR.into_response()
                }
            }
        }
        Err(e) => {
            warn!(
                "Регистрация не удалась для '{}': пользователь уже существует или БД вернула ошибку: {}",
                username,
                e
            );
            (StatusCode::CONFLICT, "Пользователь уже существует").into_response()
        }
    }
}

pub(crate) async fn login(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(payload): Json<AuthPayload>,
) -> impl IntoResponse {
    // --- Rate limiting ---
    let client_ip = rate_bucket_ip(extract_client_ip(remote_addr, &headers));
    let rate_key = login_rate_key(client_ip, &payload.username);
    let window = Duration::from_secs(state.config.rate_limit_window_secs);
    let max_attempts = state.config.rate_limit_max_attempts;
    let max_failed_per_ip = state.config.rate_limit_max_failed_per_ip;
    let now = Instant::now();
    // Sweeping every key in the map on every single login request is pure overhead —
    // the per-key retain() just below already keeps this request's own rate-limit
    // check correct regardless. The full sweep only exists to bound memory (drop
    // stale IP/username keys nobody has hit in a while), so it only needs to run
    // occasionally, not on every request.
    {
        let mut last_swept = state.login_attempts_last_swept.lock().unwrap();
        if now.duration_since(*last_swept) >= window {
            state.login_attempts.retain(|_, attempts| {
                attempts.retain(|t| now.duration_since(*t) < window);
                !attempts.is_empty()
            });
            *last_swept = now;
        }
    }

    {
        let mut attempts = state.login_attempts.entry(rate_key.clone()).or_default();
        // Drop old entries outside the window
        attempts.retain(|t| now.duration_since(*t) < window);
        if attempts.len() >= max_attempts {
            warn!(
                "Rate limit exceeded для пользователя '{}'",
                payload.username
            );
            return (
                StatusCode::TOO_MANY_REQUESTS,
                format!(
                    "Слишком много попыток. Повторите через {} секунд.",
                    state.config.rate_limit_window_secs
                ),
            )
                .into_response();
        }
        attempts.push_back(now);
    }

    // Second, independent budget keyed on the IP alone.
    //
    // The bucket above is keyed on (username, IP), which throttles guessing *one*
    // account's password and nothing else: an attacker walking one common password
    // across every username lands in a different bucket on every request and is
    // never slowed down. `/api/users` hands out the account list to any logged-in
    // user, so that list is not a secret either. This bucket counts only *failed*
    // attempts, so someone signing in to their own accounts is unaffected no
    // matter how often, while a spray run stops after `max_failed_per_ip` misses.
    //
    // Third budget, on the username across all IPs: the (username, IP) bucket does
    // not slow down guessing one account's password from many addresses.
    //
    // Both failure buckets RESERVE a slot here, before bcrypt, and the slot is handed
    // back on success. Recording the miss only after the await let hundreds of
    // parallel requests pass the check before the first miss was written (audit
    // 2026-11-18).
    let ip_rate_key = failed_login_ip_rate_key(client_ip);
    let user_fail_key = failed_login_user_rate_key(&payload.username);
    for (key, what) in [(&ip_rate_key, "ip"), (&user_fail_key, "user")] {
        let mut failures = state.login_attempts.entry(key.clone()).or_default();
        failures.retain(|t| now.duration_since(*t) < window);
        if failures.len() >= max_failed_per_ip {
            warn!(
                "Rate limit exceeded: слишком много неудачных входов ({}) ip={}",
                what, client_ip
            );
            return (
                StatusCode::TOO_MANY_REQUESTS,
                format!(
                    "Слишком много неудачных попыток. Повторите через {} секунд.",
                    state.config.rate_limit_window_secs
                ),
            )
                .into_response();
        }
    }
    for key in [&ip_rate_key, &user_fail_key] {
        state.login_attempts.entry(key.clone()).or_default().push_back(now);
    }

    // The miss is already reserved in both failure buckets above; every path that
    // answers "неверный логин или пароль" (the unknown-username one included) simply
    // keeps it. Success hands the reservation back.
    let release_reservation = || {
        for key in [&ip_rate_key, &user_fail_key] {
            if let Some(mut failures) = state.login_attempts.get_mut(key) {
                if let Some(pos) = failures.iter().rposition(|t| *t == now) {
                    failures.remove(pos);
                }
            }
        }
    };

    let row =
        sqlx::query(
            "SELECT username, password_hash, token_version, cloud_vault_sync_enabled,
                    COALESCE(auth_scheme, 'password') AS auth_scheme
             FROM users WHERE username = ?",
        )
            .bind(&payload.username)
            .fetch_optional(&state.db)
            .await;

    match row {
        Ok(Some(r)) => {
            let username: String = r.get("username");
            let hash: String = r.get("password_hash");
            let token_version: i64 = r.get::<i64, _>("token_version");
            let cloud_vault_sync_enabled: i64 = r.get::<i64, _>("cloud_vault_sync_enabled");
            let auth_scheme: String = r.get("auth_scheme");
            if auth_scheme == crate::account_keys::AUTH_SCHEME_DERIVED
                && payload.auth_scheme.as_deref() != Some(crate::account_keys::AUTH_SCHEME_DERIVED)
            {
                // Старый клиент шлёт пароль, а в базе хэш ключа входа: «неверный пароль»
                // был бы неправдой. Это не попытка подбора — слот неудачи возвращаем.
                release_reservation();
                return crate::account_keys::upgrade_required_response();
            }

            let valid = match verify_password(payload.password.clone(), hash).await {
                Ok(valid) => valid,
                Err(e) => {
                    error!("Ошибка проверки пароля: {}", e);
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            };
            if !valid {
                warn!("Неверный пароль для пользователя '{}'", payload.username);
                return (StatusCode::UNAUTHORIZED, "Неверный логин или пароль").into_response();
            }

            // Clear rate limit on success
            state.login_attempts.remove(&rate_key);
            release_reservation();

            match issue_auth_response(
                username.clone(),
                token_version,
                cloud_vault_sync_enabled != 0,
                &state.config.jwt_secret,
            ) {
                Ok(auth) => {
                    info!("Успешный вход: {}", username);
                    crate::antifraud::observe_auth(&state, &username, remote_addr, &headers).await;
                    auth_response_with_cookie_and_secure(
                        StatusCode::OK,
                        auth,
                        state.config.auth_cookie_secure,
                    )
                }
                Err(e) => {
                    error!("Ошибка генерации JWT: {}", e);
                    StatusCode::INTERNAL_SERVER_ERROR.into_response()
                }
            }
        }
        Ok(None) => {
            let _ = verify_password(payload.password.clone(), DUMMY_BCRYPT_HASH.to_string()).await;
            (StatusCode::UNAUTHORIZED, "Неверный логин или пароль").into_response()
        }
        Err(e) => {
            error!("Ошибка чтения пользователя при логине: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(serde::Deserialize)]
pub(crate) struct ChangePasswordPayload {
    #[serde(rename = "currentPassword")]
    current_password: String,
    #[serde(rename = "newPassword")]
    new_password: String,
    /// derived-v1: новая соль и параметры (пароли — ключи входа), и связка,
    /// перезавёрнутая новым ключом хранилища (`wrapVault` + `expectedRevision`).
    #[serde(default)]
    kdf: Option<crate::account_keys::KdfPayload>,
    #[serde(default)]
    account: Option<crate::account_keys::AccountKeyPayload>,
}

/// `POST /api/auth/password` — смена пароля вошедшим.
///
/// Требует текущий пароль (украденный токен сам по себе пароль не меняет) и
/// повышает `token_version`: все прежние токены, на всех устройствах, перестают
/// действовать, а этому клиенту возвращается свежий. Ограничение частоты — то же
/// окно, что у входа, по ключу аккаунта.
///
/// Сервер не знает парольной фразы облачного vault (она же пароль) и не
/// перешифровывает его: клиент после ответа сам публикует vault под новым
/// паролем (web/src/interface/auth.js → `changePassword`).
pub(crate) async fn change_password(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(username): AuthenticatedUser,
    Json(payload): Json<ChangePasswordPayload>,
) -> impl IntoResponse {
    let window = Duration::from_secs(state.config.rate_limit_window_secs);
    let max_attempts = state.config.rate_limit_max_attempts;
    let now = Instant::now();
    {
        let mut attempts = state
            .login_attempts
            .entry(format!("pwchange:{}", username.to_lowercase()))
            .or_default();
        attempts.retain(|t| now.duration_since(*t) < window);
        if attempts.len() >= max_attempts {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                format!(
                    "Слишком много попыток. Повторите через {} секунд.",
                    state.config.rate_limit_window_secs
                ),
            )
                .into_response();
        }
        attempts.push_back(now);
    }

    if let Some(reason) = password_policy_error(&username, &payload.new_password) {
        return (StatusCode::BAD_REQUEST, reason).into_response();
    }
    if payload.new_password == payload.current_password {
        return (StatusCode::BAD_REQUEST, "Новый пароль совпадает с текущим").into_response();
    }

    let row = sqlx::query(
        "SELECT password_hash, cloud_vault_sync_enabled, COALESCE(auth_scheme, 'password') AS auth_scheme
         FROM users WHERE username = ?",
    )
        .bind(&username)
        .fetch_optional(&state.db)
        .await;
    let (hash, cloud_vault_sync_enabled, derived) = match row {
        Ok(Some(row)) => (
            row.get::<String, _>("password_hash"),
            row.get::<i64, _>("cloud_vault_sync_enabled") != 0,
            row.get::<String, _>("auth_scheme") == crate::account_keys::AUTH_SCHEME_DERIVED,
        ),
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(e) => {
            error!("Смена пароля: ошибка чтения {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    match verify_password(payload.current_password.clone(), hash).await {
        Ok(true) => {}
        Ok(false) => {
            warn!("Смена пароля: неверный текущий пароль у '{}'", username);
            return (StatusCode::FORBIDDEN, "Неверный текущий пароль").into_response();
        }
        Err(e) => {
            error!("Смена пароля: ошибка проверки: {}", e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    // derived-v1: соль меняется вместе с паролем, и связку обязательно перезавернуть
    // новым ключом хранилища в той же транзакции — иначе после смены её не открыть.
    // Схема `password` переводится только через /api/auth/upgrade.
    let derived_change = match (derived, &payload.kdf, &payload.account) {
        (false, None, None) => None,
        (true, Some(kdf), Some(account)) => {
            if let Err(reason) = kdf.validate() {
                return (StatusCode::BAD_REQUEST, reason).into_response();
            }
            if !crate::account_keys::is_auth_key_string(&payload.new_password)
                || account.wrapVault.as_deref().unwrap_or("").trim().is_empty()
                || account.publicKey.is_some()
            {
                return (StatusCode::BAD_REQUEST, "Некорректная смена ключа входа").into_response();
            }
            Some((kdf.clone(), account.clone()))
        }
        (true, _, _) => return crate::account_keys::upgrade_required_response(),
        (false, _, _) => {
            return (StatusCode::CONFLICT, "Сначала переведите аккаунт на новый вход").into_response()
        }
    };
    let new_hash = match hash_password(payload.new_password.clone()).await {
        Ok(hash) => hash,
        Err(e) => {
            error!("Смена пароля: ошибка хэширования: {}", e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            error!("Смена пароля: транзакция {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let new_version: Result<i64, sqlx::Error> = sqlx::query_scalar(
        "UPDATE users SET password_hash = ?, token_version = token_version + 1,
                auth_salt = COALESCE(?, auth_salt), auth_params = COALESCE(?, auth_params)
         WHERE username = ? RETURNING token_version",
    )
    .bind(&new_hash)
    .bind(derived_change.as_ref().map(|(kdf, _)| kdf.salt.trim().to_string()))
    .bind(derived_change.as_ref().map(|(kdf, _)| kdf.params_json()))
    .bind(&username)
    .fetch_one(&mut *tx)
    .await;
    let new_version = match new_version {
        Ok(version) => version,
        Err(e) => {
            error!("Смена пароля: ошибка записи {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    if let Some((_, account)) = &derived_change {
        if let Err(e) = crate::account_keys::store_account_key_bundle(&mut tx, &username, account).await {
            return e.into_response("Смена пароля: связка");
        }
    }
    if let Err(e) = tx.commit().await {
        error!("Смена пароля: commit {}: {}", username, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    // Подписки на пуши и билеты WS прежних сеансов больше не нужны.
    state.ws_tickets.retain(|_, record| record.username != username);
    // Живые сокеты прежних сеансов тоже гасим: WS проверяет токен только на хендшейке.
    crate::disconnect_user_sockets(&state, &username);
    info!("Пароль изменён: {}", username);
    match issue_auth_response(username, new_version, cloud_vault_sync_enabled, &state.config.jwt_secret) {
        Ok(auth) => auth_response_with_cookie_and_secure(StatusCode::OK, auth, state.config.auth_cookie_secure),
        Err(e) => {
            error!("Смена пароля: ошибка выпуска токена: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Подсеть из `TRUSTED_PROXY_CIDRS`: `addr/prefix` или одиночный адрес.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Cidr {
    network: std::net::IpAddr,
    prefix: u8,
}

impl Cidr {
    pub(crate) fn parse(raw: &str) -> Option<Cidr> {
        let raw = raw.trim();
        let (addr, prefix) = match raw.split_once('/') {
            Some((addr, prefix)) => (addr.trim(), Some(prefix.trim().parse::<u8>().ok()?)),
            None => (raw, None),
        };
        let network: std::net::IpAddr = addr.parse().ok()?;
        let max = if network.is_ipv4() { 32 } else { 128 };
        let prefix = prefix.unwrap_or(max);
        if prefix > max {
            return None;
        }
        Some(Cidr { network, prefix })
    }

    pub(crate) fn contains(&self, ip: std::net::IpAddr) -> bool {
        use std::net::IpAddr;
        // IPv4-mapped (`::ffff:a.b.c.d`) считаем обычным IPv4: так выглядит пир,
        // если сокет двойного стека.
        let ip = match ip {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
            other => other,
        };
        match (self.network, ip) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = if self.prefix == 0 { 0 } else { u32::MAX << (32 - self.prefix) };
                (u32::from(net) & mask) == (u32::from(ip) & mask)
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = if self.prefix == 0 { 0 } else { u128::MAX << (128 - self.prefix) };
                (u128::from(net) & mask) == (u128::from(ip) & mask)
            }
            _ => false,
        }
    }
}

/// Разбор `TRUSTED_PROXY_CIDRS` (через запятую). Некорректные записи
/// возвращаются отдельно, чтобы их можно было показать оператору, а не молча
/// потерять: молча потерянная запись выглядела бы как «лимиты не работают».
pub(crate) fn parse_trusted_proxy_cidrs(raw: &str) -> (Vec<Cidr>, Vec<String>) {
    let mut good = Vec::new();
    let mut bad = Vec::new();
    for part in raw.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        match Cidr::parse(part) {
            Some(cidr) => good.push(cidr),
            None => bad.push(part.to_string()),
        }
    }
    (good, bad)
}

/// Пишет в лог предупреждение о нераспознанных записях `TRUSTED_PROXY_CIDRS` —
/// один раз при старте.
pub(crate) fn warn_invalid_trusted_proxy_cidrs() {
    let Ok(raw) = std::env::var("TRUSTED_PROXY_CIDRS") else { return };
    let (good, bad) = parse_trusted_proxy_cidrs(&raw);
    for entry in &bad {
        warn!("TRUSTED_PROXY_CIDRS: запись {:?} не разобрана и игнорируется", entry);
    }
    if !good.is_empty() {
        info!("TRUSTED_PROXY_CIDRS: доверенных подсетей прокси — {}", good.len());
    }
}

/// Пришло ли соединение от нашего обратного прокси. Loopback — nginx на той же
/// машине без Docker. В контейнере nginx приходит с адреса шлюза или соседнего
/// контейнера, а не с 127.0.0.1, поэтому такие подсети перечисляются явно в
/// `TRUSTED_PROXY_CIDRS`. По умолчанию список пуст — поведение прежнее.
fn is_trusted_proxy_peer(peer: std::net::IpAddr) -> bool {
    if peer.is_loopback() {
        return true;
    }
    let Ok(raw) = std::env::var("TRUSTED_PROXY_CIDRS") else {
        return false;
    };
    parse_trusted_proxy_cidrs(&raw).0.iter().any(|cidr| cidr.contains(peer))
}

pub(crate) fn extract_client_ip(remote_addr: SocketAddr, headers: &HeaderMap) -> std::net::IpAddr {
    let trusted = std::env::var("TRUSTED_PROXY_MODE")
        .map(|v| {
            matches!(
                v.trim().to_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false);
    // Заголовкам прокси верим, только если соединение пришло от самого прокси
    // (nginx на той же машине). Иначе, при открытом наружу порте, любой клиент
    // присылал свой X-Real-IP и обходил лимиты входа и регистрации.
    if trusted && is_trusted_proxy_peer(remote_addr.ip()) {
        // X-Real-IP первым: наш nginx ставит его сам (`$remote_addr`), подделать его
        // клиент не может. X-Forwarded-For nginx лишь ДОПИСЫВАЕТ
        // (`$proxy_add_x_forwarded_for`), поэтому первым в нём стоит то, что прислал
        // сам клиент — по нему лимиты входа и регистрации обходились сменой заголовка.
        // Если X-Real-IP нет, верить можно только последнему адресу цепочки.
        if let Some(ip) = headers
            .get("X-Real-IP")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<std::net::IpAddr>().ok())
        {
            return ip;
        }
        if let Some(ip) = headers
            .get("X-Forwarded-For")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.rsplit(',').next())
            .and_then(|s| s.trim().parse::<std::net::IpAddr>().ok())
        {
            return ip;
        }
    }
    remote_addr.ip()
}

pub(crate) fn login_rate_key(ip: std::net::IpAddr, username: &str) -> String {
    let username = username.trim().to_lowercase();
    format!("{}|{}", username, ip)
}

/// Key for the per-IP failed-login budget. Prefixed so it can never collide with
/// a `login_rate_key` — a username of `"failed-ip"` would otherwise share a
/// bucket with every failure from the same address.
pub(crate) fn failed_login_ip_rate_key(ip: std::net::IpAddr) -> String {
    format!("failed-ip:{}", ip)
}

/// Failed-login budget for one account across every IP.
pub(crate) fn failed_login_user_rate_key(username: &str) -> String {
    format!("failed-user:{}", username.trim().to_lowercase())
}

#[cfg(test)]
mod trusted_proxy_tests {
    use super::{parse_trusted_proxy_cidrs, Cidr};
    use std::net::IpAddr;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn subnet_contains_only_its_own_addresses() {
        let c = Cidr::parse("172.29.77.0/24").unwrap();
        assert!(c.contains(ip("172.29.77.1")));
        assert!(c.contains(ip("172.29.77.254")));
        assert!(!c.contains(ip("172.29.78.1")));
        assert!(!c.contains(ip("10.0.0.1")));
    }

    #[test]
    fn bare_address_is_a_single_host() {
        let c = Cidr::parse("172.29.77.1").unwrap();
        assert!(c.contains(ip("172.29.77.1")));
        assert!(!c.contains(ip("172.29.77.2")));
    }

    #[test]
    fn prefix_zero_matches_everything_of_its_family_only() {
        let c = Cidr::parse("0.0.0.0/0").unwrap();
        assert!(c.contains(ip("8.8.8.8")));
        assert!(!c.contains(ip("2001:db8::1")));
    }

    #[test]
    fn ipv4_mapped_peer_matches_ipv4_subnet() {
        let c = Cidr::parse("172.29.77.0/24").unwrap();
        assert!(c.contains(ip("::ffff:172.29.77.1")));
        assert!(!c.contains(ip("::ffff:8.8.8.8")));
    }

    #[test]
    fn ipv6_subnet_matches() {
        let c = Cidr::parse("fd00::/8").unwrap();
        assert!(c.contains(ip("fd12::1")));
        assert!(!c.contains(ip("fe80::1")));
    }

    #[test]
    fn invalid_entries_are_reported_not_trusted() {
        let (good, bad) = parse_trusted_proxy_cidrs("172.29.77.0/24, nonsense, 10.0.0.0/33, ,::1/129");
        assert_eq!(good.len(), 1);
        assert_eq!(bad, vec!["nonsense", "10.0.0.0/33", "::1/129"]);
    }
}
