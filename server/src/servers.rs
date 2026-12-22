//! Server (guild) CRUD, membership management, invites, and join links.

use crate::{
    channel_allows_action, create_server_role_record, ensure_default_server_roles,
    load_channels_for_server, load_server_role_permissions, load_server_role_record,
    load_visible_channels_for_server, refund_treasury_to_owner, set_server_asset, AppState,
    AuthenticatedUser,
    ChannelPermissionMap, ChannelRecord, ChannelResponse, InvitePayload, JoinInvitePayload,
    JoinServerLinkPayload, ServerInviteRecord, ServerInviteResponse, ServerListResponse,
    ServerMemberPayload, ServerMemberRecord, ServerMemberResponse, ServerPayload, ServerRecord,
    ServerResponse, ServerSettingsPayload,
};
use axum::{extract::Path as AxumPath, http::StatusCode, response::IntoResponse, Json};
use chrono::Utc;
use sqlx::{sqlite::SqlitePool, QueryBuilder, Row, Sqlite};
use std::{collections::HashMap, sync::Arc};
use tokio::fs;
use tracing::error;
use uuid::Uuid;

/// Базовый адрес публичных ссылок (`…/server/<код>`, `…/profile/<имя>`): веб-клиент,
/// который открывает ссылку. Для своего деплоя — `ZALI_PUBLIC_WEB_URL`.
pub(crate) fn public_link_base() -> String {
    std::env::var("ZALI_PUBLIC_WEB_URL")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| v.starts_with("https://") || v.starts_with("http://"))
        .unwrap_or_else(|| "https://msg.zalikus.org".to_string())
}

/// Ссылка на сервер/приглашение: `<base>/server/<token>`.
pub(crate) fn server_link(token: &str) -> String {
    format!("{}/server/{}", public_link_base(), token)
}

/// Публичная ссылка группы или канала: `<base>/c/@<адрес>` (server/src/spaces.rs).
pub(crate) fn channel_link(handle: &str) -> String {
    format!("{}/c/@{}", public_link_base(), handle)
}

/// Публичная ссылка группы: `<base>/g/<адрес>` (у канала — `/c/@<адрес>`).
pub(crate) fn group_link(handle: &str) -> String {
    format!("{}/g/{}", public_link_base(), handle)
}

/// Достаёт токен (id сервера, код приглашения или своя ссылка) из любой формы:
/// `https://…/server/<t>`, `zali://server/<t>`, `zali://invite/<t>`, `server/<t>`, `<t>`.
pub(crate) fn link_token(raw: &str) -> String {
    let mut value = raw.trim();
    if let Some(pos) = value.find(['?', '#']) {
        value = &value[..pos];
    }
    let value = value.trim_end_matches('/');
    for marker in ["/server/", "/invite/", "/c/", "/g/", "zali://server/", "zali://invite/", "zali://c/", "zali://g/"] {
        if let Some(pos) = value.rfind(marker) {
            return value[pos + marker.len()..].trim().to_string();
        }
    }
    for prefix in ["server/", "invite/", "c/", "g/"] {
        if let Some(rest) = value.strip_prefix(prefix) {
            return rest.trim().to_string();
        }
    }
    value.to_string()
}

/// Своя ссылка сервера — только его собственный id: ссылка вида `…/server/<чужой id>`
/// в `join_link` перехватывала бы вступающих по ссылке на другой сервер.
fn join_link_is_foreign(link: &str, server_id: &str) -> bool {
    (link.starts_with("zali://server/") || link.starts_with(&format!("{}/server/", public_link_base())))
        && link != format!("zali://server/{}", server_id)
        && link != server_link(server_id)
}

/// Ссылка, которую видит клиент: стандартная ссылка сервера всегда в актуальном
/// `https://…/server/<id>`; своя (заданная владельцем) отдаётся как есть.
fn display_join_link(stored: String, server_id: &str) -> String {
    if stored == format!("zali://server/{}", server_id)
        || stored.starts_with(&format!("{}/server/", public_link_base()))
            && link_token(&stored) == server_id
    {
        return server_link(server_id);
    }
    stored
}

pub(crate) async fn get_server_accessibility(
    pool: &SqlitePool,
    server_id: &str,
) -> Result<Option<ServerRecord>, sqlx::Error> {
    sqlx::query_as::<_, ServerRecord>(
        "SELECT id, name, description, icon, color, join_link, owner, is_public, created_at FROM servers WHERE id = ? LIMIT 1",
    )
    .bind(server_id)
    .fetch_optional(pool)
    .await
}

pub(crate) async fn build_server_response(
    pool: &SqlitePool,
    server: ServerRecord,
    viewer: &str,
) -> Result<ServerResponse, sqlx::Error> {
    let can_manage = can_manage_server(pool, &server.id, viewer)
        .await
        .unwrap_or(false);
    let channels = if can_manage {
        load_channels_for_server(pool, &server.id).await?
    } else {
        load_visible_channels_for_server(pool, &server.id, viewer).await?
    };
    let my_role = get_server_member_role(pool, &server.id, viewer).await?;
    let member_count = get_server_member_count(pool, &server.id).await.unwrap_or(0);
    let can_invite = can_invite_to_server(pool, &server.id, viewer)
        .await
        .unwrap_or(false);
    let can_move_members = can_manage
        || can_move_voice_members(pool, &server.id, viewer)
            .await
            .unwrap_or(false);
    let join_link = display_join_link(server.join_link.clone(), &server.id);
    let space = crate::spaces::load_space(pool, &server.id).await;
    // Владелец канала не раскрывается подписчикам: посты выходят от имени канала.
    let owner = if !can_manage && server.owner != viewer && matches!(&space, Some(s) if s.kind == "channel") {
        crate::spaces::ANON_SENDER.to_string()
    } else {
        server.owner.clone()
    };
    Ok(ServerResponse {
        id: server.id,
        name: server.name,
        description: server.description,
        icon: server.icon,
        color: crate::util::hex_color_or_default(&server.color),
        join_link,
        owner,
        is_public: server.is_public != 0,
        my_role,
        can_invite,
        can_manage,
        can_move_members,
        member_count,
        created_at: server.created_at,
        online_count: None,
        channels,
        space,
    })
}

pub(crate) async fn build_server_responses_batch(
    pool: &SqlitePool,
    records: Vec<ServerRecord>,
    viewer: &str,
) -> Result<Vec<ServerResponse>, sqlx::Error> {
    if records.is_empty() {
        return Ok(Vec::new());
    }

    let server_ids: Vec<String> = records.iter().map(|server| server.id.clone()).collect();

    let mut member_counts: HashMap<String, i64> = HashMap::new();
    let mut count_builder = QueryBuilder::<Sqlite>::new(
        "SELECT server_id, COUNT(*) AS count FROM server_members WHERE server_id IN (",
    );
    {
        let mut separated = count_builder.separated(", ");
        for id in &server_ids {
            separated.push_bind(id);
        }
    }
    count_builder.push(") GROUP BY server_id");
    for row in count_builder.build().fetch_all(pool).await? {
        let server_id: String = row.get("server_id");
        let count: i64 = row.get("count");
        member_counts.insert(server_id, count);
    }

    let mut viewer_roles: HashMap<String, String> = records
        .iter()
        .filter(|server| server.owner == viewer)
        .map(|server| (server.id.clone(), "owner".to_string()))
        .collect();
    let mut role_builder =
        QueryBuilder::<Sqlite>::new("SELECT server_id, role FROM server_members WHERE username = ");
    role_builder.push_bind(viewer);
    role_builder.push(" AND server_id IN (");
    {
        let mut separated = role_builder.separated(", ");
        for id in &server_ids {
            separated.push_bind(id);
        }
    }
    role_builder.push(")");
    for row in role_builder.build().fetch_all(pool).await? {
        let server_id: String = row.get("server_id");
        let role: String = row.get("role");
        viewer_roles.entry(server_id).or_insert(role);
    }

    let mut channels_by_server: HashMap<String, Vec<ChannelResponse>> = HashMap::new();
    let mut channel_builder = QueryBuilder::<Sqlite>::new(
        "SELECT id, server_id, name, topic, kind, position, created_at FROM channels WHERE server_id IN (",
    );
    {
        let mut separated = channel_builder.separated(", ");
        for id in &server_ids {
            separated.push_bind(id);
        }
    }
    channel_builder.push(") ORDER BY server_id ASC, position ASC, name ASC");
    for channel in channel_builder
        .build_query_as::<ChannelRecord>()
        .fetch_all(pool)
        .await?
    {
        channels_by_server
            .entry(channel.server_id)
            .or_default()
            .push(ChannelResponse {
                id: channel.id,
                name: channel.name,
                topic: channel.topic,
                kind: channel.kind,
                position: channel.position,
            });
    }

    let mut server_permissions: HashMap<String, HashMap<String, (bool, bool, bool)>> =
        HashMap::new();
    // Роли с правом «Приглашения»: (server_id, role_id).
    let mut invite_roles: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();
    // Роли с правом «Переносить участников»: (server_id, role_id).
    let mut move_roles: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();
    let mut server_perm_builder = QueryBuilder::<Sqlite>::new(
        "SELECT server_id, role_id, can_view, can_send, can_manage, can_invite, can_move_members FROM server_roles WHERE server_id IN (",
    );
    {
        let mut separated = server_perm_builder.separated(", ");
        for id in &server_ids {
            separated.push_bind(id);
        }
    }
    server_perm_builder.push(")");
    for row in server_perm_builder.build().fetch_all(pool).await? {
        let server_id: String = row.get("server_id");
        let role_id: String = row.get("role_id");
        let can_view: i64 = row.get("can_view");
        let can_send: i64 = row.get("can_send");
        let can_manage: i64 = row.get("can_manage");
        let can_invite: i64 = row.get("can_invite");
        let can_move_members: i64 = row.get("can_move_members");
        if can_invite != 0 || can_manage != 0 {
            invite_roles.insert((server_id.clone(), role_id.clone()));
        }
        if can_move_members != 0 {
            move_roles.insert((server_id.clone(), role_id.clone()));
        }
        server_permissions
            .entry(server_id)
            .or_default()
            .insert(role_id, (can_view != 0, can_send != 0, can_manage != 0));
    }
    for id in &server_ids {
        let perms = server_permissions.entry(id.clone()).or_default();
        perms
            .entry("admin".to_string())
            .or_insert((true, true, true));
        perms
            .entry("member".to_string())
            .or_insert((true, true, false));
        perms
            .entry("owner".to_string())
            .or_insert((true, true, true));
    }

    let mut channel_permissions: HashMap<String, ChannelPermissionMap> = HashMap::new();
    let mut channel_perm_builder = QueryBuilder::<Sqlite>::new(
        "SELECT c.server_id, cp.channel_id, cp.role, cp.can_view, cp.can_send, cp.can_manage
         FROM channel_permissions cp
         INNER JOIN channels c ON c.id = cp.channel_id
         WHERE c.server_id IN (",
    );
    {
        let mut separated = channel_perm_builder.separated(", ");
        for id in &server_ids {
            separated.push_bind(id);
        }
    }
    channel_perm_builder.push(")");
    for row in channel_perm_builder.build().fetch_all(pool).await? {
        let server_id: String = row.get("server_id");
        let channel_id: String = row.get("channel_id");
        let role: String = row.get("role");
        let can_view: i64 = row.get("can_view");
        let can_send: i64 = row.get("can_send");
        let can_manage: i64 = row.get("can_manage");
        channel_permissions
            .entry(server_id)
            .or_default()
            .entry(channel_id)
            .or_default()
            .insert(role, (can_view != 0, can_send != 0, can_manage != 0));
    }

    let mut spaces = crate::spaces::load_spaces(pool, &server_ids).await;
    let mut responses = Vec::with_capacity(records.len());
    for server in records {
        let server_id = server.id.clone();
        let my_role = viewer_roles.get(&server_id).cloned();
        let can_manage = can_manage_by_role(my_role.as_deref())
            || my_role
                .as_deref()
                .and_then(|role| {
                    server_permissions
                        .get(&server_id)
                        .and_then(|perms| perms.get(role))
                })
                .map(|perms| perms.2)
                .unwrap_or(false);
        let can_invite = server.owner == viewer
            || can_manage
            || my_role
                .as_deref()
                .map(|role| invite_roles.contains(&(server_id.clone(), role.to_string())))
                .unwrap_or(false);
        let can_move_members = server.owner == viewer
            || can_manage
            || my_role
                .as_deref()
                .map(|role| move_roles.contains(&(server_id.clone(), role.to_string())))
                .unwrap_or(false);
        let all_channels = channels_by_server.remove(&server_id).unwrap_or_default();
        let channels =
            if can_manage || server.owner == viewer || (my_role.is_none() && server.is_public != 0)
            {
                all_channels
            } else if let Some(role) = my_role.as_deref() {
                let empty_channel_permissions = HashMap::new();
                let empty_server_permissions = HashMap::new();
                let channel_perm_map = channel_permissions
                    .get(&server_id)
                    .unwrap_or(&empty_channel_permissions);
                let server_perm_map = server_permissions
                    .get(&server_id)
                    .unwrap_or(&empty_server_permissions);
                all_channels
                    .into_iter()
                    .filter(|channel| {
                        channel_allows_action(
                            channel_perm_map,
                            server_perm_map,
                            role,
                            &channel.id,
                            "view",
                        )
                    })
                    .collect()
            } else {
                Vec::new()
            };

        let owner = if !can_manage
            && server.owner != viewer
            && matches!(spaces.get(&server_id), Some(s) if s.kind == "channel")
        {
            crate::spaces::ANON_SENDER.to_string()
        } else {
            server.owner.clone()
        };
        responses.push(ServerResponse {
            id: server_id.clone(),
            name: server.name,
            description: server.description,
            icon: server.icon,
            color: crate::util::hex_color_or_default(&server.color),
            join_link: display_join_link(server.join_link, &server_id),
            owner,
            is_public: server.is_public != 0,
            my_role,
            can_invite,
            can_manage,
            can_move_members,
            member_count: member_counts.get(&server_id).copied().unwrap_or(0),
            created_at: server.created_at,
            online_count: None,
            channels,
            space: spaces.remove(&server_id),
        });
    }

    Ok(responses)
}

pub(crate) fn normalize_server_role(role: Option<&str>) -> Option<String> {
    let value = role.unwrap_or("").trim().to_lowercase();
    match value.as_str() {
        "owner" => Some("owner".to_string()),
        "admin" => Some("admin".to_string()),
        "member" => Some("member".to_string()),
        _ => None,
    }
}

pub(crate) async fn resolve_member_role_input(
    pool: &SqlitePool,
    server_id: &str,
    role: Option<&str>,
) -> Result<String, sqlx::Error> {
    let raw = role.unwrap_or("member").trim();
    if raw.is_empty() {
        return Ok("member".to_string());
    }
    if let Some(normalized) = normalize_server_role(Some(raw)) {
        return Ok(normalized);
    }

    if let Some(custom) = load_server_role_record(pool, server_id, raw).await? {
        return Ok(custom.role_id);
    }

    Err(sqlx::Error::RowNotFound)
}

pub(crate) fn can_manage_by_role(role: Option<&str>) -> bool {
    matches!(role, Some("owner") | Some("admin"))
}

pub(crate) async fn create_server_invite_record(
    pool: &SqlitePool,
    server_id: &str,
    created_by: &str,
    max_uses: i64,
    expires_hours: Option<i64>,
) -> Result<ServerInviteRecord, sqlx::Error> {
    // 64 бита: 32 бита перебирались бы за часы на одном аккаунте. Принимаются и
    // прежние 8-символьные коды — длина нигде не проверяется.
    let code = Uuid::new_v4().simple().to_string()[..16].to_lowercase();
    // Потолок — год: без него огромное значение роняло обработчик
    // (переполнение в chrono::Duration::hours).
    let expires_at = expires_hours
        .filter(|hours| *hours > 0)
        .map(|hours| Utc::now() + chrono::Duration::hours(hours.min(24 * 365)));
    sqlx::query(
        "INSERT INTO server_invites (code, server_id, created_by, max_uses, uses, expires_at, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)",
    )
    .bind(&code)
    .bind(server_id)
    .bind(created_by)
    .bind(max_uses)
    .bind(expires_at)
    .bind(Utc::now())
    .execute(pool)
    .await?;

    Ok(ServerInviteRecord {
        code,
        server_id: server_id.to_string(),
        created_by: created_by.to_string(),
        max_uses,
        uses: 0,
        expires_at,
        created_at: Utc::now(),
    })
}

pub(crate) async fn get_server_member_role(
    pool: &SqlitePool,
    server_id: &str,
    username: &str,
) -> Result<Option<String>, sqlx::Error> {
    if username.trim().is_empty() {
        return Ok(None);
    }

    let server_owner: Option<String> =
        sqlx::query_scalar("SELECT owner FROM servers WHERE id = ? LIMIT 1")
            .bind(server_id)
            .fetch_optional(pool)
            .await?;

    if server_owner.as_deref() == Some(username) {
        return Ok(Some("owner".to_string()));
    }

    sqlx::query_scalar(
        "SELECT role FROM server_members WHERE server_id = ? AND username = ? LIMIT 1",
    )
    .bind(server_id)
    .bind(username)
    .fetch_optional(pool)
    .await
}

pub(crate) async fn get_server_member_count(
    pool: &SqlitePool,
    server_id: &str,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*) FROM server_members WHERE server_id = ?")
        .bind(server_id)
        .fetch_one(pool)
        .await
}

pub(crate) async fn load_server_members(
    pool: &SqlitePool,
    server_id: &str,
) -> Result<Vec<ServerMemberResponse>, sqlx::Error> {
    let rows = sqlx::query_as::<_, ServerMemberRecord>(
        "SELECT server_id, username, role, joined_at
         FROM server_members
         WHERE server_id = ?
         ORDER BY
            CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
            joined_at ASC,
            username ASC",
    )
    .bind(server_id)
    .fetch_all(pool)
    .await?;

    Ok(rows
        .into_iter()
        .map(|row| ServerMemberResponse {
            username: row.username,
            role: row.role,
            joined_at: row.joined_at,
        })
        .collect())
}

pub(crate) async fn get_server_access_context(
    pool: &SqlitePool,
    server_id: &str,
    username: &str,
) -> Result<Option<(ServerRecord, Option<String>)>, sqlx::Error> {
    if let Some(server) = get_server_accessibility(pool, server_id).await? {
        let role = get_server_member_role(pool, server_id, username).await?;
        if server.is_public != 0 || server.owner == username || role.is_some() {
            return Ok(Some((server, role)));
        }
    }

    Ok(None)
}

pub(crate) async fn ensure_server_member(
    pool: &SqlitePool,
    server_id: &str,
    username: &str,
    role: &str,
) -> Result<(), sqlx::Error> {
    let role = normalize_server_role(Some(role)).unwrap_or_else(|| "member".to_string());
    sqlx::query(
        "INSERT INTO server_members (server_id, username, role, joined_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(server_id, username) DO NOTHING",
    )
    .bind(server_id)
    .bind(username)
    .bind(role)
    .bind(Utc::now())
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn upsert_server_member(
    pool: &SqlitePool,
    server_id: &str,
    username: &str,
    role: &str,
) -> Result<(), sqlx::Error> {
    // Кастомная роль приходит сюда уже проверенной (resolve_member_role_input), и
    // нормализация не должна её стирать: раньше любая своя роль молча становилась
    // `member`, то есть назначить её участнику было нельзя вовсе — ни права роли,
    // ни выплата казны «всем с ролью» до участника не доходили.
    let role = match normalize_server_role(Some(role)) {
        Some(builtin) => builtin,
        None if role.trim().is_empty() => "member".to_string(),
        None => role.trim().to_string(),
    };
    sqlx::query(
        "INSERT INTO server_members (server_id, username, role, joined_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(server_id, username) DO UPDATE SET
            role = excluded.role",
    )
    .bind(server_id)
    .bind(username)
    .bind(role)
    .bind(Utc::now())
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn can_manage_server(
    pool: &SqlitePool,
    server_id: &str,
    username: &str,
) -> Result<bool, sqlx::Error> {
    if let Some(server) = get_server_accessibility(pool, server_id).await? {
        if server.owner == username {
            return Ok(true);
        }
        let role = get_server_member_role(pool, server_id, username).await?;
        if can_manage_by_role(role.as_deref()) {
            return Ok(true);
        }
        if let Some(role_id) = role.as_deref() {
            let (_can_view, _can_send, can_manage) =
                load_server_role_permissions(pool, server_id, role_id).await?;
            return Ok(can_manage);
        }
        return Ok(false);
    }

    Ok(false)
}

/// Даёт ли роль «Управление» (встроенные owner/admin или флаг can_manage).
/// Роль даёт «властные» права: «Управление», «Управление ролями» или казну. Всё это
/// назначает, снимает и правит только владелец. Раньше здесь смотрелся один
/// `can_manage`, и админ выдавал кому угодно роль с `can_manage_treasury`.
pub(crate) async fn role_grants_manage(
    pool: &SqlitePool,
    server_id: &str,
    role_id: &str,
) -> Result<bool, sqlx::Error> {
    if can_manage_by_role(Some(role_id)) {
        return Ok(true);
    }
    if let Some(role) = load_server_role_record(pool, server_id, role_id).await? {
        return Ok(role.can_manage != 0 || role.can_manage_roles != 0 || role.can_manage_treasury != 0);
    }
    let (_view, _send, manage) = load_server_role_permissions(pool, server_id, role_id).await?;
    Ok(manage)
}

/// У участника роль с властными правами (`role_grants_manage`) — над ним властен
/// только владелец.
pub(crate) async fn member_is_privileged(
    pool: &SqlitePool,
    server_id: &str,
    username: &str,
) -> Result<bool, sqlx::Error> {
    if can_manage_server(pool, server_id, username).await? {
        return Ok(true);
    }
    match get_server_member_role(pool, server_id, username).await? {
        Some(role) => role_grants_manage(pool, server_id, &role).await,
        None => Ok(false),
    }
}

/// Иерархия менеджеров: над теми, у кого есть «Управление», и над правами,
/// которые его дают, властен только владелец. Раньше любой админ выгонял и
/// понижал других админов и мог выдать «Управление» встроенной роли «Участник».
pub(crate) async fn is_server_owner(
    pool: &SqlitePool,
    server_id: &str,
    username: &str,
) -> Result<bool, sqlx::Error> {
    Ok(get_server_accessibility(pool, server_id)
        .await?
        .map(|server| server.owner == username)
        .unwrap_or(false))
}

/// Можно ли переносить участников между голосовыми каналами сервера: владелец, админ, «Управление»
/// или роль с флагом `can_move_members`.
pub(crate) async fn can_move_voice_members(
    pool: &SqlitePool,
    server_id: &str,
    username: &str,
) -> Result<bool, sqlx::Error> {
    if can_manage_server(pool, server_id, username).await? {
        return Ok(true);
    }
    let Some(role_id) = get_server_member_role(pool, server_id, username).await? else {
        return Ok(false);
    };
    let flag: Option<i64> = sqlx::query_scalar(
        "SELECT can_move_members FROM server_roles WHERE server_id = ? AND role_id = ? LIMIT 1",
    )
    .bind(server_id)
    .bind(&role_id)
    .fetch_optional(pool)
    .await?;
    Ok(flag.unwrap_or(0) != 0)
}

/// Право «Приглашения»: владелец, админ, любая роль с «Управлением» и любая
/// роль с флагом `can_invite` (у встроенного «Участника» он включён по умолчанию).
pub(crate) async fn can_invite_to_server(
    pool: &SqlitePool,
    server_id: &str,
    username: &str,
) -> Result<bool, sqlx::Error> {
    if can_manage_server(pool, server_id, username).await? {
        return Ok(true);
    }
    let Some(role) = get_server_member_role(pool, server_id, username).await? else {
        return Ok(false);
    };
    let flag: Option<i64> = sqlx::query_scalar(
        "SELECT can_invite FROM server_roles WHERE server_id = ? AND role_id = ? LIMIT 1",
    )
    .bind(server_id)
    .bind(role)
    .fetch_optional(pool)
    .await?;
    Ok(flag.unwrap_or(0) != 0)
}

pub(crate) async fn get_servers(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
) -> impl IntoResponse {
    match sqlx::query_as::<_, ServerRecord>(
        "SELECT id, name, description, icon, color, join_link, owner, is_public, created_at
         FROM servers
         WHERE owner = ?
            OR EXISTS (
                SELECT 1 FROM server_members
                WHERE server_members.server_id = servers.id
                  AND server_members.username = ?
            )
         ORDER BY created_at ASC, name ASC",
    )
    .bind(&auth_user)
    .bind(&auth_user)
    .fetch_all(&state.db)
    .await
    {
        Ok(records) => {
            let servers = match build_server_responses_batch(&state.db, records, &auth_user).await {
                Ok(servers) => servers,
                Err(e) => {
                    error!("Ошибка сборки серверов: {}", e);
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            };
            Json(ServerListResponse { servers }).into_response()
        }
        Err(e) => {
            error!("Ошибка получения списка серверов: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn get_public_servers(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
) -> impl IntoResponse {
    match sqlx::query_as::<_, ServerRecord>(
        "SELECT id, name, description, icon, color, join_link, owner, is_public, created_at
         FROM servers
         WHERE is_public = 1
           AND owner != ?
           AND NOT EXISTS (SELECT 1 FROM spaces WHERE spaces.server_id = servers.id)
           AND NOT EXISTS (
               SELECT 1 FROM server_members
               WHERE server_members.server_id = servers.id
                 AND server_members.username = ?
           )
         ORDER BY created_at ASC, name ASC",
    )
    .bind(&auth_user)
    .bind(&auth_user)
    .fetch_all(&state.db)
    .await
    {
        Ok(records) => {
            let mut servers = match build_server_responses_batch(&state.db, records, &auth_user).await {
                Ok(servers) => servers,
                Err(e) => {
                    error!("Ошибка сборки публичных серверов: {}", e);
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            };
            // Плитка каталога показывает «N в сети»: участники с живым сокетом.
            // Ошибка подсчёта не роняет каталог — поле просто не приходит.
            if let Ok(online) = count_online_members(&state, &servers).await {
                for server in &mut servers {
                    server.online_count = Some(online.get(&server.id).copied().unwrap_or(0));
                }
            }
            // Крупные сообщества — первыми; при равенстве — по имени.
            servers.sort_by(|a, b| {
                b.member_count
                    .cmp(&a.member_count)
                    .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            });
            Json(ServerListResponse { servers }).into_response()
        }
        Err(e) => {
            error!("Ошибка получения публичных серверов: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Сколько участников каждого сервера сейчас подключено (есть запись в
/// `push_presence` — она живёт ровно столько, сколько открыт WebSocket).
async fn count_online_members(
    state: &AppState,
    servers: &[ServerResponse],
) -> Result<HashMap<String, i64>, sqlx::Error> {
    let mut counts: HashMap<String, i64> = HashMap::new();
    if servers.is_empty() {
        return Ok(counts);
    }
    let online: std::collections::HashSet<String> = state
        .push_presence
        .iter()
        .map(|entry| entry.value().username.to_lowercase())
        .collect();
    if online.is_empty() {
        return Ok(counts);
    }
    let mut builder = QueryBuilder::<Sqlite>::new(
        "SELECT server_id, username FROM server_members WHERE server_id IN (",
    );
    {
        let mut separated = builder.separated(", ");
        for server in servers {
            separated.push_bind(&server.id);
        }
    }
    builder.push(")");
    for row in builder.build().fetch_all(&state.db).await? {
        let username: String = row.get("username");
        if online.contains(&username.to_lowercase()) {
            let server_id: String = row.get("server_id");
            *counts.entry(server_id).or_insert(0) += 1;
        }
    }
    Ok(counts)
}

pub(crate) async fn create_server(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(owner): AuthenticatedUser,
    Json(payload): Json<ServerPayload>,
) -> impl IntoResponse {
    let ServerPayload {
        name,
        description,
        icon,
        color,
        join_link,
        is_public,
        avatar_data_url,
        banner_data_url,
        roles,
    } = payload;

    let name = name.trim();
    if name.is_empty() {
        return (StatusCode::BAD_REQUEST, "Имя сервера не может быть пустым").into_response();
    }

    const MAX_SERVERS_PER_USER: i64 = 25;
    let owned_count =
        match sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM servers WHERE owner = ?")
            .bind(&owner)
            .fetch_one(&state.db)
            .await
        {
            Ok(count) => count,
            Err(e) => {
                error!("Ошибка подсчета серверов владельца {}: {}", owner, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        };
    if owned_count >= MAX_SERVERS_PER_USER {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            "Превышен лимит серверов на аккаунт",
        )
            .into_response();
    }

    let server_id = Uuid::new_v4().to_string();

    if let Some(ref link) = join_link {
        let link = link.trim();
        if link.len() > 128 {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({"error": "join_link слишком длинный"})),
            )
                .into_response();
        }
        let foreign = join_link_is_foreign(link, &server_id);
        if foreign {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({"error": "Недопустимый формат join_link"})),
            )
                .into_response();
        }
    }

    let server = ServerRecord {
        id: server_id.clone(),
        name: name.to_string(),
        description: description.unwrap_or_default(),
        icon: icon.unwrap_or_else(|| name.chars().next().unwrap_or('S').to_string()),
        color: crate::util::hex_color_or_default(color.as_deref().unwrap_or("")),
        join_link: join_link
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| server_link(&server_id)),
        owner: owner.clone(),
        is_public: if is_public.unwrap_or(true) { 1 } else { 0 },
        created_at: Utc::now(),
    };

    match sqlx::query(
        "INSERT INTO servers (id, name, description, icon, color, join_link, owner, is_public, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&server.id)
    .bind(&server.name)
    .bind(&server.description)
    .bind(&server.icon)
    .bind(&server.color)
    .bind(&server.join_link)
    .bind(&server.owner)
    .bind(server.is_public)
    .bind(server.created_at)
    .execute(&state.db)
    .await
    {
        Ok(_) => {
            if let Err(e) = ensure_server_member(&state.db, &server.id, &owner, "owner").await {
                error!("Ошибка добавления владельца сервера {}: {}", server.id, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            if let Err(e) = ensure_default_server_roles(&state.db, &server.id, server.created_at).await {
                error!("Ошибка создания ролей сервера {}: {}", server.id, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            if let Some(custom_roles) = roles.as_ref() {
                for role in custom_roles {
                    if role.name.trim().is_empty() {
                        return (StatusCode::BAD_REQUEST, "Имя роли не может быть пустым").into_response();
                    }
                    if let Err(e) = create_server_role_record(&state.db, &server.id, role).await {
                        error!("Ошибка создания пользовательской роли сервера {}: {}", server.id, e);
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    }
                }
            }
            if let Some(avatar_data_url) = avatar_data_url.as_deref() {
                let _ = set_server_asset(&state.db, &state.data_dir, &server.id, "avatar", avatar_data_url).await;
            }
            if let Some(banner_data_url) = banner_data_url.as_deref() {
                let _ = set_server_asset(&state.db, &state.data_dir, &server.id, "banner", banner_data_url).await;
            }

            let default_channels = [
                ("general", "Общий чат", 0),
                ("announcements", "Объявления", 1),
            ];
            for (channel_key, channel_name, position) in default_channels {
                let channel_id = format!("{}-{}", server.id, channel_key);
                let _ = sqlx::query(
                    "INSERT INTO channels (id, server_id, name, topic, kind, position, created_at)
                     VALUES (?, ?, ?, ?, 'text', ?, ?)",
                )
                .bind(&channel_id)
                .bind(&server.id)
                .bind(channel_name)
                .bind("")
                .bind(position)
                .bind(Utc::now())
                .execute(&state.db)
                .await;
            }

            match build_server_response(&state.db, server, &owner).await {
                Ok(server) => (StatusCode::CREATED, Json(server)).into_response(),
                Err(e) => {
                    error!("Ошибка формирования ответа сервера: {}", e);
                    StatusCode::INTERNAL_SERVER_ERROR.into_response()
                }
            }
        }
        Err(e) => {
            error!("Ошибка создания сервера: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn update_server(
    AxumPath(server_id): AxumPath<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    Json(payload): Json<ServerSettingsPayload>,
) -> impl IntoResponse {
    let server = match get_server_accessibility(&state.db, &server_id).await {
        Ok(Some(server)) => server,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            error!("Ошибка поиска сервера {}: {}", server_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    if !can_manage_server(&state.db, &server_id, &auth_user)
        .await
        .unwrap_or(false)
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let next_name = payload
        .name
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .unwrap_or(server.name);
    let next_description = payload
        .description
        .unwrap_or(server.description)
        .trim()
        .to_string();
    let next_icon = payload
        .icon
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .unwrap_or(server.icon);
    let next_color = payload
        .color
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(crate::util::hex_color_or_default)
        .unwrap_or_else(|| crate::util::hex_color_or_default(&server.color));
    let next_join_link = payload
        .join_link
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .unwrap_or(server.join_link);
    // Проверяется только присланное: уже сохранённое значение не должно
    // блокировать правку остальных настроек.
    let link_rejected = payload
        .join_link
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map_or(false, |link| link.len() > 128 || join_link_is_foreign(link, &server_id));
    if link_rejected {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "Недопустимый формат join_link"})),
        )
            .into_response();
    }
    let next_public = if let Some(is_public) = payload.is_public {
        if is_public {
            1
        } else {
            0
        }
    } else {
        server.is_public
    };
    // Открыть приватный сервер всем — решение владельца, а не любого с «Управлением»:
    // публичный сервер виден в каталоге, его каналы читает кто угодно (аудит 2026-11-19).
    if next_public != server.is_public && server.owner != auth_user {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"error": "Сделать сервер публичным или закрыть его может только владелец"})),
        )
            .into_response();
    }

    if let Err(e) = sqlx::query(
        "UPDATE servers
         SET name = ?, description = ?, icon = ?, color = ?, join_link = ?, is_public = ?
         WHERE id = ?",
    )
    .bind(&next_name)
    .bind(&next_description)
    .bind(&next_icon)
    .bind(&next_color)
    .bind(&next_join_link)
    .bind(next_public)
    .bind(&server_id)
    .execute(&state.db)
    .await
    {
        error!("Ошибка обновления сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    if let Some(avatar_data_url) = payload.avatar_data_url.as_deref() {
        if let Err(e) = set_server_asset(
            &state.db,
            &state.data_dir,
            &server_id,
            "avatar",
            avatar_data_url,
        )
        .await
        {
            error!("Ошибка обновления аватара сервера {}: {}", server_id, e);
        }
    }
    if let Some(banner_data_url) = payload.banner_data_url.as_deref() {
        if let Err(e) = set_server_asset(
            &state.db,
            &state.data_dir,
            &server_id,
            "banner",
            banner_data_url,
        )
        .await
        {
            error!("Ошибка обновления баннера сервера {}: {}", server_id, e);
        }
    }

    crate::realtime::broadcast_server_structure(&state, &server_id).await;
    match get_server_accessibility(&state.db, &server_id).await {
        Ok(Some(updated)) => match build_server_response(&state.db, updated, &auth_user).await {
            Ok(server) => Json(server).into_response(),
            Err(e) => {
                error!("Ошибка формирования ответа сервера {}: {}", server_id, e);
                StatusCode::INTERNAL_SERVER_ERROR.into_response()
            }
        },
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            error!("Ошибка перечитывания сервера {}: {}", server_id, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn get_server_members(
    AxumPath(server_id): AxumPath<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
) -> impl IntoResponse {
    // Any current member (not just owner/admin) may list fellow members — the
    // channel key-envelope fan-out (resolveConversationCryptoKey → publishConversationKeyToServerMembers
    // in interface.js) needs this to know who to encrypt the channel key for, and
    // usernames are already visible to every member via the channel itself.
    match get_server_access_context(&state.db, &server_id, &auth_user).await {
        Ok(Some((_, role))) if role.is_some() => {}
        Ok(Some((server, _))) if server.owner == auth_user => {}
        _ => return StatusCode::FORBIDDEN.into_response(),
    }

    crate::revalidate_server_voice(&state, &server_id).await;
    let hide_staff = crate::spaces::is_channel_space(&state.db, &server_id).await
        && !can_manage_server(&state.db, &server_id, &auth_user)
            .await
            .unwrap_or(false);
    match load_server_members(&state.db, &server_id).await {
        Ok(mut members) => {
            if hide_staff {
                // Подписчик видит всех участников «обычными»: кто администратор канала, по списку не узнать
                // (сам список нужен — по нему раздаются ключи канала). Порядок — по имени, а не по роли.
                for member in members.iter_mut() {
                    if member.username != auth_user {
                        member.role = "member".to_string();
                    }
                }
                members.sort_by(|a, b| a.username.cmp(&b.username));
            }
            Json(serde_json::json!({ "members": members })).into_response()
        }
        Err(e) => {
            error!("Ошибка загрузки участников сервера {}: {}", server_id, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn update_server_member(
    AxumPath((server_id, username)): AxumPath<(String, String)>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    Json(payload): Json<ServerMemberPayload>,
) -> impl IntoResponse {
    if !can_manage_server(&state.db, &server_id, &auth_user)
        .await
        .unwrap_or(false)
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let server = match get_server_accessibility(&state.db, &server_id).await {
        Ok(Some(server)) => server,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            error!("Ошибка поиска сервера {}: {}", server_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let target = username.trim();
    if target.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            "Имя участника не может быть пустым",
        )
            .into_response();
    }
    if target == server.owner {
        return (StatusCode::BAD_REQUEST, "Роль владельца изменить нельзя").into_response();
    }

    let role = match resolve_member_role_input(&state.db, &server_id, payload.role.as_deref()).await
    {
        Ok(role) => role,
        Err(_) => return (StatusCode::BAD_REQUEST, "Неизвестная роль").into_response(),
    };
    if role == "owner" {
        return (StatusCode::BAD_REQUEST, "Нельзя назначить роль владельца").into_response();
    }
    // Менять роль можно только тем, кто уже в сервере: раньше этот PATCH добавлял
    // в приватный сервер любого пользователя (и несуществующего) без приглашения.
    match get_server_member_role(&state.db, &server_id, target).await {
        Ok(Some(_)) => {}
        Ok(None) => return (StatusCode::NOT_FOUND, "Такого участника в сервере нет").into_response(),
        Err(e) => {
            error!("Ошибка чтения участника {} сервера {}: {}", target, server_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    if server.owner != auth_user {
        let target_manages = member_is_privileged(&state.db, &server_id, target).await.unwrap_or(true);
        let role_manages = role_grants_manage(&state.db, &server_id, &role).await.unwrap_or(true);
        if target_manages || role_manages {
            return (
                StatusCode::FORBIDDEN,
                "Назначать и снимать «Управление» может только владелец",
            )
                .into_response();
        }
    }
    if let Err(e) = upsert_server_member(&state.db, &server_id, target, &role).await {
        error!(
            "Ошибка обновления роли участника {} в сервере {}: {}",
            target, server_id, e
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    crate::revalidate_server_voice(&state, &server_id).await;
    crate::realtime::broadcast_server_membership(&state, &server_id, target).await;
    match load_server_members(&state.db, &server_id).await {
        Ok(members) => Json(serde_json::json!({ "members": members })).into_response(),
        Err(e) => {
            error!(
                "Ошибка перечитывания участников сервера {}: {}",
                server_id, e
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn delete_server_member(
    AxumPath((server_id, username)): AxumPath<(String, String)>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
) -> impl IntoResponse {
    if !can_manage_server(&state.db, &server_id, &auth_user)
        .await
        .unwrap_or(false)
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let server = match get_server_accessibility(&state.db, &server_id).await {
        Ok(Some(server)) => server,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            error!("Ошибка поиска сервера {}: {}", server_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let target = username.trim();
    if target.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            "Имя участника не может быть пустым",
        )
            .into_response();
    }
    if target == server.owner {
        return (StatusCode::BAD_REQUEST, "Владельца нельзя удалить").into_response();
    }
    if server.owner != auth_user
        && member_is_privileged(&state.db, &server_id, target).await.unwrap_or(true)
    {
        return (
            StatusCode::FORBIDDEN,
            "Участника с «Управлением» может удалить только владелец",
        )
            .into_response();
    }

    if let Err(e) = sqlx::query("DELETE FROM server_members WHERE server_id = ? AND username = ?")
        .bind(&server_id)
        .bind(target)
        .execute(&state.db)
        .await
    {
        error!(
            "Ошибка удаления участника {} из сервера {}: {}",
            target, server_id, e
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    crate::revalidate_server_voice(&state, &server_id).await;
    crate::realtime::broadcast_server_membership(&state, &server_id, target).await;
    match load_server_members(&state.db, &server_id).await {
        Ok(members) => Json(serde_json::json!({ "members": members })).into_response(),
        Err(e) => {
            error!(
                "Ошибка перечитывания участников сервера {}: {}",
                server_id, e
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Участник сам выходит с сервера. Владелец не может выйти: его сервер
/// удаляется целиком, передачи владения в API пока нет.
pub(crate) async fn leave_server(
    AxumPath(server_id): AxumPath<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
) -> impl IntoResponse {
    let server = match get_server_accessibility(&state.db, &server_id).await {
        Ok(Some(server)) => server,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            error!("Ошибка поиска сервера {}: {}", server_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    if auth_user == server.owner {
        return (
            StatusCode::BAD_REQUEST,
            "Владелец не может покинуть сервер",
        )
            .into_response();
    }

    match get_server_member_role(&state.db, &server_id, &auth_user).await {
        Ok(Some(_)) => {}
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            error!("Ошибка проверки участника сервера {}: {}", server_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    if let Err(e) = sqlx::query("DELETE FROM server_members WHERE server_id = ? AND username = ?")
        .bind(&server_id)
        .bind(&auth_user)
        .execute(&state.db)
        .await
    {
        error!(
            "Ошибка выхода {} из сервера {}: {}",
            auth_user, server_id, e
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    crate::revalidate_server_voice(&state, &server_id).await;
    crate::realtime::broadcast_server_membership(&state, &server_id, &auth_user).await;
    StatusCode::NO_CONTENT.into_response()
}

pub(crate) async fn delete_server(
    AxumPath(server_id): AxumPath<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
) -> impl IntoResponse {
    let server = match get_server_accessibility(&state.db, &server_id).await {
        Ok(Some(server)) => server,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            error!("Ошибка поиска сервера {}: {}", server_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    if server.owner != auth_user {
        return StatusCode::FORBIDDEN.into_response();
    }
    // После удаления участников спросить уже не у кого.
    let audience = crate::realtime::server_audience(&state, &server_id).await;

    let filenames = match sqlx::query_scalar::<_, String>(
        "SELECT filename
         FROM messages
         WHERE server_id = ?",
    )
    .bind(&server_id)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            error!(
                "Ошибка загрузки сообщений сервера {} перед удалением: {}",
                server_id, e
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            error!(
                "Ошибка начала транзакции удаления сервера {}: {}",
                server_id, e
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    if let Err(e) = sqlx::query(
        "DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE server_id = ?)",
    )
    .bind(&server_id)
    .execute(&mut *tx)
    .await
    {
        let _ = tx.rollback().await;
        error!("Ошибка удаления реакций сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if let Err(e) = sqlx::query("DELETE FROM messages WHERE server_id = ?")
        .bind(&server_id)
        .execute(&mut *tx)
        .await
    {
        let _ = tx.rollback().await;
        error!("Ошибка удаления сообщений сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    // Куки общего браузера сообщества не должны пережить само сообщество.
    if let Err(e) = sqlx::query("DELETE FROM server_browser_profiles WHERE server_id = ?")
        .bind(&server_id)
        .execute(&mut *tx)
        .await
    {
        let _ = tx.rollback().await;
        error!("Ошибка удаления профиля браузера сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    // Казна не сгорает вместе с сервером: остаток уходит владельцу в этой же
    // транзакции (treasury.rs), иначе монеты выпали бы из эмиссии навсегда.
    if let Err(e) = refund_treasury_to_owner(&mut *tx, &server_id, &server.name, &server.owner).await {
        let _ = tx.rollback().await;
        error!("Ошибка возврата казны сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if let Err(e) = sqlx::query(
        "DELETE FROM channel_permissions WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?)",
    )
    .bind(&server_id)
    .execute(&mut *tx)
    .await
    {
        let _ = tx.rollback().await;
        error!(
            "Ошибка удаления прав каналов сервера {}: {}",
            server_id, e
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if let Err(e) = sqlx::query("DELETE FROM server_members WHERE server_id = ?")
        .bind(&server_id)
        .execute(&mut *tx)
        .await
    {
        let _ = tx.rollback().await;
        error!("Ошибка удаления участников сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if let Err(e) = sqlx::query("DELETE FROM server_invites WHERE server_id = ?")
        .bind(&server_id)
        .execute(&mut *tx)
        .await
    {
        let _ = tx.rollback().await;
        error!("Ошибка удаления инвайтов сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if let Err(e) = sqlx::query("DELETE FROM server_roles WHERE server_id = ?")
        .bind(&server_id)
        .execute(&mut *tx)
        .await
    {
        let _ = tx.rollback().await;
        error!("Ошибка удаления ролей сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if let Err(e) = sqlx::query("DELETE FROM channels WHERE server_id = ?")
        .bind(&server_id)
        .execute(&mut *tx)
        .await
    {
        let _ = tx.rollback().await;
        error!("Ошибка удаления каналов сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    // Вместе с группой или каналом освобождается и публичный адрес (уникальный индекс spaces.handle).
    if let Err(e) = sqlx::query("DELETE FROM spaces WHERE server_id = ?")
        .bind(&server_id)
        .execute(&mut *tx)
        .await
    {
        let _ = tx.rollback().await;
        error!("Ошибка удаления группы {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if let Err(e) = sqlx::query("DELETE FROM servers WHERE id = ?")
        .bind(&server_id)
        .execute(&mut *tx)
        .await
    {
        let _ = tx.rollback().await;
        error!("Ошибка удаления сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    if let Err(e) = tx.commit().await {
        error!("Ошибка фиксации удаления сервера {}: {}", server_id, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    crate::revalidate_server_voice(&state, &server_id).await;
    crate::realtime::send_server_structure(&state, &server_id, &audience).await;
    // Delete files only after DB transaction committed successfully
    for filename in &filenames {
        let path = state.uploads_dir.join(filename);
        let _ = fs::remove_file(&path).await;
    }

    StatusCode::NO_CONTENT.into_response()
}

pub(crate) async fn get_server_invites(
    AxumPath(server_id): AxumPath<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
) -> impl IntoResponse {
    if !can_manage_server(&state.db, &server_id, &auth_user)
        .await
        .unwrap_or(false)
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let rows = match sqlx::query_as::<_, ServerInviteRecord>(
        "SELECT code, server_id, created_by, max_uses, uses, expires_at, created_at
         FROM server_invites
         WHERE server_id = ?
         ORDER BY created_at DESC",
    )
    .bind(&server_id)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            error!("Ошибка загрузки инвайтов сервера {}: {}", server_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let invites: Vec<ServerInviteResponse> = rows
        .into_iter()
        .map(|row| ServerInviteResponse {
            url: server_link(&row.code),
            serverId: row.server_id,
            createdBy: row.created_by,
            code: row.code,
            maxUses: row.max_uses,
            uses: row.uses,
            expiresAt: row.expires_at,
            createdAt: row.created_at,
        })
        .collect();
    Json(serde_json::json!({ "invites": invites })).into_response()
}

pub(crate) async fn create_server_invite(
    AxumPath(server_id): AxumPath<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    Json(payload): Json<InvitePayload>,
) -> impl IntoResponse {
    if !can_invite_to_server(&state.db, &server_id, &auth_user)
        .await
        .unwrap_or(false)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let max_uses = payload.max_uses.unwrap_or(0).max(0);
    match create_server_invite_record(
        &state.db,
        &server_id,
        &auth_user,
        max_uses,
        payload.expires_hours,
    )
    .await
    {
        Ok(invite) => Json(ServerInviteResponse {
            url: server_link(&invite.code),
            serverId: invite.server_id,
            createdBy: invite.created_by,
            code: invite.code,
            maxUses: invite.max_uses,
            uses: invite.uses,
            expiresAt: invite.expires_at,
            createdAt: invite.created_at,
        })
        .into_response(),
        Err(e) => {
            error!("Ошибка создания инвайта для сервера {}: {}", server_id, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Счётчик неудачных вступлений по коду/ссылке на пользователя: перебор кодов
/// приглашений упирается в него, а не в скорость сети. Окно и порог — те же, что
/// у входа (`RATE_LIMIT_*`).
///
/// Попытка резервирует место в бюджете ДО запроса к БД и возвращает его только при
/// успешном вступлении: раньше промах записывался после await, и параллельные
/// запросы проходили проверку все разом (аудит 2026-11-18).
fn invite_attempt_reserve(state: &AppState, username: &str) -> Option<std::time::Instant> {
    let window = std::time::Duration::from_secs(state.config.rate_limit_window_secs);
    let now = std::time::Instant::now();
    let mut attempts = state
        .login_attempts
        .entry(format!("invite-miss:{}", username.to_lowercase()))
        .or_default();
    attempts.retain(|t| now.duration_since(*t) < window);
    if attempts.len() >= state.config.rate_limit_max_attempts {
        return None;
    }
    attempts.push_back(now);
    Some(now)
}

fn invite_attempt_release(state: &AppState, username: &str, reserved: std::time::Instant) {
    if let Some(mut attempts) = state.login_attempts.get_mut(&format!("invite-miss:{}", username.to_lowercase())) {
        if let Some(pos) = attempts.iter().rposition(|t| *t == reserved) {
            attempts.remove(pos);
        }
    }
}

pub(crate) async fn join_server_invite(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    Json(payload): Json<JoinInvitePayload>,
) -> impl IntoResponse {
    let code = payload.code.trim();
    if code.is_empty() {
        return (StatusCode::BAD_REQUEST, "Код приглашения обязателен").into_response();
    }
    let Some(attempt) = invite_attempt_reserve(&state, &auth_user) else {
        return (StatusCode::TOO_MANY_REQUESTS, "Слишком много неверных кодов. Повторите через минуту.").into_response();
    };

    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            error!(
                "Ошибка начала транзакции при join_server_invite {}: {}",
                code, e
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let invite = match sqlx::query_as::<_, ServerInviteRecord>(
        "SELECT code, server_id, created_by, max_uses, uses, expires_at, created_at
         FROM server_invites WHERE code = ? LIMIT 1",
    )
    .bind(code)
    .fetch_optional(&mut *tx)
    .await
    {
        Ok(Some(invite)) => invite,
        Ok(None) => {
            let _ = tx.rollback().await;
            return StatusCode::NOT_FOUND.into_response();
        }
        Err(e) => {
            let _ = tx.rollback().await;
            error!("Ошибка поиска инвайта {}: {}", code, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    if let Some(expires_at) = invite.expires_at {
        if expires_at < Utc::now() {
            let _ = tx.rollback().await;
            return (StatusCode::GONE, "Срок действия инвайта истёк").into_response();
        }
    }

    // Инвайт живёт, пока его автор может приглашать: раньше выгнанный участник
    // (бана нет) возвращался по собственному бессрочному инвайту.
    // И пока на авторе нет мер модерации: приостановленный или ограниченный не может
    // создавать инвайты, значит и старые его коды не должны впускать (аудит 2026-11-19).
    if crate::moderation::has_active_restriction(&state, &invite.created_by)
        || !can_invite_to_server(&state.db, &invite.server_id, &invite.created_by)
            .await
            .unwrap_or(false)
    {
        let _ = tx.rollback().await;
        return (StatusCode::GONE, "Инвайт больше не действует").into_response();
    }

    // Уже участник: приглашение не расходуется (ссылки кликают и те, кто уже внутри).
    match sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM server_members WHERE server_id = ? AND username = ?",
    )
    .bind(&invite.server_id)
    .bind(&auth_user)
    .fetch_one(&mut *tx)
    .await
    {
        Ok(0) => {}
        Ok(_) => {
            let _ = tx.rollback().await;
            invite_attempt_release(&state, &auth_user, attempt);
            return Json(serde_json::json!({ "serverId": invite.server_id, "joined": true }))
                .into_response();
        }
        Err(e) => {
            let _ = tx.rollback().await;
            error!("Ошибка проверки членства по инвайту {}: {}", code, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    if crate::spaces::group_is_full(&state.db, &invite.server_id).await {
        let _ = tx.rollback().await;
        return (StatusCode::CONFLICT, crate::spaces::GROUP_FULL_MESSAGE).into_response();
    }

    let updated = match sqlx::query(
        "UPDATE server_invites
         SET uses = uses + 1
         WHERE code = ?
           AND (max_uses = 0 OR uses < max_uses)",
    )
    .bind(code)
    .execute(&mut *tx)
    .await
    {
        Ok(result) => result.rows_affected(),
        Err(e) => {
            let _ = tx.rollback().await;
            error!("Ошибка увеличения использования инвайта {}: {}", code, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    if updated == 0 {
        let _ = tx.rollback().await;
        return (StatusCode::GONE, "Инвайт уже использован").into_response();
    }

    if let Err(e) = sqlx::query(
        "INSERT INTO server_members (server_id, username, role, joined_at)
         VALUES (?, ?, ?, ?)
         -- Уже участник (в т. ч. админ или со своей ролью) входит по инвайту
         -- как есть: раньше это молча понижало его до `member`.
         ON CONFLICT(server_id, username) DO NOTHING",
    )
    .bind(&invite.server_id)
    .bind(&auth_user)
    .bind("member")
    .bind(Utc::now())
    .execute(&mut *tx)
    .await
    {
        let _ = tx.rollback().await;
        error!(
            "Ошибка добавления пользователя {} по инвайту {}: {}",
            auth_user, code, e
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    if let Err(e) = tx.commit().await {
        error!("Ошибка фиксации join_server_invite {}: {}", code, e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    invite_attempt_release(&state, &auth_user, attempt);
    crate::realtime::broadcast_server_membership(&state, &invite.server_id, &auth_user).await;
    Json(serde_json::json!({ "serverId": invite.server_id, "joined": true })).into_response()
}

pub(crate) async fn join_server_link(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    Json(payload): Json<JoinServerLinkPayload>,
) -> impl IntoResponse {
    let raw = payload.link.trim();
    if raw.is_empty() {
        return (StatusCode::BAD_REQUEST, "Ссылка сервера обязательна").into_response();
    }

    // Ссылка приходит в любом виде (`https://…/server/<id>`, `zali://server/<id>`,
    // свой код): сверяем и с сохранённой ссылкой как есть, и по id из неё.
    let Some(attempt) = invite_attempt_reserve(&state, &auth_user) else {
        return (StatusCode::TOO_MANY_REQUESTS, "Слишком много неверных ссылок. Повторите через минуту.").into_response();
    };
    let token = link_token(raw).trim_start_matches('@').to_string();
    // Ищем только среди публичных: приватный сервер по ссылке не находится вовсе, и
    // ответ «приватный» больше не выдаёт, что такой id или своя ссылка существуют.
    // Сначала по сохранённой ссылке, потом по id — двумя запросами, без `OR`.
    const SELECT_PUBLIC: &str = "SELECT id, name, description, icon, color, join_link, owner, is_public, created_at
         FROM servers WHERE is_public = 1 AND ";
    let by_id = sqlx::query_as::<_, ServerRecord>(&format!("{SELECT_PUBLIC}id = ? LIMIT 1"))
        .bind(&token)
        .fetch_optional(&state.db)
        .await;
    let lookup = match by_id {
        Ok(None) => {
            sqlx::query_as::<_, ServerRecord>(&format!("{SELECT_PUBLIC}join_link IN (?, ?, ?, ?, ?) LIMIT 1"))
                .bind(raw)
                .bind(format!("zali://server/{}", token))
                .bind(server_link(&token))
                .bind(channel_link(&token))
                .bind(group_link(&token))
                .fetch_optional(&state.db)
                .await
        }
        other => other,
    };
    let server = match lookup {
        Ok(Some(server)) if server.is_public != 0 => server,
        Ok(_) => return StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            error!("Ошибка поиска сервера по ссылке {}: {}", raw, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let already_in = get_server_member_role(&state.db, &server.id, &auth_user)
        .await
        .ok()
        .flatten()
        .is_some();
    if !already_in && crate::spaces::group_is_full(&state.db, &server.id).await {
        invite_attempt_release(&state, &auth_user, attempt);
        return (StatusCode::CONFLICT, crate::spaces::GROUP_FULL_MESSAGE).into_response();
    }

    if let Err(e) = ensure_server_member(&state.db, &server.id, &auth_user, "member").await {
        error!(
            "Ошибка добавления пользователя {} по ссылке сервера {}: {}",
            auth_user, server.id, e
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    invite_attempt_release(&state, &auth_user, attempt);
    if !already_in {
        crate::realtime::broadcast_server_membership(&state, &server.id, &auth_user).await;
    }
    Json(serde_json::json!({ "serverId": server.id, "joined": true })).into_response()
}
