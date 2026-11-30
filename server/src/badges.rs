//! Значки-галочки у пользователей и серверов.
//!
//! Два уровня: `verified` — обычная (серая) галочка «подлинный аккаунт/сервер»,
//! `developer` — золотая, для разработчиков. Выдаёт только оператор (тот же
//! `RELEASE_ADMIN_TOKEN`, что у публикации релизов; клиент оператора —
//! `scripts/badge_ctl.py`): пользователь не может ни получить значок, ни снять его,
//! ни повлиять на чужой. Само имя или название значка не даёт — ключ записи
//! (имя в нижнем регистре / id сервера) выбирает оператор.
//!
//! - **Отдача — одним справочником.** Значков единицы, поэтому `GET /api/badges`
//!   возвращает их все разом (`{users:{имя:уровень}, servers:{id:уровень}}`), а клиент
//!   держит карту в памяти и подставляет галочку везде, где рисует имя. Не нужно
//!   тащить поле в десяток ответов (контакты, профиль, участники, список серверов…).
//!   Маршрут публичный: галочка — это то, что видят все, в том числе гостевой режим.
//! - **Выдача** — `PUT /api/admin/badges`: `{kind:"user"|"server", subject, tier}`;
//!   `tier: null` снимает значок. Субъект должен существовать — иначе опечатка
//!   тихо создавала бы «значок» несуществующему имени, которое потом кто-то займёт.
//! - **Событие `badges_changed`** уходит всем подключённым: клиенты перечитывают
//!   справочник и перерисовывают имена без перезапуска.
//! - При удалении пользователя/сервера запись остаётся лежать: имя может быть
//!   занято заново, и значок перешёл бы к чужому человеку. Поэтому `list` отдаёт
//!   только те записи, чей субъект сейчас существует (проверка в самом запросе).

use crate::{realtime::broadcast_json, AppState};
use axum::{extract::State, http::{HeaderMap, StatusCode}, response::IntoResponse, Json};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use tracing::{error, info};

const TIERS: [&str; 2] = ["verified", "developer"];

pub(crate) async fn init_table(pool: &sqlx::SqlitePool) {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS badges (
            kind TEXT NOT NULL,
            subject TEXT NOT NULL,
            tier TEXT NOT NULL,
            granted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (kind, subject)
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы badges");
}

/// Весь справочник. Записи без живого субъекта не отдаются (см. шапку модуля).
async fn directory(state: &AppState) -> Result<Value, sqlx::Error> {
    let users: Vec<(String, String)> = sqlx::query_as(
        "SELECT b.subject, b.tier FROM badges b
         WHERE b.kind = 'user'
           AND EXISTS (SELECT 1 FROM users u WHERE lower(u.username) = b.subject)",
    )
    .fetch_all(&state.db)
    .await?;
    let servers: Vec<(String, String)> = sqlx::query_as(
        "SELECT b.subject, b.tier FROM badges b
         WHERE b.kind = 'server'
           AND EXISTS (SELECT 1 FROM servers s WHERE s.id = b.subject)",
    )
    .fetch_all(&state.db)
    .await?;
    let to_map = |rows: Vec<(String, String)>| -> Map<String, Value> {
        rows.into_iter().map(|(k, t)| (k, json!(t))).collect()
    };
    Ok(json!({ "users": to_map(users), "servers": to_map(servers) }))
}

pub(crate) async fn list_badges(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match directory(&state).await {
        Ok(value) => Json(value).into_response(),
        Err(e) => {
            error!("Ошибка чтения значков: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct SetBadgePayload {
    kind: String,
    subject: String,
    #[serde(default)]
    tier: Option<String>,
}

pub(crate) async fn set_badge(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<SetBadgePayload>,
) -> impl IntoResponse {
    if !crate::operator_authorized(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let kind = body.kind.trim().to_lowercase();
    let subject = body.subject.trim().to_string();
    if (kind != "user" && kind != "server") || subject.is_empty() || subject.len() > 128 {
        return (StatusCode::BAD_REQUEST, "kind: user|server, subject обязателен").into_response();
    }
    let tier = match body.tier.as_deref().map(|t| t.trim().to_lowercase()) {
        None => None,
        Some(t) if t.is_empty() => None,
        Some(t) if TIERS.contains(&t.as_str()) => Some(t),
        Some(_) => return (StatusCode::BAD_REQUEST, "tier: verified|developer или null").into_response(),
    };

    // Ключ записи: у пользователя — имя в нижнем регистре, у сервера — id как есть.
    let key = if kind == "user" {
        let found: Option<String> =
            sqlx::query_scalar("SELECT username FROM users WHERE lower(username) = lower(?) LIMIT 1")
                .bind(&subject)
                .fetch_optional(&state.db)
                .await
                .unwrap_or(None);
        match found {
            Some(name) => name.to_lowercase(),
            None => return (StatusCode::NOT_FOUND, "Пользователь не найден").into_response(),
        }
    } else {
        let found: Option<String> = sqlx::query_scalar("SELECT id FROM servers WHERE id = ? LIMIT 1")
            .bind(&subject)
            .fetch_optional(&state.db)
            .await
            .unwrap_or(None);
        match found {
            Some(id) => id,
            None => return (StatusCode::NOT_FOUND, "Сервер не найден").into_response(),
        }
    };

    let result = match &tier {
        Some(tier) => sqlx::query(
            "INSERT INTO badges (kind, subject, tier) VALUES (?, ?, ?)
             ON CONFLICT(kind, subject) DO UPDATE SET tier = excluded.tier, granted_at = CURRENT_TIMESTAMP",
        )
        .bind(&kind)
        .bind(&key)
        .bind(tier)
        .execute(&state.db)
        .await,
        None => sqlx::query("DELETE FROM badges WHERE kind = ? AND subject = ?")
            .bind(&kind)
            .bind(&key)
            .execute(&state.db)
            .await,
    };
    if let Err(e) = result {
        error!("Ошибка записи значка {} {}: {}", kind, key, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    info!("Значок {} {}: {:?}", kind, key, tier);
    broadcast_json(&state, json!({ "type": "badges_changed" }).to_string()).await;
    match directory(&state).await {
        Ok(value) => Json(value).into_response(),
        Err(_) => StatusCode::NO_CONTENT.into_response(),
    }
}
