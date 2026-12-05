//! Воспроизведение крупного видео из сообщения без загрузки его строкой в веб.
//!
//! Видео больше INLINE_ATTACHMENT_MAX_BYTES в веб не едет, а карточка по нажатию раньше только
//! сохраняла файл на диск — в приложении он не играл. Здесь расшифрованный файл переносится в
//! каталог кеша, а веб получает адрес `/media/<токен>` на своём же origin (`zali.localhost`).
//! Этот путь обслуживает протокол `zali` (main.rs) и отдаёт файл диапазонами (`Range`), как
//! с сервера: `<video>` читает его по частям и перематывает без загрузки целиком.
//!
//! Токен — случайный UUID, известен только оболочке и веб-странице; путь берётся из реестра,
//! а не из адреса, поэтому обход каталогов через запрос невозможен.

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use uuid::Uuid;
use wry::http::{header, Response, StatusCode};

use crate::native::NativeState;

/// Режим запроса DOWNLOAD_MESSAGE_ATTACHMENT, при котором файл открывается в плеере, а не сохраняется.
pub(crate) const MODE: &str = "play";
/// Префикс пути на origin оболочки: `http://zali.localhost/media/<токен>`.
pub(crate) const PATH_PREFIX: &str = "media/";

/// Один отрезок ответа: 4 МиБ — браузер сам просит следующий, в память не больше этого.
const CHUNK: u64 = 4 * 1024 * 1024;
/// Сколько расшифрованных видео держать на диске; старые удаляются первыми.
const CACHE_BUDGET: u64 = 2 * 1024 * 1024 * 1024;

struct Entry {
    path: PathBuf,
    mime: String,
    size: u64,
    key: String,
}

#[derive(Default)]
struct Registry {
    by_token: HashMap<String, Entry>,
    by_key: HashMap<String, String>,
    order: VecDeque<String>,
}

fn registry() -> MutexGuard<'static, Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY
        .get_or_init(|| Mutex::new(Registry::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn cache_dir() -> PathBuf {
    NativeState::app_data_dir().join("media-cache")
}

/// Старый кеш с прошлого запуска не нужен: реестр токенов в памяти и вместе с ним пропадает.
pub(crate) fn clear_cache() {
    let _ = fs::remove_dir_all(cache_dir());
}

/// Адрес уже расшифрованного вложения (повторное нажатие не качает и не расшифровывает заново).
pub(crate) fn existing(key: &str) -> Option<(String, String)> {
    let reg = registry();
    let token = reg.by_key.get(key)?;
    let entry = reg.by_token.get(token)?;
    if !entry.path.is_file() {
        return None;
    }
    Some((format!("/{}{}", PATH_PREFIX, token), entry.mime.clone()))
}

/// Переносит расшифрованный файл в кеш и регистрирует его. Возвращает адрес относительно origin.
pub(crate) fn adopt(source: &Path, key: &str, mime: &str) -> Result<String, String> {
    let dir = cache_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать кеш видео: {e}"))?;
    let token = Uuid::new_v4().simple().to_string();
    let path = dir.join(&token);
    if fs::rename(source, &path).is_err() {
        fs::copy(source, &path).map_err(|e| format!("Не удалось подготовить видео: {e}"))?;
    }
    let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);

    let mut reg = registry();
    if let Some(previous) = reg.by_key.insert(key.to_string(), token.clone()) {
        if let Some(old) = reg.by_token.remove(&previous) {
            let _ = fs::remove_file(&old.path);
        }
        reg.order.retain(|t| t != &previous);
    }
    reg.by_token.insert(
        token.clone(),
        Entry { path, mime: mime.to_string(), size, key: key.to_string() },
    );
    reg.order.push_back(token.clone());

    // Бюджет: вытесняем самые старые, но текущее видео не трогаем.
    loop {
        let total: u64 = reg.by_token.values().map(|e| e.size).sum();
        if total <= CACHE_BUDGET || reg.order.len() <= 1 {
            break;
        }
        let Some(oldest) = reg.order.pop_front() else { break };
        if let Some(entry) = reg.by_token.remove(&oldest) {
            reg.by_key.remove(&entry.key);
            let _ = fs::remove_file(&entry.path);
        }
    }

    Ok(format!("/{}{}", PATH_PREFIX, token))
}

/// Ответ протокола на `GET /media/<токен>` с учётом заголовка `Range`.
pub(crate) fn respond(token: &str, range: Option<&str>) -> Response<Cow<'static, [u8]>> {
    if !token.bytes().all(|b| b.is_ascii_hexdigit()) || token.is_empty() {
        return status_only(StatusCode::NOT_FOUND);
    }
    let found = {
        let reg = registry();
        reg.by_token.get(token).map(|e| (e.path.clone(), e.mime.clone(), e.size))
    };
    let Some((path, mime, size)) = found else {
        return status_only(StatusCode::NOT_FOUND);
    };
    if size == 0 {
        return status_only(StatusCode::NOT_FOUND);
    }
    let (start, end) = match range {
        Some(value) => match parse_range(value, size) {
            Some(bounds) => bounds,
            None => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                    .body(Cow::Borrowed(&[][..]))
                    .unwrap_or_else(|_| Response::new(Cow::Borrowed(&[][..])));
            }
        },
        None => (0, size - 1),
    };
    let end = end.min(start + CHUNK - 1);
    let Ok(mut file) = File::open(&path) else {
        return status_only(StatusCode::NOT_FOUND);
    };
    let mut buf = vec![0u8; (end - start + 1) as usize];
    if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut buf).is_err() {
        return status_only(StatusCode::INTERNAL_SERVER_ERROR);
    }
    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, buf.len().to_string())
        .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
        .header(header::CACHE_CONTROL, "no-store")
        .body(Cow::Owned(buf))
        .unwrap_or_else(|_| Response::new(Cow::Borrowed(&[][..])))
}

fn status_only(status: StatusCode) -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store")
        .body(Cow::Borrowed(&[][..]))
        .unwrap_or_else(|_| Response::new(Cow::Borrowed(&[][..])))
}

/// Первый диапазон из `bytes=a-b`, `bytes=a-`, `bytes=-n`. Несколько диапазонов не поддерживаем.
fn parse_range(value: &str, size: u64) -> Option<(u64, u64)> {
    if size == 0 {
        return None;
    }
    let spec = value.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (from, to) = first.split_once('-')?;
    if from.is_empty() {
        let suffix: u64 = to.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let suffix = suffix.min(size);
        return Some((size - suffix, size - 1));
    }
    let start: u64 = from.parse().ok()?;
    if start >= size {
        return None;
    }
    let end = if to.is_empty() { size - 1 } else { to.parse::<u64>().ok()?.min(size - 1) };
    if end < start {
        return None;
    }
    Some((start, end))
}

#[cfg(test)]
mod tests {
    use super::parse_range;

    #[test]
    fn parses_open_closed_and_suffix_ranges() {
        assert_eq!(parse_range("bytes=0-", 100), Some((0, 99)));
        assert_eq!(parse_range("bytes=10-19", 100), Some((10, 19)));
        assert_eq!(parse_range("bytes=90-500", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-500", 100), Some((0, 99)));
    }

    #[test]
    fn rejects_unsatisfiable_and_malformed_ranges() {
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("bytes=20-10", 100), None);
        assert_eq!(parse_range("bytes=-0", 100), None);
        assert_eq!(parse_range("items=0-1", 100), None);
        assert_eq!(parse_range("bytes=0-1", 0), None);
    }
}
