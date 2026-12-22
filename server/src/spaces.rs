//! Группы и каналы «как в Telegram» — отдельная сущность в списке чатов, а не сервер в
//! левой колонке.
//!
//! Под капотом это сервер с одним-двумя каналами: отправка, история, реакции, правки,
//! ключи, пуши, роли и приглашения — всё готовое и общее. Отдельное здесь только то, что
//! делает его «группой» или «каналом»: запись в `spaces` (тип, публичный адрес, какие
//! каналы сервера что значат), создание одним шагом и защита от правок структуры.
//!
//! * **Группа** (`group`): один чат, пишут все участники.
//! * **Канал** (`channel`): канал «Посты» — пишут только админы, подписчики читают; канал
//!   «Комментарии» (по желанию) — пишут все подписчики, каждый комментарий отвечает на пост.
//!   Привязку комментария к посту клиент держит в самом сообщении (ответ), сервер
//!   содержимое не видит.
//! * **Публичная ссылка**: у публичной группы/канала есть адрес `handle`; ссылка группы —
//!   `…/g/<handle>`, канала — `…/c/@<handle>`; вход по ней — тот же `POST /api/servers/join` (`link_token` знает
//!   `/c/` и `/g/`). nginx должен отдавать `/c/…` и `/g/…` веб-клиенту так же, как `/server/…`.
//!
//! Структуру менять нельзя: каналы внутри группы или канала не добавляются и не
//! удаляются (`is_space` в `channels.rs`), иначе «пост» и «комментарий» теряют смысл.

use crate::{ensure_default_server_roles, servers::ensure_server_member, servers, AppState, AuthenticatedUser, ServerRecord};
use axum::{extract::State, http::StatusCode, response::IntoResponse, Json};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use std::{collections::HashMap, sync::Arc};
use tracing::error;
use uuid::Uuid;

/// Сколько групп и каналов может создать один аккаунт.
const MAX_SPACES_PER_USER: i64 = 25;
/// Сколько участников в группе (у канала подписчиков без предела).
pub(crate) const GROUP_MAX_MEMBERS: i64 = 25;
/// Ответ входа в заполненную группу — держать в согласии с `GROUP_MAX_MEMBERS`.
pub(crate) const GROUP_FULL_MESSAGE: &str = "В группе уже 25 участников";
const MAX_NAME_CHARS: usize = 64;
const MAX_DESCRIPTION_CHARS: usize = 240;
const HANDLE_MIN: usize = 4;
const HANDLE_MAX: usize = 32;

pub(crate) async fn init_tables(pool: &SqlitePool) {
    let statements = [
        "CREATE TABLE IF NOT EXISTS spaces (
            server_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            handle TEXT,
            post_channel_id TEXT NOT NULL,
            comment_channel_id TEXT,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_handle ON spaces(handle) WHERE handle IS NOT NULL",
        // До 2026-12-22 удаление группы оставляло её запись, и адрес был занят навсегда.
        "DELETE FROM spaces WHERE server_id NOT IN (SELECT id FROM servers)",
    ];
    for sql in statements {
        sqlx::query(sql).execute(pool).await.expect("Ошибка создания таблицы spaces");
    }
}

/// Что клиент знает о группе/канале рядом с обычным ответом сервера.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct SpaceInfo {
    /// `group` или `channel`.
    pub(crate) kind: String,
    /// Публичный адрес (без `@`), у приватных — `None`.
    pub(crate) handle: Option<String>,
    /// Канал сервера, где идут сообщения группы или посты канала.
    #[serde(rename = "postChannelId")]
    pub(crate) post_channel_id: String,
    /// Канал комментариев (только у каналов с комментариями).
    #[serde(rename = "commentChannelId", skip_serializing_if = "Option::is_none")]
    pub(crate) comment_channel_id: Option<String>,
    /// Предел участников — только у группы.
    #[serde(rename = "maxMembers", skip_serializing_if = "Option::is_none")]
    pub(crate) max_members: Option<i64>,
}

pub(crate) async fn load_spaces(pool: &SqlitePool, server_ids: &[String]) -> HashMap<String, SpaceInfo> {
    let mut map = HashMap::new();
    if server_ids.is_empty() {
        return map;
    }
    let mut builder = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
        "SELECT server_id, kind, handle, post_channel_id, comment_channel_id FROM spaces WHERE server_id IN (",
    );
    {
        let mut separated = builder.separated(", ");
        for id in server_ids {
            separated.push_bind(id);
        }
    }
    builder.push(")");
    match builder.build().fetch_all(pool).await {
        Ok(rows) => {
            for row in rows {
                let kind: String = row.get("kind");
                let max_members = (kind == "group").then_some(GROUP_MAX_MEMBERS);
                map.insert(
                    row.get::<String, _>("server_id"),
                    SpaceInfo {
                        kind,
                        max_members,
                        handle: row.get("handle"),
                        post_channel_id: row.get("post_channel_id"),
                        comment_channel_id: row.get("comment_channel_id"),
                    },
                );
            }
        }
        Err(e) => error!("Ошибка чтения spaces: {}", e),
    }
    map
}

pub(crate) async fn load_space(pool: &SqlitePool, server_id: &str) -> Option<SpaceInfo> {
    load_spaces(pool, &[server_id.to_string()]).await.remove(server_id)
}

/// Подпись автора поста канала для всех, кроме него самого. Не может быть логином:
/// `is_valid_username` пропускает только буквы, цифры, `_` и `-`.
pub(crate) const ANON_SENDER: &str = "@channel";

/// Канал-«посты» канала (не группы): сообщения в нём выходят от имени канала, имя автора наружу не отдаётся.
pub(crate) async fn is_anonymous_post_channel(
    pool: &SqlitePool,
    server_id: &str,
    channel_id: &str,
) -> bool {
    sqlx::query_scalar::<_, i64>(
        "SELECT 1 FROM spaces WHERE server_id = ? AND kind = 'channel' AND post_channel_id = ? LIMIT 1",
    )
    .bind(server_id)
    .bind(channel_id)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()
    .is_some()
}

/// Лежит ли сообщение в постах канала (для него автор подменяется — см. [`mask_sender`]).
pub(crate) async fn is_anonymous_post(pool: &SqlitePool, message: &crate::Message) -> bool {
    match (message.server_id.as_deref(), message.channel_id.as_deref()) {
        (Some(server_id), Some(channel_id)) => is_anonymous_post_channel(pool, server_id, channel_id).await,
        _ => false,
    }
}

/// Автор сообщения глазами `viewer`: в постах канала (`anonymous`) чужого автора заменяет [`ANON_SENDER`],
/// автор видит себя. Решение «анонимно ли» принимается один раз на сообщение, а не на каждого зрителя.
pub(crate) fn mask_sender(anonymous: bool, viewer: &str, sender: &str) -> String {
    if anonymous && sender != viewer {
        ANON_SENDER.to_string()
    } else {
        sender.to_string()
    }
}

/// В группе уже `GROUP_MAX_MEMBERS` участников: новый войти не может (у канала и сервера предела нет).
pub(crate) async fn group_is_full(pool: &SqlitePool, server_id: &str) -> bool {
    sqlx::query_scalar::<_, i64>(
        "SELECT (SELECT COUNT(*) FROM server_members WHERE server_id = ?1) >= ?2
         FROM spaces WHERE server_id = ?1 AND kind = 'group'",
    )
    .bind(server_id)
    .bind(GROUP_MAX_MEMBERS)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()
    .unwrap_or(0)
        != 0
}

/// Канал (не группа) — сервер, чьих владельца и администраторов подписчикам не показывают.
pub(crate) async fn is_channel_space(pool: &SqlitePool, server_id: &str) -> bool {
    sqlx::query_scalar::<_, i64>("SELECT 1 FROM spaces WHERE server_id = ? AND kind = 'channel' LIMIT 1")
        .bind(server_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .is_some()
}

/// Серверу принадлежит группа или канал: его структуру руками не меняют.
pub(crate) async fn is_space(pool: &SqlitePool, server_id: &str) -> bool {
    sqlx::query_scalar::<_, i64>("SELECT 1 FROM spaces WHERE server_id = ?")
        .bind(server_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .is_some()
}

#[derive(Debug, Deserialize)]
pub(crate) struct CreateSpacePayload {
    kind: String,
    name: String,
    #[serde(default)]
    description: Option<String>,
    /// Публичная: входит любой по ссылке. Нужен `handle`.
    #[serde(default)]
    public: bool,
    #[serde(default)]
    handle: Option<String>,
    /// Только для канала: открыть комментарии к постам (по умолчанию да).
    #[serde(default)]
    comments: Option<bool>,
}

/// Публичный адрес: латиница, цифры и `_`, начинается с буквы, 4–32 символа, в нижнем регистре.
pub(crate) fn normalize_handle(raw: &str) -> Option<String> {
    let handle = raw.trim().trim_start_matches('@').to_lowercase();
    let len = handle.chars().count();
    if !(HANDLE_MIN..=HANDLE_MAX).contains(&len) {
        return None;
    }
    let mut chars = handle.chars();
    if !chars.next().is_some_and(|c| c.is_ascii_lowercase()) {
        return None;
    }
    if !handle.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
        return None;
    }
    Some(handle)
}

fn bad(message: &str) -> axum::response::Response {
    (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": message }))).into_response()
}

pub(crate) async fn create_space(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    Json(payload): Json<CreateSpacePayload>,
) -> impl IntoResponse {
    let kind = payload.kind.trim().to_lowercase();
    if kind != "group" && kind != "channel" {
        return bad("Тип — group или channel");
    }
    let name = payload.name.trim();
    if name.is_empty() {
        return bad("Название не может быть пустым");
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return bad("Название слишком длинное");
    }
    let description = payload.description.unwrap_or_default().trim().to_string();
    if description.chars().count() > MAX_DESCRIPTION_CHARS {
        return bad("Описание слишком длинное");
    }

    let handle = if payload.public {
        match payload.handle.as_deref().and_then(normalize_handle) {
            Some(handle) => Some(handle),
            None => {
                return bad("Публичный адрес: 4–32 символа, латиница, цифры и «_», первая буква латинская");
            }
        }
    } else {
        None
    };

    let owned: i64 = match sqlx::query_scalar(
        "SELECT COUNT(*) FROM spaces JOIN servers ON servers.id = spaces.server_id WHERE servers.owner = ?",
    )
    .bind(&owner)
    .fetch_one(&state.db)
    .await
    {
        Ok(count) => count,
        Err(e) => {
            error!("Ошибка подсчёта групп владельца {}: {}", owner, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    if owned >= MAX_SPACES_PER_USER {
        return (StatusCode::UNPROCESSABLE_ENTITY, Json(serde_json::json!({ "error": "Превышен лимит групп и каналов на аккаунт" })))
            .into_response();
    }

    let server_id = Uuid::new_v4().to_string();
    let join_link = match handle.as_deref() {
        Some(handle) if kind == "group" => servers::group_link(handle),
        Some(handle) => servers::channel_link(handle),
        None => servers::server_link(&server_id),
    };
    if let Some(handle) = handle.as_deref() {
        // Адрес не должен совпасть ни с чужим адресом, ни с ссылкой существующего сервера.
        let taken = sqlx::query_scalar::<_, i64>(
            "SELECT 1 FROM spaces WHERE handle = ?
             UNION SELECT 1 FROM servers WHERE join_link IN (?, ?, ?, ?, ?) OR id = ?",
        )
        .bind(handle)
        .bind(&join_link)
        .bind(servers::group_link(handle))
        .bind(servers::channel_link(handle))
        .bind(servers::server_link(handle))
        .bind(format!("zali://server/{handle}"))
        .bind(handle)
        .fetch_optional(&state.db)
        .await;
        match taken {
            Ok(None) => {}
            Ok(Some(_)) => {
                return (StatusCode::CONFLICT, Json(serde_json::json!({ "error": "Этот адрес уже занят" }))).into_response();
            }
            Err(e) => {
                error!("Ошибка проверки адреса {}: {}", handle, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }

    let created_at = Utc::now();
    let color = crate::util::hex_color_or_default("");
    let icon = name.chars().next().unwrap_or('Z').to_uppercase().to_string();
    let record = ServerRecord {
        id: server_id.clone(),
        name: name.to_string(),
        description,
        icon,
        color,
        join_link,
        owner: owner.clone(),
        is_public: i64::from(payload.public),
        created_at,
    };

    // Каналы: группе — один чат; каналу — посты (пишут админы) и, по желанию, комментарии.
    let post_channel_id = format!("{server_id}-{}", if kind == "group" { "chat" } else { "posts" });
    let post_name = if kind == "group" { "Чат" } else { "Посты" };
    let comments = kind == "channel" && payload.comments.unwrap_or(true);
    let comment_channel_id = comments.then(|| format!("{server_id}-comments"));

    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            error!("Ошибка начала создания группы: {}", e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let inserted: Result<(), sqlx::Error> = async {
        sqlx::query(
            "INSERT INTO servers (id, name, description, icon, color, join_link, owner, is_public, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&record.id)
        .bind(&record.name)
        .bind(&record.description)
        .bind(&record.icon)
        .bind(&record.color)
        .bind(&record.join_link)
        .bind(&record.owner)
        .bind(record.is_public)
        .bind(record.created_at)
        .execute(&mut *tx)
        .await?;
        sqlx::query("INSERT INTO channels (id, server_id, name, topic, kind, position, created_at) VALUES (?, ?, ?, '', 'text', 0, ?)")
            .bind(&post_channel_id)
            .bind(&server_id)
            .bind(post_name)
            .bind(created_at)
            .execute(&mut *tx)
            .await?;
        if kind == "channel" {
            // Подписчик видит посты, но писать в них не может; админы и владелец — могут.
            sqlx::query(
                "INSERT INTO channel_permissions (channel_id, role, can_view, can_send, can_manage, updated_at)
                 VALUES (?, 'member', 1, 0, 0, ?)",
            )
            .bind(&post_channel_id)
            .bind(created_at)
            .execute(&mut *tx)
            .await?;
        }
        if let Some(comment_id) = comment_channel_id.as_deref() {
            sqlx::query("INSERT INTO channels (id, server_id, name, topic, kind, position, created_at) VALUES (?, ?, 'Комментарии', '', 'text', 1, ?)")
                .bind(comment_id)
                .bind(&server_id)
                .bind(created_at)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query(
            "INSERT INTO spaces (server_id, kind, handle, post_channel_id, comment_channel_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(&server_id)
        .bind(&kind)
        .bind(&handle)
        .bind(&post_channel_id)
        .bind(&comment_channel_id)
        .bind(created_at)
        .execute(&mut *tx)
        .await?;
        Ok(())
    }
    .await;
    if let Err(e) = inserted {
        error!("Ошибка создания группы {}: {}", server_id, e);
        let _ = tx.rollback().await;
        // Гонка за адрес: уникальный индекс сработал между проверкой и вставкой.
        let conflict = matches!(&e, sqlx::Error::Database(db) if db.is_unique_violation());
        return if conflict {
            (StatusCode::CONFLICT, Json(serde_json::json!({ "error": "Этот адрес уже занят" }))).into_response()
        } else {
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        };
    }
    if let Err(e) = tx.commit().await {
        error!("Ошибка фиксации группы {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    if let Err(e) = ensure_server_member(&state.db, &server_id, &owner, "owner").await {
        error!("Ошибка добавления владельца группы {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if let Err(e) = ensure_default_server_roles(&state.db, &server_id, created_at).await {
        error!("Ошибка ролей группы {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    match servers::build_server_response(&state.db, record, &owner).await {
        Ok(server) => (StatusCode::CREATED, Json(server)).into_response(),
        Err(e) => {
            error!("Ошибка формирования ответа группы: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{group_is_full, normalize_handle, GROUP_MAX_MEMBERS};
    use crate::{build_app_state, Config};

    /// В группе не больше `GROUP_MAX_MEMBERS` участников; канал и обычный сервер предела не имеют.
    #[tokio::test]
    async fn a_group_is_full_at_the_limit_and_a_channel_never_is() {
        let dir = std::env::temp_dir().join(format!("zali-spaces-test-{}", std::process::id()));
        let state = build_app_state(dir, Config::from_env()).await;
        for (id, kind) in [("grp", "group"), ("chn", "channel")] {
            sqlx::query("INSERT INTO spaces (server_id, kind, post_channel_id) VALUES (?, ?, 'p')")
                .bind(id)
                .bind(kind)
                .execute(&state.db)
                .await
                .unwrap();
            for n in 0..GROUP_MAX_MEMBERS {
                sqlx::query("INSERT INTO server_members (server_id, username, role, joined_at) VALUES (?, ?, 'member', CURRENT_TIMESTAMP)")
                    .bind(id)
                    .bind(format!("user{n}"))
                    .execute(&state.db)
                    .await
                    .unwrap();
            }
        }
        assert!(group_is_full(&state.db, "grp").await, "25 из 25");
        assert!(!group_is_full(&state.db, "chn").await, "у канала предела нет");
        assert!(!group_is_full(&state.db, "нет-такого").await);
        sqlx::query("DELETE FROM server_members WHERE server_id = 'grp' AND username = 'user0'")
            .execute(&state.db)
            .await
            .unwrap();
        assert!(!group_is_full(&state.db, "grp").await, "после выхода есть место");
    }

    #[test]
    fn handles_are_lowercase_latin_four_to_thirty_two() {
        assert_eq!(normalize_handle("@Zali_News"), Some("zali_news".into()));
        assert_eq!(normalize_handle("  news24 "), Some("news24".into()));
        for bad in ["abc", "1news", "_news", "новости", "has space", "dash-ed", "", &"a".repeat(33)] {
            assert_eq!(normalize_handle(bad), None, "{bad}");
        }
    }
}
