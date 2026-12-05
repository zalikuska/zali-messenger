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

/// Закрывает все живые WebSocket пользователя. Авторизация WS проверяется только на
/// хендшейке, поэтому без этого смена пароля, выход «везде», отзыв устройства и
/// блокировка оставляли открытый сокет (с украденным токеном) рабочим навсегда
/// (аудит 2026-11-18). Клиенты с действующим токеном сразу переподключаются.
pub(crate) fn disconnect_user_sockets(state: &AppState, username: &str) {
    if let Some((_, conns)) = state.user_connections.remove(username) {
        info!("[WS] '{}': закрываю {} соединений (сессия отозвана)", username, conns.len());
        for tx in conns {
            let _ = tx.try_send(WS_CLOSE_SENTINEL.to_string());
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
                // Buffer is momentarily full (bursty/slow consumer). Drop just this
                // payload and KEEP the connection registered. Previously we removed
                // the sender here, but the socket task holds its own `tx` clone (used
                // for cleanup on disconnect), so the socket stayed open — the client
                // believed it was connected yet silently stopped receiving anything
                // until a manual reconnect. Genuinely dead sockets are still reaped by
                // the is_closed() sweep below and on the next delivery.
                failed = true;
                warn!(
                    "WS send buffer full label={} username={} payload dropped, connection kept",
                    label, username
                );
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
            warn!("Не удалось прочитать участников сервера {} для события структуры: {}", server_id, e);
            return;
        }
    };
    let payload = serde_json::json!({
        "type": "server_structure_changed",
        "serverId": server_id,
    })
    .to_string();
    for name in members {
        if state.user_connections.contains_key(&name) {
            send_payload_to_user(state, &name, payload.clone(), "server_structure").await;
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
        .on_upgrade(move |socket| handle_socket(socket, state, username, device_id))
}

pub(crate) async fn handle_socket(
    mut socket: WebSocket,
    state: Arc<AppState>,
    username: String,
    device_id: Option<String>,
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
    let presence_id = crate::register_connection_presence(&state, &username);
    crate::set_connection_device(&state, presence_id, device_id.as_deref());
    // «В сети» у собеседников загорается сразу (presence.rs).
    crate::presence::connection_opened(&state, &username, was_online);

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
    let mut keepalive = tokio::time::interval(Duration::from_secs(20));
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // interval()'s first tick resolves immediately — consume it so a freshly opened
    // connection isn't pinged before it has been used for anything.
    keepalive.tick().await;

    loop {
        tokio::select! {
            _ = keepalive.tick() => {
                if socket.send(WsMessage::Ping(Vec::new())).await.is_err() {
                    warn!("WS keepalive ping failed username={}", username);
                    break;
                }
            }
            Some(msg) = rx.recv() => {
                if msg == WS_CLOSE_SENTINEL {
                    let _ = socket.send(WsMessage::Close(None)).await;
                    break;
                }
                trace!("WS outbound username={} bytes={}", username, msg.len());
                if socket.send(WsMessage::Text(msg)).await.is_err() {
                    warn!("WS outbound send failed username={}", username);
                    break;
                }
            }
            result = socket.recv() => {
                if matches!(result, Some(Ok(_))) {
                    // Proof of life for this socket's push presence (a pong counts).
                    crate::note_connection_inbound(&state, presence_id);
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
                                    if socket.send(WsMessage::Text(pong.to_string())).await.is_err() {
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
                        let _ = socket.send(WsMessage::Pong(data)).await;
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

    // Вместе с записью присутствия уходит и игровой статус этого соединения.
    crate::activity::connection_closed(&state, presence_id, &username).await;
    crate::presence::connection_closed(&state, &username);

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
