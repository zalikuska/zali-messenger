//! Обложки игр для списка «Недавно играл» в профиле — с SteamGridDB, через сервер.
//!
//! Зачем сервер: ключ SteamGridDB (`STEAMGRIDDB_API_KEY`) не должен попасть в клиент и
//! публичный репозиторий; картинку незачем тянуть каждому зрителю с чужого CDN, а
//! зритель с закрытым сайтом всё равно её получит — мы отдаём из своей БД. Как и значки
//! сайтов (favicons.rs), клиент сам на чужие хосты не ходит.
//!
//! Что берётся: по названию игры автодополнение SteamGridDB (точное совпадение имени без
//! регистра, иначе подтверждённая запись, иначе первая), затем её иконки — маленькая
//! статичная картинка (`thumb`, иначе `url`). Игр без записи или без иконки просто нет:
//! клиент рисует плитку с первой буквой.
//!
//! Что защищает сервер
//!
//! 1. **Название берётся только из истории игр.** Ручка отдаёт обложку для названия,
//!    которое сейчас лежит в `user_game_history` чьего-то профиля. Произвольным поиском
//!    по SteamGridDB (и расходом его лимитов) через нас не воспользоваться.
//! 2. **Без ключа ничего не делает**: 404, в кэш не пишет.
//! 3. **Картинка — только с `*.steamgriddb.com`** (в тестах — с хоста заглушки), через тот
//!    же `fetch_public_with`: публичные адреса, ручные редиректы, потолки размера и времени.
//! 4. **Отдаётся только растр**, тип по первым байтам, `nosniff`.
//!
//! Кэш — `game_art_cache`: найденная обложка освежается раз в 30 суток, «нет обложки» —
//! раз в сутки; при сбое обновления остаётся прежняя.

use crate::{
    favicons::{fetch_public_with, sniff_image_max},
    AppState, AuthenticatedUser,
};
use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
};
use reqwest::Url;
use std::{sync::Arc, time::Duration};
use tracing::{info, warn};

pub(crate) const DEFAULT_API_BASE: &str = "https://www.steamgriddb.com/api/v2";
const MAX_NAME_CHARS: usize = 64;
const MAX_ART_BYTES: usize = 300 * 1024;
const MAX_API_BYTES: usize = 512 * 1024;
const MAX_CANDIDATES: usize = 3;
const TOTAL_TIMEOUT: Duration = Duration::from_secs(15);
const FRESH_SECS: i64 = 30 * 24 * 3600;
const NEGATIVE_SECS: i64 = 24 * 3600;
const REQUESTS_PER_MINUTE: usize = 120;
const CONCURRENT_LOOKUPS: usize = 3;

fn lookup_slots() -> &'static tokio::sync::Semaphore {
    static SLOTS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    SLOTS.get_or_init(|| tokio::sync::Semaphore::new(CONCURRENT_LOOKUPS))
}

pub(crate) async fn init_table(pool: &sqlx::SqlitePool) {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS game_art_cache (
            game_key TEXT PRIMARY KEY,
            content_type TEXT NOT NULL DEFAULT '',
            data BLOB,
            checked_at INTEGER NOT NULL
        )",
    )
    .execute(pool)
    .await
    .expect("Ошибка создания таблицы game_art_cache");
}

/// Название как ключ кэша и поисковая строка: без управляющих символов и лишних пробелов.
pub(crate) fn normalize_name(raw: &str) -> Option<String> {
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
        if out.chars().count() >= MAX_NAME_CHARS {
            break;
        }
    }
    let out = out.trim().to_string();
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

#[derive(Debug, PartialEq)]
pub(crate) struct SearchHit {
    pub(crate) id: i64,
    pub(crate) name: String,
    pub(crate) verified: bool,
}

/// Лучшая запись из ответа автодополнения: точное имя, затем подтверждённая, затем первая.
pub(crate) fn pick_game(body: &[u8], wanted: &str) -> Option<SearchHit> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let hits: Vec<SearchHit> = value["data"]
        .as_array()?
        .iter()
        .filter_map(|item| {
            Some(SearchHit {
                id: item["id"].as_i64()?,
                name: item["name"].as_str()?.to_string(),
                verified: item["verified"].as_bool().unwrap_or(false),
            })
        })
        .collect();
    let exact = hits.iter().position(|hit| hit.name.eq_ignore_ascii_case(wanted));
    let index = exact
        .or_else(|| hits.iter().position(|hit| hit.verified))
        .or(if hits.is_empty() { None } else { Some(0) })?;
    hits.into_iter().nth(index)
}

/// Адреса картинок из ответа `/icons/game/:id`: уменьшенная, если есть, иначе исходная.
pub(crate) fn icon_urls(body: &[u8]) -> Vec<String> {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else { return Vec::new() };
    value["data"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item["thumb"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .or_else(|| item["url"].as_str())
                        .map(str::to_string)
                })
                .take(MAX_CANDIDATES)
                .collect()
        })
        .unwrap_or_default()
}

/// Картинку берём только у самого SteamGridDB (или, в тестах, у заглушки по `base`).
fn art_host_allowed(url: &Url, base: &Url) -> bool {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    if host == "steamgriddb.com" || host.ends_with(".steamgriddb.com") {
        return true;
    }
    cfg!(debug_assertions) && url.host_str() == base.host_str() && url.port_or_known_default() == base.port_or_known_default()
}

async fn api_get(client: &reqwest::Client, url: Url, key: &str) -> Option<Vec<u8>> {
    let mut response = client
        .get(url)
        .header(header::AUTHORIZATION, format!("Bearer {}", key))
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        warn!("game_art: SteamGridDB answered {}", response.status());
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > MAX_API_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(body)
}

async fn fetch_art(state: &AppState, name: &str) -> Option<(String, Vec<u8>)> {
    let key = state.config.steamgriddb_key.as_deref()?;
    let base = Url::parse(&state.config.steamgriddb_base).ok()?;
    let relaxed = cfg!(debug_assertions) && state.config.steamgriddb_base != DEFAULT_API_BASE;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .connect_timeout(Duration::from_secs(4))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Mozilla/5.0 (compatible; IconFetcher/1.0)")
        .build()
        .ok()?;

    let mut search = base.clone();
    search.path_segments_mut().ok()?.pop_if_empty().extend(["search", "autocomplete", name]);
    let hit = pick_game(&api_get(&client, search, key).await?, name)?;

    let mut icons = base.clone();
    icons
        .path_segments_mut()
        .ok()?
        .pop_if_empty()
        .extend(["icons", "game", &hit.id.to_string()]);
    icons
        .query_pairs_mut()
        .append_pair("types", "static")
        .append_pair("nsfw", "false")
        .append_pair("humor", "any");
    for candidate in icon_urls(&api_get(&client, icons, key).await?) {
        let Ok(url) = Url::parse(&candidate) else { continue };
        if !art_host_allowed(&url, &base) {
            continue;
        }
        let Some(fetched) = fetch_public_with(url.as_str(), MAX_ART_BYTES, false, relaxed).await else { continue };
        if let Some(content_type) = sniff_image_max(&fetched.body, MAX_ART_BYTES) {
            // SVG и .ico для плитки не нужны: нужен обычный растр.
            if content_type != "image/x-icon" {
                return Some((content_type.to_string(), fetched.body));
            }
        }
    }
    None
}

async fn cached(state: &AppState, key: &str) -> Option<(String, Vec<u8>, i64)> {
    sqlx::query_as::<_, (String, Option<Vec<u8>>, i64)>(
        "SELECT content_type, data, checked_at FROM game_art_cache WHERE game_key = ?",
    )
    .bind(key)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .map(|(content_type, data, checked_at)| (content_type, data.unwrap_or_default(), checked_at))
}

async fn store(state: &AppState, key: &str, found: Option<&(String, Vec<u8>)>) {
    let result = match found {
        Some((content_type, data)) => {
            sqlx::query(
                "INSERT INTO game_art_cache (game_key, content_type, data, checked_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(game_key) DO UPDATE SET content_type = excluded.content_type,
                    data = excluded.data, checked_at = excluded.checked_at",
            )
            .bind(key)
            .bind(content_type)
            .bind(data)
            .bind(now_secs())
            .execute(&state.db)
            .await
        }
        // Неудача не стирает прежнюю обложку.
        None => {
            sqlx::query(
                "INSERT INTO game_art_cache (game_key, content_type, data, checked_at) VALUES (?1, '', NULL, ?2)
                 ON CONFLICT(game_key) DO UPDATE SET checked_at = excluded.checked_at",
            )
            .bind(key)
            .bind(now_secs())
            .execute(&state.db)
            .await
        }
    };
    if let Err(e) = result {
        warn!("game_art: cache write failed game={} err={}", key, e);
    }
}

async fn is_known_game(state: &AppState, name: &str) -> bool {
    sqlx::query_scalar::<_, i64>("SELECT 1 FROM user_game_history WHERE lower(game) = lower(?) LIMIT 1")
        .bind(name)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .is_some()
}

/// `GET /api/game-art/:name` — обложка игры из истории профиля, 404 если её нет.
pub(crate) async fn get_game_art(
    Path(raw_name): Path<String>,
    State(state): State<Arc<AppState>>,
    AuthenticatedUser(viewer): AuthenticatedUser,
) -> Response {
    if state.config.steamgriddb_key.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some(name) = normalize_name(&raw_name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !crate::rate_allow(&state, format!("gameart:{}", viewer.to_lowercase()), REQUESTS_PER_MINUTE) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    if !is_known_game(&state, &name).await {
        return StatusCode::NOT_FOUND.into_response();
    }
    let cache_key = name.to_lowercase();
    let existing = cached(&state, &cache_key).await;
    if let Some((content_type, data, checked_at)) = &existing {
        let age = now_secs() - checked_at;
        if !data.is_empty() && age < FRESH_SECS {
            return art_response(content_type.clone(), data.clone());
        }
        if data.is_empty() && age < NEGATIVE_SECS {
            return StatusCode::NOT_FOUND.into_response();
        }
    }
    let Ok(_slot) = lookup_slots().acquire().await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let found = tokio::time::timeout(TOTAL_TIMEOUT, fetch_art(&state, &name)).await.ok().flatten();
    store(&state, &cache_key, found.as_ref()).await;
    match found {
        Some((content_type, data)) => {
            info!("game_art: fetched game={} bytes={}", name, data.len());
            art_response(content_type, data)
        }
        None => match existing.filter(|(_, data, _)| !data.is_empty()) {
            Some((content_type, data, _)) => art_response(content_type, data),
            None => StatusCode::NOT_FOUND.into_response(),
        },
    }
}

fn art_response(content_type: String, data: Vec<u8>) -> Response {
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "private, max-age=604800".to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        data,
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_cleaned() {
        assert_eq!(normalize_name("  Dota   2 ").as_deref(), Some("Dota 2"));
        assert_eq!(normalize_name("Hades\n\t").as_deref(), Some("Hades"));
        assert!(normalize_name("   ").is_none());
        assert_eq!(normalize_name(&"я".repeat(200)).map(|n| n.chars().count()), Some(MAX_NAME_CHARS));
    }

    #[test]
    fn the_best_search_hit_wins() {
        let body = br#"{"success":true,"data":[
            {"id":1,"name":"Hades II","verified":true},
            {"id":2,"name":"Hades","verified":false},
            {"id":3,"name":"Hadestown","verified":true}]}"#;
        assert_eq!(pick_game(body, "hades").map(|h| h.id), Some(2), "exact name beats verified");
        assert_eq!(pick_game(body, "Had").map(|h| h.id), Some(1), "no exact match: first verified");
        let none_verified = br#"{"data":[{"id":7,"name":"X"},{"id":8,"name":"Y"}]}"#;
        assert_eq!(pick_game(none_verified, "z").map(|h| h.id), Some(7));
        assert!(pick_game(br#"{"data":[]}"#, "z").is_none());
        assert!(pick_game(b"not json", "z").is_none());
    }

    #[test]
    fn icon_urls_prefer_thumbs() {
        let body = br#"{"data":[
            {"url":"https://cdn2.steamgriddb.com/icon/a.png","thumb":"https://cdn2.steamgriddb.com/icon_thumb/a.png"},
            {"url":"https://cdn2.steamgriddb.com/icon/b.png"}]}"#;
        assert_eq!(
            icon_urls(body),
            vec!["https://cdn2.steamgriddb.com/icon_thumb/a.png", "https://cdn2.steamgriddb.com/icon/b.png"]
        );
        assert!(icon_urls(b"{}").is_empty());
    }

    #[test]
    fn art_comes_only_from_steamgriddb() {
        let base = Url::parse(DEFAULT_API_BASE).unwrap();
        assert!(art_host_allowed(&Url::parse("https://cdn2.steamgriddb.com/a.png").unwrap(), &base));
        assert!(art_host_allowed(&Url::parse("https://steamgriddb.com/a.png").unwrap(), &base));
        assert!(!art_host_allowed(&Url::parse("https://evil.example/a.png").unwrap(), &base));
        assert!(!art_host_allowed(&Url::parse("https://steamgriddb.com.evil.example/a.png").unwrap(), &base));
    }
}
