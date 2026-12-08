//! Выводимые ключи личных переписок: постквантовая половина (docs/DM_DERIVED_KEYS.md).
//!
//! Ключ направления A→B клиент вычисляет сам из ключей аккаунтов:
//! `HKDF(ML-KEM-секрет ‖ ECDH(A, B))`. ECDH статический — обе стороны получают его
//! из своих закрытых и чужих открытых ключей без всякого обмена. У ML-KEM
//! статического обмена нет: A инкапсулирует секрет на открытый ключ B, причём
//! детерминированно (случайность выводится из закрытого сида A), так что любое
//! устройство A воспроизводит тот же шифротекст само. B нужен только сам
//! шифротекст — он и лежит здесь, одна строка на пару версий ключей:
//! `(sender, recipient, sender_version, recipient_version) → ciphertext`.
//!
//! Сервер его прочитать не может (это шифротекст на ключ получателя) и подменить
//! с пользой тоже: без закрытого ECDH-ключа одной из сторон ключ направления не
//! вычислить, подмена даёт только нерасшифровываемые сообщения — то есть то же,
//! что сервер и так может сделать, не доставив их. Повторная запись тех же байт —
//! не ошибка (идемпотентно, устройства A пишут одно и то же); другие байты на ту
//! же пару версий — 409.

use crate::{AppState, AuthenticatedUser};
use axum::{
    extract::Query,
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use base64::Engine as _;
use serde::Deserialize;
use sqlx::Row;
use std::sync::Arc;
use tracing::{error, info};

/// Длина шифротекста ML-KEM-768 (FIPS 203).
const MLKEM768_CIPHERTEXT_BYTES: usize = 1088;

pub(crate) async fn ensure_schema(pool: &sqlx::SqlitePool) {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS dm_kem (
            sender TEXT NOT NULL,
            recipient TEXT NOT NULL,
            sender_version INTEGER NOT NULL,
            recipient_version INTEGER NOT NULL,
            ciphertext TEXT NOT NULL,
            created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
            PRIMARY KEY (sender, recipient, sender_version, recipient_version)
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы dm_kem");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_dm_kem_recipient ON dm_kem (recipient, sender)")
        .execute(pool)
        .await
        .expect("Ошибка создания индекса dm_kem");
    // Что умеет клиент аккаунта. Нужно ради одного перехода: клиенты 0.2b100–0.2b106
    // уже публикуют ключ аккаунта, но выводимых ключей личек не знают — по одному
    // наличию ключа их не отличить, а писать им выводимым ключом значит слать
    // сообщения, которые они не откроют. Новый клиент ставит `dm-derived-v1` при
    // каждом входе; нет флага — собеседник видит «нужно обновить приложение».
    // Флаг не подписан: соврать сервер может, но выиграет этим только то, что и так
    // может, — недоставку.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS account_capabilities (
            owner TEXT NOT NULL,
            capability TEXT NOT NULL,
            updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
            PRIMARY KEY (owner, capability)
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы account_capabilities");
}

const MAX_CAPABILITIES: usize = 16;

fn capability_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 32
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Флаги клиента аккаунта для справочника ключей (`GET /api/users/:u/account-keys`).
pub(crate) async fn capabilities_of(pool: &sqlx::SqlitePool, owner: &str) -> Vec<String> {
    sqlx::query_scalar::<_, String>(
        "SELECT capability FROM account_capabilities WHERE owner = ? ORDER BY capability",
    )
    .bind(owner.trim().to_lowercase())
    .fetch_all(pool)
    .await
    .unwrap_or_default()
}

#[derive(Deserialize)]
pub(crate) struct PutCapabilitiesPayload {
    capabilities: Vec<String>,
}

/// `PUT /api/account/capabilities` — набор флагов целиком (заменяет прежний).
pub(crate) async fn put_capabilities(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    Json(payload): Json<PutCapabilitiesPayload>,
) -> impl IntoResponse {
    let owner = owner.trim().to_lowercase();
    if !crate::rate_allow(&state, format!("capabilities:{owner}"), 30) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let mut caps: Vec<String> = payload.capabilities.iter().map(|c| c.trim().to_string()).collect();
    caps.sort();
    caps.dedup();
    if caps.len() > MAX_CAPABILITIES || !caps.iter().all(|c| capability_name_ok(c)) {
        return (StatusCode::BAD_REQUEST, "Неверный набор флагов").into_response();
    }
    let result: Result<(), sqlx::Error> = async {
        let mut tx = state.db.begin().await?;
        sqlx::query("DELETE FROM account_capabilities WHERE owner = ?")
            .bind(&owner)
            .execute(&mut *tx)
            .await?;
        for cap in &caps {
            sqlx::query("INSERT INTO account_capabilities (owner, capability) VALUES (?, ?)")
                .bind(&owner)
                .bind(cap)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await
    }
    .await;
    match result {
        Ok(()) => Json(serde_json::json!({ "capabilities": caps })).into_response(),
        Err(e) => {
            error!("capabilities {}: {}", owner, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[allow(non_snake_case)]
#[derive(Deserialize)]
pub(crate) struct PutDmKemPayload {
    recipient: String,
    senderVersion: i64,
    recipientVersion: i64,
    ciphertext: String,
}

async fn account_key_version_exists(pool: &sqlx::SqlitePool, owner: &str, version: i64) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM account_keys WHERE lower(owner) = lower(?) AND version = ?",
    )
    .bind(owner)
    .bind(version)
    .fetch_one(pool)
    .await
    .map(|n| n > 0)
}

/// `PUT /api/dm-kem` — шифротекст ML-KEM направления «я → recipient».
pub(crate) async fn put_dm_kem(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    Json(payload): Json<PutDmKemPayload>,
) -> impl IntoResponse {
    let sender = owner.trim().to_lowercase();
    if !crate::rate_allow(&state, format!("dm-kem:{sender}"), 240) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let recipient_cased = crate::resolve_username_casing(&state.db, payload.recipient.trim()).await;
    let recipient = recipient_cased.trim().to_lowercase();
    if recipient.is_empty() || recipient.len() > 64 {
        return (StatusCode::BAD_REQUEST, "Нужен recipient").into_response();
    }
    if payload.senderVersion <= 0 || payload.recipientVersion <= 0 {
        return (StatusCode::BAD_REQUEST, "Нужны версии ключей").into_response();
    }
    let ciphertext = payload.ciphertext.trim().to_string();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(ciphertext.as_bytes())
        .unwrap_or_default();
    if decoded.len() != MLKEM768_CIPHERTEXT_BYTES {
        return (StatusCode::BAD_REQUEST, "Неверный шифротекст ML-KEM-768").into_response();
    }
    // Обе версии должны существовать: иначе строку не открыть никогда, а место она
    // занимала бы вечно.
    for (who, version) in [(&sender, payload.senderVersion), (&recipient, payload.recipientVersion)] {
        match account_key_version_exists(&state.db, who, version).await {
            Ok(true) => {}
            Ok(false) => {
                return (StatusCode::CONFLICT, "Нет такой версии ключа аккаунта").into_response();
            }
            Err(e) => {
                error!("dm-kem version check {}: {}", who, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO dm_kem (sender, recipient, sender_version, recipient_version, ciphertext)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&sender)
    .bind(&recipient)
    .bind(payload.senderVersion)
    .bind(payload.recipientVersion)
    .bind(&ciphertext)
    .execute(&state.db)
    .await;
    let inserted = match inserted {
        Ok(result) => result.rows_affected() > 0,
        Err(e) => {
            error!("dm-kem insert {}→{}: {}", sender, recipient, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    if !inserted {
        let existing = sqlx::query_scalar::<_, String>(
            "SELECT ciphertext FROM dm_kem
             WHERE sender = ? AND recipient = ? AND sender_version = ? AND recipient_version = ?",
        )
        .bind(&sender)
        .bind(&recipient)
        .bind(payload.senderVersion)
        .bind(payload.recipientVersion)
        .fetch_optional(&state.db)
        .await;
        return match existing {
            Ok(Some(value)) if value == ciphertext => {
                Json(serde_json::json!({ "stored": false })).into_response()
            }
            Ok(_) => (StatusCode::CONFLICT, "Для этой пары версий уже записан другой шифротекст").into_response(),
            Err(e) => {
                error!("dm-kem read {}→{}: {}", sender, recipient, e);
                StatusCode::INTERNAL_SERVER_ERROR.into_response()
            }
        };
    }
    info!(
        "dm-kem {}→{} v{}/v{}",
        sender, recipient, payload.senderVersion, payload.recipientVersion
    );
    // Получатель сразу выводит ключ входящего направления: шифротекст едет прямо в
    // кадре, чтобы первое сообщение не упёрлось в лишний запрос.
    if recipient != sender {
        let push = serde_json::json!({
            "type": "dm_kem_available",
            "sender": sender,
            "senderVersion": payload.senderVersion,
            "recipientVersion": payload.recipientVersion,
            "ciphertext": ciphertext,
        })
        .to_string();
        // Соединения WS лежат под логином в том регистре, в каком он записан
        // (`user_connections`), а не строчными.
        crate::realtime::send_payload_to_user(&state, recipient_cased.trim(), push, "dm_kem_available").await;
    }
    Json(serde_json::json!({ "stored": true })).into_response()
}

#[derive(Deserialize)]
pub(crate) struct ListDmKemQuery {
    sender: Option<String>,
}

/// `GET /api/dm-kem?sender=X` — шифротексты направления «X → я», все версии.
/// Без `sender` — все входящие (новое устройство после входа).
pub(crate) async fn list_dm_kem(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    Query(query): Query<ListDmKemQuery>,
) -> impl IntoResponse {
    let recipient = owner.trim().to_lowercase();
    let sender = query
        .sender
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let rows = match &sender {
        Some(sender) => {
            sqlx::query(
                "SELECT sender, sender_version, recipient_version, ciphertext FROM dm_kem
                 WHERE recipient = ? AND sender = ? ORDER BY sender_version, recipient_version",
            )
            .bind(&recipient)
            .bind(sender)
            .fetch_all(&state.db)
            .await
        }
        None => {
            sqlx::query(
                "SELECT sender, sender_version, recipient_version, ciphertext FROM dm_kem
                 WHERE recipient = ? ORDER BY sender, sender_version, recipient_version",
            )
            .bind(&recipient)
            .fetch_all(&state.db)
            .await
        }
    };
    match rows {
        Ok(rows) => {
            let items: Vec<serde_json::Value> = rows
                .into_iter()
                .map(|row| {
                    serde_json::json!({
                        "sender": row.get::<String, _>("sender"),
                        "senderVersion": row.get::<i64, _>("sender_version"),
                        "recipientVersion": row.get::<i64, _>("recipient_version"),
                        "ciphertext": row.get::<String, _>("ciphertext"),
                    })
                })
                .collect();
            Json(serde_json::json!({ "items": items })).into_response()
        }
        Err(e) => {
            error!("dm-kem list {}: {}", recipient, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Собеседники по личным перепискам — им сообщается о новой версии ключа аккаунта,
/// чтобы они пересчитали ключи направлений, а не ждали первой нерасшифровки.
pub(crate) async fn notify_dm_peers_account_key_changed(state: &Arc<AppState>, owner: &str, version: i64) {
    let me = owner.trim().to_lowercase();
    let peers = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT lower(CASE WHEN lower(sender) = ? THEN receiver ELSE sender END)
         FROM messages
         WHERE (lower(sender) = ? OR lower(receiver) = ?)
           AND (server_id IS NULL OR server_id = '')
         UNION
         SELECT DISTINCT CASE WHEN sender = ? THEN recipient ELSE sender END
         FROM dm_kem WHERE sender = ? OR recipient = ?",
    )
    .bind(&me)
    .bind(&me)
    .bind(&me)
    .bind(&me)
    .bind(&me)
    .bind(&me)
    .fetch_all(&state.db)
    .await;
    let peers = match peers {
        Ok(rows) => rows,
        Err(e) => {
            error!("dm peers of {}: {}", me, e);
            return;
        }
    };
    let payload = serde_json::json!({
        "type": "account_key_changed",
        "owner": me,
        "version": version,
    })
    .to_string();
    // Соединения WS лежат под логином в исходном регистре — строчный не найдётся.
    for peer in peers {
        if peer.is_empty() || peer == me {
            continue;
        }
        let cased = crate::resolve_username_casing(&state.db, &peer).await;
        crate::realtime::send_payload_to_user(state, &cased, payload.clone(), "account_key_changed").await;
    }
    // Свои устройства тоже: им нужен новый ключ направления «я → собеседник».
    let own = crate::resolve_username_casing(&state.db, &me).await;
    crate::realtime::send_payload_to_user(state, &own, payload, "account_key_changed").await;
}
