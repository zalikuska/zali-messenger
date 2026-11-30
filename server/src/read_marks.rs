//! Отметки «прочитано до»: чтобы прочитанное на одном устройстве гасило счётчик
//! непрочитанного на остальных устройствах того же аккаунта.
//!
//! - **Что хранится.** По переписке одно число — время (мс, серверное время самих
//!   сообщений) самого нового сообщения, которое человек увидел. Ключ: `dm:<собеседник
//!   в нижнем регистре>` или `<сервер>:<канал>` — те же, что у клиента
//!   (`readMarkKey` в `web/src/interface/notifications.js`). Содержимого переписки
//!   здесь нет, E2E это не затрагивает.
//!
//! - **Слияние — максимум.** Отметка только растёт: приходящая запись принимается,
//!   если новее хранимой. Два устройства, прочитавшие разные чаты, друг друга не
//!   стирают, а «прочитано» никогда не откатывается назад.
//!
//! - **Событие `read_marks`** с изменившимися отметками уходит на все соединения
//!   владельца: остальные устройства сразу гасят счётчик. Эхо своему же устройству
//!   безвредно — отметка у него уже не меньше.
//!
//! - **Лимиты** — чтобы это не стало бесплатным диском: ключ до 160 символов,
//!   до 4000 переписок на аккаунт, за один PUT — до 500 отметок.

use crate::{realtime::send_json_to_user, AppState, AuthenticatedUser};
use axum::{extract::State, http::StatusCode, response::IntoResponse, Json};
use serde_json::{json, Map, Value};
use std::sync::Arc;
use tracing::warn;

const MAX_KEY_LEN: usize = 160;
const MAX_MARKS_PER_USER: i64 = 4000;
const MAX_MARKS_PER_PUT: usize = 500;
// Метка из будущего «замораживала» бы переписку навсегда: всё последующее — старее.
const MAX_FUTURE_MS: i64 = 5 * 60 * 1000;

pub(crate) async fn init_table(pool: &sqlx::SqlitePool) {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS read_marks (
            username TEXT NOT NULL,
            conv_key TEXT NOT NULL,
            read_until INTEGER NOT NULL,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (username, conv_key)
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы read_marks");
}

fn valid_key(key: &str) -> bool {
    let key = key.trim();
    !key.is_empty() && key.len() <= MAX_KEY_LEN && !key.chars().any(|c| c.is_control())
}

async fn load(state: &AppState, username: &str) -> Map<String, Value> {
    let rows: Vec<(String, i64)> =
        sqlx::query_as("SELECT conv_key, read_until FROM read_marks WHERE username = ?")
            .bind(username)
            .fetch_all(&state.db)
            .await
            .unwrap_or_default();
    rows.into_iter().map(|(k, t)| (k, json!(t))).collect()
}

/// `GET /api/read-marks` → `{ "marks": { key: ms } }`.
pub(crate) async fn get_marks(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(username): AuthenticatedUser,
) -> impl IntoResponse {
    Json(json!({ "marks": load(&state, &username).await }))
}

/// `PUT /api/read-marks` с `{ "marks": { key: ms } }` — только изменённые.
/// Ответ — слитые значения для присланных ключей (клиент поднимет свои до них).
pub(crate) async fn put_marks(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(username): AuthenticatedUser,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Some(incoming) = body.get("marks").and_then(Value::as_object) else {
        return (StatusCode::BAD_REQUEST, "marks must be an object").into_response();
    };
    if incoming.len() > MAX_MARKS_PER_PUT {
        return (StatusCode::PAYLOAD_TOO_LARGE, "too many marks").into_response();
    }
    let ceiling = chrono::Utc::now().timestamp_millis() + MAX_FUTURE_MS;
    let mut parsed: Vec<(String, i64)> = Vec::with_capacity(incoming.len());
    for (key, value) in incoming {
        let Some(t) = value.as_i64().filter(|t| *t > 0) else {
            return (StatusCode::BAD_REQUEST, "bad mark").into_response();
        };
        if !valid_key(key) {
            return (StatusCode::BAD_REQUEST, "bad key").into_response();
        }
        parsed.push((key.trim().to_string(), t.min(ceiling)));
    }

    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM read_marks WHERE username = ?")
        .bind(&username)
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);

    let mut changed = Map::new();
    let mut merged = Map::new();
    let mut fresh = 0i64;
    for (key, t) in parsed {
        let old: Option<i64> =
            sqlx::query_scalar("SELECT read_until FROM read_marks WHERE username = ? AND conv_key = ?")
                .bind(&username)
                .bind(&key)
                .fetch_optional(&state.db)
                .await
                .ok()
                .flatten();
        match old {
            Some(old) if old >= t => {
                merged.insert(key, json!(old));
            }
            Some(_) => {
                if let Err(e) = sqlx::query(
                    "UPDATE read_marks SET read_until = ?, updated_at = CURRENT_TIMESTAMP
                     WHERE username = ? AND conv_key = ?",
                )
                .bind(t)
                .bind(&username)
                .bind(&key)
                .execute(&state.db)
                .await
                {
                    warn!("read_marks: запись username={} err={}", username, e);
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                changed.insert(key.clone(), json!(t));
                merged.insert(key, json!(t));
            }
            None => {
                fresh += 1;
                if count + fresh > MAX_MARKS_PER_USER {
                    return (StatusCode::PAYLOAD_TOO_LARGE, "too many conversations").into_response();
                }
                if let Err(e) = sqlx::query(
                    "INSERT INTO read_marks (username, conv_key, read_until) VALUES (?, ?, ?)",
                )
                .bind(&username)
                .bind(&key)
                .bind(t)
                .execute(&state.db)
                .await
                {
                    warn!("read_marks: запись username={} err={}", username, e);
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                changed.insert(key.clone(), json!(t));
                merged.insert(key, json!(t));
            }
        }
    }
    if !changed.is_empty() {
        send_json_to_user(
            &state,
            &username,
            json!({ "type": "read_marks", "marks": Value::Object(changed) }),
        )
        .await;
    }
    Json(json!({ "marks": merged })).into_response()
}
