//! Антифрод: приостановка аккаунтов по подозрительной активности (2026-11-30).
//!
//! Решает не классификатор и не жалоба, а **накопление баллов**: каждый сигнал — запись в
//! `antifraud_signals` со своим весом, аккаунт приостанавливается, когда сумма весов за
//! сутки доходит до [`HOLD_SCORE`] (4). Ни один сигнал сам по себе до порога не дотягивает
//! (наибольший вес — 3): одна странность — это подозрение, а не приговор; приостановка —
//! когда набралось несколько разных.
//!
//! Сигналы (вес):
//! - **`device_match`** (3) — с этой установки приложения (заголовок `X-Zali-Install-ID`,
//!   случайный id в хранилище клиента, общий для всех аккаунтов на устройстве) уже входил
//!   аккаунт, который сейчас приостановлен или ограничен.
//! - **`ip_match`** (1) — то же по адресу (IPv6 сводится к /64, как в лимитах), только для
//!   аккаунта младше [`YOUNG_ACCOUNT_DAYS`] дней: адрес делят семья, общежитие, оператор CGNAT,
//!   у старого аккаунта это обычная жизнь. Устройство + адрес = 4: обход блокировки.
//! - **`msg_burst`** (2) — [`BURST_MESSAGES`] сообщений за [`BURST_WINDOW`]: человек так не пишет.
//! - **`stranger_fanout`** (2) — личные сообщения [`FANOUT_RECIPIENTS`]+ разным людям за
//!   [`FANOUT_WINDOW`], которые ни разу не отвечали; **`stranger_fanout_heavy`** (3) — то же для
//!   [`FANOUT_HEAVY`]+ (оба сигнала складываются: 5).
//! - **`server_spread`** (2) — [`SPREAD_MESSAGES`]+ сообщений в [`SPREAD_SERVERS`]+ разных
//!   серверах за [`SPREAD_WINDOW`].
//!
//! Один и тот же сигнал поведения записывается не чаще раза в 10 минут, поэтому
//! упорная рассылка набирает баллы, а не один раз вспыхивает.
//!
//! **Содержимое сообщений не читается.** Личная переписка сквозная (E2E), сервер видит
//! только «кто, кому, когда, сколько»: поэтому признаки поведенческие. Слова вроде «пароль»
//! ловит плашка на стороне получателя (`scam_warning.js`), это другое дело.
//!
//! **Мера** — настоящая запись `moderation_violations` (категория `antifraud`, тир «серьёзное»,
//! без ожидания проверки): стоит весь конвейер модерации — состояние в хабе, экран «аккаунт
//! приостановлен», возражение, снятие оператором, закрытие сокетов. Срок: 6 часов за
//! поведение, 3 суток, если среди сигналов есть обход блокировки. Оператор, снявший меру, гасит и сигналы: до
//! снятия они не считаются, а сигналы обхода [`SUPPRESS_AFTER_RELEASE_DAYS`] суток не
//! поднимаются заново (иначе тот же вход возвращал бы приостановку сразу после снятия).
//!
//! **Отпечатки** (`antifraud_fingerprints`) — не сырые адреса и id, а HMAC от них (ключ из
//! `JWT_SECRET`): база не выдаёт ни IP, ни id установки. Хранятся [`FINGERPRINT_RETENTION_DAYS`]
//! дней с последнего появления. Признак сверяется при входе, регистрации и `GET /api/auth/me`
//! (восстановление сессии) — не чаще раза в [`FINGERPRINT_RECHECK`] на пару «аккаунт — признак».
//!
//! **Аварийный выключатель** — `ANTIFRAUD_DISABLED=1` в окружении сервера: сигналы пишутся,
//! но не приостанавливают. Нужен на случай волны ложных срабатываний.
//!
//! Ограничения, о которых надо помнить: id установки — клиентский, его сбрасывает
//! переустановка или очистка данных, а адрес — VPN; это защита от несложного обхода, не
//! от целенаправленного. Новый аккаунт приостановленного, заведённый с чистого устройства и
//! адреса, этой системой не виден.

use crate::{moderation, AppState};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use chrono::{Duration as ChronoDuration, Utc};
use dashmap::DashMap;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqlitePool, Row};
use std::{
    collections::{HashSet, VecDeque},
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};
use tracing::{error, info, warn};
use uuid::Uuid;

/// Сумма весов за [`SCORE_WINDOW_HOURS`], с которой аккаунт приостанавливается.
pub(crate) const HOLD_SCORE: i64 = 4;
const SCORE_WINDOW_HOURS: i64 = 24;
pub(crate) const BEHAVIOUR_HOLD_HOURS: i64 = 6;
pub(crate) const EVASION_HOLD_HOURS: i64 = 72;
const SUPPRESS_AFTER_RELEASE_DAYS: i64 = 30;

const FINGERPRINT_RECHECK: Duration = Duration::from_secs(3600);
const FINGERPRINT_RETENTION_DAYS: i64 = 90;
const SIGNAL_RETENTION_DAYS: i64 = 60;
/// Больше стольких других аккаунтов на одном признаке не разбираем: общий адрес
/// провайдера, не обход.
const MAX_OTHERS_PER_FINGERPRINT: i64 = 100;
const YOUNG_ACCOUNT_DAYS: f64 = 3.0;

const BURST_MESSAGES: usize = 60;
const BURST_WINDOW: Duration = Duration::from_secs(30);
const FANOUT_RECIPIENTS: usize = 12;
const FANOUT_HEAVY: i64 = 25;
const FANOUT_WINDOW: Duration = Duration::from_secs(600);
const SPREAD_SERVERS: usize = 8;
const SPREAD_MESSAGES: usize = 30;
const SPREAD_WINDOW: Duration = Duration::from_secs(300);
/// Один и тот же сигнал поведения не записывается чаще — иначе непрерывная рассылка
/// набирала бы вес на каждом сообщении.
const BEHAVIOUR_COOLDOWN: ChronoDuration = ChronoDuration::minutes(10);
const EVASION_COOLDOWN: ChronoDuration = ChronoDuration::hours(24);
/// Проверка «не знакомые ли это» — запрос в БД, не чаще раза в минуту на аккаунт.
const STRANGER_CHECK_EVERY: Duration = Duration::from_secs(60);
/// Рассылка выросла на столько адресатов — проверяем снова, не дожидаясь минуты.
const FANOUT_RECHECK_GROWTH: usize = 4;
const MAX_EVENTS_PER_USER: usize = 240;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    DeviceMatch,
    IpMatch,
    MsgBurst,
    StrangerFanout,
    StrangerFanoutHeavy,
    ServerSpread,
}

impl Kind {
    fn key(self) -> &'static str {
        match self {
            Kind::DeviceMatch => "device_match",
            Kind::IpMatch => "ip_match",
            Kind::MsgBurst => "msg_burst",
            Kind::StrangerFanout => "stranger_fanout",
            Kind::StrangerFanoutHeavy => "stranger_fanout_heavy",
            Kind::ServerSpread => "server_spread",
        }
    }

    fn is_evasion(self) -> bool {
        matches!(self, Kind::DeviceMatch | Kind::IpMatch)
    }

    fn cooldown(self) -> ChronoDuration {
        if self.is_evasion() { EVASION_COOLDOWN } else { BEHAVIOUR_COOLDOWN }
    }
}

fn is_evasion_key(key: &str) -> bool {
    key == Kind::DeviceMatch.key() || key == Kind::IpMatch.key()
}

struct Event {
    at: Instant,
    /// Получатель личного сообщения (в нижнем регистре); `None` — сообщение в канал сервера.
    dm_to: Option<String>,
    server: Option<String>,
}

#[derive(Default)]
struct Activity {
    events: VecDeque<Event>,
    last_stranger_check: Option<Instant>,
    /// Сколько разных адресатов было на прошлой проверке: рассылка растёт, а проверка
    /// (запрос в БД) идёт не чаще раза в минуту — без этого тяжёлая рассылка
    /// не поднималась бы выше первой отметки.
    last_checked_recipients: usize,
}

pub(crate) struct Runtime {
    enabled: bool,
    /// «аккаунт|вид|отпечаток» → когда сверяли в последний раз.
    seen: DashMap<String, Instant>,
    activity: DashMap<String, Activity>,
}

impl Runtime {
    pub(crate) fn new() -> Self {
        let disabled = std::env::var("ANTIFRAUD_DISABLED")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(false);
        if disabled {
            warn!("antifraud: ANTIFRAUD_DISABLED — сигналы пишутся, аккаунты не приостанавливаются");
        }
        Self { enabled: !disabled, seen: DashMap::new(), activity: DashMap::new() }
    }
}

pub(crate) async fn init_tables(pool: &SqlitePool) {
    let statements = [
        "CREATE TABLE IF NOT EXISTS antifraud_fingerprints (
            username TEXT NOT NULL,
            kind TEXT NOT NULL,
            fp TEXT NOT NULL,
            first_seen TEXT NOT NULL,
            last_seen TEXT NOT NULL,
            PRIMARY KEY (username, kind, fp)
        )",
        "CREATE INDEX IF NOT EXISTS idx_antifraud_fp_lookup ON antifraud_fingerprints(kind, fp)",
        "CREATE TABLE IF NOT EXISTS antifraud_signals (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            kind TEXT NOT NULL,
            weight INTEGER NOT NULL,
            detail TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS idx_antifraud_signals_user ON antifraud_signals(username, created_at)",
    ];
    for sql in statements {
        sqlx::query(sql).execute(pool).await.expect("Ошибка создания таблиц antifraud");
    }
}

/// Фоновая уборка: старые отпечатки и сигналы, остывшая память. Раз в час.
pub(crate) fn spawn_janitor(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(3600));
        tick.tick().await;
        loop {
            tick.tick().await;
            let now = Utc::now();
            let fp_cut = moderation::ts(now - ChronoDuration::days(FINGERPRINT_RETENTION_DAYS));
            let sig_cut = moderation::ts(now - ChronoDuration::days(SIGNAL_RETENTION_DAYS));
            if let Err(e) = sqlx::query("DELETE FROM antifraud_fingerprints WHERE last_seen < ?")
                .bind(&fp_cut)
                .execute(&state.db)
                .await
            {
                error!("antifraud: уборка отпечатков: {}", e);
            }
            if let Err(e) = sqlx::query("DELETE FROM antifraud_signals WHERE created_at < ?")
                .bind(&sig_cut)
                .execute(&state.db)
                .await
            {
                error!("antifraud: уборка сигналов: {}", e);
            }
            state.antifraud.seen.retain(|_, at| at.elapsed() < FINGERPRINT_RECHECK);
            state
                .antifraud
                .activity
                .retain(|_, a| a.events.back().is_some_and(|e| e.at.elapsed() < FANOUT_WINDOW));
        }
    });
}

// ════════════════════════════════════════════════════════════════════════════
// Отпечатки: устройство и адрес
// ════════════════════════════════════════════════════════════════════════════

fn fingerprint_key(state: &AppState) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"zali.antifraud.fp.key.v1\0");
    hasher.update(&state.config.jwt_secret);
    hasher.finalize().into()
}

/// HMAC от значения признака, 32 hex-символа: из базы не восстановить ни адрес, ни id.
fn fingerprint(state: &AppState, kind: &str, value: &str) -> String {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&fingerprint_key(state)).expect("HMAC принимает ключ любой длины");
    mac.update(kind.as_bytes());
    mac.update(b"\0");
    mac.update(value.as_bytes());
    let mut hex = crate::hex_encode(&mac.finalize().into_bytes());
    hex.truncate(32);
    hex
}

/// Id установки из заголовка: `ins_` и 16–64 символа `[A-Za-z0-9_-]`. Всё прочее —
/// как будто заголовка нет: значение идёт в HMAC, но мусор в базе не нужен.
pub(crate) fn header_install_id(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get("x-zali-install-id")?.to_str().ok()?.trim();
    let tail = raw.strip_prefix("ins_")?;
    let valid = (16..=64).contains(&tail.len())
        && tail.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    valid.then(|| raw.to_string())
}

/// Гость и пустое имя защите не подлежат: гостем ходит любой без токена.
fn exempt(username: &str) -> bool {
    username.trim().is_empty() || username == "Zalikus"
}

/// Вход, регистрация, восстановление сессии: записать, откуда пришёл аккаунт, и сверить
/// с приостановленными. Не ломает запрос — ошибки только в журнал.
pub(crate) async fn observe_auth(state: &Arc<AppState>, username: &str, remote: SocketAddr, headers: &HeaderMap) {
    if exempt(username) {
        return;
    }
    let ip = crate::rate_bucket_ip(crate::extract_client_ip(remote, headers)).to_string();
    let mut points: Vec<(&'static str, String)> = vec![("ip", fingerprint(state, "ip", &ip))];
    if let Some(install) = header_install_id(headers) {
        points.push(("device", fingerprint(state, "device", &install)));
    }
    let lower = username.to_lowercase();
    let now = Instant::now();
    let mut due: Vec<(&'static str, String)> = Vec::new();
    for (kind, fp) in points {
        let key = format!("{}|{}|{}", lower, kind, fp);
        let fresh = state.antifraud.seen.get(&key).is_some_and(|at| now.duration_since(*at) < FINGERPRINT_RECHECK);
        if !fresh {
            state.antifraud.seen.insert(key, now);
            due.push((kind, fp));
        }
    }
    if due.is_empty() {
        return;
    }

    let stamp = moderation::ts(Utc::now());
    let mut device_with: Vec<String> = Vec::new();
    let mut ip_with: Vec<String> = Vec::new();
    for (kind, fp) in &due {
        let stored = sqlx::query(
            "INSERT INTO antifraud_fingerprints (username, kind, fp, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(username, kind, fp) DO UPDATE SET last_seen = excluded.last_seen",
        )
        .bind(username)
        .bind(kind)
        .bind(fp)
        .bind(&stamp)
        .bind(&stamp)
        .execute(&state.db)
        .await;
        if let Err(e) = stored {
            error!("antifraud: запись отпечатка: {}", e);
            continue;
        }
        let others: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT username FROM antifraud_fingerprints
             WHERE kind = ? AND fp = ? AND lower(username) != lower(?)
             ORDER BY last_seen DESC LIMIT ?",
        )
        .bind(kind)
        .bind(fp)
        .bind(username)
        .bind(MAX_OTHERS_PER_FINGERPRINT)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();
        let restricted: Vec<String> =
            others.into_iter().filter(|other| moderation::has_active_restriction(state, other)).collect();
        match *kind {
            "device" => device_with = restricted,
            _ => ip_with = restricted,
        }
    }
    if device_with.is_empty() && ip_with.is_empty() {
        return;
    }
    if released_recently(state, username).await {
        info!("antifraud: {} — обход не поднимается, мера недавно снята оператором", username);
        return;
    }
    // Устройство и адрес по отдельности — только подозрение (3 и 1, порог 4): общий
    // компьютер или общий Wi-Fi не повод для блокировки. Вместе — уже обход.
    if !device_with.is_empty() {
        raise(state, username, Kind::DeviceMatch, 3, json!({ "with": device_with })).await;
    }
    // Адрес считается только у молодого аккаунта: старый на общем адресе — обычная жизнь.
    if !ip_with.is_empty() && account_age_days(&state.db, username).await < YOUNG_ACCOUNT_DAYS {
        raise(state, username, Kind::IpMatch, 1, json!({ "with": ip_with })).await;
    }
}

async fn account_age_days(pool: &SqlitePool, username: &str) -> f64 {
    sqlx::query_scalar::<_, Option<f64>>("SELECT julianday('now') - julianday(created_at) FROM users WHERE username = ?")
        .bind(username)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .flatten()
        .unwrap_or(f64::MAX)
}

async fn released_recently(state: &AppState, username: &str) -> bool {
    moderation::antifraud_last_release(&state.db, username)
        .await
        .is_some_and(|at| at > Utc::now() - ChronoDuration::days(SUPPRESS_AFTER_RELEASE_DAYS))
}

// ════════════════════════════════════════════════════════════════════════════
// Поведение: сообщения
// ════════════════════════════════════════════════════════════════════════════

/// Вызывается после записи нового сообщения. Содержимого не читает — только счёт.
/// `receiver` — адресат личного сообщения; для канала сервера — `server_id`.
pub(crate) async fn observe_message(state: &Arc<AppState>, sender: &str, receiver: &str, server_id: Option<&str>) {
    if exempt(sender) {
        return;
    }
    let now = Instant::now();
    let (burst, spread, fanout_due, dm_count) = {
        let mut activity = state.antifraud.activity.entry(sender.to_lowercase()).or_default();
        while activity.events.front().is_some_and(|e| now.duration_since(e.at) > FANOUT_WINDOW) {
            activity.events.pop_front();
        }
        if activity.events.len() >= MAX_EVENTS_PER_USER {
            activity.events.pop_front();
        }
        activity.events.push_back(Event {
            at: now,
            dm_to: server_id.is_none().then(|| receiver.to_lowercase()).filter(|to| *to != sender.to_lowercase()),
            server: server_id.map(str::to_string),
        });

        let burst = activity.events.iter().filter(|e| now.duration_since(e.at) <= BURST_WINDOW).count() >= BURST_MESSAGES;
        let recent_servers: Vec<&String> = activity
            .events
            .iter()
            .filter(|e| now.duration_since(e.at) <= SPREAD_WINDOW)
            .filter_map(|e| e.server.as_ref())
            .collect();
        let spread = recent_servers.len() >= SPREAD_MESSAGES
            && recent_servers.iter().collect::<HashSet<_>>().len() >= SPREAD_SERVERS;
        let dm_recipients: HashSet<&String> = activity.events.iter().filter_map(|e| e.dm_to.as_ref()).collect();
        let dm_count = dm_recipients.len();
        let due = dm_count >= FANOUT_RECIPIENTS
            && (dm_count >= activity.last_checked_recipients + FANOUT_RECHECK_GROWTH
                // Порог тяжёлой рассылки не должен проскакивать между проверками.
                || (dm_count >= FANOUT_HEAVY as usize && activity.last_checked_recipients < FANOUT_HEAVY as usize)
                || activity.last_stranger_check.map_or(true, |at| now.duration_since(at) >= STRANGER_CHECK_EVERY));
        if due {
            activity.last_stranger_check = Some(now);
            activity.last_checked_recipients = dm_count;
        }
        (burst, spread, due, dm_count)
    };

    if burst {
        raise(state, sender, Kind::MsgBurst, 2, json!({ "messages": BURST_MESSAGES, "seconds": BURST_WINDOW.as_secs() })).await;
    }
    if spread {
        raise(state, sender, Kind::ServerSpread, 2, json!({ "servers": SPREAD_SERVERS, "seconds": SPREAD_WINDOW.as_secs() })).await;
    }
    if fanout_due {
        let strangers = count_strangers(&state.db, sender).await;
        let detail = json!({ "strangers": strangers, "recipients": dm_count });
        if strangers >= FANOUT_HEAVY {
            raise(state, sender, Kind::StrangerFanoutHeavy, 3, detail).await;
        } else if strangers >= FANOUT_RECIPIENTS as i64 {
            raise(state, sender, Kind::StrangerFanout, 2, detail).await;
        }
    }
}

/// Скольким разным людям человек писал в личку за окно, а они ему — ни разу.
async fn count_strangers(pool: &SqlitePool, sender: &str) -> i64 {
    let since = Utc::now() - ChronoDuration::seconds(FANOUT_WINDOW.as_secs() as i64);
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM (
            SELECT DISTINCT lower(m.receiver) FROM messages m
            WHERE m.sender = ? AND m.server_id IS NULL AND m.timestamp > ? AND lower(m.receiver) != lower(m.sender)
              AND NOT EXISTS (
                  SELECT 1 FROM messages r
                  WHERE r.sender = m.receiver AND r.receiver = m.sender AND r.server_id IS NULL
              )
        )",
    )
    .bind(sender)
    .bind(since)
    .fetch_one(pool)
    .await
    .unwrap_or(0)
}

// ════════════════════════════════════════════════════════════════════════════
// Сигнал → решение
// ════════════════════════════════════════════════════════════════════════════

/// Записывает сигнал (не чаще раза за срок остывания) и проверяет сумму.
async fn raise(state: &Arc<AppState>, username: &str, kind: Kind, weight: i64, detail: Value) {
    let now = Utc::now();
    let recent: Option<String> = sqlx::query_scalar(
        "SELECT id FROM antifraud_signals WHERE username = ? AND kind = ? AND created_at > ? LIMIT 1",
    )
    .bind(username)
    .bind(kind.key())
    .bind(moderation::ts(now - kind.cooldown()))
    .fetch_optional(&state.db)
    .await
    .unwrap_or(None);
    if recent.is_none() {
        let stored = sqlx::query(
            "INSERT INTO antifraud_signals (id, username, kind, weight, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(username)
        .bind(kind.key())
        .bind(weight)
        .bind(detail.to_string())
        .bind(moderation::ts(now))
        .execute(&state.db)
        .await;
        if let Err(e) = stored {
            error!("antifraud: запись сигнала: {}", e);
            return;
        }
        info!("antifraud: {} — сигнал {} (вес {})", username, kind.key(), weight);
    }
    evaluate(state, username).await;
}

async fn evaluate(state: &Arc<AppState>, username: &str) {
    let now = Utc::now();
    let mut since = now - ChronoDuration::hours(SCORE_WINDOW_HOURS);
    // Снятая оператором мера обнуляет счёт: сигналы до снятия больше не считаются.
    if let Some(released) = moderation::antifraud_last_release(&state.db, username).await {
        since = since.max(released);
    }
    let rows = sqlx::query("SELECT kind, weight FROM antifraud_signals WHERE username = ? AND created_at > ?")
        .bind(username)
        .bind(moderation::ts(since))
        .fetch_all(&state.db)
        .await
        .unwrap_or_default();
    let score: i64 = rows.iter().map(|r| r.get::<i64, _>("weight")).sum();
    if score < HOLD_SCORE {
        return;
    }
    let mut kinds: Vec<String> = rows.iter().map(|r| r.get::<String, _>("kind")).collect();
    kinds.sort();
    kinds.dedup();
    if !state.antifraud.enabled {
        info!("antifraud: {} набрал {} ({}), но ANTIFRAUD_DISABLED", username, score, kinds.join(","));
        return;
    }
    let hours = if kinds.iter().any(|k| is_evasion_key(k)) { EVASION_HOLD_HOURS } else { BEHAVIOUR_HOLD_HOURS };
    let applied = moderation::apply_antifraud_measure(state, username, hours, &kinds, score).await;
    if applied {
        warn!("antifraud: аккаунт {} приостановлен на {} ч (счёт {}: {})", username, hours, score, kinds.join(", "));
    }
}

// ════════════════════════════════════════════════════════════════════════════
// Оператор: GET /api/admin/antifraud
// ════════════════════════════════════════════════════════════════════════════

/// Последние сигналы и действующие меры. Снять меру — тем же путём, что любую меру
/// модерации (`/api/admin/moderation/violations/:id/revoke`).
pub(crate) async fn admin_overview(State(state): State<Arc<AppState>>, headers: HeaderMap) -> impl IntoResponse {
    if !crate::operator_authorized(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let signals: Vec<Value> = sqlx::query(
        "SELECT username, kind, weight, detail, created_at FROM antifraud_signals ORDER BY created_at DESC LIMIT 100",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default()
    .iter()
    .map(|r| {
        json!({
            "username": r.get::<String, _>("username"),
            "kind": r.get::<String, _>("kind"),
            "weight": r.get::<i64, _>("weight"),
            "detail": serde_json::from_str::<Value>(&r.get::<String, _>("detail")).unwrap_or(json!({})),
            "createdAt": r.get::<String, _>("created_at"),
        })
    })
    .collect();
    let holds: Vec<Value> = sqlx::query(
        "SELECT id, username, expires_at, created_at, place, appeal_status, appeal_text FROM moderation_violations
         WHERE category = 'antifraud' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT 100",
    )
    .bind(moderation::ts(Utc::now()))
    .fetch_all(&state.db)
    .await
    .unwrap_or_default()
    .iter()
    .map(|r| {
        json!({
            "violationId": r.get::<String, _>("id"),
            "username": r.get::<String, _>("username"),
            "expiresAt": r.get::<Option<String>, _>("expires_at"),
            "createdAt": r.get::<String, _>("created_at"),
            "signals": serde_json::from_str::<Value>(&r.get::<String, _>("place")).unwrap_or(json!({}))["signals"].clone(),
            "appealStatus": r.get::<Option<String>, _>("appeal_status"),
            "appealText": r.get::<Option<String>, _>("appeal_text"),
        })
    })
    .collect();
    Json(json!({ "enabled": state.antifraud.enabled, "holdScore": HOLD_SCORE, "holds": holds, "signals": signals }))
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(value: &str) -> HeaderMap {
        let mut map = HeaderMap::new();
        map.insert("x-zali-install-id", HeaderValue::from_str(value).unwrap());
        map
    }

    #[test]
    fn install_id_is_validated_before_use() {
        assert!(header_install_id(&headers("ins_abcdefghijklmnop")).is_some());
        assert!(header_install_id(&headers("ins_ab-cd_ef-gh_ij-kl_mn")).is_some());
        // без префикса, короткий, слишком длинный, чужие символы
        assert!(header_install_id(&headers("abcdefghijklmnopqrst")).is_none());
        assert!(header_install_id(&headers("ins_short")).is_none());
        assert!(header_install_id(&headers(&format!("ins_{}", "a".repeat(65)))).is_none());
        assert!(header_install_id(&headers("ins_abcdefghijklmn op")).is_none());
        assert!(header_install_id(&HeaderMap::new()).is_none());
    }

    #[test]
    fn only_evasion_signals_are_suppressed_after_release() {
        assert!(is_evasion_key("device_match") && is_evasion_key("ip_match"));
        assert!(!is_evasion_key("msg_burst") && !is_evasion_key("stranger_fanout_heavy"));
        assert!(Kind::DeviceMatch.is_evasion() && !Kind::MsgBurst.is_evasion());
    }

    #[test]
    fn no_single_signal_reaches_the_threshold() {
        // Веса: устройство 3, адрес 1, всплеск 2, рассылка 2 и 3, разброс по серверам 2.
        for weight in [3, 1, 2, 2, 3, 2] {
            assert!(weight < HOLD_SCORE, "один сигнал не должен приостанавливать");
        }
        // Обход блокировки: устройство + адрес. Рассылка: обычная + тяжёлая.
        assert!(3 + 1 >= HOLD_SCORE);
        assert!(2 + 3 >= HOLD_SCORE);
        // Устройство и всплеск, два всплеска — тоже копятся до порога.
        assert!(3 + 2 >= HOLD_SCORE && 2 + 2 >= HOLD_SCORE);
        // Устройство без других признаков — ещё нет.
        assert!(3 < HOLD_SCORE);
    }
}
