//! Device trust, E2E key envelope delivery, cloud vault events, and history
//! ticket / transparency log endpoints. Split out of main.rs so device-trust
//! bugs (approval/revocation races, key envelope delivery, history access
//! windows) can be found and fixed without wading through unrelated HTTP
//! handlers.

use crate::{
    send_payload_to_user, trim_limited, AppState, ApproveDevicePayload, AuthenticatedUser,
    DeviceRecord, DeviceResponse, HistoryTicketPayload, HistoryTicketRecord, HistoryTicketResponse,
    KeyEnvelopePayload, KeyEnvelopeRecord, KeyEnvelopeResponse, MessagePageQuery,
    RegisterDevicePayload, TransparencyLogRecord, VaultEventPayload, VaultEventRecord,
    VaultEventResponse,
};
use axum::{
    extract::{Path as AxumPath, Query},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use sqlx::{sqlite::SqlitePool, QueryBuilder, Sqlite};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tracing::{error, warn};
use uuid::Uuid;

/// How long one `key_envelope_available` push suppresses the next one for the same
/// recipient. Sized against a republish sweep, which writes an envelope per device
/// per scope back-to-back: the whole burst should collapse into a single push.
/// Raised from 5 s: a real sweep runs for far longer than that. It publishes one
/// envelope per device per scope through a five-slot client-side pool, so ~18
/// scopes took minutes end to end and produced a push every five seconds. Each
/// push costs the recipient a full envelope sync plus a re-decrypt of its open
/// conversation — and for own-device envelopes the recipient is the publishing
/// account itself, so a device paid that price a dozen times for its own sweep.
/// One push per sweep is the whole intent of this window; 5 s did not deliver it.
const KEY_ENVELOPE_NOTIFY_COOLDOWN: Duration = Duration::from_secs(30);

/// Above this many tracked recipients, entries older than the cooldown are swept.
/// The map is pure rate-limiter state — an entry past its window is indistinguishable
/// from an absent one — but nothing ever removed them, so it grew one permanent entry
/// per username that has ever received an envelope.
const KEY_ENVELOPE_NOTIFY_MAP_SOFT_CAP: usize = 512;

/// Ceiling on one `GET /api/key-envelopes` page. Generous next to a real account
/// (scopes × peers' devices), tight enough that a pathological row count cannot
/// turn every sync into an unbounded download plus one ECDH open per row.
const MAX_KEY_ENVELOPES_PER_FETCH: i64 = 2000;
const KEY_ENVELOPES_PER_SENDER_DEVICE: i64 = 24;

/// How many vault events per account survive a write.
///
/// The client re-publishes the whole encrypted key set on essentially every key
/// change and reads the stream back on every sync, and nothing ever deleted a row:
/// the table grew without bound while `GET /api/vault/events` returned all of it,
/// each row up to 256 KB. The client only ever scans the newest few (SCAN_WINDOW = 8
/// in syncCloudVaultPackage) looking for one it can decrypt, so anything below this
/// depth is already unreachable by the code that reads it — keeping it only made the
/// read slower. Kept comfortably above that scan window so a run of one-time-code
/// exports (approveDeviceAndExport) cannot bury the newest passphrase-encrypted event.
const MAX_VAULT_EVENTS_PER_OWNER: i64 = 24;

/// Ceiling on one `GET /api/vault/events` page.
///
/// Tied to the prune above rather than chosen separately: retention keeps up to
/// MAX_VAULT_EVENTS_PER_OWNER broadcast events AND up to that many targeted ones,
/// so a read window narrower than the sum can drop rows storage deliberately kept.
/// It did — a one-time targeted handoff sat below a full window of broadcast churn
/// and became invisible to the very device it was written for, even though the
/// prune had protected it.
const MAX_VAULT_EVENTS_PER_FETCH: i64 = MAX_VAULT_EVENTS_PER_OWNER * 2;

/// Tell `recipient` that new key envelopes are waiting, at most once per cooldown
/// window.
///
/// The push carries no per-envelope information — the client answers it by fetching
/// *every* envelope pending for its device — so notifying once after a burst delivers
/// exactly as much as notifying after each write. Notifying per write, which is what
/// this replaced, was actively harmful: a sweep publishing ~18 scopes to a handful of
/// devices produced hundreds of pushes, each making the recipient re-sync envelopes
/// and re-decrypt its open conversation, and the recipient of a device's own-device
/// envelopes is that same account — so a client's own publishing storm came straight
/// back at it as a refresh storm.
///
/// The suppressed tail is safe rather than merely tolerable: a client that publishes
/// envelopes after this window still triggers a fresh push, and clients also sync
/// envelopes on their own schedule (open a chat, reconnect, fail to decrypt).
async fn notify_key_envelope_available(state: &Arc<AppState>, recipient: &str) {
    let now = Instant::now();
    let recently_notified = state
        .key_envelope_notified_at
        .get(recipient)
        .map(|at| now.duration_since(*at.value()) < KEY_ENVELOPE_NOTIFY_COOLDOWN)
        .unwrap_or(false);
    if recently_notified {
        return;
    }
    state
        .key_envelope_notified_at
        .insert(recipient.to_string(), now);
    if state.key_envelope_notified_at.len() > KEY_ENVELOPE_NOTIFY_MAP_SOFT_CAP {
        state
            .key_envelope_notified_at
            .retain(|_, at| now.duration_since(*at) < KEY_ENVELOPE_NOTIFY_COOLDOWN);
    }
    let payload = serde_json::json!({ "type": "key_envelope_available" }).to_string();
    send_payload_to_user(state, recipient, payload, "post_key_envelope").await;
}

pub(crate) fn device_record_to_response(record: DeviceRecord) -> DeviceResponse {
    let key_package = serde_json::from_str(&record.key_package).unwrap_or_else(|_| {
        serde_json::json!({
            "raw": record.key_package
        })
    });
    DeviceResponse {
        deviceId: record.device_id,
        owner: record.owner,
        label: record.label,
        publicKey: record.public_key,
        keyPackage: key_package,
        groupEpoch: record.group_epoch,
        approved: record.approved != 0,
        revoked: record.revoked != 0,
        approvedBy: record.approved_by,
        historyDays: record.history_days,
        createdAt: record.created_at,
        approvedAt: record.approved_at,
        revokedAt: record.revoked_at,
    }
}

pub(crate) async fn next_device_epoch(pool: &SqlitePool, owner: &str) -> Result<i64, sqlx::Error> {
    let current = sqlx::query_scalar::<_, Option<i64>>(
        "SELECT MAX(group_epoch) FROM account_devices WHERE owner = ?",
    )
    .bind(owner)
    .fetch_one(pool)
    .await?
    .unwrap_or(0);
    Ok(current + 1)
}

pub(crate) async fn load_device(
    pool: &SqlitePool,
    owner: &str,
    device_id: &str,
) -> Result<Option<DeviceRecord>, sqlx::Error> {
    sqlx::query_as::<_, DeviceRecord>(
        "SELECT device_id, owner, label, public_key, signing_key, key_package, group_epoch,
                approved, revoked, approved_by, history_days, created_at, approved_at, revoked_at
         FROM account_devices
         WHERE owner = ? AND device_id = ?
         LIMIT 1",
    )
    .bind(owner)
    .bind(device_id)
    .fetch_optional(pool)
    .await
}

pub(crate) async fn require_approved_device(
    pool: &SqlitePool,
    owner: &str,
    device_id: &str,
) -> Result<DeviceRecord, Response> {
    match load_device(pool, owner, device_id).await {
        Ok(Some(device)) if device.approved != 0 && device.revoked == 0 => Ok(device),
        Ok(Some(_)) => Err((StatusCode::FORBIDDEN, "Устройство не подтверждено").into_response()),
        Ok(None) => Err((StatusCode::NOT_FOUND, "Устройство не найдено").into_response()),
        Err(e) => {
            error!("Ошибка чтения устройства {}: {}", device_id, e);
            Err(StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
    }
}

pub(crate) struct TransparencyEvent<'a> {
    pub(crate) owner: &'a str,
    pub(crate) event_type: &'a str,
    pub(crate) group_epoch: i64,
    pub(crate) actor_device_id: &'a str,
    pub(crate) target_device_id: Option<&'a str>,
    pub(crate) event_json: serde_json::Value,
    pub(crate) signature: Option<&'a str>,
}

pub(crate) async fn append_transparency_log(
    pool: &SqlitePool,
    event: TransparencyEvent<'_>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO transparency_log
         (owner, event_type, group_epoch, actor_device_id, target_device_id, event_json, signature)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(event.owner)
    .bind(event.event_type)
    .bind(event.group_epoch)
    .bind(event.actor_device_id)
    .bind(event.target_device_id)
    .bind(event.event_json.to_string())
    .bind(event.signature.unwrap_or(""))
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn get_devices(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
) -> impl IntoResponse {
    match sqlx::query_as::<_, DeviceRecord>(
        "SELECT device_id, owner, label, public_key, signing_key, key_package, group_epoch,
                approved, revoked, approved_by, history_days, created_at, approved_at, revoked_at
         FROM account_devices
         WHERE owner = ?
         ORDER BY revoked ASC, approved DESC, created_at ASC",
    )
    .bind(&owner)
    .fetch_all(&state.db)
    .await
    {
        Ok(devices) => Json(
            devices
                .into_iter()
                .map(device_record_to_response)
                .collect::<Vec<_>>(),
        )
        .into_response(),
        Err(e) => {
            error!("Ошибка получения устройств {}: {}", owner, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Resolve a username to the casing actually stored in `users`.
///
/// Conversation scopes are canonically lowercased, so anything a client derives
/// *from* a scope comes back lowercased too — while `users.username` and every
/// `owner` column are byte-exact. A client can only undo that from its own
/// contact list, and `/api/users?query=` returns just five names, so a peer with
/// an uppercase letter who is not in your contacts (production has `GRIBOED` and
/// `Pivovarca`) resolved to the lowercase spelling and matched no devices at all
/// — silently starving exactly the accounts the republish sweep exists to heal.
/// Resolving here fixes it once for all four clients instead of four times.
///
/// Registration rejects usernames differing only by case, so at most one row can
/// match. Unknown names are returned unchanged: the caller's query then finds
/// nothing, which is the correct answer for a user that does not exist.
pub(crate) async fn resolve_username_casing(pool: &sqlx::SqlitePool, username: &str) -> String {
    let trimmed = username.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    sqlx::query_scalar::<_, String>("SELECT username FROM users WHERE lower(username) = ?")
        .bind(trimmed.to_lowercase())
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| trimmed.to_string())
}

pub(crate) async fn get_user_public_devices(
    AxumPath(username): AxumPath<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(_requester): AuthenticatedUser,
) -> impl IntoResponse {
    let username = trim_limited(username, 64);
    if username.is_empty() {
        return (StatusCode::BAD_REQUEST, "Нужен username").into_response();
    }
    let username = resolve_username_casing(&state.db, &username).await;
    match sqlx::query_as::<_, DeviceRecord>(
        "SELECT device_id, owner, label, public_key, signing_key, key_package, group_epoch,
                approved, revoked, approved_by, history_days, created_at, approved_at, revoked_at
         FROM account_devices
         WHERE owner = ? AND revoked = 0
         ORDER BY created_at ASC",
    )
    .bind(&username)
    .fetch_all(&state.db)
    .await
    {
        Ok(devices) => Json(
            devices
                .into_iter()
                .map(device_record_to_response)
                .collect::<Vec<_>>(),
        )
        .into_response(),
        Err(e) => {
            error!("Ошибка получения публичных устройств {}: {}", username, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn register_device(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    headers: HeaderMap,
    Json(payload): Json<RegisterDevicePayload>,
) -> impl IntoResponse {
    let device_id = trim_limited(payload.deviceId, 128);
    if device_id.len() < 8 || device_id.chars().any(char::is_whitespace) {
        return (StatusCode::BAD_REQUEST, "Некорректный deviceId").into_response();
    }

    // Отозванное устройство не возвращается повторной регистрацией: раньше
    // ON CONFLICT ставил revoked = 0, и отзыв чужого устройства длился до его
    // следующего входа. Устройство с закреплённым секретом перерегистрирует
    // (и меняет ему ключи) только тот, кто этот секрет знает. В обоих случаях
    // клиент заводит себе новое устройство (новый deviceId).
    let presented_secret = header_device_secret_hash(&headers).unwrap_or_default();
    match sqlx::query_as::<_, (i64, String)>(
        "SELECT revoked, secret_hash FROM account_devices WHERE owner = ? AND device_id = ?",
    )
    .bind(&owner)
    .bind(&device_id)
    .fetch_optional(&state.db)
    .await
    {
        Ok(Some((revoked, _))) if revoked != 0 => {
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({ "code": "device_revoked", "error": "Устройство отозвано" })),
            )
                .into_response();
        }
        Ok(Some((_, stored)))
            if !stored.is_empty()
                && !crate::util::constant_time_eq(stored.as_bytes(), presented_secret.as_bytes()) =>
        {
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "code": "device_secret_mismatch",
                    "error": "Это устройство зарегистрировано с другим секретом",
                })),
            )
                .into_response();
        }
        Ok(_) => {}
        Err(e) => {
            error!("Ошибка чтения устройства {}: {}", device_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    let label = trim_limited(
        payload.label.unwrap_or_else(|| "Zali device".to_string()),
        96,
    );
    let public_key = trim_limited(payload.publicKey.unwrap_or_default(), 4096);
    let signing_key = trim_limited(payload.signingKey.unwrap_or_default(), 4096);
    let key_package =
        serde_json::to_string(&payload.keyPackage.unwrap_or_else(|| serde_json::json!({})))
            .unwrap_or_else(|_| "{}".to_string());

    // BEGIN IMMEDIATE … COMMIT в отдельной задаче: хендлер axum выбрасывается при
    // обрыве клиента, и транзакция, брошенная между BEGIN и COMMIT, возвращала в пул
    // соединение с блокировкой записи sqlite — после чего вставала запись на всём
    // сервере. Этот хендлер вызывается при каждом входе. См. hash_chain.rs.
    let db = state.db.clone();
    let task_owner = owner.clone();
    let task_device_id = device_id.clone();
    let task_secret = presented_secret.clone();
    let result: Result<(bool, i64, bool), sqlx::Error> = tokio::spawn(async move {
        let owner = task_owner;
        let device_id = task_device_id;
        let secret_hash = task_secret;
        let mut conn = db.acquire().await?;
        sqlx::query("BEGIN IMMEDIATE").execute(&mut *conn).await?;
        let result: Result<(bool, i64, bool), sqlx::Error> = async {
        let approved_count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM account_devices WHERE owner = ? AND approved = 1 AND revoked = 0",
        )
        .bind(&owner)
        .fetch_one(&mut *conn)
        .await?;

        // Every login re-POSTs this device, which lands on the ON CONFLICT branch
        // below. Only a row that did not exist yet is a genuinely new device worth
        // waking every peer for — without this check the key-republish nudge would
        // fire on each login of each user and fan a full republish sweep out to
        // everyone they have ever messaged.
        let is_new_device = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM account_devices WHERE owner = ? AND device_id = ?",
        )
        .bind(&owner)
        .bind(&device_id)
        .fetch_one(&mut *conn)
        .await?
            == 0;

        // Одобренное устройство, пришедшее с ДРУГИМИ ключами, одобрение теряет.
        // Раньше ON CONFLICT молча заменял ключи и оставлял approved=1, а id устройств
        // любого аккаунта публичны (/api/users/:u/devices) — с украденным токеном
        // можно было «стать» уже одобренным устройством со своими ключами. Если
        // других одобренных устройств нет, одобрить его заново некому — такое
        // оставляем одобренным, иначе аккаунт остался бы вовсе без доверенных.
        let existing_keys = sqlx::query_as::<_, (i64, String, String)>(
            "SELECT approved, COALESCE(public_key, ''), COALESCE(signing_key, '')
             FROM account_devices WHERE owner = ? AND device_id = ?",
        )
        .bind(&owner)
        .bind(&device_id)
        .fetch_optional(&mut *conn)
        .await?;
        let keys_changed = existing_keys
            .as_ref()
            .map(|(approved, old_public, old_signing)| {
                *approved == 1
                    && ((!old_public.is_empty() && *old_public != public_key)
                        || (!old_signing.is_empty() && *old_signing != signing_key))
            })
            .unwrap_or(false);
        let other_approved = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM account_devices
             WHERE owner = ? AND device_id <> ? AND approved = 1 AND revoked = 0",
        )
        .bind(&owner)
        .bind(&device_id)
        .fetch_one(&mut *conn)
        .await?;
        let demote: i64 = if keys_changed && other_approved > 0 { 1 } else { 0 };
        if demote == 1 {
            warn!(
                "Устройство {} аккаунта {} пришло с новыми ключами — одобрение снято",
                device_id, owner
            );
        }

        let first_device = approved_count == 0;
        let group_epoch = if first_device {
            1
        } else {
            sqlx::query_scalar::<_, Option<i64>>(
                "SELECT MAX(group_epoch) FROM account_devices WHERE owner = ?",
            )
            .bind(&owner)
            .fetch_one(&mut *conn)
            .await?
            .unwrap_or(1)
        };
        let approved = if first_device { 1 } else { 0 };
        let approved_by = if first_device {
            Some(device_id.clone())
        } else {
            None
        };

        sqlx::query(
            "INSERT INTO account_devices
             (owner, device_id, label, public_key, signing_key, key_package, group_epoch, approved, revoked, approved_by, approved_at, secret_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE NULL END, ?)
             ON CONFLICT(owner, device_id) DO UPDATE SET
                secret_hash = CASE WHEN account_devices.secret_hash = '' THEN excluded.secret_hash
                    ELSE account_devices.secret_hash END,
                label = excluded.label,
                public_key = excluded.public_key,
                signing_key = excluded.signing_key,
                key_package = excluded.key_package,
                approved = CASE
                    WHEN account_devices.approved = 1 AND ? = 0 THEN 1
                    ELSE excluded.approved
                END,
                approved_by = CASE WHEN ? = 1 THEN excluded.approved_by
                    ELSE COALESCE(account_devices.approved_by, excluded.approved_by) END,
                approved_at = CASE WHEN ? = 1 THEN excluded.approved_at
                    ELSE COALESCE(approved_at, excluded.approved_at) END,
                history_days = CASE
                    WHEN account_devices.approved = 1 THEN COALESCE(account_devices.history_days, 30)
                    ELSE COALESCE(account_devices.history_days, 30)
                END,
                group_epoch = CASE
                    WHEN account_devices.approved = 1 THEN account_devices.group_epoch
                    ELSE excluded.group_epoch
                END",
        )
        .bind(&owner)
        .bind(&device_id)
        .bind(&label)
        .bind(&public_key)
        .bind(&signing_key)
        .bind(&key_package)
        .bind(group_epoch)
        .bind(approved)
        .bind(approved_by.as_deref())
        .bind(approved)
        .bind(&secret_hash)
        .bind(demote)
        .bind(demote)
        .bind(demote)
        .execute(&mut *conn)
        .await?;

        if first_device {
            sqlx::query(
                "UPDATE account_devices
                 SET approved = 1,
                     revoked = 0,
                     approved_by = device_id,
                     approved_at = COALESCE(approved_at, CURRENT_TIMESTAMP),
                     history_days = COALESCE(history_days, 3650),
                     group_epoch = 1,
                     revoked_at = NULL
                 WHERE owner = ? AND device_id = ?",
            )
            .bind(&owner)
            .bind(&device_id)
            .execute(&mut *conn)
            .await?;
        }

        sqlx::query("COMMIT").execute(&mut *conn).await?;
        Ok((first_device, group_epoch, is_new_device))
        }
        .await;
        if result.is_err() {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
        }
        result
    })
    .await
    .unwrap_or_else(|e| Err(sqlx::Error::Protocol(format!("задача регистрации устройства: {}", e))));

    let (first_device, group_epoch, is_new_device) = match result {
        Ok(value) => value,
        Err(e) => {
            error!("Ошибка регистрации устройства {}: {}", device_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    if first_device {
        let _ = append_transparency_log(
            &state.db,
            TransparencyEvent {
                owner: &owner,
                event_type: "device_add",
                group_epoch,
                actor_device_id: &device_id,
                target_device_id: Some(&device_id),
                event_json: serde_json::json!({
                    "type": "device_add",
                    "account_id": owner,
                    "new_device_id": device_id,
                    "approved_by": device_id,
                    "device_group_epoch": group_epoch,
                    "first_device": true
                }),
                signature: None,
            },
        )
        .await;
    }

    // A second (or tenth) device of an existing account starts life with zero
    // key envelopes addressed to it — get_key_envelopes filters by exact
    // recipient_device_id — and used to be nudged only once someone approved it.
    // In production almost nobody ever approves (11 devices on one account, 1
    // approved), so those devices sat keyless, invented their own conversation
    // keys and encrypted real messages with them. Nudging on *registration*
    // closes that gap: every peer that has ever sent this account a key
    // republishes to the new device right away.
    if is_new_device && !first_device {
        notify_key_republish_peers(&state, &owner, "register_device").await;
    }

    match load_device(&state.db, &owner, &device_id).await {
        Ok(Some(device)) => Json(device_record_to_response(device)).into_response(),
        Ok(None) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        Err(e) => {
            error!("Ошибка чтения зарегистрированного устройства: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Ask everyone who has ever published a conversation key to `owner` to publish
/// it again, so a device that just appeared (registered or approved) gets the
/// envelopes it missed. Also notifies the owner's own other devices, which is
/// how a second device of the same account learns to re-export its vault.
pub(crate) async fn notify_key_republish_peers(state: &Arc<AppState>, owner: &str, label: &str) {
    let senders = match sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT sender FROM conversation_key_envelopes WHERE owner = ?",
    )
    .bind(owner)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            error!("Ошибка выборки отправителей ключей для {}: {}", owner, e);
            return;
        }
    };
    let notify_payload = serde_json::json!({ "type": "device_approved" }).to_string();
    for sender in senders {
        send_payload_to_user(state, &sender, notify_payload.clone(), label).await;
    }
    // The owner's other sessions re-publish their own conversation keys to the
    // new device too — for a DM whose canonical key this account holds, no peer
    // republish can supply it.
    send_payload_to_user(state, owner, notify_payload, label).await;
}

pub(crate) async fn approve_device(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    headers: HeaderMap,
    Json(payload): Json<ApproveDevicePayload>,
) -> impl IntoResponse {
    let target_id = trim_limited(payload.deviceId, 128);
    let actor_id = trim_limited(payload.approvedByDeviceId, 128);
    let header_actor_id = match header_device_id(&headers) {
        Some(value) => value,
        None => {
            return (
                StatusCode::FORBIDDEN,
                "Нужен X-Zali-Device-ID доверенного устройства",
            )
                .into_response()
        }
    };
    if target_id.is_empty() || actor_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            "Нужны deviceId и approvedByDeviceId",
        )
            .into_response();
    }
    if target_id == actor_id {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "Нельзя подтвердить собственное устройство"})),
        )
            .into_response();
    }
    if actor_id != header_actor_id {
        return (
            StatusCode::FORBIDDEN,
            "approvedByDeviceId должен совпадать с X-Zali-Device-ID",
        )
            .into_response();
    }

    if !verify_device_secret(&state.db, &owner, &header_actor_id, &headers)
        .await
        .unwrap_or(false)
        || require_approved_device(&state.db, &owner, &header_actor_id)
            .await
            .is_err()
    {
        return (
            StatusCode::FORBIDDEN,
            "Подтверждать может только доверенное устройство",
        )
            .into_response();
    }

    let target = match load_device(&state.db, &owner, &target_id).await {
        Ok(Some(device)) if device.revoked == 0 => device,
        Ok(Some(_)) => return (StatusCode::FORBIDDEN, "Устройство отозвано").into_response(),
        Ok(None) => return (StatusCode::NOT_FOUND, "Устройство не найдено").into_response(),
        Err(e) => {
            error!("Ошибка чтения устройства {}: {}", target_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let history_days = payload.historyDays.unwrap_or(30).clamp(0, 30);
    let group_epoch = match next_device_epoch(&state.db, &owner).await {
        Ok(epoch) => epoch,
        Err(e) => {
            error!("Ошибка расчета эпохи устройств {}: {}", owner, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let key_package = payload
        .keyPackage
        .map(|value| serde_json::to_string(&value).unwrap_or_else(|_| target.key_package.clone()))
        .unwrap_or(target.key_package);

    if let Err(e) = sqlx::query(
        "UPDATE account_devices
         SET approved = 1,
             revoked = 0,
             approved_by = ?,
             history_days = ?,
             group_epoch = ?,
             key_package = ?,
             approved_at = CURRENT_TIMESTAMP,
             revoked_at = NULL
         WHERE owner = ? AND device_id = ?",
    )
    .bind(&actor_id)
    .bind(history_days)
    .bind(group_epoch)
    .bind(&key_package)
    .bind(&owner)
    .bind(&target_id)
    .execute(&state.db)
    .await
    {
        error!("Ошибка подтверждения устройства {}: {}", target_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    let _ = append_transparency_log(
        &state.db,
        TransparencyEvent {
            owner: &owner,
            event_type: "device_add",
            group_epoch,
            actor_device_id: &header_actor_id,
            target_device_id: Some(&target_id),
            event_json: serde_json::json!({
                "type": "device_add",
                "account_id": owner,
                "new_device_id": target_id,
                "approved_by": header_actor_id,
                "device_group_epoch": group_epoch,
                "history_days": history_days
            }),
            signature: payload.signature.as_deref(),
        },
    )
    .await;

    // Nudge everyone who has ever published a conversation key to this owner: a
    // freshly-approved device has zero matching envelope rows (get_key_envelopes
    // filters by exact recipient_device_id), so without this a sender only
    // republishes on their own next login — unbounded wait for the new device to
    // ever become readable. Reuses the same push primitive as post_key_envelope's
    // key_envelope_available notification, no new table/schema needed.
    notify_key_republish_peers(&state, &owner, "approve_device").await;

    match load_device(&state.db, &owner, &target_id).await {
        Ok(Some(device)) => Json(device_record_to_response(device)).into_response(),
        Ok(None) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        Err(e) => {
            error!("Ошибка чтения подтвержденного устройства: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn revoke_device(
    AxumPath(device_id): AxumPath<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    headers: HeaderMap,
) -> impl IntoResponse {
    let device_id = trim_limited(device_id, 128);
    let actor_id = match header_device_id(&headers) {
        Some(value) => value,
        None => {
            return (
                StatusCode::FORBIDDEN,
                "Нужен X-Zali-Device-ID доверенного устройства",
            )
                .into_response()
        }
    };
    if !verify_device_secret(&state.db, &owner, &actor_id, &headers)
        .await
        .unwrap_or(false)
        || require_approved_device(&state.db, &owner, &actor_id)
            .await
            .is_err()
    {
        return (
            StatusCode::FORBIDDEN,
            "Отзывать может только доверенное устройство",
        )
            .into_response();
    }

    // Транзакция в отдельной задаче — по той же причине, что и в register_device.
    let db = state.db.clone();
    let task_owner = owner.clone();
    let task_device_id = device_id.clone();
    let revoke_result: Result<i64, sqlx::Error> = tokio::spawn(async move {
        let owner = task_owner;
        let device_id = task_device_id;
        let mut conn = db.acquire().await?;
        sqlx::query("BEGIN IMMEDIATE").execute(&mut *conn).await?;
        let result: Result<i64, sqlx::Error> = async {
        let active_count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM account_devices WHERE owner = ? AND approved = 1 AND revoked = 0",
        )
        .bind(&owner)
        .fetch_one(&mut *conn)
        .await?;

        let target_approved = sqlx::query_scalar::<_, i64>(
            "SELECT approved FROM account_devices WHERE owner = ? AND device_id = ? LIMIT 1",
        )
        .bind(&owner)
        .bind(&device_id)
        .fetch_optional(&mut *conn)
        .await?;

        let target_approved = match target_approved {
            Some(v) => v,
            None => return Err(sqlx::Error::RowNotFound),
        };

        let target_revoked = sqlx::query_scalar::<_, i64>(
            "SELECT revoked FROM account_devices WHERE owner = ? AND device_id = ? LIMIT 1",
        )
        .bind(&owner)
        .bind(&device_id)
        .fetch_one(&mut *conn)
        .await?;

        if target_approved != 0 && target_revoked == 0 && active_count <= 1 {
            // Encode the "last device" constraint as a sentinel value
            return Ok(-1i64);
        }

        let group_epoch = sqlx::query_scalar::<_, Option<i64>>(
            "SELECT MAX(group_epoch) FROM account_devices WHERE owner = ?",
        )
        .bind(&owner)
        .fetch_one(&mut *conn)
        .await?
        .unwrap_or(1)
            + 1;

        sqlx::query(
            "UPDATE account_devices
             SET revoked = 1, approved = 0, group_epoch = ?, revoked_at = CURRENT_TIMESTAMP
             WHERE owner = ? AND device_id = ?",
        )
        .bind(group_epoch)
        .bind(&owner)
        .bind(&device_id)
        .execute(&mut *conn)
        .await?;

        sqlx::query("COMMIT").execute(&mut *conn).await?;
        Ok(group_epoch)
        }
        .await;
        if !matches!(result, Ok(epoch) if epoch >= 0) {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
        }
        result
    })
    .await
    .unwrap_or_else(|e| Err(sqlx::Error::Protocol(format!("задача отзыва устройства: {}", e))));

    let group_epoch = match revoke_result {
        Ok(-1) => {
            return (
                StatusCode::BAD_REQUEST,
                "Нельзя отозвать последнее доверенное устройство",
            )
                .into_response();
        }
        Ok(epoch) => epoch,
        Err(sqlx::Error::RowNotFound) => {
            return (StatusCode::NOT_FOUND, "Устройство не найдено").into_response();
        }
        Err(e) => {
            error!("Ошибка отзыва устройства {}: {}", device_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let _ = append_transparency_log(
        &state.db,
        TransparencyEvent {
            owner: &owner,
            event_type: "device_remove",
            group_epoch,
            actor_device_id: &actor_id,
            target_device_id: Some(&device_id),
            event_json: serde_json::json!({
                "type": "device_remove",
                "account_id": owner,
                "actor_device_id": actor_id,
                "removed_device_id": device_id,
                "device_group_epoch": group_epoch
            }),
            signature: None,
        },
    )
    .await;

    crate::disconnect_user_sockets(&state, &owner);
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Debug, Deserialize, Default)]
#[allow(non_snake_case)]
pub(crate) struct VaultQuery {
    deviceId: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[allow(non_snake_case)]
pub(crate) struct KeyEnvelopeQuery {
    deviceId: Option<String>,
    /// 1 — отдать и конверты, адресованные аккаунту (v4).
    #[serde(default)]
    pub(crate) account: Option<i64>,
    /// Только конверты с `created_at >= after` — курсор клиента (строка того же вида,
    /// что `createdAt` в ответе, RFC 3339): обычная синхронизация не
    /// скачивает заново весь набор. Старый клиент параметра не шлёт.
    #[serde(default)]
    pub(crate) after: Option<String>,
}

pub(crate) async fn post_vault_event(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    Json(payload): Json<VaultEventPayload>,
) -> impl IntoResponse {
    // До 256 КБ записи и две чистки на запрос — без лимита это поток в единственный
    // писатель SQLite (аудит 2026-11-19).
    if !crate::rate_allow(&state, format!("vault-event:{}", owner.to_lowercase()), 120) {
        return (StatusCode::TOO_MANY_REQUESTS, "Слишком много запросов. Повторите через минуту.").into_response();
    }
    let device_id = trim_limited(payload.deviceId.unwrap_or_default(), 128);
    let encrypted = trim_limited(payload.encryptedVaultEvent, 262_144);
    if encrypted.len() < 16 {
        return (StatusCode::BAD_REQUEST, "Пустой encryptedVaultEvent").into_response();
    }
    if !device_id.is_empty()
        && device_id != "cloud"
        && require_approved_device(&state.db, &owner, &device_id)
            .await
            .is_err()
    {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"error": "Устройство не подтверждено"})),
        )
            .into_response();
    }
    let event_id = Uuid::new_v4().to_string();
    // Эпоха — время клиента (мс), но не из будущего дальше суток: 24 события с
    // `i64::MAX` навсегда вытесняли настоящие (храним топ-24 по эпохе; аудит 2026-11-18).
    let vault_epoch = payload
        .vaultEpoch
        .unwrap_or_else(|| Utc::now().timestamp())
        .clamp(1, Utc::now().timestamp_millis() + 86_400_000);
    let target = payload
        .issuedToDeviceId
        .map(|value| trim_limited(value, 128))
        .filter(|value| !value.is_empty());

    if let Err(e) = sqlx::query(
        "INSERT INTO account_vault_events
         (event_id, owner, device_id, issued_to_device_id, vault_epoch, encrypted_vault_event, signature)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&event_id)
    .bind(&owner)
    .bind(if device_id.is_empty() { "cloud" } else { &device_id })
    .bind(target.as_deref())
    .bind(vault_epoch)
    .bind(&encrypted)
    .bind(payload.signature.as_deref().unwrap_or(""))
    .execute(&state.db)
    .await
    {
        error!("Ошибка записи vault event {}: {}", event_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    // Prune on write rather than on a timer: this is the only place the stream can
    // grow, so it is the only place that has to bound it. Best effort — a vault event
    // that was stored successfully must not be reported as failed because tidying up
    // after it did not work.
    // Broadcast and targeted events are capped SEPARATELY, not as one stream.
    //
    // A targeted event is a one-time handoff to a specific new device
    // (approveDeviceAndExport), encrypted with a code that device was given out of
    // band, and it is the only copy. Sharing one cap with the broadcast stream would
    // let ordinary key churn on the approving device evict that handoff before the
    // new device ever logged in to collect it.
    for targeted in [false, true] {
        let sql = if targeted {
            "DELETE FROM account_vault_events
              WHERE owner = ? AND issued_to_device_id IS NOT NULL
                AND event_id NOT IN (
                    SELECT event_id FROM account_vault_events
                     WHERE owner = ? AND issued_to_device_id IS NOT NULL
                     ORDER BY vault_epoch DESC, created_at DESC, rowid DESC
                     LIMIT ?
                )"
        } else {
            "DELETE FROM account_vault_events
              WHERE owner = ? AND issued_to_device_id IS NULL
                AND event_id NOT IN (
                    SELECT event_id FROM account_vault_events
                     WHERE owner = ? AND issued_to_device_id IS NULL
                     ORDER BY vault_epoch DESC, created_at DESC, rowid DESC
                     LIMIT ?
                )"
        };
        if let Err(e) = sqlx::query(sql)
            .bind(&owner)
            .bind(&owner)
            .bind(MAX_VAULT_EVENTS_PER_OWNER)
            .execute(&state.db)
            .await
        {
            error!("Ошибка очистки старых vault events для {}: {}", owner, e);
        }
    }

    Json(serde_json::json!({
        "eventId": event_id,
        "vaultEpoch": vault_epoch
    }))
    .into_response()
}

pub(crate) async fn delete_vault_events(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
) -> impl IntoResponse {
    match sqlx::query("DELETE FROM account_vault_events WHERE owner = ?")
        .bind(&owner)
        .execute(&state.db)
        .await
    {
        Ok(result) => Json(serde_json::json!({
            "deleted": result.rows_affected()
        }))
        .into_response(),
        Err(e) => {
            error!("Ошибка очистки vault events для {}: {}", owner, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn delete_key_envelopes(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(user): AuthenticatedUser,
) -> impl IntoResponse {
    // `owner` only — NEVER `OR sender = ?`.
    //
    // This is the server half of "сбросить ключи шифрования". Dropping the
    // envelopes addressed *to* this account is the point: they carry the keys the
    // user just threw away, and without this the next sync would re-import them.
    // Dropping the ones this account *sent* is a different act entirely — those are
    // addressed to other people's devices, and a peer that has not opened the app
    // since they were published loses that key permanently, along with every
    // message already encrypted under it. Resetting one's own keys must not be able
    // to make someone else's history unreadable.
    match sqlx::query("DELETE FROM conversation_key_envelopes WHERE owner = ?")
        .bind(&user)
        .execute(&state.db)
        .await
    {
        Ok(result) => Json(serde_json::json!({
            "deleted": result.rows_affected()
        }))
        .into_response(),
        Err(e) => {
            error!("Ошибка сброса key envelopes для {}: {}", user, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) fn key_envelope_record_to_response(record: KeyEnvelopeRecord) -> KeyEnvelopeResponse {
    KeyEnvelopeResponse {
        envelopeId: record.envelope_id,
        owner: record.owner,
        scope: record.scope_key,
        sender: record.sender,
        senderDeviceId: record.sender_device_id,
        recipientDeviceId: record.recipient_device_id,
        encryptedKey: record.encrypted_key,
        createdAt: record.created_at,
    }
}

pub(crate) async fn post_key_envelope(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(sender): AuthenticatedUser,
    Json(payload): Json<KeyEnvelopePayload>,
) -> impl IntoResponse {
    // Клиент раскладывает ключ на все устройства собеседников — потолок щедрый,
    // но он есть: каждое принятое письмо будит получателя по WS (аудит 2026-11-19).
    if !crate::rate_allow(&state, format!("key-envelope:{}", sender.to_lowercase()), 3000) {
        return (StatusCode::TOO_MANY_REQUESTS, "Слишком много запросов. Повторите через минуту.").into_response();
    }
    let recipient = trim_limited(payload.recipient, 64);
    // Canonical form, so an envelope from a client that predates the fold still
    // lands in the same bucket its recipient reads from.
    let scope = crate::conversation_keys::canonical_scope(&trim_limited(payload.scope, 256));
    let encrypted_key = trim_limited(payload.encryptedKey, 262_144);
    // Device id is no longer a real identifier here, just a dedup key for the
    // ON CONFLICT upsert below — "any" groups all envelopes for a given
    // (owner, scope, sender) into one row that gets replaced on republish,
    // same placeholder pattern as post_vault_event's "cloud".
    let sender_device_id = trim_limited(payload.senderDeviceId.unwrap_or_default(), 128);
    let sender_device_id = if sender_device_id.is_empty() {
        "any".to_string()
    } else {
        sender_device_id
    };
    let recipient_device_id = trim_limited(payload.recipientDeviceId.unwrap_or_default(), 128);
    let recipient_device_id = if recipient_device_id.is_empty() {
        "any".to_string()
    } else {
        recipient_device_id
    };
    // Part of the row identity, so publishing several candidate keys for one scope to
    // one device stores several envelopes instead of overwriting a single row. Empty
    // for clients that predate it, which reproduces the old behaviour exactly.
    let key_id = trim_limited(payload.keyId.unwrap_or_default(), 128);
    if recipient.is_empty() || scope.is_empty() || encrypted_key.len() < 32 {
        return (StatusCode::BAD_REQUEST, "Некорректный key envelope").into_response();
    }
    // Same reason the device lookup resolves casing, and it has to happen on the
    // same request: `owner` is what `get_key_envelopes` filters on with the
    // recipient's real spelling, so an envelope filed under a lowercased owner is
    // one its recipient can never see. That failure is silent on both ends — the
    // sender gets a 200 and the recipient just has no key.
    let recipient = resolve_username_casing(&state.db, &recipient).await;

    match crate::conversation_keys::envelope_scope_allowed(&state.db, &scope, &sender, &recipient)
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            warn!(
                "Key envelope отклонён: {} -> {} scope={} — не участники переписки",
                sender, recipient, scope
            );
            return (StatusCode::FORBIDDEN, "Нет доступа к этой переписке").into_response();
        }
        Err(e) => {
            error!("Ошибка проверки scope key envelope {}: {}", scope, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    // Конверт v4 адресован аккаунту, а не устройству (account_keys.rs): открыть его
    // может только держатель ключа аккаунта, поэтому без ключа он бессмыслен. Отправитель
    // в ключе строки — тоже аккаунт: свой конверт и конверт собеседника с тем же key_id
    // — разные строки.
    let sender_device_id = if recipient_device_id == "account" {
        match crate::account_keys::account_has_key(&state.db, &recipient).await {
            Ok(true) => {}
            Ok(false) => return (StatusCode::NOT_FOUND, "У получателя нет ключа аккаунта").into_response(),
            Err(e) => {
                error!("Ошибка проверки ключа аккаунта {}: {}", recipient, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
        format!("account:{}", sender.to_lowercase())
    } else {
        sender_device_id
    };
    // Адресат — реальное устройство получателя (или общий «any»). Иначе произвольные
    // recipientDeviceId давали бесконечно много строк мимо лимита ниже.
    if recipient_device_id != "any" && recipient_device_id != "account" {
        match sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM account_devices WHERE owner = ? AND device_id = ?",
        )
        .bind(&recipient)
        .bind(&recipient_device_id)
        .fetch_one(&state.db)
        .await
        {
            Ok(0) => return (StatusCode::NOT_FOUND, "Устройство получателя не найдено").into_response(),
            Ok(_) => {}
            Err(e) => {
                error!("Ошибка проверки устройства получателя {}: {}", recipient, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }

    let envelope_id = Uuid::new_v4().to_string();
    match sqlx::query(
        "INSERT INTO conversation_key_envelopes
         (envelope_id, owner, scope_key, sender, sender_device_id, recipient_device_id, key_id, encrypted_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner, scope_key, sender_device_id, recipient_device_id, key_id) DO UPDATE SET
             encrypted_key = excluded.encrypted_key,
             created_at = CURRENT_TIMESTAMP
         WHERE conversation_key_envelopes.sender = excluded.sender",
    )
    .bind(&envelope_id)
    .bind(&recipient)
    .bind(&scope)
    .bind(&sender)
    .bind(&sender_device_id)
    .bind(&recipient_device_id)
    .bind(&key_id)
    .bind(&encrypted_key)
    .execute(&state.db)
    .await
    {
        Ok(_) => {
            // Не больше KEY_ENVELOPES_PER_SENDER_DEVICE строк от одного отправителя на
            // одно устройство по одному scope: клиент шлёт до 6 кандидатов, всё сверх
            // окна — старые ротации, а без потолка отправитель мог вытеснить конвертами
            // все настоящие из окна выборки MAX_KEY_ENVELOPES_PER_FETCH.
            if let Err(e) = sqlx::query(
                "DELETE FROM conversation_key_envelopes
                 WHERE owner = ? AND scope_key = ? AND sender = ? AND recipient_device_id = ?
                   AND rowid NOT IN (
                     SELECT rowid FROM conversation_key_envelopes
                     WHERE owner = ? AND scope_key = ? AND sender = ? AND recipient_device_id = ?
                     ORDER BY created_at DESC, rowid DESC
                     LIMIT ?
                   )",
            )
            .bind(&recipient)
            .bind(&scope)
            .bind(&sender)
            .bind(&recipient_device_id)
            .bind(&recipient)
            .bind(&scope)
            .bind(&sender)
            .bind(&recipient_device_id)
            .bind(KEY_ENVELOPES_PER_SENDER_DEVICE)
            .execute(&state.db)
            .await
            {
                warn!("Не удалось подрезать key envelopes {} -> {}: {}", sender, recipient, e);
            }
            notify_key_envelope_available(&state, &recipient).await;
            Json(serde_json::json!({ "envelopeId": envelope_id })).into_response()
        }
        Err(e) => {
            error!("Ошибка записи key envelope {} -> {}: {}", sender, recipient, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn get_key_envelopes(
    Query(query): Query<KeyEnvelopeQuery>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    headers: HeaderMap,
) -> impl IntoResponse {
    let target_device = query
        .deviceId
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string());
    // Конверты устройства отдаются только ему самому (знающему секрет) и не
    // отдаются отозванному. Конверты запечатаны его ECDH-ключом, но список
    // (кто, в каких переписках, когда) — уже метаданные.
    // Без deviceId раньше отдавались конверты всех устройств аккаунта сразу;
    // клиенты всегда называют своё устройство.
    let Some(device) = target_device.as_deref() else {
        return (StatusCode::BAD_REQUEST, "Нужен deviceId").into_response();
    };
    {
        let revoked: Option<i64> = sqlx::query_scalar(
            "SELECT revoked FROM account_devices WHERE owner = ? AND device_id = ?",
        )
        .bind(&owner)
        .bind(device)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);
        if revoked.unwrap_or(0) != 0
            || (revoked.is_some()
                && !verify_device_secret(&state.db, &owner, device, &headers)
                    .await
                    .unwrap_or(false))
        {
            return (StatusCode::FORBIDDEN, "Нет доступа к конвертам этого устройства").into_response();
        }
    }
    // Bounded. Rows are upserted per (owner, scope, sender_device, recipient_device),
    // so the count is normally scopes × senders' devices — but nothing deletes an
    // envelope, and a client re-fetches and re-opens (one ECDH derive apiece) the
    // whole set on every sync. The newest rows are the ones that matter: an envelope
    // is republished with a fresh created_at whenever its key is re-sent, so the tail
    // this cuts off can only be material that has since been superseded or that the
    // client already imported. `ORDER BY created_at DESC` picks the window, then the
    // rows are handed back oldest-first so the client's import order is unchanged.
    let after = query
        .after
        .as_deref()
        .map(str::trim)
        .filter(|s| s.len() <= 40)
        .unwrap_or("")
        .to_string();
    let rows = sqlx::query_as::<_, KeyEnvelopeRecord>(
        // `rowid` breaks ties, and it is load-bearing rather than tidy: created_at has
        // one-second resolution, so a burst of envelopes written in the same second
        // sorts arbitrarily — and taking a DESC window and re-sorting it ASC would
        // then hand back that whole group REVERSED. Insertion order is the truth here.
        "SELECT envelope_id, owner, scope_key, sender, sender_device_id,
                recipient_device_id, encrypted_key, created_at
           FROM (
             SELECT rowid AS rid, envelope_id, owner, scope_key, sender, sender_device_id,
                    recipient_device_id, encrypted_key, created_at
             FROM conversation_key_envelopes
             WHERE owner = ? AND (? IS NULL OR recipient_device_id = ?
                                  OR (? AND recipient_device_id = 'account'))
               -- `after` приходит в виде createdAt из ответа (RFC 3339, `…T…Z`), а в базе
               -- CURRENT_TIMESTAMP (`YYYY-MM-DD HH:MM:SS`): datetime() приводит оба к одному.
               AND (? = '' OR datetime(created_at) >= datetime(?))
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           ) ORDER BY created_at ASC, rid ASC",
    )
    .bind(&owner)
    .bind(target_device.as_deref())
    .bind(target_device.as_deref())
    // Конверты аккаунту — только клиенту, который их понимает (`account=1`): старый
    // клиент пытался бы открыть каждый своим ключом устройства.
    .bind(query.account.unwrap_or(0) != 0)
    .bind(after.clone())
    .bind(after)
    .bind(MAX_KEY_ENVELOPES_PER_FETCH)
    .fetch_all(&state.db)
    .await;

    match rows {
        Ok(rows) => Json(
            rows.into_iter()
                .map(key_envelope_record_to_response)
                .collect::<Vec<_>>(),
        )
        .into_response(),
        Err(e) => {
            error!("Ошибка чтения key envelopes {}: {}", owner, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn get_vault_events(
    Query(query): Query<VaultQuery>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
) -> impl IntoResponse {
    let target_device = query
        .deviceId
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string());
    // Newest window only, handed back oldest-first so the client keeps scanning
    // backwards from the end exactly as before. post_vault_event prunes to the same
    // depth, so this bound is normally a no-op — it is here so a stream that grew
    // before the prune shipped cannot make a single sync download tens of megabytes.
    let rows = sqlx::query_as::<_, VaultEventRecord>(
        // `rowid` breaks ties — see the envelope query above for why that matters.
        // It matters more here: the client scans this list BACKWARDS from the end
        // looking for the newest event it can decrypt, so an order that is merely
        // "some permutation of the right rows" makes it read a stale key set.
        "SELECT event_id, owner, device_id, issued_to_device_id, vault_epoch,
                encrypted_vault_event, signature, created_at
           FROM (
             SELECT rowid AS rid, event_id, owner, device_id, issued_to_device_id, vault_epoch,
                    encrypted_vault_event, signature, created_at
             FROM account_vault_events
             WHERE owner = ? AND (? IS NULL OR issued_to_device_id IS NULL OR issued_to_device_id = ?)
             ORDER BY vault_epoch DESC, created_at DESC, rowid DESC
             LIMIT ?
           ) ORDER BY vault_epoch ASC, created_at ASC, rid ASC",
    )
    .bind(&owner)
    .bind(target_device.as_deref())
    .bind(target_device.as_deref())
    .bind(MAX_VAULT_EVENTS_PER_FETCH)
    .fetch_all(&state.db)
    .await;

    match rows {
        Ok(rows) => Json(
            rows.into_iter()
                .map(|row| VaultEventResponse {
                    eventId: row.event_id,
                    owner: row.owner,
                    deviceId: row.device_id,
                    issuedToDeviceId: row.issued_to_device_id,
                    vaultEpoch: row.vault_epoch,
                    encryptedVaultEvent: row.encrypted_vault_event,
                    signature: row.signature,
                    createdAt: row.created_at,
                })
                .collect::<Vec<_>>(),
        )
        .into_response(),
        Err(e) => {
            error!("Ошибка чтения vault events {}: {}", owner, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) fn parse_rfc3339_utc(value: &str) -> Result<DateTime<Utc>, Box<Response>> {
    DateTime::parse_from_rfc3339(value.trim())
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|_| {
            Box::new((StatusCode::BAD_REQUEST, "Дата должна быть RFC3339").into_response())
        })
}

#[derive(Debug, Clone, Copy)]
struct HistoryWindow {
    from: DateTime<Utc>,
    to: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub(crate) struct HistoryAccess {
    base_since: Option<DateTime<Utc>>,
    ticket_windows: Vec<HistoryWindow>,
}

pub(crate) async fn resolve_history_access(
    _pool: &SqlitePool,
    _owner: &str,
    page: &MessagePageQuery,
    _headers: &HeaderMap,
    _conversation_id: Option<&str>,
) -> Result<HistoryAccess, Response> {
    let explicit_since = match page
        .since
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        Some(value) => Some(parse_rfc3339_utc(value).map_err(|response| *response)?),
        None => None,
    };
    Ok(HistoryAccess {
        base_since: explicit_since,
        ticket_windows: Vec::new(),
    })
}

pub(crate) fn history_access_matches(timestamp: DateTime<Utc>, access: &HistoryAccess) -> bool {
    if access.base_since.is_none() {
        return true;
    }
    if access.base_since.is_some_and(|since| timestamp >= since) {
        return true;
    }
    access
        .ticket_windows
        .iter()
        .any(|window| timestamp >= window.from && timestamp <= window.to)
}

pub(crate) fn push_history_access_predicate(
    builder: &mut QueryBuilder<'_, Sqlite>,
    access: &HistoryAccess,
) {
    let has_base = access.base_since.is_some();
    let has_tickets = !access.ticket_windows.is_empty();
    if !has_base && !has_tickets {
        return;
    }

    builder.push(" AND (");
    let mut needs_or = false;
    if let Some(base_since) = access.base_since {
        builder.push("timestamp >= ");
        builder.push_bind(base_since);
        needs_or = true;
    }

    for window in &access.ticket_windows {
        if needs_or {
            builder.push(" OR ");
        }
        builder.push("(");
        builder.push("timestamp >= ");
        builder.push_bind(window.from);
        builder.push(" AND timestamp <= ");
        builder.push_bind(window.to);
        builder.push(")");
        needs_or = true;
    }

    builder.push(")");
}

/// SHA-256 (hex) секрета из `X-Zali-Device-Secret`; секрет короче 16 символов не принимается.
pub(crate) fn header_device_secret_hash(headers: &HeaderMap) -> Option<String> {
    use sha2::{Digest, Sha256};
    let secret = headers
        .get("x-zali-device-secret")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| value.len() >= 16 && value.len() <= 256)?;
    Some(
        Sha256::digest(secret.as_bytes())
            .iter()
            .map(|b| format!("{:02x}", b))
            .collect(),
    )
}

/// Доказательство владения устройством. ID устройства публичен (`/api/devices`,
/// `/api/users/:u/devices`), поэтому одного заголовка `X-Zali-Device-ID` мало:
/// с украденным паролем можно было одобрить своё устройство «от имени» чужого.
///
/// Секрет закрепляется при первом предъявлении (TOFU) — устройства, созданные
/// до появления секрета, переходят на него сами при следующем входе. Пока
/// устройство секрет не предъявляло ни разу, проверка его пропускает:
/// иначе старые клиенты потеряли бы одобрение и отзыв совсем.
pub(crate) async fn verify_device_secret(
    pool: &SqlitePool,
    owner: &str,
    device_id: &str,
    headers: &HeaderMap,
) -> Result<bool, sqlx::Error> {
    let stored: Option<String> = sqlx::query_scalar(
        "SELECT secret_hash FROM account_devices WHERE owner = ? AND device_id = ?",
    )
    .bind(owner)
    .bind(device_id)
    .fetch_optional(pool)
    .await?;
    let Some(stored) = stored else {
        return Ok(false);
    };
    let presented = header_device_secret_hash(headers);
    if stored.is_empty() {
        if let Some(hash) = presented {
            sqlx::query(
                "UPDATE account_devices SET secret_hash = ? WHERE owner = ? AND device_id = ? AND secret_hash = ''",
            )
            .bind(&hash)
            .bind(owner)
            .bind(device_id)
            .execute(pool)
            .await?;
        }
        return Ok(true);
    }
    Ok(presented
        .map(|hash| crate::util::constant_time_eq(hash.as_bytes(), stored.as_bytes()))
        .unwrap_or(false))
}

pub(crate) fn header_device_id(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-zali-device-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string())
}

pub(crate) fn dm_conversation_scope(a: &str, b: &str) -> String {
    let mut pair = [a.trim().to_string(), b.trim().to_string()];
    pair.sort();
    format!("dm:{}:{}", pair[0], pair[1])
}

pub(crate) fn server_conversation_scope(server_id: &str, channel_id: &str) -> String {
    format!("server:{}:{}", server_id.trim(), channel_id.trim())
}

pub(crate) async fn create_history_ticket(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    Json(payload): Json<HistoryTicketPayload>,
) -> impl IntoResponse {
    let issued_by = trim_limited(payload.issuedByDeviceId, 128);
    let issued_to = trim_limited(payload.issuedToDeviceId, 128);
    let from_time = match parse_rfc3339_utc(&payload.fromTime) {
        Ok(value) => value,
        Err(response) => return *response,
    };
    let to_time = match parse_rfc3339_utc(&payload.toTime) {
        Ok(value) => value,
        Err(response) => return *response,
    };
    let expires_at = match parse_rfc3339_utc(&payload.expiresAt) {
        Ok(value) => value,
        Err(response) => return *response,
    };
    if from_time > to_time || expires_at <= Utc::now() {
        return (StatusCode::BAD_REQUEST, "Некорректное окно History Ticket").into_response();
    }

    let ticket_id = Uuid::new_v4().to_string();
    let conversation_id = trim_limited(payload.conversationId, 256);
    let encrypted = trim_limited(payload.encryptedExportSecrets, 262_144);
    if conversation_id.is_empty() || encrypted.len() < 16 {
        return (
            StatusCode::BAD_REQUEST,
            "Пустой conversationId или encryptedExportSecrets",
        )
            .into_response();
    }

    if let Err(e) = sqlx::query(
        "INSERT INTO history_tickets
         (ticket_id, owner, issued_by_device_id, issued_to_device_id, conversation_id,
          from_time, to_time, expires_at, encrypted_export_secrets, signature)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&ticket_id)
    .bind(&owner)
    .bind(&issued_by)
    .bind(&issued_to)
    .bind(&conversation_id)
    .bind(from_time)
    .bind(to_time)
    .bind(expires_at)
    .bind(&encrypted)
    .bind(payload.signature.as_deref().unwrap_or(""))
    .execute(&state.db)
    .await
    {
        error!("Ошибка записи history ticket {}: {}", ticket_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    // Expired tickets were never removed by anything. Each one carries a full copy of
    // the encrypted vault package (up to 256 KB) and stops being usable the moment
    // `expires_at` passes — an hour after it was written — so this is dead weight with
    // a long tail. Best effort, for the same reason as the vault-event prune above.
    if let Err(e) = sqlx::query(
        // datetime() on both sides rather than a raw string compare: `expires_at` is
        // written through sqlx as a DateTime and comes back ISO-8601 with a `T` and an
        // offset, while CURRENT_TIMESTAMP is `YYYY-MM-DD HH:MM:SS`. Comparing those as
        // text agrees only because the date part dominates — it disagrees within the
        // same day, which is exactly the range these tickets live in (they expire an
        // hour after they are written).
        "DELETE FROM history_tickets
          WHERE owner = ? AND datetime(expires_at) < datetime('now')",
    )
    .bind(&owner)
    .execute(&state.db)
    .await
    {
        error!("Ошибка очистки истёкших history tickets для {}: {}", owner, e);
    }

    Json(serde_json::json!({
        "ticketId": ticket_id,
        "conversationId": conversation_id
    }))
    .into_response()
}

pub(crate) async fn get_history_tickets(
    Query(query): Query<VaultQuery>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
) -> impl IntoResponse {
    let device_id = query
        .deviceId
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string());
    let rows = sqlx::query_as::<_, HistoryTicketRecord>(
        "SELECT ticket_id, owner, issued_by_device_id, issued_to_device_id, conversation_id,
                from_time, to_time, expires_at, encrypted_export_secrets, signature, revoked, created_at
         FROM history_tickets
         WHERE owner = ? AND (? IS NULL OR issued_to_device_id = ?)
         ORDER BY created_at DESC",
    )
    .bind(&owner)
    .bind(device_id.as_deref())
    .bind(device_id.as_deref())
    .fetch_all(&state.db)
    .await;

    match rows {
        Ok(rows) => Json(
            rows.into_iter()
                .map(|row| HistoryTicketResponse {
                    ticketId: row.ticket_id,
                    owner: row.owner,
                    issuedByDeviceId: row.issued_by_device_id,
                    issuedToDeviceId: row.issued_to_device_id,
                    conversationId: row.conversation_id,
                    fromTime: row.from_time,
                    toTime: row.to_time,
                    expiresAt: row.expires_at,
                    encryptedExportSecrets: row.encrypted_export_secrets,
                    signature: row.signature,
                    revoked: row.revoked != 0,
                    createdAt: row.created_at,
                })
                .collect::<Vec<_>>(),
        )
        .into_response(),
        Err(e) => {
            error!("Ошибка чтения history tickets {}: {}", owner, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn get_transparency_log(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
) -> impl IntoResponse {
    match sqlx::query_as::<_, TransparencyLogRecord>(
        "SELECT seq, owner, event_type, group_epoch, actor_device_id, target_device_id,
                event_json, signature, created_at
         FROM transparency_log
         WHERE owner = ?
         ORDER BY seq ASC",
    )
    .bind(&owner)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => {
            error!("Ошибка чтения transparency log {}: {}", owner, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}
