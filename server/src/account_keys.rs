//! Вход без пароля на сервере и ключ аккаунта (docs/ACCOUNT_KEYS_PLAN.md).
//!
//! Схема `derived-v1`: клиент выводит из пароля `master = Argon2id(пароль, соль)`,
//! из него HKDF — ключ входа (`authKey`) и ключ хранилища (`vaultKey`). На сервер
//! уходит только `authKey` (base64url, 32 байта) — в том же поле `password`, что и
//! раньше, поэтому bcrypt-хэш, лимиты входа, смена пароля, сброс и привязка почты
//! работают без отдельного кода. Сервер хранит соль и параметры Argon2id и
//! отдаёт их до входа (`GET /api/auth/params`).
//!
//! Ключ аккаунта: открытая часть (`account_keys`, по версиям — история нужна для
//! проверки непрерывности `prevSig` у собеседников) и связка закрытой части
//! (`account_key_bundles`), зашифрованная на клиенте ключом данных (DEK), который
//! обёрнут `vaultKey` и, по желанию, ключом восстановления. Сервер ничего из этого
//! открыть не может; он только хранит и не даёт двум устройствам затереть друг
//! друга (`expectedRevision`).

use crate::{AppState, AuthenticatedUser};
use axum::{
    extract::{ConnectInfo, Path, Query},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use sqlx::{Row, Sqlite, Transaction};
use std::net::SocketAddr;
use std::sync::Arc;
use tracing::{error, info, warn};

pub(crate) const AUTH_SCHEME_PASSWORD: &str = "password";
pub(crate) const AUTH_SCHEME_DERIVED: &str = "derived-v1";

/// Нижняя граница параметров — та же, что у клиента (`pq_kdf`/`auth.js`). Сервер её
/// не ослабит, клиент не примет слабее; верхняя — чтобы чужой аккаунт не вешал
/// устройство на минуты.
pub(crate) const KDF_MIN_M: u32 = 19_456;
pub(crate) const KDF_MIN_T: u32 = 2;
pub(crate) const KDF_MAX_M: u32 = 262_144;
pub(crate) const KDF_MAX_T: u32 = 10;
pub(crate) const KDF_MAX_P: u32 = 4;
/// Параметры, которые сервер называет для несуществующего логина — как у новых
/// аккаунтов, чтобы ответ не выдавал, что логина нет.
pub(crate) const KDF_DEFAULT_M: u32 = 65_536;
pub(crate) const KDF_DEFAULT_T: u32 = 3;
pub(crate) const KDF_DEFAULT_P: u32 = 1;

/// Запросов `GET /api/auth/params` с одного адреса за окно лимитов. Клиент спрашивает
/// их на каждый вход, смену пароля и подтверждение паролем — с запасом на NAT.
const AUTH_PARAMS_PER_IP: usize = 120;

const MAX_PUBLIC_KEY_JSON: usize = 16 * 1024;
const MAX_BUNDLE: usize = 512 * 1024;
const MAX_WRAP: usize = 1024;

#[derive(Deserialize, Clone, Debug)]
pub(crate) struct KdfPayload {
    pub(crate) salt: String,
    pub(crate) m: u32,
    pub(crate) t: u32,
    pub(crate) p: u32,
}

impl KdfPayload {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        let salt = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(self.salt.trim())
            .map_err(|_| "Некорректная соль")?;
        if !(16..=64).contains(&salt.len()) {
            return Err("Некорректная соль");
        }
        if self.m < KDF_MIN_M || self.m > KDF_MAX_M || self.t < KDF_MIN_T || self.t > KDF_MAX_T {
            return Err("Недопустимые параметры Argon2id");
        }
        if self.p < 1 || self.p > KDF_MAX_P || self.m < 8 * self.p {
            return Err("Недопустимые параметры Argon2id");
        }
        Ok(())
    }

    pub(crate) fn params_json(&self) -> String {
        serde_json::json!({ "kdf": "argon2id", "m": self.m, "t": self.t, "p": self.p }).to_string()
    }
}

/// Ключ аккаунта и/или связка. Всё — непрозрачные для сервера строки, кроме
/// `publicKey.version`, по которому идёт нумерация.
#[derive(Deserialize, Clone, Debug, Default)]
#[allow(non_snake_case)]
pub(crate) struct AccountKeyPayload {
    #[serde(default)]
    pub(crate) publicKey: Option<serde_json::Value>,
    #[serde(default)]
    pub(crate) bundle: Option<String>,
    #[serde(default)]
    pub(crate) wrapVault: Option<String>,
    #[serde(default)]
    pub(crate) wrapRecovery: Option<String>,
    /// Ревизия связки, которую клиент видел. 0 — «связки ещё нет».
    #[serde(default)]
    pub(crate) expectedRevision: Option<i64>,
}

pub(crate) struct StoredBundle {
    pub(crate) revision: i64,
    pub(crate) key_version: i64,
}

pub(crate) enum BundleError {
    Bad(&'static str),
    Conflict,
    Db(sqlx::Error),
}

impl From<sqlx::Error> for BundleError {
    fn from(e: sqlx::Error) -> Self {
        // Две записи разом (первая связка, одна и та же следующая версия ключа):
        // вторая упирается в первичный ключ — это конфликт ревизий, а не сбой базы.
        // В WAL вторая транзакция, прочитавшая ревизию до коммита первой, при записи
        // получает SQLITE_BUSY(_SNAPSHOT) — тоже конфликт ревизий.
        if let Some(db) = e.as_database_error() {
            let busy = matches!(db.code().as_deref(), Some("5") | Some("517"));
            if db.is_unique_violation() || busy {
                return BundleError::Conflict;
            }
        }
        BundleError::Db(e)
    }
}

impl BundleError {
    pub(crate) fn into_response(self, context: &str) -> axum::response::Response {
        match self {
            BundleError::Bad(reason) => (StatusCode::BAD_REQUEST, reason).into_response(),
            BundleError::Conflict => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": "bundle_revision_conflict" })),
            )
                .into_response(),
            BundleError::Db(e) => {
                error!("{}: {}", context, e);
                StatusCode::INTERNAL_SERVER_ERROR.into_response()
            }
        }
    }
}

fn opt_limited(value: &Option<String>, max: usize) -> Result<Option<String>, BundleError> {
    match value.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some(v) if v.len() > max => Err(BundleError::Bad("Слишком большая связка ключей")),
        Some(v) => Ok(Some(v.to_string())),
    }
}

/// Записывает новую версию открытого ключа (если есть) и связку — в переданной
/// транзакции. Версия ключа = последняя + 1 и обязана совпасть с
/// `publicKey.version`: версия входит в подписанное клиентом содержимое.
pub(crate) async fn store_account_key_bundle(
    tx: &mut Transaction<'_, Sqlite>,
    owner: &str,
    payload: &AccountKeyPayload,
) -> Result<StoredBundle, BundleError> {
    let bundle = opt_limited(&payload.bundle, MAX_BUNDLE)?;
    let wrap_vault = opt_limited(&payload.wrapVault, MAX_WRAP)?;
    let wrap_recovery = opt_limited(&payload.wrapRecovery, MAX_WRAP)?;

    let current = sqlx::query(
        "SELECT revision, key_version, bundle, wrap_vault FROM account_key_bundles WHERE owner = ?",
    )
    .bind(owner)
    .fetch_optional(&mut **tx)
    .await?;
    let (current_revision, current_key_version) = match &current {
        Some(row) => (row.get::<i64, _>("revision"), row.get::<i64, _>("key_version")),
        None => (0, 0),
    };
    if let Some(expected) = payload.expectedRevision {
        if expected != current_revision {
            return Err(BundleError::Conflict);
        }
    } else if current.is_some() {
        // Перезапись вслепую — ровно то, от чего защищает ревизия.
        return Err(BundleError::Conflict);
    }

    let mut key_version = current_key_version;
    if let Some(public_key) = &payload.publicKey {
        let raw = public_key.to_string();
        if raw.len() > MAX_PUBLIC_KEY_JSON || !public_key.is_object() {
            return Err(BundleError::Bad("Некорректный ключ аккаунта"));
        }
        let latest: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(version), 0) FROM account_keys WHERE owner = ?",
        )
        .bind(owner)
        .fetch_one(&mut **tx)
        .await?;
        let claimed = public_key.get("version").and_then(|v| v.as_i64()).unwrap_or(-1);
        if claimed != latest + 1 {
            return Err(BundleError::Bad("Версия ключа аккаунта должна быть следующей"));
        }
        for field in ["ecdh", "mlkem", "sig"] {
            if public_key.get(field).map(|v| v.is_null()).unwrap_or(true) {
                return Err(BundleError::Bad("Некорректный ключ аккаунта"));
            }
        }
        if bundle.is_none() || wrap_vault.is_none() {
            // Новый ключ без связки — закрытая часть, которую никто больше не откроет.
            return Err(BundleError::Bad("Новый ключ аккаунта требует связку"));
        }
        sqlx::query("INSERT INTO account_keys (owner, version, public_key) VALUES (?, ?, ?)")
            .bind(owner)
            .bind(claimed)
            .bind(&raw)
            .execute(&mut **tx)
            .await?;
        key_version = claimed;
    } else if current.is_none() {
        return Err(BundleError::Bad("Связка без ключа аккаунта"));
    }

    let new_revision = current_revision + 1;
    match current {
        None => {
            sqlx::query(
                "INSERT INTO account_key_bundles
                 (owner, revision, key_version, bundle, wrap_vault, wrap_recovery, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, strftime('%s','now'))",
            )
            .bind(owner)
            .bind(new_revision)
            .bind(key_version)
            .bind(bundle.unwrap_or_default())
            .bind(wrap_vault.unwrap_or_default())
            // "-" («снять») для новой связки значит «нет ключа восстановления».
            .bind(wrap_recovery.filter(|v| v != "-"))
            .execute(&mut **tx)
            .await?;
        }
        Some(_) => {
            // Ключ восстановления: пустая строка в запросе = «не трогать», значение
            // "-" = снять (человек отозвал ключ восстановления).
            let recovery_clear = payload.wrapRecovery.as_deref().map(str::trim) == Some("-");
            let updated = sqlx::query(
                "UPDATE account_key_bundles SET
                    revision = ?,
                    key_version = ?,
                    bundle = COALESCE(?, bundle),
                    wrap_vault = COALESCE(?, wrap_vault),
                    wrap_recovery = CASE WHEN ? THEN NULL ELSE COALESCE(?, wrap_recovery) END,
                    updated_at = strftime('%s','now')
                 WHERE owner = ? AND revision = ?",
            )
            .bind(new_revision)
            .bind(key_version)
            .bind(bundle)
            .bind(wrap_vault)
            .bind(recovery_clear)
            .bind(if recovery_clear { None } else { wrap_recovery })
            .bind(owner)
            .bind(current_revision)
            .execute(&mut **tx)
            .await?;
            if updated.rows_affected() != 1 {
                // Ревизию успели поменять между чтением и записью.
                return Err(BundleError::Conflict);
            }
        }
    }
    Ok(StoredBundle { revision: new_revision, key_version })
}

pub(crate) async fn load_auth_scheme(
    pool: &sqlx::SqlitePool,
    username: &str,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar::<_, String>("SELECT COALESCE(auth_scheme, 'password') FROM users WHERE username = ?")
        .bind(username)
        .fetch_optional(pool)
        .await
}

/// Ответ клиенту, у которого нет схемы derived-v1, на вход в переведённый аккаунт.
pub(crate) fn upgrade_required_response() -> axum::response::Response {
    (
        StatusCode::UPGRADE_REQUIRED,
        "Аккаунт переведён на новый вход — обновите приложение",
    )
        .into_response()
}

fn fake_salt(secret: &[u8], username: &str) -> String {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret).expect("hmac key");
    mac.update(b"zali-auth-salt-v1:");
    mac.update(username.trim().to_lowercase().as_bytes());
    let digest = mac.finalize().into_bytes();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&digest[..16])
}

#[derive(Deserialize)]
pub(crate) struct AuthParamsQuery {
    username: String,
}

/// `GET /api/auth/params?username=` — что клиенту делать с паролем до входа.
/// Для несуществующего логина — правдоподобные параметры со стабильной солью
/// (HMAC от секрета сервера), а не 404.
///
/// Лимит — по адресу спрашивающего, а не по логину: счётчик на логин без
/// авторизации позволял кому угодно исчерпать его и не пустить человека во вход.
pub(crate) async fn auth_params(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    ConnectInfo(remote_addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<AuthParamsQuery>,
) -> impl IntoResponse {
    let username = query.username.trim();
    if username.is_empty() || username.len() > 64 {
        return (StatusCode::BAD_REQUEST, "Некорректный логин").into_response();
    }
    let ip = crate::rate_bucket_ip(crate::extract_client_ip(remote_addr, &headers));
    if !crate::rate_allow(&state, format!("auth-params-ip:{ip}"), AUTH_PARAMS_PER_IP) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let row = sqlx::query(
        "SELECT COALESCE(auth_scheme, 'password') AS scheme, auth_salt, auth_params
         FROM users WHERE username = ?",
    )
    .bind(username)
    .fetch_optional(&state.db)
    .await;
    let fake = || {
        serde_json::json!({
            "scheme": AUTH_SCHEME_DERIVED,
            "kdf": "argon2id",
            "m": KDF_DEFAULT_M, "t": KDF_DEFAULT_T, "p": KDF_DEFAULT_P,
            "salt": fake_salt(&state.config.jwt_secret, username),
        })
    };
    match row {
        Ok(Some(row)) => {
            let scheme: String = row.get("scheme");
            if scheme != AUTH_SCHEME_DERIVED {
                return Json(serde_json::json!({ "scheme": AUTH_SCHEME_PASSWORD })).into_response();
            }
            let salt: Option<String> = row.get("auth_salt");
            let params: Option<String> = row.get("auth_params");
            let params: serde_json::Value = params
                .and_then(|p| serde_json::from_str(&p).ok())
                .unwrap_or(serde_json::Value::Null);
            Json(serde_json::json!({
                "scheme": AUTH_SCHEME_DERIVED,
                "kdf": "argon2id",
                "m": params.get("m"), "t": params.get("t"), "p": params.get("p"),
                "salt": salt,
            }))
            .into_response()
        }
        Ok(None) => Json(fake()).into_response(),
        Err(e) => {
            error!("auth params {}: {}", username, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(Deserialize)]
#[allow(non_snake_case)]
pub(crate) struct UpgradePayload {
    password: String,
    authKey: String,
    kdf: KdfPayload,
    account: AccountKeyPayload,
}

/// `POST /api/auth/upgrade` — перевод аккаунта на derived-v1. Сервер видит пароль
/// здесь в последний раз: проверяет его и в одной транзакции заменяет хэш на хэш
/// `authKey`, записывает соль, параметры, ключ аккаунта и связку.
///
/// `token_version` не повышается: пароль для человека не менялся, и прочие
/// устройства (в том числе старые клиенты) не должны вылететь из сеанса.
pub(crate) async fn upgrade_auth(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(username): AuthenticatedUser,
    Json(payload): Json<UpgradePayload>,
) -> impl IntoResponse {
    if !crate::rate_allow(&state, format!("auth-upgrade:{}", username.to_lowercase()), 10) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    if let Err(reason) = payload.kdf.validate() {
        return (StatusCode::BAD_REQUEST, reason).into_response();
    }
    if !is_auth_key_string(&payload.authKey) {
        return (StatusCode::BAD_REQUEST, "Некорректный ключ входа").into_response();
    }
    let row = sqlx::query("SELECT password_hash, COALESCE(auth_scheme, 'password') AS scheme FROM users WHERE username = ?")
        .bind(&username)
        .fetch_optional(&state.db)
        .await;
    let (hash, scheme) = match row {
        Ok(Some(row)) => (row.get::<String, _>("password_hash"), row.get::<String, _>("scheme")),
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(e) => {
            error!("upgrade {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    if scheme == AUTH_SCHEME_DERIVED {
        return (StatusCode::CONFLICT, "Аккаунт уже переведён").into_response();
    }
    match crate::verify_password(payload.password.clone(), hash).await {
        Ok(true) => {}
        Ok(false) => return (StatusCode::FORBIDDEN, "Неверный пароль").into_response(),
        Err(e) => {
            error!("upgrade verify {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    let new_hash = match crate::hash_password(payload.authKey.clone()).await {
        Ok(h) => h,
        Err(e) => {
            error!("upgrade hash {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            error!("upgrade tx {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    // Схема проверяется ещё раз внутри транзакции: два устройства могли начать переход
    // одновременно, и второе не должно перезаписать соль первого.
    let updated = sqlx::query(
        "UPDATE users SET password_hash = ?, auth_scheme = ?, auth_salt = ?, auth_params = ?
         WHERE username = ? AND COALESCE(auth_scheme, 'password') = 'password'",
    )
    .bind(&new_hash)
    .bind(AUTH_SCHEME_DERIVED)
    .bind(payload.kdf.salt.trim())
    .bind(payload.kdf.params_json())
    .bind(&username)
    .execute(&mut *tx)
    .await;
    match updated {
        Ok(done) if done.rows_affected() == 1 => {}
        Ok(_) => return (StatusCode::CONFLICT, "Аккаунт уже переведён").into_response(),
        Err(e) => {
            error!("upgrade update {}: {}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    // Связки у аккаунта со схемой `password` быть не может (PUT её не принимает,
    // переход — одна транзакция), так что клиент шлёт expectedRevision = 0; иначе —
    // конфликт и откат всего перехода.
    let stored = match store_account_key_bundle(&mut tx, &username, &payload.account).await {
        Ok(stored) => stored,
        Err(e) => return e.into_response("upgrade bundle"),
    };
    if let Err(e) = tx.commit().await {
        error!("upgrade commit {}: {}", username, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    info!("Аккаунт переведён на derived-v1: {}", username);
    crate::notify_key_republish_peers(&state, &username, "account-key").await;
    Json(serde_json::json!({
        "scheme": AUTH_SCHEME_DERIVED,
        "revision": stored.revision,
        "keyVersion": stored.key_version,
    }))
    .into_response()
}

/// base64url без паддинга, ровно 32 байта.
pub(crate) fn is_auth_key_string(value: &str) -> bool {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(value)
        .map(|bytes| bytes.len() == 32)
        .unwrap_or(false)
}

/// `GET /api/account/key-bundle` — своя связка (только владельцу).
pub(crate) async fn get_account_key_bundle(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
) -> impl IntoResponse {
    let row = sqlx::query(
        "SELECT revision, key_version, bundle, wrap_vault, wrap_recovery
         FROM account_key_bundles WHERE owner = ?",
    )
    .bind(&owner)
    .fetch_optional(&state.db)
    .await;
    match row {
        Ok(Some(row)) => Json(serde_json::json!({
            "revision": row.get::<i64, _>("revision"),
            "keyVersion": row.get::<i64, _>("key_version"),
            "bundle": row.get::<String, _>("bundle"),
            "wrapVault": row.get::<String, _>("wrap_vault"),
            "wrapRecovery": row.get::<Option<String>, _>("wrap_recovery"),
        }))
        .into_response(),
        Ok(None) => Json(serde_json::json!({ "revision": 0 })).into_response(),
        Err(e) => {
            error!("get bundle {}: {}", owner, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// `PUT /api/account/key-bundle` — создать/обновить связку и, если передан
/// `publicKey`, выпустить новую версию ключа аккаунта (ротация, сброс без ключа
/// восстановления). Только для аккаунтов derived-v1: у остальных связку открыл бы
/// пароль, который видит сервер.
pub(crate) async fn put_account_key_bundle(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    Json(payload): Json<AccountKeyPayload>,
) -> impl IntoResponse {
    if !crate::rate_allow(&state, format!("account-bundle:{}", owner.to_lowercase()), 30) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    match load_auth_scheme(&state.db, &owner).await {
        Ok(Some(scheme)) if scheme == AUTH_SCHEME_DERIVED => {}
        Ok(Some(_)) => return (StatusCode::CONFLICT, "Сначала переведите аккаунт на новый вход").into_response(),
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(e) => {
            error!("put bundle scheme {}: {}", owner, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            error!("put bundle tx {}: {}", owner, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let stored = match store_account_key_bundle(&mut tx, &owner, &payload).await {
        Ok(stored) => stored,
        Err(e) => return e.into_response("put bundle"),
    };
    if let Err(e) = tx.commit().await {
        error!("put bundle commit {}: {}", owner, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if payload.publicKey.is_some() {
        warn!("Новая версия ключа аккаунта {}: v{}", owner, stored.key_version);
        // Собеседники перезаворачивают ключи переписок под новую версию.
        crate::notify_key_republish_peers(&state, &owner, "account-key").await;
        // Выводимые ключи личных переписок зависят от версии ключа аккаунта.
        crate::dm_kem::notify_dm_peers_account_key_changed(&state, &owner, stored.key_version).await;
    }
    Json(serde_json::json!({ "revision": stored.revision, "keyVersion": stored.key_version })).into_response()
}

/// `GET /api/users/:username/account-keys` — все версии открытого ключа аккаунта,
/// от старой к новой. Пусто — у человека старый клиент или аккаунт не переведён.
pub(crate) async fn get_user_account_keys(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(_viewer): AuthenticatedUser,
    Path(username): Path<String>,
) -> impl IntoResponse {
    let owner = crate::resolve_username_casing(&state.db, username.trim()).await;
    let rows = sqlx::query(
        "SELECT version, public_key, created_at FROM account_keys WHERE owner = ? ORDER BY version ASC",
    )
    .bind(&owner)
    .fetch_all(&state.db)
    .await;
    match rows {
        Ok(rows) => {
            let keys: Vec<serde_json::Value> = rows
                .into_iter()
                .filter_map(|row| {
                    let raw: String = row.get("public_key");
                    let key: serde_json::Value = serde_json::from_str(&raw).ok()?;
                    Some(serde_json::json!({
                        "version": row.get::<i64, _>("version"),
                        "publicKey": key,
                        "createdAt": row.get::<i64, _>("created_at"),
                    }))
                })
                .collect();
            // Флаги клиента (dm_kem.rs): без `dm-derived-v1` в личку выводимым ключом не пишут.
            let capabilities = crate::dm_kem::capabilities_of(&state.db, &owner).await;
            Json(serde_json::json!({ "owner": owner, "keys": keys, "capabilities": capabilities })).into_response()
        }
        Err(e) => {
            error!("account keys {}: {}", owner, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Есть ли у аккаунта ключ — конверт с адресатом `account` без него никто не откроет.
pub(crate) async fn account_has_key(pool: &sqlx::SqlitePool, owner: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM account_keys WHERE owner = ?")
        .bind(owner)
        .fetch_one(pool)
        .await
        .map(|n| n > 0)
}
