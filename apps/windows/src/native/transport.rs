//! WebSocket transports: voice signaling and message stream, including
//! reconnect loops, WS request builders, and incoming-message notifications.

use serde_json::{json, Value};
use std::collections::VecDeque;
use std::time::{Duration, SystemTime};
use tao::event_loop::EventLoopProxy;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use futures_util::{Sink, SinkExt, StreamExt};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        client::IntoClientRequest,
        handshake::client::Response,
        http::{HeaderValue, Request},
        Message,
    },
    MaybeTlsStream, WebSocketStream,
};

use crate::native::{
    candidate_message_keys, dispatch_ui_event, forget_decrypted_message, process_history_record,
    trace, ApiSession, AppEvent, MessageConfig, UiBusEvent, VoiceConfig,
};

/// Свой пинг клиента. Сервер пингует сам каждые 20 с (server/src/realtime.rs), так
/// что на живом канале входящие кадры идут постоянно.
const WS_PING_INTERVAL: Duration = Duration::from_secs(25);
/// Сколько ждать хоть какого-то входящего кадра после своего пинга. Было 70 с —
/// обрыв без FIN (смена Wi-Fi, VPN, NAT) держал зелёный значок и глотал входящие
/// больше минуты. 20 с — как у macOS (`scheduleHeartbeat` в NetworkService.swift);
/// на живом канале pong приходит за RTT.
const WS_PONG_DEADLINE: Duration = Duration::from_secs(20);
/// После сна машины — короткая проверка: старое соединение почти всегда мертво
/// (NAT забыл трансляцию, nginx закрыл по keepalive), и ждать полный дедлайн незачем.
const WS_WAKE_PROBE_DEADLINE: Duration = Duration::from_secs(5);
/// Насколько настенные часы могут убежать за интервал пинга, прежде чем считать,
/// что машина спала. Монотонные часы tokio во сне на одних платформах стоят, на
/// других идут — настенные идут всегда.
const WS_SLEEP_GAP: Duration = Duration::from_secs(15);
/// TCP + TLS + апгрейд. Без предела хост, молча глотающий SYN, держал попытку до
/// системного таймаута TCP (~21 с на Windows), и всё это время очередной реконнект
/// не начинался. Тот же дедлайн, что у браузерного сокета (voice_transport.js).
const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Сокет, прожившийся меньше этого, считается «моргнувшим»: путь принял апгрейд и тут же
/// оборвал (мобильная сеть, провайдер, прокси). Раньше после каждого такого обрыва клиент
/// переподключался без паузы и сбрасывал бэкофф на успешном подключении — на плохом пути
/// это бесконечный цикл «подключено → разорвано» с интервалом в доли секунды (сервер видел
/// повторные «Connection reset without closing handshake» с жизнью в 60 мс–2 с).
/// Теперь короткая жизнь не сбрасывает бэкофф, и перед повтором выдерживается пауза.
const WS_STABLE_AFTER: Duration = Duration::from_secs(15);

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Подключение WS с отключённым Нейглом и дедлайном.
///
/// `connect_async` оставляет TCP_NODELAY выключенным, а почти всё, что клиент шлёт
/// в этот сокет, — мелкие кадры: ICE-кандидаты пачками, сигналинг, ping, события
/// присутствия. С Нейглом каждый следующий кадр ждёт ACK предыдущего, а Windows
/// задерживает ACK до 200 мс — ровно на пачке кандидатов при старте звонка.
async fn connect_ws(request: Request<()>) -> Result<(WsStream, Response), String> {
    match tokio::time::timeout(
        WS_CONNECT_TIMEOUT,
        connect_async_with_config(request, None, true),
    )
    .await
    {
        Ok(Ok(result)) => Ok(result),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err(format!(
            "connect timed out after {}s",
            WS_CONNECT_TIMEOUT.as_secs()
        )),
    }
}

/// Сторож ответа на пинг: дедлайн от САМОГО СТАРОГО неотвеченного пинга, который
/// снимает любой входящий кадр, плюс детектор сна по настенным часам.
struct PongWatchdog {
    deadline: Option<Instant>,
    last_tick_wall: SystemTime,
}

impl PongWatchdog {
    fn new() -> Self {
        Self {
            deadline: None,
            last_tick_wall: SystemTime::now(),
        }
    }

    fn on_inbound(&mut self) {
        self.deadline = None;
    }

    /// Зовётся на каждом тике пинга; `true` — между тиками машина спала.
    fn note_tick(&mut self) -> bool {
        let now = SystemTime::now();
        let gap = now
            .duration_since(self.last_tick_wall)
            .unwrap_or_default();
        self.last_tick_wall = now;
        gap > WS_PING_INTERVAL + WS_SLEEP_GAP
    }

    /// Взводит дедлайн; уже взведённый более ранний не отодвигается.
    fn arm(&mut self, within: Duration) {
        let at = Instant::now() + within;
        self.deadline = Some(self.deadline.map_or(at, |current| current.min(at)));
    }
}

/// Дедлайн как ветка `select!`: без дедлайна не завершается никогда.
async fn sleep_until_deadline(deadline: Option<Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending::<()>().await,
    }
}

pub(crate) fn websocket_request(
    ws_url: &str,
    auth_token: Option<&str>,
    device_id: Option<&str>,
) -> Result<Request<()>, String> {
    let mut request = ws_url.into_client_request().map_err(|e| e.to_string())?;
    if let Some(token) = auth_token
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        let auth_value =
            HeaderValue::from_str(&format!("Bearer {}", token)).map_err(|e| e.to_string())?;
        request.headers_mut().insert("Authorization", auth_value);
    }
    if let Some(device_id) = device_id
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        let device_value = HeaderValue::from_str(device_id).map_err(|e| e.to_string())?;
        request
            .headers_mut()
            .insert("X-Zali-Device-ID", device_value);
    }
    Ok(request)
}

pub(crate) fn voice_request(ws_url: &str, auth_token: Option<&str>) -> Result<Request<()>, String> {
    websocket_request(ws_url, auth_token, None)
}

pub(crate) fn message_request(current: &MessageConfig) -> Result<Request<()>, String> {
    websocket_request(
        &current.ws_url,
        current.auth_token.as_deref(),
        Some(current.current_device_id.as_str()),
    )
}

pub(crate) async fn send_voice_payload(
    writer: &mut (impl Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin),
    payload: &Value,
) -> Result<(), String> {
    let text = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    writer
        .send(Message::Text(text))
        .await
        .map_err(|e| e.to_string())
}

pub(crate) fn dispatch_voice_event(proxy: &EventLoopProxy<AppEvent>, payload: Value) {
    dispatch_ui_event(proxy, UiBusEvent::VoiceEvent, payload);
}

/// Tells the web layer that the voice signalling link went up or down.
///
/// The voice WebSocket lives entirely in here — JS never sees it, and never used
/// to learn that it had dropped and come back. That mattered: the server evicts a
/// participant whose socket stayed shut, and the only thing that put them back was
/// the client's 8-second presence keepalive, so every reconnect cost up to a full
/// keepalive period of being a ghost in the room. It also means every signal sent
/// while the link was down is simply gone, and nothing re-drove negotiation.
pub(crate) fn dispatch_voice_transport_state(
    proxy: &EventLoopProxy<AppEvent>,
    state: &str,
    reason: &str,
    queued: usize,
) {
    dispatch_voice_event(
        proxy,
        json!({
            "type": "voice_transport_state",
            "state": state,
            "reason": reason,
            "queued": queued,
        }),
    );
}

/// Reports a payload this transport will never deliver. Over the native bridge the
/// web layer's sendVoiceEvent is fire-and-forget and always reports success, so
/// without this an offer dropped here would leave that peer latched as "offered"
/// for the rest of the call.
pub(crate) fn dispatch_voice_send_failed(
    proxy: &EventLoopProxy<AppEvent>,
    payload: &Value,
    reason: &str,
) {
    dispatch_voice_event(
        proxy,
        json!({
            "type": "voice_send_failed",
            "eventType": payload.get("type").and_then(Value::as_str).unwrap_or_default(),
            // Which KIND of signal was lost. Without it the web layer had to treat
            // every dropped payload as a lost offer and unlatch the peer, forcing a
            // redundant renegotiation for what was usually one ICE candidate.
            "signalType": payload
                .get("signal")
                .and_then(|signal| signal.get("type"))
                .and_then(Value::as_str)
                .unwrap_or_default(),
            "to": payload.get("to").and_then(Value::as_str).unwrap_or_default(),
            "roomId": payload.get("roomId").and_then(Value::as_str).unwrap_or_default(),
            "reason": reason,
        }),
    );
}

pub(crate) fn dispatch_voice_log(proxy: &EventLoopProxy<AppEvent>, level: &str, msg: String) {
    dispatch_ui_event(
        proxy,
        UiBusEvent::AddLogEntry,
        json!({
            "type": level,
            "msg": msg,
            "ts": "",
        }),
    );
}

/// Карточка ZaliCoin несёт последней строкой служебный id операции
/// (`[zc-gift:…]` / `[zc-tx:…]`, см. web/src/interface/zalicoin.js). В тосте он
/// ничего не значит — хватает первой, человекочитаемой строки.
fn strip_coin_card_marker(text: &str) -> &str {
    if let Some((head, last)) = text.rsplit_once('\n') {
        let last = last.trim();
        if (last.starts_with("[zc-gift:") || last.starts_with("[zc-tx:")) && last.ends_with(']') {
            return head.trim_end();
        }
    }
    text
}

pub(crate) fn notification_body(text: &str, attachment_count: usize) -> String {
    let trimmed = strip_coin_card_marker(text.trim());
    if !trimmed.is_empty() {
        return trimmed.chars().take(180).collect();
    }
    if attachment_count == 1 {
        return "Вложение".to_string();
    }
    if attachment_count > 1 {
        return format!("Вложения: {}", attachment_count);
    }
    "Новое сообщение".to_string()
}

pub(crate) fn show_message_notification(rendered: &Value, current_username: &str) {
    let sender = rendered
        .get("sender")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if sender.is_empty() || sender == current_username.trim() {
        return;
    }

    let text = rendered.get("text").and_then(Value::as_str).unwrap_or("");
    let attachment_count = rendered
        .get("attachments")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    // serde serializes an Option::None serverId/channelId to `Value::Null` with the key
    // still present, so `.is_some()` on the key is always true — check for a non-null,
    // non-empty string value instead, matching macOS's `serverId==nil && channelId==nil`.
    let has_channel = rendered
        .get("serverId")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty())
        || rendered
            .get("channelId")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.trim().is_empty());
    // Группа или канал: готовый заголовок (их название) приходит из веба (spaces.js).
    let ready_title = rendered
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let title = if let Some(title) = ready_title {
        title.to_string()
    } else if has_channel {
        format!("{} в канале", sender)
    } else {
        sender.to_string()
    };
    let body = notification_body(text, attachment_count);

    let mut notification = notify_rust::Notification::new();
    notification.appname("Zali Messenger");
    #[cfg(target_os = "windows")]
    notification.app_id("com.zali.messenger");

    if let Err(error) = notification.summary(&title).body(&body).show() {
        trace(format!("notification failed err={}", error));
    }
}

/// Cap on the offline outbound queue.
///
/// It used to be unbounded, which is two problems in one. It grows without limit
/// while the link is down — every ICE candidate of every peer keeps arriving — and
/// then, on reconnect, it faithfully delivers signalling that describes a
/// negotiation the call abandoned minutes ago. A stale offer applied on the far
/// side is worse than a missing one: the peer answers a session neither side is in.
/// Keep a short tail of the most recent payloads and tell the web layer about what
/// is dropped, so it can retry from the state things are actually in.
const VOICE_PENDING_MAX: usize = 64;

pub(crate) async fn run_voice_transport(
    mut config_rx: watch::Receiver<VoiceConfig>,
    mut outbound_rx: mpsc::UnboundedReceiver<Value>,
    proxy: EventLoopProxy<AppEvent>,
) {
    let mut pending = VecDeque::<Value>::new();
    let mut reconnect_delay_secs = 1u64;

    loop {
        let current = config_rx.borrow().clone();
        let has_token = current
            .auth_token
            .as_deref()
            .map(|token| !token.trim().is_empty())
            .unwrap_or(false);
        // Без токена сервер отвечает 401 на любой connect — простаиваем до логина
        // (иначе цикл реконнекта спамит "Voice reconnecting: 401" до входа),
        // как это уже делает run_message_transport.
        if current.ws_url.trim().is_empty() || !has_token {
            tokio::select! {
                changed = config_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
                maybe_payload = outbound_rx.recv() => {
                    match maybe_payload {
                        Some(payload) => queue_voice_payload(&mut pending, payload, &proxy),
                        None => return,
                    }
                }
            }
            continue;
        }

        let request = match voice_request(&current.ws_url, current.auth_token.as_deref()) {
            Ok(request) => request,
            Err(error) => {
                trace(format!(
                    "voice ws request build failed url={} err={}",
                    current.ws_url, error
                ));
                dispatch_voice_log(
                    &proxy,
                    "ERROR",
                    format!("Voice connection error: {}", error),
                );
                if !backoff_draining_outbound(
                    reconnect_delay_secs,
                    &mut config_rx,
                    &mut outbound_rx,
                    &mut pending,
                    &proxy,
                )
                .await
                {
                    return;
                }
                reconnect_delay_secs = (reconnect_delay_secs.saturating_mul(2)).min(30);
                continue;
            }
        };

        trace(format!(
            "voice ws connect url={} token={}",
            current.ws_url,
            current.auth_token.is_some()
        ));

        let (ws_stream, _) = match connect_ws(request).await {
            Ok(result) => result,
            Err(error) => {
                trace(format!(
                    "voice ws connect failed url={} err={}",
                    current.ws_url, error
                ));
                dispatch_voice_log(&proxy, "WARN", format!("Voice reconnecting: {}", error));
                if !backoff_draining_outbound(
                    reconnect_delay_secs,
                    &mut config_rx,
                    &mut outbound_rx,
                    &mut pending,
                    &proxy,
                )
                .await
                {
                    return;
                }
                reconnect_delay_secs = (reconnect_delay_secs.saturating_mul(2)).min(30);
                continue;
            }
        };

        let connected_at = Instant::now();
        trace(format!("voice ws connected url={}", current.ws_url));
        let (mut writer, mut reader) = ws_stream.split();
        dispatch_voice_transport_state(&proxy, "up", "connected", pending.len());

        while let Some(payload) = pending.pop_front() {
            if let Err(error) = send_voice_payload(&mut writer, &payload).await {
                trace(format!("voice ws flush failed err={}", error));
                pending.push_front(payload);
                break;
            }
        }

        // Same rationale as run_message_transport's ping_interval: without an active
        // liveness probe, a voice socket that goes silently dark (sleep/wake, NAT/proxy
        // idle timeout) looks "connected" forever — reader.next() just never resolves —
        // so an incoming call's signaling never arrives and nothing here would notice or
        // reconnect. Mirrors the Swift client's scheduleVoiceHeartbeat (25s sendPing).
        let mut ping_interval = tokio::time::interval(WS_PING_INTERVAL);
        ping_interval.tick().await; // first tick fires immediately; consume it
        // Half-open detection. Sending a Ping only proves the local TCP stack
        // accepted the bytes; a path that dies without a FIN (Wi-Fi drop, VPN
        // re-key, NAT eviction) keeps accepting them into a buffer for minutes,
        // during which every send here "succeeds", the call believes it is
        // signalling, and nothing reconnects. Whether anything came back is the only
        // local evidence the far end is still there — see PongWatchdog.
        let mut watchdog = PongWatchdog::new();
        let down_reason: &str;

        loop {
            let pong_deadline = watchdog.deadline;
            tokio::select! {
                _ = sleep_until_deadline(pong_deadline) => {
                    trace("voice ws pong missing; assuming half-open");
                    dispatch_voice_log(
                        &proxy,
                        "WARN",
                        "Voice socket silent (no pong) — reconnecting".to_string(),
                    );
                    down_reason = "pong-timeout";
                    break;
                }
                _ = ping_interval.tick() => {
                    let woke = watchdog.note_tick();
                    if let Err(error) = writer.send(Message::Ping(Vec::new())).await {
                        trace(format!("voice ws ping failed err={}", error));
                        dispatch_voice_log(&proxy, "WARN", format!("Voice ping failed: {}", error));
                        down_reason = "ping-failed";
                        break;
                    }
                    if woke {
                        trace("voice ws woke from sleep; probing link");
                        watchdog.arm(WS_WAKE_PROBE_DEADLINE);
                    } else {
                        watchdog.arm(WS_PONG_DEADLINE);
                    }
                }
                changed = config_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                    trace("voice ws config changed; reconnecting");
                    down_reason = "config-changed";
                    break;
                }
                maybe_payload = outbound_rx.recv() => {
                    match maybe_payload {
                        Some(payload) => {
                            if let Err(error) = send_voice_payload(&mut writer, &payload).await {
                                trace(format!("voice ws send failed err={}", error));
                                pending.push_front(payload);
                                down_reason = "send-failed";
                                break;
                            }
                        }
                        None => return,
                    }
                }
                maybe_msg = reader.next() => {
                    match maybe_msg {
                        Some(Ok(Message::Text(text))) => {
                            watchdog.on_inbound();
                            if let Ok(raw) = serde_json::from_str::<Value>(&text) {
                                if raw.get("type").and_then(Value::as_str).map(|value| value.starts_with("voice_")).unwrap_or(false) {
                                    dispatch_voice_event(&proxy, raw);
                                }
                            }
                        }
                        Some(Ok(Message::Binary(data))) => {
                            watchdog.on_inbound();
                            if let Ok(text) = String::from_utf8(data.to_vec()) {
                                if let Ok(raw) = serde_json::from_str::<Value>(&text) {
                                    if raw.get("type").and_then(Value::as_str).map(|value| value.starts_with("voice_")).unwrap_or(false) {
                                        dispatch_voice_event(&proxy, raw);
                                    }
                                }
                            }
                        }
                        Some(Ok(Message::Ping(_))) => {
                            // The server pings every 20 s. Inbound traffic of any kind
                            // is proof of life.
                            watchdog.on_inbound();
                            // tungstenite only QUEUES the Pong; with a split stream it
                            // goes out on the next write, which here was the next own
                            // ping up to 25 s later. Flush so the server sees it now.
                            let _ = writer.flush().await;
                        }
                        Some(Ok(Message::Pong(_))) => {
                            watchdog.on_inbound();
                        }
                        Some(Ok(Message::Frame(_))) => {}
                        Some(Ok(Message::Close(_))) => {
                            trace("voice ws closed by server");
                            dispatch_voice_log(&proxy, "WARN", "Voice socket closed".to_string());
                            down_reason = "closed-by-server";
                            break;
                        }
                        Some(Err(error)) => {
                            trace(format!("voice ws receive error={}", error));
                            dispatch_voice_log(&proxy, "WARN", format!("Voice socket error: {}", error));
                            down_reason = "receive-error";
                            break;
                        }
                        None => {
                            trace("voice ws stream ended");
                            dispatch_voice_log(&proxy, "WARN", "Voice socket disconnected".to_string());
                            down_reason = "stream-ended";
                            break;
                        }
                    }
                }
            }
        }

        dispatch_voice_transport_state(&proxy, "down", down_reason, pending.len());
        if down_reason == "config-changed" || connected_at.elapsed() >= WS_STABLE_AFTER {
            reconnect_delay_secs = 1;
        } else {
            trace(format!(
                "voice ws lived {}ms (< {}s); backing off {}s before reconnect",
                connected_at.elapsed().as_millis(),
                WS_STABLE_AFTER.as_secs(),
                reconnect_delay_secs
            ));
            if !backoff_draining_outbound(reconnect_delay_secs, &mut config_rx, &mut outbound_rx, &mut pending, &proxy).await {
                return;
            }
            reconnect_delay_secs = (reconnect_delay_secs.saturating_mul(2)).min(30);
        }
    }
}

/// Waits out a reconnect backoff while still draining the outbound channel into the
/// capped queue.
///
/// Without this the cap was decorative: during backoff nothing read `outbound_rx`,
/// so an offline call's signalling piled up in the unbounded mpsc channel instead —
/// same unbounded growth, same stale-signalling-on-reconnect, just one layer down
/// where VOICE_PENDING_MAX could not see it.
///
/// Returns false when the caller should shut down (config sender or outbound sender
/// dropped). A config change ends the wait early, since it means reconnecting to a
/// different place.
async fn backoff_draining_outbound(
    delay_secs: u64,
    config_rx: &mut watch::Receiver<VoiceConfig>,
    outbound_rx: &mut mpsc::UnboundedReceiver<Value>,
    pending: &mut VecDeque<Value>,
    proxy: &EventLoopProxy<AppEvent>,
) -> bool {
    let sleep = tokio::time::sleep(Duration::from_secs(delay_secs));
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            _ = &mut sleep => return true,
            changed = config_rx.changed() => {
                if changed.is_err() {
                    return false;
                }
                return true;
            }
            maybe_payload = outbound_rx.recv() => {
                match maybe_payload {
                    Some(payload) => queue_voice_payload(pending, payload, proxy),
                    None => return false,
                }
            }
        }
    }
}

/// Appends to the offline queue, dropping the oldest payload once it is full and
/// telling the web layer which one went — see VOICE_PENDING_MAX.
fn queue_voice_payload(
    pending: &mut VecDeque<Value>,
    payload: Value,
    proxy: &EventLoopProxy<AppEvent>,
) {
    while pending.len() >= VOICE_PENDING_MAX {
        if let Some(dropped) = pending.pop_front() {
            trace("voice ws pending queue full; dropping oldest payload");
            dispatch_voice_send_failed(proxy, &dropped, "queue-overflow");
        }
    }
    pending.push_back(payload);
}

pub(crate) async fn handle_message_ws_payload(
    raw: Value,
    current: MessageConfig,
    proxy: EventLoopProxy<AppEvent>,
) {
    // Любой кадр с непустым `type` — событие, а не сообщение. Раньше здесь стоял
    // аллоулист известных типов, и всё остальное молча выпадало в разбор
    // сообщения (где отсеивалось по отсутствию id/filename). Из-за этого каждая
    // новая серверная нотификация требовала правки в трёх нативных оболочках по
    // отдельности — и хотя бы одну из них регулярно забывали. Теперь известные
    // типы по-прежнему обрабатываются тут (им нужна нативная работа: сброс кэша
    // расшифровки, ретрансляция голоса), а всё прочее уходит в JS как есть.
    if raw
        .get("type")
        .and_then(Value::as_str)
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
    {
        let event_type = raw.get("type").and_then(Value::as_str).unwrap_or("");
        if event_type.starts_with("voice_") {
            // Voice signaling normally travels over the dedicated voice-only
            // WebSocket (run_voice_transport) — the server delivers voice_*
            // events to every active connection for this user, including this
            // message socket, so this used to just drop them here to avoid
            // double-dispatch. But the voice socket has its own independent
            // reconnect/heartbeat cycle; a hiccup there used to silently lose
            // call signaling (hangup, camera/screen-share toggles) with no
            // fallback, even though this socket was still alive and had the
            // same message. Forward it too now; the JS side dedupes by each
            // event's `vid` (see voiceEventPayload/isDuplicateVoiceEvent in
            // interface.js), so double-delivery is harmless.
            // Дубль события голосового сокета — сам по себе нормален, раз в минуту на тип.
            if let Some(skipped) = crate::native::log_every(&format!("ws-voice-fallback:{event_type}"), crate::native::LOG_EVERY) {
                trace(format!(
                    "message ws voice event fallback type={} roomId={}{}",
                    event_type,
                    raw.get("roomId").and_then(Value::as_str).unwrap_or(""),
                    crate::native::skipped_note(skipped)
                ));
            }
            dispatch_voice_event(&proxy, raw);
        } else if event_type == "key_envelope_available" {
            dispatch_ui_event(&proxy, UiBusEvent::RefreshAfterKey, serde_json::Value::Null);
        } else if event_type == "key_republish_request" {
            // Forwarded WITH its payload, and deliberately not folded into the
            // republish sweep below. Both were routed to RetryPublishKeys on the
            // theory that the sweep is an idempotent superset — it is not. The sweep
            // publishes each scope's ACTIVE key only, while a participant sends this
            // event precisely because the messages it cannot read were encrypted
            // under a key we have since demoted to an `alt:` candidate. Only
            // handleKeyRepublishRequest (interface.js) answers with every candidate,
            // so collapsing the two left the requester permanently stuck reporting
            // "перебрано ключей N, ни один не подошёл". Mirrors macOS
            // NetworkService.swift's onKeyRepublishRequest -> WebView.swift's
            // keyRepublishRequest().
            dispatch_ui_event(&proxy, UiBusEvent::KeyRepublishRequest, raw);
        } else if event_type == "device_approved" {
            // Pushed when a peer registers or approves a device — republish our side
            // of any DM/channel keys instead of waiting for our own next login.
            // Mirrors macOS NetworkService.swift's onDeviceApproved ->
            // WebView.swift's retryPublishKeys().
            dispatch_ui_event(&proxy, UiBusEvent::RetryPublishKeys, serde_json::Value::Null);
        } else if event_type == "reaction_updated" {
            dispatch_ui_event(&proxy, UiBusEvent::ReactionUpdated, raw);
        } else if event_type == "message_deleted" {
            dispatch_ui_event(&proxy, UiBusEvent::MessageDeleted, raw);
        } else if event_type == "message_edited" {
            // The archive behind this id was replaced, so the cached decryption of
            // the OLD one must go before the UI asks for history again — otherwise
            // the refresh is answered from cache with the pre-edit text.
            if let Some(edited_id) = raw.get("messageId").and_then(Value::as_str) {
                forget_decrypted_message(edited_id);
            }
            dispatch_ui_event(&proxy, UiBusEvent::MessageEdited, raw);
        } else if event_type == "avatar_updated" || event_type == "avatar_deleted" {
            // Mirrors macOS onAvatarChanged (NetworkService.swift) -> avatarUpdated/avatarDeleted
            // (WebView.swift): both funnel into the same web bus event with a `deleted` flag,
            // so a contact's avatar change/removal reflects live instead of only on next reload.
            let username = raw
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if !username.is_empty() {
                let deleted = raw
                    .get("deleted")
                    .and_then(Value::as_bool)
                    .unwrap_or(event_type == "avatar_deleted");
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::AvatarUpdated,
                    json!({ "username": username, "deleted": deleted }),
                );
            }
        } else {
            // Ничего не интерпретируем: смысл события знает только JS
            // (dispatchRealtimeEvent в web/src/interface/state_sync.js), и
            // дублировать это знание сюда значило бы вернуть тот самый аллоулист.
            trace(format!("message ws realtime passthrough type={}", event_type));
            dispatch_ui_event(&proxy, UiBusEvent::RealtimeEvent, raw);
        }
        return;
    }

    let message_id = raw
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let filename = raw
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if message_id.is_empty() || filename.is_empty() {
        return;
    }

    let server_id = raw
        .get("serverId")
        .or_else(|| raw.get("server_id"))
        .and_then(Value::as_str)
        .map(|value| value.to_string());
    let channel_id = raw
        .get("channelId")
        .or_else(|| raw.get("channel_id"))
        .and_then(Value::as_str)
        .map(|value| value.to_string());

    let keys = candidate_message_keys(
        &current.current_key,
        &current.conversation_keys,
        &current.current_username,
        &raw,
        server_id.as_deref(),
        channel_id.as_deref(),
    );

    // Captured before the move into process_history_record below — needed for the
    // decrypt-failure self-heal branch (sync_active_conversation).
    let sync_peer = {
        let sender = raw.get("sender").and_then(Value::as_str).unwrap_or("");
        let receiver = raw.get("receiver").and_then(Value::as_str).unwrap_or("");
        if sender.trim() == current.current_username.trim() {
            receiver.to_string()
        } else {
            sender.to_string()
        }
    };
    let sync_server_id = server_id.clone();
    let sync_channel_id = channel_id.clone();

    // Небольшой архив сервер кладёт прямо в кадр (server/src/messages.rs,
    // `inlineArchive`) — тогда отдельного GET /api/download/:id не будет.
    let inline_archive = crate::native::decode_inline_archive(&raw);

    match process_history_record(
        ApiSession {
            api_base_url: current.api_base_url,
            auth_token: current.auth_token,
            device_id: current.current_device_id,
        },
        keys,
        raw,
        "message_ws",
        server_id,
        channel_id,
        inline_archive,
    )
    .await
    {
        Some(rendered)
            if rendered
                .get("decryptionError")
                .and_then(Value::as_str)
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false) =>
        {
            // process_history_record returns a rendered placeholder (not None) when every
            // candidate key failed to unpack the archive — e.g. the key envelope for a brand
            // new conversation hasn't synced to this device yet. Rendering that placeholder
            // here would permanently show "нет E2E-ключа" even after the key arrives seconds
            // later, because unlike the None branch below, this arm used to skip the self-heal
            // dispatch entirely. Treat it the same as a hard unpack failure: don't render, and
            // trigger the targeted re-resolve so history reload picks it up once the key syncs.
            trace(format!(
                "{} skipped render for message_id={} reason=unpack_or_decrypt_failed",
                "message_ws", message_id
            ));
            if !sync_peer.trim().is_empty() {
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::SyncActiveConversation,
                    json!({
                        "force": true,
                        "peer": sync_peer,
                        "serverId": sync_server_id.clone().unwrap_or_default(),
                        "channelId": sync_channel_id.clone().unwrap_or_default(),
                    }),
                );
            }
        }
        Some(rendered) => {
            // Notification decision (self-sender filter, "is this chat already open"
            // guard) now lives in JS's receiveMessage() → SHOW_NOTIFICATION bridge
            // message, matching macOS — Rust has no visibility into which chat is
            // currently open in the WebView2 UI, so it can't apply that guard itself.
            dispatch_ui_event(&proxy, UiBusEvent::ReceiveMessage, rendered);
        }
        None => {
            trace(format!(
                "{} skipped render for message_id={} reason=unpack_or_decrypt_failed",
                "message_ws", message_id
            ));
            // Mirrors macOS onMessageDecryptFailed -> sync_active_conversation: a message
            // that arrived before its key envelope should trigger a targeted re-resolve for
            // that specific peer instead of waiting for a generic key_envelope_available frame
            // that may never come for this exact conversation.
            if !sync_peer.trim().is_empty() {
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::SyncActiveConversation,
                    json!({
                        "force": true,
                        "peer": sync_peer,
                        "serverId": sync_server_id.unwrap_or_default(),
                        "channelId": sync_channel_id.unwrap_or_default(),
                    }),
                );
            }
        }
    }
}

pub(crate) async fn run_message_transport(
    mut config_rx: watch::Receiver<MessageConfig>,
    proxy: EventLoopProxy<AppEvent>,
) {
    let mut reconnect_delay_secs = 1u64;

    loop {
        let current = config_rx.borrow().clone();
        if current.ws_url.trim().is_empty()
            || current.api_base_url.trim().is_empty()
            || current.auth_token.is_none()
        {
            // No usable session (e.g. a stale/expired token with no auth_token) — surface
            // this as disconnected rather than leaving whatever status was last dispatched.
            // Previously the UI's "Подключено" badge was set to true unconditionally right
            // after SET_SESSION and never revisited, so it kept showing "connected" even
            // when this loop could never attempt a socket at all — no signal to the user
            // that live delivery was actually dead.
            dispatch_ui_event(&proxy, UiBusEvent::SetConnectionStatus, Value::Bool(false));
            if config_rx.changed().await.is_err() {
                return;
            }
            continue;
        }

        let request = match message_request(&current) {
            Ok(request) => request,
            Err(error) => {
                trace(format!(
                    "message ws request build failed url={} err={}",
                    current.ws_url, error
                ));
                dispatch_ui_event(&proxy, UiBusEvent::SetConnectionStatus, Value::Bool(false));
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_secs(reconnect_delay_secs)) => {}
                    changed = config_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                }
                reconnect_delay_secs = (reconnect_delay_secs.saturating_mul(2)).min(30);
                continue;
            }
        };

        trace(format!(
            "message ws connect url={} token={} key_set={} device_id={}",
            current.ws_url,
            current.auth_token.is_some(),
            !current.current_key.trim().is_empty(),
            current.current_device_id
        ));

        let (mut writer, mut reader) = match connect_ws(request).await {
            Ok((stream, response)) => {
                trace(format!("message ws connected status={}", response.status()));
                dispatch_ui_event(&proxy, UiBusEvent::SetConnectionStatus, Value::Bool(true));
                stream.split()
            }
            Err(error) => {
                trace(format!(
                    "message ws connect failed url={} err={}",
                    current.ws_url, error
                ));
                dispatch_ui_event(&proxy, UiBusEvent::SetConnectionStatus, Value::Bool(false));
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_secs(reconnect_delay_secs)) => {}
                    changed = config_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                }
                reconnect_delay_secs = (reconnect_delay_secs.saturating_mul(2)).min(30);
                continue;
            }
        };

        let connected_at = Instant::now();
        let mut intentional = false;
        let mut current = current;
        // Active liveness probe. Without this the writer half of the socket was never
        // used at all — a connection that goes silently dark (sleep/wake, network
        // switch, NAT/proxy idle timeout — none of which necessarily produce a TCP
        // RST) looked "connected" forever: reader.next() just never resolves, so the
        // reconnect path was never reached. Confirmed live: a session sat with
        // active_conns=0 server-side for minutes with zero client-side reconnect
        // attempts logged. Mirrors the Swift client's 25s sendPing heartbeat.
        let mut ping_interval = tokio::time::interval(WS_PING_INTERVAL);
        ping_interval.tick().await; // first tick fires immediately; consume it
        // Sending the Ping is not the liveness check — a path that died without a FIN
        // keeps accepting bytes into the kernel buffer for minutes, so the send above
        // "succeeds" and the socket sat half-open with the badge still green and no
        // messages arriving. Same watchdog as run_voice_transport (PongWatchdog).
        let mut watchdog = PongWatchdog::new();
        loop {
            let pong_deadline = watchdog.deadline;
            tokio::select! {
                _ = sleep_until_deadline(pong_deadline) => {
                    trace("message ws pong missing; assuming half-open");
                    break;
                }
                _ = ping_interval.tick() => {
                    let woke = watchdog.note_tick();
                    if let Err(error) = writer.send(Message::Ping(Vec::new())).await {
                        trace(format!("message ws ping failed err={}", error));
                        break;
                    }
                    if woke {
                        trace("message ws woke from sleep; probing link");
                        watchdog.arm(WS_WAKE_PROBE_DEADLINE);
                    } else {
                        watchdog.arm(WS_PONG_DEADLINE);
                    }
                }
                changed = config_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                    let next = config_rx.borrow().clone();
                    // Only ws_url/auth_token/current_device_id shape the actual connect
                    // request (see message_request()) — reconnecting on every change to
                    // current_key/conversation_keys was tearing down and re-establishing
                    // the socket on every single key-sync event during login (cloud vault
                    // import, envelope sync, republish each fire their own SET_KEY), which
                    // could churn several times per second and left the client effectively
                    // disconnected from live message delivery during that window.
                    let reconnect_needed = next.ws_url != current.ws_url
                        || next.auth_token != current.auth_token
                        || next.current_device_id != current.current_device_id;
                    if !reconnect_needed {
                        trace("message ws config changed (keys only); refreshing snapshot without reconnect");
                        current = next;
                        continue;
                    }
                    trace("message ws config changed; reconnecting");
                    intentional = true;
                    break;
                }
                maybe_msg = reader.next() => {
                    if matches!(maybe_msg, Some(Ok(_))) {
                        // Inbound traffic of any kind is proof of life.
                        watchdog.on_inbound();
                    }
                    match maybe_msg {
                        Some(Ok(Message::Text(text))) => {
                            if let Ok(raw) = serde_json::from_str::<Value>(&text) {
                                let current = current.clone();
                                let proxy = proxy.clone();
                                tokio::spawn(async move {
                                    handle_message_ws_payload(raw, current, proxy).await;
                                });
                            }
                        }
                        Some(Ok(Message::Binary(data))) => {
                            if let Ok(text) = String::from_utf8(data.to_vec()) {
                                if let Ok(raw) = serde_json::from_str::<Value>(&text) {
                                    let current = current.clone();
                                    let proxy = proxy.clone();
                                    tokio::spawn(async move {
                                        handle_message_ws_payload(raw, current, proxy).await;
                                    });
                                }
                            }
                        }
                        Some(Ok(Message::Ping(_))) => {
                            // Pong is only queued by tungstenite; see run_voice_transport.
                            let _ = writer.flush().await;
                        }
                        Some(Ok(Message::Pong(_))) => {}
                        Some(Ok(Message::Frame(_))) => {}
                        Some(Ok(Message::Close(_))) => {
                            trace("message ws closed by server");
                            break;
                        }
                        Some(Err(error)) => {
                            trace(format!("message ws receive error={}", error));
                            break;
                        }
                        None => {
                            trace("message ws stream ended");
                            break;
                        }
                    }
                }
            }
        }
        // Every break above (config change requiring reconnect, server close, receive
        // error, stream end) lands here before the outer loop retries — one place to
        // flip the badge off instead of duplicating it at each break site.
        dispatch_ui_event(&proxy, UiBusEvent::SetConnectionStatus, Value::Bool(false));
        if intentional || connected_at.elapsed() >= WS_STABLE_AFTER {
            reconnect_delay_secs = 1;
        } else {
            trace(format!(
                "message ws lived {}ms (< {}s); backing off {}s before reconnect",
                connected_at.elapsed().as_millis(),
                WS_STABLE_AFTER.as_secs(),
                reconnect_delay_secs
            ));
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(reconnect_delay_secs)) => {}
                changed = config_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
            }
            reconnect_delay_secs = (reconnect_delay_secs.saturating_mul(2)).min(30);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pong_watchdog_keeps_the_oldest_deadline_and_any_inbound_clears_it() {
        let mut watchdog = PongWatchdog::new();
        assert!(watchdog.deadline.is_none());
        watchdog.arm(WS_WAKE_PROBE_DEADLINE);
        let first = watchdog.deadline.expect("armed");
        // Следующий обычный пинг не отодвигает уже взведённый более ранний дедлайн.
        watchdog.arm(WS_PONG_DEADLINE);
        assert_eq!(watchdog.deadline, Some(first));
        watchdog.on_inbound();
        assert!(watchdog.deadline.is_none());
    }

    #[test]
    fn pong_watchdog_detects_a_wall_clock_gap_as_sleep() {
        let mut watchdog = PongWatchdog::new();
        assert!(!watchdog.note_tick());
        watchdog.last_tick_wall = SystemTime::now() - (WS_PING_INTERVAL + WS_SLEEP_GAP + Duration::from_secs(1));
        assert!(watchdog.note_tick());
        assert!(!watchdog.note_tick());
    }

    #[test]
    fn notification_body_prefers_message_text_truncated_to_180_chars() {
        assert_eq!(notification_body("hello there", 0), "hello there");

        let long_text = "x".repeat(250);
        let body = notification_body(&long_text, 0);
        assert_eq!(body.chars().count(), 180);
    }

    #[test]
    fn notification_body_falls_back_to_attachment_summary_when_text_is_empty() {
        assert_eq!(notification_body("", 0), "Новое сообщение");
        assert_eq!(notification_body("   ", 1), "Вложение");
        assert_eq!(notification_body("", 3), "Вложения: 3");
    }

    #[test]
    fn notification_body_hides_coin_card_operation_id() {
        assert_eq!(
            notification_body("🎁 alice отправил(а) ZaliCoin: 100 ZC × 3\n[zc-gift:0f6c2b1e-1111-2222-3333-444455556666]", 0),
            "🎁 alice отправил(а) ZaliCoin: 100 ZC × 3"
        );
        assert_eq!(
            notification_body("💰 alice перевёл(а) 5 ZaliCoin\n[zc-tx:0f6c2b1e-1111-2222-3333-444455556666]", 0),
            "💰 alice перевёл(а) 5 ZaliCoin"
        );
        // Обычный текст с похожей последней строкой, но не закрытой скобкой, не трогаем.
        assert_eq!(notification_body("line\n[zc-tx:abc", 0), "line\n[zc-tx:abc");
    }
}
