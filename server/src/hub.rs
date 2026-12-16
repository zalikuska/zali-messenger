//! Плитки хаба клиента, которыми оператор управляет без выпуска версии: событие
//! (большая плитка), подмена подписи и картинки встроенных разделов и добавочные
//! малые плитки. Раскладку задаёт клиент, сервер отдаёт только содержимое
//! слотов — поэтому сетка всегда остаётся ровным прямоугольником.
//!
//! Хранение — `<data>/hub.json` (атомарная запись), картинки —
//! `<data>/hub-media/<sha256>.<ext>`, раздаются публично по `/hub-media/`.
//! Читать может кто угодно (хаб открывается и без входа), публикует только
//! оператор (тот же токен, что у `/api/version`), скрипт — `scripts/hub_tiles.py`.
//! Ссылок наружу и HTML в формате нет: действие — раздел приложения или аддон,
//! картинка — встроенный значок или файл этого же сервера.

use crate::{operator_authorized, realtime::broadcast_json, AppState};
use axum::{
    body::Bytes,
    extract::{Path as UrlPath, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};
use tracing::{error, info};

pub(crate) const MEDIA_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Пакет события: интерфейс, звуки и код одним `.zali`. Уходит клиенту base64
/// через мост оболочки, поэтому потолок ниже файлового.
pub(crate) const PACK_MAX_BYTES: usize = 12 * 1024 * 1024;
const MAX_TILES: usize = 12;
const BUILTIN_TILES: [&str; 5] = ["coins", "settings", "support", "bug", "addons"];
/// Встроенные значки клиента (`--decor-tile-*`, scripts/build_decor.py).
const ICONS: [&str; 11] = [
    "settings", "addons", "coins", "support", "bug", "gift", "star", "bell", "megaphone", "heart",
    "rocket",
];
const SECTIONS: [&str; 5] = ["settings", "zalicoin", "support", "addons", "bug"];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct HubConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event: Option<HubEvent>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    overrides: BTreeMap<String, HubOverride>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tiles: Vec<HubTile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HubEvent {
    title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    background: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    action: Option<HubAction>,
    /// Начало события (RFC 3339): клиент пишет «через N дней» / «идёт сейчас».
    #[serde(default, skip_serializing_if = "Option::is_none")]
    from: Option<String>,
    /// Обязательно: событие само уходит с экрана, забытым оно не повиснет.
    until: String,
    /// То, что клиент скачает и запустит без обновления (`/api/hub/pack`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pack: Option<HubPack>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HubPack {
    /// Отпечаток содержимого из официальной подписи — он же имя файла на сервере.
    digest: String,
    id: String,
    version: String,
    size: u64,
}

/// Идущее сейчас событие с пакетом: для сети участников (`event_live.rs`).
pub(crate) struct LiveEvent {
    pub(crate) until: DateTime<Utc>,
}

pub(crate) async fn live_event(state: &AppState, id: &str) -> Option<LiveEvent> {
    let bytes = tokio::fs::read(config_path(&state.data_dir)).await.ok()?;
    let event = serde_json::from_slice::<HubConfig>(&bytes).ok()?.event?;
    if event.pack.as_ref()?.id != id {
        return None;
    }
    let now = Utc::now();
    let until = parse_time(&event.until).filter(|until| *until > now)?;
    if event.from.as_deref().and_then(parse_time).is_some_and(|from| from > now) {
        return None;
    }
    Some(LiveEvent { until })
}

fn packs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("hub-packs")
}

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Пакет в настройке обязан совпадать с тем, что лежит на диске: иначе клиенты
/// увидели бы событие, которое нельзя скачать.
fn check_pack(pack: &HubPack, packs: &Path) -> Result<(), String> {
    let missing = "event.pack: такого пакета нет — сначала POST /api/hub/pack";
    if !is_digest(&pack.digest) {
        return Err(missing.into());
    }
    let stored: HubPack = std::fs::read(packs.join(format!("{}.json", pack.digest)))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .ok_or(missing)?;
    if stored != *pack || !packs.join(format!("{}.zali", pack.digest)).is_file() {
        return Err("event.pack: id, version или size не совпадают с загруженным пакетом".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HubOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    background: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HubTile {
    id: String,
    title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    background: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    action: Option<HubAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    until: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HubAction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    section: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    addon: Option<String>,
}

pub(crate) fn media_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("hub-media")
}

fn config_path(data_dir: &Path) -> PathBuf {
    data_dir.join("hub.json")
}

fn parse_time(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| time.with_timezone(&Utc))
}

/// Имя файла, выданное `upload_media`: 64 hex-символа и известное расширение.
fn is_media_name(name: &str) -> bool {
    let Some((hash, ext)) = name.split_once('.') else {
        return false;
    };
    hash.len() == 64
        && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && matches!(ext, "png" | "jpg" | "webp" | "gif")
}

fn check_text(what: &str, value: &str, max: usize) -> Result<(), String> {
    let text = value.trim();
    if text.is_empty() || text.chars().count() > max || text.chars().any(char::is_control) {
        return Err(format!("{what}: от 1 до {max} символов без переносов"));
    }
    Ok(())
}

fn check_media(what: &str, name: &str, media: &Path) -> Result<(), String> {
    if !is_media_name(name) || !media.join(name).is_file() {
        return Err(format!("{what}: файл не загружен через /api/hub/media"));
    }
    Ok(())
}

fn check_icon(what: &str, icon: &str, media: &Path) -> Result<(), String> {
    if ICONS.contains(&icon) {
        return Ok(());
    }
    check_media(what, icon, media)
}

struct Fields<'a> {
    title: Option<&'a str>,
    note: Option<&'a str>,
    icon: Option<&'a str>,
    background: Option<&'a str>,
    action: Option<&'a HubAction>,
}

fn check_fields(what: &str, fields: Fields<'_>, media: &Path) -> Result<(), String> {
    if let Some(title) = fields.title {
        check_text(&format!("{what}.title"), title, 60)?;
    }
    if let Some(note) = fields.note {
        check_text(&format!("{what}.note"), note, 160)?;
    }
    if let Some(icon) = fields.icon {
        check_icon(&format!("{what}.icon"), icon, media)?;
    }
    if let Some(background) = fields.background {
        check_media(&format!("{what}.background"), background, media)?;
    }
    if let Some(action) = fields.action {
        match (action.section.as_deref(), action.addon.as_deref()) {
            (Some(section), None) if SECTIONS.contains(&section) => {}
            (None, Some(addon))
                if !addon.is_empty()
                    && addon.len() <= 64
                    && addon
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) => {}
            _ => {
                return Err(format!(
                    "{what}.action: нужен один из section ({}) или addon (id)",
                    SECTIONS.join(", ")
                ))
            }
        }
    }
    Ok(())
}

fn validate(config: &HubConfig, media: &Path, packs: &Path) -> Result<(), String> {
    if let Some(event) = &config.event {
        if let Some(pack) = &event.pack {
            check_pack(pack, packs)?;
        }
        check_fields(
            "event",
            Fields {
                title: Some(&event.title),
                note: event.note.as_deref(),
                icon: event.icon.as_deref(),
                background: event.background.as_deref(),
                action: event.action.as_ref(),
            },
            media,
        )?;
        let until = parse_time(&event.until).ok_or("event.until: дата в формате RFC 3339")?;
        if let Some(from) = &event.from {
            let from = parse_time(from).ok_or("event.from: дата в формате RFC 3339")?;
            if from >= until {
                return Err("event.from должно быть раньше event.until".into());
            }
        }
    }
    for (key, item) in &config.overrides {
        if !BUILTIN_TILES.contains(&key.as_str()) {
            return Err(format!(
                "overrides.{key}: такой плитки нет ({})",
                BUILTIN_TILES.join(", ")
            ));
        }
        check_fields(
            &format!("overrides.{key}"),
            Fields {
                title: item.title.as_deref(),
                note: item.note.as_deref(),
                icon: item.icon.as_deref(),
                background: item.background.as_deref(),
                action: None,
            },
            media,
        )?;
    }
    if config.tiles.len() > MAX_TILES {
        return Err(format!("tiles: не больше {MAX_TILES}"));
    }
    let mut ids = HashSet::new();
    for tile in &config.tiles {
        let id_ok = !tile.id.is_empty()
            && tile.id.len() <= 32
            && tile
                .id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !id_ok || !ids.insert(tile.id.as_str()) {
            return Err("tiles.id: уникальные a-z, 0-9 и «-», до 32 символов".into());
        }
        check_fields(
            &format!("tiles.{}", tile.id),
            Fields {
                title: Some(&tile.title),
                note: tile.note.as_deref(),
                icon: tile.icon.as_deref(),
                background: tile.background.as_deref(),
                action: tile.action.as_ref(),
            },
            media,
        )?;
        if let Some(until) = &tile.until {
            parse_time(until).ok_or("tiles.until: дата в формате RFC 3339")?;
        }
    }
    Ok(())
}

/// Отдаётся только то, что ещё не закончилось.
fn drop_expired(mut config: HubConfig, now: DateTime<Utc>) -> HubConfig {
    let alive = |until: &str| parse_time(until).is_some_and(|until| until > now);
    config.event = config.event.filter(|event| alive(&event.until));
    config
        .tiles
        .retain(|tile| tile.until.as_deref().map_or(true, alive));
    config
}

/// Временный файл и переименование: читатель не увидит половину записи.
async fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    tokio::fs::write(&tmp, bytes).await?;
    let renamed = tokio::fs::rename(&tmp, path).await;
    if renamed.is_err() {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
    renamed
}

pub(crate) async fn get_hub(State(state): State<Arc<AppState>>) -> Json<HubConfig> {
    // Нет файла или он испорчен — у клиента остаются встроенные плитки.
    let config = match tokio::fs::read(config_path(&state.data_dir)).await {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            error!("hub.json не читается: {}", e);
            HubConfig::default()
        }),
        Err(_) => HubConfig::default(),
    };
    Json(drop_expired(config, Utc::now()))
}

/// Заменяет всю настройку разом; пустой объект `{}` возвращает плитки по умолчанию.
pub(crate) async fn publish_hub(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !operator_authorized(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let config: HubConfig = match serde_json::from_slice(&body) {
        Ok(config) => config,
        Err(e) => return (StatusCode::BAD_REQUEST, format!("JSON: {e}")).into_response(),
    };
    if let Err(message) = validate(&config, &media_dir(&state.data_dir), &packs_dir(&state.data_dir)) {
        return (StatusCode::BAD_REQUEST, message).into_response();
    }
    let bytes = serde_json::to_vec(&config).unwrap_or_default();
    if let Err(e) = write_atomic(&config_path(&state.data_dir), &bytes).await {
        error!("Не удалось записать hub.json: {}", e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    info!(
        "Плитки хаба обновлены: событие={}, пакет={}, подмен={}, добавочных={}",
        config.event.is_some(),
        config.event.as_ref().and_then(|e| e.pack.as_ref()).map_or("-", |p| p.id.as_str()),
        config.overrides.len(),
        config.tiles.len()
    );
    // Открытые клиенты перечитывают плитки сразу, а не при следующем заходе в хаб:
    // так событие стартует у всех одновременно. Старые клиенты тип не знают.
    broadcast_json(&state, serde_json::json!({ "type": "hub_updated" }).to_string()).await;
    StatusCode::NO_CONTENT.into_response()
}

/// Принимает готовый, уже официально подписанный `.zali`: сервер только
/// проверяет его теми же правилами, что и приложение, и ничего не подписывает.
pub(crate) async fn upload_pack(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !operator_authorized(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if body.len() > PACK_MAX_BYTES {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let verified = match crate::addon_store::verify_event_pack(&body) {
        Ok(verified) => verified,
        Err(message) => return (StatusCode::BAD_REQUEST, message).into_response(),
    };
    let pack = HubPack {
        digest: verified.digest,
        id: verified.id,
        version: verified.version,
        size: body.len() as u64,
    };
    let dir = packs_dir(&state.data_dir);
    let meta = serde_json::to_vec(&pack).unwrap_or_default();
    let stored = async {
        tokio::fs::create_dir_all(&dir).await?;
        write_atomic(&dir.join(format!("{}.zali", pack.digest)), &body).await?;
        write_atomic(&dir.join(format!("{}.json", pack.digest)), &meta).await
    };
    if let Err(e) = stored.await {
        error!("Не удалось сохранить пакет события: {}", e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    info!("Загружен пакет события id={} version={} size={}", pack.id, pack.version, pack.size);
    Json(pack).into_response()
}

/// Готовый ответ с пакетом. После публикации его разом качают все открытые
/// клиенты, поэтому он собирается один раз и раздаётся общей копией, а не
/// читается и кодируется заново (до 16 МБ) на каждый запрос.
async fn pack_body(path: &Path) -> Option<Bytes> {
    static CACHE: tokio::sync::Mutex<Option<(PathBuf, std::time::SystemTime, Bytes)>> =
        tokio::sync::Mutex::const_new(None);
    let modified = tokio::fs::metadata(path).await.ok()?.modified().ok()?;
    let mut cache = CACHE.lock().await;
    if let Some((cached, at, body)) = cache.as_ref() {
        if cached == path && *at == modified {
            return Some(body.clone());
        }
    }
    let bytes = tokio::fs::read(path).await.ok()?;
    let file = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes);
    let body = Bytes::from(serde_json::json!({ "fileBase64": file, "size": bytes.len() }).to_string());
    *cache = Some((path.to_path_buf(), modified, body.clone()));
    Some(body)
}

/// Отдаётся только пакет объявленного и ещё не закончившегося события. JSON с
/// base64, а не файл: нативные оболочки ходят на сервер мостом `/api`.
pub(crate) async fn get_pack(
    State(state): State<Arc<AppState>>,
    UrlPath(digest): UrlPath<String>,
) -> Response {
    let announced = match tokio::fs::read(config_path(&state.data_dir)).await {
        Ok(bytes) => serde_json::from_slice::<HubConfig>(&bytes)
            .ok()
            .and_then(|config| drop_expired(config, Utc::now()).event)
            .and_then(|event| event.pack)
            .is_some_and(|pack| pack.digest == digest),
        Err(_) => false,
    };
    if !announced || !is_digest(&digest) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match pack_body(&packs_dir(&state.data_dir).join(format!("{digest}.zali"))).await {
        Some(body) => ([(header::CONTENT_TYPE, "application/json")], body).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Тип определяется по содержимому, не по имени. SVG не принимается: открытый
/// напрямую, он выполнил бы скрипт в источнике API.
fn sniff_image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

pub(crate) async fn upload_media(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !operator_authorized(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if body.len() > MEDIA_MAX_BYTES {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let Some(ext) = sniff_image(&body) else {
        return (StatusCode::BAD_REQUEST, "нужен PNG, JPEG, WebP или GIF").into_response();
    };
    let name = format!("{}.{ext}", crate::util::hex_encode(&Sha256::digest(&body)));
    let dir = media_dir(&state.data_dir);
    let stored = async {
        tokio::fs::create_dir_all(&dir).await?;
        write_atomic(&dir.join(&name), &body).await
    };
    if let Err(e) = stored.await {
        error!("Не удалось сохранить картинку плитки: {}", e);
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    Json(serde_json::json!({ "file": name })).into_response()
}
