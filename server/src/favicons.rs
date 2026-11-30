//! Значки сайтов для ссылок в профилях — «как в браузере», но с сервера.
//!
//! Зачем сервер, а не сам клиент
//!
//! - **Сайт может не открываться у зрителя** (блокировка, DNS, VPN): значок тянет сервер
//!   один раз и хранит в БД, дальше отдаёт из кэша. Протухший значок живёт, пока
//!   обновление не удаётся: упавший сайт не лишает профиль картинки.
//! - **Клиент не ходит на чужие сайты сам.** Запрос favicon с сайта, на который ведёт
//!   ссылка из профиля, был бы «пикселем слежки»: владелец сайта узнавал бы, кто и когда
//!   открыл профиль. Сюда ходит только сервер, и всегда от своего адреса.
//!
//! Как выбирается значок (порядок браузера): страница `https://хост/` → теги
//! `<link rel="icon" | "shortcut icon" | "apple-touch-icon">`, лучшим считается растр
//! около 32–64 px; не нашлось или не открылось — `/favicon.ico`. SVG отбрасывается:
//! в нём могут жить скрипты, а отдаётся значок с нашего домена API.
//!
//! Что здесь защищает сервер (это исходящие запросы по адресу из пользовательского
//! ввода — классический SSRF)
//!
//! 1. **Хост берётся только из чужих ссылок.** Ручка отдаёт значок лишь для хоста,
//!    который сейчас лежит в ссылках чьего-то профиля. Это не «открытый прокси»:
//!    произвольное имя через неё не запросить.
//! 2. **Только публичные адреса.** Имя резолвится сначала (`push::is_public_ip`), и
//!    соединение идёт ровно на проверенный адрес (`resolve`) — переподстановка DNS между
//!    проверкой и запросом не сработает. Порты 80 и 443.
//! 3. **Редиректы — вручную**, до трёх, каждый заново проходит пункт 2.
//! 4. **Потолки:** страница до 256 КБ, значок до 128 КБ, весь вызов 12 с, не больше
//!    четырёх одновременных выборок, 60 запросов в минуту на человека.
//! 5. **Отдаётся только растр**, тип определяется по первым байтам, а не по заголовку
//!    сайта; `nosniff`.
//!
//! Кэш — таблица `favicon_cache`: положительный ответ освежается раз в 7 суток,
//! неудача (нет значка, сайт лёг) запоминается на 6 часов, чтобы не долбить мёртвый хост.

use crate::{push::is_public_ip, AppState, AuthenticatedUser};
use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
};
use reqwest::Url;
use std::{sync::Arc, time::Duration};
use tracing::{info, warn};

const MAX_HOST_LEN: usize = 253;
const MAX_PAGE_BYTES: usize = 256 * 1024;
const MAX_ICON_BYTES: usize = 128 * 1024;
const MIN_ICON_BYTES: usize = 16;
const MAX_REDIRECTS: usize = 3;
const MAX_CANDIDATES: usize = 4;
const TOTAL_TIMEOUT: Duration = Duration::from_secs(12);
const FRESH_SECS: i64 = 7 * 24 * 3600;
const NEGATIVE_SECS: i64 = 6 * 3600;
const REQUESTS_PER_MINUTE: usize = 60;
const CONCURRENT_FETCHES: usize = 4;

fn fetch_slots() -> &'static tokio::sync::Semaphore {
    static SLOTS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    SLOTS.get_or_init(|| tokio::sync::Semaphore::new(CONCURRENT_FETCHES))
}

/// Только отладочная сборка и только для тестов: подменяет `https://хост` локальной
/// заглушкой и снимает проверку на публичный адрес (иначе loopback не достать). В
/// релизе (`debug_assertions` выключены) переменная не читается вовсе.
fn test_origin() -> Option<String> {
    if cfg!(debug_assertions) {
        std::env::var("ZALI_FAVICON_TEST_ORIGIN").ok().filter(|v| !v.is_empty())
    } else {
        None
    }
}

pub(crate) async fn init_table(pool: &sqlx::SqlitePool) {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS favicon_cache (
            host TEXT PRIMARY KEY,
            content_type TEXT NOT NULL DEFAULT '',
            data BLOB,
            checked_at INTEGER NOT NULL
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы favicon_cache");
}

/// Имя хоста для значка: ASCII-имя с точкой, не адрес и не служебный домен.
pub(crate) fn normalize_host(raw: &str) -> Option<String> {
    let host = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.len() > MAX_HOST_LEN || !host.contains('.') {
        return None;
    }
    if !host
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
    {
        return None;
    }
    if host.starts_with('.') || host.starts_with('-') || host.contains("..") {
        return None;
    }
    if host.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    const BLOCKED_SUFFIX: &[&str] = &[".local", ".localhost", ".internal", ".lan", ".home", ".corp", ".intranet"];
    if BLOCKED_SUFFIX.iter().any(|suffix| host.ends_with(suffix)) {
        return None;
    }
    // Последняя метка — не число: «1.2.3.4.5» и подобное не имя.
    if host.rsplit('.').next().map(|tld| tld.bytes().all(|b| b.is_ascii_digit())).unwrap_or(true) {
        return None;
    }
    Some(host)
}

/// Хост ссылки профиля, как он пойдёт в кэш.
pub(crate) fn host_of_url(url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    normalize_host(parsed.host_str()?)
}

// ------------------------------------------------------------
// Разбор страницы
// ------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct IconCandidate {
    pub(crate) href: String,
    pub(crate) apple: bool,
    pub(crate) size: u32,
}

fn parse_attributes(tag: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let bytes = tag.as_bytes();
    let mut i = 0;
    // Пропустить имя тега.
    while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'=' && bytes[i] != b'/' {
            i += 1;
        }
        if start == i {
            break;
        }
        let name = tag[start..i].to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = String::new();
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let vstart = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                value = tag[vstart..i.min(tag.len())].to_string();
                i += 1;
            } else {
                let vstart = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                value = tag[vstart..i].to_string();
            }
        }
        out.push((name, value));
    }
    out
}

/// Значки, объявленные в HTML, лучшие первыми (около 32–64 px, растр).
pub(crate) fn parse_icon_links(html: &str) -> Vec<IconCandidate> {
    let lower = html.to_ascii_lowercase();
    let mut found: Vec<IconCandidate> = Vec::new();
    let mut from = 0;
    while let Some(pos) = lower[from..].find("<link") {
        let start = from + pos;
        let Some(end_rel) = lower[start..].find('>') else { break };
        let end = start + end_rel;
        from = end + 1;
        if end - start > 2000 {
            continue;
        }
        let attrs = parse_attributes(&html[start + 1..end]);
        let get = |name: &str| attrs.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str());
        let Some(rel) = get("rel") else { continue };
        let rel = rel.to_ascii_lowercase();
        let tokens: Vec<&str> = rel.split_whitespace().collect();
        let apple = tokens.iter().any(|t| t.starts_with("apple-touch-icon"));
        let plain = tokens.iter().any(|t| *t == "icon");
        if !apple && !plain {
            continue;
        }
        let Some(href) = get("href").map(str::trim).filter(|h| !h.is_empty()) else { continue };
        let href_lower = href.to_ascii_lowercase();
        let kind = get("type").unwrap_or("").to_ascii_lowercase();
        if kind.contains("svg") || href_lower.split(['?', '#']).next().unwrap_or("").ends_with(".svg") || href_lower.starts_with("data:") {
            continue;
        }
        let size = get("sizes")
            .map(|sizes| {
                sizes
                    .split_whitespace()
                    .filter_map(|part| part.split(['x', 'X']).next()?.parse::<u32>().ok())
                    .max()
                    .unwrap_or(0)
            })
            .unwrap_or(0);
        found.push(IconCandidate { href: href.to_string(), apple, size });
    }
    // Ближе всего к 48 px; без указанного размера считаем 48 (как браузер, у которого
    // нет подсказки). Одинаково далёкие: обычный значок раньше apple-touch.
    found.sort_by_key(|c| {
        let size = if c.size == 0 { 48 } else { c.size as i64 };
        ((size - 48).abs(), c.apple as u8)
    });
    found.dedup_by(|a, b| a.href == b.href);
    found
}

/// Тип растра по первым байтам; всё остальное (SVG, HTML-заглушка «404») — не значок.
pub(crate) fn sniff_image(bytes: &[u8]) -> Option<&'static str> {
    sniff_image_max(bytes, MAX_ICON_BYTES)
}

/// То же с другим потолком размера (обложки игр крупнее значков сайтов).
pub(crate) fn sniff_image_max(bytes: &[u8], max_bytes: usize) -> Option<&'static str> {
    if bytes.len() < MIN_ICON_BYTES || bytes.len() > max_bytes {
        return None;
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
        return Some("image/x-icon");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

// ------------------------------------------------------------
// Исходящие запросы
// ------------------------------------------------------------

async fn resolve_public(host: &str, port: u16) -> Option<std::net::SocketAddr> {
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, port)).await.ok()?.collect();
    if addrs.is_empty() || addrs.iter().any(|addr| !is_public_ip(addr.ip())) {
        return None;
    }
    Some(addrs[0])
}

pub(crate) struct Fetched {
    pub(crate) final_url: Url,
    pub(crate) body: Vec<u8>,
}

/// GET с ручными редиректами и проверкой адреса на каждом шаге. `truncate` — для HTML:
/// `<head>` в начале, хвост страницы не нужен; для значка превышение лимита — отказ.
async fn fetch_public(url: &str, limit: usize, truncate: bool) -> Option<Fetched> {
    fetch_public_with(url, limit, truncate, test_origin().is_some()).await
}

/// `relaxed` снимает проверку публичного адреса и портов — только для тестов с заглушкой
/// на loopback; вызывающий обязан передавать `true` лишь в отладочной сборке.
pub(crate) async fn fetch_public_with(url: &str, limit: usize, truncate: bool, relaxed: bool) -> Option<Fetched> {
    let mut current = Url::parse(url).ok()?;
    for _ in 0..=MAX_REDIRECTS {
        if !matches!(current.scheme(), "http" | "https") {
            return None;
        }
        let host = current.host_str()?.to_string();
        let port = current.port_or_known_default()?;
        let mut builder = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .connect_timeout(Duration::from_secs(4))
            .redirect(reqwest::redirect::Policy::none())
            // Общее имя клиента: без адреса и без названия проекта.
            .user_agent("Mozilla/5.0 (compatible; IconFetcher/1.0)");
        if !relaxed {
            if port != 80 && port != 443 {
                return None;
            }
            let addr = resolve_public(&host, port).await?;
            builder = builder.resolve(&host, addr);
        }
        let client = builder.build().ok()?;
        let mut response = client
            .get(current.clone())
            .header(header::ACCEPT, "text/html,image/*;q=0.9,*/*;q=0.5")
            .send()
            .await
            .ok()?;
        if response.status().is_redirection() {
            let location = response.headers().get(header::LOCATION)?.to_str().ok()?.to_string();
            current = current.join(&location).ok()?;
            continue;
        }
        if !response.status().is_success() {
            return None;
        }
        let mut body: Vec<u8> = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if body.len() + chunk.len() > limit {
                if !truncate {
                    return None;
                }
                let room = limit - body.len();
                body.extend_from_slice(&chunk[..room]);
                break;
            }
            body.extend_from_slice(&chunk);
        }
        return Some(Fetched { final_url: current, body });
    }
    None
}

async fn fetch_icon(url: &Url) -> Option<(String, Vec<u8>)> {
    let fetched = fetch_public(url.as_str(), MAX_ICON_BYTES, false).await?;
    let content_type = sniff_image(&fetched.body)?;
    Some((content_type.to_string(), fetched.body))
}

/// Значок хоста «как в браузере»: объявленные в странице, затем `/favicon.ico`.
async fn fetch_favicon(host: &str) -> Option<(String, Vec<u8>)> {
    let origin = test_origin().unwrap_or_else(|| format!("https://{}", host));
    let page_url = format!("{}/", origin.trim_end_matches('/'));
    let mut candidates: Vec<Url> = Vec::new();
    if let Some(page) = fetch_public(&page_url, MAX_PAGE_BYTES, true).await {
        let html = String::from_utf8_lossy(&page.body);
        for candidate in parse_icon_links(&html).into_iter().take(MAX_CANDIDATES) {
            if let Ok(resolved) = page.final_url.join(&candidate.href) {
                candidates.push(resolved);
            }
        }
    }
    if let Ok(default) = Url::parse(&format!("{}/favicon.ico", origin.trim_end_matches('/'))) {
        if !candidates.contains(&default) {
            candidates.push(default);
        }
    }
    for candidate in candidates {
        if let Some(found) = fetch_icon(&candidate).await {
            return Some(found);
        }
    }
    None
}

// ------------------------------------------------------------
// Кэш и ручка
// ------------------------------------------------------------

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

async fn cached(state: &AppState, host: &str) -> Option<(String, Vec<u8>, i64)> {
    sqlx::query_as::<_, (String, Option<Vec<u8>>, i64)>(
        "SELECT content_type, data, checked_at FROM favicon_cache WHERE host = ?",
    )
    .bind(host)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .map(|(content_type, data, checked_at)| (content_type, data.unwrap_or_default(), checked_at))
}

async fn store(state: &AppState, host: &str, found: Option<&(String, Vec<u8>)>) {
    let result = match found {
        Some((content_type, data)) => {
            sqlx::query(
                "INSERT INTO favicon_cache (host, content_type, data, checked_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(host) DO UPDATE SET content_type = excluded.content_type,
                    data = excluded.data, checked_at = excluded.checked_at",
            )
            .bind(host)
            .bind(content_type)
            .bind(data)
            .bind(now_secs())
            .execute(&state.db)
            .await
        }
        // Неудача не стирает прежний значок: протухший лучше, чем никакого.
        None => {
            sqlx::query(
                "INSERT INTO favicon_cache (host, content_type, data, checked_at) VALUES (?1, '', NULL, ?2)
                 ON CONFLICT(host) DO UPDATE SET checked_at = excluded.checked_at",
            )
            .bind(host)
            .bind(now_secs())
            .execute(&state.db)
            .await
        }
    };
    if let Err(e) = result {
        warn!("favicon: cache write failed host={} err={}", host, e);
    }
}

/// Лежит ли хост сейчас в ссылках чьего-то профиля. LIKE безопасен: имя хоста уже
/// прошло `normalize_host` (только `a-z 0-9 . -`), подстановочных знаков в нём нет.
async fn is_linked(state: &AppState, host: &str) -> bool {
    let mut sql = String::from("SELECT 1 FROM user_profiles WHERE ");
    let suffixes = ["/%", "\"%", ":%", "?%", "#%"];
    sql.push_str(&suffixes.iter().map(|_| "links LIKE ?").collect::<Vec<_>>().join(" OR "));
    sql.push_str(" LIMIT 1");
    let mut query = sqlx::query_scalar::<_, i64>(&sql);
    for suffix in suffixes {
        query = query.bind(format!("%://{}{}", host, suffix));
    }
    query.fetch_optional(&state.db).await.ok().flatten().is_some()
}

/// Значок из кэша; при надобности — освежить. `None` — значка нет.
pub(crate) async fn get_or_fetch(state: &Arc<AppState>, host: &str) -> Option<(String, Vec<u8>)> {
    let existing = cached(state, host).await;
    if let Some((content_type, data, checked_at)) = &existing {
        let age = now_secs() - checked_at;
        if !data.is_empty() && age < FRESH_SECS {
            return Some((content_type.clone(), data.clone()));
        }
        if data.is_empty() && age < NEGATIVE_SECS {
            return None;
        }
    }
    let _slot = fetch_slots().acquire().await.ok()?;
    let found = tokio::time::timeout(TOTAL_TIMEOUT, fetch_favicon(host)).await.ok().flatten();
    store(state, host, found.as_ref()).await;
    match found {
        Some(icon) => {
            info!("favicon: fetched host={} bytes={}", host, icon.1.len());
            Some(icon)
        }
        None => {
            info!("favicon: none host={} stale={}", host, existing.as_ref().map(|e| !e.1.is_empty()).unwrap_or(false));
            existing
                .filter(|(_, data, _)| !data.is_empty())
                .map(|(content_type, data, _)| (content_type, data))
        }
    }
}

/// После сохранения профиля: подтянуть значки новых ссылок заранее, пока хост
/// отвечает, — первый зритель с закрытым сайтом уже получит картинку из кэша.
pub(crate) fn warm(state: Arc<AppState>, urls: Vec<String>) {
    let mut hosts: Vec<String> = urls.iter().filter_map(|url| host_of_url(url)).collect();
    hosts.sort();
    hosts.dedup();
    if hosts.is_empty() {
        return;
    }
    tokio::spawn(async move {
        for host in hosts {
            let _ = get_or_fetch(&state, &host).await;
        }
    });
}

/// `GET /api/favicon/:host` — значок сайта из ссылки профиля, 404 если его нет.
pub(crate) async fn get_favicon(
    Path(raw_host): Path<String>,
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(viewer): AuthenticatedUser,
) -> Response {
    let Some(host) = normalize_host(&raw_host) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !crate::rate_allow(&state, format!("favicon:{}", viewer.to_lowercase()), REQUESTS_PER_MINUTE) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    if !is_linked(&state, &host).await {
        return StatusCode::NOT_FOUND.into_response();
    }
    match get_or_fetch(&state, &host).await {
        Some((content_type, data)) => (
            [
                (header::CONTENT_TYPE, content_type),
                // Сутки в браузере зрителя: профиль открывают часто, а значок почти не меняется.
                (header::CACHE_CONTROL, "private, max-age=86400".to_string()),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            ],
            data,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_are_validated() {
        assert_eq!(normalize_host("GitHub.com").as_deref(), Some("github.com"));
        assert_eq!(normalize_host("www.example.org.").as_deref(), Some("www.example.org"));
        for bad in ["", "localhost", "127.0.0.1", "10.0.0.1", "[::1]", "a b.com", "evil.com/path", "user@evil.com", "x.local", "foo.internal", "-a.com", "a..com", "1.2.3.4.5", "ex_ample.com", "evil.com:8080"] {
            assert!(normalize_host(bad).is_none(), "{bad} must be rejected");
        }
    }

    #[test]
    fn page_icons_are_ranked_like_a_browser() {
        let html = r#"<html><head>
            <link rel="stylesheet" href="/a.css">
            <link rel="apple-touch-icon" sizes="180x180" href="/apple.png">
            <link rel="shortcut icon" href="/favicon.ico">
            <link rel="icon" type="image/svg+xml" href="/icon.svg">
            <link rel='icon' sizes='16x16' href='/16.png'/>
            <link rel="icon" sizes="32x32" href="/32.png">
            <link rel="icon" href="data:image/png;base64,AAAA">
        </head>"#;
        let hrefs: Vec<String> = parse_icon_links(html).into_iter().map(|c| c.href).collect();
        assert_eq!(hrefs, vec!["/favicon.ico", "/32.png", "/16.png", "/apple.png"]);
    }

    #[test]
    fn only_real_rasters_pass() {
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&[0; 32]);
        assert_eq!(sniff_image(&png), Some("image/png"));
        assert_eq!(sniff_image(&[0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0]), Some("image/x-icon"));
        assert_eq!(sniff_image(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"), None);
        assert_eq!(sniff_image(b"<!doctype html><html>404 not found</html>"), None);
        assert_eq!(sniff_image(&png[..4]), None);
        assert_eq!(sniff_image(&vec![0x89; MAX_ICON_BYTES + 1]), None);
    }

    #[test]
    fn link_hosts_come_from_http_urls_only() {
        assert_eq!(host_of_url("https://t.me/zali").as_deref(), Some("t.me"));
        assert_eq!(host_of_url("http://YouTube.com/@x").as_deref(), Some("youtube.com"));
        assert!(host_of_url("javascript:alert(1)").is_none());
        assert!(host_of_url("https://127.0.0.1/x").is_none());
    }
}
