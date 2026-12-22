//! Игровой статус «Играет в …».
//!
//! Что здесь важно понимать:
//!
//! - **Статус живёт только в памяти и принадлежит соединению, а не аккаунту.**
//!   Клиент присылает `client_activity` по своему сокету; запись лежит в
//!   `ConnectionPresence` (push.rs) рядом с отметкой «смотрю в приложение». У
//!   аккаунта может быть несколько сокетов (сообщения + голос, несколько
//!   устройств) — статус аккаунта это самая свежая запись среди его живых
//!   соединений. Закрылся сокет — запись ушла вместе с ним, ни БД, ни TTL, ни
//!   «призраков» после падения клиента.
//!
//! - **Сервер ничего не определяет сам.** Что запущена игра, знает только
//!   клиент (нативная оболочка читает процессы, JS применяет настройки
//!   приватности). Сюда приходит уже готовое «название + источник». Поэтому
//!   каждое поле санитизируется как недоверенный ввод: оно уйдёт всем зрителям
//!   и попадёт в их DOM.
//!
//! - **Зритель — друг, участник общего сервера или собеседник по личке**, с
//!   которым переписка взаимная (оба хоть раз написали друг другу). Отношение
//!   симметрично, так что «кому разослать» и «чьи статусы показать при
//!   подключении» — один и тот же запрос (`activity_audience`). Раздавать статус
//!   вообще всем авторизованным нельзя: по нему видно, чем человек занят прямо
//!   сейчас. По той же причине одного входящего сообщения мало — иначе любой
//!   незнакомец, написав разок, видел бы, во что ты играешь.
//!
//! - **Рассылка только по изменению.** Клиент для надёжности повторяет текущий
//!   статус раз в ~25 с (новый сокет после реконнекта ничего не знает), и без
//!   сравнения до/после каждое повторение превращалось бы в рассылку на всех
//!   друзей и весь сервер.

use crate::{push::remove_connection_presence, send_json_to_user, AppState, AuthenticatedUser};
use axum::{extract::State, response::IntoResponse, Json};
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};
use tracing::{info, warn};

const MAX_NAME_CHARS: usize = 64;
const MAX_ID_CHARS: usize = 64;
/// Потолок получателей одной рассылки. Публичный сервер на десятки тысяч человек
/// не должен превращать «запустил игру» в десятки тысяч кадров.
const MAX_VIEWERS: usize = 2000;
/// Чаще смена статуса одним соединением не принимается: настоящий запуск игры
/// происходит раз в минуты, а флуд из модифицированного клиента стоил бы серверу
/// запросов в БД на каждую смену. Отброшенный кадр не теряется: последний из них
/// применяется по истечении окна (`ConnectionPresence::activity_pending`).
const MIN_UPDATE_INTERVAL: Duration = Duration::from_secs(2);
/// `since` из будущего или старше недели — мусор; тогда берём «сейчас».
const MAX_SINCE_AGE_MS: i64 = 7 * 24 * 3600 * 1000;

const SOURCES: [&str; 3] = ["process", "steam", "manual"];

/// Служебные «игры», которые клиенты (в том числе уже установленные старых версий)
/// принимают за игру по имени папки лаунчера. Статус с таким названием не принимается,
/// а прежние записи истории стираются при старте (`init_game_history_table`).
const NOT_GAMES: [&str; 1] = ["epic online services"];

fn is_not_a_game(name: &str) -> bool {
    let lowered = name.to_lowercase();
    NOT_GAMES.iter().any(|skip| lowered.contains(skip))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct GameActivity {
    pub(crate) name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub(crate) id: String,
    pub(crate) source: String,
    /// Unix-время начала, мс. Нужно зрителю для «играет 2 ч».
    pub(crate) since: i64,
    /// Показывать ли статус зрителям. Режим «в игре» (focus.rs) нужен серверу и
    /// у тех, кто своё имя игры никому показывать не хочет: тогда статус живёт
    /// только для решения об уведомлениях и никуда не рассылается. Клиент без
    /// этого поля (старый) присылал статус только при включённом показе.
    #[serde(skip)]
    pub(crate) shared: bool,
}

/// Статус соединения и когда его последний раз меняли.
#[derive(Debug, Clone)]
pub(crate) struct ConnectionActivity {
    pub(crate) activity: Option<GameActivity>,
    pub(crate) updated_at: Instant,
}

fn clean_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut last_space = true;
    for ch in raw.chars() {
        let ch = if ch.is_control() || ch.is_whitespace() { ' ' } else { ch };
        if ch == ' ' {
            if last_space {
                continue;
            }
            last_space = true;
        } else {
            last_space = false;
        }
        out.push(ch);
        if out.chars().count() >= max_chars {
            break;
        }
    }
    out.trim().to_string()
}

/// Разбор поля `activity` из кадра `client_activity`. `None` — «ничего не
/// играет» (в том числе для любого непонятного значения: лучше не показывать,
/// чем показать мусор).
pub(crate) fn parse_activity(value: &Value, now_ms: i64) -> Option<GameActivity> {
    let object = value.as_object()?;
    if let Some(kind) = object.get("kind").and_then(Value::as_str) {
        if kind != "game" {
            return None;
        }
    }
    let name = clean_text(object.get("name").and_then(Value::as_str).unwrap_or(""), MAX_NAME_CHARS);
    if name.is_empty() || is_not_a_game(&name) {
        return None;
    }
    let id = clean_text(object.get("id").and_then(Value::as_str).unwrap_or(""), MAX_ID_CHARS);
    let source = object
        .get("source")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_lowercase())
        .filter(|s| SOURCES.contains(&s.as_str()))
        .unwrap_or_else(|| "process".to_string());
    let since = object
        .get("since")
        .and_then(Value::as_i64)
        .filter(|since| *since <= now_ms && now_ms - *since <= MAX_SINCE_AGE_MS)
        .unwrap_or(now_ms);
    let shared = object.get("share").and_then(Value::as_bool).unwrap_or(true);
    Some(GameActivity { name, id, source, since, shared })
}

/// То, что видят зрители: статус аккаунта, если он разрешил его показывать.
pub(crate) fn public_activity(state: &AppState, username: &str) -> Option<GameActivity> {
    user_activity(state, username).filter(|activity| activity.shared)
}

/// Статус аккаунта: самая свежая запись среди его соединений. Для решения об
/// уведомлениях (focus.rs); зрителям отдаётся только `public_activity`.
pub(crate) fn user_activity(state: &AppState, username: &str) -> Option<GameActivity> {
    state
        .push_presence
        .iter()
        .filter(|entry| entry.username == username)
        .filter_map(|entry| {
            entry
                .activity
                .as_ref()
                .and_then(|current| current.activity.clone().map(|a| (current.updated_at, a)))
        })
        .max_by_key(|(updated_at, _)| *updated_at)
        .map(|(_, activity)| activity)
}

/// Друзья и участники общих серверов. Отношение симметрично.
pub(crate) async fn related_users(state: &AppState, username: &str) -> HashSet<String> {
    let mut related: HashSet<String> = HashSet::new();
    match sqlx::query_scalar::<_, String>(
        "SELECT CASE WHEN user_low = ? THEN user_high ELSE user_low END
         FROM friend_links WHERE user_low = ? OR user_high = ?",
    )
    .bind(username)
    .bind(username)
    .bind(username)
    .fetch_all(&state.db)
    .await
    {
        Ok(friends) => related.extend(friends),
        Err(e) => warn!("activity: friends lookup failed user={} err={}", username, e),
    }
    match sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT other.username
         FROM server_members me
         JOIN server_members other ON other.server_id = me.server_id
         WHERE me.username = ? AND other.username <> ?",
    )
    .bind(username)
    .bind(username)
    .fetch_all(&state.db)
    .await
    {
        Ok(members) => related.extend(members),
        Err(e) => warn!("activity: co-members lookup failed user={} err={}", username, e),
    }
    related.remove(username);
    related
}

/// Собеседники по личке, с которыми переписка взаимная: `username` писал им, и
/// они писали ему. Симметрично по построению.
async fn mutual_dm_peers(state: &AppState, username: &str) -> HashSet<String> {
    match sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT a.receiver FROM messages a
         WHERE a.server_id IS NULL AND a.sender = ?1 AND a.receiver <> ?1
           AND EXISTS (SELECT 1 FROM messages b
                       WHERE b.server_id IS NULL AND b.sender = a.receiver AND b.receiver = ?1)",
    )
    .bind(username)
    .fetch_all(&state.db)
    .await
    {
        Ok(peers) => peers.into_iter().collect(),
        Err(e) => {
            warn!("activity: dm peers lookup failed user={} err={}", username, e);
            HashSet::new()
        }
    }
}

/// Кто видит игровой статус `username` (и чей статус видит он сам): друзья,
/// соседи по серверам и собеседники по взаимной личке.
pub(crate) async fn activity_audience(state: &AppState, username: &str) -> HashSet<String> {
    let mut audience = related_users(state, username).await;
    audience.extend(mutual_dm_peers(state, username).await);
    audience.remove(username);
    audience
}

/// «Печатает…» в личке: клиент шлёт `client_typing {to, typing}`, собеседнику
/// уходит `user_typing {from, typing}`. Ничего не хранится — кадр живёт секунды,
/// у получателя облачко само гаснет по таймеру, если «перестал» не пришло.
///
/// Только между людьми, у которых уже есть общая переписка или дружба: иначе
/// любой авторизованный мог бы мигать облачком у незнакомого человека.
pub(crate) async fn relay_typing(state: &Arc<AppState>, from: &str, value: &Value) {
    let to = value["to"].as_str().unwrap_or_default().trim();
    if to.is_empty() || to.len() > 64 || to == from {
        return;
    }
    let typing = value["typing"].as_bool().unwrap_or(true);
    let related = sqlx::query_scalar::<_, i64>(
        "SELECT EXISTS(SELECT 1 FROM messages WHERE server_id IS NULL
                       AND ((sender = ?1 AND receiver = ?2) OR (sender = ?2 AND receiver = ?1)))
             OR EXISTS(SELECT 1 FROM friend_links
                       WHERE (user_low = ?1 AND user_high = ?2) OR (user_low = ?2 AND user_high = ?1))",
    )
    .bind(from)
    .bind(to)
    .fetch_one(&state.db)
    .await
    .unwrap_or(0);
    if related == 0 {
        return;
    }
    send_json_to_user(
        state,
        to,
        json!({ "type": "user_typing", "from": from, "typing": typing }),
    )
    .await;
}

// ------------------------------------------------------------
// История игр для профиля
// ------------------------------------------------------------

/// Сколько дней игра считается «недавней»: профиль не показывает и не считает ничего
/// старше двух недель (решение владельца, 2026-12-22).
const GAME_HISTORY_DAYS: i64 = 14;
const GAME_HISTORY_MS: i64 = GAME_HISTORY_DAYS * 24 * 3600 * 1000;
/// Строк истории на человека: название игры — свободный текст (ручной статус),
/// без потолка таблицу можно было бы раздуть.
const GAME_HISTORY_MAX_ROWS: i64 = 50;
/// Сколько игр профиль показывает: `GAME_HISTORY_LATEST` последних, остальные места — тем,
/// где за `GAME_HISTORY_DAYS` больше всего часов (решение владельца, 2026-12-22).
const GAME_HISTORY_SHOWN: usize = 10;
const GAME_HISTORY_LATEST: usize = 2;
/// Одна игровая сессия дольше суток — потерянный «стоп», а не реальные часы.
const MAX_SESSION_SECONDS: i64 = 24 * 3600;
/// Сеанс короче минуты в шкалу профиля не пишется: полосы от него не видно, а
/// мигающий статус раздул бы таблицу.
const MIN_STORED_SESSION_MS: i64 = 60 * 1000;
/// Перерыв короче этого — тот же сеанс (перезапуск игры, моргнувшая сеть).
const SESSION_MERGE_GAP_MS: i64 = 2 * 60 * 1000;
/// Потолок сеансов на человека (таблицу пишет клиент своими сменами статуса).
const GAME_SESSIONS_MAX_ROWS: i64 = 500;

/// Игра из профиля: название, когда играл последний раз (мс) и сколько секунд за
/// `GAME_HISTORY_DAYS`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct RecentGame {
    pub(crate) name: String,
    #[serde(rename = "lastPlayed")]
    pub(crate) last_played: i64,
    pub(crate) seconds: i64,
    /// Законченные сеансы за последние `GAME_HISTORY_DAYS`, `[начало, конец]` в мс, по возрастанию.
    /// Идущий сейчас сюда не входит — клиент достраивает его из живого статуса.
    /// Сеансы пишутся с 2026-12-22; у более старых игр список пуст.
    pub(crate) sessions: Vec<[i64; 2]>,
}

pub(crate) async fn init_game_history_table(pool: &sqlx::SqlitePool) {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS user_game_history (
            username TEXT NOT NULL,
            game TEXT NOT NULL,
            last_played INTEGER NOT NULL,
            total_seconds INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (username, game)
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы user_game_history");
    // Отдельные сеансы — для шкалы времени в профиле. Сеансы одной игры не
    // пересекаются (`store_session` склеивает), на этом держится счёт часов.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS user_game_sessions (
            username TEXT NOT NULL,
            game TEXT NOT NULL,
            started_at INTEGER NOT NULL,
            ended_at INTEGER NOT NULL,
            PRIMARY KEY (username, game, started_at)
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы user_game_sessions");
    for skip in NOT_GAMES {
        for table in ["user_game_history", "user_game_sessions"] {
            sqlx::query(&format!("DELETE FROM {table} WHERE lower(game) LIKE ?"))
                .bind(format!("%{skip}%"))
                .execute(pool)
                .await
                .ok();
        }
    }
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_user_game_history_recent
         ON user_game_history (username, last_played DESC)",
    )
    .execute(pool)
    .await
    .ok();
}

/// Записать смену ПУБЛИЧНОГО статуса аккаунта (то, что видят зрители). Игра, о
/// которой человек никому не говорит (`share:false`), в историю не попадает: в
/// профиле она стала бы утечкой ровно того, что он скрыл.
///
/// Конец сессии прибавляет секунды, начало и продолжение — только отметку
/// «играл». Тот же титул в обеих половинах смены (повтор с другим `id`) ничего не
/// считает заново: иначе одна сессия набегала бы дважды. По той же причине к сумме
/// прибавляется только то, чего ещё нет в сеансах: после обрыва сокета клиент
/// возвращается с прежним `since`, и конец игры приходит с уже посчитанным куском.
pub(crate) async fn record_game_change(
    pool: &sqlx::SqlitePool,
    username: &str,
    before: Option<&GameActivity>,
    after: Option<&GameActivity>,
    now_ms: i64,
) {
    let same = matches!((before, after), (Some(a), Some(b)) if a.name.eq_ignore_ascii_case(&b.name));
    if !same {
        if let Some(previous) = before {
            let started = previous.since.clamp(now_ms - MAX_SESSION_SECONDS * 1000, now_ms);
            let seconds = store_session(pool, username, &previous.name, started, now_ms).await / 1000;
            bump_game(pool, username, &previous.name, now_ms, seconds).await;
        }
    }
    if let Some(next) = after {
        bump_game(pool, username, &next.name, now_ms, 0).await;
    }
    let oldest = now_ms - GAME_HISTORY_MS * 3;
    sqlx::query(
        "DELETE FROM user_game_history
         WHERE username = ?1 AND (last_played < ?2 OR game NOT IN (
             SELECT game FROM user_game_history WHERE username = ?1
             ORDER BY last_played DESC LIMIT ?3))",
    )
    .bind(username)
    .bind(oldest)
    .bind(GAME_HISTORY_MAX_ROWS)
    .execute(pool)
    .await
    .ok();
}

/// Записать сеанс `[started, ended]`, склеив с соседними и пересекающимися сеансами
/// той же игры. Возвращает, сколько миллисекунд в нём новых, ещё не записанных.
async fn store_session(pool: &sqlx::SqlitePool, username: &str, game: &str, started: i64, ended: i64) -> i64 {
    match merge_session(pool, username, game, started, ended).await {
        Ok(added) => added,
        Err(e) => {
            warn!("activity: game session write failed user={} err={}", username, e);
            (ended - started).max(0)
        }
    }
}

async fn merge_session(
    pool: &sqlx::SqlitePool,
    username: &str,
    game: &str,
    started: i64,
    ended: i64,
) -> Result<i64, sqlx::Error> {
    let touching = sqlx::query_as::<_, (i64, i64)>(
        "SELECT started_at, ended_at FROM user_game_sessions
         WHERE username = ?1 AND game = ?2 AND ended_at >= ?3 AND started_at <= ?4",
    )
    .bind(username)
    .bind(game)
    .bind(started - SESSION_MERGE_GAP_MS)
    .bind(ended + SESSION_MERGE_GAP_MS)
    .fetch_all(pool)
    .await?;
    let known: i64 = touching
        .iter()
        .map(|(from, to)| (ended.min(*to) - started.max(*from)).max(0))
        .sum();
    let added = (ended - started - known).max(0);
    if touching.is_empty() && ended - started < MIN_STORED_SESSION_MS {
        return Ok(added);
    }
    let from = touching.iter().map(|(from, _)| *from).fold(started, i64::min);
    let to = touching.iter().map(|(_, to)| *to).fold(ended, i64::max);
    let mut tx = pool.begin().await?;
    for (old, _) in &touching {
        sqlx::query("DELETE FROM user_game_sessions WHERE username = ? AND game = ? AND started_at = ?")
            .bind(username)
            .bind(game)
            .bind(old)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(
        "INSERT OR REPLACE INTO user_game_sessions (username, game, started_at, ended_at) VALUES (?, ?, ?, ?)",
    )
    .bind(username)
    .bind(game)
    .bind(from)
    .bind(to)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM user_game_sessions
         WHERE username = ?1 AND (ended_at < ?2 OR rowid NOT IN (
             SELECT rowid FROM user_game_sessions WHERE username = ?1
             ORDER BY ended_at DESC LIMIT ?3))",
    )
    .bind(username)
    .bind(ended - GAME_HISTORY_MS)
    .bind(GAME_SESSIONS_MAX_ROWS)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(added)
}

/// Перерыв дольше окна профиля начинает сумму заново: старые часы в него уже не входят.
async fn bump_game(pool: &sqlx::SqlitePool, username: &str, game: &str, now_ms: i64, seconds: i64) {
    if let Err(e) = sqlx::query(
        "INSERT INTO user_game_history (username, game, last_played, total_seconds)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(username, game) DO UPDATE SET
            last_played = MAX(last_played, excluded.last_played),
            total_seconds = excluded.total_seconds
                + CASE WHEN last_played < ?5 THEN 0 ELSE total_seconds END",
    )
    .bind(username)
    .bind(game)
    .bind(now_ms)
    .bind(seconds)
    .bind(now_ms - GAME_HISTORY_MS)
    .execute(pool)
    .await
    {
        warn!("activity: game history write failed user={} err={}", username, e);
    }
}

/// `GAME_HISTORY_SHOWN` игр человека за последние `GAME_HISTORY_DAYS`: сначала
/// `GAME_HISTORY_LATEST` последних, дальше по убыванию часов. Идущая сейчас (`live`) — самая
/// последняя; её незаписанный ещё сеанс участвует в отборе, но в `seconds` не входит. Вправе
/// ли зритель их видеть, решает вызывающий (profiles.rs).
pub(crate) async fn recent_games(
    pool: &sqlx::SqlitePool,
    username: &str,
    live: Option<&GameActivity>,
) -> Vec<RecentGame> {
    let now = Utc::now().timestamp_millis();
    let since = now - GAME_HISTORY_MS;
    let mut sessions: HashMap<String, Vec<[i64; 2]>> = HashMap::new();
    match sqlx::query_as::<_, (String, i64, i64)>(
        "SELECT game, started_at, ended_at FROM user_game_sessions
         WHERE username = ? AND ended_at >= ? ORDER BY started_at",
    )
    .bind(username)
    .bind(since)
    .fetch_all(pool)
    .await
    {
        Ok(rows) => {
            for (game, from, to) in rows {
                sessions.entry(game).or_default().push([from, to]);
            }
        }
        Err(e) => warn!("activity: game sessions lookup failed user={} err={}", username, e),
    }
    let mut games: Vec<RecentGame> = match sqlx::query_as::<_, (String, i64, i64)>(
        "SELECT game, last_played, total_seconds FROM user_game_history
         WHERE username = ? AND last_played >= ?
         ORDER BY last_played DESC",
    )
    .bind(username)
    .bind(since)
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows
            .into_iter()
            .map(|(name, last_played, seconds)| {
                let sessions = sessions.remove(&name).unwrap_or_default();
                // Часы — только внутри окна. Накопленная сумма — для игр, сыгранных до
                // того, как сеансы начали записываться.
                let seconds = if sessions.is_empty() {
                    seconds
                } else {
                    sessions.iter().map(|[from, to]| (to - from.max(&since)) / 1000).sum()
                };
                RecentGame { name, last_played, seconds, sessions }
            })
            .collect(),
        Err(e) => {
            warn!("activity: recent games lookup failed user={} err={}", username, e);
            Vec::new()
        }
    };
    // Обе сортировки устойчивые: игры уже идут «свежие первыми», равные так и остаются.
    games.sort_by_key(|game| !live.is_some_and(|live| live.name.eq_ignore_ascii_case(&game.name)));
    let latest = GAME_HISTORY_LATEST.min(games.len());
    games[latest..]
        .sort_by_cached_key(|game| std::cmp::Reverse(game.seconds + unrecorded_seconds(game, live, now)));
    games.truncate(GAME_HISTORY_SHOWN);
    games
}

/// Сколько секунд идущего сейчас сеанса ещё не записано в `game.sessions` (после обрыва
/// сокета его начало уже там).
fn unrecorded_seconds(game: &RecentGame, live: Option<&GameActivity>, now_ms: i64) -> i64 {
    let Some(live) = live.filter(|live| live.name.eq_ignore_ascii_case(&game.name)) else {
        return 0;
    };
    let started = live.since.clamp(now_ms - MAX_SESSION_SECONDS * 1000, now_ms);
    let known: i64 = game.sessions.iter().map(|[from, to]| (to - from.max(&started)).max(0)).sum();
    (now_ms - started - known).max(0) / 1000
}

fn activity_payload(username: &str, activity: Option<&GameActivity>) -> Value {
    json!({
        "type": "user_activity",
        "username": username,
        "activity": activity,
    })
}

/// Разослать новое состояние `username` тем, кто его видит, и ему самому
/// (чтобы остальные его устройства показали то же самое).
async fn publish(state: &Arc<AppState>, username: &str, activity: Option<&GameActivity>) {
    let mut viewers: Vec<String> = activity_audience(state, username)
        .await
        .into_iter()
        .filter(|viewer| {
            state
                .user_connections
                .get(viewer)
                .map(|conns| !conns.is_empty())
                .unwrap_or(false)
        })
        .collect();
    viewers.sort();
    viewers.truncate(MAX_VIEWERS);
    viewers.push(username.to_string());
    let payload = activity_payload(username, activity);
    for viewer in viewers {
        send_json_to_user(state, &viewer, payload.clone()).await;
    }
}

/// Принять `client_activity` от соединения `connection_id`.
pub(crate) async fn set_connection_activity(
    state: &Arc<AppState>,
    connection_id: u64,
    username: &str,
    raw: &Value,
) {
    let now_ms = Utc::now().timestamp_millis();
    let next = parse_activity(raw, now_ms);
    let before = public_activity(state, username);
    let session_before = user_activity(state, username).is_some();
    let mut held = false;
    let mut wait_for: Option<Duration> = None;
    {
        let Some(mut entry) = state.push_presence.get_mut(&connection_id) else {
            return;
        };
        let current = entry.activity.as_ref().and_then(|c| c.activity.clone());
        if current == next {
            // Повтор клиента — ничего не менять и никого не будить. Отложенный кадр
            // к этому моменту устарел: принятое значение уже то же самое.
            entry.activity_pending = None;
            return;
        }
        if let Some(previous) = entry.activity.as_ref() {
            let elapsed = previous.updated_at.elapsed();
            if elapsed < MIN_UPDATE_INTERVAL {
                // Не выбрасываем: сброс «игра кончилась» в окне троттлинга раньше
                // терялся навсегда (клиент повторяет статус только при запущенной игре).
                // Запоминаем последний кадр и применяем, когда окно истечёт.
                if entry.activity_pending.is_none() {
                    wait_for = Some(MIN_UPDATE_INTERVAL - elapsed);
                }
                entry.activity_pending = Some(raw.clone());
                held = true;
            }
        }
        if !held {
            entry.activity_pending = None;
            entry.activity = Some(ConnectionActivity {
                activity: next,
                updated_at: Instant::now(),
            });
        }
    }
    if held {
        if let Some(wait) = wait_for {
            spawn_pending_activity(Arc::clone(state), connection_id, username.to_string(), wait);
        }
        return;
    }
    let after = public_activity(state, username);
    if before != after {
        info!(
            "[ACTIVITY] user={} game={:?}",
            username,
            after.as_ref().map(|a| a.name.as_str())
        );
        record_game_change(&state.db, username, before.as_ref(), after.as_ref(), now_ms).await;
        publish(state, username, after.as_ref()).await;
    }
    if session_before && user_activity(state, username).is_none() {
        crate::focus::on_session_ended(state, username);
    }
}

/// Применить отложенный троттлингом кадр, когда окно истечёт. Берётся самый свежий
/// кадр (`activity_pending`), поэтому несколько таких задач не расходятся: первая
/// забирает значение, остальные находят пусто. Сокет закрылся — запись пропала, и
/// задача молча выходит.
fn spawn_pending_activity(state: Arc<AppState>, connection_id: u64, username: String, wait: Duration) {
    tokio::spawn(async move {
        // Запас в 50 мс: иначе проверка окна на повторном входе могла бы сработать на микросекунду раньше.
        tokio::time::sleep(wait + Duration::from_millis(50)).await;
        let pending = match state.push_presence.get_mut(&connection_id) {
            Some(mut entry) => entry.activity_pending.take(),
            None => None,
        };
        if let Some(raw) = pending {
            set_connection_activity(&state, connection_id, &username, &raw).await;
        }
    });
}

/// Сокет закрылся: убрать его запись присутствия и, если от этого поменялся
/// статус аккаунта, сообщить зрителям.
pub(crate) async fn connection_closed(state: &Arc<AppState>, connection_id: u64, username: &str) {
    let before = public_activity(state, username);
    let session_before = user_activity(state, username).is_some();
    remove_connection_presence(state, connection_id);
    if before.is_some() {
        let after = public_activity(state, username);
        if before != after {
            record_game_change(
                &state.db,
                username,
                before.as_ref(),
                after.as_ref(),
                Utc::now().timestamp_millis(),
            )
            .await;
            publish(state, username, after.as_ref()).await;
        }
    }
    if session_before && user_activity(state, username).is_none() {
        crate::focus::on_session_ended(state, username);
    }
}

/// Статусы всех, кого `viewer` вправе видеть.
async fn visible_activities(state: &AppState, viewer: &str) -> HashMap<String, GameActivity> {
    let candidates: HashSet<String> = state
        .push_presence
        .iter()
        .filter(|entry| {
            entry
                .activity
                .as_ref()
                .and_then(|current| current.activity.as_ref())
                .map(|activity| activity.shared)
                .unwrap_or(false)
        })
        .map(|entry| entry.username.clone())
        .collect();
    if candidates.is_empty() {
        return HashMap::new();
    }
    let related = activity_audience(state, viewer).await;
    candidates
        .into_iter()
        .filter(|name| name != viewer && related.contains(name))
        .filter_map(|name| public_activity(state, &name).map(|activity| (name, activity)))
        .collect()
}

/// Первый кадр после подключения: текущие статусы друзей и соседей по серверам.
pub(crate) async fn send_activity_snapshot_to_user(state: &Arc<AppState>, viewer: &str) {
    let activities = visible_activities(state, viewer).await;
    if activities.is_empty() {
        return;
    }
    send_json_to_user(
        state,
        viewer,
        json!({ "type": "activity_snapshot", "activities": activities }),
    )
    .await;
}

/// `GET /api/activity` — тот же снимок по HTTP, для ручного обновления.
pub(crate) async fn get_activity(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(viewer): AuthenticatedUser,
) -> impl IntoResponse {
    Json(json!({ "activities": visible_activities(&state, &viewer).await }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{build_app_state, push::register_connection_presence, Config};
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    async fn test_state() -> Arc<AppState> {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "zali-activity-test-{}-{}",
            std::process::id(),
            n
        ));
        build_app_state(dir, Config::from_env()).await
    }

    async fn befriend(state: &Arc<AppState>, a: &str, b: &str) {
        let (low, high) = if a <= b { (a, b) } else { (b, a) };
        sqlx::query("INSERT INTO friend_links (user_low, user_high) VALUES (?, ?)")
            .bind(low)
            .bind(high)
            .execute(&state.db)
            .await
            .expect("insert friend link");
    }

    fn connect(state: &Arc<AppState>, username: &str) -> (u64, tokio::sync::mpsc::Receiver<String>) {
        let (tx, rx) = tokio::sync::mpsc::channel(16);
        state
            .user_connections
            .entry(username.to_string())
            .or_default()
            .push(tx);
        (register_connection_presence(state, username), rx)
    }

    fn game(name: &str) -> Value {
        json!({ "kind": "game", "name": name, "source": "process" })
    }

    #[test]
    fn a_game_name_is_cleaned_like_untrusted_input() {
        let parsed = parse_activity(
            &json!({ "name": "  Half\u{0}-Life \n\t 2  ", "id": "steam:220", "source": "STEAM" }),
            1_000,
        )
        .expect("activity");
        assert_eq!(parsed.name, "Half -Life 2");
        assert_eq!(parsed.id, "steam:220");
        assert_eq!(parsed.source, "steam");
        assert_eq!(parsed.since, 1_000);
    }

    fn playing(name: &str, since: i64) -> GameActivity {
        GameActivity { name: name.into(), id: String::new(), source: "process".into(), since, shared: true }
    }

    #[tokio::test]
    async fn sessions_are_stored_per_game_and_a_reconnect_does_not_count_twice() {
        let state = test_state().await;
        let db = &state.db;
        const MIN: i64 = 60_000;
        let start = Utc::now().timestamp_millis() - 10 * 3600 * 1000;
        let hades = playing("Hades", start);
        // Обрыв сокета через час: статус вернулся с прежним `since`, игра шла ещё час.
        record_game_change(db, "sess", None, Some(&hades), start).await;
        record_game_change(db, "sess", Some(&hades), None, start + 60 * MIN).await;
        record_game_change(db, "sess", None, Some(&hades), start + 65 * MIN).await;
        record_game_change(db, "sess", Some(&hades), None, start + 120 * MIN).await;
        // Отдельный сеанс той же игры, другая игра и сеанс короче минуты.
        let later = playing("Hades", start + 300 * MIN);
        record_game_change(db, "sess", Some(&later), None, start + 330 * MIN).await;
        let celeste = playing("Celeste", start + 130 * MIN);
        record_game_change(db, "sess", Some(&celeste), None, start + 190 * MIN).await;
        let blink = playing("Celeste", start + 400 * MIN);
        record_game_change(db, "sess", Some(&blink), None, start + 400 * MIN + 5_000).await;

        let games = recent_games(db, "sess", None).await;
        let of = |name: &str| games.iter().find(|g| g.name == name).expect("game").clone();
        assert_eq!(
            of("Hades").sessions,
            vec![[start, start + 120 * MIN], [start + 300 * MIN, start + 330 * MIN]]
        );
        assert_eq!(of("Hades").seconds, 150 * 60, "reconnect must not count the first hour twice");
        assert_eq!(of("Celeste").sessions, vec![[start + 130 * MIN, start + 190 * MIN]]);
    }

    #[tokio::test]
    async fn the_profile_shows_and_counts_two_weeks_only() {
        let state = test_state().await;
        let db = &state.db;
        const HOUR: i64 = 3600 * 1000;
        const DAY: i64 = 24 * HOUR;
        let now = Utc::now().timestamp_millis();
        for (name, from, hours) in [
            ("Hades", now - 20 * DAY, 5),
            ("Hades", now - 10 * DAY, 3),
            ("Hades", now - 2 * DAY, 2),
            ("Celeste", now - 15 * DAY, 4),
            ("Doom", now - 30 * DAY, 9),
        ] {
            record_game_change(db, "two", Some(&playing(name, from)), None, from + hours * HOUR).await;
        }
        // Вернулся в давно заброшенную игру: сеанс ещё идёт, прежние 9 часов не всплывают.
        record_game_change(db, "two", None, Some(&playing("Doom", now)), now).await;

        let games = recent_games(db, "two", None).await;
        let names: Vec<_> = games.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, ["Doom", "Hades"], "nothing older than two weeks");
        assert_eq!(games[0].seconds, 0);
        assert_eq!(games[1].seconds, 5 * 3600, "hours outside the window are not counted");
        assert_eq!(games[1].sessions.len(), 2);
    }

    #[tokio::test]
    async fn the_profile_keeps_the_two_latest_games_and_the_most_played() {
        let state = test_state().await;
        let db = &state.db;
        const HOUR: i64 = 3600 * 1000;
        let now = Utc::now().timestamp_millis();
        // Чем больше часов, тем давнее играл: отбор по свежести дал бы обратный набор.
        for hours in 1..=12 {
            let from = now - (hours + 1) * 24 * HOUR;
            let name = format!("Game {hours}");
            record_game_change(db, "top", Some(&playing(&name, from)), None, from + hours * HOUR).await;
        }
        let names = |games: Vec<RecentGame>| games.into_iter().map(|g| g.name).collect::<Vec<_>>();
        // Две последние — первыми, хотя часов в них меньше всего; дальше — по часам.
        let expected: Vec<_> = [1, 2].into_iter().chain((5..=12).rev()).map(|h| format!("Game {h}")).collect();
        assert_eq!(names(recent_games(db, "top", None).await), expected);

        // Идущая сейчас — самая последняя, даже если записана раньше других.
        let live = playing("Game 3", now - HOUR);
        let games = names(recent_games(db, "top", Some(&live)).await);
        assert_eq!(games[..3], ["Game 3", "Game 1", "Game 12"].map(String::from));
        assert_eq!(games.len(), 10);
    }

    #[test]
    fn nonsense_means_not_playing() {
        assert!(parse_activity(&Value::Null, 0).is_none());
        assert!(parse_activity(&json!("Quake"), 0).is_none());
        assert!(parse_activity(&json!({ "name": "   " }), 0).is_none());
        assert!(parse_activity(&json!({ "kind": "music", "name": "Song" }), 0).is_none());
        // Служебная папка лаунчера Epic — не игра, даже от старого клиента.
        assert!(parse_activity(&json!({ "name": "Epic Online Services" }), 0).is_none());
    }

    #[test]
    fn name_is_capped_and_unknown_source_is_demoted() {
        let long = "я".repeat(500);
        let parsed = parse_activity(&json!({ "name": long, "source": "evil" }), 5).expect("activity");
        assert_eq!(parsed.name.chars().count(), MAX_NAME_CHARS);
        assert_eq!(parsed.source, "process");
    }

    #[test]
    fn since_from_the_future_or_the_distant_past_is_replaced_by_now() {
        let now = 10_000_000_000;
        let future = parse_activity(&json!({ "name": "G", "since": now + 5 }), now).unwrap();
        assert_eq!(future.since, now);
        let ancient = parse_activity(&json!({ "name": "G", "since": 1 }), now).unwrap();
        assert_eq!(ancient.since, now);
        let fine = parse_activity(&json!({ "name": "G", "since": now - 60_000 }), now).unwrap();
        assert_eq!(fine.since, now - 60_000);
    }

    #[tokio::test]
    async fn a_friend_sees_the_game_and_a_stranger_does_not() {
        let state = test_state().await;
        befriend(&state, "alice", "bob").await;
        let (alice_conn, _alice_rx) = connect(&state, "alice");
        let (_bob_conn, mut bob_rx) = connect(&state, "bob");
        let (_eve_conn, mut eve_rx) = connect(&state, "eve");

        set_connection_activity(&state, alice_conn, "alice", &game("Dota 2")).await;

        let frame: Value =
            serde_json::from_str(&bob_rx.try_recv().expect("bob got a frame")).expect("json");
        assert_eq!(frame["type"], "user_activity");
        assert_eq!(frame["username"], "alice");
        assert_eq!(frame["activity"]["name"], "Dota 2");
        assert!(eve_rx.try_recv().is_err(), "a stranger must not receive it");
        assert!(visible_activities(&state, "eve").await.is_empty());
        assert!(visible_activities(&state, "bob").await.contains_key("alice"));
    }

    #[tokio::test]
    async fn people_on_a_common_server_see_each_other() {
        let state = test_state().await;
        for user in ["alice", "carol"] {
            sqlx::query(
                "INSERT INTO server_members (server_id, username, role, joined_at)
                 VALUES ('srv1', ?, 'member', CURRENT_TIMESTAMP)",
            )
            .bind(user)
            .execute(&state.db)
            .await
            .expect("insert member");
        }
        let (alice_conn, _rx) = connect(&state, "alice");
        let (_carol_conn, _carol_rx) = connect(&state, "carol");

        set_connection_activity(&state, alice_conn, "alice", &game("Factorio")).await;

        assert!(visible_activities(&state, "carol").await.contains_key("alice"));
    }

    async fn dm(state: &Arc<AppState>, sender: &str, receiver: &str) {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        sqlx::query(
            "INSERT INTO messages (id, sender, receiver, filename, timestamp)
             VALUES (?, ?, ?, 'f.zali', CURRENT_TIMESTAMP)",
        )
        .bind(format!("m{n}"))
        .bind(sender)
        .bind(receiver)
        .execute(&state.db)
        .await
        .expect("insert message");
    }

    #[tokio::test]
    async fn a_mutual_dm_partner_sees_the_game_but_a_one_way_sender_does_not() {
        let state = test_state().await;
        dm(&state, "alice", "bob").await;
        dm(&state, "bob", "alice").await;
        // eve только написала alice — ответа не было.
        dm(&state, "eve", "alice").await;
        let (alice_conn, _alice_rx) = connect(&state, "alice");
        let (_bob_conn, mut bob_rx) = connect(&state, "bob");
        let (_eve_conn, mut eve_rx) = connect(&state, "eve");

        set_connection_activity(&state, alice_conn, "alice", &game("Deadlock")).await;

        let frame: Value =
            serde_json::from_str(&bob_rx.try_recv().expect("bob got a frame")).expect("json");
        assert_eq!(frame["activity"]["name"], "Deadlock");
        assert!(eve_rx.try_recv().is_err(), "a one-way sender must not receive it");
        assert!(visible_activities(&state, "bob").await.contains_key("alice"));
        assert!(visible_activities(&state, "eve").await.is_empty());
    }

    #[tokio::test]
    async fn a_repeat_is_not_rebroadcast_and_a_clear_is() {
        let state = test_state().await;
        befriend(&state, "alice", "bob").await;
        let (alice_conn, _alice_rx) = connect(&state, "alice");
        let (_bob_conn, mut bob_rx) = connect(&state, "bob");
        let payload = json!({ "kind": "game", "name": "Celeste", "since": Utc::now().timestamp_millis() });

        set_connection_activity(&state, alice_conn, "alice", &payload).await;
        assert!(bob_rx.try_recv().is_ok());
        set_connection_activity(&state, alice_conn, "alice", &payload).await;
        assert!(bob_rx.try_recv().is_err(), "identical repeat must stay silent");

        // Раньше MIN_UPDATE_INTERVAL смена не принимается; обходим часы руками.
        state.push_presence.get_mut(&alice_conn).unwrap().activity.as_mut().unwrap().updated_at =
            Instant::now()
                .checked_sub(MIN_UPDATE_INTERVAL * 2)
                .expect("monotonic clock is past the throttle window");
        set_connection_activity(&state, alice_conn, "alice", &Value::Null).await;
        let frame: Value = serde_json::from_str(&bob_rx.try_recv().expect("clear")).unwrap();
        assert!(frame["activity"].is_null());
    }

    #[tokio::test]
    async fn a_flood_of_changes_is_throttled() {
        let state = test_state().await;
        let (conn, _rx) = connect(&state, "alice");
        set_connection_activity(&state, conn, "alice", &game("One")).await;
        set_connection_activity(&state, conn, "alice", &game("Two")).await;
        assert_eq!(user_activity(&state, "alice").unwrap().name, "One");
    }

    #[tokio::test]
    async fn a_clear_inside_the_throttle_window_is_applied_later_not_lost() {
        let state = test_state().await;
        befriend(&state, "alice", "bob").await;
        let (alice_conn, _alice_rx) = connect(&state, "alice");
        let (_bob_conn, mut bob_rx) = connect(&state, "bob");

        set_connection_activity(&state, alice_conn, "alice", &game("Celeste")).await;
        assert!(bob_rx.try_recv().is_ok());
        // Игра закрылась через секунду: сброс приходит внутри окна троттлинга.
        set_connection_activity(&state, alice_conn, "alice", &Value::Null).await;
        assert!(bob_rx.try_recv().is_err(), "held until the window passes");
        assert_eq!(user_activity(&state, "alice").unwrap().name, "Celeste");

        tokio::time::sleep(MIN_UPDATE_INTERVAL + Duration::from_millis(300)).await;
        let frame: Value = serde_json::from_str(&bob_rx.try_recv().expect("held clear is applied")).unwrap();
        assert!(frame["activity"].is_null());
        assert!(user_activity(&state, "alice").is_none());
    }

    #[tokio::test]
    async fn a_status_marked_not_shared_reaches_nobody_but_still_counts_as_playing() {
        let state = test_state().await;
        befriend(&state, "alice", "bob").await;
        let (alice_conn, _alice_rx) = connect(&state, "alice");
        let (_bob_conn, mut bob_rx) = connect(&state, "bob");
        let hidden = json!({ "kind": "game", "name": "Hades", "share": false });

        set_connection_activity(&state, alice_conn, "alice", &hidden).await;

        assert!(bob_rx.try_recv().is_err(), "a private status must not be broadcast");
        assert!(visible_activities(&state, "bob").await.is_empty());
        assert!(public_activity(&state, "alice").is_none());
        // Для режима «в игре» (focus.rs) она по-прежнему есть.
        assert_eq!(user_activity(&state, "alice").unwrap().name, "Hades");
    }

    #[tokio::test]
    async fn closing_the_socket_clears_the_status_for_friends() {
        let state = test_state().await;
        befriend(&state, "alice", "bob").await;
        let (alice_conn, _alice_rx) = connect(&state, "alice");
        let (_bob_conn, mut bob_rx) = connect(&state, "bob");
        set_connection_activity(&state, alice_conn, "alice", &game("Hades")).await;
        let _ = bob_rx.try_recv();

        connection_closed(&state, alice_conn, "alice").await;

        let frame: Value = serde_json::from_str(&bob_rx.try_recv().expect("clear")).unwrap();
        assert_eq!(frame["username"], "alice");
        assert!(frame["activity"].is_null());
        assert!(user_activity(&state, "alice").is_none());
    }

    #[tokio::test]
    async fn another_socket_keeps_the_status_alive() {
        let state = test_state().await;
        let (first, _rx1) = connect(&state, "alice");
        let (second, _rx2) = connect(&state, "alice");
        set_connection_activity(&state, first, "alice", &game("Portal")).await;

        connection_closed(&state, second, "alice").await;

        assert_eq!(user_activity(&state, "alice").unwrap().name, "Portal");
    }
}
