//! App release metadata for the macOS/Windows native clients' in-app update
//! prompt. Web/PWA never calls these — it always runs the latest bundled JS.
//!
//! `GET /api/version` is public (no auth) so a freshly launched client can
//! check without a session. `POST /api/version` publishes a new release and
//! is gated on `RELEASE_ADMIN_TOKEN` — unset (the default) means the route
//! always 403s, same opt-in shape as the VAPID keys in `push.rs`.
//!
//! **Три канала сборок.** Версия `MAJOR.MINOR{a|b|r}BUILD` несёт канал: `a` — alpha,
//! `b` — beta, `r` — release (числовые легаси-версии — тоже release). Сервер держит
//! **последнюю публикацию каждого канала** на платформу (`app_releases_v2`,
//! ключ `platform+channel`), поэтому выключенный у человека канал не мешает получить
//! предыдущий релиз: клиент просит `?channels=b,r`, а сервер отдаёт самую новую
//! версию среди этих каналов. Без `channels` (старые клиенты) отдаётся последний
//! release, а если релизов ещё нет — самая новая версия любого канала, как раньше.
//!
//! **Патчноут.** Кроме короткого `notes` релиз несёт `patchNotes` — статью из блоков
//! (заголовок, текст, список, картинка, видео), её показывает экран обновления
//! (`web/src/interface/update_screen.js`). Медиа — только файлы оператора из
//! `releases/notes/`, раздаются публично по `/release-notes/<имя>` (ServeDir: Range для
//! видео, тип по расширению). Ссылок наружу в патчноуте нет: клиент собирает адрес сам,
//! и чужой хост не узнает, кто открыл экран обновления. Подписью патчноут не покрыт —
//! клиент показывает его только как текст и медиа со своего сервера.

use crate::AppState;
use axum::{
    body::Body,
    extract::{Path as AxumPath, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::IntoResponse,
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use std::sync::Arc;
use tokio::fs;
use tokio_util::io::ReaderStream;
use tracing::{info, warn};

#[derive(Debug, Deserialize)]
pub(crate) struct VersionQuery {
    platform: String,
    /// `a`, `b`, `r` через запятую; нет параметра — режим старых клиентов.
    #[serde(default)]
    channels: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct ReleaseResponse {
    platform: String,
    version: String,
    notes: String,
    #[serde(rename = "downloadUrl")]
    download_url: String,
    sha256: String,
    mandatory: bool,
    /// Критическое обновление: клиент закрывает приложение алым экраном, пока оно
    /// не установлено (web/src/interface/update_screen.js). Всегда идёт вместе с
    /// `mandatory` — клиенты до этого поля видят хотя бы окно без «Позже».
    critical: bool,
    #[serde(rename = "publishedAt")]
    published_at: i64,
    /// ES256 (r‖s, base64) официального ключа разработчиков над
    /// `release_signature_message`; пусто у релиза, опубликованного без подписи.
    /// Клиент без валидной подписи обновление не скачивает.
    signature: String,
    /// `a` | `b` | `r` — канал этой сборки (по версии).
    channel: String,
    /// Патчноут: `{ title, blocks: [...] }` (см. `normalize_patch_notes`) или null.
    #[serde(rename = "patchNotes")]
    patch_notes: Option<serde_json::Value>,
    /// Минимальная поддерживаемая версия платформы; клиент ниже неё считает обновление
    /// обязательным. Отсутствует, если на платформе не задана.
    #[serde(rename = "minSupported", skip_serializing_if = "Option::is_none")]
    min_supported: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct PublishReleaseRequest {
    platform: String,
    version: String,
    #[serde(default)]
    notes: String,
    #[serde(rename = "downloadUrl")]
    download_url: String,
    sha256: String,
    #[serde(default)]
    mandatory: bool,
    /// Блокирующее обновление (см. `ReleaseResponse::critical`); подразумевает `mandatory`.
    #[serde(default)]
    critical: bool,
    #[serde(default)]
    signature: String,
    #[serde(default, rename = "patchNotes")]
    patch_notes: Option<serde_json::Value>,
    /// Если задано — становится минимальной поддерживаемой версией платформы
    /// (`app_min_supported`); пусто — прежнее значение не трогается.
    #[serde(default, rename = "minSupported")]
    min_supported: Option<String>,
}

/// Каталог медиа патчноутов внутри `releases_dir`.
pub(crate) fn release_notes_dir(releases_dir: &std::path::Path) -> std::path::PathBuf {
    releases_dir.join("notes")
}

const PATCH_NOTES_MAX_BYTES: usize = 64 * 1024;
const PATCH_NOTES_MAX_BLOCKS: usize = 80;
const PATCH_NOTES_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif"];
const PATCH_NOTES_VIDEO_EXTS: &[&str] = &["mp4", "webm"];

fn patch_text(value: Option<&serde_json::Value>, max_chars: usize, what: &str, required: bool) -> Result<String, String> {
    let text = match value {
        None | Some(serde_json::Value::Null) => String::new(),
        Some(serde_json::Value::String(s)) => s.trim().to_string(),
        Some(_) => return Err(format!("{what}: ожидается строка")),
    };
    if required && text.is_empty() {
        return Err(format!("{what}: пусто"));
    }
    if text.chars().count() > max_chars {
        return Err(format!("{what}: длиннее {max_chars} символов"));
    }
    if text.chars().any(|c| c.is_control() && c != '\n') {
        return Err(format!("{what}: управляющие символы"));
    }
    Ok(text)
}

/// Имя медиафайла патчноута: безопасное имя, разрешённое расширение и файл, реально
/// лежащий в `releases/notes/` — опечатка всплывает при публикации, а не дырой на экране.
fn patch_media(value: Option<&serde_json::Value>, exts: &[&str], notes_dir: &std::path::Path, what: &str) -> Result<String, String> {
    let name = value.and_then(serde_json::Value::as_str).map(str::trim).unwrap_or("");
    if !is_safe_release_filename(name) {
        return Err(format!("{what}: недопустимое имя файла «{name}»"));
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    if !exts.contains(&ext.as_str()) {
        return Err(format!("{what}: «{name}» — допустимы {}", exts.join(", ")));
    }
    if !notes_dir.join(name).is_file() {
        return Err(format!("{what}: файла «{name}» нет в releases/notes/ на сервере"));
    }
    Ok(name.to_string())
}

/// Проверяет патчноут и собирает его заново только из известных полей: в базу не
/// попадает ничего, кроме заголовка и блоков `heading`/`text`/`list`/`image`/`video`.
/// Пустой (нет блоков) — `None`.
pub(crate) fn normalize_patch_notes(
    raw: &serde_json::Value,
    notes_dir: &std::path::Path,
) -> Result<Option<serde_json::Value>, String> {
    use serde_json::{json, Value};
    if raw.is_null() {
        return Ok(None);
    }
    let obj = raw.as_object().ok_or("patchNotes: ожидается объект")?;
    let title = patch_text(obj.get("title"), 160, "patchNotes.title", false)?;
    let blocks = obj
        .get("blocks")
        .and_then(Value::as_array)
        .ok_or("patchNotes.blocks: ожидается массив")?;
    if blocks.is_empty() {
        return Ok(None);
    }
    if blocks.len() > PATCH_NOTES_MAX_BLOCKS {
        return Err(format!("patchNotes: больше {PATCH_NOTES_MAX_BLOCKS} блоков"));
    }
    let mut out = Vec::with_capacity(blocks.len());
    for (i, block) in blocks.iter().enumerate() {
        let at = format!("блок {}", i + 1);
        let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
        let clean = match kind {
            "heading" => json!({ "type": "heading", "text": patch_text(block.get("text"), 200, &at, true)? }),
            "text" => json!({ "type": "text", "text": patch_text(block.get("text"), 4000, &at, true)? }),
            "list" => {
                let items = block
                    .get("items")
                    .and_then(Value::as_array)
                    .ok_or_else(|| format!("{at}: items — массив строк"))?;
                if items.is_empty() || items.len() > 30 {
                    return Err(format!("{at}: в списке от 1 до 30 пунктов"));
                }
                let items = items
                    .iter()
                    .map(|item| patch_text(Some(item), 500, &at, true))
                    .collect::<Result<Vec<_>, _>>()?;
                json!({ "type": "list", "items": items })
            }
            "image" => json!({
                "type": "image",
                "src": patch_media(block.get("src"), PATCH_NOTES_IMAGE_EXTS, notes_dir, &at)?,
                "caption": patch_text(block.get("caption"), 300, &at, false)?,
            }),
            "video" => {
                let poster = match block.get("poster").and_then(Value::as_str).map(str::trim) {
                    Some(p) if !p.is_empty() => patch_media(Some(&json!(p)), PATCH_NOTES_IMAGE_EXTS, notes_dir, &at)?,
                    _ => String::new(),
                };
                json!({
                    "type": "video",
                    "src": patch_media(block.get("src"), PATCH_NOTES_VIDEO_EXTS, notes_dir, &at)?,
                    "poster": poster,
                    "caption": patch_text(block.get("caption"), 300, &at, false)?,
                })
            }
            other => return Err(format!("{at}: неизвестный тип «{other}»")),
        };
        out.push(clean);
    }
    let value = json!({ "title": title, "blocks": out });
    if value.to_string().len() > PATCH_NOTES_MAX_BYTES {
        return Err(format!("patchNotes: больше {} КиБ", PATCH_NOTES_MAX_BYTES / 1024));
    }
    Ok(Some(value))
}

/// Сообщение, которое подписывается: платформа, версия, SHA-256 и ссылка.
/// Подмена любого из полей на сервере делает подпись недействительной. Формат
/// держат вместе: сюда, `scripts/release_sign.py` и `web/src/interface/updates.js`.
pub(crate) fn release_signature_message(
    platform: &str,
    version: &str,
    sha256: &str,
    download_url: &str,
) -> String {
    format!("zali-release-sig:v1\n{platform}\n{version}\n{sha256}\n{download_url}")
}

/// Канал сборки по номеру версии: `a`/`b`/`r`; всё, что не по схеме
/// `MAJOR.MINOR{a|b|r}BUILD[.K]` (легаси `1.1.4`), — release.
pub(crate) fn channel_of(version: &str) -> char {
    parse_version(version).map(|v| v.channel).unwrap_or('r')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ParsedVersion {
    major: u64,
    minor: u64,
    channel: char,
    build: u64,
    sub: u64,
}

impl ParsedVersion {
    fn rank(&self) -> u8 {
        match self.channel {
            'a' => 0,
            'b' => 1,
            _ => 2,
        }
    }
}

/// Только версии новой схемы; легаси разбирается отдельно в `version_key`.
fn parse_version(version: &str) -> Option<ParsedVersion> {
    let v = version.trim();
    let (major, rest) = v.split_once('.')?;
    let split = rest.find(|c: char| c.is_ascii_alphabetic())?;
    let (minor, tail) = rest.split_at(split);
    let channel = tail.chars().next()?.to_ascii_lowercase();
    if !matches!(channel, 'a' | 'b' | 'r') {
        return None;
    }
    let tail = &tail[1..];
    let (build, sub) = match tail.split_once('.') {
        Some((b, k)) => (b, k),
        None => (tail, "0"),
    };
    Some(ParsedVersion {
        major: major.parse().ok()?,
        minor: minor.parse().ok()?,
        channel,
        build: build.parse().ok()?,
        sub: sub.parse().ok()?,
    })
}

/// Ключ порядка, зеркало `compareVersions` из `web/src/interface/updates.js`:
/// major, minor, канал (r > b > a), сборка, подсборка. Легаси `1.1.4` — это
/// release с `major.minor.patch`, где patch играет роль сборки.
fn version_key(version: &str) -> (u64, u64, u8, u64, u64) {
    if let Some(p) = parse_version(version) {
        return (p.major, p.minor, p.rank(), p.build, p.sub);
    }
    let mut parts = version.trim().split('.').map(|n| n.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        2,
        parts.next().unwrap_or(0),
        0,
    )
}

fn parse_channels(raw: &str) -> Vec<char> {
    let mut out: Vec<char> = Vec::new();
    for part in raw.split(',') {
        let c = part.trim().to_ascii_lowercase();
        if let Some(ch) = c.chars().next().filter(|ch| c.len() == 1 && matches!(ch, 'a' | 'b' | 'r')) {
            if !out.contains(&ch) {
                out.push(ch);
            }
        }
    }
    out
}

/// Создаёт `app_releases_v2` и один раз переносит в неё прежние строки
/// `app_releases` (по одной на платформу): канал берётся из версии. Старая
/// таблица остаётся нетронутой — откат бинарника не теряет данные.
pub(crate) async fn init_release_channels(pool: &sqlx::SqlitePool) {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS app_releases_v2 (
            platform TEXT NOT NULL,
            channel TEXT NOT NULL,
            version TEXT NOT NULL,
            notes TEXT NOT NULL DEFAULT '',
            download_url TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            mandatory INTEGER NOT NULL DEFAULT 0,
            published_at INTEGER NOT NULL,
            signature TEXT NOT NULL DEFAULT '',
            critical INTEGER NOT NULL DEFAULT 0,
            patch_notes TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (platform, channel)
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы app_releases_v2");
    // Минимальная поддерживаемая версия по платформе: клиент ниже неё получает
    // `mandatory`, даже если последний релиз уже необязательный (см. `publish_version`).
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS app_min_supported (
            platform TEXT PRIMARY KEY,
            version TEXT NOT NULL
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы app_min_supported");
    // Таблица на проде появилась раньше флага: ошибка «колонка уже есть» ожидаема.
    sqlx::query("ALTER TABLE app_releases_v2 ADD COLUMN critical INTEGER NOT NULL DEFAULT 0")
        .execute(pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE app_releases_v2 ADD COLUMN patch_notes TEXT NOT NULL DEFAULT ''")
        .execute(pool)
        .await
        .ok();
    let legacy = sqlx::query(
        "SELECT platform, version, notes, download_url, sha256, mandatory, published_at, signature FROM app_releases",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    for row in legacy {
        let version: String = row.get("version");
        let channel = channel_of(&version).to_string();
        let result = sqlx::query(
            "INSERT OR IGNORE INTO app_releases_v2
                (platform, channel, version, notes, download_url, sha256, mandatory, published_at, signature)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(row.get::<String, _>("platform"))
        .bind(&channel)
        .bind(&version)
        .bind(row.get::<String, _>("notes"))
        .bind(row.get::<String, _>("download_url"))
        .bind(row.get::<String, _>("sha256"))
        .bind(row.get::<i64, _>("mandatory"))
        .bind(row.get::<i64, _>("published_at"))
        .bind(row.get::<String, _>("signature"))
        .execute(pool)
        .await;
        if let Err(e) = result {
            warn!("Перенос app_releases в app_releases_v2: {}", e);
        }
    }
}

/// `android` — APK с апдейтером в `NativeBridge.kt` (скачивание, сверка SHA-256 и
/// подписи APK, системный установщик). Новая платформа здесь — новая и в
/// `scripts/release_sign.py::PLATFORMS`.
fn is_supported_platform(platform: &str) -> bool {
    matches!(platform, "macos" | "windows" | "android")
}

/// Strict allowlist for `/releases/:filename`. This route is unauthenticated, so
/// the name is never trusted: anything outside `[A-Za-z0-9._-]` is rejected
/// outright rather than sanitized. That makes `..`, any separator (`/`, `\`),
/// URL-encoded variants, NUL, and absolute paths unrepresentable instead of
/// merely filtered, so no traversal can reach outside `releases_dir`. A leading
/// dot is also refused, which keeps dotfiles and the `..` entry out.
fn is_safe_release_filename(filename: &str) -> bool {
    !filename.is_empty()
        && filename.len() <= 128
        && !filename.starts_with('.')
        && filename
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Serves a client release artifact. Unauthenticated by necessity — both the
/// in-app updater and the Inno Setup online installer download with no
/// Authorization header — and therefore backed by its own directory, never
/// `uploads_dir`, which holds user attachments guarded by per-message access
/// checks. Only what an operator puts in `releases_dir` is reachable, and the
/// directory itself is not listable: there is no index route.
pub(crate) async fn download_release_file(
    AxumPath(filename): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    if !is_safe_release_filename(&filename) {
        warn!("Отклонено имя файла релиза: {:?}", filename);
        return StatusCode::BAD_REQUEST.into_response();
    }

    let path = state.releases_dir.join(&filename);
    match fs::File::open(&path).await {
        Ok(file) => {
            info!("RELEASE download file={}", filename);
            // Без Content-Length потоковое тело уходит chunked, и ни один апдейтер
            // не может посчитать процент: macOS смотрит expectedContentLength,
            // Windows — content_length(). Полоса стояла на 0% до самого конца.
            let len = file.metadata().await.ok().map(|meta| meta.len());
            let mut response = (
                [
                    (
                        axum::http::header::CONTENT_TYPE,
                        HeaderValue::from_static("application/octet-stream"),
                    ),
                    (
                        axum::http::header::CONTENT_DISPOSITION,
                        HeaderValue::from_str(&format!("attachment; filename=\"{}\"", filename))
                            .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
                    ),
                ],
                Body::from_stream(ReaderStream::new(file)),
            )
                .into_response();
            if let Some(len) = len {
                response
                    .headers_mut()
                    .insert(axum::http::header::CONTENT_LENGTH, HeaderValue::from(len));
            }
            response
        }
        Err(e) => {
            warn!("Файл релиза не найден {}: {}", path.display(), e);
            StatusCode::NOT_FOUND.into_response()
        }
    }
}

fn newest_row<'a>(candidates: Vec<&'a sqlx::sqlite::SqliteRow>) -> Option<&'a sqlx::sqlite::SqliteRow> {
    candidates
        .into_iter()
        .max_by_key(|row| version_key(&row.get::<String, _>("version")))
}

pub(crate) async fn get_latest_version(
    State(state): State<Arc<AppState>>,
    Query(query): Query<VersionQuery>,
) -> impl IntoResponse {
    let platform = query.platform.trim().to_lowercase();
    if !is_supported_platform(&platform) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let requested = query.channels.as_deref().map(parse_channels);
    // `channels=` есть, но ни одного допустимого значения — просить нечего.
    if matches!(&requested, Some(list) if list.is_empty()) {
        return StatusCode::NOT_FOUND.into_response();
    }

    let rows = sqlx::query(
        "SELECT platform, channel, version, notes, download_url, sha256, mandatory, critical, published_at, signature, patch_notes
         FROM app_releases_v2 WHERE platform = ?",
    )
    .bind(&platform)
    .fetch_all(&state.db)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(e) => {
            warn!("Ошибка чтения app_releases_v2 platform={}: {}", platform, e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let chosen = match &requested {
        Some(list) => newest_row(
            rows.iter()
                .filter(|row| list.iter().any(|c| row.get::<String, _>("channel") == c.to_string()))
                .collect(),
        ),
        // Старый клиент: последний release, а без релизов — самая новая из всех.
        None => newest_row(rows.iter().filter(|row| row.get::<String, _>("channel") == "r").collect())
            .or_else(|| newest_row(rows.iter().collect())),
    };

    let min_supported = sqlx::query_scalar::<_, String>(
        "SELECT version FROM app_min_supported WHERE platform = ?",
    )
    .bind(&platform)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    match chosen {
        Some(row) => Json(ReleaseResponse {
            platform: row.get("platform"),
            version: row.get("version"),
            notes: row.get("notes"),
            download_url: row.get("download_url"),
            sha256: row.get("sha256"),
            mandatory: row.get::<i64, _>("mandatory") != 0 || row.get::<i64, _>("critical") != 0,
            critical: row.get::<i64, _>("critical") != 0,
            published_at: row.get("published_at"),
            signature: row.get("signature"),
            channel: row.get("channel"),
            patch_notes: serde_json::from_str(&row.get::<String, _>("patch_notes")).ok(),
            min_supported,
        })
        .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

pub(crate) async fn publish_version(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<PublishReleaseRequest>,
) -> impl IntoResponse {
    if !crate::operator_authorized(&state, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }

    let platform = body.platform.trim().to_lowercase();
    let version = body.version.trim().to_string();
    let download_url = body.download_url.trim().to_string();
    let sha256 = body.sha256.trim().to_lowercase();
    // Версия строго по схеме `MAJOR.MINOR{a|b|r}BUILD`: мусор попадал в канал `r`
    // (`channel_of`) и затирал настоящий релиз этого канала (аудит 2026-11-18).
    if !is_supported_platform(&platform)
        || parse_version(&version).is_none()
        || !download_url.starts_with("https://")
        || download_url.is_empty()
        || sha256.len() != 64
        || !sha256.chars().all(|c| c.is_ascii_hexdigit())
    {
        return StatusCode::BAD_REQUEST.into_response();
    }

    let min_supported = body
        .min_supported
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(min) = &min_supported {
        if parse_version(min).is_none() {
            return (StatusCode::BAD_REQUEST, "minSupported: версия не по схеме MAJOR.MINOR{a|b|r}BUILD").into_response();
        }
    }

    // Подпись, если приложена, проверяется сразу: опечатка в ссылке или не тот ключ
    // иначе всплыли бы только тем, что клиенты перестали бы обновляться.
    let signature = body.signature.trim().to_string();
    if !signature.is_empty() {
        use base64::Engine as _;
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&signature)
            .unwrap_or_default();
        let message = release_signature_message(&platform, &version, &sha256, &download_url);
        if !crate::addons::verify_es256(&crate::addons::official_public_key(), message.as_bytes(), &raw) {
            warn!("Подпись релиза не сходится platform={} version={}", platform, version);
            return (StatusCode::BAD_REQUEST, "Подпись релиза не сходится с официальным ключом").into_response();
        }
    } else {
        warn!("Релиз опубликован БЕЗ подписи platform={} version={}: клиенты не станут его скачивать", platform, version);
    }

    let patch_notes = match &body.patch_notes {
        Some(raw) => match normalize_patch_notes(raw, &release_notes_dir(&state.releases_dir)) {
            Ok(value) => value.map(|v| v.to_string()).unwrap_or_default(),
            Err(reason) => {
                warn!("Патчноут отклонён platform={} version={}: {}", platform, version, reason);
                return (StatusCode::BAD_REQUEST, reason).into_response();
            }
        },
        None => String::new(),
    };

    let published_at = chrono::Utc::now().timestamp();
    let channel = channel_of(&version).to_string();
    let result = sqlx::query(
        "INSERT INTO app_releases_v2 (platform, channel, version, notes, download_url, sha256, mandatory, critical, published_at, signature, patch_notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, channel) DO UPDATE SET
            version = excluded.version,
            notes = excluded.notes,
            download_url = excluded.download_url,
            sha256 = excluded.sha256,
            mandatory = excluded.mandatory,
            critical = excluded.critical,
            patch_notes = excluded.patch_notes,
            published_at = excluded.published_at,
            signature = excluded.signature",
    )
    .bind(&platform)
    .bind(&channel)
    .bind(&version)
    .bind(body.notes.trim())
    .bind(&download_url)
    .bind(&sha256)
    .bind((body.mandatory || body.critical) as i64)
    .bind(body.critical as i64)
    .bind(published_at)
    .bind(&signature)
    .bind(&patch_notes)
    .execute(&state.db)
    .await;

    match result {
        Ok(_) => {
            if let Some(min) = &min_supported {
                let stored = sqlx::query(
                    "INSERT INTO app_min_supported (platform, version) VALUES (?, ?)
                     ON CONFLICT(platform) DO UPDATE SET version = excluded.version",
                )
                .bind(&platform)
                .bind(min)
                .execute(&state.db)
                .await;
                if let Err(e) = stored {
                    warn!("Ошибка записи minSupported platform={}: {}", platform, e);
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
            info!(
                "Опубликован релиз platform={} channel={} version={} critical={} minSupported={:?}",
                platform, channel, version, body.critical, min_supported
            );
            // Клиенты узнают о релизе сразу, а не при следующем входе: событие несёт
            // только «что появилось», а ссылку, SHA-256 и подпись клиент по-прежнему
            // берёт из /api/version и проверяет сам (updates.js, handleAppReleaseRealtime).
            let event = serde_json::json!({
                "type": "app_release",
                "platform": platform,
                "channel": channel,
                "version": version,
                "critical": body.critical,
            });
            crate::realtime::broadcast_json(&state, event.to_string()).await;
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => {
            warn!(
                "Ошибка публикации релиза platform={} version={}: {}",
                platform, version, e
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_is_read_from_version() {
        assert_eq!(channel_of("0.2a48"), 'a');
        assert_eq!(channel_of("0.2a48.1"), 'a');
        assert_eq!(channel_of("0.2b52"), 'b');
        assert_eq!(channel_of("0.3r1"), 'r');
        assert_eq!(channel_of("1.1.4"), 'r');
        assert_eq!(channel_of("мусор"), 'r');
    }

    #[test]
    fn order_mirrors_client_compare() {
        // тот же MAJOR.MINOR: release > beta > alpha
        assert!(version_key("0.2r1") > version_key("0.2b99"));
        assert!(version_key("0.2b1") > version_key("0.2a99"));
        // сборка и подсборка
        assert!(version_key("0.2b53") > version_key("0.2b52"));
        assert!(version_key("0.2a48.1") > version_key("0.2a48"));
        // minor важнее канала
        assert!(version_key("0.3a1") > version_key("0.2r9"));
        // легаси — release по major.minor.patch
        assert!(version_key("1.1.4") > version_key("1.1.3"));
    }

    #[test]
    fn channels_param_is_sanitized() {
        assert_eq!(parse_channels("b, r"), vec!['b', 'r']);
        assert_eq!(parse_channels("a,a,x,beta"), vec!['a']);
        assert!(parse_channels("").is_empty());
    }
}
