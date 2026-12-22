//! WebSocket connection lifecycle and JSON broadcast/send helpers.

use crate::{
    handle_voice_event, leave_voice_room, send_voice_room_snapshot_to_user,
    AppState, AuthenticatedUser, VoiceLeave,
};
use axum::{
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::mpsc;
use tracing::{info, trace, warn};

/// Служебное сообщение в канал сокета: «закройся». Не JSON, поэтому с реальным
/// исходящим событием не совпадёт.
pub(crate) const WS_CLOSE_SENTINEL: &str = "\u{0}zali:close";

/// Сколько ждём, пока запись кадра в сокет уйдёт в ядро. Запись без предела вешала
/// цикл соединения на мёртвом пути (ноутбук уснул, телефон сменил сеть) до таймаута
/// TCP — на Linux до ~15 минут; всё это время очередь соединения копилась и кадры
/// выбрасывались, а клиент, раз сокет «жив», не догружал пропущенное.
const WS_WRITE_TIMEOUT: Duration = Duration::from_secs(15);

/// Тишина на входе, после которой соединение считается мёртвым. Все клиенты шлют
/// своё `ping` раз в 25 с, а браузер и URLSession/OkHttp ещё и сами отвечают Pong на
/// наш Ping раз в 20 с — 3 минуты без единого входящего кадра живой сокет не даёт.
/// (Прежний таймаут 70 с снимал здоровые соединения, пока у части клиентов не было
/// своего heartbeat: tokio-tungstenite не отправлял Pong без записи.)
const WS_INBOUND_SILENCE: Duration = Duration::from_secs(180);

/// Сколько ждём места в очереди для команды «закройся» переполненному соединению.
const WS_CLOSE_ENQUEUE_TIMEOUT: Duration = Duration::from_secs(30);

/// Закрывает соединение, чья очередь переполнена: «закройся» встаёт в очередь
/// следом за уже накопленным, когда освободится место. Так соединение не остаётся
/// «живым» с дырой: клиент переподключается, и догрузка после реконнекта приносит
/// выброшенное. Если сокет не разгребается вовсе, его снимет `WS_WRITE_TIMEOUT` —
/// тогда `send` вернёт ошибку и ждать нечего.
fn close_overflowed_connection(conn: mpsc::Sender<String>) {
    tokio::spawn(async move {
        let _ = tokio::time::timeout(
            WS_CLOSE_ENQUEUE_TIMEOUT,
            conn.send(WS_CLOSE_SENTINEL.to_string()),
        )
        .await;
    });
}

/// Отправка кадра в сокет с пределом времени (`WS_WRITE_TIMEOUT`). `false` — сокет
/// мёртв или не принимает: соединение надо закрыть.
async fn send_frame(socket: &mut WebSocket, frame: WsMessage) -> bool {
    matches!(
        tokio::time::timeout(WS_WRITE_TIMEOUT, socket.send(frame)).await,
        Ok(Ok(()))
    )
}

/// Закрывает все живые WebSocket пользователя. Авторизация WS проверяется только на
/// хендшейке, поэтому без этого смена пароля, выход «везде», отзыв устройства и
/// блокировка оставляли открытый сокет (с украденным токеном) рабочим навсегда
/// (аудит 2026-11-18). Клиенты с действующим токеном сразу переподключаются.
pub(crate) fn disconnect_user_sockets(state: &AppState, username: &str) {
    if let Some((_, conns)) = state.user_connections.remove(username) {
        info!("[WS] '{}': закрываю {} соединений (сессия отозвана)", username, conns.len());
        for tx in conns {
            // Очередь полна — «закройся» потерялся бы, и сокет с отозванной сессией
            // остался бы рабочим. Ждём места (или смерти сокета).
            if let Err(tokio::sync::mpsc::error::TrySendError::Full(_)) =
                tx.try_send(WS_CLOSE_SENTINEL.to_string())
            {
                close_overflowed_connection(tx);
            }
        }
    }
}

pub(crate) async fn broadcast_json(state: &Arc<AppState>, payload: String) {
    let viewers: Vec<String> = state
        .user_connections
        .iter()
        .map(|entry| entry.key().clone())
        .collect();
    for viewer in viewers {
        send_payload_to_user(state, &viewer, payload.clone(), "broadcast_json").await;
    }
}

pub(crate) async fn send_payload_to_user(
    state: &Arc<AppState>,
    username: &str,
    payload: String,
    label: &str,
) -> usize {
    let senders = if let Some(mut conns) = state.user_connections.get_mut(username) {
        conns.retain(|conn| !conn.is_closed());
        conns.iter().cloned().collect::<Vec<_>>()
    } else {
        Vec::new()
    };

    if senders.is_empty() {
        return 0;
    }

    let mut sent = 0usize;
    let mut failed = false;
    for conn in senders {
        match conn.try_send(payload.clone()) {
            Ok(()) => sent += 1,
            Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                // Очередь полна (медленный или мёртвый получатель). Кадр выброшен — и
                // раньше соединение оставалось зарегистрированным: клиент считал себя
                // подключённым, а выброшенное сообщение появлялось только после
                // следующего обрыва (догрузка запускается переподключением). Теперь
                // соединение снимается с рассылки и закрывается вслед за накопленным
                // (close_overflowed_connection): клиент переподключится и догрузит.
                // Простое удаление из реестра, как было до этого, не годилось — задача
                // сокета держит свой `tx` и не узнавала, что её больше не кормят.
                failed = true;
                if let Some(mut conns) = state.user_connections.get_mut(username) {
                    conns.retain(|existing| !existing.same_channel(&conn));
                }
                warn!(
                    "WS send buffer full label={} username={} payload dropped, closing connection for catch-up",
                    label, username
                );
                close_overflowed_connection(conn);
            }
            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                failed = true;
                if let Some(mut conns) = state.user_connections.get_mut(username) {
                    conns.retain(|existing| !existing.same_channel(&conn) && !existing.is_closed());
                }
            }
        }
    }

    if failed {
        if let Some(mut conns) = state.user_connections.get_mut(username) {
            conns.retain(|conn| !conn.is_closed());
        }
        warn!(
            "WS send had closed/slow receivers label={} username={} sent={}",
            label, username, sent
        );
    }

    sent
}

pub(crate) async fn broadcast_avatar_event(
    state: &Arc<AppState>,
    username: &str,
    deleted: bool,
    updated_at: Option<DateTime<Utc>>,
) {
    let payload = serde_json::json!({
        "type": if deleted { "avatar_deleted" } else { "avatar_updated" },
        "username": username,
        "deleted": deleted,
        "updated_at": updated_at.map(|dt| dt.to_rfc3339()),
    });
    // Только тем, кто и так видит человека (контакты, собеседники, соседи по
    // серверам — аудитория присутствия), и его собственным устройствам. Раньше
    // событие уходило всем подключённым: любой узнавал, когда незнакомец меняет
    // аватар (аудит 2026-11-18). Остальные увидят новый аватар при следующей загрузке.
    let audience = crate::presence::presence_audience(state, username).await;
    let payload = payload.to_string();
    send_payload_to_user(state, username, payload.clone(), "avatar").await;
    for viewer in audience.iter().filter(|viewer| viewer.as_str() != username) {
        send_payload_to_user(state, viewer, payload.clone(), "avatar").await;
    }
}

/// Состав сервера изменился (каналы, их порядок и права): всем участникам, которые
/// сейчас онлайн, уходит `server_structure_changed` — клиент перечитывает список
/// серверов. Без события новый канал появлялся у остальных только после
/// перезапуска приложения. Тело не содержит данных канала: права на просмотр
/// различаются по ролям, а клиент всё равно получит свой срез обычным GET.
pub(crate) async fn broadcast_server_structure(state: &Arc<AppState>, server_id: &str) {
    let members = server_audience(state, server_id).await;
    send_server_structure(state, server_id, &members).await;
}

/// Участники сервера и его владелец. Перед удалением сервера список снимают заранее:
/// после удаления спрашивать уже не у кого.
pub(crate) async fn server_audience(state: &Arc<AppState>, server_id: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT username FROM server_members WHERE server_id = ?1
         UNION
         SELECT owner FROM servers WHERE id = ?1",
    )
    .bind(server_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_else(|e| {
        warn!("Не удалось прочитать участников сервера {} для события структуры: {}", server_id, e);
        Vec::new()
    })
}

/// До скольких участников перемену состава узнают все. Дальше — только те, кто управляет:
/// каждое событие — это перечитывание списка серверов, и в большом канале каждый новый
/// подписчик заставлял бы делать это всех остальных.
const MEMBERSHIP_BROADCAST_MAX: usize = 50;

/// Кто-то вошёл, вышел, исключён или сменил роль. Сам он (`affected`) узнаёт всегда, даже
/// если уже не участник: иначе исключённый видел бы группу до перезапуска.
pub(crate) async fn broadcast_server_membership(state: &Arc<AppState>, server_id: &str, affected: &str) {
    let mut audience = server_audience(state, server_id).await;
    if audience.len() > MEMBERSHIP_BROADCAST_MAX {
        audience = sqlx::query_scalar(
            "SELECT owner FROM servers WHERE id = ?1
             UNION
             SELECT m.username FROM server_members m
             LEFT JOIN server_roles r ON r.server_id = m.server_id AND r.role_id = m.role
             WHERE m.server_id = ?1 AND (m.role IN ('owner', 'admin') OR r.can_manage = 1)",
        )
        .bind(server_id)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();
    }
    if !audience.iter().any(|name| name == affected) {
        audience.push(affected.to_string());
    }
    send_server_structure(state, server_id, &audience).await;
}

pub(crate) async fn send_server_structure(state: &Arc<AppState>, server_id: &str, members: &[String]) {
    let payload = serde_json::json!({
        "type": "server_structure_changed",
        "serverId": server_id,
    })
    .to_string();
    for name in members {
        if state.user_connections.contains_key(name) {
            send_payload_to_user(state, name, payload.clone(), "server_structure").await;
        }
    }
}

/// Состав голосовых каналов сервера изменился (вошёл, вышел, перешёл, включил камеру):
/// всем участникам сервера, кто сейчас онлайн, уходит `server_voice_changed`. Комнатные
/// `voice_room_state` получают только сидящие в комнате, а список «кто в канале» в боковой
/// панели у остальных раньше обновлялся опросом раз в 5 с — отсюда задержка перехода и
/// «призрак» в старом канале. Тело без данных: клиент перечитывает свой срез обычным GET
/// (права на просмотр канала зависят от роли).
pub(crate) async fn broadcast_server_voice_changed(state: &Arc<AppState>, server_id: &str) {
    let members: Vec<String> = match sqlx::query_scalar(
        "SELECT username FROM server_members WHERE server_id = ?
         UNION
         SELECT owner FROM servers WHERE id = ?",
    )
    .bind(server_id)
    .bind(server_id)
    .fetch_all(&state.db)
    .await
    {
        Ok(members) => members,
        Err(e) => {
            warn!("Не удалось прочитать участников сервера {} для события голоса: {}", server_id, e);
            return;
        }
    };
    let payload = serde_json::json!({
        "type": "server_voice_changed",
        "serverId": server_id,
    })
    .to_string();
    for name in members {
        if state.user_connections.contains_key(&name) {
            send_payload_to_user(state, &name, payload.clone(), "server_voice").await;
        }
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct PublishAnnouncementRequest {
    text: String,
}

/// Pushes a short banner into every connected client's titlebar (replacing the
/// brand/chat name there — see `.tb-announce` in style.css and
/// `dispatchRealtimeEvent`/`showTitlebarAnnouncement` in state_sync.js), until
/// the viewer dismisses it with the close button. Broadcast-only, not
/// persisted anywhere — same tradeoff as `broadcast_avatar_event`: a client
/// that connects (or reconnects) after this fires never sees it.
///
/// Gated on the same `RELEASE_ADMIN_TOKEN` as `/api/version` rather than a
/// second secret — both are the same "operator, not a user" trust level, and
/// this crate already never has both unset independently in practice (either
/// releases are being published from this box or they're not).
///
/// No native shell changes needed for this: unrecognized WS `type` values are
/// already forwarded to JS verbatim by macOS/Windows (`onRealtimeEvent`/
/// `dispatch_ui_event(..., RealtimeEvent, ...)`), which is exactly what that
/// passthrough exists for.
pub(crate) async fn publish_announcement(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PublishAnnouncementRequest>,
) -> impl IntoResponse {
    if !crate::operator_authorized(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }

    let text = body.text.trim();
    if text.is_empty() || text.chars().count() > 240 {
        return StatusCode::BAD_REQUEST.into_response();
    }

    let payload = serde_json::json!({
        "type": "titlebar_announcement",
        "text": text,
    });
    broadcast_json(&state, payload.to_string()).await;
    info!("Разослано объявление в титлбар: {:?}", text);
    StatusCode::NO_CONTENT.into_response()
}

pub(crate) async fn send_json_to_user(
    state: &Arc<AppState>,
    username: &str,
    mut payload: serde_json::Value,
) {
    let event_type = payload["type"].as_str().unwrap_or_default().to_string();
    // Every voice event the server itself produces gets a `vid`, once per call, so
    // all of this user's sockets receive the SAME one. The native shells forward
    // voice_* from both their voice socket and their message socket, and the client
    // drops repeats by `vid` (isDuplicateVoiceEvent) — but only events a client had
    // sent carried one. Everything the server makes up on its own (invite, accepted,
    // room state, error, call ended) went through once per socket. Production,
    // 2026-09-10: one invite answered with twelve busy-rejects, one accept turned
    // into a burst of offers within the same second.
    if event_type.starts_with("voice_")
        && payload["vid"]
            .as_str()
            .map(|vid| vid.trim().is_empty())
            .unwrap_or(true)
    {
        if let Some(object) = payload.as_object_mut() {
            object.insert(
                "vid".to_string(),
                serde_json::Value::String(format!("srv:{}", uuid::Uuid::new_v4())),
            );
        }
    }
    let json = payload.to_string();
    if let Some(mut conns) = state.user_connections.get_mut(username) {
        conns.retain(|conn| !conn.is_closed());
        // Одна строка на отправку (ниже, с delivered), а не две: active_ws — в ней же.
        let active_ws = conns.len();
        drop(conns);
        let sent = send_payload_to_user(state, username, json, "send_json_to_user").await;
        // The count, not just the attempt. "We sent the offer" and "the offer
        // reached a socket" are different facts, and only the second one explains a
        // call that never answers: a connection entry can exist while every sender
        // in it is closed or its buffer is full, in which case this quietly
        // delivered to nobody. delivered=0 for a voice_signal is the single most
        // diagnostic line in the whole voice log.
        if event_type.starts_with("voice_") {
            if sent == 0 {
                warn!(
                    "[VOICE][SEND] to={} type={} delivered=0 roomId={} signalType={}",
                    username,
                    event_type,
                    payload["roomId"].as_str().unwrap_or_default(),
                    payload["signal"]["type"].as_str().unwrap_or_default()
                );
            } else {
                info!(
                    "[VOICE][SEND] to={} type={} delivered={}/{} roomId={} roomType={} signalType={} target={} inviter={}",
                    username,
                    event_type,
                    sent,
                    active_ws,
                    payload["roomId"].as_str().unwrap_or_default(),
                    payload["roomType"].as_str().unwrap_or_default(),
                    payload["signal"]["type"].as_str().unwrap_or_default(),
                    payload["target"].as_str().unwrap_or_default(),
                    payload["inviter"].as_str().unwrap_or_default()
                );
            }
        }
    } else if event_type.starts_with("voice_") {
        warn!(
            "[VOICE][SEND] to={} type={} no_connection_entry roomId={} roomType={}",
            username,
            event_type,
            payload["roomId"].as_str().unwrap_or_default(),
            payload["roomType"].as_str().unwrap_or_default()
        );
    }
}

/// Входящий кадр от клиента: сигналинг и события присутствия — килобайты.
const WS_MAX_INBOUND_BYTES: usize = 256 * 1024;
const WS_MAX_CONNECTIONS_PER_USER: usize = 24;
/// Входящих событий за окно на соединение; сверх — отбрасываются. ICE-кандидаты
/// звонка приходят пачками по несколько десятков, поэтому порог с запасом.
const WS_INBOUND_WINDOW: Duration = Duration::from_secs(10);
const WS_INBOUND_MAX_PER_WINDOW: u32 = 400;

pub(crate) async fn ws_handler(
    ws: WebSocketUpgrade,
    AuthenticatedUser(username): AuthenticatedUser,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> impl IntoResponse {
    // Нативные оболочки называют устройство заголовком апгрейда; браузер — кадрами.
    let device_id = crate::header_device_id(&headers);
    let phone = crate::presence::is_phone_client(&headers);
    // Отозванное устройство не получает живой канал (его JWT аккаунтный и сам по себе
    // не гаснет при отзыве).
    if let Some(device) = device_id.as_deref() {
        let revoked: Option<i64> = sqlx::query_scalar(
            "SELECT revoked FROM account_devices WHERE owner = ? AND device_id = ? LIMIT 1",
        )
        .bind(&username)
        .bind(device)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);
        if revoked.unwrap_or(0) != 0 {
            warn!("WS upgrade refused: revoked device username={} device={}", username, device);
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    // Предел соединений на человека: нормальному пользователю хватает пары
    // вкладок и устройств, остальное — утечка либо попытка занять память.
    let open_connections = state
        .user_connections
        .get(&username)
        .map(|conns| conns.iter().filter(|c| !c.is_closed()).count())
        .unwrap_or(0);
    if open_connections >= WS_MAX_CONNECTIONS_PER_USER {
        warn!("WS upgrade refused: too many connections username={} open={}", username, open_connections);
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    info!(
        "WS upgrade accepted username={} active_ws={} voice_rooms={}",
        username,
        state.user_connections.len(),
        state.voice_rooms.len()
    );
    // Клиент шлёт сюда только небольшие JSON-события (сигналинг, присутствие);
    // по умолчанию библиотека принимает кадры до 16 МиБ и сообщения до 64 МиБ.
    ws.max_message_size(WS_MAX_INBOUND_BYTES)
        .max_frame_size(WS_MAX_INBOUND_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, state, username, device_id, phone))
}

pub(crate) async fn handle_socket(
    mut socket: WebSocket,
    state: Arc<AppState>,
    username: String,
    device_id: Option<String>,
    phone: bool,
) {
    let capacity = state.config.ws_channel_capacity;
    let (tx, mut rx) = mpsc::channel::<String>(capacity);

    state
        .user_connections
        .entry(username.clone())
        .or_default()
        .push(tx.clone());
    // Для решения «слать ли Web Push на это устройство» — см. push.rs::push_suppressed_for.
    let was_online = crate::presence::is_online(&state, &username);
    let was_phone = crate::presence::on_phone(&state, &username);
    let presence_id = crate::register_connection_presence(&state, &username);
    crate::set_connection_device(&state, presence_id, device_id.as_deref());
    if let Some(mut entry) = state.push_presence.get_mut(&presence_id) {
        entry.phone = phone;
    }
    // «В сети» у собеседников загорается сразу (presence.rs).
    crate::presence::connection_opened(&state, &username, was_online, was_phone);

    info!(
        "[WS] '{}' подключился (voice_rooms={}, active_ws={})",
        username,
        state.voice_rooms.len(),
        state.user_connections.len()
    );

    send_voice_room_snapshot_to_user(&state, &username).await;
    // Кто из друзей и соседей по серверам сейчас во что играет — см. activity.rs.
    crate::activity::send_activity_snapshot_to_user(&state, &username).await;
    // Запросы «Восстановить переписку», ждавшие, пока этот человек появится в сети.
    crate::history_recovery::send_pending_to_connection(&state, &username, &tx).await;

    // Server-initiated keepalive: a steady voice call generates no WebSocket
    // traffic of its own (media is P2P), and the client's own app-level ping is a
    // setInterval that browsers throttle in a hidden tab, so connections used to
    // drift past the reverse proxy's idle timeout. Protocol-level Ping frames are
    // answered by the browser's own stack without waking JS, so they survive that
    // throttling.
    //
    // The Ping stays; the 70s idle-timeout disconnect that used to sit alongside it
    // is gone. Judging liveness purely from inbound silence killed 27 healthy
    // connections in its first day, because not every client in the fleet answers a
    // Ping (a tokio-tungstenite read half queues Pong replies and never flushes them
    // unless the write half is polled). Dead connections are detected by the send
    // failing instead, which is what the `rx.recv()` arm below already does.
    let mut inbound_window_start = Instant::now();
    let mut inbound_in_window: u32 = 0;
    let mut last_inbound = Instant::now();
    let mut keepalive = tokio::time::interval(Duration::from_secs(20));
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // interval()'s first tick resolves immediately — consume it so a freshly opened
    // connection isn't pinged before it has been used for anything.
    keepalive.tick().await;

    loop {
        tokio::select! {
            _ = keepalive.tick() => {
                if last_inbound.elapsed() >= WS_INBOUND_SILENCE {
                    warn!(
                        "WS inbound silent for {}s, closing username={}",
                        last_inbound.elapsed().as_secs(),
                        username
                    );
                    break;
                }
                if !send_frame(&mut socket, WsMessage::Ping(Vec::new())).await {
                    warn!("WS keepalive ping failed username={}", username);
                    break;
                }
            }
            Some(msg) = rx.recv() => {
                if msg == WS_CLOSE_SENTINEL {
                    let _ = send_frame(&mut socket, WsMessage::Close(None)).await;
                    break;
                }
                trace!("WS outbound username={} bytes={}", username, msg.len());
                if !send_frame(&mut socket, WsMessage::Text(msg)).await {
                    warn!("WS outbound send failed username={}", username);
                    break;
                }
            }
            result = socket.recv() => {
                if matches!(result, Some(Ok(_))) {
                    // Proof of life for this socket's push presence (a pong counts).
                    crate::note_connection_inbound(&state, presence_id);
                    last_inbound = Instant::now();
                }
                match result {
                    Some(Ok(WsMessage::Text(_) | WsMessage::Binary(_) | WsMessage::Ping(_))) if {
                        // Скользящее окно на соединение: заливка событиями не должна
                        // гонять сервер по обработчикам и по базе. Бинарные кадры и
                        // ping тоже считаются: раньше они шли мимо окна без предела
                        // (каждый ping — pong, каждый бинарный кадр — строка в логе).
                        if inbound_window_start.elapsed() >= WS_INBOUND_WINDOW {
                            inbound_window_start = Instant::now();
                            inbound_in_window = 0;
                        }
                        inbound_in_window = inbound_in_window.saturating_add(1);
                        inbound_in_window > WS_INBOUND_MAX_PER_WINDOW
                    } => {
                        if inbound_in_window == WS_INBOUND_MAX_PER_WINDOW + 1 {
                            warn!("WS inbound flood, frames dropped username={}", username);
                        }
                    }
                    Some(Ok(WsMessage::Text(text))) => {
                        trace!("WS inbound username={} text_bytes={}", username, text.len());
                        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
                            if let Some(event_type) = value["type"].as_str() {
                                if event_type.starts_with("voice_") {
                                    // Keepalive комнаты и voice_state приходят от каждого участника
                                    // раз в несколько секунд — это DEBUG; события звонка — INFO.
                                    let periodic = value["keepalive"].as_bool().unwrap_or(false)
                                        || event_type == "voice_state";
                                    crate::logging::debug_or_info!(
                                        periodic,
                                        "[VOICE][WS-IN] user={} type={} roomId={} roomType={} to={} target={} inviter={} participants={}",
                                        username,
                                        event_type,
                                        value["roomId"].as_str().unwrap_or_default(),
                                        value["roomType"].as_str().unwrap_or_default(),
                                        value["to"].as_str().unwrap_or_default(),
                                        value["target"].as_str().unwrap_or_default(),
                                        value["inviter"].as_str().unwrap_or_default(),
                                        value["participants"]
                                            .as_array()
                                            .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(","))
                                            .unwrap_or_default(),
                                    );
                                    handle_voice_event(&state, &username, &value).await;
                                } else if event_type == "client_presence" {
                                    // The tab says whether the user is looking at the app
                                    // (web/src/interface/web_push.js) — see push.rs.
                                    crate::update_connection_presence(
                                        &state,
                                        presence_id,
                                        value["attended"].as_bool().unwrap_or(false),
                                        value["deviceId"].as_str(),
                                    );
                                } else if event_type == "client_view" {
                                    // Какой чат открыт перед глазами — при открытом чате
                                    // уведомлений нет нигде (device_activity.rs).
                                    crate::set_connection_device(
                                        &state,
                                        presence_id,
                                        value["deviceId"].as_str(),
                                    );
                                    crate::update_connection_view(
                                        &state,
                                        presence_id,
                                        value["conversation"].as_str(),
                                    );
                                } else if event_type == "client_idle" {
                                    // Сколько секунд назад на устройстве что-то делали —
                                    // маршрут уведомлений, см. device_activity.rs.
                                    crate::set_connection_device(
                                        &state,
                                        presence_id,
                                        value["deviceId"].as_str(),
                                    );
                                    if let (Some(device), Some(idle)) = (
                                        crate::connection_device(&state, presence_id),
                                        value["idleSeconds"].as_f64().filter(|idle| idle.is_finite()),
                                    ) {
                                        crate::note_device_activity(
                                            &state,
                                            &username,
                                            &device,
                                            idle.max(0.0) as u64,
                                            value["kind"].as_str(),
                                        );
                                    }
                                } else if event_type == "client_activity" {
                                    // Игровой статус: уже определён и отфильтрован настройкой
                                    // приватности на клиенте — см. activity.rs.
                                    crate::activity::set_connection_activity(
                                        &state,
                                        presence_id,
                                        &username,
                                        &value["activity"],
                                    )
                                    .await;
                                } else if event_type == "client_typing" {
                                    // «Печатает…» собеседнику лички — см. activity.rs.
                                    crate::activity::relay_typing(&state, &username, &value).await;
                                } else if event_type == "ping" {
                                    let pong = serde_json::json!({
                                        "type": "pong",
                                        "ts": Utc::now().timestamp_millis(),
                                    });
                                    if !send_frame(&mut socket, WsMessage::Text(pong.to_string())).await {
                                        warn!("WS pong send failed username={}", username);
                                        break;
                                    }
                                } else {
                                    trace!("WS inbound non-voice event username={} type={}", username, event_type);
                                }
                            }
                        } else {
                            warn!("WS inbound invalid JSON username={}", username);
                        }
                    }
                    Some(Ok(WsMessage::Binary(data))) => {
                        trace!("WS inbound binary frame ignored username={} bytes={}", username, data.len());
                    }
                    Some(Ok(WsMessage::Ping(data))) => {
                        trace!("WS ping username={} bytes={}", username, data.len());
                        let _ = send_frame(&mut socket, WsMessage::Pong(data)).await;
                    }
                    Some(Ok(WsMessage::Pong(_))) => {
                        trace!("WS pong username={}", username);
                    }
                    Some(Ok(WsMessage::Close(_))) | None => {
                        info!("WS close received username={}", username);
                        break;
                    }
                    Some(Err(e)) => {
                        warn!("WS recv error username={} err={}", username, e);
                        break;
                    }
                }
            }
        }
    }

    let was_phone = crate::presence::on_phone(&state, &username);
    // Вместе с записью присутствия уходит и игровой статус этого соединения.
    crate::activity::connection_closed(&state, presence_id, &username).await;
    crate::presence::connection_closed(&state, &username, was_phone);

    // Clean up closed senders
    if let Some(mut conns) = state.user_connections.get_mut(&username) {
        conns.retain(|c| !c.same_channel(&tx) && !c.is_closed());
    }
    state.user_connections.retain(|_, conns| !conns.is_empty());

    let has_active_connections = state
        .user_connections
        .get(&username)
        .map(|conns| !conns.is_empty())
        .unwrap_or(false);

    info!(
        "[WS] '{}' отключился (active_ws={}, voice_room={:?})",
        username,
        if has_active_connections { 1 } else { 0 },
        state
            .user_voice_rooms
            .get(&username)
            .map(|v| v.value().clone())
    );

    if !has_active_connections {
        let state_for_cleanup = state.clone();
        let username_for_cleanup = username.clone();
        tokio::spawn(async move {
            // Must outlast a reconnect, not a real departure: an explicit
            // voice_leave / voice_call_end still removes the participant
            // immediately, and a genuinely gone client is detected by the keepalive
            // above rather than by this timer.
            //
            // 12 s was shorter than a single reconnect; 45 s was shorter than a
            // real outage. What matters is that for a DM room this timer is not a
            // cleanup at all — leave_voice_room destroys the room and sends
            // voice_call_ended, which the surviving client treats as a hangup. So
            // an outage that the media layer would have ridden out (it restarts ICE
            // and recovers for minutes — see superviseVoiceLinks in interface.js)
            // was still ending the call from the server side, and neither party
            // could get it back. The native shells' WS backoff alone tops out at
            // ~30 s per attempt, so a one-minute network gap routinely lands past
            // 45 s. This window has to cover several failed attempts, not one.
            tokio::time::sleep(Duration::from_secs(150)).await;
            let still_connected = state_for_cleanup
                .user_connections
                .get(&username_for_cleanup)
                .map(|conns| !conns.is_empty())
                .unwrap_or(false);
            if still_connected {
                info!(
                    "[VOICE] '{}' reconnect before delayed cleanup, skip leave",
                    username_for_cleanup
                );
                return;
            }
            info!(
                "[VOICE] delayed cleanup for '{}' after ws close",
                username_for_cleanup
            );
            leave_voice_room(&state_for_cleanup, &username_for_cleanup, VoiceLeave::Implicit).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{build_app_state, Config};
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    async fn test_state() -> Arc<AppState> {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "zali-realtime-test-{}-{}",
            std::process::id(),
            n
        ));
        build_app_state(dir, Config::from_env()).await
    }

    #[tokio::test]
    async fn an_overflowed_connection_is_closed_so_the_client_catches_up() {
        let state = test_state().await;
        let (tx, mut rx) = mpsc::channel::<String>(2);
        state
            .user_connections
            .entry("bob".to_string())
            .or_default()
            .push(tx);

        assert_eq!(send_payload_to_user(&state, "bob", "one".into(), "test").await, 1);
        assert_eq!(send_payload_to_user(&state, "bob", "two".into(), "test").await, 1);
        // The queue is full: this frame is lost, so the connection must not stay
        // registered as if nothing happened.
        assert_eq!(send_payload_to_user(&state, "bob", "three".into(), "test").await, 0);
        let still_registered = state
            .user_connections
            .get("bob")
            .map(|conns| conns.len())
            .unwrap_or(0);
        assert_eq!(still_registered, 0, "overflowed connection stays in the fan-out");
        // Nothing more is dropped into it.
        assert_eq!(send_payload_to_user(&state, "bob", "four".into(), "test").await, 0);

        // What was queued is still delivered, then the socket is told to close.
        assert_eq!(rx.recv().await.as_deref(), Some("one"));
        assert_eq!(rx.recv().await.as_deref(), Some("two"));
        let close = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("close command enqueued once there is room");
        assert_eq!(close.as_deref(), Some(WS_CLOSE_SENTINEL));
    }

    #[tokio::test]
    async fn revoking_a_session_closes_even_a_full_socket() {
        let state = test_state().await;
        let (tx, mut rx) = mpsc::channel::<String>(1);
        tx.try_send("busy".into()).unwrap();
        state
            .user_connections
            .entry("eve".to_string())
            .or_default()
            .push(tx);
        disconnect_user_sockets(&state, "eve");
        assert_eq!(rx.recv().await.as_deref(), Some("busy"));
        let close = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("close command after the backlog");
        assert_eq!(close.as_deref(), Some(WS_CLOSE_SENTINEL));
    }
}
