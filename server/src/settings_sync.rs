//! Облако настроек интерфейса: один JSON на аккаунт, чтобы тема, расстановка
//! сообщений и громкости одинаково выглядели на всех устройствах человека.
//!
//! Что здесь важно понимать:
//!
//! - **Сервер не знает, что за настройки.** Ключ — короткое имя (`design_mode`),
//!   значение — строка (то, что клиент держит в localStorage). Состав синхронизируемого
//!   решает клиент (`web/src/interface/settings_sync.js`): нового ключа на сервере
//!   добавлять не нужно, а старый клиент не ломается от чужих ключей.
//!
//! - **Слияние по ключам, последняя запись побеждает.** Каждая запись несёт
//!   время изменения `t` (мс, с часов клиента). Приходящая запись принимается,
//!   только если новее хранимой; иначе клиенту возвращается серверная. Целый
//!   документ не перезаписывается — два устройства, поменявшие разные настройки,
//!   не стирают друг друга.
//!
//! - **Лимиты** — чтобы это не стало бесплатным диском: ключей до 64, ключ до 48
//!   символов `[a-z0-9_]`, значение до 4 КиБ, документ до 64 КиБ.
//!
//! - **Событие `settings_sync`** уходит на все соединения владельца после
//!   записи: остальные устройства подтягивают документ и применяют его сразу.
//!   Эхо своему же устройству безвредно — значения совпадают, и применять нечего.
//!
//! - **Не E2E.** Это внешний вид, а не переписка: сервер видит значения.
//!   Секретов и ключей в этот документ класть нельзя.
//!
//! - **Одно исключение из «сервер не знает»: `muted_chats`.** Заглушённые чаты
//!   (JSON-массив ключей переписки в формате тега пуша: `dm:<собеседник>` /
//!   `<сервер>:<канал>`) сервер читает сам — `is_conversation_muted`, — чтобы не слать
//!   пуш по заглушённому чату. Раньше мут жил только на устройстве: пуш по нему
//!   приходил на телефон всё равно, а на другом компьютере чат звенел.

use crate::{realtime::send_json_to_user, AppState, AuthenticatedUser};
use axum::{extract::State, http::StatusCode, response::IntoResponse, Json};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tracing::warn;

/// Ключ документа со списком заглушённых чатов (см. шапку модуля).
const MUTED_CHATS_KEY: &str = "muted_chats";
/// Сколько живёт прочитанный список: пуш уходит на каждое сообщение каждому
/// участнику, а читать документ из базы на каждый — лишнее. Запись сбрасывает сразу.
const MUTED_CACHE_TTL: Duration = Duration::from_secs(60);

fn muted_cache() -> &'static dashmap::DashMap<String, (Instant, Arc<HashSet<String>>)> {
    static CACHE: OnceLock<dashmap::DashMap<String, (Instant, Arc<HashSet<String>>)>> = OnceLock::new();
    CACHE.get_or_init(dashmap::DashMap::new)
}

/// Ключ переписки в сравнимом виде: имена — без учёта регистра.
fn normalize_conversation(key: &str) -> String {
    key.trim().to_lowercase()
}

fn parse_muted(doc: &Map<String, Value>) -> HashSet<String> {
    doc.get(MUTED_CHATS_KEY)
        .and_then(|entry| entry.get("v"))
        .and_then(Value::as_str)
        .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
        .unwrap_or_default()
        .iter()
        .map(|key| normalize_conversation(key))
        .filter(|key| !key.is_empty())
        .collect()
}

/// Заглушил ли `username` переписку `conversation` (`PushNotification::conversation`).
pub(crate) async fn is_conversation_muted(state: &AppState, username: &str, conversation: &str) -> bool {
    let user = username.to_lowercase();
    let cached = muted_cache()
        .get(&user)
        .filter(|entry| entry.0.elapsed() < MUTED_CACHE_TTL)
        .map(|entry| Arc::clone(&entry.1));
    let muted = match cached {
        Some(set) => set,
        None => {
            let set = Arc::new(parse_muted(&load(state, username).await));
            muted_cache().insert(user, (Instant::now(), Arc::clone(&set)));
            set
        }
    };
    muted.contains(&normalize_conversation(conversation))
}

const MAX_KEYS: usize = 64;
const MAX_KEY_LEN: usize = 48;
const MAX_VALUE_BYTES: usize = 4 * 1024;
const MAX_DOC_BYTES: usize = 64 * 1024;
// Избранные GIF (web/src/interface/gif_picker.js) — до ~200 сжатых ссылок KLIPY.
// Клиент шлёт больше 4 КБ, только видя, что сервер знает /api/gifs/config.
const GIF_FAVORITES_KEY: &str = "gif_favorites";
const MAX_GIF_FAVORITES_BYTES: usize = 16 * 1024;

fn max_value_bytes(key: &str) -> usize {
    if key == GIF_FAVORITES_KEY {
        MAX_GIF_FAVORITES_BYTES
    } else {
        MAX_VALUE_BYTES
    }
}

pub(crate) async fn init_table(pool: &sqlx::SqlitePool) {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS user_settings (
            username TEXT PRIMARY KEY,
            data TEXT NOT NULL DEFAULT '{}',
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы user_settings");
}

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_KEY_LEN
        && key.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

async fn load(state: &AppState, username: &str) -> Map<String, Value> {
    let raw: Option<String> = sqlx::query_scalar("SELECT data FROM user_settings WHERE username = ?")
        .bind(username)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten();
    raw.and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// `GET /api/settings-sync` → `{ "entries": { key: { "v": "…", "t": 123 } } }`.
pub(crate) async fn get_settings(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(username): AuthenticatedUser,
) -> impl IntoResponse {
    Json(json!({ "entries": load(&state, &username).await }))
}

/// `PUT /api/settings-sync` с `{ "entries": { key: { "v", "t" } } }` — только
/// изменённые ключи. Ответ — слитый документ целиком.
pub(crate) async fn put_settings(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(username): AuthenticatedUser,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Some(incoming) = body.get("entries").and_then(Value::as_object) else {
        return (StatusCode::BAD_REQUEST, "entries must be an object").into_response();
    };
    for (key, entry) in incoming {
        let ok = valid_key(key)
            && entry.get("t").and_then(Value::as_i64).is_some()
            && entry
                .get("v")
                .and_then(Value::as_str)
                .map(|v| v.len() <= max_value_bytes(key))
                .unwrap_or(false);
        if !ok {
            return (StatusCode::BAD_REQUEST, "bad entry").into_response();
        }
    }
    let mut doc = load(&state, &username).await;
    let mut changed = false;
    for (key, entry) in incoming {
        // Метка из будущего «замораживала» ключ навсегда: всё последующее — старее.
        let t = entry["t"]
            .as_i64()
            .unwrap_or(0)
            .min(chrono::Utc::now().timestamp_millis() + 86_400_000);
        let newer = doc
            .get(key)
            .and_then(|old| old.get("t"))
            .and_then(Value::as_i64)
            .map(|old| t > old)
            .unwrap_or(true);
        if newer {
            doc.insert(key.clone(), json!({ "v": entry["v"], "t": t }));
            changed = true;
        }
    }
    if doc.len() > MAX_KEYS {
        return (StatusCode::PAYLOAD_TOO_LARGE, "too many keys").into_response();
    }
    let text = Value::Object(doc.clone()).to_string();
    if text.len() > MAX_DOC_BYTES {
        return (StatusCode::PAYLOAD_TOO_LARGE, "document too large").into_response();
    }
    if changed {
        let result = sqlx::query(
            "INSERT INTO user_settings (username, data, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(username) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP",
        )
        .bind(&username)
        .bind(&text)
        .execute(&state.db)
        .await;
        if let Err(e) = result {
            warn!("settings_sync: запись username={} err={}", username, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        muted_cache().remove(&username.to_lowercase());
        send_json_to_user(&state, &username, json!({ "type": "settings_sync" })).await;
    }
    Json(json!({ "entries": doc })).into_response()
}

#[cfg(test)]
mod muted_tests {
    use super::*;
    use crate::{build_app_state, Config};
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    async fn test_state() -> Arc<AppState> {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("zali-muted-test-{}-{}", std::process::id(), n));
        build_app_state(dir, Config::from_env()).await
    }

    #[tokio::test]
    async fn muted_conversations_are_read_from_the_synced_document() {
        let state = test_state().await;
        let user = format!("mute{}", COUNTER.fetch_add(1, Ordering::Relaxed));
        assert!(!is_conversation_muted(&state, &user, "dm:alice").await);

        let muted = serde_json::to_string(&vec!["dm:Alice", "srv1:general"]).unwrap();
        let doc = json!({ MUTED_CHATS_KEY: { "v": muted, "t": 1 } }).to_string();
        sqlx::query("INSERT INTO user_settings (username, data) VALUES (?, ?)")
            .bind(&user)
            .bind(&doc)
            .execute(&state.db)
            .await
            .unwrap();
        // The negative answer above is cached; a write through put_settings drops it,
        // here the cache is dropped by hand the same way.
        muted_cache().remove(&user.to_lowercase());

        assert!(is_conversation_muted(&state, &user, "dm:alice").await, "case-insensitive DM key");
        assert!(is_conversation_muted(&state, &user, "srv1:general").await);
        assert!(!is_conversation_muted(&state, &user, "srv1:random").await);
        assert!(!is_conversation_muted(&state, &user, "call:room-1").await);
    }
}
