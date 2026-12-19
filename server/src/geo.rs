//! «Карта»: обмен геолокацией в кругах, метки, остывающий след и подложка карты.
//!
//! **Сервер не знает, кто где.** Точка, след и метка шифруются на устройстве отдельно
//! для каждого получателя (ключами личной переписки) и приходят сюда словарём
//! `получатель → шифртекст` (base64). Сервер проверяет только, кому можно класть, хранит
//! последнее и пересылает по WS. Открыто видно лишь то, без чего не работает доставка:
//! состав круга, кто сейчас делится, до какого времени, включён ли след, когда истекает метка.
//!
//! * **Круг** (`geo_circles`): `personal` — ровно два человека, один на пару; `group` — до
//!   [`GROUP_MAX_MEMBERS`]. В круг не попадают без согласия: приглашённый (`invited`)
//!   ничего не получает и ничего не видит, пока сам не примет (`active`). Приглашает только
//!   владелец. Владелец ушёл — круг переходит к самому давнему участнику, ушли все — удаляется.
//! * **Шаринг** (`geo_shares`): человек делится точкой в конкретном круге до `until` (мс) или
//!   «пока не выключит» (`null`, но не дольше [`SHARE_MAX_SILENCE_MS`] без новых точек — см.
//!   [`sweep`]). `trail` — его собственное согласие показывать след; включить его за другого нельзя.
//! * **Точка** (`geo_positions`): последняя на круг/отправитель/устройство/получатель. Перестал
//!   делиться, вышел или был удалён из круга — точки и следы удаляются сразу, не по TTL.
//! * **След** (`geo_tracks`): сжатый трек за сутки, целиком пере-выкладывается владельцем
//!   (сервер его не дополняет — он его не видит). Живёт [`TRACK_TTL_MS`] от последней выкладки.
//! * **Метка** (`geo_marks` + `geo_mark_blobs`): личная (`circleId: null`, получатель — только
//!   автор, чтобы метка была на всех его устройствах) или общая в круге. Время события,
//!   напоминание и место — внутри шифртекста; открыт только `expiresAt` для уборки.
//!   Новый участник круга старых меток не получит, пока авторы не пере-зашифруют их и для
//!   него — клиент делает это по `geo_changed`.
//! * **Тайлы** (`/api/geo/tiles/:z/:x/:y`): прокси подложки с дисковым кешем в
//!   `<data_dir>/tiles`, чтобы тайл-сервер видел только наш сервер, а не кто какой район
//!   смотрит. Только с авторизацией (иначе это открытый прокси к OSM). Политика OSM: внятный
//!   User-Agent, не больше двух соединений, кеш не меньше недели.
//!
//! WS-события: `geo_position` (точка, шифртекст внутри — карте не нужен лишний запрос),
//! `geo_track` (след обновился, скачать `GET /api/geo/tracks`), `geo_changed` (круг, участники,
//! шаринг или метки — перечитать `GET /api/geo/state`).

use crate::{realtime::send_json_to_user, AppState, AuthenticatedUser};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path as FsPath, PathBuf},
    sync::{Arc, OnceLock},
    time::{Duration, Instant, SystemTime},
};
use tracing::{error, info, warn};
use uuid::Uuid;

/// Сколько людей в групповом круге.
pub(crate) const GROUP_MAX_MEMBERS: i64 = 50;
/// В скольких кругах (включая приглашения) может состоять человек.
const MAX_CIRCLES_PER_USER: i64 = 50;
const MAX_NAME_CHARS: usize = 64;
/// Шифртекст одной точки (координаты, точность, скорость, заряд — с запасом под конверт).
const POSITION_BLOB_MAX: usize = 2 * 1024;
/// Шифртекст суточного следа на одного получателя (сжатый, прорежённый клиентом).
const TRACK_BLOB_MAX: usize = 96 * 1024;
/// Шифртекст метки (место, название, время события, напоминания).
const MARK_BLOB_MAX: usize = 8 * 1024;
const MAX_PERSONAL_MARKS: i64 = 200;
const MAX_CIRCLE_MARKS: i64 = 300;
/// Сколько живёт след после последней выкладки.
pub(crate) const TRACK_TTL_MS: i64 = 24 * 60 * 60 * 1000;
/// Шаринг «пока не выключу» сам гаснет, если устройство молчит столько времени
/// (удалили приложение, телефон потерян): иначе последняя точка висела бы вечно.
pub(crate) const SHARE_MAX_SILENCE_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Дальше этого шаринг «до времени» не заказывают — для бессрочного есть `null`.
const SHARE_MAX_AHEAD_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// Меньше этого между выкладками точек одного человека — 429 (фон шлёт раз в десятки секунд).
const POSITION_MIN_INTERVAL: Duration = Duration::from_millis(900);
/// Самый крупный масштаб подложки.
const TILE_MAX_ZOOM: u32 = 19;
/// Через сколько закешированный тайл перезапрашивается (политика OSM — не чаще недели).
const TILE_FRESH: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const TILE_MAX_BYTES: usize = 512 * 1024;
/// Тайлов не из кеша на человека за окно — защита от выкачивания карты через нас.
const TILE_MISSES_PER_WINDOW: u32 = 240;
const TILE_MISS_WINDOW: Duration = Duration::from_secs(60);
/// Подложка по умолчанию; `ZALI_TILE_UPSTREAM=off` выключает прокси.
pub(crate) const DEFAULT_TILE_UPSTREAM: &str = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
pub(crate) const DEFAULT_TILE_CACHE_MB: u64 = 512;
/// Векторная подложка по умолчанию — OpenFreeMap (без ключа и лимитов, данные OSM).
pub(crate) const DEFAULT_VECTOR_UPSTREAM: &str = "https://tiles.openfreemap.org";
/// Векторные тайлы у OpenMapTiles-схемы есть до 14-го уровня, дальше клиент их растягивает.
const VECTOR_MAX_ZOOM: u32 = 14;
/// Плотный городской тайл 14-го уровня бывает под мегабайт.
const VECTOR_MAX_BYTES: usize = 4 * 1024 * 1024;
/// Набор значков стиля (путь в стилях OpenFreeMap).
const VECTOR_SPRITE_PATH: &str = "sprites/ofm_f384/ofm";
/// Адрес тайлов меняется с каждой сборкой планеты — TileJSON перечитывается так часто.
const VECTOR_TILEJSON_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// Политика OSM требует опознаваемого клиента; адрес — публичный сайт проекта.
const TILE_USER_AGENT: &str = "ZaliMessenger-TileCache/1.0 (+https://msg.zalikus.org)";

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(crate) async fn init_tables(pool: &SqlitePool) {
    // Таблица точек 0.2b118 — без устройства в ключе. В ней только последние точки (через
    // минуты их перешлют снова), поэтому её не переносят, а пересоздают.
    let has_device = sqlx::query("SELECT 1 FROM pragma_table_info('geo_positions') WHERE name = 'device'")
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .is_some();
    let exists = sqlx::query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'geo_positions'")
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .is_some();
    if exists && !has_device {
        sqlx::query("DROP TABLE geo_positions").execute(pool).await.expect("Ошибка миграции geo_positions");
    }
    let statements = [
        "CREATE TABLE IF NOT EXISTS geo_circles (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            name TEXT NOT NULL DEFAULT '',
            owner TEXT NOT NULL,
            created_at INTEGER NOT NULL
        )",
        "CREATE TABLE IF NOT EXISTS geo_members (
            circle_id TEXT NOT NULL,
            username TEXT NOT NULL,
            role TEXT NOT NULL,
            status TEXT NOT NULL,
            invited_by TEXT NOT NULL,
            joined_at INTEGER NOT NULL,
            PRIMARY KEY (circle_id, username)
        )",
        "CREATE INDEX IF NOT EXISTS idx_geo_members_user ON geo_members(username)",
        "CREATE TABLE IF NOT EXISTS geo_shares (
            circle_id TEXT NOT NULL,
            username TEXT NOT NULL,
            until INTEGER,
            trail INTEGER NOT NULL DEFAULT 0,
            started_at INTEGER NOT NULL,
            last_seen INTEGER NOT NULL,
            PRIMARY KEY (circle_id, username)
        )",
        // Точка — на устройство отправителя (2026-12-19): телефон и ноутбук одного человека
        // больше не перетирают друг друга. `device` — непрозрачный id установки, '' у
        // старых клиентов.
        "CREATE TABLE IF NOT EXISTS geo_positions (
            circle_id TEXT NOT NULL,
            sender TEXT NOT NULL,
            device TEXT NOT NULL DEFAULT '',
            recipient TEXT NOT NULL,
            blob TEXT NOT NULL,
            at INTEGER NOT NULL,
            PRIMARY KEY (circle_id, sender, device, recipient)
        )",
        "CREATE INDEX IF NOT EXISTS idx_geo_positions_recipient ON geo_positions(recipient)",
        "CREATE TABLE IF NOT EXISTS geo_tracks (
            circle_id TEXT NOT NULL,
            sender TEXT NOT NULL,
            recipient TEXT NOT NULL,
            blob TEXT NOT NULL,
            at INTEGER NOT NULL,
            PRIMARY KEY (circle_id, sender, recipient)
        )",
        "CREATE INDEX IF NOT EXISTS idx_geo_tracks_recipient ON geo_tracks(recipient)",
        "CREATE TABLE IF NOT EXISTS geo_marks (
            id TEXT PRIMARY KEY,
            circle_id TEXT,
            author TEXT NOT NULL,
            expires_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS idx_geo_marks_circle ON geo_marks(circle_id)",
        "CREATE INDEX IF NOT EXISTS idx_geo_marks_author ON geo_marks(author)",
        "CREATE TABLE IF NOT EXISTS geo_mark_blobs (
            mark_id TEXT NOT NULL,
            recipient TEXT NOT NULL,
            blob TEXT NOT NULL,
            PRIMARY KEY (mark_id, recipient)
        )",
        "CREATE INDEX IF NOT EXISTS idx_geo_mark_blobs_recipient ON geo_mark_blobs(recipient)",
    ];
    for sql in statements {
        sqlx::query(sql).execute(pool).await.expect("Ошибка создания таблиц geo");
    }
}

type ApiResult = Result<Response, Response>;

fn fail(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

fn db_fail(e: sqlx::Error) -> Response {
    error!("geo: ошибка базы: {}", e);
    fail(StatusCode::INTERNAL_SERVER_ERROR, "Ошибка базы данных")
}

/// Участие человека в круге.
#[derive(Debug, Clone)]
struct Membership {
    kind: String,
    owner: String,
    status: String,
}

impl Membership {
    fn active(&self) -> bool {
        self.status == "active"
    }
}

async fn membership(pool: &SqlitePool, circle_id: &str, username: &str) -> Result<Option<Membership>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT c.kind, c.owner, m.status FROM geo_circles c
         JOIN geo_members m ON m.circle_id = c.id
         WHERE c.id = ? AND m.username = ?",
    )
    .bind(circle_id)
    .bind(username)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|row| Membership {
        kind: row.get("kind"),
        owner: row.get("owner"),
        status: row.get("status"),
    }))
}

/// Круг, где человек — действующий участник; иначе ответ 404 (о чужом круге не сообщаем).
async fn require_active(pool: &SqlitePool, circle_id: &str, username: &str) -> Result<Membership, Response> {
    match membership(pool, circle_id, username).await {
        Ok(Some(m)) if m.active() => Ok(m),
        Ok(_) => Err(fail(StatusCode::NOT_FOUND, "Круг не найден")),
        Err(e) => Err(db_fail(e)),
    }
}

async fn active_members(pool: &SqlitePool, circle_id: &str) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar::<_, String>(
        "SELECT username FROM geo_members WHERE circle_id = ? AND status = 'active' ORDER BY joined_at",
    )
    .bind(circle_id)
    .fetch_all(pool)
    .await
}

async fn all_members(pool: &SqlitePool, circle_id: &str) -> Vec<String> {
    sqlx::query_scalar::<_, String>("SELECT username FROM geo_members WHERE circle_id = ?")
        .bind(circle_id)
        .fetch_all(pool)
        .await
        .unwrap_or_default()
}

/// Каноническое имя существующего пользователя (имя вводят без учёта регистра).
async fn resolve_user(pool: &SqlitePool, raw: &str) -> Result<Option<String>, sqlx::Error> {
    let name = raw.trim().trim_start_matches('@');
    if !crate::util::is_valid_username(name) {
        return Ok(None);
    }
    sqlx::query_scalar::<_, String>("SELECT username FROM users WHERE username = ? COLLATE NOCASE LIMIT 1")
        .bind(name)
        .fetch_optional(pool)
        .await
}

async fn circle_count(pool: &SqlitePool, username: &str) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM geo_members WHERE username = ?")
        .bind(username)
        .fetch_one(pool)
        .await
        .unwrap_or(0)
}

/// Всем, кто в круге (и приглашённым), и тем, кого только что убрали: перечитать состояние.
async fn notify_changed(state: &Arc<AppState>, circle_id: &str, extra: &[String]) {
    let mut targets: HashSet<String> = all_members(&state.db, circle_id).await.into_iter().collect();
    targets.extend(extra.iter().cloned());
    for user in targets {
        send_json_to_user(state, &user, json!({ "type": "geo_changed", "circleId": circle_id })).await;
    }
}

/// Шифртекст в base64 (обычном или URL-безопасном), не длиннее `max`.
fn valid_blob(blob: &str, max: usize) -> bool {
    !blob.is_empty()
        && blob.len() <= max
        && blob.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'-' | b'_'))
}

/// Проверяет словарь «получатель → шифртекст»: непустой, каждый получатель из `allowed`.
fn check_blobs(blobs: &BTreeMap<String, String>, allowed: &HashSet<String>, max: usize) -> Result<(), Response> {
    if blobs.is_empty() {
        return Err(fail(StatusCode::BAD_REQUEST, "Нет получателей"));
    }
    for (recipient, blob) in blobs {
        if !allowed.contains(recipient) {
            return Err(fail(StatusCode::FORBIDDEN, "Получатель не состоит в круге"));
        }
        if !valid_blob(blob, max) {
            return Err(fail(StatusCode::PAYLOAD_TOO_LARGE, "Шифртекст пустой, не base64 или слишком большой"));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Состояние карты

/// Следы для `?1`, чей автор всё ещё делится со следом (`?2` — сейчас) и не старше `?3`.
const LIVE_TRACKS: &str = "FROM geo_tracks t
     JOIN geo_shares s ON s.circle_id = t.circle_id AND s.username = t.sender
     WHERE t.recipient = ?1 AND s.trail = 1 AND (s.until IS NULL OR s.until > ?2) AND t.at > ?3";

#[derive(Debug, Deserialize)]
pub(crate) struct TrackQuery {
    #[serde(default)]
    circle: Option<String>,
}

/// Всё, что нужно вкладке «Карта» одним запросом: круги с участниками и шарингом, последние
/// точки и метки, адресованные мне, и какие следы для меня есть (сами следы — отдельно).
pub(crate) async fn get_state(State(state): State<Arc<AppState>>, AuthenticatedUser(me): AuthenticatedUser) -> Response {
    match load_state(&state.db, &me).await {
        Ok(body) => Json(body).into_response(),
        Err(e) => db_fail(e),
    }
}

async fn load_state(pool: &SqlitePool, me: &str) -> Result<Value, sqlx::Error> {
    // Срок шаринга проверяется и здесь, а не только уборкой раз в минуту: истёкший
    // не должен показываться ни секунды.
    let now = now_ms();
    let my_rows = sqlx::query(
        "SELECT c.id, c.kind, c.name, c.owner, c.created_at, m.role, m.status, m.invited_by
         FROM geo_members m JOIN geo_circles c ON c.id = m.circle_id
         WHERE m.username = ? ORDER BY c.created_at",
    )
    .bind(me)
    .fetch_all(pool)
    .await?;

    let mut circles = Vec::new();
    let mut active_ids = Vec::new();
    for row in my_rows {
        let id: String = row.get("id");
        let status: String = row.get("status");
        let members = sqlx::query(
            "SELECT m.username, m.role, m.status, m.joined_at, s.until, s.trail, s.started_at, s.last_seen
             FROM geo_members m
             LEFT JOIN geo_shares s ON s.circle_id = m.circle_id AND s.username = m.username
                  AND (s.until IS NULL OR s.until > ?2)
             WHERE m.circle_id = ?1 ORDER BY m.joined_at",
        )
        .bind(&id)
        .bind(now)
        .fetch_all(pool)
        .await?;
        let members: Vec<Value> = members
            .into_iter()
            .map(|m| {
                let started: Option<i64> = m.get("started_at");
                let share = started.map(|started| {
                    json!({
                        "until": m.get::<Option<i64>, _>("until"),
                        "trail": m.get::<i64, _>("trail") != 0,
                        "startedAt": started,
                        "lastSeen": m.get::<i64, _>("last_seen"),
                    })
                });
                json!({
                    "username": m.get::<String, _>("username"),
                    "role": m.get::<String, _>("role"),
                    "status": m.get::<String, _>("status"),
                    "share": share,
                })
            })
            .collect();
        if status == "active" {
            active_ids.push(id.clone());
        }
        circles.push(json!({
            "id": id,
            "kind": row.get::<String, _>("kind"),
            "name": row.get::<String, _>("name"),
            "owner": row.get::<String, _>("owner"),
            "createdAt": row.get::<i64, _>("created_at"),
            "myRole": row.get::<String, _>("role"),
            "myStatus": status,
            "invitedBy": row.get::<String, _>("invited_by"),
            "members": members,
        }));
    }

    let positions: Vec<Value> = sqlx::query(
        "SELECT p.circle_id, p.sender, p.device, p.blob, p.at FROM geo_positions p
         JOIN geo_shares s ON s.circle_id = p.circle_id AND s.username = p.sender
         WHERE p.recipient = ?1 AND (s.until IS NULL OR s.until > ?2) ORDER BY p.at",
    )
    .bind(me)
    .bind(now)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|r| {
        json!({
            "circleId": r.get::<String, _>("circle_id"),
            "from": r.get::<String, _>("sender"),
            "device": r.get::<String, _>("device"),
            "blob": r.get::<String, _>("blob"),
            "at": r.get::<i64, _>("at"),
        })
    })
    .collect();

    let tracks: Vec<Value> = sqlx::query(&format!("SELECT t.circle_id, t.sender, t.at {LIVE_TRACKS}"))
        .bind(me)
        .bind(now)
        .bind(now - TRACK_TTL_MS)
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|r| {
            json!({
                "circleId": r.get::<String, _>("circle_id"),
                "from": r.get::<String, _>("sender"),
                "at": r.get::<i64, _>("at"),
            })
        })
        .collect();

    let marks: Vec<Value> = sqlx::query(
        "SELECT k.id, k.circle_id, k.author, k.expires_at, k.created_at, k.updated_at, b.blob
         FROM geo_mark_blobs b JOIN geo_marks k ON k.id = b.mark_id
         WHERE b.recipient = ? ORDER BY k.created_at",
    )
    .bind(me)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|r| {
        json!({
            "id": r.get::<String, _>("id"),
            "circleId": r.get::<Option<String>, _>("circle_id"),
            "author": r.get::<String, _>("author"),
            "expiresAt": r.get::<Option<i64>, _>("expires_at"),
            "createdAt": r.get::<i64, _>("created_at"),
            "updatedAt": r.get::<i64, _>("updated_at"),
            "blob": r.get::<String, _>("blob"),
        })
    })
    .collect();

    // Какие метки круга ещё не зашифрованы для кого-то из участников (новенький вошёл):
    // автору — подсказка пере-зашифровать. Только свои метки, чужой состав не нужен.
    let mut missing: Vec<Value> = Vec::new();
    for circle_id in &active_ids {
        let rows = sqlx::query(
            "SELECT k.id, m.username FROM geo_marks k
             JOIN geo_members m ON m.circle_id = k.circle_id AND m.status = 'active'
             LEFT JOIN geo_mark_blobs b ON b.mark_id = k.id AND b.recipient = m.username
             WHERE k.circle_id = ? AND k.author = ? AND b.blob IS NULL",
        )
        .bind(circle_id)
        .bind(me)
        .fetch_all(pool)
        .await?;
        let mut by_mark: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for r in rows {
            by_mark.entry(r.get("id")).or_default().push(r.get("username"));
        }
        for (id, users) in by_mark {
            missing.push(json!({ "markId": id, "recipients": users }));
        }
    }

    Ok(json!({
        "circles": circles,
        "positions": positions,
        "tracks": tracks,
        "marks": marks,
        "marksMissingRecipients": missing,
        "now": now,
        "limits": {
            "groupMaxMembers": GROUP_MAX_MEMBERS,
            "maxCircles": MAX_CIRCLES_PER_USER,
            "positionBlobMax": POSITION_BLOB_MAX,
            "trackBlobMax": TRACK_BLOB_MAX,
            "markBlobMax": MARK_BLOB_MAX,
            "trackTtlMs": TRACK_TTL_MS,
            "shareMaxSilenceMs": SHARE_MAX_SILENCE_MS,
        },
    }))
}

// ---------------------------------------------------------------------------
// Круги

#[derive(Debug, Deserialize)]
pub(crate) struct CreateCirclePayload {
    kind: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    members: Vec<String>,
}

fn clean_name(raw: Option<&str>) -> Result<String, Response> {
    let name = raw.unwrap_or_default().trim().to_string();
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(fail(StatusCode::BAD_REQUEST, "Слишком длинное название"));
    }
    if name.chars().any(|c| c.is_control()) {
        return Err(fail(StatusCode::BAD_REQUEST, "Недопустимые символы в названии"));
    }
    Ok(name)
}

/// Создаёт круг. Приглашённые получают его со статусом `invited` и ничего не видят до согласия.
/// Личный круг с тем же человеком уже есть — возвращается он (200), а не второй.
pub(crate) async fn create_circle(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Json(payload): Json<CreateCirclePayload>,
) -> Response {
    match create_circle_inner(&state, &me, payload).await {
        Ok(r) | Err(r) => r,
    }
}

async fn create_circle_inner(state: &Arc<AppState>, me: &str, payload: CreateCirclePayload) -> ApiResult {
    let pool = &state.db;
    let kind = payload.kind.trim();
    if kind != "personal" && kind != "group" {
        return Err(fail(StatusCode::BAD_REQUEST, "Тип круга: personal или group"));
    }
    let name = clean_name(payload.name.as_deref())?;
    if kind == "group" && name.is_empty() {
        return Err(fail(StatusCode::BAD_REQUEST, "У группы нужно название"));
    }
    let mut invitees: Vec<String> = Vec::new();
    for raw in &payload.members {
        match resolve_user(pool, raw).await.map_err(db_fail)? {
            Some(user) if user != me => {
                if !invitees.contains(&user) {
                    invitees.push(user);
                }
            }
            Some(_) => {}
            None => return Err(fail(StatusCode::NOT_FOUND, &format!("Пользователь {} не найден", raw.trim()))),
        }
    }
    if kind == "personal" && invitees.len() != 1 {
        return Err(fail(StatusCode::BAD_REQUEST, "Личный круг — ровно с одним человеком"));
    }
    if (invitees.len() as i64) + 1 > GROUP_MAX_MEMBERS {
        return Err(fail(StatusCode::BAD_REQUEST, "Слишком много участников"));
    }
    if circle_count(pool, me).await >= MAX_CIRCLES_PER_USER {
        return Err(fail(StatusCode::TOO_MANY_REQUESTS, "Слишком много кругов"));
    }

    if kind == "personal" {
        let other = &invitees[0];
        let existing = sqlx::query_scalar::<_, String>(
            "SELECT c.id FROM geo_circles c
             JOIN geo_members a ON a.circle_id = c.id AND a.username = ?
             JOIN geo_members b ON b.circle_id = c.id AND b.username = ?
             WHERE c.kind = 'personal' LIMIT 1",
        )
        .bind(me)
        .bind(other)
        .fetch_optional(pool)
        .await
        .map_err(db_fail)?;
        if let Some(id) = existing {
            // Тот, кто «создаёт» уже существующий личный круг, тем самым принимает приглашение.
            sqlx::query("UPDATE geo_members SET status = 'active' WHERE circle_id = ? AND username = ?")
                .bind(&id)
                .bind(me)
                .execute(pool)
                .await
                .map_err(db_fail)?;
            notify_changed(state, &id, &[]).await;
            return Ok((StatusCode::OK, Json(json!({ "id": id, "existing": true }))).into_response());
        }
    }

    let id = Uuid::new_v4().to_string();
    let now = now_ms();
    let mut tx = pool.begin().await.map_err(db_fail)?;
    sqlx::query("INSERT INTO geo_circles (id, kind, name, owner, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(&id)
        .bind(kind)
        .bind(&name)
        .bind(me)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db_fail)?;
    sqlx::query(
        "INSERT INTO geo_members (circle_id, username, role, status, invited_by, joined_at) VALUES (?, ?, 'owner', 'active', ?, ?)",
    )
    .bind(&id)
    .bind(me)
    .bind(me)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(db_fail)?;
    for (i, user) in invitees.iter().enumerate() {
        sqlx::query(
            "INSERT INTO geo_members (circle_id, username, role, status, invited_by, joined_at) VALUES (?, ?, 'member', 'invited', ?, ?)",
        )
        .bind(&id)
        .bind(user)
        .bind(me)
        .bind(now + 1 + i as i64)
        .execute(&mut *tx)
        .await
        .map_err(db_fail)?;
    }
    tx.commit().await.map_err(db_fail)?;
    info!("geo: {} создал круг {} ({}, приглашено {})", me, id, kind, invitees.len());
    notify_changed(state, &id, &[]).await;
    Ok((StatusCode::CREATED, Json(json!({ "id": id, "existing": false }))).into_response())
}

#[derive(Debug, Deserialize)]
pub(crate) struct RenamePayload {
    name: String,
}

pub(crate) async fn rename_circle(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(circle_id): Path<String>,
    Json(payload): Json<RenamePayload>,
) -> Response {
    let run = async {
        let m = require_active(&state.db, &circle_id, &me).await?;
        if m.owner != me {
            return Err(fail(StatusCode::FORBIDDEN, "Переименовать круг может только владелец"));
        }
        let name = clean_name(Some(&payload.name))?;
        if m.kind == "group" && name.is_empty() {
            return Err(fail(StatusCode::BAD_REQUEST, "У группы нужно название"));
        }
        sqlx::query("UPDATE geo_circles SET name = ? WHERE id = ?")
            .bind(&name)
            .bind(&circle_id)
            .execute(&state.db)
            .await
            .map_err(db_fail)?;
        notify_changed(&state, &circle_id, &[]).await;
        Ok(StatusCode::NO_CONTENT.into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

pub(crate) async fn delete_circle(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(circle_id): Path<String>,
) -> Response {
    let run = async {
        let m = require_active(&state.db, &circle_id, &me).await?;
        if m.owner != me {
            return Err(fail(StatusCode::FORBIDDEN, "Удалить круг может только владелец"));
        }
        let members = all_members(&state.db, &circle_id).await;
        purge_circle(&state.db, &circle_id).await.map_err(db_fail)?;
        info!("geo: {} удалил круг {}", me, circle_id);
        notify_changed(&state, &circle_id, &members).await;
        Ok(StatusCode::NO_CONTENT.into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

async fn purge_circle(pool: &SqlitePool, circle_id: &str) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    for sql in [
        "DELETE FROM geo_mark_blobs WHERE mark_id IN (SELECT id FROM geo_marks WHERE circle_id = ?)",
        "DELETE FROM geo_marks WHERE circle_id = ?",
        "DELETE FROM geo_positions WHERE circle_id = ?",
        "DELETE FROM geo_tracks WHERE circle_id = ?",
        "DELETE FROM geo_shares WHERE circle_id = ?",
        "DELETE FROM geo_members WHERE circle_id = ?",
        "DELETE FROM geo_circles WHERE id = ?",
    ] {
        sqlx::query(sql).bind(circle_id).execute(&mut *tx).await?;
    }
    tx.commit().await
}

#[derive(Debug, Deserialize)]
pub(crate) struct InvitePayload {
    usernames: Vec<String>,
}

pub(crate) async fn invite_members(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(circle_id): Path<String>,
    Json(payload): Json<InvitePayload>,
) -> Response {
    let run = async {
        let pool = &state.db;
        let m = require_active(pool, &circle_id, &me).await?;
        if m.kind != "group" {
            return Err(fail(StatusCode::CONFLICT, "В личный круг нельзя пригласить третьего"));
        }
        if m.owner != me {
            return Err(fail(StatusCode::FORBIDDEN, "Приглашать может только владелец"));
        }
        let present: HashSet<String> = all_members(pool, &circle_id).await.into_iter().collect();
        let mut fresh = Vec::new();
        for raw in &payload.usernames {
            match resolve_user(pool, raw).await.map_err(db_fail)? {
                Some(user) if !present.contains(&user) && !fresh.contains(&user) => fresh.push(user),
                Some(_) => {}
                None => return Err(fail(StatusCode::NOT_FOUND, &format!("Пользователь {} не найден", raw.trim()))),
            }
        }
        if (present.len() + fresh.len()) as i64 > GROUP_MAX_MEMBERS {
            return Err(fail(StatusCode::CONFLICT, "В круге не больше 50 человек"));
        }
        let now = now_ms();
        for (i, user) in fresh.iter().enumerate() {
            if circle_count(pool, user).await >= MAX_CIRCLES_PER_USER {
                continue;
            }
            sqlx::query(
                "INSERT OR IGNORE INTO geo_members (circle_id, username, role, status, invited_by, joined_at) VALUES (?, ?, 'member', 'invited', ?, ?)",
            )
            .bind(&circle_id)
            .bind(user)
            .bind(&me)
            .bind(now + i as i64)
            .execute(pool)
            .await
            .map_err(db_fail)?;
        }
        notify_changed(&state, &circle_id, &[]).await;
        Ok(Json(json!({ "invited": fresh })).into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

pub(crate) async fn accept_invite(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(circle_id): Path<String>,
) -> Response {
    match membership(&state.db, &circle_id, &me).await {
        Ok(Some(m)) => {
            if !m.active() {
                if let Err(e) = sqlx::query("UPDATE geo_members SET status = 'active', joined_at = ? WHERE circle_id = ? AND username = ?")
                    .bind(now_ms())
                    .bind(&circle_id)
                    .bind(&me)
                    .execute(&state.db)
                    .await
                {
                    return db_fail(e);
                }
                notify_changed(&state, &circle_id, &[]).await;
            }
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(None) => fail(StatusCode::NOT_FOUND, "Приглашение не найдено"),
        Err(e) => db_fail(e),
    }
}

/// Выйти из круга (или отклонить приглашение).
pub(crate) async fn leave_circle(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(circle_id): Path<String>,
) -> Response {
    match membership(&state.db, &circle_id, &me).await {
        Ok(Some(_)) => match remove_member(&state, &circle_id, &me).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(e) => db_fail(e),
        },
        Ok(None) => fail(StatusCode::NOT_FOUND, "Круг не найден"),
        Err(e) => db_fail(e),
    }
}

/// Владелец убирает участника; себя — то же, что выйти.
pub(crate) async fn kick_member(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path((circle_id, username)): Path<(String, String)>,
) -> Response {
    let run = async {
        let m = require_active(&state.db, &circle_id, &me).await?;
        if username != me && m.owner != me {
            return Err(fail(StatusCode::FORBIDDEN, "Убирать участников может только владелец"));
        }
        match membership(&state.db, &circle_id, &username).await.map_err(db_fail)? {
            Some(_) => {}
            None => return Err(fail(StatusCode::NOT_FOUND, "Такого участника нет")),
        }
        remove_member(&state, &circle_id, &username).await.map_err(db_fail)?;
        Ok(StatusCode::NO_CONTENT.into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

/// Убирает человека из круга со всем, что он отдавал и получал. Личный круг без пары не
/// живёт; группа без владельца переходит к самому давнему действующему участнику.
async fn remove_member(state: &Arc<AppState>, circle_id: &str, username: &str) -> Result<(), sqlx::Error> {
    let pool = &state.db;
    let Some(m) = membership(pool, circle_id, username).await? else { return Ok(()) };
    if m.kind == "personal" {
        let members = all_members(pool, circle_id).await;
        purge_circle(pool, circle_id).await?;
        notify_changed(state, circle_id, &members).await;
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    for sql in [
        "DELETE FROM geo_positions WHERE circle_id = ?1 AND (sender = ?2 OR recipient = ?2)",
        "DELETE FROM geo_tracks WHERE circle_id = ?1 AND (sender = ?2 OR recipient = ?2)",
        "DELETE FROM geo_mark_blobs WHERE recipient = ?2 AND mark_id IN (SELECT id FROM geo_marks WHERE circle_id = ?1)",
        "DELETE FROM geo_mark_blobs WHERE mark_id IN (SELECT id FROM geo_marks WHERE circle_id = ?1 AND author = ?2)",
        "DELETE FROM geo_marks WHERE circle_id = ?1 AND author = ?2",
        "DELETE FROM geo_shares WHERE circle_id = ?1 AND username = ?2",
        "DELETE FROM geo_members WHERE circle_id = ?1 AND username = ?2",
    ] {
        sqlx::query(sql).bind(circle_id).bind(username).execute(&mut *tx).await?;
    }
    tx.commit().await?;

    if m.owner == username {
        let heir = sqlx::query_scalar::<_, String>(
            "SELECT username FROM geo_members WHERE circle_id = ? AND status = 'active' ORDER BY joined_at LIMIT 1",
        )
        .bind(circle_id)
        .fetch_optional(pool)
        .await?;
        match heir {
            Some(heir) => {
                sqlx::query("UPDATE geo_circles SET owner = ? WHERE id = ?").bind(&heir).bind(circle_id).execute(pool).await?;
                sqlx::query("UPDATE geo_members SET role = 'owner' WHERE circle_id = ? AND username = ?")
                    .bind(circle_id)
                    .bind(&heir)
                    .execute(pool)
                    .await?;
            }
            None => {
                let rest = all_members(pool, circle_id).await;
                purge_circle(pool, circle_id).await?;
                let mut extra = rest;
                extra.push(username.to_string());
                notify_changed(state, circle_id, &extra).await;
                return Ok(());
            }
        }
    }
    notify_changed(state, circle_id, &[username.to_string()]).await;
    Ok(())
}

// ---------------------------------------------------------------------------
// Шаринг

#[derive(Debug, Deserialize)]
pub(crate) struct SharePayload {
    #[serde(default)]
    until: Option<i64>,
    #[serde(default)]
    trail: bool,
}

/// Начать делиться (или поменять срок и след). Выключенный след стирает выложенный трек сразу.
pub(crate) async fn put_share(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(circle_id): Path<String>,
    Json(payload): Json<SharePayload>,
) -> Response {
    let run = async {
        let pool = &state.db;
        require_active(pool, &circle_id, &me).await?;
        let now = now_ms();
        if let Some(until) = payload.until {
            if until <= now {
                return Err(fail(StatusCode::BAD_REQUEST, "Срок уже прошёл"));
            }
            if until > now + SHARE_MAX_AHEAD_MS {
                return Err(fail(StatusCode::BAD_REQUEST, "Срок не дальше 30 дней; бессрочно — until: null"));
            }
        }
        sqlx::query(
            "INSERT INTO geo_shares (circle_id, username, until, trail, started_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(circle_id, username) DO UPDATE SET until = excluded.until, trail = excluded.trail, last_seen = excluded.last_seen",
        )
        .bind(&circle_id)
        .bind(&me)
        .bind(payload.until)
        .bind(payload.trail as i64)
        .bind(now)
        .bind(now)
        .execute(pool)
        .await
        .map_err(db_fail)?;
        if !payload.trail {
            sqlx::query("DELETE FROM geo_tracks WHERE circle_id = ? AND sender = ?")
                .bind(&circle_id)
                .bind(&me)
                .execute(pool)
                .await
                .map_err(db_fail)?;
        }
        notify_changed(&state, &circle_id, &[]).await;
        Ok(StatusCode::NO_CONTENT.into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

pub(crate) async fn delete_share(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(circle_id): Path<String>,
) -> Response {
    let run = async {
        require_active(&state.db, &circle_id, &me).await?;
        stop_share(&state.db, &circle_id, &me).await.map_err(db_fail)?;
        notify_changed(&state, &circle_id, &[]).await;
        Ok(StatusCode::NO_CONTENT.into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

/// Шаринг погашен: последняя точка и след уходят вместе с ним.
async fn stop_share(pool: &SqlitePool, circle_id: &str, username: &str) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    for sql in [
        "DELETE FROM geo_shares WHERE circle_id = ? AND username = ?",
        "DELETE FROM geo_positions WHERE circle_id = ? AND sender = ?",
        "DELETE FROM geo_tracks WHERE circle_id = ? AND sender = ?",
    ] {
        sqlx::query(sql).bind(circle_id).bind(username).execute(&mut *tx).await?;
    }
    tx.commit().await
}

// ---------------------------------------------------------------------------
// Точки и следы

fn rate_gate() -> &'static dashmap::DashMap<String, Instant> {
    static GATE: OnceLock<dashmap::DashMap<String, Instant>> = OnceLock::new();
    GATE.get_or_init(dashmap::DashMap::new)
}

#[derive(Debug, Deserialize)]
pub(crate) struct PositionItem {
    #[serde(rename = "circleId")]
    circle_id: String,
    blobs: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct PositionsPayload {
    items: Vec<PositionItem>,
    /// Id установки-отправителя (ключ точки). Нет — '' (старый клиент).
    #[serde(default)]
    device: String,
}

fn valid_device(device: &str) -> bool {
    device.len() <= 64 && device.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Выложить свою точку сразу во все круги, где делюсь (фоновый сервис шлёт одним запросом).
/// Круг, где шаринг не включён или истёк, отвечает отказом в `rejected` — остальные принимаются.
pub(crate) async fn post_positions(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Json(payload): Json<PositionsPayload>,
) -> Response {
    if payload.items.is_empty() || payload.items.len() > MAX_CIRCLES_PER_USER as usize {
        return fail(StatusCode::BAD_REQUEST, "Пустой или слишком длинный список");
    }
    if !valid_device(&payload.device) {
        return fail(StatusCode::BAD_REQUEST, "Неверный id устройства");
    }
    let device = payload.device.clone();
    {
        // Частота — на устройство: два устройства одного человека шлют независимо.
        let gate = rate_gate();
        let now = Instant::now();
        let key = format!("{me}\u{1f}{device}");
        if let Some(last) = gate.get(&key) {
            if now.duration_since(*last) < POSITION_MIN_INTERVAL {
                return fail(StatusCode::TOO_MANY_REQUESTS, "Слишком часто");
            }
        }
        gate.insert(key, now);
    }
    let pool = &state.db;
    let now = now_ms();
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    let mut deliveries: Vec<(String, Value)> = Vec::new();
    for item in payload.items {
        let share = sqlx::query("SELECT until FROM geo_shares WHERE circle_id = ? AND username = ?")
            .bind(&item.circle_id)
            .bind(&me)
            .fetch_optional(pool)
            .await;
        let share = match share {
            Ok(share) => share,
            Err(e) => return db_fail(e),
        };
        let live = match share {
            Some(row) => row.get::<Option<i64>, _>("until").map_or(true, |until| until > now),
            None => false,
        };
        let active = matches!(membership(pool, &item.circle_id, &me).await, Ok(Some(ref m)) if m.active());
        if !live || !active {
            rejected.push(json!({ "circleId": item.circle_id, "error": "not_sharing" }));
            continue;
        }
        let allowed: HashSet<String> = match active_members(pool, &item.circle_id).await {
            Ok(list) => list.into_iter().filter(|u| u != &me).collect(),
            Err(e) => return db_fail(e),
        };
        if check_blobs(&item.blobs, &allowed, POSITION_BLOB_MAX).is_err() {
            rejected.push(json!({ "circleId": item.circle_id, "error": "bad_blobs" }));
            continue;
        }
        let mut tx = match pool.begin().await {
            Ok(tx) => tx,
            Err(e) => return db_fail(e),
        };
        for (recipient, blob) in &item.blobs {
            if let Err(e) = sqlx::query(
                "INSERT INTO geo_positions (circle_id, sender, device, recipient, blob, at) VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(circle_id, sender, device, recipient) DO UPDATE SET blob = excluded.blob, at = excluded.at",
            )
            .bind(&item.circle_id)
            .bind(&me)
            .bind(&device)
            .bind(recipient)
            .bind(blob)
            .bind(now)
            .execute(&mut *tx)
            .await
            {
                return db_fail(e);
            }
            deliveries.push((
                recipient.clone(),
                json!({ "type": "geo_position", "circleId": item.circle_id, "from": me, "device": device, "blob": blob, "at": now }),
            ));
        }
        if let Err(e) = sqlx::query("UPDATE geo_shares SET last_seen = ? WHERE circle_id = ? AND username = ?")
            .bind(now)
            .bind(&item.circle_id)
            .bind(&me)
            .execute(&mut *tx)
            .await
        {
            return db_fail(e);
        }
        if let Err(e) = tx.commit().await {
            return db_fail(e);
        }
        accepted.push(item.circle_id);
    }
    for (recipient, event) in deliveries {
        send_json_to_user(&state, &recipient, event).await;
    }
    Json(json!({ "accepted": accepted, "rejected": rejected, "at": now })).into_response()
}

#[derive(Debug, Deserialize)]
pub(crate) struct TrackPayload {
    #[serde(rename = "circleId")]
    circle_id: String,
    blobs: BTreeMap<String, String>,
}

/// Выложить свой след за сутки (целиком, заменяя прежний). Только при включённом `trail`.
pub(crate) async fn put_track(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Json(payload): Json<TrackPayload>,
) -> Response {
    let run = async {
        let pool = &state.db;
        require_active(pool, &payload.circle_id, &me).await?;
        let trail = sqlx::query_scalar::<_, i64>("SELECT trail FROM geo_shares WHERE circle_id = ? AND username = ?")
            .bind(&payload.circle_id)
            .bind(&me)
            .fetch_optional(pool)
            .await
            .map_err(db_fail)?;
        if trail != Some(1) {
            return Err(fail(StatusCode::CONFLICT, "След не включён"));
        }
        let allowed: HashSet<String> =
            active_members(pool, &payload.circle_id).await.map_err(db_fail)?.into_iter().filter(|u| u != &me).collect();
        check_blobs(&payload.blobs, &allowed, TRACK_BLOB_MAX)?;
        let now = now_ms();
        let mut tx = pool.begin().await.map_err(db_fail)?;
        for (recipient, blob) in &payload.blobs {
            sqlx::query(
                "INSERT INTO geo_tracks (circle_id, sender, recipient, blob, at) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(circle_id, sender, recipient) DO UPDATE SET blob = excluded.blob, at = excluded.at",
            )
            .bind(&payload.circle_id)
            .bind(&me)
            .bind(recipient)
            .bind(blob)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(db_fail)?;
        }
        tx.commit().await.map_err(db_fail)?;
        for recipient in payload.blobs.keys() {
            send_json_to_user(
                &state,
                recipient,
                json!({ "type": "geo_track", "circleId": payload.circle_id, "from": me, "at": now }),
            )
            .await;
        }
        Ok(StatusCode::NO_CONTENT.into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

/// Следы, адресованные мне (все или одного круга).
pub(crate) async fn get_tracks(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Query(query): Query<TrackQuery>,
) -> Response {
    let now = now_ms();
    let sql = format!(
        "SELECT t.circle_id, t.sender, t.blob, t.at {LIVE_TRACKS} AND (?4 IS NULL OR t.circle_id = ?4)"
    );
    let rows = sqlx::query(&sql)
        .bind(&me)
        .bind(now)
        .bind(now - TRACK_TTL_MS)
        .bind(query.circle.as_deref())
        .fetch_all(&state.db)
        .await;
    match rows {
        Ok(rows) => {
            let tracks: Vec<Value> = rows
                .into_iter()
                .map(|r| {
                    json!({
                        "circleId": r.get::<String, _>("circle_id"),
                        "from": r.get::<String, _>("sender"),
                        "blob": r.get::<String, _>("blob"),
                        "at": r.get::<i64, _>("at"),
                    })
                })
                .collect();
            Json(json!({ "tracks": tracks })).into_response()
        }
        Err(e) => db_fail(e),
    }
}

// ---------------------------------------------------------------------------
// Метки

#[derive(Debug, Deserialize)]
pub(crate) struct MarkPayload {
    #[serde(rename = "circleId", default)]
    circle_id: Option<String>,
    blobs: BTreeMap<String, String>,
    #[serde(rename = "expiresAt", default)]
    expires_at: Option<i64>,
}

/// Кому можно класть шифртекст метки: личная — только автору, общая — действующим участникам круга.
async fn mark_audience(pool: &SqlitePool, circle_id: Option<&str>, me: &str) -> Result<HashSet<String>, Response> {
    match circle_id {
        None => Ok(HashSet::from([me.to_string()])),
        Some(circle) => {
            require_active(pool, circle, me).await?;
            Ok(active_members(pool, circle).await.map_err(db_fail)?.into_iter().collect())
        }
    }
}

fn check_expiry(expires_at: Option<i64>) -> Result<(), Response> {
    if let Some(at) = expires_at {
        if at <= now_ms() {
            return Err(fail(StatusCode::BAD_REQUEST, "Метка уже истекла"));
        }
    }
    Ok(())
}

pub(crate) async fn create_mark(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Json(payload): Json<MarkPayload>,
) -> Response {
    let run = async {
        let pool = &state.db;
        let circle = payload.circle_id.as_deref().map(str::trim).filter(|c| !c.is_empty());
        let audience = mark_audience(pool, circle, &me).await?;
        check_blobs(&payload.blobs, &audience, MARK_BLOB_MAX)?;
        if !payload.blobs.contains_key(&me) {
            return Err(fail(StatusCode::BAD_REQUEST, "Метка должна быть зашифрована и для автора"));
        }
        check_expiry(payload.expires_at)?;
        let count = match circle {
            None => sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM geo_marks WHERE circle_id IS NULL AND author = ?")
                .bind(&me)
                .fetch_one(pool)
                .await,
            Some(c) => sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM geo_marks WHERE circle_id = ?").bind(c).fetch_one(pool).await,
        }
        .map_err(db_fail)?;
        let limit = if circle.is_none() { MAX_PERSONAL_MARKS } else { MAX_CIRCLE_MARKS };
        if count >= limit {
            return Err(fail(StatusCode::TOO_MANY_REQUESTS, "Слишком много меток"));
        }
        let id = Uuid::new_v4().to_string();
        let now = now_ms();
        let mut tx = pool.begin().await.map_err(db_fail)?;
        sqlx::query("INSERT INTO geo_marks (id, circle_id, author, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
            .bind(&id)
            .bind(circle)
            .bind(&me)
            .bind(payload.expires_at)
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(db_fail)?;
        for (recipient, blob) in &payload.blobs {
            sqlx::query("INSERT INTO geo_mark_blobs (mark_id, recipient, blob) VALUES (?, ?, ?)")
                .bind(&id)
                .bind(recipient)
                .bind(blob)
                .execute(&mut *tx)
                .await
                .map_err(db_fail)?;
        }
        tx.commit().await.map_err(db_fail)?;
        notify_mark(&state, circle, &me).await;
        Ok((StatusCode::CREATED, Json(json!({ "id": id, "createdAt": now }))).into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

async fn notify_mark(state: &Arc<AppState>, circle: Option<&str>, author: &str) {
    match circle {
        Some(circle) => notify_changed(state, circle, &[]).await,
        None => send_json_to_user(state, author, json!({ "type": "geo_changed", "circleId": Value::Null })).await,
    }
}

async fn load_mark(pool: &SqlitePool, id: &str) -> Result<Option<(Option<String>, String)>, sqlx::Error> {
    Ok(sqlx::query("SELECT circle_id, author FROM geo_marks WHERE id = ?")
        .bind(id)
        .fetch_optional(pool)
        .await?
        .map(|r| (r.get("circle_id"), r.get("author"))))
}

/// Изменить метку (только автор). `blobs` заменяет шифртексты полностью; круг не меняется.
/// Пере-зашифровка для новых участников — тот же вызов с полным словарём.
pub(crate) async fn update_mark(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(mark_id): Path<String>,
    Json(payload): Json<MarkPayload>,
) -> Response {
    let run = async {
        let pool = &state.db;
        let Some((circle, author)) = load_mark(pool, &mark_id).await.map_err(db_fail)? else {
            return Err(fail(StatusCode::NOT_FOUND, "Метка не найдена"));
        };
        if author != me {
            return Err(fail(StatusCode::FORBIDDEN, "Менять метку может только автор"));
        }
        let audience = mark_audience(pool, circle.as_deref(), &me).await?;
        check_blobs(&payload.blobs, &audience, MARK_BLOB_MAX)?;
        if !payload.blobs.contains_key(&me) {
            return Err(fail(StatusCode::BAD_REQUEST, "Метка должна быть зашифрована и для автора"));
        }
        check_expiry(payload.expires_at)?;
        let mut tx = pool.begin().await.map_err(db_fail)?;
        sqlx::query("UPDATE geo_marks SET expires_at = ?, updated_at = ? WHERE id = ?")
            .bind(payload.expires_at)
            .bind(now_ms())
            .bind(&mark_id)
            .execute(&mut *tx)
            .await
            .map_err(db_fail)?;
        sqlx::query("DELETE FROM geo_mark_blobs WHERE mark_id = ?").bind(&mark_id).execute(&mut *tx).await.map_err(db_fail)?;
        for (recipient, blob) in &payload.blobs {
            sqlx::query("INSERT INTO geo_mark_blobs (mark_id, recipient, blob) VALUES (?, ?, ?)")
                .bind(&mark_id)
                .bind(recipient)
                .bind(blob)
                .execute(&mut *tx)
                .await
                .map_err(db_fail)?;
        }
        tx.commit().await.map_err(db_fail)?;
        notify_mark(&state, circle.as_deref(), &me).await;
        Ok(StatusCode::NO_CONTENT.into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

/// Удалить метку: автор или владелец круга.
pub(crate) async fn delete_mark(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(mark_id): Path<String>,
) -> Response {
    let run = async {
        let pool = &state.db;
        let Some((circle, author)) = load_mark(pool, &mark_id).await.map_err(db_fail)? else {
            return Err(fail(StatusCode::NOT_FOUND, "Метка не найдена"));
        };
        let allowed = author == me
            || match circle.as_deref() {
                Some(c) => matches!(membership(pool, c, &me).await, Ok(Some(ref m)) if m.active() && m.owner == me),
                None => false,
            };
        if !allowed {
            // Чужая личная метка или чужой круг — не подтверждаем, что метка есть.
            let visible = sqlx::query_scalar::<_, i64>("SELECT 1 FROM geo_mark_blobs WHERE mark_id = ? AND recipient = ?")
                .bind(&mark_id)
                .bind(&me)
                .fetch_optional(pool)
                .await
                .map_err(db_fail)?
                .is_some();
            return Err(if visible {
                fail(StatusCode::FORBIDDEN, "Удалить метку может автор или владелец круга")
            } else {
                fail(StatusCode::NOT_FOUND, "Метка не найдена")
            });
        }
        delete_mark_rows(pool, &mark_id).await.map_err(db_fail)?;
        notify_mark(&state, circle.as_deref(), &author).await;
        Ok(StatusCode::NO_CONTENT.into_response())
    };
    match run.await {
        Ok(r) | Err(r) => r,
    }
}

async fn delete_mark_rows(pool: &SqlitePool, mark_id: &str) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM geo_mark_blobs WHERE mark_id = ?").bind(mark_id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM geo_marks WHERE id = ?").bind(mark_id).execute(&mut *tx).await?;
    tx.commit().await
}

// ---------------------------------------------------------------------------
// Уборка

/// Раз в минуту: истёкший шаринг (срок прошёл или бессрочный молчит неделю) гасится вместе
/// с точками и следом, старые следы и истёкшие метки удаляются. Участникам — `geo_changed`.
pub(crate) async fn sweep(state: &Arc<AppState>) {
    let pool = &state.db;
    let now = now_ms();
    let mut touched: HashSet<Option<String>> = HashSet::new();
    let mut personal_authors: HashSet<String> = HashSet::new();

    let expired = sqlx::query(
        "SELECT circle_id, username FROM geo_shares
         WHERE (until IS NOT NULL AND until <= ?1) OR last_seen <= ?2",
    )
    .bind(now)
    .bind(now - SHARE_MAX_SILENCE_MS)
    .fetch_all(pool)
    .await;
    match expired {
        Ok(rows) => {
            for row in rows {
                let circle: String = row.get("circle_id");
                let user: String = row.get("username");
                if let Err(e) = stop_share(pool, &circle, &user).await {
                    warn!("geo: не погасил шаринг {} в {}: {}", user, circle, e);
                    continue;
                }
                touched.insert(Some(circle));
            }
        }
        Err(e) => warn!("geo: уборка шаринга: {}", e),
    }

    if let Err(e) = sqlx::query("DELETE FROM geo_tracks WHERE at <= ?").bind(now - TRACK_TTL_MS).execute(pool).await {
        warn!("geo: уборка следов: {}", e);
    }

    match sqlx::query("SELECT id, circle_id, author FROM geo_marks WHERE expires_at IS NOT NULL AND expires_at <= ?")
        .bind(now)
        .fetch_all(pool)
        .await
    {
        Ok(rows) => {
            for row in rows {
                let id: String = row.get("id");
                let circle: Option<String> = row.get("circle_id");
                if delete_mark_rows(pool, &id).await.is_ok() {
                    if circle.is_none() {
                        personal_authors.insert(row.get("author"));
                    }
                    touched.insert(circle);
                }
            }
        }
        Err(e) => warn!("geo: уборка меток: {}", e),
    }

    for circle in touched.into_iter().flatten() {
        notify_changed(state, &circle, &[]).await;
    }
    for author in personal_authors {
        send_json_to_user(state, &author, json!({ "type": "geo_changed", "circleId": Value::Null })).await;
    }
}

// ---------------------------------------------------------------------------
// Подложка карты

/// Настройки прокси тайлов (из `Config`).
#[derive(Debug, Clone)]
pub struct TileSettings {
    /// Шаблон адреса с `{z}`, `{x}`, `{y}`; `None` — прокси выключен.
    pub upstream: Option<String>,
    /// Подложка для плотных экранов: тайлы 512×512 с тем же размером подписей
    /// (`ZALI_TILE_UPSTREAM_2X`, шаблон как у `upstream`); `None` — клиент берёт обычные.
    pub upstream_2x: Option<String>,
    /// Векторная подложка — корень OpenFreeMap-совместимого сервера (`/planet` — TileJSON,
    /// `/fonts/…`, `/sprites/…`; `ZALI_VECTOR_UPSTREAM`, `off` — выключить). `None` — клиент
    /// рисует растровые тайлы.
    pub vector: Option<String>,
    /// Предел дискового кеша, байт.
    pub cache_bytes: u64,
}

impl TileSettings {
    pub(crate) fn from_env() -> Self {
        let raw = std::env::var("ZALI_TILE_UPSTREAM").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let raw_2x = std::env::var("ZALI_TILE_UPSTREAM_2X").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let upstream_2x = match raw_2x.as_deref() {
            None | Some("off") | Some("none") => None,
            Some(url) if url.contains("{z}") && url.contains("{x}") && url.contains("{y}") => Some(url.to_string()),
            Some(url) => {
                warn!("ZALI_TILE_UPSTREAM_2X без {{z}}/{{x}}/{{y}} ({}): плотные тайлы выключены", url);
                None
            }
        };
        let upstream = match raw.as_deref() {
            Some("off") | Some("none") => None,
            Some(url) if url.contains("{z}") && url.contains("{x}") && url.contains("{y}") => Some(url.to_string()),
            Some(url) => {
                warn!("ZALI_TILE_UPSTREAM без {{z}}/{{x}}/{{y}} ({}): прокси тайлов выключен", url);
                None
            }
            None => Some(DEFAULT_TILE_UPSTREAM.to_string()),
        };
        let mb = std::env::var("ZALI_TILE_CACHE_MB").ok().and_then(|v| v.trim().parse::<u64>().ok()).unwrap_or(DEFAULT_TILE_CACHE_MB);
        // Без обычной подложки нет и плотной.
        let upstream_2x = upstream.as_ref().and(upstream_2x);
        let vector = match std::env::var("ZALI_VECTOR_UPSTREAM").ok().map(|v| v.trim().trim_end_matches('/').to_string()) {
            Some(v) if v == "off" || v == "none" => None,
            Some(v) if v.starts_with("https://") || v.starts_with("http://") => Some(v),
            Some(v) if v.is_empty() => Some(DEFAULT_VECTOR_UPSTREAM.to_string()),
            Some(v) => {
                warn!("ZALI_VECTOR_UPSTREAM не похож на адрес ({}): векторная подложка выключена", v);
                None
            }
            None => Some(DEFAULT_VECTOR_UPSTREAM.to_string()),
        };
        Self { upstream, upstream_2x, vector, cache_bytes: mb.saturating_mul(1024 * 1024) }
    }
}

fn tile_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .connect_timeout(Duration::from_secs(5))
            .user_agent(TILE_USER_AGENT)
            .build()
            .expect("reqwest client для тайлов")
    })
}

/// Политика OSM: не больше двух одновременных скачиваний.
fn tile_permits() -> &'static tokio::sync::Semaphore {
    static SEM: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    SEM.get_or_init(|| tokio::sync::Semaphore::new(2))
}

fn tile_misses() -> &'static dashmap::DashMap<String, (Instant, u32)> {
    static MAP: OnceLock<dashmap::DashMap<String, (Instant, u32)>> = OnceLock::new();
    MAP.get_or_init(dashmap::DashMap::new)
}

/// Ещё одно скачивание мимо кеша для `user` в этом окне.
fn take_miss_budget(user: &str) -> bool {
    let map = tile_misses();
    let now = Instant::now();
    let mut entry = map.entry(user.to_string()).or_insert((now, 0));
    if now.duration_since(entry.0) >= TILE_MISS_WINDOW {
        *entry = (now, 0);
    }
    if entry.1 >= TILE_MISSES_PER_WINDOW {
        return false;
    }
    entry.1 += 1;
    true
}

fn tile_dir(state: &AppState) -> PathBuf {
    state.data_dir.join("tiles")
}

fn tile_response(bytes: Vec<u8>) -> Response {
    let mime = crate::util::sniff_image_mime(&bytes).unwrap_or("image/png");
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        // Приватно: ответ под авторизацией, общим кешам его держать незачем.
        .header(header::CACHE_CONTROL, "private, max-age=604800")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Разбирает `:y` (`5`, `5.png`, `5@2x.png`) и проверяет, что тайл существует на этом масштабе.
/// Третье значение — плотный тайл (`@2x`).
fn parse_tile(z: u32, x: u32, y_raw: &str) -> Option<(u32, u32, u32, bool)> {
    let y_raw = y_raw.strip_suffix(".png").unwrap_or(y_raw);
    let (y_raw, dense) = match y_raw.strip_suffix("@2x") {
        Some(rest) => (rest, true),
        None => (y_raw, false),
    };
    let y: u32 = y_raw.parse().ok()?;
    if z > TILE_MAX_ZOOM {
        return None;
    }
    let side = 1u32 << z;
    (x < side && y < side).then_some((z, x, y, dense))
}

pub(crate) async fn get_tile(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path((z, x, y_raw)): Path<(u32, u32, String)>,
) -> Response {
    let Some((z, x, y, dense)) = parse_tile(z, x, &y_raw) else {
        return fail(StatusCode::BAD_REQUEST, "Нет такого тайла");
    };
    let upstream = if dense { state.config.tiles.upstream_2x.clone() } else { state.config.tiles.upstream.clone() };
    let Some(upstream) = upstream else {
        // Клиент по этому ответу переходит на обычные тайлы.
        return fail(StatusCode::NOT_FOUND, if dense { "Плотной подложки на этом сервере нет" } else { "Подложка карты на этом сервере выключена" });
    };
    let name = if dense { format!("{y}@2x.png") } else { format!("{y}.png") };
    let path = tile_dir(&state).join(z.to_string()).join(x.to_string()).join(name);

    let cached = tokio::fs::read(&path).await.ok();
    let fresh = match tokio::fs::metadata(&path).await.and_then(|m| m.modified()) {
        Ok(modified) => SystemTime::now().duration_since(modified).map(|age| age < TILE_FRESH).unwrap_or(true),
        Err(_) => false,
    };
    if let (Some(bytes), true) = (&cached, fresh) {
        return tile_response(bytes.clone());
    }
    if !take_miss_budget(&me) {
        return match cached {
            Some(bytes) => tile_response(bytes),
            None => fail(StatusCode::TOO_MANY_REQUESTS, "Слишком много новых участков карты, подождите минуту"),
        };
    }

    let url = upstream.replace("{z}", &z.to_string()).replace("{x}", &x.to_string()).replace("{y}", &y.to_string());
    match fetch_tile(&url).await {
        Some(bytes) => {
            if let Err(e) = store_tile(&path, &bytes).await {
                warn!("geo: не записал тайл {}: {}", path.display(), e);
            }
            tile_response(bytes)
        }
        None => match cached {
            // Подложка недоступна — старый тайл лучше дыры в карте.
            Some(bytes) => tile_response(bytes),
            None => fail(StatusCode::BAD_GATEWAY, "Подложка карты недоступна"),
        },
    }
}

async fn fetch_tile(url: &str) -> Option<Vec<u8>> {
    let _permit = tile_permits().acquire().await.ok()?;
    let mut response = tile_client().get(url).send().await.ok()?;
    if !response.status().is_success() {
        warn!("geo: подложка ответила {} на {}", response.status(), url);
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > TILE_MAX_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    // Только картинка: HTML-заглушку блокировки не кешируем на месяц.
    crate::util::sniff_image_mime(&body).map(|_| body)
}

async fn store_tile(path: &FsPath, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        tokio::fs::create_dir_all(dir).await?;
    }
    let tmp = path.with_extension(format!("tmp{}", Uuid::new_v4().simple()));
    tokio::fs::write(&tmp, bytes).await?;
    tokio::fs::rename(&tmp, path).await
}

// ---- Векторная подложка ------------------------------------------------------------------
//
// Клиент (MapLibre) просит тайлы, шрифты и значки только у нас: тайл-сервер видит наш сервер,
// а не кто какой район смотрит. Всё ложится в тот же дисковый кеш (`<data_dir>/tiles/vector`)
// и урезается той же уборкой.

/// Одновременных скачиваний с векторной подложки. Холодный тайл OpenFreeMap — ~0,3 с, а жест
/// приближения проходит 3 уровня и просит ~36 тайлов: при 6 детали появлялись через ~1,8 с
/// после жеста. OpenFreeMap стоит за CDN и такую параллельность держит (в отличие от OSM,
/// где правило — не больше двух).
const VECTOR_PARALLEL: usize = 24;

fn vector_permits() -> &'static tokio::sync::Semaphore {
    static SEM: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    SEM.get_or_init(|| tokio::sync::Semaphore::new(VECTOR_PARALLEL))
}

fn vector_tilejson() -> &'static tokio::sync::Mutex<Option<(Instant, String)>> {
    static CELL: OnceLock<tokio::sync::Mutex<Option<(Instant, String)>>> = OnceLock::new();
    CELL.get_or_init(|| tokio::sync::Mutex::new(None))
}

/// Шаблон адреса векторных тайлов из TileJSON (`<base>/planet` → `tiles[0]`).
async fn vector_tile_template(base: &str) -> Option<String> {
    let mut cell = vector_tilejson().lock().await;
    if let Some((at, template)) = cell.as_ref() {
        if at.elapsed() < VECTOR_TILEJSON_TTL {
            return Some(template.clone());
        }
    }
    let fetched = async {
        let response = tile_client().get(format!("{base}/planet")).send().await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        let body = response.bytes().await.ok()?;
        let json: Value = serde_json::from_slice(&body).ok()?;
        let template = json.get("tiles")?.get(0)?.as_str()?.to_string();
        (template.contains("{z}") && template.contains("{x}") && template.contains("{y}")).then_some(template)
    }
    .await;
    match fetched {
        Some(template) => {
            *cell = Some((Instant::now(), template.clone()));
            Some(template)
        }
        // Не ответил — живём со старым адресом, пока не ответит.
        None => cell.as_ref().map(|(_, t)| t.clone()),
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum VectorKind {
    Pbf,
    Png,
    Json,
}

fn vector_response(kind: VectorKind, bytes: Vec<u8>) -> Response {
    let mime = match kind {
        VectorKind::Pbf => "application/x-protobuf",
        VectorKind::Png => "image/png",
        VectorKind::Json => "application/json",
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "private, max-age=604800")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Ответ подложки похож на то, что мы просили (а не на HTML-страницу ошибки).
fn vector_body_ok(kind: VectorKind, body: &[u8]) -> bool {
    match kind {
        // Пустой тайл (море) — законный ответ.
        VectorKind::Pbf => body.first() != Some(&b'<'),
        VectorKind::Png => crate::util::sniff_image_mime(body).is_some(),
        VectorKind::Json => serde_json::from_slice::<Value>(body).is_ok(),
    }
}

async fn fetch_vector(url: &str, kind: VectorKind) -> Option<Vec<u8>> {
    let _permit = vector_permits().acquire().await.ok()?;
    let mut response = tile_client().get(url).send().await.ok()?;
    if !response.status().is_success() {
        warn!("geo: векторная подложка ответила {} на {}", response.status(), url);
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > VECTOR_MAX_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    vector_body_ok(kind, &body).then_some(body)
}

/// Из кеша, если свежий; иначе с подложки (за счёт бюджета пользователя); подложка молчит — старое.
async fn serve_vector(state: &AppState, me: &str, rel: PathBuf, url: String, kind: VectorKind) -> Response {
    let path = tile_dir(state).join("vector").join(rel);
    let cached = tokio::fs::read(&path).await.ok();
    let fresh = match tokio::fs::metadata(&path).await.and_then(|m| m.modified()) {
        Ok(modified) => SystemTime::now().duration_since(modified).map(|age| age < TILE_FRESH).unwrap_or(true),
        Err(_) => false,
    };
    if let (Some(bytes), true) = (&cached, fresh) {
        return vector_response(kind, bytes.clone());
    }
    if !take_miss_budget(me) {
        return match cached {
            Some(bytes) => vector_response(kind, bytes),
            None => fail(StatusCode::TOO_MANY_REQUESTS, "Слишком много новых участков карты, подождите минуту"),
        };
    }
    // Скачивание и запись — отдельной задачей: MapLibre отменяет запрос, когда зум проскочил
    // уровень, и без этого начатое скачивание бросалось вместе с запросом — тайл не попадал в
    // кеш и при следующем приближении качался заново.
    let store_path = path.clone();
    let fetched = tokio::spawn(async move {
        let bytes = fetch_vector(&url, kind).await?;
        if let Err(e) = store_tile(&store_path, &bytes).await {
            warn!("geo: не записал {}: {}", store_path.display(), e);
        }
        Some(bytes)
    })
    .await
    .ok()
    .flatten();
    match fetched {
        Some(bytes) => vector_response(kind, bytes),
        None => match cached {
            Some(bytes) => vector_response(kind, bytes),
            None => fail(StatusCode::BAD_GATEWAY, "Подложка карты недоступна"),
        },
    }
}

fn vector_base(state: &AppState) -> Result<String, Response> {
    state.config.tiles.vector.clone().ok_or_else(|| fail(StatusCode::NOT_FOUND, "Векторной подложки на этом сервере нет"))
}

/// `GET /api/geo/vt/:z/:x/:y.pbf` — векторный тайл.
pub(crate) async fn get_vector_tile(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path((z, x, y_raw)): Path<(u32, u32, String)>,
) -> Response {
    let base = match vector_base(&state) {
        Ok(base) => base,
        Err(response) => return response,
    };
    let Some(y) = y_raw.strip_suffix(".pbf").unwrap_or(&y_raw).parse::<u32>().ok() else {
        return fail(StatusCode::BAD_REQUEST, "Нет такого тайла");
    };
    if z > VECTOR_MAX_ZOOM || x >= (1u32 << z) || y >= (1u32 << z) {
        return fail(StatusCode::BAD_REQUEST, "Нет такого тайла");
    }
    let Some(template) = vector_tile_template(&base).await else {
        return fail(StatusCode::BAD_GATEWAY, "Подложка карты недоступна");
    };
    let url = template.replace("{z}", &z.to_string()).replace("{x}", &x.to_string()).replace("{y}", &y.to_string());
    let rel = PathBuf::from("t").join(z.to_string()).join(x.to_string()).join(format!("{y}.pbf"));
    serve_vector(&state, &me, rel, url, VectorKind::Pbf).await
}

/// Набор шрифтов стиля: буквы, цифры, пробел и запятая («Noto Sans Regular,Noto Sans Bold»).
fn valid_fontstack(stack: &str) -> bool {
    !stack.is_empty() && stack.len() <= 120 && stack.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == ',' || c == '-')
}

/// Диапазон глифов `0-255.pbf`: по 256 кодов, начало кратно 256.
fn parse_glyph_range(raw: &str) -> Option<(u32, u32)> {
    let (a, b) = raw.strip_suffix(".pbf")?.split_once('-')?;
    let (a, b): (u32, u32) = (a.parse().ok()?, b.parse().ok()?);
    (a % 256 == 0 && b == a + 255 && b <= 65535).then_some((a, b))
}

/// `GET /api/geo/glyphs/:stack/:range` — глифы подписей.
pub(crate) async fn get_vector_glyphs(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path((stack, range)): Path<(String, String)>,
) -> Response {
    let base = match vector_base(&state) {
        Ok(base) => base,
        Err(response) => return response,
    };
    let (Some((a, b)), true) = (parse_glyph_range(&range), valid_fontstack(&stack)) else {
        return fail(StatusCode::BAD_REQUEST, "Нет таких глифов");
    };
    let url = format!("{base}/fonts/{}/{a}-{b}.pbf", stack.replace(' ', "%20"));
    let rel = PathBuf::from("g").join(stack.replace([' ', ','], "_")).join(format!("{a}-{b}.pbf"));
    serve_vector(&state, &me, rel, url, VectorKind::Pbf).await
}

/// Файл набора значков: `ofm.json`, `ofm.png`, `ofm@2x.json`, `ofm@2x.png`.
fn parse_sprite(name: &str) -> Option<(&'static str, VectorKind)> {
    match name {
        "ofm.json" => Some((".json", VectorKind::Json)),
        "ofm.png" => Some((".png", VectorKind::Png)),
        "ofm@2x.json" => Some(("@2x.json", VectorKind::Json)),
        "ofm@2x.png" => Some(("@2x.png", VectorKind::Png)),
        _ => None,
    }
}

/// `GET /api/geo/sprite/:name` — значки стиля.
pub(crate) async fn get_vector_sprite(
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(me): AuthenticatedUser,
    Path(name): Path<String>,
) -> Response {
    let base = match vector_base(&state) {
        Ok(base) => base,
        Err(response) => return response,
    };
    let Some((suffix, kind)) = parse_sprite(&name) else {
        return fail(StatusCode::BAD_REQUEST, "Нет такого файла");
    };
    let url = format!("{base}/{VECTOR_SPRITE_PATH}{suffix}");
    serve_vector(&state, &me, PathBuf::from("s").join(format!("ofm{suffix}")), url, kind).await
}

/// Маршруты векторной подложки со своим CORS (см. `build_router`): любой источник, только GET,
/// без credentials — чужая страница не получит ответа с cookie
/// пользователя, а с токеном в заголовке ей и так всё равно, что тайлы публичны.
pub(crate) fn basemap_router() -> axum::Router<Arc<AppState>> {
    let cors = tower_http::cors::CorsLayer::new()
        .allow_origin(tower_http::cors::Any)
        .allow_methods([axum::http::Method::GET])
        // Любые заголовки: apiFetch (запасной путь клиента) шлёт свои — x-request-id,
        // x-zali-install-id и др.; без credentials это ничего не открывает.
        .allow_headers(tower_http::cors::Any)
        .max_age(Duration::from_secs(24 * 60 * 60));
    axum::Router::new()
        .route("/api/geo/vt/:z/:x/:y", axum::routing::get(get_vector_tile))
        .route("/api/geo/glyphs/:stack/:range", axum::routing::get(get_vector_glyphs))
        .route("/api/geo/sprite/:name", axum::routing::get(get_vector_sprite))
        .layer(cors)
}

/// Раз в час: кеш тайлов больше предела — удаляются самые давно скачанные до 80 % предела.
pub(crate) async fn sweep_tile_cache(state: &Arc<AppState>) {
    let dir = tile_dir(state);
    let limit = state.config.tiles.cache_bytes;
    let result = tokio::task::spawn_blocking(move || trim_dir(&dir, limit)).await;
    match result {
        Ok(Ok((removed, freed))) if removed > 0 => info!("geo: кеш тайлов урезан: {} файлов, {} КиБ", removed, freed / 1024),
        Ok(Err(e)) => warn!("geo: уборка кеша тайлов: {}", e),
        _ => {}
    }
}

fn trim_dir(dir: &FsPath, limit: u64) -> std::io::Result<(usize, u64)> {
    let mut files: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let entries = match std::fs::read_dir(&current) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        for entry in entries.flatten() {
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                Err(_) => continue,
            };
            if meta.is_dir() {
                stack.push(entry.path());
            } else {
                files.push((meta.modified().unwrap_or(SystemTime::UNIX_EPOCH), meta.len(), entry.path()));
            }
        }
    }
    let total: u64 = files.iter().map(|f| f.1).sum();
    if total <= limit {
        return Ok((0, 0));
    }
    files.sort_by_key(|f| f.0);
    let target = limit / 10 * 8;
    let mut size = total;
    let mut removed = 0;
    let mut freed = 0;
    for (_, len, path) in files {
        if size <= target {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            size -= len;
            freed += len;
            removed += 1;
        }
    }
    Ok((removed, freed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiles_outside_the_world_are_rejected() {
        assert_eq!(parse_tile(0, 0, "0.png"), Some((0, 0, 0, false)));
        assert_eq!(parse_tile(2, 3, "3"), Some((2, 3, 3, false)));
        assert_eq!(parse_tile(2, 3, "3@2x.png"), Some((2, 3, 3, true)));
        assert_eq!(parse_tile(2, 3, "3@3x.png"), None);
        assert_eq!(parse_glyph_range("0-255.pbf"), Some((0, 255)));
        assert_eq!(parse_glyph_range("256-511.pbf"), Some((256, 511)));
        assert_eq!(parse_glyph_range("1-256.pbf"), None);
        assert_eq!(parse_glyph_range("0-255"), None);
        assert!(valid_fontstack("Noto Sans Regular,Noto Sans Bold"));
        assert!(!valid_fontstack("../etc"));
        assert_eq!(parse_sprite("ofm@2x.png"), Some(("@2x.png", VectorKind::Png)));
        assert_eq!(parse_sprite("../ofm.png"), None);
        assert_eq!(parse_tile(2, 4, "0"), None);
        assert_eq!(parse_tile(2, 0, "4.png"), None);
        assert_eq!(parse_tile(20, 0, "0"), None);
        assert_eq!(parse_tile(3, 0, "../../etc"), None);
    }

    #[test]
    fn blobs_are_base64_and_bounded() {
        assert!(valid_blob("QUJD+/=", 16));
        assert!(valid_blob("QUJD-_", 16));
        assert!(!valid_blob("", 16));
        assert!(!valid_blob("has space", 16));
        assert!(!valid_blob(&"A".repeat(17), 16));
    }
}
