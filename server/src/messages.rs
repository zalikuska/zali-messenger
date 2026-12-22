//! Message upload/download/delete, reactions, history pagination, and
//! fan-out delivery to DM/server recipients.

use crate::{
    can_access_channel, can_manage_by_role, conversation_scope_for, dm_conversation_scope,
    fallback_role_permissions, get_server_access_context, get_server_accessibility,
    get_server_member_role, hash_archive_on_disk, history_access_matches,
    last_payload_for_message, load_channel_permissions, push_history_access_predicate,
    record_message_event, record_message_event_best_effort, resolve_history_access,
    role_permissions_for_view, send_payload_to_user, send_push, send_push_routed, server_conversation_scope,
    AppState, AuthenticatedUser, ChainEvent, Message, MessagePageQuery, MessageResponse,
    PayloadDigest, ReactionPayload, ReactionSummary, ServerRecord,
};
use axum::{
    body::Body,
    extract::{Multipart, Path as AxumPath, Query},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::IntoResponse,
    Json,
};
use chrono::Utc;
use sqlx::{QueryBuilder, Row, Sqlite};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
};
use tokio::{fs, io::AsyncWriteExt};
use tokio_util::io::ReaderStream;
use tracing::{debug, error, info, warn};
use uuid::Uuid;

/// Разных реакций одного человека на одно сообщение (аудит 2026-11-19).
const MAX_REACTIONS_PER_REACTOR: i64 = 20;
/// Глубже этого история листается не offset-ом (аудит 2026-11-19).
const MAX_HISTORY_OFFSET: i64 = 200_000;

pub(crate) async fn load_reaction_states(
    state: &Arc<AppState>,
    message_ids: &[String],
    viewer: &str,
) -> Result<HashMap<String, (Vec<ReactionSummary>, Vec<String>)>, sqlx::Error> {
    let mut states: HashMap<String, (HashMap<String, i64>, Vec<String>)> = HashMap::new();
    if message_ids.is_empty() {
        return Ok(HashMap::new());
    }

    let mut builder = QueryBuilder::<Sqlite>::new(
        "SELECT message_id, emoji, reactor FROM reactions WHERE message_id IN (",
    );
    let mut separated = builder.separated(", ");
    for message_id in message_ids {
        separated.push_bind(message_id);
    }
    builder.push(")");

    let rows = builder.build().fetch_all(&state.db).await?;
    for row in rows {
        let message_id: String = row.get("message_id");
        let emoji: String = row.get("emoji");
        let reactor: String = row.get("reactor");
        let entry = states
            .entry(message_id)
            .or_insert_with(|| (HashMap::new(), Vec::new()));
        *entry.0.entry(emoji.clone()).or_insert(0) += 1;
        if reactor == viewer {
            entry.1.push(emoji);
        }
    }

    Ok(states
        .into_iter()
        .map(|(message_id, (counts, my_reactions))| {
            let mut reactions: Vec<ReactionSummary> = counts
                .into_iter()
                .map(|(emoji, count)| ReactionSummary { emoji, count })
                .collect();
            reactions.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.emoji.cmp(&b.emoji)));
            (message_id, (reactions, my_reactions))
        })
        .collect())
}

pub(crate) async fn load_reaction_state(
    state: &Arc<AppState>,
    message_id: &str,
    viewer: &str,
) -> Result<(Vec<ReactionSummary>, Vec<String>), sqlx::Error> {
    let map = load_reaction_states(state, &[message_id.to_string()], viewer).await?;
    Ok(map.get(message_id).cloned().unwrap_or_default())
}

pub(crate) async fn load_reaction_state_for_viewers(
    state: &Arc<AppState>,
    message_id: &str,
    viewers: &[String],
) -> Result<(Vec<ReactionSummary>, HashMap<String, Vec<String>>), sqlx::Error> {
    let viewer_set: HashSet<&str> = viewers.iter().map(|viewer| viewer.as_str()).collect();
    let rows = sqlx::query("SELECT emoji, reactor FROM reactions WHERE message_id = ?")
        .bind(message_id)
        .fetch_all(&state.db)
        .await?;
    let mut counts: HashMap<String, i64> = HashMap::new();
    let mut my_reactions: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let emoji: String = row.get("emoji");
        let reactor: String = row.get("reactor");
        *counts.entry(emoji.clone()).or_insert(0) += 1;
        if viewer_set.contains(reactor.as_str()) {
            my_reactions.entry(reactor).or_default().push(emoji);
        }
    }

    let mut reactions: Vec<ReactionSummary> = counts
        .into_iter()
        .map(|(emoji, count)| ReactionSummary { emoji, count })
        .collect();
    reactions.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.emoji.cmp(&b.emoji)));
    Ok((reactions, my_reactions))
}

/// Everyone who should see a live update about `message` — the DM pair, or
/// (for a server/channel message) every currently-connected user who still
/// has view access to that channel. Shared by the reaction and delete
/// broadcasters below since "who can see this message change live" is the
/// same question either way.
async fn resolve_message_viewers(state: &Arc<AppState>, message: &Message) -> Vec<String> {
    if let (Some(server_id), Some(channel_id)) =
        (message.server_id.as_deref(), message.channel_id.as_deref())
    {
        let candidates: Vec<String> = state
            .user_connections
            .iter()
            .map(|entry| entry.key().clone())
            .collect();
        match get_server_accessibility(&state.db, server_id).await {
            Ok(Some(server)) => {
                match resolve_server_message_viewers(state, &server, channel_id, &candidates).await
                {
                    Ok(allowed) => allowed,
                    Err(e) => {
                        error!(
                            "Ошибка предварительного расчёта зрителей события по сообщению {} в {}/{}: {}",
                            message.id, server_id, channel_id, e
                        );
                        Vec::new()
                    }
                }
            }
            Ok(None) => Vec::new(),
            Err(e) => {
                error!(
                    "Ошибка проверки сервера {} перед доставкой события по сообщению {}: {}",
                    server_id, message.id, e
                );
                Vec::new()
            }
        }
    } else if message.sender == message.receiver {
        vec![message.sender.clone()]
    } else {
        vec![message.sender.clone(), message.receiver.clone()]
    }
}

pub(crate) async fn broadcast_reaction_event(state: &Arc<AppState>, message: &Message) {
    let viewers = resolve_message_viewers(state, message).await;
    if viewers.is_empty() {
        return;
    }

    let (reactions, my_reactions) =
        match load_reaction_state_for_viewers(state, &message.id, &viewers).await {
            Ok(state) => state,
            Err(e) => {
                error!("Ошибка загрузки реакций для {}: {}", message.id, e);
                return;
            }
        };

    let anonymous = crate::spaces::is_anonymous_post(&state.db, message).await;
    for viewer in viewers {
        let sender = crate::spaces::mask_sender(anonymous, &viewer, &message.sender);
        let payload = serde_json::json!({
            "type": "reaction_updated",
            "messageId": message.id,
            "sender": sender,
            "receiver": message.receiver,
            "serverId": message.server_id,
            "channelId": message.channel_id,
            "reactions": reactions,
            "myReactions": my_reactions.get(&viewer).cloned().unwrap_or_default()
        });
        send_payload_to_user(state, &viewer, payload.to_string(), "reaction_updated").await;
    }
}

pub(crate) async fn get_server_messages(
    AxumPath((server_id, channel_id)): AxumPath<(String, String)>,
    Query(page): Query<MessagePageQuery>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    debug!(
        "API get_server_messages start server={} channel={} auth={}",
        server_id, channel_id, auth_user
    );
    match get_server_access_context(&state.db, &server_id, &auth_user).await {
        Ok(Some(_)) => {}
        Ok(None) => return StatusCode::FORBIDDEN.into_response(),
        Err(e) => {
            error!("Ошибка проверки доступа к серверу {}: {}", server_id, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    if !can_access_channel(&state.db, &server_id, &channel_id, &auth_user, "view")
        .await
        .unwrap_or(false)
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let limit = page.limit.unwrap_or(50).clamp(1, 500);
    // OFFSET в SQLite линеен — без потолка один запрос сканировал всю историю.
    let offset = page.offset.unwrap_or(0).clamp(0, MAX_HISTORY_OFFSET);
    let newest_first = page.newest_first.unwrap_or(false);
    let conversation_scope = Some(server_conversation_scope(&server_id, &channel_id));
    let history_access = match resolve_history_access(
        &state.db,
        &auth_user,
        &page,
        &headers,
        conversation_scope.as_deref(),
    )
    .await
    {
        Ok(value) => value,
        Err(response) => return response,
    };
    let mut builder = QueryBuilder::<Sqlite>::new(
        "SELECT id, client_id, sender, receiver, filename, timestamp, key_version, server_id, channel_id
         FROM messages
         WHERE server_id = ",
    );
    builder.push_bind(&server_id);
    builder.push(" AND channel_id = ");
    builder.push_bind(&channel_id);
    push_history_access_predicate(&mut builder, &history_access);
    if newest_first {
        builder.push(" ORDER BY timestamp DESC, id DESC");
    } else {
        builder.push(" ORDER BY timestamp ASC, id ASC");
    }
    builder.push(" LIMIT ");
    builder.push_bind(limit);
    builder.push(" OFFSET ");
    builder.push_bind(offset);

    match builder
        .build_query_as::<Message>()
        .fetch_all(&state.db)
        .await
    {
        Ok(msgs) => {
            debug!(
                "API get_server_messages rows server={} channel={} auth={} count={}",
                server_id,
                channel_id,
                auth_user,
                msgs.len()
            );
            let scans = scan_archives(
                &state.uploads_dir,
                &msgs,
                page.inline_archives.unwrap_or(false),
            )
            .await;
            let mut available_msgs = Vec::with_capacity(msgs.len());
            let mut inline_archives: HashMap<String, String> = HashMap::new();
            for (msg, scan) in msgs.into_iter().zip(scans) {
                if scan.present {
                    if let Some(encoded) = scan.inline {
                        inline_archives.insert(msg.id.clone(), encoded);
                    }
                    available_msgs.push(msg);
                } else {
                    warn!(
                        "API get_server_messages skip orphan record id={} missing_file={}",
                        msg.id,
                        state.uploads_dir.join(&msg.filename).display()
                    );
                }
            }
            let ids: Vec<String> = available_msgs.iter().map(|m| m.id.clone()).collect();
            let reaction_states = load_reaction_states(&state, &ids, &auth_user)
                .await
                .unwrap_or_default();
            // Посты канала выходят от имени канала: чужого автора подменяем (spaces.rs).
            let anonymous = crate::spaces::is_anonymous_post_channel(&state.db, &server_id, &channel_id).await;
            let response: Vec<MessageResponse> = available_msgs
                .into_iter()
                .map(|msg| {
                    let (reactions, my_reactions) =
                        reaction_states.get(&msg.id).cloned().unwrap_or_default();
                    let inline_archive = inline_archives.remove(&msg.id);
                    let sender = crate::spaces::mask_sender(anonymous, &auth_user, &msg.sender);
                    MessageResponse {
                        id: msg.id,
                        client_id: msg.client_id,
                        sender,
                        receiver: msg.receiver,
                        filename: msg.filename,
                        timestamp: msg.timestamp,
                        key_version: msg.key_version,
                        server_id: msg.server_id,
                        channel_id: msg.channel_id,
                        inline_archive,
                        reactions,
                        my_reactions,
                    }
                })
                .collect();
            Json(response).into_response()
        }
        Err(e) => {
            error!(
                "Ошибка получения сообщений сервера {}/{}: {}",
                server_id, channel_id, e
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Архив строки истории глазами сервера: есть ли файл на диске и, если
/// клиент попросил `inlineArchives=true`, сами байты (base64).
struct ArchiveScan {
    present: bool,
    inline: Option<String>,
}

/// Сколько байт архивов одна страница истории может вложить в ответ.
///
/// Без вложения перезагрузка истории — это один запрос на страницу плюс
/// ОТДЕЛЬНЫЙ `GET /api/download/:id` на каждую строку: 200 сообщений = 201 круг
/// до сервера, и так при каждом открытии чата/реконнекте. Медиана архива —
/// 307 байт, поэтому текстовая страница из 200 строк укладывается в ~100 КиБ.
/// Потолок на строку тот же, что у кадра доставки (`INLINE_ARCHIVE_MAX_BYTES`):
/// вложения туда не проходят и качаются по-старому. Бюджет на страницу не даёт
/// ответу вырасти до мегабайт, если в переписке много средних архивов.
const HISTORY_INLINE_BUDGET_BYTES: u64 = 1024 * 1024;

/// Which of the page's archives are still on disk, in order, plus the inlined
/// bytes when asked. One blocking-pool hop for the whole page:
/// `tokio::fs::try_exists` per row was a separate round trip through the
/// blocking pool for each of up to 500 rows.
async fn scan_archives(uploads_dir: &std::path::Path, msgs: &[Message], inline: bool) -> Vec<ArchiveScan> {
    let paths: Vec<PathBuf> = msgs.iter().map(|m| uploads_dir.join(&m.filename)).collect();
    let count = paths.len();
    tokio::task::spawn_blocking(move || {
        use base64::Engine;
        let mut budget = if inline { HISTORY_INLINE_BUDGET_BYTES } else { 0 };
        paths
            .iter()
            .map(|path| {
                let meta = match std::fs::metadata(path) {
                    Ok(meta) if meta.is_file() => meta,
                    _ => return ArchiveScan { present: false, inline: None },
                };
                let len = meta.len();
                let inline = if len > 0 && len <= INLINE_ARCHIVE_MAX_BYTES && len <= budget {
                    std::fs::read(path).ok().map(|bytes| {
                        budget = budget.saturating_sub(bytes.len() as u64);
                        base64::engine::general_purpose::STANDARD.encode(&bytes)
                    })
                } else {
                    None
                };
                ArchiveScan { present: true, inline }
            })
            .collect::<Vec<ArchiveScan>>()
    })
    .await
    .unwrap_or_else(|_| (0..count).map(|_| ArchiveScan { present: false, inline: None }).collect())
}

pub(crate) async fn get_messages(
    AxumPath(user): AxumPath<String>,
    Query(page): Query<MessagePageQuery>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    debug!("API get_messages start user={} auth={}", user, auth_user);
    let effective_user = auth_user.clone();
    if user == effective_user {
        warn!(
            "API get_messages requested self-chat user={}",
            effective_user
        );
    }

    let limit = page.limit.unwrap_or(50).clamp(1, 500);
    // OFFSET в SQLite линеен — без потолка один запрос сканировал всю историю.
    let offset = page.offset.unwrap_or(0).clamp(0, MAX_HISTORY_OFFSET);
    let newest_first = page.newest_first.unwrap_or(false);
    let conversation_scope = Some(dm_conversation_scope(&effective_user, &user));
    let history_access = match resolve_history_access(
        &state.db,
        &effective_user,
        &page,
        &headers,
        conversation_scope.as_deref(),
    )
    .await
    {
        Ok(value) => value,
        Err(response) => return response,
    };
    // Две половины переписки — два отдельных диапазона idx_messages_dm_pair,
    // склеенные UNION ALL. Форма `(sender=a AND receiver=b) OR (sender=b AND
    // receiver=a)` без статистики (ANALYZE на сервере не запускается) уводила
    // планировщик в idx_messages_server_channel по `server_id IS NULL`: перебор
    // ВСЕХ личных сообщений сервера плюс сортировка во временном B-дереве —
    // 26 мс на 300 тыс. строк против 0,14 мс здесь (каждая ветка приходит уже
    // упорядоченной по времени, и SQLite их сливает). Чат с самим собой — одна
    // ветка: обе совпали бы с одними и теми же строками и продублировали их.
    let mut builder = QueryBuilder::<Sqlite>::new(
        "SELECT id, client_id, sender, receiver, filename, timestamp, key_version, server_id, channel_id
         FROM (",
    );
    let mut pairs = vec![(&effective_user, &user)];
    if user != effective_user {
        pairs.push((&user, &effective_user));
    }
    // `since` — только строки не старше этой отметки (timestamp из ответа, RFC 3339):
    // догонка браузера после переподключения больше не перекачивает всю переписку
    // страницами по 200. julianday() понимает и `T…Z` из ответа, и формат в базе, и
    // доли секунды; граничную строку клиент отсекает по id.
    let since = page
        .since
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 40)
        .map(str::to_string);
    for (index, (sender, receiver)) in pairs.into_iter().enumerate() {
        if index > 0 {
            builder.push(" UNION ALL ");
        }
        builder.push(
            "SELECT id, client_id, sender, receiver, filename, timestamp, key_version, server_id, channel_id
             FROM messages
             WHERE server_id IS NULL AND sender = ",
        );
        builder.push_bind(sender);
        builder.push(" AND receiver = ");
        builder.push_bind(receiver);
        if let Some(since) = &since {
            builder.push(" AND julianday(timestamp) >= julianday(");
            builder.push_bind(since.clone());
            builder.push(")");
        }
        push_history_access_predicate(&mut builder, &history_access);
    }
    builder.push(")");
    if newest_first {
        builder.push(" ORDER BY timestamp DESC, id DESC");
    } else {
        builder.push(" ORDER BY timestamp ASC, id ASC");
    }
    builder.push(" LIMIT ");
    builder.push_bind(limit);
    builder.push(" OFFSET ");
    builder.push_bind(offset);
    match builder
        .build_query_as::<Message>()
        .fetch_all(&state.db)
        .await
    {
        Ok(msgs) => {
            debug!(
                "API get_messages rows user={} count={} db={} uploads={}",
                effective_user,
                msgs.len(),
                state.data_dir.join("zali_messenger.db").display(),
                state.uploads_dir.display()
            );
            let scans = scan_archives(
                &state.uploads_dir,
                &msgs,
                page.inline_archives.unwrap_or(false),
            )
            .await;
            let mut available_msgs = Vec::with_capacity(msgs.len());
            let mut inline_archives: HashMap<String, String> = HashMap::new();
            for (msg, scan) in msgs.into_iter().zip(scans) {
                if scan.present {
                    if let Some(encoded) = scan.inline {
                        inline_archives.insert(msg.id.clone(), encoded);
                    }
                    available_msgs.push(msg);
                } else {
                    warn!(
                        "API get_messages skip orphan record id={} missing_file={}",
                        msg.id,
                        state.uploads_dir.join(&msg.filename).display()
                    );
                }
            }
            let ids: Vec<String> = available_msgs.iter().map(|m| m.id.clone()).collect();
            let reaction_states = load_reaction_states(&state, &ids, &effective_user)
                .await
                .unwrap_or_default();
            let response: Vec<MessageResponse> = available_msgs
                .into_iter()
                .map(|msg| {
                    let (reactions, my_reactions) =
                        reaction_states.get(&msg.id).cloned().unwrap_or_default();
                    let inline_archive = inline_archives.remove(&msg.id);
                    MessageResponse {
                        id: msg.id,
                        client_id: msg.client_id,
                        sender: msg.sender,
                        receiver: msg.receiver,
                        filename: msg.filename,
                        timestamp: msg.timestamp,
                        key_version: msg.key_version,
                        server_id: msg.server_id,
                        channel_id: msg.channel_id,
                        inline_archive,
                        reactions,
                        my_reactions,
                    }
                })
                .collect();
            Json(response).into_response()
        }
        Err(e) => {
            error!("Ошибка получения сообщений для {}: {}", user, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn set_message_reaction(
    AxumPath(id): AxumPath<String>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    Json(payload): Json<ReactionPayload>,
) -> impl IntoResponse {
    let message = match sqlx::query_as::<_, Message>("SELECT * FROM messages WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.db)
        .await
    {
        Ok(message) => message,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };

    let mut allowed = can_access_message(&state, &message, &auth_user)
        .await
        .unwrap_or(false);
    // Реакция — запись: в канале сервера нужна возможность писать, а не только
    // читать (читать публичный канал может и не участник).
    if allowed {
        if let (Some(sid), Some(cid)) = (message.server_id.as_deref(), message.channel_id.as_deref()) {
            allowed = can_access_channel(&state.db, sid, cid, &auth_user, "send")
                .await
                .unwrap_or(false);
        }
    }
    if allowed && !crate::rate_allow(&state, format!("reaction:{}", auth_user.to_lowercase()), 120) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    if !allowed {
        warn!(
            "Попытка поставить реакцию к чужому сообщению: {} → {}",
            auth_user, id
        );
        return StatusCode::FORBIDDEN.into_response();
    }

    let emoji = payload.emoji.trim().to_string();
    if emoji.is_empty() {
        return (StatusCode::BAD_REQUEST, "Пустая реакция").into_response();
    }
    if emoji.chars().count() > 8 {
        return (StatusCode::BAD_REQUEST, "Слишком длинная реакция").into_response();
    }

    // Toggles this specific emoji for the reactor, independent of any other
    // emoji they've already reacted with — a user can stack several different
    // reactions on the same message (Discord-style), rather than being limited
    // to one at a time.
    let already_set = sqlx::query(
        "SELECT 1 FROM reactions WHERE message_id = ? AND reactor = ? AND emoji = ?",
    )
    .bind(&id)
    .bind(&auth_user)
    .bind(&emoji)
    .fetch_optional(&state.db)
    .await;

    let result = match already_set {
        Ok(Some(_)) => {
            sqlx::query("DELETE FROM reactions WHERE message_id = ? AND reactor = ? AND emoji = ?")
                .bind(&id)
                .bind(&auth_user)
                .bind(&emoji)
                .execute(&state.db)
                .await
        }
        Ok(None) => {
            // Потолок разных реакций одного человека на сообщение: каждая новая
            // раздувает сводку, которую сервер шлёт всем зрителям (аудит 2026-11-19).
            let own: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM reactions WHERE message_id = ? AND reactor = ?",
            )
            .bind(&id)
            .bind(&auth_user)
            .fetch_one(&state.db)
            .await
            .unwrap_or(0);
            if own >= MAX_REACTIONS_PER_REACTOR {
                return (StatusCode::BAD_REQUEST, "Слишком много разных реакций на одно сообщение").into_response();
            }
            sqlx::query(
                "INSERT INTO reactions (message_id, reactor, emoji, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(message_id, reactor, emoji) DO NOTHING",
            )
            .bind(&id)
            .bind(&auth_user)
            .bind(&emoji)
            .bind(Utc::now())
            .execute(&state.db)
            .await
        }
        Err(e) => Err(e),
    };

    if let Err(e) = result {
        error!(
            "Ошибка сохранения реакции {} на сообщение {}: {}",
            auth_user, id, e
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    broadcast_reaction_event(&state, &message).await;

    let visible_sender = crate::spaces::mask_sender(
        crate::spaces::is_anonymous_post(&state.db, &message).await,
        &auth_user,
        &message.sender,
    );
    match load_reaction_state(&state, &id, &auth_user).await {
        Ok((reactions, my_reactions)) => Json(serde_json::json!({
            "type": "reaction_updated",
            "messageId": id,
            "sender": visible_sender,
            "receiver": message.receiver,
            "serverId": message.server_id,
            "channelId": message.channel_id,
            "reactions": reactions,
            "myReactions": my_reactions
        }))
        .into_response(),
        Err(e) => {
            error!("Ошибка загрузки реакции {}: {}", id, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn find_message_by_client_scope(
    state: &Arc<AppState>,
    client_id: &str,
    sender: &str,
    receiver: &str,
    server_id: Option<&str>,
    channel_id: Option<&str>,
) -> Result<Option<Message>, sqlx::Error> {
    if client_id.trim().is_empty() {
        return Ok(None);
    }

    sqlx::query_as::<_, Message>(
        "SELECT id, client_id, sender, receiver, filename, timestamp, key_version, server_id, channel_id
         FROM messages
         WHERE client_id = ?
           AND sender = ?
           AND receiver = ?
           AND COALESCE(server_id, '') = ?
           AND COALESCE(channel_id, '') = ?
         LIMIT 1",
    )
    .bind(client_id)
    .bind(sender)
    .bind(receiver)
    .bind(server_id.unwrap_or(""))
    .bind(channel_id.unwrap_or(""))
    .fetch_optional(&state.db)
    .await
}

pub(crate) async fn upload_message(
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    multipart: Multipart,
) -> impl IntoResponse {
    upload_message_with_context(auth_user, state, multipart, None, None).await
}

pub(crate) async fn upload_server_message(
    AxumPath((server_id, channel_id)): AxumPath<(String, String)>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    multipart: Multipart,
) -> impl IntoResponse {
    upload_message_with_context(
        auth_user,
        state,
        multipart,
        Some(server_id),
        Some(channel_id),
    )
    .await
}

const UPLOAD_MIB_PER_HOUR: usize = 2048;

/// Ошибка чтения multipart при загрузке. Тело больше лимита (MAX_UPLOAD_BYTES) — 413 с
/// текстом, чтобы клиент показал причину, а не пустой 400; остальное — как раньше, 400.
fn multipart_failure(e: &axum::extract::multipart::MultipartError) -> axum::response::Response {
    if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
        return (StatusCode::PAYLOAD_TOO_LARGE, "Вложение больше лимита сервера").into_response();
    }
    StatusCode::BAD_REQUEST.into_response()
}

pub(crate) async fn upload_message_with_context(
    auth_user: String,
    state: Arc<AppState>,
    mut multipart: Multipart,
    server_id_override: Option<String>,
    channel_id_override: Option<String>,
) -> impl IntoResponse {
    // Потолок отправки на человека: пять сообщений в секунду в среднем — с запасом
    // для живого чата и слишком мало, чтобы заливать диск одним аккаунтом.
    if !crate::rate_allow(&state, format!("upload:{}", auth_user.to_lowercase()), 300) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    info!(
        "UPLOAD start auth_user={} server_override={:?} channel_override={:?}",
        auth_user,
        server_id_override.as_deref(),
        channel_id_override.as_deref()
    );
    let mut sender = String::new();
    let mut receiver = String::new();
    let mut server_id = String::new();
    let mut channel_id = String::new();
    let mut client_id = String::new();
    // Кому пушить комментарий канала: логин автора комментария, на который ответили. Шлёт клиент,
    // сервер содержимое (и ответ) не видит. Пусто — пуша в комментариях нет ни одному участнику.
    let mut notify_user = String::new();
    let mut key_version: Option<i64> = None;
    let id = Uuid::new_v4().to_string();
    let filename = format!("{}.zali", id);
    let path = state.uploads_dir.join(&filename);
    let temp_path = state.uploads_dir.join(format!("{}.tmp", filename));
    let timestamp = Utc::now();
    let mut file_bytes: u64 = 0;
    let mut file_magic = Vec::with_capacity(8);
    let mut wrote_file = false;
    // Hashed as it streams past, so the hash-chain entry costs no extra read of
    // a file we are already writing byte for byte.
    let mut digest = PayloadDigest::new();

    // Parse multipart fields with proper error handling (no unwrap)
    loop {
        match multipart.next_field().await {
            Ok(Some(field)) => {
                let name = field.name().unwrap_or("").to_string();
                match name.as_str() {
                    "sender" => match field.text().await {
                        Ok(v) => sender = v,
                        Err(e) => {
                            error!("Ошибка чтения поля sender: {}", e);
                            return multipart_failure(&e);
                        }
                    },
                    "receiver" => match field.text().await {
                        Ok(v) => receiver = v,
                        Err(e) => {
                            error!("Ошибка чтения поля receiver: {}", e);
                            return multipart_failure(&e);
                        }
                    },
                    "server_id" => match field.text().await {
                        Ok(v) => server_id = v,
                        Err(e) => {
                            error!("Ошибка чтения поля server_id: {}", e);
                            return multipart_failure(&e);
                        }
                    },
                    "channel_id" => match field.text().await {
                        Ok(v) => channel_id = v,
                        Err(e) => {
                            error!("Ошибка чтения поля channel_id: {}", e);
                            return multipart_failure(&e);
                        }
                    },
                    "client_id" | "clientId" => match field.text().await {
                        Ok(v) => client_id = v,
                        Err(e) => {
                            error!("Ошибка чтения поля client_id: {}", e);
                            return multipart_failure(&e);
                        }
                    },
                    "notify_user" | "notifyUser" => match field.text().await {
                        Ok(v) => notify_user = v,
                        Err(e) => {
                            error!("Ошибка чтения поля notify_user: {}", e);
                            return multipart_failure(&e);
                        }
                    },
                    "key_version" | "keyVersion" => match field.text().await {
                        Ok(v) => {
                            key_version = v.trim().parse::<i64>().ok().filter(|value| *value > 0);
                        }
                        Err(e) => {
                            error!("Ошибка чтения поля key_version: {}", e);
                            return multipart_failure(&e);
                        }
                    },
                    "file" => {
                        let mut field = field;
                        // `File::create` truncates, so a second `file` field
                        // restarts the archive — the running hash/size/magic
                        // have to restart with it or the chain would record a
                        // digest of bytes that are no longer on disk.
                        digest = PayloadDigest::new();
                        file_bytes = 0;
                        file_magic.clear();
                        let mut out = match fs::File::create(&temp_path).await {
                            Ok(file) => file,
                            Err(e) => {
                                error!(
                                    "Ошибка создания временного файла {}: {}",
                                    temp_path.display(),
                                    e
                                );
                                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                            }
                        };
                        loop {
                            match field.chunk().await {
                                Ok(Some(chunk)) => {
                                    if file_magic.len() < 8 {
                                        let need = 8 - file_magic.len();
                                        file_magic
                                            .extend_from_slice(&chunk[..chunk.len().min(need)]);
                                    }
                                    file_bytes = file_bytes.saturating_add(chunk.len() as u64);
                                    digest.update(&chunk);
                                    if let Err(e) = out.write_all(&chunk).await {
                                        error!(
                                            "Ошибка записи временного файла {}: {}",
                                            temp_path.display(),
                                            e
                                        );
                                        let _ = fs::remove_file(&temp_path).await;
                                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                                    }
                                }
                                Ok(None) => break,
                                Err(e) => {
                                    error!("Ошибка чтения файла: {}", e);
                                    let _ = fs::remove_file(&temp_path).await;
                                    return multipart_failure(&e);
                                }
                            }
                        }
                        if let Err(e) = out.flush().await {
                            error!(
                                "Ошибка flush временного файла {}: {}",
                                temp_path.display(),
                                e
                            );
                            let _ = fs::remove_file(&temp_path).await;
                            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                        }
                        // Объём на человека: 2 ГиБ в час. Одного счётчика сообщений
                        // мало — 300 загрузок по 10 МиБ в минуту заполняли диск.
                        let mib = file_bytes.div_ceil(1024 * 1024).max(1) as usize;
                        if !crate::rate_allow_weighted(
                            &state,
                            format!("upload-mib:{}", auth_user.to_lowercase()),
                            mib,
                            UPLOAD_MIB_PER_HOUR,
                            std::time::Duration::from_secs(3600),
                        ) {
                            let _ = fs::remove_file(&temp_path).await;
                            return (StatusCode::TOO_MANY_REQUESTS, "Превышен объём загрузок за час").into_response();
                        }
                        wrote_file = true;
                    }
                    _ => {} // Ignore unknown fields
                }
            }
            Ok(None) => break, // End of multipart
            Err(e) => {
                error!("Ошибка парсинга multipart: {}", e);
                return multipart_failure(&e);
            }
        }
    }

    if let Some(server_id_override) = server_id_override {
        server_id = server_id_override;
    }
    if let Some(channel_id_override) = channel_id_override {
        channel_id = channel_id_override;
    }

    if sender.is_empty() || receiver.is_empty() || file_bytes == 0 {
        warn!(
            "UPLOAD rejected missing fields sender_empty={} receiver_empty={} file_bytes={}",
            sender.is_empty(),
            receiver.is_empty(),
            file_bytes
        );
        if wrote_file {
            let _ = fs::remove_file(&temp_path).await;
        }
        return (
            StatusCode::BAD_REQUEST,
            "Поля sender, receiver и file обязательны",
        )
            .into_response();
    }

    let client_id = client_id.trim().to_string();
    let key_version = key_version.unwrap_or(2);
    let request_sender = sender.trim().to_string();
    let sender = auth_user.clone();
    if !request_sender.is_empty() && request_sender != sender {
        warn!(
            "Имя отправителя из запроса отличается от auth_user: request_sender={} auth={}. Используем auth_user.",
            request_sender, sender
        );
    }

    let mut is_server_message = !server_id.trim().is_empty() || !channel_id.trim().is_empty();
    let mut server_id_opt = if is_server_message {
        Some(server_id.trim().to_string())
    } else {
        None
    };
    let mut channel_id_opt = if is_server_message {
        Some(channel_id.trim().to_string())
    } else {
        None
    };

    if is_server_message {
        let sid = server_id_opt.clone().unwrap_or_default();
        let cid = channel_id_opt.clone().unwrap_or_default();
        if sid.is_empty() || cid.is_empty() {
            warn!("UPLOAD rejected empty server/channel after override");
            if wrote_file {
                let _ = fs::remove_file(&temp_path).await;
            }
            return (
                StatusCode::BAD_REQUEST,
                "Для серверного сообщения нужны server_id и channel_id",
            )
                .into_response();
        }
        // Канал обязан принадлежать названному серверу: иначе права канала чужого
        // сервера проверялись по ролям этого. Чужой канал — то же, что запрет.
        let channel_in_server = crate::channel_belongs_to_server(&state.db, &sid, &cid)
            .await
            .unwrap_or(false);
        match get_server_access_context(&state.db, &sid, &auth_user).await {
            Ok(Some((_server, _role))) => {
                if !channel_in_server
                    || !can_access_channel(&state.db, &sid, &cid, &auth_user, "send")
                        .await
                        .unwrap_or(false)
                {
                    let receiver_is_user = sqlx::query_scalar::<_, String>(
                        "SELECT username FROM users WHERE username = ? LIMIT 1",
                    )
                    .bind(&receiver)
                    .fetch_optional(&state.db)
                    .await;
                    match receiver_is_user {
                        Ok(Some(_)) => {
                            warn!(
                                "UPLOAD server context denied but receiver looks like DM sender={} receiver={} server={} channel={} reason=dm_fallback",
                                auth_user, receiver, sid, cid
                            );
                            is_server_message = false;
                            server_id_opt = None;
                            channel_id_opt = None;
                        }
                        Ok(None) => {
                            warn!(
                                "UPLOAD forbidden sender={} server={} channel={} reason=channel_send_denied",
                                auth_user, sid, cid
                            );
                            if wrote_file {
                                let _ = fs::remove_file(&temp_path).await;
                            }
                            return (StatusCode::FORBIDDEN, "Нет прав на отправку в этом канале")
                                .into_response();
                        }
                        Err(e) => {
                            error!(
                                "Ошибка проверки fallback DM receiver={} server={} channel={}: {}",
                                receiver, sid, cid, e
                            );
                            if wrote_file {
                                let _ = fs::remove_file(&temp_path).await;
                            }
                            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                        }
                    }
                }
            }
            Ok(None) => {
                if wrote_file {
                    let _ = fs::remove_file(&temp_path).await;
                }
                return (StatusCode::NOT_FOUND, "Сервер не найден").into_response();
            }
            Err(e) => {
                error!("Ошибка проверки сервера {}: {}", sid, e);
                if wrote_file {
                    let _ = fs::remove_file(&temp_path).await;
                }
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
        if is_server_message {
            let channel_exists = sqlx::query_scalar::<_, String>(
                "SELECT id FROM channels WHERE id = ? AND server_id = ? LIMIT 1",
            )
            .bind(&cid)
            .bind(&sid)
            .fetch_optional(&state.db)
            .await;
            match channel_exists {
                Ok(Some(_)) => {}
                Ok(None) => {
                    if wrote_file {
                        let _ = fs::remove_file(&temp_path).await;
                    }
                    return (StatusCode::NOT_FOUND, "Канал не найден").into_response();
                }
                Err(e) => {
                    error!("Ошибка проверки канала {}/{}: {}", sid, cid, e);
                    if wrote_file {
                        let _ = fs::remove_file(&temp_path).await;
                    }
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
        }
    }

    if !is_server_message {
        let receiver_exists = sqlx::query_scalar::<_, String>(
            "SELECT username FROM users WHERE username = ? LIMIT 1",
        )
        .bind(&receiver)
        .fetch_optional(&state.db)
        .await;
        match receiver_exists {
            Ok(Some(_)) => {}
            Ok(None) => {
                warn!(
                    "UPLOAD rejected unknown receiver sender={} receiver={}",
                    sender, receiver
                );
                if wrote_file {
                    let _ = fs::remove_file(&temp_path).await;
                }
                return (StatusCode::NOT_FOUND, "Получатель не найден").into_response();
            }
            Err(e) => {
                error!("Ошибка проверки получателя {}: {}", receiver, e);
                if wrote_file {
                    let _ = fs::remove_file(&temp_path).await;
                }
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }

        if sender != receiver {
            if let Err(e) =
                sqlx::query("INSERT OR IGNORE INTO contacts (owner, contact) VALUES (?, ?)")
                    .bind(&sender)
                    .bind(&receiver)
                    .execute(&state.db)
                    .await
            {
                error!(
                    "Ошибка автодобавления контакта sender={} receiver={}: {}",
                    sender, receiver, e
                );
            }
            if let Err(e) =
                sqlx::query("INSERT OR IGNORE INTO contacts (owner, contact) VALUES (?, ?)")
                    .bind(&receiver)
                    .bind(&sender)
                    .execute(&state.db)
                    .await
            {
                error!(
                    "Ошибка автодобавления обратного контакта sender={} receiver={}: {}",
                    sender, receiver, e
                );
            }
        }
    }

    // Validate .zali magic header
    if file_magic.len() < 8 || file_magic.as_slice() != b"ZALIMSSG" {
        warn!("Получен файл с неверной сигнатурой от {}", sender);
        if wrote_file {
            let _ = fs::remove_file(&temp_path).await;
        }
        return (
            StatusCode::BAD_REQUEST,
            "Неверная сигнатура архива (ожидается ZALIMSSG)",
        )
            .into_response();
    }

    info!(
        "UPLOAD storing id={} client_id={} sender={} receiver={} file={} bytes={} server={:?} channel={:?} path={}",
        id,
        client_id,
        sender,
        receiver,
        filename,
        file_bytes,
        server_id_opt,
        channel_id_opt,
        path.display()
    );
    info!(
        "UPLOAD context id={} auth_user={} request_sender={} receiver={} client_id={} is_server_message={}",
        id,
        auth_user,
        request_sender,
        receiver,
        client_id,
        server_id_opt.is_some() || channel_id_opt.is_some()
    );

    // Move the archive into its final path BEFORE inserting the row. If the row were
    // inserted first, a crash — or a concurrent history/download read — in the window
    // before the rename would see a message whose file is still at temp_path: history
    // lists it, but download 404s. File-first means the row is never visible without its
    // backing file (a crash instead leaves only a harmless orphan file, not an orphan row).
    if wrote_file {
        if let Err(e) = fs::rename(&temp_path, &path).await {
            error!(
                "Ошибка атомарного перемещения файла {} -> {}: {}",
                temp_path.display(),
                path.display(),
                e
            );
            let _ = fs::remove_file(&temp_path).await;
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    let insert_result = sqlx::query(
        "INSERT OR IGNORE INTO messages (id, client_id, sender, receiver, filename, timestamp, key_version, server_id, channel_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(if client_id.is_empty() { None::<&str> } else { Some(client_id.as_str()) })
    .bind(&sender)
    .bind(&receiver)
    .bind(&filename)
    .bind(timestamp)
    .bind(key_version)
    .bind(&server_id_opt)
    .bind(&channel_id_opt)
    .execute(&state.db)
    .await;

    match insert_result {
        Ok(result) => {
            if result.rows_affected() == 0 {
                if !client_id.is_empty() {
                    if let Ok(Some(existing)) = find_message_by_client_scope(
                        &state,
                        &client_id,
                        &sender,
                        &receiver,
                        server_id_opt.as_deref(),
                        channel_id_opt.as_deref(),
                    )
                    .await
                    {
                        info!(
                            "UPLOAD deduplicated after insert client_id={} existing_message_id={}",
                            client_id, existing.id
                        );
                        let dedup_msg = Message {
                            id: existing.id.clone(),
                            client_id: existing
                                .client_id
                                .clone()
                                .or_else(|| Some(client_id.clone())),
                            sender: sender.clone(),
                            receiver: receiver.clone(),
                            filename: existing.filename.clone(),
                            timestamp: existing.timestamp,
                            key_version: Some(key_version),
                            server_id: server_id_opt.clone(),
                            channel_id: channel_id_opt.clone(),
                        };
                        if dedup_msg.server_id.is_some() {
                            deliver_server_message(&state, &dedup_msg, &notify_user).await;
                        } else {
                            deliver_to_user(&state, &receiver, &dedup_msg).await;
                            if sender != receiver {
                                deliver_to_user(&state, &sender, &dedup_msg).await;
                            }
                        }
                        // Our just-renamed file is a duplicate of the existing message's
                        // own file (different id) — drop it, not temp_path (already moved).
                        let _ = fs::remove_file(&path).await;
                        return (
                            StatusCode::CREATED,
                            Json(serde_json::json!({ "id": existing.id, "clientId": client_id })),
                        )
                            .into_response();
                    }
                }
                // Duplicate insert ignored (row already existed) — drop our renamed file.
                let _ = fs::remove_file(&path).await;
                return StatusCode::CREATED.into_response();
            }

            info!(
                "UPLOAD DB insert result id={} client_id={} rows_affected={}",
                id,
                client_id,
                result.rows_affected()
            );

            info!(
                "Новое сообщение: {} → {} ({}){}",
                sender,
                receiver,
                filename,
                if let (Some(sid), Some(cid)) = (&server_id_opt, &channel_id_opt) {
                    format!(" [server={}/{}]", sid, cid)
                } else {
                    String::new()
                }
            );

            let msg = Message {
                id: id.clone(),
                client_id: if client_id.is_empty() {
                    None
                } else {
                    Some(client_id.clone())
                },
                sender: sender.clone(),
                receiver: receiver.clone(),
                filename,
                timestamp,
                key_version: Some(key_version),
                server_id: server_id_opt.clone(),
                channel_id: channel_id_opt.clone(),
            };

            // Journalled after the row is committed and before delivery, so a
            // message that reaches anyone is already in the chain. The dedup
            // branches above deliberately skip this: they deliver an existing
            // message again, which is not a new event.
            let (payload_sha256, payload_size) = digest.finish();
            record_message_event_best_effort(
                &state,
                &conversation_scope_for(&msg),
                &msg.id,
                ChainEvent::Create,
                &sender,
                &payload_sha256,
                payload_size,
            )
            .await;

            // Антифрод считает только «кто, кому, сколько» — содержимое E2E-сообщений
            // сервер не читает (antifraud.rs).
            crate::antifraud::observe_message(&state, &auth_user, &receiver, msg.server_id.as_deref()).await;

            if msg.server_id.is_some() {
                info!("UPLOAD delivering server message id={}", msg.id);
                deliver_server_message(&state, &msg, &notify_user).await;
            } else {
                info!(
                    "UPLOAD delivering dm id={} to receiver={} sender={}",
                    msg.id, receiver, sender
                );
                deliver_to_user(&state, &receiver, &msg).await;
                if sender != receiver {
                    info!(
                        "UPLOAD delivering dm echo id={} to sender={}",
                        msg.id, sender
                    );
                    deliver_to_user(&state, &sender, &msg).await;
                }
            }

            info!(
                "UPLOAD complete id={} client_id={} message_id={} sender={} receiver={} server={:?} channel={:?}",
                id,
                client_id,
                msg.id,
                sender,
                receiver,
                msg.server_id,
                msg.channel_id
            );
            (
                StatusCode::CREATED,
                Json(serde_json::json!({ "id": msg.id, "clientId": msg.client_id })),
            )
                .into_response()
        }
        Err(e) => {
            let _ = fs::remove_file(&path).await;
            error!("Ошибка сохранения сообщения в БД: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn download_upload_file(
    AxumPath(filename): AxumPath<String>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    debug!("UPLOAD download start file={} auth={}", filename, auth_user);
    match sqlx::query_as::<_, Message>(
        "SELECT id, client_id, sender, receiver, filename, timestamp, key_version, server_id, channel_id
         FROM messages
         WHERE filename = ?
         LIMIT 1",
    )
    .bind(&filename)
    .fetch_optional(&state.db)
    .await
    {
        Ok(Some(message)) => {
            let allowed = can_access_message(&state, &message, &auth_user)
                .await
                .unwrap_or(false);
            if !allowed {
                warn!(
                    "Несанкционированный доступ к uploads: {} пытается получить файл {}",
                    auth_user, filename
                );
                return StatusCode::FORBIDDEN.into_response();
            }

            let conversation_scope = if let Some(server_id) = message.server_id.as_deref() {
                let channel_id = message.channel_id.as_deref().unwrap_or("");
                server_conversation_scope(server_id, channel_id)
            } else {
                dm_conversation_scope(&message.sender, &message.receiver)
            };
            let page = MessagePageQuery {
                limit: None,
                offset: None,
                since: None,
                newest_first: None,
                inline_archives: None,
            };
            let history_access = match resolve_history_access(
                &state.db,
                &auth_user,
                &page,
                &headers,
                Some(&conversation_scope),
            )
            .await
            {
                Ok(value) => value,
                Err(response) => return response,
            };
            if !history_access_matches(message.timestamp, &history_access) {
                return StatusCode::FORBIDDEN.into_response();
            }

            let path = state.uploads_dir.join(&message.filename);
            match fs::File::open(&path).await {
                Ok(file) => (
                    [
                        (
                            axum::http::header::CONTENT_TYPE,
                            HeaderValue::from_static("application/octet-stream"),
                        ),
                        (
                            axum::http::header::CONTENT_DISPOSITION,
                            HeaderValue::from_str(&format!(
                                "attachment; filename=\"{}\"",
                                message.filename
                            ))
                            .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
                        ),
                    ],
                    Body::from_stream(ReaderStream::new(file)),
                )
                    .into_response(),
                Err(e) => {
                    error!("Файл не найден на диске {}: {}", path.display(), e);
                    StatusCode::NOT_FOUND.into_response()
                }
            }
        }
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            error!("Ошибка поиска файла {} в БД: {}", filename, e);
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// Небольшой архив едет прямо в кадре доставки, в поле `inlineArchive` (base64).
///
/// Иначе на каждое входящее сообщение клиент делает ОТДЕЛЬНЫЙ `GET /api/download/:id`
/// сразу после WS-кадра: лишний круг до сервера, а на остывшем пуле ещё и полное
/// TLS-рукопожатие поверх него. Замер 2026-09-16 с боевого канала: 155 мс по живому
/// соединению и 390 мс по холодному — на каждое полученное сообщение.
///
/// Потолок в 32 КиБ выбран по реальным данным: медиана архива в `uploads/` — 307 байт
/// (то есть весь обычный текст помещается), а вложения начинаются с сотен килобайт и
/// в кадр не лезут. Это важно: payload клонируется на КАЖДОГО получателя канала,
/// поэтому вкладывать что угодно нельзя. Не влезло — клиент скачивает по-старому.
const INLINE_ARCHIVE_MAX_BYTES: u64 = 32 * 1024;

/// Архив в FCM-пуше (`PushNotification::with_inline_archive`): весь `data` пуша — 4 КБ,
/// base64 раздувает в 4/3, и ещё ~300 байт занимают остальные поля.
const PUSH_INLINE_ARCHIVE_MAX_BYTES: u64 = 2560;

/// Архив сообщения в base64, если он не больше `max_bytes`.
async fn small_archive_base64(state: &Arc<AppState>, msg: &Message, max_bytes: u64) -> Option<String> {
    let path = state.uploads_dir.join(&msg.filename);
    let meta = tokio::fs::metadata(&path).await.ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    let bytes = tokio::fs::read(&path).await.ok()?;
    if bytes.len() as u64 > max_bytes {
        return None;
    }
    use base64::Engine;
    Some(base64::engine::general_purpose::STANDARD.encode(&bytes))
}

async fn message_payload_with_inline_archive(state: &Arc<AppState>, msg: &Message) -> Option<String> {
    let mut value = serde_json::to_value(msg).ok()?;
    if let Some(encoded) = small_archive_base64(state, msg, INLINE_ARCHIVE_MAX_BYTES).await {
        if let Some(map) = value.as_object_mut() {
            map.insert("inlineArchive".to_string(), serde_json::Value::String(encoded));
        }
    }
    Some(value.to_string())
}

pub(crate) async fn deliver_to_user(state: &Arc<AppState>, username: &str, msg: &Message) {
    let active = state
        .user_connections
        .get(username)
        .map(|conns| conns.len())
        .unwrap_or(0);
    debug!(
        "WS deliver_to_user start username={} message_id={} active_conns={}",
        username, msg.id, active
    );
    // Режим «в игре» получателя (focus.rs). Политика уходит клиенту РАНЬШЕ самого
    // сообщения — по одному соединению порядок сохраняется, и к моменту, когда
    // клиент решает, показывать ли тост, он уже знает, что делать.
    let focus_mode = if msg.sender != username && msg.server_id.is_none() {
        crate::focus::apply_to_delivery(state, &msg.sender, username, &msg.id).await
    } else {
        None
    };
    let payload = match message_payload_with_inline_archive(state, msg).await {
        Some(json) => json,
        None => {
            error!("Ошибка сериализации сообщения {}", msg.id);
            return;
        }
    };
    // На какие устройства получателя уведомлять (device_activity.rs): только на те, где
    // человек что-то делал последние две минуты, а если таких нет — на все. Клиентам
    // маршрут уходит раньше сообщения, пушам — тот же самый.
    let route = if msg.sender != username {
        let route =
            crate::notify_route_for(state, username, Some(&format!("dm:{}", msg.sender))).await;
        crate::send_notify_route(state, username, &msg.id, &route).await;
        Some(route)
    } else {
        None
    };
    let sent = send_payload_to_user(state, username, payload, "deliver_to_user").await;
    if sent > 0 {
        debug!(
            "WS deliver_to_user done username={} message_id={} sent_conns={}",
            username, msg.id, sent
        );
    } else {
        debug!(
            "WS deliver_to_user skipped username={} message_id={} reason=no_connections",
            username, msg.id
        );
    }
    // Web Push decides per subscription (push.rs::push_suppressed_for). A live socket is no
    // longer a reason to stay silent: it may be the app on another device, or a frozen
    // background tab that cannot show anything itself — pushing only when there were zero
    // connections silenced every browser of a user whose Mac app happened to be open.
    // Spawned: each push is an HTTP round trip to a push service, and this runs inside the
    // sender's /api/upload. Never push the sender their own echo.
    if let Some(route) = route {
        let state = Arc::clone(state);
        let username = username.to_string();
        // Маленький архив — прямо в FCM-пуш: телефону не нужно его скачивать.
        let archive = small_archive_base64(&state, msg, PUSH_INLINE_ARCHIVE_MAX_BYTES).await;
        let notification = crate::PushNotification::direct_message(&msg.sender, &msg.id)
            .with_sent_at(msg.timestamp)
            .with_inline_archive(archive);
        match focus_mode {
            // Получатель в игре и просил не тревожить до её конца: пуш уйдёт одним
            // сводным уведомлением, когда сессия кончится (focus.rs).
            Some(crate::focus::FocusMode::Defer) => {}
            Some(crate::focus::FocusMode::Silent) => {
                let notification = notification.silenced();
                tokio::spawn(async move {
                    send_push_routed(&state, &username, &notification, &route).await;
                });
            }
            _ => {
                tokio::spawn(async move {
                    send_push_routed(&state, &username, &notification, &route).await;
                });
            }
        }
    }
}

pub(crate) async fn resolve_server_message_viewers(
    state: &Arc<AppState>,
    server: &ServerRecord,
    channel_id: &str,
    viewers: &[String],
) -> Result<Vec<String>, sqlx::Error> {
    if viewers.is_empty() {
        return Ok(Vec::new());
    }

    let channel_permissions = load_channel_permissions(&state.db, channel_id).await?;
    let channel_perm_map: HashMap<String, (bool, bool, bool)> = channel_permissions
        .into_iter()
        .map(|perm| (perm.role, (perm.canView, perm.canSend, perm.canManage)))
        .collect();

    let mut role_rows = sqlx::query(
        "SELECT role_id, can_view, can_send, can_manage
         FROM server_roles
         WHERE server_id = ?",
    )
    .bind(&server.id)
    .fetch_all(&state.db)
    .await?;
    let role_perm_map: HashMap<String, (bool, bool, bool)> = role_rows
        .drain(..)
        .map(|row| {
            let role_id: String = row.get("role_id");
            let can_view: i64 = row.get("can_view");
            let can_send: i64 = row.get("can_send");
            let can_manage: i64 = row.get("can_manage");
            (role_id, (can_view != 0, can_send != 0, can_manage != 0))
        })
        .collect();

    let mut member_roles = HashMap::new();
    let mut builder =
        QueryBuilder::<Sqlite>::new("SELECT username, role FROM server_members WHERE server_id = ");
    builder.push_bind(&server.id);
    builder.push(" AND username IN (");
    let mut separated = builder.separated(", ");
    for viewer in viewers {
        separated.push_bind(viewer);
    }
    separated.push_unseparated(")");
    let rows = builder.build().fetch_all(&state.db).await?;
    for row in rows {
        let username: String = row.get("username");
        let role: String = row.get("role");
        member_roles.insert(username, role);
    }

    let mut allowed = Vec::with_capacity(viewers.len());
    for viewer in viewers {
        if viewer == &server.owner {
            allowed.push(viewer.clone());
            continue;
        }

        // Живая доставка — только участникам. Не участник публичного сервера этот
        // сервер открытым не держит (клиент сначала вступает — enterPublicServer), а
        // раньше каждое сообщение каждого публичного сервера уходило ВСЕМ, кто онлайн
        // на платформе, вместе с вложенным архивом: трафик, переполненные буферы
        // сокетов (там кадры молча выбрасываются) и утечка мимо прав канала.
        let Some(role_id) = member_roles.get(viewer) else {
            continue;
        };

        let server_role = role_perm_map
            .get(role_id)
            .copied()
            .unwrap_or_else(|| fallback_role_permissions(role_id));
        let perms = crate::resolve_channel_role_perms(Some(&channel_perm_map), role_id, server_role);

        if role_permissions_for_view("view", perms.0, perms.1, perms.2) {
            allowed.push(viewer.clone());
        }
    }

    Ok(allowed)
}

pub(crate) async fn deliver_server_message(state: &Arc<AppState>, msg: &Message, notify_user: &str) {
    // Тот же вложенный архив, что и в личной доставке. Потолок в 32 КиБ здесь
    // обязателен вдвойне: payload клонируется на каждого зрителя канала.
    let payload = match message_payload_with_inline_archive(state, msg).await {
        Some(json) => json,
        None => {
            error!("Ошибка сериализации серверного сообщения {}", msg.id);
            return;
        }
    };

    let Some(server_id) = msg.server_id.as_deref() else {
        return;
    };
    let Some(channel_id) = msg.channel_id.as_deref() else {
        return;
    };

    // Пост канала: всем, кроме самого автора, он приходит от имени канала (spaces.rs).
    let anonymous = crate::spaces::is_anonymous_post_channel(&state.db, server_id, channel_id).await;
    let masked_payload = if anonymous {
        let mut masked = msg.clone();
        masked.sender = crate::spaces::ANON_SENDER.to_string();
        message_payload_with_inline_archive(state, &masked).await
    } else {
        None
    };

    let viewers: Vec<String> = state
        .user_connections
        .iter()
        .map(|entry| entry.key().clone())
        .collect();
    debug!(
        "WS deliver_server_message start message_id={} server={} channel={} viewers={}",
        msg.id,
        server_id,
        channel_id,
        viewers.len()
    );

    let server = match get_server_accessibility(&state.db, server_id).await {
        Ok(Some(server)) => server,
        Ok(None) => return,
        Err(e) => {
            error!(
                "Ошибка проверки доступа к серверу {} перед доставкой сообщения {}: {}",
                server_id, msg.id, e
            );
            return;
        }
    };

    let allowed_viewers =
        match resolve_server_message_viewers(state, &server, channel_id, &viewers).await {
            Ok(list) => list,
            Err(e) => {
                error!(
                    "Ошибка предварительного расчёта зрителей для сообщения {} в {}/{}: {}",
                    msg.id, server_id, channel_id, e
                );
                return;
            }
        };

    for viewer in allowed_viewers {
        // Маршрут уведомлений зрителя (device_activity.rs) — раньше сообщения. Пуши
        // ниже считают его заново: между ними секунды, а не минуты.
        if viewer != msg.sender {
            let route = crate::notify_route_for(
                state,
                &viewer,
                Some(&format!("{}:{}", server_id, channel_id)),
            )
            .await;
            crate::send_notify_route(state, &viewer, &msg.id, &route).await;
        }
        let viewer_payload = match &masked_payload {
            Some(masked) if viewer != msg.sender => masked.clone(),
            _ => payload.clone(),
        };
        let sent =
            send_payload_to_user(state, &viewer, viewer_payload, "deliver_server_message").await;
        if sent > 0 {
            debug!(
                "WS deliver_server_message sent viewer={} message_id={} conns={}",
                viewer, msg.id, sent
            );
        }
    }

    // Web Push for channel members. Fanned out on a background task: this runs inside
    // the /api/upload request, and awaiting one push-service HTTP round-trip per member
    // would put all of that latency on the sender's send.
    let state = Arc::clone(state);
    let server = server.clone();
    let channel_id = channel_id.to_string();
    // Автор в самом пуше не называется: вместо логина — название канала.
    let push_sender = if anonymous { server.name.clone() } else { msg.sender.clone() };
    let sender = msg.sender.clone();
    let message_id = msg.id.clone();
    let sent_at = msg.timestamp;
    let notify_user = notify_user.trim().to_string();
    tokio::spawn(async move {
        let targets =
            match resolve_channel_push_targets(&state, &server, &channel_id, &sender, &notify_user).await {
                Ok(list) => list,
                Err(e) => {
                    error!(
                        "Ошибка расчёта получателей push для сообщения {} в {}/{}: {}",
                        message_id, server.id, channel_id, e
                    );
                    return;
                }
            };
        if targets.is_empty() {
            return;
        }
        info!(
            "PUSH deliver_server_message message_id={} channel={} targets={}",
            message_id,
            channel_id,
            targets.len()
        );
        let mut notification =
            crate::PushNotification::channel_message(&push_sender, &server.id, &channel_id, &message_id)
                .with_sent_at(sent_at);
        if let Some(space) = crate::spaces::load_space(&state.db, &server.id).await {
            let kind = match space.comment_channel_id.as_deref() {
                _ if space.kind == "group" => "group",
                Some(comments) if comments == channel_id => "comment",
                _ => "post",
            };
            notification = notification.for_space(&server.name, kind, &push_sender);
        }
        // До 8 адресатов одновременно: по одному каждый пуш ждал полный HTTP-круг до
        // пуш-сервиса, и в большом канале последний участник узнавал о сообщении
        // через секунды после первого.
        let mut in_flight = tokio::task::JoinSet::new();
        for target in targets {
            if in_flight.len() >= 8 {
                let _ = in_flight.join_next().await;
            }
            let state = Arc::clone(&state);
            let notification = notification.clone();
            in_flight.spawn(async move {
                send_push(&state, &target, &notification).await;
            });
        }
        while in_flight.join_next().await.is_some() {}
    });
}

/// Members of `server` who may get a Web Push for a new message in `channel_id`: everyone
/// with view access to the channel who holds a Web Push subscription or an FCM token, minus the
/// sender. Whether each of their subscriptions is actually pushed is decided per device
/// in push.rs (`push_suppressed_for`). A live WebSocket used to exclude the member right
/// here, which let any open client of theirs — the Mac app, a frozen background tab —
/// silence every one of their devices.
///
/// Membership comes from the DB rather than `user_connections` on purpose — that is the
/// whole point. `deliver_server_message`'s WS loop can only ever reach users who are
/// already connected, so before this existed a channel message was completely invisible
/// to anyone currently offline, while a DM got a push from `deliver_to_user`.
///
/// Non-members are deliberately excluded even on a public server. The WS path lets them
/// read along (`resolve_server_message_viewers` admits non-members when `is_public != 0`),
/// but pushing to every account that ever registered is spam, not a notification.
pub(crate) async fn resolve_channel_push_targets(
    state: &Arc<AppState>,
    server: &ServerRecord,
    channel_id: &str,
    sender: &str,
    notify_user: &str,
) -> Result<Vec<String>, sqlx::Error> {
    let candidates: Vec<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT sm.username
         FROM server_members sm
         JOIN (SELECT username FROM push_subscriptions
               UNION SELECT username FROM fcm_tokens) ps ON ps.username = sm.username
         WHERE sm.server_id = ? AND sm.username != ?",
    )
    .bind(&server.id)
    .bind(sender)
    .fetch_all(&state.db)
    .await?;
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    // Комментарии канала: пуш только тому, на чей комментарий ответили; остальным — тишина.
    let comment_channel: Option<String> = sqlx::query_scalar::<_, Option<String>>(
        "SELECT comment_channel_id FROM spaces WHERE server_id = ?",
    )
    .bind(&server.id)
    .fetch_optional(&state.db)
    .await?
    .flatten();
    let candidates = if comment_channel.as_deref() == Some(channel_id) {
        limit_comment_push_candidates(candidates, notify_user)
    } else {
        candidates
    };
    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    resolve_server_message_viewers(state, server, channel_id, &candidates).await
}

/// Кандидаты пуша комментария: только адресат ответа (`notify_user`, логин автора комментария,
/// на который ответили). Без адресата или если адресат не среди кандидатов — никому.
pub(crate) fn limit_comment_push_candidates(candidates: Vec<String>, notify_user: &str) -> Vec<String> {
    let target = notify_user.trim();
    if target.is_empty() {
        return Vec::new();
    }
    candidates.into_iter().filter(|user| user == target).collect()
}

pub(crate) async fn can_access_message(
    state: &Arc<AppState>,
    msg: &Message,
    user: &str,
) -> Result<bool, sqlx::Error> {
    if msg.server_id.is_none() {
        return Ok(msg.sender == user || msg.receiver == user);
    }

    if let Some(server_id) = msg.server_id.as_deref() {
        if let Some((server, _role)) = get_server_access_context(&state.db, server_id, user).await?
        {
            if server.owner == user || msg.sender == user {
                return Ok(true);
            }
            if let Some(channel_id) = msg.channel_id.as_deref() {
                return can_access_channel(&state.db, server_id, channel_id, user, "view").await;
            }
            return Ok(server.is_public != 0);
        }
    }

    Ok(false)
}

pub(crate) async fn can_delete_message(
    state: &Arc<AppState>,
    msg: &Message,
    user: &str,
) -> Result<bool, sqlx::Error> {
    if msg.sender == user {
        return Ok(true);
    }

    if let Some(server_id) = msg.server_id.as_deref() {
        if let Some(server) = get_server_accessibility(&state.db, server_id).await? {
            if server.owner == user {
                return Ok(true);
            }
            let role = get_server_member_role(&state.db, server_id, user).await?;
            if can_manage_by_role(role.as_deref()) {
                return Ok(true);
            }
            if let Some(channel_id) = msg.channel_id.as_deref() {
                return can_access_channel(&state.db, server_id, channel_id, user, "manage").await;
            }
        }
    }

    Ok(false)
}

/// Pushed after a message row (and its file) are gone from the DB/disk, so
/// every other client currently looking at that conversation drops the
/// bubble live instead of only noticing on its next history reload — reload
/// happens to work today too (the row is simply absent), but that's a much
/// worse experience for the DM peer or channel viewers who are mid-scroll.
pub(crate) async fn broadcast_message_deleted_event(state: &Arc<AppState>, message: &Message) {
    let viewers = resolve_message_viewers(state, message).await;
    let anonymous = crate::spaces::is_anonymous_post(&state.db, message).await;
    for viewer in viewers {
        let sender = crate::spaces::mask_sender(anonymous, &viewer, &message.sender);
        let payload = serde_json::json!({
            "type": "message_deleted",
            "messageId": message.id,
            "sender": sender,
            "receiver": message.receiver,
            "serverId": message.server_id,
            "channelId": message.channel_id,
        });
        send_payload_to_user(state, &viewer, payload.to_string(), "message_deleted").await;
    }
}

pub(crate) async fn download_message(
    AxumPath(id): AxumPath<String>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    debug!("DOWNLOAD start id={} auth={}", id, auth_user);
    match sqlx::query_as::<_, Message>("SELECT * FROM messages WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.db)
        .await
    {
        Ok(m) => {
            debug!(
                "DOWNLOAD found id={} sender={} receiver={} filename={} server_id={:?} channel_id={:?}",
                m.id,
                m.sender,
                m.receiver,
                m.filename,
                m.server_id,
                m.channel_id
            );
            let allowed = can_access_message(&state, &m, &auth_user)
                .await
                .unwrap_or(false);
            if !allowed {
                warn!(
                    "Несанкционированное скачивание: {} пытается получить сообщение {}",
                    auth_user, id
                );
                return StatusCode::FORBIDDEN.into_response();
            }

            let conversation_scope = if let Some(server_id) = m.server_id.as_deref() {
                let channel_id = m.channel_id.as_deref().unwrap_or("");
                server_conversation_scope(server_id, channel_id)
            } else {
                dm_conversation_scope(&m.sender, &m.receiver)
            };
            let page = MessagePageQuery {
                limit: None,
                offset: None,
                since: None,
                newest_first: None,
                inline_archives: None,
            };
            let history_access = match resolve_history_access(
                &state.db,
                &auth_user,
                &page,
                &headers,
                Some(&conversation_scope),
            )
            .await
            {
                Ok(value) => value,
                Err(response) => return response,
            };
            if !history_access_matches(m.timestamp, &history_access) {
                return StatusCode::FORBIDDEN.into_response();
            }

            let path = state.uploads_dir.join(&m.filename);
            match fs::File::open(&path).await {
                Ok(file) => (
                    [
                        (
                            axum::http::header::CONTENT_TYPE,
                            HeaderValue::from_static("application/octet-stream"),
                        ),
                        (
                            axum::http::header::CONTENT_DISPOSITION,
                            HeaderValue::from_str(&format!(
                                "attachment; filename=\"{}\"",
                                m.filename
                            ))
                            .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
                        ),
                    ],
                    Body::from_stream(ReaderStream::new(file)),
                )
                    .into_response(),
                Err(e) => {
                    error!("Файл не найден на диске {}: {}", path.display(), e);
                    StatusCode::NOT_FOUND.into_response()
                }
            }
        }
        Err(e) => {
            warn!("DOWNLOAD not found id={} err={}", id, e);
            StatusCode::NOT_FOUND.into_response()
        }
    }
}

pub(crate) async fn delete_message(
    AxumPath(id): AxumPath<String>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
) -> impl IntoResponse {
    info!("DELETE_MESSAGE start id={} auth={}", id, auth_user);
    match sqlx::query_as::<_, Message>("SELECT * FROM messages WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.db)
        .await
    {
        Ok(m) => {
            let allowed = can_delete_message(&state, &m, &auth_user)
                .await
                .unwrap_or(false);
            // Приостановленному можно убрать своё, но не модерировать чужое: право
            // менеджера канала — та же власть, что и запись (аудит 2026-11-19).
            let suspended_moderating =
                m.sender != auth_user && crate::moderation::is_suspended(&state, &auth_user);
            if !allowed || suspended_moderating {
                warn!("DELETE_MESSAGE forbidden id={} auth={}", id, auth_user);
                return StatusCode::FORBIDDEN.into_response();
            }

            let path = state.uploads_dir.join(&m.filename);
            info!(
                "DELETE_MESSAGE removing id={} path={} sender={} receiver={}",
                id,
                path.display(),
                m.sender,
                m.receiver
            );

            let mut tx = match state.db.begin().await {
                Ok(tx) => tx,
                Err(e) => {
                    error!("Ошибка начала транзакции удаления сообщения {}: {}", id, e);
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            };

            if let Err(e) = sqlx::query("DELETE FROM reactions WHERE message_id = ?")
                .bind(&id)
                .execute(&mut *tx)
                .await
            {
                let _ = tx.rollback().await;
                error!("Ошибка удаления реакций сообщения {}: {}", id, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }

            if let Err(e) = sqlx::query("DELETE FROM messages WHERE id = ?")
                .bind(&id)
                .execute(&mut *tx)
                .await
            {
                let _ = tx.rollback().await;
                error!("Ошибка удаления сообщения {}: {}", id, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }

            if let Err(e) = tx.commit().await {
                error!("Ошибка фиксации удаления сообщения {}: {}", id, e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }

            // The archive is about to stop existing, so the chain has to be
            // told what it was *before* the file goes. The chain's own last
            // entry already knows the digest; hashing the file is the fallback
            // for messages that predate the chain, whose back-filled `create`
            // entry would otherwise point at nothing.
            let scope = conversation_scope_for(&m);
            let (payload_sha256, payload_size) =
                match hash_archive_on_disk(&path).await {
                    Some(hashed) => hashed,
                    None => last_payload_for_message(&state, &scope, &m.id).await,
                };

            fs::remove_file(&path).await.ok();
            record_message_event_best_effort(
                &state,
                &scope,
                &m.id,
                ChainEvent::Delete,
                &auth_user,
                &payload_sha256,
                payload_size,
            )
            .await;
            info!("Сообщение удалено: {} (автор: {})", id, auth_user);
            broadcast_message_deleted_event(&state, &m).await;
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => {
            warn!("DELETE_MESSAGE not found id={} err={}", id, e);
            StatusCode::NOT_FOUND.into_response()
        }
    }
}

/// Pushed after a message's archive has been replaced, so viewers swap the
/// bubble's contents live instead of showing the old text until their next
/// history reload. Carries no plaintext — clients re-download and decrypt the
/// new archive themselves, exactly as they do for a freshly received message.
pub(crate) async fn broadcast_message_edited_event(
    state: &Arc<AppState>,
    message: &Message,
    version: i64,
) {
    let viewers = resolve_message_viewers(state, message).await;
    let anonymous = crate::spaces::is_anonymous_post(&state.db, message).await;
    for viewer in viewers {
        let sender = crate::spaces::mask_sender(anonymous, &viewer, &message.sender);
        let payload = serde_json::json!({
            "type": "message_edited",
            "messageId": message.id,
            "sender": sender,
            "receiver": message.receiver,
            "serverId": message.server_id,
            "channelId": message.channel_id,
            "filename": message.filename,
            "keyVersion": message.key_version,
            "version": version,
        });
        send_payload_to_user(state, &viewer, payload.to_string(), "message_edited").await;
    }
}

/// `PUT /api/message/:id` — replaces a message's encrypted archive in place.
///
/// Only the author may edit. Channel managers can *delete* other people's
/// messages (see `can_delete_message`), but letting them rewrite the contents
/// under the original author's name would be forgery, and the hash chain would
/// faithfully record it as the author's own revision.
pub(crate) async fn edit_message(
    AxumPath(id): AxumPath<String>,
    AuthenticatedUser(auth_user): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    mut multipart: Multipart,
) -> impl IntoResponse {
    info!("EDIT_MESSAGE start id={} auth={}", id, auth_user);

    let existing = match sqlx::query_as::<_, Message>("SELECT * FROM messages WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.db)
        .await
    {
        Ok(m) => m,
        Err(e) => {
            warn!("EDIT_MESSAGE not found id={} err={}", id, e);
            return StatusCode::NOT_FOUND.into_response();
        }
    };

    if existing.sender != auth_user {
        warn!("EDIT_MESSAGE forbidden id={} auth={}", id, auth_user);
        return (StatusCode::FORBIDDEN, "Редактировать может только автор").into_response();
    }
    // Правка — запись. Автор, которого исключили из сервера или лишили права писать
    // в канал, не должен переписывать старые сообщения (аудит 2026-11-19).
    if let (Some(sid), Some(cid)) = (existing.server_id.as_deref(), existing.channel_id.as_deref()) {
        if !can_access_channel(&state.db, sid, cid, &auth_user, "send").await.unwrap_or(false) {
            warn!("EDIT_MESSAGE forbidden (no send) id={} auth={}", id, auth_user);
            return (StatusCode::FORBIDDEN, "Нет права писать в этот канал").into_response();
        }
    }
    // Правка пишет новый архив и звено hash chain — те же лимиты, что у загрузки
    // (общий счётчик МиБ ниже). Раньше правка шла без лимитов вовсе (аудит 2026-11-18).
    if !crate::rate_allow(&state, format!("edit:{}", auth_user.to_lowercase()), 120) {
        return (StatusCode::TOO_MANY_REQUESTS, "Слишком много правок. Повторите через минуту.").into_response();
    }

    // A fresh name rather than an overwrite: a reader that is mid-download of
    // the old archive keeps reading a complete file instead of one that changes
    // under it (and would then fail AES-GCM authentication).
    let new_filename = format!("{}.zali", Uuid::new_v4());
    let new_path = state.uploads_dir.join(&new_filename);
    let temp_path = state.uploads_dir.join(format!("{}.tmp", new_filename));

    let mut key_version: Option<i64> = None;
    let mut file_bytes: u64 = 0;
    let mut file_magic = Vec::with_capacity(8);
    let mut wrote_file = false;
    let mut digest = PayloadDigest::new();

    loop {
        match multipart.next_field().await {
            Ok(Some(field)) => {
                let name = field.name().unwrap_or("").to_string();
                match name.as_str() {
                    "key_version" | "keyVersion" => match field.text().await {
                        Ok(v) => {
                            key_version = v.trim().parse::<i64>().ok().filter(|value| *value > 0);
                        }
                        Err(e) => {
                            error!("EDIT_MESSAGE bad key_version id={}: {}", id, e);
                            return StatusCode::BAD_REQUEST.into_response();
                        }
                    },
                    "file" => {
                        let mut field = field;
                        digest = PayloadDigest::new();
                        file_bytes = 0;
                        file_magic.clear();
                        let mut out = match fs::File::create(&temp_path).await {
                            Ok(file) => file,
                            Err(e) => {
                                error!("EDIT_MESSAGE temp create failed id={}: {}", id, e);
                                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                            }
                        };
                        loop {
                            match field.chunk().await {
                                Ok(Some(chunk)) => {
                                    if file_magic.len() < 8 {
                                        let need = 8 - file_magic.len();
                                        file_magic
                                            .extend_from_slice(&chunk[..chunk.len().min(need)]);
                                    }
                                    file_bytes = file_bytes.saturating_add(chunk.len() as u64);
                                    digest.update(&chunk);
                                    if let Err(e) = out.write_all(&chunk).await {
                                        error!("EDIT_MESSAGE write failed id={}: {}", id, e);
                                        let _ = fs::remove_file(&temp_path).await;
                                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                                    }
                                }
                                Ok(None) => break,
                                Err(e) => {
                                    error!("EDIT_MESSAGE read failed id={}: {}", id, e);
                                    let _ = fs::remove_file(&temp_path).await;
                                    return StatusCode::BAD_REQUEST.into_response();
                                }
                            }
                        }
                        if let Err(e) = out.flush().await {
                            error!("EDIT_MESSAGE flush failed id={}: {}", id, e);
                            let _ = fs::remove_file(&temp_path).await;
                            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                        }
                        let mib = file_bytes.div_ceil(1024 * 1024).max(1) as usize;
                        if !crate::rate_allow_weighted(
                            &state,
                            format!("upload-mib:{}", auth_user.to_lowercase()),
                            mib,
                            UPLOAD_MIB_PER_HOUR,
                            std::time::Duration::from_secs(3600),
                        ) {
                            let _ = fs::remove_file(&temp_path).await;
                            return (StatusCode::TOO_MANY_REQUESTS, "Превышен объём загрузок за час").into_response();
                        }
                        wrote_file = true;
                    }
                    _ => {}
                }
            }
            Ok(None) => break,
            Err(e) => {
                error!("EDIT_MESSAGE multipart failed id={}: {}", id, e);
                if wrote_file {
                    let _ = fs::remove_file(&temp_path).await;
                }
                return StatusCode::BAD_REQUEST.into_response();
            }
        }
    }

    if !wrote_file || file_bytes == 0 {
        if wrote_file {
            let _ = fs::remove_file(&temp_path).await;
        }
        return (StatusCode::BAD_REQUEST, "Поле file обязательно").into_response();
    }

    if file_magic.len() < 8 || file_magic.as_slice() != b"ZALIMSSG" {
        warn!("EDIT_MESSAGE bad magic id={} auth={}", id, auth_user);
        let _ = fs::remove_file(&temp_path).await;
        return (
            StatusCode::BAD_REQUEST,
            "Неверная сигнатура архива (ожидается ZALIMSSG)",
        )
            .into_response();
    }

    if let Err(e) = fs::rename(&temp_path, &new_path).await {
        error!("EDIT_MESSAGE rename failed id={}: {}", id, e);
        let _ = fs::remove_file(&temp_path).await;
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    let key_version = key_version.or(existing.key_version).unwrap_or(2);
    // Guarded on `filename` so a lost race between two concurrent edits updates
    // the row once: the loser sees 0 rows affected and drops its own archive
    // instead of overwriting the winner's and orphaning it on disk.
    let updated = sqlx::query("UPDATE messages SET filename = ?, key_version = ? WHERE id = ? AND filename = ?")
        .bind(&new_filename)
        .bind(key_version)
        .bind(&id)
        .bind(&existing.filename)
        .execute(&state.db)
        .await;

    match updated {
        Ok(result) if result.rows_affected() == 1 => {}
        Ok(_) => {
            warn!("EDIT_MESSAGE lost race id={} auth={}", id, auth_user);
            let _ = fs::remove_file(&new_path).await;
            return (StatusCode::CONFLICT, "Сообщение изменилось, повторите").into_response();
        }
        Err(e) => {
            error!("EDIT_MESSAGE db update failed id={}: {}", id, e);
            let _ = fs::remove_file(&new_path).await;
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    let _ = fs::remove_file(state.uploads_dir.join(&existing.filename)).await;

    let msg = Message {
        filename: new_filename.clone(),
        key_version: Some(key_version),
        ..existing
    };

    let (payload_sha256, payload_size) = digest.finish();
    let version = match record_message_event(
        &state,
        &conversation_scope_for(&msg),
        &msg.id,
        ChainEvent::Edit,
        &auth_user,
        &payload_sha256,
        payload_size,
    )
    .await
    {
        Ok(entry) => entry.version,
        Err(e) => {
            error!("HASH_CHAIN edit append failed id={}: {}", msg.id, e);
            -1
        }
    };

    info!(
        "EDIT_MESSAGE complete id={} file={} bytes={} version={}",
        msg.id, new_filename, file_bytes, version
    );
    broadcast_message_edited_event(&state, &msg, version).await;

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "id": msg.id,
            "filename": new_filename,
            "keyVersion": key_version,
            "version": version,
        })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    #[test]
    fn comment_push_goes_only_to_the_replied_user() {
        let members = vec!["alice".to_string(), "bob".to_string(), "carol".to_string()];
        assert_eq!(super::limit_comment_push_candidates(members.clone(), "bob"), vec!["bob".to_string()]);
        // Без адресата или с адресатом не из кандидатов — никому.
        assert!(super::limit_comment_push_candidates(members.clone(), "").is_empty());
        assert!(super::limit_comment_push_candidates(members, "dave").is_empty());
    }

    use super::*;
    use crate::{build_app_state, Config};
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    async fn test_state() -> Arc<AppState> {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "zali-push-targets-test-{}-{}",
            std::process::id(),
            n
        ));
        build_app_state(dir, Config::from_env()).await
    }

    /// Builds a private server owned by `owner` with one text channel and the given
    /// members, and returns the record `resolve_channel_push_targets` expects.
    async fn seed_server(
        state: &Arc<AppState>,
        owner: &str,
        members: &[(&str, &str)],
    ) -> (ServerRecord, String) {
        let server_id = format!("srv-{}", uuid::Uuid::new_v4());
        let channel_id = format!("{}-general", server_id);
        sqlx::query(
            "INSERT INTO servers (id, name, description, icon, color, join_link, owner, is_public)
             VALUES (?, 'PushTest', '', 'P', '#cbff00', '', ?, 0)",
        )
        .bind(&server_id)
        .bind(owner)
        .execute(&state.db)
        .await
        .expect("insert server");

        sqlx::query(
            "INSERT INTO channels (id, server_id, name, topic, kind, position)
             VALUES (?, ?, 'general', '', 'text', 0)",
        )
        .bind(&channel_id)
        .bind(&server_id)
        .execute(&state.db)
        .await
        .expect("insert channel");

        for (username, role) in members {
            sqlx::query(
                "INSERT INTO server_members (server_id, username, role) VALUES (?, ?, ?)",
            )
            .bind(&server_id)
            .bind(username)
            .bind(role)
            .execute(&state.db)
            .await
            .expect("insert member");
        }

        let server = sqlx::query_as::<_, ServerRecord>(
            "SELECT id, name, description, icon, color, join_link, owner, is_public, created_at
             FROM servers WHERE id = ?",
        )
        .bind(&server_id)
        .fetch_one(&state.db)
        .await
        .expect("load server");

        (server, channel_id)
    }

    async fn add_push_subscription(state: &Arc<AppState>, username: &str) {
        sqlx::query(
            "INSERT INTO push_subscriptions (id, username, endpoint, p256dh, auth, device_id)
             VALUES (?, ?, ?, 'p256dh', 'auth', ?)",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(username)
        .bind(format!("https://push.example/{}", uuid::Uuid::new_v4()))
        .bind(format!("dev-{}", username))
        .execute(&state.db)
        .await
        .expect("insert push subscription");
    }

    #[tokio::test]
    async fn channel_push_targets_exclude_the_sender_and_include_other_subscribed_members() {
        let state = test_state().await;
        let (server, channel_id) = seed_server(
            &state,
            "owner",
            &[("owner", "owner"), ("alice", "member"), ("bob", "member")],
        )
        .await;
        for member in ["owner", "alice", "bob"] {
            add_push_subscription(&state, member).await;
        }

        let targets = resolve_channel_push_targets(&state, &server, &channel_id, "alice", "")
            .await
            .expect("resolve targets");

        assert!(
            !targets.contains(&"alice".to_string()),
            "the sender must never be pushed their own message, got {:?}",
            targets
        );
        assert!(targets.contains(&"bob".to_string()), "got {:?}", targets);
        assert!(targets.contains(&"owner".to_string()), "got {:?}", targets);
    }

    #[tokio::test]
    async fn channel_push_targets_keep_members_that_hold_a_live_connection() {
        let state = test_state().await;
        let (server, channel_id) = seed_server(
            &state,
            "owner",
            &[("owner", "owner"), ("alice", "member"), ("bob", "member")],
        )
        .await;
        add_push_subscription(&state, "bob").await;

        // bob's Mac app is open. That must not silence his phone: whether a given
        // subscription is pushed is decided per device in push.rs.
        let (tx, _rx) = tokio::sync::mpsc::channel(4);
        state
            .user_connections
            .entry("bob".to_string())
            .or_default()
            .push(tx);

        let targets = resolve_channel_push_targets(&state, &server, &channel_id, "alice", "")
            .await
            .expect("resolve targets");

        assert_eq!(targets, vec!["bob".to_string()]);
    }

    #[tokio::test]
    async fn channel_push_targets_skip_members_without_a_subscription() {
        let state = test_state().await;
        let (server, channel_id) = seed_server(
            &state,
            "owner",
            &[("owner", "owner"), ("alice", "member"), ("bob", "member")],
        )
        .await;
        add_push_subscription(&state, "owner").await;

        let targets = resolve_channel_push_targets(&state, &server, &channel_id, "alice", "")
            .await
            .expect("resolve targets");

        assert_eq!(targets, vec!["owner".to_string()]);
    }

    #[tokio::test]
    async fn channel_push_targets_include_members_with_only_an_android_fcm_token() {
        let state = test_state().await;
        let (server, channel_id) = seed_server(
            &state,
            "owner",
            &[("owner", "owner"), ("alice", "member"), ("bob", "member")],
        )
        .await;
        crate::upsert_fcm_token(&state, "bob", "dev-bob-phone", "fcm-token-bob")
            .await
            .expect("fcm token");

        let targets = resolve_channel_push_targets(&state, &server, &channel_id, "alice", "")
            .await
            .expect("resolve targets");

        assert_eq!(targets, vec!["bob".to_string()]);
    }

    #[tokio::test]
    async fn channel_push_targets_never_include_non_members() {
        let state = test_state().await;
        let (server, channel_id) =
            seed_server(&state, "owner", &[("owner", "owner"), ("alice", "member")]).await;
        for username in ["owner", "alice", "stranger"] {
            add_push_subscription(&state, username).await;
        }

        let targets = resolve_channel_push_targets(&state, &server, &channel_id, "alice", "")
            .await
            .expect("resolve targets");

        assert!(
            !targets.contains(&"stranger".to_string()),
            "only members of the server may be pushed, got {:?}",
            targets
        );
        assert_eq!(targets, vec!["owner".to_string()]);
    }

    fn make_message(
        id: &str,
        sender: &str,
        receiver: &str,
        server_id: Option<&str>,
        channel_id: Option<&str>,
    ) -> Message {
        Message {
            id: id.to_string(),
            client_id: None,
            sender: sender.to_string(),
            receiver: receiver.to_string(),
            filename: "test.zali".to_string(),
            timestamp: chrono::Utc::now(),
            key_version: None,
            server_id: server_id.map(str::to_string),
            channel_id: channel_id.map(str::to_string),
        }
    }

    #[tokio::test]
    async fn can_delete_message_allows_sender_denies_others_in_dm() {
        let state = test_state().await;
        let msg = make_message("m1", "alice", "bob", None, None);

        assert!(can_delete_message(&state, &msg, "alice").await.unwrap());
        assert!(!can_delete_message(&state, &msg, "bob").await.unwrap());
        assert!(!can_delete_message(&state, &msg, "carol").await.unwrap());
    }

    #[tokio::test]
    async fn can_delete_message_allows_channel_managers_but_not_plain_members() {
        let state = test_state().await;
        let (server, channel_id) = seed_server(
            &state,
            "owner",
            &[
                ("owner", "owner"),
                ("mod", "admin"),
                ("alice", "member"),
                ("bob", "member"),
            ],
        )
        .await;
        let msg = make_message("m1", "alice", "alice", Some(&server.id), Some(&channel_id));

        assert!(
            can_delete_message(&state, &msg, "alice").await.unwrap(),
            "the author can always delete their own message"
        );
        assert!(
            can_delete_message(&state, &msg, "owner").await.unwrap(),
            "the server owner can delete any channel message"
        );
        assert!(
            can_delete_message(&state, &msg, "mod").await.unwrap(),
            "an admin-role member can delete any channel message"
        );
        assert!(
            !can_delete_message(&state, &msg, "bob").await.unwrap(),
            "a plain member cannot delete someone else's message"
        );
    }
}
