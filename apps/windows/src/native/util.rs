//! Filename/URL/data-URL sanitizers, download path helpers, and HTML meta
//! extraction for link previews.

use base64::prelude::BASE64_STANDARD;
use base64::Engine;
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) fn normalize_voice_ws_url(
    ws_base_url: Option<String>,
    api_base_url: Option<String>,
) -> String {
    if let Some(raw) = ws_base_url {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.trim_end_matches('/').to_string();
        }
    }

    if let Some(raw) = api_base_url {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            if let Some(stripped) = trimmed.strip_prefix("https://") {
                return format!("wss://{}/ws", stripped.trim_end_matches('/'));
            }
            if let Some(stripped) = trimmed.strip_prefix("http://") {
                return format!("ws://{}/ws", stripped.trim_end_matches('/'));
            }
        }
    }

    "wss://msgs.zalikus.org/ws".to_string()
}

pub(crate) fn join_api_url(base: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base.trim().trim_end_matches('/'),
        path.trim().trim_start_matches('/')
    )
}

pub(crate) fn json_string_literal(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

pub(crate) fn sanitize_file_name(name: &str, fallback_extension: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '?' | '%' | '*' | '|' | '"' | '<' | '>' => '_',
            _ => ch,
        })
        .collect();

    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return format!("attachment.{fallback_extension}");
    }
    // Windows молча отрезает хвостовые точки и пробелы, а имена устройств
    // (CON, NUL, COM1…, в т. ч. «NUL.png») уводят запись в устройство — файл
    // пропадал без ошибки. Управляющие символы недопустимы в именах вовсе.
    let cleaned: String = trimmed
        .trim_start_matches('.')
        .trim_end_matches(|c: char| c == '.' || c == ' ')
        .chars()
        .map(|ch| if ch.is_control() { '_' } else { ch })
        .collect();
    let stem = cleaned.split('.').next().unwrap_or("").trim().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());

    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "attachment".to_string()
    } else if reserved {
        format!("_{cleaned}")
    } else {
        cleaned
    }
}

pub(crate) fn decode_data_url(value: &str) -> Option<(Vec<u8>, String, String)> {
    const MAX_DATA_URL_BYTES: usize = 100 * 1024 * 1024; // 100 MB
    if value.len() > MAX_DATA_URL_BYTES {
        return None;
    }
    let value = value.trim();
    if !value.starts_with("data:") {
        return None;
    }

    let comma = value.find(',')?;
    let meta = &value[5..comma];
    let payload = &value[comma + 1..];
    let mime_type = meta
        .split(';')
        .next()
        .unwrap_or("application/octet-stream")
        .trim();
    let file_extension = match mime_type {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        _ => "bin",
    };

    if meta
        .split(';')
        .any(|part| part.trim().eq_ignore_ascii_case("base64"))
    {
        let bytes = BASE64_STANDARD.decode(payload).ok()?;
        return Some((bytes, mime_type.to_string(), file_extension.to_string()));
    }

    Some((
        payload.as_bytes().to_vec(),
        mime_type.to_string(),
        file_extension.to_string(),
    ))
}

/// Inverse of `decode_data_url`'s base64 branch — mirrors macOS's
/// `NetworkService.makeDataURL`/`WebView.makeDataURL`. Used to embed an
/// extracted attachment's bytes directly in the message payload handed to
/// the web UI, since unlike macOS's Swift unpack helpers, the shared Rust
/// core's `zali_net:unpack_message` command only returns attachment
/// metadata (name/archivePath/mimeType/kind/size) — never the bytes.
pub(crate) fn make_data_url(data: &[u8], mime_type: &str) -> String {
    let mime = if mime_type.trim().is_empty() {
        "application/octet-stream"
    } else {
        mime_type
    };
    format!("data:{};base64,{}", mime, BASE64_STANDARD.encode(data))
}

pub(crate) fn sanitize_download_name(name: &str, fallback_extension: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '?' | '%' | '*' | '|' | '"' | '<' | '>' => '_',
            _ => ch,
        })
        .collect();

    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return format!("attachment.{fallback_extension}");
    }
    // Windows молча отрезает хвостовые точки и пробелы, а имена устройств
    // (CON, NUL, COM1…, в т. ч. «NUL.png») уводят запись в устройство — файл
    // пропадал без ошибки. Управляющие символы недопустимы в именах вовсе.
    let cleaned: String = trimmed
        .trim_start_matches('.')
        .trim_end_matches(|c: char| c == '.' || c == ' ')
        .chars()
        .map(|ch| if ch.is_control() { '_' } else { ch })
        .collect();
    let stem = cleaned.split('.').next().unwrap_or("").trim().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());

    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "attachment".to_string()
    } else if reserved {
        format!("_{cleaned}")
    } else {
        cleaned
    }
}

pub(crate) fn user_downloads_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .map(|base| base.join("Downloads"))
        .unwrap_or_else(std::env::temp_dir)
}

pub(crate) fn unique_download_path(dir: &Path, filename: &str) -> PathBuf {
    let candidate = dir.join(filename);
    if !candidate.exists() {
        return candidate;
    }

    let stem = Path::new(filename)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("attachment");
    let ext = Path::new(filename)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");

    for index in 2..10_000 {
        let next_name = if ext.is_empty() {
            format!("{stem} ({index})")
        } else {
            format!("{stem} ({index}).{ext}")
        };
        let next = dir.join(next_name);
        if !next.exists() {
            return next;
        }
    }

    dir.join(filename)
}

/// Куда и как легло скачанное вложение.
pub(crate) struct SavedAttachment {
    pub(crate) path: PathBuf,
    pub(crate) name: String,
    pub(crate) folder: PathBuf,
}

/// Скачивание вложения по режиму из настроек:
/// - `"ask"` — системный диалог «Сохранить как…» (отмена → `Err("cancelled")`);
/// - `"instant"` — сразу в `folder` (пустая — «Загрузки»); папка пропала или не
///   каталог → `Err("folder_unavailable")`, страница тогда спрашивает как в `"ask"`;
/// - пусто — прежнее поведение старых страниц: молча в «Загрузки».
/// Имя всегда проходит `sanitize_download_name`, так что выйти из папки нельзя.
pub(crate) fn save_attachment(data_url: &str, filename: &str, mode: &str, folder: &str) -> Result<SavedAttachment, String> {
    let (data, _mime_type, fallback_extension) =
        decode_data_url(data_url).ok_or_else(|| "Invalid attachment data URL".to_string())?;
    if data.is_empty() {
        return Err("Attachment payload is empty".to_string());
    }
    let safe_name = sanitize_download_name(filename, &fallback_extension);
    let destination = attachment_destination(&safe_name, mode, folder)?;
    fs::write(&destination, data).map_err(|e| e.to_string())?;
    mark_downloaded_from_internet(&destination);
    Ok(saved_attachment(destination, &safe_name))
}

/// То же, что save_attachment, для файла, уже лежащего на диске (крупное вложение, которое
/// распаковано в каталог): копия без чтения в память.
pub(crate) fn save_attachment_file(source: &Path, filename: &str, mode: &str, folder: &str) -> Result<SavedAttachment, String> {
    let safe_name = sanitize_download_name(filename, "bin");
    let destination = attachment_destination(&safe_name, mode, folder)?;
    fs::copy(source, &destination).map_err(|e| e.to_string())?;
    mark_downloaded_from_internet(&destination);
    Ok(saved_attachment(destination, &safe_name))
}

fn saved_attachment(destination: PathBuf, fallback_name: &str) -> SavedAttachment {
    let name = destination
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(fallback_name)
        .to_string();
    let folder = destination.parent().map(Path::to_path_buf).unwrap_or_default();
    SavedAttachment { path: destination, name, folder }
}

/// Куда класть файл: диалог, папка режима «Сразу в папку» или «Загрузки».
fn attachment_destination(safe_name: &str, mode: &str, folder: &str) -> Result<PathBuf, String> {
    match mode {
        "ask" => {
            let start = user_downloads_dir();
            let _ = fs::create_dir_all(&start);
            match super::file_dialog::pick_save_path(safe_name, &start)? {
                Some(path) => Ok(path),
                None => Err("cancelled".to_string()),
            }
        }
        "instant" => {
            let dir = if folder.trim().is_empty() {
                let dir = user_downloads_dir();
                fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                dir
            } else {
                let dir = PathBuf::from(folder.trim());
                if !dir.is_absolute() || !dir.is_dir() {
                    return Err("folder_unavailable".to_string());
                }
                dir
            };
            let destination = unique_download_path(&dir, safe_name);
            if !destination.starts_with(&dir) {
                return Err("Path traversal detected".to_string());
            }
            Ok(destination)
        }
        _ => {
            let dir = user_downloads_dir();
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let destination = unique_download_path(&dir, safe_name);
            if !destination.starts_with(&dir) {
                return Err("Path traversal detected".to_string());
            }
            Ok(destination)
        }
    }
}

/// Mark-of-the-Web: вложение от собеседника — файл «из интернета». Без метки
/// присланный `setup.exe`/`.lnk` открывался без предупреждения SmartScreen
/// (аудит 2026-11-18). Ошибка записи потока не мешает самой загрузке.
fn mark_downloaded_from_internet(path: &std::path::Path) {
    #[cfg(windows)]
    {
        let mut stream = path.as_os_str().to_owned();
        stream.push(":Zone.Identifier");
        let _ = fs::write(std::path::PathBuf::from(stream), b"[ZoneTransfer]\r\nZoneId=3\r\n");
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// Opens `url` in the OS's configured default browser — not whichever browser
/// happens to already be running, and never inside this app's own WebView2/
/// WKWebView surface (which has no separate "browser" for a link to land in
/// at all). The http(s)-only check happens at the call site
/// (BridgeProtocolMessageType::OpenExternalUrl in native.rs); this is the
/// platform-specific "hand it to the shell" step only.
#[cfg(target_os = "windows")]
pub(crate) fn open_external_url(url: &str) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let verb = wide("open");
    let file = wide(url);
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // ShellExecuteW's return value is HINSTANCE-shaped for historical reasons;
    // > 32 means success, anything else is an SE_ERR_* failure code.
    if (result as isize) > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW failed with code {}", result as isize))
    }
}

// macOS build of this same crate is the experimental, non-primary shell (see
// CLAUDE.md) — kept working here too since it costs nothing extra.
#[cfg(target_os = "macos")]
pub(crate) fn open_external_url(url: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub(crate) fn open_external_url(url: &str) -> Result<(), String> {
    Err(format!(
        "open_external_url is not supported on this platform (url={})",
        url
    ))
}

pub(crate) fn html_search_lower(haystack: &str, needle: &str, start: usize) -> Option<usize> {
    let lower_haystack = haystack.get(start..)?.to_ascii_lowercase();
    let lower_needle = needle.to_ascii_lowercase();
    lower_haystack
        .find(&lower_needle)
        .map(|offset| start + offset)
}

pub(crate) fn extract_meta_content(html: &str, marker: &str) -> Option<String> {
    let marker_index = html_search_lower(html, marker, 0)?;
    let search_start = marker_index + marker.len();
    let content_index = html_search_lower(html, "content=", search_start)?;
    let after_content = html.get(content_index + "content=".len()..)?;
    let mut chars = after_content.chars();
    let quote = chars.next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }

    let rest = &after_content[quote.len_utf8()..];
    let end = rest.find(quote)?;
    let value = rest[..end].trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

pub(crate) fn infer_mime_and_kind(url: &str) -> (String, String) {
    let lower = url.to_ascii_lowercase();
    if lower.ends_with(".mp4") {
        return ("video/mp4".to_string(), "video".to_string());
    }
    if lower.ends_with(".webm") {
        return ("video/webm".to_string(), "video".to_string());
    }
    if lower.ends_with(".gif") {
        return ("image/gif".to_string(), "gif".to_string());
    }
    if lower.ends_with(".webp") {
        return ("image/webp".to_string(), "image".to_string());
    }
    if lower.ends_with(".png") {
        return ("image/png".to_string(), "image".to_string());
    }
    if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        return ("image/jpeg".to_string(), "image".to_string());
    }
    ("application/octet-stream".to_string(), "file".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_voice_ws_url_prefers_explicit_ws_base_url() {
        assert_eq!(
            normalize_voice_ws_url(Some(" wss://example.com/ws/ ".to_string()), None),
            "wss://example.com/ws"
        );
    }

    #[test]
    fn normalize_voice_ws_url_derives_from_https_api_base() {
        assert_eq!(
            normalize_voice_ws_url(None, Some("https://msgs.zalikus.org/".to_string())),
            "wss://msgs.zalikus.org/ws"
        );
    }

    #[test]
    fn normalize_voice_ws_url_derives_from_http_api_base() {
        assert_eq!(
            normalize_voice_ws_url(None, Some("http://localhost:3000".to_string())),
            "ws://localhost:3000/ws"
        );
    }

    #[test]
    fn normalize_voice_ws_url_falls_back_to_default_when_both_empty() {
        assert_eq!(
            normalize_voice_ws_url(Some("   ".to_string()), None),
            "wss://msgs.zalikus.org/ws"
        );
        assert_eq!(
            normalize_voice_ws_url(None, None),
            "wss://msgs.zalikus.org/ws"
        );
    }

    #[test]
    fn join_api_url_normalizes_slashes() {
        assert_eq!(
            join_api_url("https://api.example.com/", "/api/messages"),
            "https://api.example.com/api/messages"
        );
        assert_eq!(
            join_api_url("https://api.example.com", "api/messages"),
            "https://api.example.com/api/messages"
        );
    }

    #[test]
    fn sanitize_file_name_replaces_forbidden_characters() {
        assert_eq!(
            sanitize_file_name("weird/name:with*bad|chars?.txt", "bin"),
            "weird_name_with_bad_chars_.txt"
        );
    }

    #[test]
    fn sanitize_file_name_falls_back_when_empty_or_dot_only() {
        assert_eq!(sanitize_file_name("", "png"), "attachment.png");
        assert_eq!(sanitize_file_name("   ", "png"), "attachment.png");
        assert_eq!(sanitize_file_name(".", "png"), "attachment");
        assert_eq!(sanitize_file_name("..", "png"), "attachment");
    }

    #[test]
    fn sanitize_file_name_strips_leading_dots_but_keeps_rest() {
        assert_eq!(sanitize_file_name("...hidden.txt", "bin"), "hidden.txt");
    }

    #[test]
    fn decode_data_url_decodes_base64_payload() {
        let encoded = BASE64_STANDARD.encode(b"hello world");
        let data_url = format!("data:image/png;base64,{}", encoded);
        let (bytes, mime, ext) = decode_data_url(&data_url).unwrap();
        assert_eq!(bytes, b"hello world");
        assert_eq!(mime, "image/png");
        assert_eq!(ext, "png");
    }

    #[test]
    fn decode_data_url_preserves_raw_non_base64_payload() {
        let (bytes, mime, ext) = decode_data_url("data:text/plain,hello").unwrap();
        assert_eq!(bytes, b"hello");
        assert_eq!(mime, "text/plain");
        assert_eq!(ext, "bin");
    }

    #[test]
    fn decode_data_url_rejects_non_data_scheme() {
        assert!(decode_data_url("https://example.com/image.png").is_none());
    }

    #[test]
    fn decode_data_url_rejects_missing_comma() {
        assert!(decode_data_url("data:image/png;base64").is_none());
    }

    #[test]
    fn decode_data_url_rejects_invalid_base64() {
        assert!(decode_data_url("data:image/png;base64,not-valid-base64!!!").is_none());
    }

    #[test]
    fn decode_data_url_enforces_100mb_hard_cap() {
        // One byte over the cap must be rejected outright, before any parsing —
        // this is the guard against unbounded-memory attacks documented in CLAUDE.md.
        let oversized = "a".repeat(100 * 1024 * 1024 + 1);
        assert!(decode_data_url(&oversized).is_none());
    }

    #[test]
    fn unique_download_path_avoids_collisions() {
        let dir = std::env::temp_dir().join(format!(
            "zali-win-test-unique-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();

        let first = unique_download_path(&dir, "photo.png");
        assert_eq!(first, dir.join("photo.png"));
        fs::write(&first, b"x").unwrap();

        let second = unique_download_path(&dir, "photo.png");
        assert_eq!(second, dir.join("photo (2).png"));
        fs::write(&second, b"x").unwrap();

        let third = unique_download_path(&dir, "photo.png");
        assert_eq!(third, dir.join("photo (3).png"));

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn extract_meta_content_reads_double_and_single_quoted_values() {
        let html = r#"<meta property="og:title" content="Hello World">"#;
        assert_eq!(
            extract_meta_content(html, "og:title"),
            Some("Hello World".to_string())
        );

        let html_single = r#"<meta property='og:title' content='Single Quoted'>"#;
        assert_eq!(
            extract_meta_content(html_single, "og:title"),
            Some("Single Quoted".to_string())
        );
    }

    #[test]
    fn extract_meta_content_returns_none_when_marker_absent() {
        let html = r#"<meta property="og:description" content="whatever">"#;
        assert_eq!(extract_meta_content(html, "og:title"), None);
    }

    #[test]
    fn infer_mime_and_kind_covers_known_and_unknown_extensions() {
        assert_eq!(
            infer_mime_and_kind("https://x/a.MP4"),
            ("video/mp4".to_string(), "video".to_string())
        );
        assert_eq!(
            infer_mime_and_kind("https://x/a.jpeg"),
            ("image/jpeg".to_string(), "image".to_string())
        );
        assert_eq!(
            infer_mime_and_kind("https://x/a.unknown"),
            ("application/octet-stream".to_string(), "file".to_string())
        );
    }
}
