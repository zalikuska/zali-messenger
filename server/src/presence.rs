//! «В сети» у собеседников: точка на аватарке в списке чатов и в шапке чата
//! (web/src/interface/presence.js). Своя точка (device_activity.js) — то же правило.
//!
//! - **В сети** — у человека есть живой сокет: запись присутствия (push.rs) с
//!   входящим кадром не старше `ONLINE_FRESH`. Все клиенты шлют свои пинги (браузер
//!   отвечает на Ping сервера раз в 20 с, Android — пинг раз в 25 с), так что
//!   полуоткрытый сокет ноутбука с закрытой крышкой гаснет за минуту, а не висит
//!   до таймаута TCP.
//! - **Неактивен** — в сети, но ни на одном устройстве давно ничего не делали:
//!   `idleMinutes` из `device_activity` (0, пока хоть одно устройство активно). Порог
//!   луны (15 минут) и её фазы решает клиент — так же, как для своей точки.
//! - **С телефона** (`phone`) — отдельная метка: есть живой сокет телефона, а за
//!   компьютером сейчас никого. Телефон узнаётся по `User-Agent` апгрейда, так что
//!   старым клиентам обновляться не нужно. Открытый на компьютере, но брошенный
//!   мессенджер метке не мешает, если телефон трогали позже него (`on_phone`).
//! - **Кто видит.** Контакты (в любую сторону), собеседники по личке, друзья и
//!   участники общих серверов. Отношение симметрично, поэтому «кому разослать
//!   перемену» и «чей статус отдать» — один запрос (`presence_audience`). Всем
//!   авторизованным подряд не отдаём: по точке видно, когда человек у экрана.
//! - **Доставка.** Снимок — `GET /api/presence` (клиент берёт при подключении и раз в
//!   минуту: фазы луны и угасшие полуоткрытые сокеты). Переходы «вошёл», «вышел»,
//!   «вернулся после простоя» сервер рассылает сам кадром `user_presence`, чтобы
//!   точка загоралась сразу. Выход — с задержкой `OFFLINE_GRACE`: переподключение
//!   (закрыл старый сокет, открыл новый) не должно мигать точкой у всех.

use crate::{send_json_to_user, AppState, AuthenticatedUser};
use axum::{extract::State, response::IntoResponse, Json};
use serde_json::json;
use std::{
    collections::HashSet,
    sync::Arc,
    time::{Duration, Instant},
};
use tracing::warn;

/// Сокет считается живым, если входящий кадр был не позже этого.
const ONLINE_FRESH: Duration = Duration::from_secs(60);
/// Сколько ждать, прежде чем объявить «вышел»: переподключение укладывается.
const OFFLINE_GRACE: Duration = Duration::from_secs(8);
/// С какого простоя возвращение к устройству рассылается сразу: раньше клиент луны
/// не рисует, и кадр ничего бы не поменял.
pub(crate) const IDLE_NOTICE_MINUTES: i64 = 15;
/// Связи пользователя меняются редко, а спрашиваются на каждый опрос и каждую
/// перемену статуса.
const AUDIENCE_TTL: Duration = Duration::from_secs(60);
/// Потолок получателей одной рассылки — как у игрового статуса (activity.rs).
const MAX_VIEWERS: usize = 2000;
/// Сколько «был(а) N назад» отдаём одним снимком.
const MAX_LAST_SEEN: usize = 500;

pub(crate) type AudienceCache = dashmap::DashMap<String, (Instant, Arc<HashSet<String>>)>;

/// Логины с живым сокетом — одним проходом по записям присутствия.
fn online_users(state: &AppState) -> HashSet<String> {
    state
        .push_presence
        .iter()
        .filter(|entry| entry.last_inbound.elapsed() <= ONLINE_FRESH)
        .map(|entry| entry.username.clone())
        .collect()
}

pub(crate) fn is_online(state: &AppState, username: &str) -> bool {
    state
        .push_presence
        .iter()
        .any(|entry| entry.username == username && entry.last_inbound.elapsed() <= ONLINE_FRESH)
}

/// Апгрейд пришёл с телефона: Android-приложение ходит через OkHttp со своим
/// `User-Agent`, iOS-приложение называет себя само, телефонный браузер (и PWA) —
/// iPhone или «Android … Mobile» (планшет без `Mobile` телефоном не считается).
pub(crate) fn is_phone_client(headers: &axum::http::HeaderMap) -> bool {
    let Some(agent) = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let agent = agent.to_ascii_lowercase();
    agent.starts_with("okhttp/")
        || agent.starts_with("zalimessenger-ios")
        || agent.contains("iphone")
        || agent.contains("ipod")
        || (agent.contains("android") && agent.contains("mobile"))
}

/// Человек сейчас «с телефона»: живой сокет телефона есть, и либо других живых
/// сокетов нет, либо на них давно ничего не делали, а телефон трогали позже.
pub(crate) fn on_phone(state: &AppState, username: &str) -> bool {
    let mut phones: Vec<Option<String>> = Vec::new();
    let mut others: Vec<Option<String>> = Vec::new();
    for entry in state.push_presence.iter() {
        if entry.username == username && entry.last_inbound.elapsed() <= ONLINE_FRESH {
            let list = if entry.phone { &mut phones } else { &mut others };
            list.push(entry.device_id.clone());
        }
    }
    if phones.is_empty() {
        return false;
    }
    if others.is_empty() {
        return true;
    }
    crate::device_activity::phone_used_last(state, username, &phones, &others)
}

/// Кто вправе видеть статус `username` (и чей статус вправе видеть он сам).
pub(crate) async fn presence_audience(state: &AppState, username: &str) -> Arc<HashSet<String>> {
    if let Some(hit) = state.presence_audience.get(username) {
        if hit.0.elapsed() < AUDIENCE_TTL {
            return hit.1.clone();
        }
    }
    let mut audience = crate::activity::related_users(state, username).await;
    match sqlx::query_scalar::<_, String>(
        "SELECT contact FROM contacts WHERE owner = ?1
         UNION SELECT owner FROM contacts WHERE contact = ?1
         UNION SELECT DISTINCT CASE WHEN sender = ?1 THEN receiver ELSE sender END
               FROM messages WHERE server_id IS NULL AND (sender = ?1 OR receiver = ?1)",
    )
    .bind(username)
    .fetch_all(&state.db)
    .await
    {
        Ok(peers) => audience.extend(peers),
        Err(e) => warn!("presence: contacts lookup failed user={} err={}", username, e),
    }
    audience.remove(username);
    let audience = Arc::new(audience);
    if state.presence_audience.len() > 5000 {
        state.presence_audience.retain(|_, entry| entry.0.elapsed() < AUDIENCE_TTL);
    }
    state
        .presence_audience
        .insert(username.to_string(), (Instant::now(), audience.clone()));
    audience
}

/// Время последнего визита (unix, сек) — `None`, если человек ещё не заходил с
/// момента появления этой колонки.
async fn last_seen_of(state: &AppState, username: &str) -> Option<i64> {
    sqlx::query_scalar::<_, Option<i64>>("SELECT last_seen FROM users WHERE username = ?1")
        .bind(username)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .flatten()
}

/// Разослать текущий статус `username` его аудитории, у кого есть сокет.
pub(crate) async fn publish_presence(state: &Arc<AppState>, username: &str) {
    let online = is_online(state, username);
    let idle = online.then(|| crate::device_activity::user_idle_minutes(state, username));
    let last_seen = if online { None } else { last_seen_of(state, username).await };
    let payload = json!({
        "type": "user_presence",
        "username": username,
        "online": online,
        "idleMinutes": idle,
        "phone": online && on_phone(state, username),
        "lastSeen": last_seen,
    });
    let audience = presence_audience(state, username).await;
    let mut viewers: Vec<&String> = audience
        .iter()
        .filter(|viewer| {
            state
                .user_connections
                .get(viewer.as_str())
                .is_some_and(|conns| !conns.is_empty())
        })
        .collect();
    viewers.sort();
    viewers.truncate(MAX_VIEWERS);
    for viewer in viewers {
        send_json_to_user(state, viewer, payload.clone()).await;
    }
}

/// Сокет открылся: если человек до этого был не в сети (или сменилась метка «с
/// телефона») — сообщить.
pub(crate) fn connection_opened(state: &Arc<AppState>, username: &str, was_online: bool, was_phone: bool) {
    if was_online && on_phone(state, username) == was_phone {
        return;
    }
    let state = Arc::clone(state);
    let username = username.to_string();
    tokio::spawn(async move { publish_presence(&state, &username).await });
}

/// Сокет закрылся: через `OFFLINE_GRACE`, если других живых сокетов так и не
/// появилось, — «вышел».
pub(crate) fn connection_closed(state: &Arc<AppState>, username: &str, was_phone: bool) {
    if is_online(state, username) {
        // Остался другой сокет: метка могла смениться. Ждём ту же паузу, чтобы
        // переподключение компьютера не мигнуло телефоном.
        if on_phone(state, username) != was_phone {
            let state = Arc::clone(state);
            let username = username.to_string();
            tokio::spawn(async move {
                tokio::time::sleep(OFFLINE_GRACE).await;
                if is_online(&state, &username) && on_phone(&state, &username) != was_phone {
                    publish_presence(&state, &username).await;
                }
            });
        }
        return;
    }
    let state = Arc::clone(state);
    let username = username.to_string();
    // Момент, когда закрылся сокет: от него считается «был N назад».
    let left_at = chrono::Utc::now().timestamp();
    tokio::spawn(async move {
        tokio::time::sleep(OFFLINE_GRACE).await;
        if !is_online(&state, &username) {
            if let Err(e) = sqlx::query("UPDATE users SET last_seen = ?1 WHERE username = ?2")
                .bind(left_at)
                .bind(&username)
                .execute(&state.db)
                .await
            {
                warn!("presence: last_seen write failed user={} err={}", username, e);
            }
            publish_presence(&state, &username).await;
        }
    });
}

/// Время последнего визита для нескольких логинов одним запросом.
async fn last_seen_map(state: &AppState, names: &[String]) -> serde_json::Map<String, serde_json::Value> {
    let mut out = serde_json::Map::new();
    if names.is_empty() {
        return out;
    }
    let list = serde_json::to_string(names).unwrap_or_else(|_| "[]".to_string());
    match sqlx::query_as::<_, (String, i64)>(
        "SELECT username, last_seen FROM users
         WHERE last_seen IS NOT NULL AND username IN (SELECT value FROM json_each(?1))",
    )
    .bind(list)
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => {
            for (name, at) in rows {
                out.insert(name, json!(at));
            }
        }
        Err(e) => warn!("presence: last_seen lookup failed err={}", e),
    }
    out
}

/// `GET /api/presence` — кто из тех, кого зритель вправе видеть, сейчас в сети
/// (`users`, с минутами простоя), и когда были в последний раз остальные
/// (`lastSeen`: логин → unix-секунды). Видимость та же — только связанные люди.
pub(crate) async fn get_presence(
    AuthenticatedUser(viewer): AuthenticatedUser,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let mut online = online_users(&state);
    online.remove(&viewer);
    let audience = presence_audience(&state, &viewer).await;
    let mut users = serde_json::Map::new();
    for name in online.iter().filter(|name| audience.contains(*name)) {
        let idle = crate::device_activity::user_idle_minutes(&state, name);
        users.insert(name.clone(), json!({ "idleMinutes": idle, "phone": on_phone(&state, name) }));
    }
    let mut offline: Vec<String> = audience.iter().filter(|name| !online.contains(*name)).cloned().collect();
    offline.sort();
    offline.truncate(MAX_LAST_SEEN);
    let last_seen = last_seen_map(&state, &offline).await;
    Json(json!({ "users": users, "lastSeen": last_seen }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{build_app_state, register_connection_presence, Config};
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    async fn state() -> Arc<AppState> {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("zali-presence-test-{}-{}", std::process::id(), n));
        build_app_state(dir, Config::from_env()).await
    }

    #[tokio::test]
    async fn online_needs_a_fresh_socket() {
        let state = state().await;
        assert!(!is_online(&state, "alice"));
        let id = register_connection_presence(&state, "alice");
        assert!(is_online(&state, "alice"));
        state.push_presence.get_mut(&id).unwrap().last_inbound =
            Instant::now() - ONLINE_FRESH - Duration::from_secs(1);
        assert!(!is_online(&state, "alice"), "полуоткрытый сокет не держит «в сети»");
    }

    #[test]
    fn phone_is_told_by_user_agent() {
        let phone = |agent: &str| {
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(axum::http::header::USER_AGENT, agent.parse().unwrap());
            is_phone_client(&headers)
        };
        assert!(phone("okhttp/4.12.0"));
        assert!(phone("ZaliMessenger-iOS"));
        assert!(phone("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148"));
        assert!(phone("Mozilla/5.0 (Linux; Android 14; K) Chrome/130 Mobile Safari/537.36"));
        assert!(!phone("Mozilla/5.0 (Linux; Android 14; K) Chrome/130 Safari/537.36"));
        assert!(!phone("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15"));
        assert!(!phone("ZaliMessenger/123 CFNetwork/1490 Darwin/23.0.0"));
        assert!(!is_phone_client(&axum::http::HeaderMap::new()));
    }

    #[tokio::test]
    async fn phone_mark_yields_to_computer_in_use() {
        let state = state().await;
        let phone = register_connection_presence(&state, "alice");
        {
            let mut entry = state.push_presence.get_mut(&phone).unwrap();
            entry.phone = true;
            entry.device_id = Some("phone".into());
        }
        assert!(on_phone(&state, "alice"), "только телефон");

        let desk = register_connection_presence(&state, "alice");
        state.push_presence.get_mut(&desk).unwrap().device_id = Some("desk".into());
        crate::device_activity::note_device_activity(&state, "alice", "desk", 0, Some("desktop"));
        crate::device_activity::note_device_activity(&state, "alice", "phone", 0, Some("mobile"));
        assert!(!on_phone(&state, "alice"), "за компьютером работают");

        state.device_activity.get_mut("alice").unwrap().get_mut("desk").unwrap().last_active -= 3600;
        assert!(on_phone(&state, "alice"), "компьютер брошен, телефон в руках");

        state.device_activity.get_mut("alice").unwrap().get_mut("phone").unwrap().last_active -= 7200;
        assert!(!on_phone(&state, "alice"), "телефон трогали раньше компьютера");

        state.push_presence.remove(&desk);
        assert!(on_phone(&state, "alice"));
        assert!(!on_phone(&state, "bob"));
    }

    #[tokio::test]
    async fn audience_is_contacts_dm_peers_both_ways() {
        let state = state().await;
        sqlx::query("INSERT INTO contacts (owner, contact) VALUES ('alice', 'bob')")
            .execute(&state.db)
            .await
            .unwrap();
        assert!(presence_audience(&state, "alice").await.contains("bob"));
        // Обратная сторона: bob видит alice, раз она добавила его.
        assert!(presence_audience(&state, "bob").await.contains("alice"));
        assert!(!presence_audience(&state, "carol").await.contains("alice"));
    }
}
