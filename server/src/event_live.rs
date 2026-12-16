//! Сеть для событий хаба: то, чего песочница аддона сама не может, — видеть
//! других участников. Общие счётчики (прогресс, очки, таблица лидеров), короткие
//! сообщения участник → участники и сигналы оператора. Что они значат, решает
//! код события из пакета (`/api/hub/pack`), поэтому новое событие не требует ни
//! выкатки сервера, ни обновления приложения.
//!
//! Работает только пока событие идёт (`hub::live_event`), `:id` — id пакета.
//! Участники — те, кто заходил за последнюю минуту (память процесса), счётчики
//! переживают перезапуск (таблица `event_counters`). Клиентская половина —
//! `web/src/interface/hub_event.js`, API для аддона — `zali.event` (docs/ADDONS.md).

use crate::{
    hub::{live_event, LiveEvent},
    operator_authorized, rate_allow_weighted,
    realtime::send_payload_to_user,
    AppState, VerifiedUser,
};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tracing::error;

const ONLINE: Duration = Duration::from_secs(60);
const MESSAGE_MAX_BYTES: usize = 2048;
const MAX_KEYS: i64 = 32;
/// Общие счётчики рассылаются участникам не чаще этого.
const STATE_PUSH_EVERY: Duration = Duration::from_millis(1000);

#[derive(Default)]
pub(crate) struct EventRoom {
    seen: HashMap<String, Instant>,
    pushed: Option<Instant>,
}

fn not_live() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "code": "not_live", "message": "Событие сейчас не идёт" })),
    )
        .into_response()
}

fn refuse(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({ "code": code, "message": message }))).into_response()
}

fn internal(context: &str, error: sqlx::Error) -> Response {
    error!("events: {} err={}", context, error);
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}

fn valid_key(key: &str) -> bool {
    (1..=32).contains(&key.len())
        && key.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
}

/// Отмечает участника и возвращает всех, кто сейчас в событии.
fn touch(state: &AppState, id: &str, username: Option<&str>) -> Vec<String> {
    let mut room = state.event_rooms.entry(id.to_string()).or_default();
    if let Some(username) = username {
        room.seen.insert(username.to_string(), Instant::now());
    }
    room.seen.retain(|_, at| at.elapsed() < ONLINE);
    room.seen.keys().cloned().collect()
}

async fn totals(state: &AppState, id: &str, username: Option<&str>) -> Result<Map<String, Value>, sqlx::Error> {
    let rows: Vec<(String, i64)> = match username {
        Some(user) => {
            sqlx::query_as("SELECT key, value FROM event_counters WHERE event_id = ? AND username = ?")
                .bind(id)
                .bind(user)
                .fetch_all(&state.db)
                .await?
        }
        None => {
            sqlx::query_as("SELECT key, SUM(value) FROM event_counters WHERE event_id = ? GROUP BY key")
                .bind(id)
                .fetch_all(&state.db)
                .await?
        }
    };
    Ok(rows.into_iter().map(|(key, value)| (key, Value::from(value))).collect())
}

async fn snapshot(
    state: &AppState,
    id: &str,
    username: &str,
    event: &LiveEvent,
    online: usize,
) -> Result<Value, sqlx::Error> {
    Ok(json!({
        "now": Utc::now().timestamp_millis(),
        "until": event.until.timestamp_millis(),
        "online": online,
        "counters": totals(state, id, None).await?,
        "mine": totals(state, id, Some(username)).await?,
    }))
}

async fn fan_out(state: &Arc<AppState>, users: &[String], except: Option<&str>, payload: String) {
    for user in users {
        if Some(user.as_str()) != except {
            send_payload_to_user(state, user, payload.clone(), "event").await;
        }
    }
}

/// `POST /api/events/:id/join` — войти в событие (и напоминать о себе).
pub(crate) async fn join(
    State(state): State<Arc<AppState>>,
    VerifiedUser(username): VerifiedUser,
    Path(id): Path<String>,
) -> Response {
    let Some(event) = live_event(&state, &id).await else {
        return not_live();
    };
    let online = touch(&state, &id, Some(&username)).len();
    match snapshot(&state, &id, &username, &event, online).await {
        Ok(body) => Json(body).into_response(),
        Err(e) => internal("join", e),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct StateQuery {
    /// Счётчик, по которому нужна таблица лидеров.
    #[serde(default)]
    top: Option<String>,
}

/// `GET /api/events/:id/state` — счётчики, участники и десятка лучших.
pub(crate) async fn state_of(
    State(state): State<Arc<AppState>>,
    VerifiedUser(username): VerifiedUser,
    Path(id): Path<String>,
    Query(query): Query<StateQuery>,
) -> Response {
    let Some(event) = live_event(&state, &id).await else {
        return not_live();
    };
    let online = touch(&state, &id, Some(&username)).len();
    let mut body = match snapshot(&state, &id, &username, &event, online).await {
        Ok(body) => body,
        Err(e) => return internal("state", e),
    };
    if let Some(key) = query.top.filter(|key| valid_key(key)) {
        let top: Vec<(String, i64)> = match sqlx::query_as(
            "SELECT username, value FROM event_counters WHERE event_id = ? AND key = ?
             ORDER BY value DESC, username LIMIT 10",
        )
        .bind(&id)
        .bind(&key)
        .fetch_all(&state.db)
        .await
        {
            Ok(rows) => rows,
            Err(e) => return internal("top", e),
        };
        body["top"] = top
            .into_iter()
            .map(|(user, value)| json!({ "user": user, "value": value }))
            .collect();
    }
    Json(body).into_response()
}

#[derive(Debug, Deserialize)]
pub(crate) struct AddBody {
    key: String,
    n: i64,
}

/// `POST /api/events/:id/add` — прибавить к счётчику (свой вклад и общий).
pub(crate) async fn add(
    State(state): State<Arc<AppState>>,
    VerifiedUser(username): VerifiedUser,
    Path(id): Path<String>,
    Json(body): Json<AddBody>,
) -> Response {
    let Some(event) = live_event(&state, &id).await else {
        return not_live();
    };
    if !valid_key(&body.key) || !(1..=100).contains(&body.n) {
        return refuse(StatusCode::BAD_REQUEST, "bad_params", "key — a-z, 0-9, «-», «_»; n — от 1 до 100");
    }
    if !rate_allow_weighted(&state, format!("event-add:{id}:{username}"), 1, 15, Duration::from_secs(1)) {
        return refuse(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Слишком часто");
    }
    let known: Result<(i64, i64), sqlx::Error> = sqlx::query_as(
        "SELECT COUNT(DISTINCT key), COALESCE(SUM(key = ?), 0) FROM event_counters WHERE event_id = ?",
    )
    .bind(&body.key)
    .bind(&id)
    .fetch_one(&state.db)
    .await;
    match known {
        Ok((keys, this)) if keys >= MAX_KEYS && this == 0 => {
            return refuse(StatusCode::BAD_REQUEST, "quota", "Слишком много разных счётчиков");
        }
        Ok(_) => {}
        Err(e) => return internal("add keys", e),
    }
    if let Err(e) = sqlx::query(
        "INSERT INTO event_counters (event_id, key, username, value) VALUES (?, ?, ?, ?)
         ON CONFLICT (event_id, key, username) DO UPDATE SET value = value + excluded.value",
    )
    .bind(&id)
    .bind(&body.key)
    .bind(&username)
    .bind(body.n)
    .execute(&state.db)
    .await
    {
        return internal("add", e);
    }
    let users = touch(&state, &id, Some(&username));
    let counters = match totals(&state, &id, None).await {
        Ok(counters) => counters,
        Err(e) => return internal("add totals", e),
    };
    let mine = match totals(&state, &id, Some(&username)).await {
        Ok(mine) => mine,
        Err(e) => return internal("add mine", e),
    };
    let due = {
        let mut room = state.event_rooms.entry(id.clone()).or_default();
        let due = room.pushed.map_or(true, |at| at.elapsed() >= STATE_PUSH_EVERY);
        if due {
            room.pushed = Some(Instant::now());
        }
        due
    };
    if due {
        let payload = json!({
            "type": "event_state", "eventId": id, "counters": counters,
            "online": users.len(), "now": Utc::now().timestamp_millis(),
            "until": event.until.timestamp_millis(),
        });
        fan_out(&state, &users, Some(&username), payload.to_string()).await;
    }
    Json(json!({
        "total": counters.get(&body.key).cloned().unwrap_or(Value::from(0)),
        "mine": mine.get(&body.key).cloned().unwrap_or(Value::from(0)),
        "counters": counters,
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub(crate) struct MessageBody {
    data: Value,
}

fn message(id: &str, from: Option<&str>, data: &Value) -> Option<String> {
    let size = serde_json::to_vec(data).map_or(usize::MAX, |raw| raw.len());
    (size <= MESSAGE_MAX_BYTES)
        .then(|| json!({ "type": "event_message", "eventId": id, "from": from, "data": data }).to_string())
}

/// `POST /api/events/:id/send` — сообщение остальным участникам.
pub(crate) async fn send(
    State(state): State<Arc<AppState>>,
    VerifiedUser(username): VerifiedUser,
    Path(id): Path<String>,
    Json(body): Json<MessageBody>,
) -> Response {
    if live_event(&state, &id).await.is_none() {
        return not_live();
    }
    if !rate_allow_weighted(&state, format!("event-send:{id}:{username}"), 1, 5, Duration::from_secs(1)) {
        return refuse(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Слишком часто");
    }
    let Some(payload) = message(&id, Some(&username), &body.data) else {
        return refuse(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Сообщение больше 2 КБ");
    };
    let users = touch(&state, &id, Some(&username));
    fan_out(&state, &users, Some(&username), payload).await;
    Json(json!({ "ok": true, "online": users.len() })).into_response()
}

/// `POST /api/events/:id/signal` — сигнал оператора всем участникам (`from: null`):
/// «началась вторая фаза» и тому подобное.
pub(crate) async fn signal(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<MessageBody>,
) -> Response {
    if !operator_authorized(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if live_event(&state, &id).await.is_none() {
        return not_live();
    }
    let Some(payload) = message(&id, None, &body.data) else {
        return refuse(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Сообщение больше 2 КБ");
    };
    let users = touch(&state, &id, None);
    fan_out(&state, &users, None, payload).await;
    Json(json!({ "ok": true, "online": users.len() })).into_response()
}
