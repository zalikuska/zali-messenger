//! «Войти через Zali» для сторонних сайтов и приложений: OAuth 2.0 (Authorization
//! Code + PKCE) и OpenID Connect поверх него — та же схема, что «Войти через Google».
//!
//! Путь входа:
//!   1. Сайт отправляет человека на `{issuer}/oauth/authorize?client_id&redirect_uri&…`.
//!      Сервер проверяет клиента и адрес возврата и перенаправляет на экран согласия
//!      веб-клиента: `{web}?oauth=<исходный запрос>` (web/src/interface/oauth_consent.js).
//!      Неизвестный клиент или чужой адрес возврата — страница с ошибкой, а не
//!      редирект: иначе любой мог бы гонять людей через нас на свой адрес.
//!   2. Веб-клиент (человек уже вошёл или входит) показывает, кто просит и что
//!      получит, и отправляет решение `POST /api/oauth/authorize`. Ответ — адрес
//!      возврата с одноразовым `code` (или `error=access_denied`).
//!   3. Сайт меняет код на токены: `POST /oauth/token` (секрет клиента или PKCE).
//!      С `openid` в scope приходит ещё и `id_token` (RS256, ключи — `/oauth/jwks`).
//!   4. `GET /oauth/userinfo` с access-токеном отдаёт данные по выданным scope.
//!
//! Что можно получить: `openid` (стабильный `sub`), `profile` (ник, отображаемое имя,
//! аватар), `email` (только подтверждённая почта). Ни переписка, ни ключи, ни монеты —
//! access-токен годится только для `/oauth/userinfo`: у него свой формат (не JWT сессии)
//! и своя таблица, `AuthenticatedUser` его не примет.
//!
//! Отзыв: выход и смена пароля (`token_version`) гасят выданные токены; отзыв доступа
//! в настройках («Вход через Zali») удаляет согласие, коды и токены этого приложения.
//! Refresh-токенов нет: сайту нужен вход, а не постоянный доступ — access живёт час.

use crate::{
    auth::{rate_allow, VerifiedUser},
    AppState,
};
use axum::{
    extract::{Path, Query, RawQuery, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::get,
    Json, Router,
};
use base64::Engine as _;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqlitePool, Row};
use std::{path::Path as FsPath, sync::Arc};
use tracing::{error, info, warn};

/// Срок одноразового кода авторизации (RFC 6749 советует не больше 10 минут).
const CODE_TTL_SECS: i64 = 300;
/// Срок access-токена и `id_token`.
const ACCESS_TTL_SECS: i64 = 3600;
/// Своих приложений у одного человека.
const MAX_CLIENTS_PER_OWNER: i64 = 10;
const MAX_REDIRECT_URIS: usize = 10;
const MAX_REDIRECT_URI_LEN: usize = 512;
const MAX_NAME_CHARS: usize = 48;
const MAX_HOMEPAGE_LEN: usize = 200;
const MAX_STATE_LEN: usize = 1024;
const MAX_NONCE_LEN: usize = 512;
/// Порядок scope в ответах; другие значения запрос не проходят.
const SUPPORTED_SCOPES: [&str; 3] = ["openid", "profile", "email"];
const SIGNING_KEY_FILE: &str = "oidc_signing_key.pem";

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    b64url(&buf)
}

/// Коды, токены и секреты — случайные 256 бит: для хранения хватает SHA-256,
/// медленный хеш паролей здесь ничего не добавляет.
fn sha256_hex(value: &str) -> String {
    crate::hex_encode(&Sha256::digest(value.as_bytes()))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ============================================================
// НАСТРОЙКИ И КЛЮЧ ПОДПИСИ
// ============================================================

/// Адреса провайдера. `issuer` — публичный адрес API (с него берут discovery), `web_client_url` —
/// веб-клиент с экраном согласия.
#[derive(Clone, Debug)]
pub struct OAuthSettings {
    pub issuer: String,
    pub web_client_url: String,
}

impl OAuthSettings {
    /// `OAUTH_ISSUER`, `OAUTH_WEB_CLIENT_URL`. В отладочной сборке по умолчанию — локальный
    /// сервер и статический веб-клиент из `.claude/launch.json` (порт 8090).
    pub(crate) fn from_env() -> Self {
        let read = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|v| v.trim().trim_end_matches('/').to_string())
                .filter(|v| !v.is_empty())
        };
        let (issuer, web) = if cfg!(debug_assertions) {
            ("http://localhost:3000", "http://localhost:8090/")
        } else {
            ("https://msgs.zalikus.org", "https://msg.zalikus.org/web/")
        };
        let mut web_client_url = read("OAUTH_WEB_CLIENT_URL").unwrap_or_else(|| web.to_string());
        if !web_client_url.contains('?') && !web_client_url.ends_with('/') {
            web_client_url.push('/');
        }
        Self {
            issuer: read("OAUTH_ISSUER").unwrap_or_else(|| issuer.to_string()),
            web_client_url,
        }
    }
}

/// Ключ подписи `id_token` (RSA-2048, RS256 — его обязаны понимать все библиотеки OIDC).
/// Лежит в data_dir и не пересоздаётся: новый ключ сделал бы недействительными только что
/// выданные `id_token`, но не больше — сайты перечитывают JWKS по `kid`.
pub(crate) struct OidcSigner {
    encoding: jsonwebtoken::EncodingKey,
    kid: String,
    jwk: Value,
}

impl OidcSigner {
    fn load_or_create(data_dir: &FsPath) -> Result<Self, String> {
        use rsa::pkcs1::{DecodeRsaPrivateKey, EncodeRsaPrivateKey, LineEnding};
        use rsa::traits::PublicKeyParts;
        let path = data_dir.join(SIGNING_KEY_FILE);
        let pem = match std::fs::read_to_string(&path) {
            Ok(pem) => pem,
            Err(_) => {
                let key = rsa::RsaPrivateKey::new(&mut rand::rngs::OsRng, 2048)
                    .map_err(|e| format!("генерация ключа OIDC: {e}"))?;
                let pem = key
                    .to_pkcs1_pem(LineEnding::LF)
                    .map_err(|e| format!("PEM ключа OIDC: {e}"))?
                    .to_string();
                write_private_file(&path, &pem).map_err(|e| format!("запись {}: {e}", path.display()))?;
                info!("Создан ключ подписи OpenID Connect: {}", path.display());
                pem
            }
        };
        let key = rsa::RsaPrivateKey::from_pkcs1_pem(&pem).map_err(|e| format!("ключ OIDC не разобран: {e}"))?;
        let n = key.n().to_bytes_be();
        let e = key.e().to_bytes_be();
        let kid = crate::hex_encode(&Sha256::digest(&n)[..8]);
        let encoding = jsonwebtoken::EncodingKey::from_rsa_pem(pem.as_bytes())
            .map_err(|e| format!("ключ OIDC для подписи: {e}"))?;
        Ok(Self {
            encoding,
            jwk: json!({ "kty": "RSA", "use": "sig", "alg": "RS256", "kid": kid, "n": b64url(&n), "e": b64url(&e) }),
            kid,
        })
    }
}

fn write_private_file(path: &FsPath, contents: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(contents.as_bytes())
}

/// Ключ создаётся при первом обращении, а не при запуске: генерация RSA в отладочной
/// сборке занимает секунды, и каждый интеграционный тест платил бы за неё.
async fn signer(state: &Arc<AppState>) -> Result<Arc<OidcSigner>, Response> {
    let data_dir = state.data_dir.clone();
    state
        .oidc_signer
        .get_or_try_init(|| async move {
            tokio::task::spawn_blocking(move || OidcSigner::load_or_create(&data_dir).map(Arc::new))
                .await
                .map_err(|e| format!("задача ключа OIDC: {e}"))?
        })
        .await
        .cloned()
        .map_err(|e| {
            error!("{e}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        })
}

// ============================================================
// ТАБЛИЦЫ
// ============================================================

pub(crate) async fn init_tables(pool: &SqlitePool) {
    let statements = [
        // secret_hash = NULL — публичный клиент (SPA, мобильное приложение): только PKCE.
        "CREATE TABLE IF NOT EXISTS oauth_clients (
            client_id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            name TEXT NOT NULL,
            homepage TEXT NOT NULL DEFAULT '',
            redirect_uris TEXT NOT NULL,
            secret_hash TEXT,
            created_at INTEGER NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS idx_oauth_clients_owner ON oauth_clients(owner)",
        // Стабильный непрозрачный идентификатор человека для сайтов (`sub`).
        "CREATE TABLE IF NOT EXISTS oauth_subjects (
            username TEXT PRIMARY KEY,
            sub TEXT NOT NULL UNIQUE
        )",
        "CREATE TABLE IF NOT EXISTS oauth_grants (
            username TEXT NOT NULL,
            client_id TEXT NOT NULL,
            scope TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            last_used_at INTEGER NOT NULL,
            PRIMARY KEY (username, client_id)
        )",
        "CREATE TABLE IF NOT EXISTS oauth_codes (
            code_hash TEXT PRIMARY KEY,
            client_id TEXT NOT NULL,
            username TEXT NOT NULL,
            redirect_uri TEXT NOT NULL,
            scope TEXT NOT NULL,
            code_challenge TEXT,
            nonce TEXT,
            auth_time INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        )",
        "CREATE TABLE IF NOT EXISTS oauth_tokens (
            token_hash TEXT PRIMARY KEY,
            client_id TEXT NOT NULL,
            username TEXT NOT NULL,
            scope TEXT NOT NULL,
            token_version INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user_client ON oauth_tokens(username, client_id)",
        "CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires ON oauth_tokens(expires_at)",
    ];
    for sql in statements {
        sqlx::query(sql)
            .execute(pool)
            .await
            .unwrap_or_else(|e| panic!("Ошибка создания таблиц OAuth: {e}"));
    }
}

// ============================================================
// КЛИЕНТЫ
// ============================================================

struct Client {
    client_id: String,
    owner: String,
    name: String,
    homepage: String,
    redirect_uris: Vec<String>,
    secret_hash: Option<String>,
    created_at: i64,
}

impl Client {
    fn is_public(&self) -> bool {
        self.secret_hash.is_none()
    }

    fn to_json(&self) -> Value {
        json!({
            "clientId": self.client_id,
            "name": self.name,
            "homepage": self.homepage,
            "redirectUris": self.redirect_uris,
            "public": self.is_public(),
            "createdAt": self.created_at,
        })
    }
}

async fn load_client(pool: &SqlitePool, client_id: &str) -> Result<Option<Client>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT client_id, owner, name, homepage, redirect_uris, secret_hash, created_at
         FROM oauth_clients WHERE client_id = ?",
    )
    .bind(client_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|row| Client {
        client_id: row.get("client_id"),
        owner: row.get("owner"),
        name: row.get("name"),
        homepage: row.get("homepage"),
        redirect_uris: serde_json::from_str(&row.get::<String, _>("redirect_uris")).unwrap_or_default(),
        secret_hash: row.get("secret_hash"),
        created_at: row.get("created_at"),
    }))
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

/// Адрес возврата при регистрации клиента: https; http только для loopback (RFC 8252,
/// приложение на компьютере); своя схема в обратной доменной записи (`org.example.app:/cb`)
/// для мобильных приложений. Без фрагмента и без учётных данных в адресе.
fn validate_redirect_uri(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() || value.len() > MAX_REDIRECT_URI_LEN {
        return Err("Адрес возврата пустой или слишком длинный".into());
    }
    let url = reqwest::Url::parse(value).map_err(|_| format!("Не адрес: {value}"))?;
    if url.fragment().is_some() {
        return Err("Адрес возврата не может содержать #фрагмент".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Адрес возврата не может содержать логин и пароль".into());
    }
    match url.scheme() {
        "https" => {
            if url.host_str().unwrap_or("").is_empty() {
                return Err("В адресе возврата нет домена".into());
            }
        }
        "http" => {
            if !is_loopback_host(url.host_str().unwrap_or("")) {
                return Err("http разрешён только для localhost — для сайта нужен https".into());
            }
        }
        scheme => {
            let forbidden = ["javascript", "data", "file", "blob", "about", "vbscript", "ftp", "ws", "wss"];
            if forbidden.contains(&scheme) || !scheme.contains('.') {
                return Err("Своя схема адреса — только в обратной доменной записи (org.example.app:/callback)".into());
            }
        }
    }
    Ok(value.to_string())
}

/// Совпадение адреса возврата с зарегистрированным: побайтно, кроме loopback по http —
/// у приложения на компьютере порт каждый раз новый (RFC 8252 §7.3).
fn redirect_uri_allowed(client: &Client, requested: &str) -> bool {
    if client.redirect_uris.iter().any(|uri| uri == requested) {
        return true;
    }
    let Ok(req) = reqwest::Url::parse(requested) else { return false };
    if req.scheme() != "http" || !is_loopback_host(req.host_str().unwrap_or("")) || req.fragment().is_some() {
        return false;
    }
    client.redirect_uris.iter().any(|uri| {
        reqwest::Url::parse(uri).is_ok_and(|reg| {
            reg.scheme() == "http"
                && reg.host_str() == req.host_str()
                && reg.path() == req.path()
                && reg.query() == req.query()
        })
    })
}

fn clean_name(raw: &str) -> Result<String, String> {
    let name: String = raw.trim().chars().filter(|c| !c.is_control()).collect();
    let count = name.chars().count();
    if count == 0 || count > MAX_NAME_CHARS {
        return Err(format!("Название — от 1 до {MAX_NAME_CHARS} символов"));
    }
    Ok(name)
}

fn clean_homepage(raw: Option<&str>) -> Result<String, String> {
    let value = raw.unwrap_or("").trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    let ok = value.len() <= MAX_HOMEPAGE_LEN
        && reqwest::Url::parse(value).is_ok_and(|u| u.scheme() == "https" && u.host_str().is_some());
    if !ok {
        return Err("Сайт приложения — адрес https://".into());
    }
    Ok(value.to_string())
}

fn clean_redirect_uris(raw: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for uri in raw {
        if uri.trim().is_empty() {
            continue;
        }
        let uri = validate_redirect_uri(uri)?;
        if !out.contains(&uri) {
            out.push(uri);
        }
    }
    if out.is_empty() {
        return Err("Нужен хотя бы один адрес возврата".into());
    }
    if out.len() > MAX_REDIRECT_URIS {
        return Err(format!("Не больше {MAX_REDIRECT_URIS} адресов возврата"));
    }
    Ok(out)
}

fn bad_request(message: impl Into<String>) -> Response {
    (StatusCode::BAD_REQUEST, message.into()).into_response()
}

fn internal(context: &str, e: impl std::fmt::Display) -> Response {
    error!("OAuth: {context}: {e}");
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientPayload {
    name: String,
    #[serde(default)]
    homepage: Option<String>,
    #[serde(default)]
    redirect_uris: Vec<String>,
    /// Только при создании: публичный клиент — без секрета, вход только с PKCE.
    #[serde(default)]
    public: bool,
}

pub(crate) async fn list_clients(State(state): State<Arc<AppState>>, VerifiedUser(me): VerifiedUser) -> Response {
    let rows = match sqlx::query("SELECT client_id FROM oauth_clients WHERE owner = ? ORDER BY created_at")
        .bind(&me)
        .fetch_all(&state.db)
        .await
    {
        Ok(rows) => rows,
        Err(e) => return internal("список приложений", e),
    };
    let mut clients = Vec::new();
    for row in rows {
        let id: String = row.get("client_id");
        if let Ok(Some(client)) = load_client(&state.db, &id).await {
            clients.push(client.to_json());
        }
    }
    Json(json!({ "clients": clients })).into_response()
}

pub(crate) async fn create_client(
    State(state): State<Arc<AppState>>,
    VerifiedUser(me): VerifiedUser,
    Json(payload): Json<ClientPayload>,
) -> Response {
    if !rate_allow(&state, format!("oauth-client:{}", me.to_lowercase()), 20) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let name = match clean_name(&payload.name) {
        Ok(v) => v,
        Err(e) => return bad_request(e),
    };
    let homepage = match clean_homepage(payload.homepage.as_deref()) {
        Ok(v) => v,
        Err(e) => return bad_request(e),
    };
    let redirect_uris = match clean_redirect_uris(&payload.redirect_uris) {
        Ok(v) => v,
        Err(e) => return bad_request(e),
    };
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM oauth_clients WHERE owner = ?")
        .bind(&me)
        .fetch_one(&state.db)
        .await
        .unwrap_or(MAX_CLIENTS_PER_OWNER);
    if count >= MAX_CLIENTS_PER_OWNER {
        return (StatusCode::CONFLICT, format!("Не больше {MAX_CLIENTS_PER_OWNER} приложений")).into_response();
    }
    let client_id = format!("zc_{}", random_token(16));
    let secret = (!payload.public).then(|| format!("zcs_{}", random_token(32)));
    let created_at = now_secs();
    if let Err(e) = sqlx::query(
        "INSERT INTO oauth_clients (client_id, owner, name, homepage, redirect_uris, secret_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&client_id)
    .bind(&me)
    .bind(&name)
    .bind(&homepage)
    .bind(serde_json::to_string(&redirect_uris).unwrap_or_else(|_| "[]".into()))
    .bind(secret.as_deref().map(sha256_hex))
    .bind(created_at)
    .execute(&state.db)
    .await
    {
        return internal("создание приложения", e);
    }
    info!(owner = %me, client_id = %client_id, public = payload.public, "OAuth: создано приложение");
    let client = Client { client_id, owner: me, name, homepage, redirect_uris, secret_hash: secret.as_deref().map(sha256_hex), created_at };
    let mut body = client.to_json();
    if let Some(secret) = secret {
        body["clientSecret"] = Value::String(secret);
    }
    (StatusCode::CREATED, Json(body)).into_response()
}

async fn owned_client(state: &Arc<AppState>, me: &str, client_id: &str) -> Result<Client, Response> {
    match load_client(&state.db, client_id).await {
        Ok(Some(client)) if client.owner == me => Ok(client),
        Ok(_) => Err(StatusCode::NOT_FOUND.into_response()),
        Err(e) => Err(internal("чтение приложения", e)),
    }
}

pub(crate) async fn update_client(
    State(state): State<Arc<AppState>>,
    VerifiedUser(me): VerifiedUser,
    Path(client_id): Path<String>,
    Json(payload): Json<ClientPayload>,
) -> Response {
    let mut client = match owned_client(&state, &me, &client_id).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    client.name = match clean_name(&payload.name) {
        Ok(v) => v,
        Err(e) => return bad_request(e),
    };
    client.homepage = match clean_homepage(payload.homepage.as_deref()) {
        Ok(v) => v,
        Err(e) => return bad_request(e),
    };
    client.redirect_uris = match clean_redirect_uris(&payload.redirect_uris) {
        Ok(v) => v,
        Err(e) => return bad_request(e),
    };
    if let Err(e) = sqlx::query("UPDATE oauth_clients SET name = ?, homepage = ?, redirect_uris = ? WHERE client_id = ?")
        .bind(&client.name)
        .bind(&client.homepage)
        .bind(serde_json::to_string(&client.redirect_uris).unwrap_or_else(|_| "[]".into()))
        .bind(&client.client_id)
        .execute(&state.db)
        .await
    {
        return internal("изменение приложения", e);
    }
    Json(client.to_json()).into_response()
}

/// Новый секрет; старый перестаёт работать сразу. Публичному клиенту секрет не положен.
pub(crate) async fn rotate_client_secret(
    State(state): State<Arc<AppState>>,
    VerifiedUser(me): VerifiedUser,
    Path(client_id): Path<String>,
) -> Response {
    let client = match owned_client(&state, &me, &client_id).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if client.is_public() {
        return bad_request("У публичного приложения нет секрета — вход только с PKCE");
    }
    let secret = format!("zcs_{}", random_token(32));
    if let Err(e) = sqlx::query("UPDATE oauth_clients SET secret_hash = ? WHERE client_id = ?")
        .bind(sha256_hex(&secret))
        .bind(&client.client_id)
        .execute(&state.db)
        .await
    {
        return internal("смена секрета", e);
    }
    info!(owner = %me, client_id = %client.client_id, "OAuth: секрет приложения заменён");
    Json(json!({ "clientId": client.client_id, "clientSecret": secret })).into_response()
}

pub(crate) async fn delete_client(
    State(state): State<Arc<AppState>>,
    VerifiedUser(me): VerifiedUser,
    Path(client_id): Path<String>,
) -> Response {
    if let Err(r) = owned_client(&state, &me, &client_id).await {
        return r;
    }
    let result = async {
        let mut tx = state.db.begin().await?;
        for sql in [
            "DELETE FROM oauth_tokens WHERE client_id = ?",
            "DELETE FROM oauth_codes WHERE client_id = ?",
            "DELETE FROM oauth_grants WHERE client_id = ?",
            "DELETE FROM oauth_clients WHERE client_id = ?",
        ] {
            sqlx::query(sql).bind(&client_id).execute(&mut *tx).await?;
        }
        tx.commit().await
    }
    .await;
    match result {
        Ok(()) => {
            info!(owner = %me, client_id = %client_id, "OAuth: приложение удалено");
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => internal("удаление приложения", e),
    }
}

// ============================================================
// СОГЛАСИЯ («Подключённые приложения»)
// ============================================================

pub(crate) async fn list_grants(State(state): State<Arc<AppState>>, VerifiedUser(me): VerifiedUser) -> Response {
    let rows = match sqlx::query(
        "SELECT g.client_id, g.scope, g.created_at, g.last_used_at, c.name, c.homepage, c.owner
         FROM oauth_grants g JOIN oauth_clients c ON c.client_id = g.client_id
         WHERE g.username = ? ORDER BY g.last_used_at DESC",
    )
    .bind(&me)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(e) => return internal("список согласий", e),
    };
    let grants: Vec<Value> = rows
        .iter()
        .map(|row| {
            json!({
                "clientId": row.get::<String, _>("client_id"),
                "name": row.get::<String, _>("name"),
                "homepage": row.get::<String, _>("homepage"),
                "owner": row.get::<String, _>("owner"),
                "scopes": split_scope(&row.get::<String, _>("scope")),
                "createdAt": row.get::<i64, _>("created_at"),
                "lastUsedAt": row.get::<i64, _>("last_used_at"),
            })
        })
        .collect();
    Json(json!({ "grants": grants })).into_response()
}

pub(crate) async fn revoke_grant(
    State(state): State<Arc<AppState>>,
    VerifiedUser(me): VerifiedUser,
    Path(client_id): Path<String>,
) -> Response {
    match revoke_access(&state.db, &me, &client_id).await {
        Ok(()) => {
            info!(user = %me, client_id = %client_id, "OAuth: доступ приложения отозван");
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => internal("отзыв доступа", e),
    }
}

async fn revoke_access(pool: &SqlitePool, username: &str, client_id: &str) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    for sql in [
        "DELETE FROM oauth_tokens WHERE username = ? AND client_id = ?",
        "DELETE FROM oauth_codes WHERE username = ? AND client_id = ?",
        "DELETE FROM oauth_grants WHERE username = ? AND client_id = ?",
    ] {
        sqlx::query(sql).bind(username).bind(client_id).execute(&mut *tx).await?;
    }
    tx.commit().await
}

// ============================================================
// АВТОРИЗАЦИЯ
// ============================================================

fn split_scope(scope: &str) -> Vec<String> {
    SUPPORTED_SCOPES
        .iter()
        .filter(|s| scope.split_whitespace().any(|x| x == **s))
        .map(|s| s.to_string())
        .collect()
}

/// Нормализует scope: известные значения в каноническом порядке. Пустой — `openid profile`.
fn parse_scope(raw: Option<&str>) -> Result<String, String> {
    let raw = raw.unwrap_or("").trim();
    if raw.is_empty() {
        return Ok("openid profile".into());
    }
    if let Some(unknown) = raw.split_whitespace().find(|s| !SUPPORTED_SCOPES.contains(s)) {
        return Err(format!("Неизвестный scope: {unknown}"));
    }
    Ok(split_scope(raw).join(" "))
}

fn scope_covers(granted: &str, requested: &str) -> bool {
    requested.split_whitespace().all(|s| granted.split_whitespace().any(|g| g == s))
}

fn merge_scope(a: &str, b: &str) -> String {
    split_scope(&format!("{a} {b}")).join(" ")
}

#[derive(Deserialize, Default, Clone)]
pub(crate) struct AuthorizeParams {
    #[serde(default)]
    response_type: Option<String>,
    #[serde(default)]
    client_id: Option<String>,
    #[serde(default)]
    redirect_uri: Option<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    code_challenge: Option<String>,
    #[serde(default)]
    code_challenge_method: Option<String>,
    #[serde(default)]
    nonce: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
}

struct ValidAuthorize {
    client: Client,
    redirect_uri: String,
    scope: String,
    state: Option<String>,
    code_challenge: Option<String>,
    nonce: Option<String>,
    prompt: Option<String>,
}

enum AuthorizeError {
    /// Клиент или адрес возврата не подтверждены — на адрес возврата нельзя.
    Fatal(String),
    /// Ошибка по RFC 6749 §4.1.2.1 — сообщается сайту через адрес возврата.
    Redirect { redirect_uri: String, state: Option<String>, error: &'static str, description: String },
}

fn is_pkce_value(value: &str) -> bool {
    (43..=128).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

async fn validate_authorize(state: &Arc<AppState>, params: &AuthorizeParams) -> Result<ValidAuthorize, AuthorizeError> {
    let client_id = params.client_id.as_deref().unwrap_or("").trim();
    if client_id.is_empty() {
        return Err(AuthorizeError::Fatal("В запросе нет client_id.".into()));
    }
    let client = match load_client(&state.db, client_id).await {
        Ok(Some(client)) => client,
        Ok(None) => return Err(AuthorizeError::Fatal("Приложение не найдено: возможно, его удалили.".into())),
        Err(e) => {
            error!("OAuth: чтение клиента: {e}");
            return Err(AuthorizeError::Fatal("Сервер не смог проверить приложение. Попробуйте позже.".into()));
        }
    };
    let redirect_uri = params.redirect_uri.as_deref().unwrap_or("").trim().to_string();
    if redirect_uri.is_empty() || !redirect_uri_allowed(&client, &redirect_uri) {
        return Err(AuthorizeError::Fatal(
            "Адрес возврата не зарегистрирован для этого приложения.".into(),
        ));
    }
    let state_param = params.state.clone().filter(|s| !s.is_empty());
    let fail = |error: &'static str, description: String| AuthorizeError::Redirect {
        redirect_uri: redirect_uri.clone(),
        state: state_param.clone(),
        error,
        description,
    };
    if state_param.as_ref().is_some_and(|s| s.len() > MAX_STATE_LEN) {
        return Err(fail("invalid_request", "state is too long".into()));
    }
    if params.response_type.as_deref() != Some("code") {
        return Err(fail("unsupported_response_type", "only response_type=code is supported".into()));
    }
    let scope = parse_scope(params.scope.as_deref()).map_err(|e| fail("invalid_scope", e))?;
    let code_challenge = params.code_challenge.clone().filter(|c| !c.is_empty());
    if let Some(challenge) = &code_challenge {
        if params.code_challenge_method.as_deref() != Some("S256") {
            return Err(fail("invalid_request", "code_challenge_method must be S256".into()));
        }
        if !is_pkce_value(challenge) {
            return Err(fail("invalid_request", "malformed code_challenge".into()));
        }
    } else if client.is_public() {
        return Err(fail("invalid_request", "PKCE (code_challenge, S256) is required for public clients".into()));
    }
    let nonce = params.nonce.clone().filter(|n| !n.is_empty());
    if nonce.as_ref().is_some_and(|n| n.len() > MAX_NONCE_LEN) {
        return Err(fail("invalid_request", "nonce is too long".into()));
    }
    let prompt = params.prompt.clone().filter(|p| !p.is_empty());
    if let Some(p) = &prompt {
        if p.split_whitespace().any(|v| !matches!(v, "none" | "login" | "consent" | "select_account")) {
            return Err(fail("invalid_request", "unsupported prompt value".into()));
        }
    }
    Ok(ValidAuthorize { client, redirect_uri, scope, state: state_param, code_challenge, nonce, prompt })
}

fn append_query(base: &str, pairs: &[(&str, &str)]) -> String {
    let mut url = base.to_string();
    let mut sep = if base.contains('?') { '&' } else { '?' };
    for (k, v) in pairs {
        url.push(sep);
        url.push_str(&urlencoding_encode(k));
        url.push('=');
        url.push_str(&urlencoding_encode(v));
        sep = '&';
    }
    url
}

fn urlencoding_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn error_redirect(issuer: &str, redirect_uri: &str, state: Option<&str>, error: &str, description: &str) -> String {
    let mut pairs = vec![("error", error), ("error_description", description)];
    if let Some(s) = state {
        pairs.push(("state", s));
    }
    pairs.push(("iss", issuer));
    append_query(redirect_uri, &pairs)
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn error_page(message: &str) -> Response {
    let body = format!(
        "<!DOCTYPE html><html lang=\"ru\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
         <title>Вход через Zali</title><style>body{{font:16px/1.5 system-ui,sans-serif;background:#0f1012;color:#e8e8e8;display:grid;place-items:center;min-height:100vh;margin:0}}\
         main{{max-width:420px;padding:32px}}h1{{font-size:20px;margin:0 0 8px}}p{{color:#a0a0a0;margin:0}}</style></head>\
         <body><main><h1>Не удалось войти через Zali</h1><p>{}</p></main></body></html>",
        html_escape(message)
    );
    (StatusCode::BAD_REQUEST, Html(body)).into_response()
}

/// `GET /oauth/authorize` — точка входа для сайтов. Проверяет клиента и отправляет на
/// экран согласия веб-клиента; сам запрос (как есть) уходит туда в параметре `oauth`.
pub(crate) async fn authorize_entry(
    State(state): State<Arc<AppState>>,
    RawQuery(raw): RawQuery,
    Query(params): Query<AuthorizeParams>,
) -> Response {
    let issuer = &state.config.oauth.issuer;
    match validate_authorize(&state, &params).await {
        Ok(_) => {
            let target = append_query(&state.config.oauth.web_client_url, &[("oauth", raw.as_deref().unwrap_or(""))]);
            redirect_found(&target)
        }
        Err(AuthorizeError::Fatal(message)) => error_page(&message),
        Err(AuthorizeError::Redirect { redirect_uri, state: s, error, description }) => {
            redirect_found(&error_redirect(issuer, &redirect_uri, s.as_deref(), error, &description))
        }
    }
}

fn redirect_found(location: &str) -> Response {
    let mut response = StatusCode::FOUND.into_response();
    if let Ok(value) = HeaderValue::from_str(location) {
        response.headers_mut().insert(header::LOCATION, value);
    }
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn fatal_json(status: StatusCode, error: &str, message: &str) -> Response {
    (status, Json(json!({ "error": error, "message": message }))).into_response()
}

/// `GET /api/oauth/authorize/info` — для экрана согласия: кто просит и что получит.
pub(crate) async fn authorize_info(
    State(state): State<Arc<AppState>>,
    VerifiedUser(me): VerifiedUser,
    Query(params): Query<AuthorizeParams>,
) -> Response {
    let valid = match validate_authorize(&state, &params).await {
        Ok(v) => v,
        Err(AuthorizeError::Fatal(message)) => return fatal_json(StatusCode::BAD_REQUEST, "invalid_client", &message),
        Err(AuthorizeError::Redirect { description, error, .. }) => {
            return fatal_json(StatusCode::BAD_REQUEST, error, &description)
        }
    };
    let granted: Option<String> = sqlx::query_scalar("SELECT scope FROM oauth_grants WHERE username = ? AND client_id = ?")
        .bind(&me)
        .bind(&valid.client.client_id)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);
    let preview = match user_claims(&state, &me, &valid.scope).await {
        Ok(claims) => claims,
        Err(r) => return r,
    };
    let redirect_host = reqwest::Url::parse(&valid.redirect_uri)
        .ok()
        .map(|u| match u.host_str() {
            Some(host) => host.to_string(),
            None => format!("{}:", u.scheme()),
        })
        .unwrap_or_default();
    Json(json!({
        "client": {
            "clientId": valid.client.client_id,
            "name": valid.client.name,
            "homepage": valid.client.homepage,
            "owner": valid.client.owner,
            "redirectHost": redirect_host,
        },
        "scopes": split_scope(&valid.scope),
        "granted": granted.as_deref().is_some_and(|g| scope_covers(g, &valid.scope)),
        "prompt": valid.prompt,
        "shared": preview,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub(crate) struct DecisionPayload {
    #[serde(flatten)]
    params: AuthorizeParams,
    approve: bool,
}

/// `POST /api/oauth/authorize` — решение человека. Ответ `{redirect}`: веб-клиент
/// переходит туда сам (сайт получает `code` и `state`).
pub(crate) async fn authorize_decision(
    State(state): State<Arc<AppState>>,
    VerifiedUser(me): VerifiedUser,
    Json(payload): Json<DecisionPayload>,
) -> Response {
    let issuer = state.config.oauth.issuer.clone();
    let valid = match validate_authorize(&state, &payload.params).await {
        Ok(v) => v,
        Err(AuthorizeError::Fatal(message)) => return fatal_json(StatusCode::BAD_REQUEST, "invalid_client", &message),
        Err(AuthorizeError::Redirect { redirect_uri, state: s, error, description }) => {
            return Json(json!({ "redirect": error_redirect(&issuer, &redirect_uri, s.as_deref(), error, &description) }))
                .into_response()
        }
    };
    if !payload.approve {
        info!(user = %me, client_id = %valid.client.client_id, "OAuth: вход отклонён");
        // prompt=none: сайт просил войти без вопросов, а согласия ещё нет.
        let silent = valid.prompt.as_deref().is_some_and(|p| p.split_whitespace().any(|v| v == "none"));
        let (error, description) = if silent {
            ("consent_required", "the user has not approved this application yet")
        } else {
            ("access_denied", "the user denied the request")
        };
        let url = error_redirect(&issuer, &valid.redirect_uri, valid.state.as_deref(), error, description);
        return Json(json!({ "redirect": url })).into_response();
    }
    if !rate_allow(&state, format!("oauth-authorize:{}", me.to_lowercase()), 60) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let now = now_secs();
    let code = random_token(32);
    let result = async {
        let mut tx = state.db.begin().await?;
        let existing: Option<String> =
            sqlx::query_scalar("SELECT scope FROM oauth_grants WHERE username = ? AND client_id = ?")
                .bind(&me)
                .bind(&valid.client.client_id)
                .fetch_optional(&mut *tx)
                .await?;
        let scope = merge_scope(existing.as_deref().unwrap_or(""), &valid.scope);
        sqlx::query(
            "INSERT INTO oauth_grants (username, client_id, scope, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(username, client_id) DO UPDATE SET scope = excluded.scope, last_used_at = excluded.last_used_at",
        )
        .bind(&me)
        .bind(&valid.client.client_id)
        .bind(&scope)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO oauth_codes (code_hash, client_id, username, redirect_uri, scope, code_challenge, nonce, auth_time, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(sha256_hex(&code))
        .bind(&valid.client.client_id)
        .bind(&me)
        .bind(&valid.redirect_uri)
        .bind(&valid.scope)
        .bind(&valid.code_challenge)
        .bind(&valid.nonce)
        .bind(now)
        .bind(now + CODE_TTL_SECS)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }
    .await;
    if let Err(e) = result {
        return internal("выдача кода", e);
    }
    info!(user = %me, client_id = %valid.client.client_id, scope = %valid.scope, "OAuth: вход разрешён");
    let mut pairs = vec![("code", code.as_str())];
    if let Some(s) = valid.state.as_deref() {
        pairs.push(("state", s));
    }
    pairs.push(("iss", issuer.as_str()));
    Json(json!({ "redirect": append_query(&valid.redirect_uri, &pairs) })).into_response()
}

// ============================================================
// ТОКЕНЫ И ДАННЫЕ ПОЛЬЗОВАТЕЛЯ (публичные, CORS для любого сайта)
// ============================================================

fn oauth_error(status: StatusCode, error: &str, description: &str) -> Response {
    let mut response = (status, Json(json!({ "error": error, "error_description": description }))).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if status == StatusCode::UNAUTHORIZED {
        response
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Basic realm=\"zali\""));
    }
    response
}

#[derive(Deserialize, Default)]
pub(crate) struct TokenRequest {
    #[serde(default)]
    grant_type: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    redirect_uri: Option<String>,
    #[serde(default)]
    client_id: Option<String>,
    #[serde(default)]
    client_secret: Option<String>,
    #[serde(default)]
    code_verifier: Option<String>,
}

/// `client_secret_basic`: `Authorization: Basic base64(urlencode(id):urlencode(secret))`.
fn basic_credentials(headers: &HeaderMap) -> Option<(String, String)> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let encoded = raw.strip_prefix("Basic ").or_else(|| raw.strip_prefix("basic "))?;
    let decoded = base64::engine::general_purpose::STANDARD.decode(encoded.trim()).ok()?;
    let text = String::from_utf8(decoded).ok()?;
    let (id, secret) = text.split_once(':')?;
    let unescape = |v: &str| {
        let v = v.replace('+', " ");
        percent_decode(&v)
    };
    Some((unescape(id), unescape(secret)))
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(b) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `POST /oauth/token` — обмен кода на токены (`application/x-www-form-urlencoded`).
pub(crate) async fn token(
    State(state): State<Arc<AppState>>,
    axum::extract::ConnectInfo(remote_addr): axum::extract::ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    axum::Form(req): axum::Form<TokenRequest>,
) -> Response {
    let ip = crate::auth::rate_bucket_ip(crate::auth::extract_client_ip(remote_addr, &headers));
    if !rate_allow(&state, format!("oauth-token:{ip}"), 60) {
        return oauth_error(StatusCode::TOO_MANY_REQUESTS, "slow_down", "too many requests");
    }
    if req.grant_type.as_deref() != Some("authorization_code") {
        return oauth_error(StatusCode::BAD_REQUEST, "unsupported_grant_type", "only authorization_code is supported");
    }
    // Клиент: из Basic или из тела (client_secret_post / публичный клиент).
    let basic = basic_credentials(&headers);
    if basic.is_some() && req.client_secret.is_some() {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_request", "use one client authentication method");
    }
    let (client_id, secret) = match basic {
        Some((id, secret)) => (id, Some(secret)),
        None => (req.client_id.clone().unwrap_or_default(), req.client_secret.clone()),
    };
    if req.client_id.as_deref().is_some_and(|id| id != client_id) {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_request", "client_id mismatch");
    }
    let client = match load_client(&state.db, &client_id).await {
        Ok(Some(c)) => c,
        Ok(None) => return oauth_error(StatusCode::UNAUTHORIZED, "invalid_client", "unknown client"),
        Err(e) => return internal("чтение клиента", e),
    };
    match (&client.secret_hash, &secret) {
        (Some(hash), Some(secret)) if constant_time_eq(hash.as_bytes(), sha256_hex(secret).as_bytes()) => {}
        (None, None) => {}
        (None, Some(_)) => return oauth_error(StatusCode::UNAUTHORIZED, "invalid_client", "public client has no secret"),
        _ => {
            warn!(client_id = %client_id, ip = %ip, "OAuth: неверный секрет клиента");
            return oauth_error(StatusCode::UNAUTHORIZED, "invalid_client", "client authentication failed");
        }
    }
    let code = req.code.as_deref().unwrap_or("").trim();
    if code.is_empty() {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_request", "code is required");
    }
    let now = now_secs();
    // Уборка просроченного — заодно, раз уж пришли: таблицы маленькие, индекс есть.
    let _ = sqlx::query("DELETE FROM oauth_codes WHERE expires_at < ?").bind(now).execute(&state.db).await;
    let _ = sqlx::query("DELETE FROM oauth_tokens WHERE expires_at < ?").bind(now).execute(&state.db).await;
    // Код одноразовый: удаляется тем же запросом, что читается.
    let row = match sqlx::query(
        "DELETE FROM oauth_codes WHERE code_hash = ?
         RETURNING client_id, username, redirect_uri, scope, code_challenge, nonce, auth_time, expires_at",
    )
    .bind(sha256_hex(code))
    .fetch_optional(&state.db)
    .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant", "invalid or used code"),
        Err(e) => return internal("чтение кода", e),
    };
    let code_client: String = row.get("client_id");
    let username: String = row.get("username");
    let redirect_uri: String = row.get("redirect_uri");
    let scope: String = row.get("scope");
    let challenge: Option<String> = row.get("code_challenge");
    let nonce: Option<String> = row.get("nonce");
    let auth_time: i64 = row.get("auth_time");
    let expires_at: i64 = row.get("expires_at");
    if code_client != client.client_id || expires_at < now {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant", "invalid or expired code");
    }
    if req.redirect_uri.as_deref() != Some(redirect_uri.as_str()) {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant", "redirect_uri mismatch");
    }
    match (&challenge, req.code_verifier.as_deref()) {
        (Some(challenge), Some(verifier)) => {
            let computed = b64url(&Sha256::digest(verifier.as_bytes()));
            if !is_pkce_value(verifier) || !constant_time_eq(computed.as_bytes(), challenge.as_bytes()) {
                return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant", "PKCE verification failed");
            }
        }
        (Some(_), None) => return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant", "code_verifier is required"),
        (None, Some(_)) => return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant", "unexpected code_verifier"),
        (None, None) => {}
    }
    // Доступ могли отозвать, пока сайт нёс код.
    let granted: Option<String> = sqlx::query_scalar("SELECT scope FROM oauth_grants WHERE username = ? AND client_id = ?")
        .bind(&username)
        .bind(&client.client_id)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);
    if !granted.as_deref().is_some_and(|g| scope_covers(g, &scope)) {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant", "access was revoked");
    }
    let token_version: Option<i64> = match sqlx::query_scalar("SELECT token_version FROM users WHERE username = ?")
        .bind(&username)
        .fetch_optional(&state.db)
        .await
    {
        Ok(v) => v,
        Err(e) => return internal("версия токена", e),
    };
    let Some(token_version) = token_version else {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_grant", "account not found");
    };
    let access_token = format!("zat_{}", random_token(32));
    if let Err(e) = sqlx::query(
        "INSERT INTO oauth_tokens (token_hash, client_id, username, scope, token_version, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(sha256_hex(&access_token))
    .bind(&client.client_id)
    .bind(&username)
    .bind(&scope)
    .bind(token_version)
    .bind(now + ACCESS_TTL_SECS)
    .execute(&state.db)
    .await
    {
        return internal("выдача токена", e);
    }
    let _ = sqlx::query("UPDATE oauth_grants SET last_used_at = ? WHERE username = ? AND client_id = ?")
        .bind(now)
        .bind(&username)
        .bind(&client.client_id)
        .execute(&state.db)
        .await;
    let mut body = json!({
        "access_token": access_token,
        "token_type": "Bearer",
        "expires_in": ACCESS_TTL_SECS,
        "scope": scope,
    });
    if scope.split_whitespace().any(|s| s == "openid") {
        let signer = match signer(&state).await {
            Ok(s) => s,
            Err(r) => return r,
        };
        let mut claims = match user_claims(&state, &username, &scope).await {
            Ok(Value::Object(map)) => map,
            Ok(_) => serde_json::Map::new(),
            Err(r) => return r,
        };
        claims.insert("iss".into(), json!(state.config.oauth.issuer));
        claims.insert("aud".into(), json!(client.client_id));
        claims.insert("iat".into(), json!(now));
        claims.insert("exp".into(), json!(now + ACCESS_TTL_SECS));
        claims.insert("auth_time".into(), json!(auth_time));
        claims.insert("azp".into(), json!(client.client_id));
        if let Some(nonce) = nonce {
            claims.insert("nonce".into(), json!(nonce));
        }
        let mut header = jsonwebtoken::Header::new(jsonwebtoken::Algorithm::RS256);
        header.kid = Some(signer.kid.clone());
        match jsonwebtoken::encode(&header, &Value::Object(claims), &signer.encoding) {
            Ok(id_token) => body["id_token"] = Value::String(id_token),
            Err(e) => return internal("подпись id_token", e),
        }
    }
    info!(user = %username, client_id = %client.client_id, "OAuth: выданы токены");
    let mut response = Json(body).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

async fn subject_for(pool: &SqlitePool, username: &str) -> Result<String, sqlx::Error> {
    sqlx::query("INSERT OR IGNORE INTO oauth_subjects (username, sub) VALUES (?, ?)")
        .bind(username)
        .bind(random_token(18))
        .execute(pool)
        .await?;
    sqlx::query_scalar("SELECT sub FROM oauth_subjects WHERE username = ?")
        .bind(username)
        .fetch_one(pool)
        .await
}

async fn has_avatar(state: &Arc<AppState>, username: &str) -> bool {
    let dir = crate::assets::user_avatar_asset_dir(&state.data_dir, username);
    if tokio::fs::try_exists(dir.join("avatar.bin")).await.unwrap_or(false) {
        return true;
    }
    sqlx::query_scalar::<_, i64>("SELECT 1 FROM avatars WHERE username = ? LIMIT 1")
        .bind(username)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .is_some()
}

/// Данные о человеке по scope — одинаковые в `/oauth/userinfo`, в `id_token` и в
/// предпросмотре на экране согласия.
async fn user_claims(state: &Arc<AppState>, username: &str, scope: &str) -> Result<Value, Response> {
    let sub = subject_for(&state.db, username).await.map_err(|e| internal("sub", e))?;
    let mut claims = serde_json::Map::new();
    claims.insert("sub".into(), json!(sub));
    let scopes = split_scope(scope);
    if scopes.iter().any(|s| s == "profile") {
        let display: Option<String> =
            sqlx::query_scalar("SELECT display_name FROM user_profiles WHERE username = ? LIMIT 1")
                .bind(username)
                .fetch_optional(&state.db)
                .await
                .unwrap_or(None);
        let display = display.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
        claims.insert("preferred_username".into(), json!(username));
        claims.insert("name".into(), json!(display.unwrap_or_else(|| username.to_string())));
        if has_avatar(state, username).await {
            claims.insert("picture".into(), json!(format!("{}/oauth/picture/{}", state.config.oauth.issuer, sub)));
        }
        claims.insert("profile".into(), json!(format!("https://msg.zalikus.org/profile/{}", urlencoding_encode(username))));
    }
    if scopes.iter().any(|s| s == "email") {
        let row = sqlx::query("SELECT email, email_verified_at FROM users WHERE username = ?")
            .bind(username)
            .fetch_optional(&state.db)
            .await
            .map_err(|e| internal("почта", e))?;
        if let Some(row) = row {
            let email: Option<String> = row.get("email");
            let verified: Option<i64> = row.get("email_verified_at");
            if let (Some(email), Some(_)) = (email.filter(|e| !e.is_empty()), verified) {
                claims.insert("email".into(), json!(email));
                claims.insert("email_verified".into(), json!(true));
            }
        }
    }
    Ok(Value::Object(claims))
}

fn bearer_error(description: &str) -> Response {
    let mut response = (StatusCode::UNAUTHORIZED, Json(json!({ "error": "invalid_token", "error_description": description })))
        .into_response();
    if let Ok(value) = HeaderValue::from_str(&format!("Bearer error=\"invalid_token\", error_description=\"{description}\"")) {
        response.headers_mut().insert(header::WWW_AUTHENTICATE, value);
    }
    response
}

/// `GET|POST /oauth/userinfo` — данные по access-токену.
pub(crate) async fn userinfo(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
        .map(str::trim)
        .filter(|t| !t.is_empty())
    else {
        let mut response = StatusCode::UNAUTHORIZED.into_response();
        response.headers_mut().insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        return response;
    };
    let row = match sqlx::query(
        "SELECT t.client_id, t.username, t.scope, t.token_version, t.expires_at, u.token_version AS current_version,
                g.scope AS granted
         FROM oauth_tokens t
         JOIN users u ON u.username = t.username
         LEFT JOIN oauth_grants g ON g.username = t.username AND g.client_id = t.client_id
         WHERE t.token_hash = ?",
    )
    .bind(sha256_hex(token))
    .fetch_optional(&state.db)
    .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return bearer_error("unknown token"),
        Err(e) => return internal("чтение токена", e),
    };
    let scope: String = row.get("scope");
    let granted: Option<String> = row.get("granted");
    if row.get::<i64, _>("expires_at") < now_secs()
        || row.get::<i64, _>("token_version") != row.get::<i64, _>("current_version")
        || !granted.as_deref().is_some_and(|g| scope_covers(g, &scope))
    {
        return bearer_error("token expired or revoked");
    }
    let username: String = row.get("username");
    match user_claims(&state, &username, &scope).await {
        Ok(claims) => {
            let mut response = Json(claims).into_response();
            response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
        }
        Err(r) => r,
    }
}

/// `GET /oauth/picture/:sub` — аватар для сайтов (обычный `/api/avatar` требует входа).
/// Отдаётся только тем, кто хоть одному приложению открыл `profile`.
pub(crate) async fn picture(State(state): State<Arc<AppState>>, Path(sub): Path<String>) -> Response {
    let username: Option<String> = sqlx::query_scalar(
        "SELECT s.username FROM oauth_subjects s
         WHERE s.sub = ? AND EXISTS (
            SELECT 1 FROM oauth_grants g WHERE g.username = s.username AND (' ' || g.scope || ' ') LIKE '% profile %')",
    )
    .bind(&sub)
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);
    let Some(username) = username else { return StatusCode::NOT_FOUND.into_response() };
    let dir = crate::assets::user_avatar_asset_dir(&state.data_dir, &username);
    let data = match crate::assets::read_asset_file(dir, "avatar").await {
        Ok(Some((_, data, _))) => Some(data),
        _ => sqlx::query_scalar::<_, Vec<u8>>("SELECT data FROM avatars WHERE username = ?")
            .bind(&username)
            .fetch_optional(&state.db)
            .await
            .unwrap_or(None),
    };
    let Some(data) = data else { return StatusCode::NOT_FOUND.into_response() };
    let Some(mime) = crate::util::sniff_image_mime(&data) else { return StatusCode::NOT_FOUND.into_response() };
    ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "public, max-age=3600")], data).into_response()
}

pub(crate) async fn discovery(State(state): State<Arc<AppState>>) -> Response {
    let issuer = &state.config.oauth.issuer;
    Json(json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/oauth/authorize"),
        "token_endpoint": format!("{issuer}/oauth/token"),
        "userinfo_endpoint": format!("{issuer}/oauth/userinfo"),
        "jwks_uri": format!("{issuer}/oauth/jwks"),
        "response_types_supported": ["code"],
        "response_modes_supported": ["query"],
        "grant_types_supported": ["authorization_code"],
        "subject_types_supported": ["public"],
        "id_token_signing_alg_values_supported": ["RS256"],
        "scopes_supported": SUPPORTED_SCOPES,
        "token_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post", "none"],
        "code_challenge_methods_supported": ["S256"],
        "claims_supported": ["sub", "iss", "aud", "exp", "iat", "auth_time", "nonce", "name", "preferred_username", "picture", "profile", "email", "email_verified"],
        "prompt_values_supported": ["none", "login", "consent", "select_account"],
        "authorization_response_iss_parameter_supported": true,
    }))
    .into_response()
}

pub(crate) async fn jwks(State(state): State<Arc<AppState>>) -> Response {
    match signer(&state).await {
        Ok(signer) => {
            let mut response = Json(json!({ "keys": [signer.jwk] })).into_response();
            response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=3600"));
            response
        }
        Err(r) => r,
    }
}

/// Публичные точки провайдера: их зовут чужие сайты (в том числе из браузера — SPA с
/// PKCE), поэтому CORS здесь — любой origin, но без учётных данных: cookie сессии
/// Zali этим адресам не нужны и не принимаются.
pub(crate) fn public_router() -> Router<Arc<AppState>> {
    let cors = tower_http::cors::CorsLayer::new()
        .allow_origin(tower_http::cors::Any)
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);
    Router::new()
        .route("/.well-known/openid-configuration", get(discovery))
        .route("/oauth/jwks", get(jwks))
        .route("/oauth/token", axum::routing::post(token))
        .route("/oauth/userinfo", get(userinfo).post(userinfo))
        .route("/oauth/picture/:sub", get(picture))
        .layer(cors)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client(uris: &[&str]) -> Client {
        Client {
            client_id: "c".into(),
            owner: "o".into(),
            name: "n".into(),
            homepage: String::new(),
            redirect_uris: uris.iter().map(|s| s.to_string()).collect(),
            secret_hash: None,
            created_at: 0,
        }
    }

    #[test]
    fn redirect_uris_are_validated() {
        assert!(validate_redirect_uri("https://example.org/cb").is_ok());
        assert!(validate_redirect_uri("http://localhost:8080/cb").is_ok());
        assert!(validate_redirect_uri("http://127.0.0.1/cb").is_ok());
        assert!(validate_redirect_uri("org.example.app:/oauth").is_ok());
        assert!(validate_redirect_uri("http://example.org/cb").is_err());
        assert!(validate_redirect_uri("https://example.org/cb#x").is_err());
        assert!(validate_redirect_uri("javascript:alert(1)").is_err());
        assert!(validate_redirect_uri("myapp://cb").is_err());
        assert!(validate_redirect_uri("https://user:pw@example.org/cb").is_err());
    }

    #[test]
    fn loopback_port_may_differ_but_nothing_else() {
        let c = client(&["http://127.0.0.1/cb", "https://example.org/cb"]);
        assert!(redirect_uri_allowed(&c, "http://127.0.0.1:53211/cb"));
        assert!(!redirect_uri_allowed(&c, "http://127.0.0.1:53211/other"));
        assert!(redirect_uri_allowed(&c, "https://example.org/cb"));
        assert!(!redirect_uri_allowed(&c, "https://example.org/cb?x=1"));
        assert!(!redirect_uri_allowed(&c, "https://example.org:444/cb"));
    }

    #[test]
    fn scopes_are_normalized() {
        assert_eq!(parse_scope(None).unwrap(), "openid profile");
        assert_eq!(parse_scope(Some("email openid")).unwrap(), "openid email");
        assert!(parse_scope(Some("openid messages")).is_err());
        assert!(scope_covers("openid profile email", "openid email"));
        assert!(!scope_covers("openid", "openid email"));
        assert_eq!(merge_scope("openid", "email profile"), "openid profile email");
    }

    #[test]
    fn basic_credentials_are_url_decoded() {
        let mut headers = HeaderMap::new();
        let raw = base64::engine::general_purpose::STANDARD.encode("zc_a%3Ab:s%2Bx");
        headers.insert(header::AUTHORIZATION, HeaderValue::from_str(&format!("Basic {raw}")).unwrap());
        assert_eq!(basic_credentials(&headers), Some(("zc_a:b".into(), "s+x".into())));
    }
}
