//! Кеш сообщений и байты его вложений на диске — зеркало macOS
//! `Services/AttachmentStore.swift` + `NetworkService.writeMessageCache` и Android `MessageCacheStore.kt`.
//!
//! Раскладка (одна на все оболочки), в `<app_data_dir>/MessageCache/`:
//! - `<ключ кеша>.json` — копия кеша сообщений веб-слоя, **только текст** (`SAVE_MESSAGE_CACHE`);
//! - `<ключ кеша>.att/<sha256>.dataurl` + `.key` — байты одного вложения (`ATTACHMENT_STORE`),
//!   ключ — тройной ключ веб-слоя `id#позиция#имя` (attachmentStorageKey без префикса аккаунта).
//!
//! Раньше Windows держал копию кеша внутри `native_config.json` (вместе с ключами и очередью
//! отправки, по копии на каждый аккаунт) и переписывал её целиком при каждом сохранении настроек,
//! а веб-слой её не обновлял вовсе: он ждал возможность `saveMessageCache`, а оболочка объявляла
//! `messageCache`. Байты вложений жили в localStorage с квотой в несколько МБ — сверх неё фото
//! не сохранялись. macOS держал байты внутри файла кеша: 221 МБ разбирались при каждом запуске.
//!
//! Все операции с диском — на одном потоке `zali-cache-io` в порядке постановки ([`enqueue`]):
//! перенос старой копии заканчивается раньше, чем страница спросит список или перезапишет файл.
//! data URL принимается и отдаётся только печатным ASCII без `"` и `\` ([`is_safe_data_url`]),
//! поэтому ответ встаёт в скрипт между кавычками без повторного кодирования мегабайт.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, OnceLock};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::NativeState;

pub(crate) const EMPTY_CACHE: &str = r#"{"chats":{},"serverChats":{}}"#;
/// Больше этого файл кеша на старте не читается: текстовый кеш до такого размера не дорастает,
/// а старый, с байтами внутри, сначала разберёт [`migrate_payloads`] на потоке кеша.
pub(crate) const INLINE_LIMIT: u64 = 16 * 1024 * 1024;

type Job = Box<dyn FnOnce() + Send + 'static>;

fn worker() -> &'static Mutex<Sender<Job>> {
    static WORKER: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
    WORKER.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Job>();
        let _ = std::thread::Builder::new()
            .name("zali-cache-io".into())
            .spawn(move || {
                for job in rx {
                    job();
                }
            });
        Mutex::new(tx)
    })
}

/// Ставит работу с диском кеша в общую очередь (один поток, порядок постановки).
pub(crate) fn enqueue(job: impl FnOnce() + Send + 'static) {
    if let Ok(tx) = worker().lock() {
        let _ = tx.send(Box::new(job));
    }
}

/// Ключ кеша аккаунта — тот же, что у macOS (`zali_message_cache_v1_<логин>`).
pub(crate) fn storage_key(user_key: &str) -> String {
    if user_key.is_empty() {
        "zali_message_cache_v1".to_string()
    } else {
        format!("zali_message_cache_v1_{}", user_key)
    }
}

fn base_dir() -> PathBuf {
    #[cfg(test)]
    if let Some(dir) = tests::BASE.get() {
        return dir.clone();
    }
    NativeState::app_data_dir().join("MessageCache")
}

fn safe_name(storage_key: &str) -> String {
    storage_key
        .chars()
        .map(|ch| if ch.is_alphanumeric() || ch == '_' || ch == '-' || ch == '.' { ch } else { '_' })
        .collect()
}

pub(crate) fn cache_file(storage_key: &str) -> PathBuf {
    base_dir().join(format!("{}.json", safe_name(storage_key)))
}

fn att_dir(storage_key: &str) -> PathBuf {
    base_dir().join(format!("{}.att", safe_name(storage_key)))
}

fn file_stem(key: &str) -> String {
    Sha256::digest(key.as_bytes()).iter().map(|b| format!("{:02x}", b)).collect()
}

/// data URL, который можно вставить в скрипт между кавычками как есть.
pub(crate) fn is_safe_data_url(value: &str) -> bool {
    value.starts_with("data:") && value.bytes().all(|b| (0x20..=0x7e).contains(&b) && b != b'"' && b != b'\\')
}

fn write_atomic(path: &PathBuf, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)
}

// ---- копия кеша ----

/// Текст кеша аккаунта для вставки в страницу. Файл больше [`INLINE_LIMIT`] (старый, с байтами)
/// не читается — его перенесёт [`migrate_payloads`].
pub(crate) fn read_message_cache(storage_key: &str) -> String {
    let path = cache_file(storage_key);
    match fs::metadata(&path) {
        Ok(meta) if meta.len() > INLINE_LIMIT => return EMPTY_CACHE.to_string(),
        Ok(_) => {}
        Err(_) => return EMPTY_CACHE.to_string(),
    }
    match fs::read_to_string(&path) {
        Ok(text) if serde_json::from_str::<Value>(&text).map(|v| v.is_object()).unwrap_or(false) => text,
        _ => EMPTY_CACHE.to_string(),
    }
}

/// Только на потоке кеша. Не-объект не пишется: пустая заглушка на месте истории — потеря данных.
pub(crate) fn write_message_cache(storage_key: &str, json: &str) -> bool {
    if !serde_json::from_str::<Value>(json).map(|v| v.is_object()).unwrap_or(false) {
        return false;
    }
    let path = cache_file(storage_key);
    if fs::read(&path).map(|old| old == json.as_bytes()).unwrap_or(false) {
        return true;
    }
    write_atomic(&path, json.as_bytes()).is_ok()
}

// ---- байты вложений ----

fn known() -> &'static Mutex<HashMap<String, HashSet<String>>> {
    static KNOWN: OnceLock<Mutex<HashMap<String, HashSet<String>>>> = OnceLock::new();
    KNOWN.get_or_init(|| Mutex::new(HashMap::new()))
}

fn list_dir(storage_key: &str) -> HashSet<String> {
    let dir = att_dir(storage_key);
    let mut found = HashSet::new();
    let Ok(entries) = fs::read_dir(&dir) else { return found };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(stem) = name.strip_suffix(".key") else { continue };
        if !dir.join(format!("{}.dataurl", stem)).exists() {
            continue;
        }
        if let Ok(key) = fs::read_to_string(entry.path()) {
            if !key.is_empty() && file_stem(&key) == stem {
                found.insert(key);
            }
        }
    }
    found
}

/// Ключи, у которых лежат байты (перечисление папки — один раз на аккаунт).
pub(crate) fn keys(storage_key: &str) -> HashSet<String> {
    let mut guard = known().lock().unwrap_or_else(|e| e.into_inner());
    guard.entry(storage_key.to_string()).or_insert_with(|| list_dir(storage_key)).clone()
}

pub(crate) fn has(storage_key: &str, key: &str) -> bool {
    if key.is_empty() {
        return false;
    }
    let mut guard = known().lock().unwrap_or_else(|e| e.into_inner());
    guard.entry(storage_key.to_string()).or_insert_with(|| list_dir(storage_key)).contains(key)
}

/// Только на потоке кеша. Байты под одним ключом не меняются: тот же размер — запись пропускается.
pub(crate) fn put(storage_key: &str, key: &str, data_url: &str) -> bool {
    if key.is_empty() || !is_safe_data_url(data_url) {
        return false;
    }
    let dir = att_dir(storage_key);
    let stem = file_stem(key);
    let payload = dir.join(format!("{}.dataurl", stem));
    if has(storage_key, key) && fs::metadata(&payload).map(|m| m.len() == data_url.len() as u64).unwrap_or(false) {
        return true;
    }
    if write_atomic(&payload, data_url.as_bytes()).is_err() {
        return false;
    }
    // Ключ — вторым: без него файл байтов при перечислении не считается.
    if write_atomic(&dir.join(format!("{}.key", stem)), key.as_bytes()).is_err() {
        return false;
    }
    let mut guard = known().lock().unwrap_or_else(|e| e.into_inner());
    guard.entry(storage_key.to_string()).or_insert_with(|| list_dir(storage_key)).insert(key.to_string());
    true
}

/// Только на потоке кеша.
pub(crate) fn get(storage_key: &str, key: &str) -> Option<String> {
    if key.is_empty() {
        return None;
    }
    let text = fs::read_to_string(att_dir(storage_key).join(format!("{}.dataurl", file_stem(key)))).ok()?;
    is_safe_data_url(&text).then_some(text)
}

/// Только на потоке кеша.
pub(crate) fn drop_keys(storage_key: &str, keys: &[String]) -> usize {
    let dir = att_dir(storage_key);
    let mut guard = known().lock().unwrap_or_else(|e| e.into_inner());
    let set = guard.entry(storage_key.to_string()).or_insert_with(|| list_dir(storage_key));
    let mut removed = 0;
    for key in keys.iter().filter(|k| !k.is_empty()) {
        let stem = file_stem(key);
        let _ = fs::remove_file(dir.join(format!("{}.key", stem)));
        let _ = fs::remove_file(dir.join(format!("{}.dataurl", stem)));
        if set.remove(key) {
            removed += 1;
        }
    }
    removed
}

/// CLEAR_LOCAL_DATA: вся папка кеша и память о ключах. Только на потоке кеша.
pub(crate) fn clear_all() {
    let _ = fs::remove_dir_all(base_dir());
    known().lock().unwrap_or_else(|e| e.into_inner()).clear();
}

/// Байты вложений из файла кеша — в хранилище, в файле остаётся текст. `None` — переносить нечего.
/// Ключ — как у веб-слоя: `id` сообщения (или `clientId`), позиция, имя.
pub(crate) fn extract_payloads(data: &[u8], storage_key: &str) -> Option<(String, usize, usize)> {
    let has_payload = |needle: &[u8]| data.windows(needle.len()).any(|w| w == needle);
    if !has_payload(br#""dataUrl":"data:"#) && !has_payload(br#""data_url":"data:"#) {
        return None;
    }
    let mut root: Value = serde_json::from_slice(data).ok()?;
    if !root.is_object() {
        return None;
    }
    let (mut moved, mut dropped) = (0usize, 0usize);
    for store in ["chats", "serverChats"] {
        let Some(chats) = root.get_mut(store).and_then(Value::as_object_mut) else { continue };
        for messages in chats.values_mut() {
            let Some(messages) = messages.as_array_mut() else { continue };
            for message in messages.iter_mut() {
                let id = message
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .or_else(|| message.get("clientId").and_then(Value::as_str))
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let Some(attachments) = message.get_mut("attachments").and_then(Value::as_array_mut) else { continue };
                for (index, attachment) in attachments.iter_mut().enumerate() {
                    let Some(att) = attachment.as_object_mut() else { continue };
                    let name = att.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                    for field in ["dataUrl", "data_url"] {
                        let Some(payload) = att.get(field).and_then(Value::as_str) else { continue };
                        if !payload.starts_with("data:") {
                            continue;
                        }
                        if !id.is_empty() && put(storage_key, &format!("{}#{}#{}", id, index, name), payload) {
                            moved += 1;
                        } else {
                            dropped += 1;
                        }
                        att.insert(field.to_string(), Value::String(String::new()));
                    }
                }
            }
        }
    }
    Some((root.to_string(), moved, dropped))
}

/// Перенос байтов из файла кеша аккаунта (только на потоке кеша). Файл без байтов — один поиск
/// подстроки, без разбора.
pub(crate) fn migrate_payloads(storage_key: &str) -> Option<String> {
    let path = cache_file(storage_key);
    let data = fs::read(&path).ok()?;
    let (lite, moved, dropped) = extract_payloads(&data, storage_key)?;
    write_atomic(&path, lite.as_bytes()).ok()?;
    super::trace(format!(
        "messageCache payloads moved={} dropped={} before={} after={}",
        moved,
        dropped,
        data.len(),
        lite.len()
    ));
    Some(lite)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Тесты пишут во временную папку, не в данные приложения (на macOS их делит Swift-клиент).
    pub(super) static BASE: OnceLock<PathBuf> = OnceLock::new();

    fn temp_base() {
        BASE.get_or_init(|| {
            let dir = std::env::temp_dir().join(format!("zali-att-test-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            dir
        });
    }

    #[test]
    fn old_cache_payloads_move_out_and_come_back() {
        temp_base();
        let key = "zali_message_cache_v1_roundtrip";
        let photo = "data:image/png;base64,QUJDRA==";
        let cache = format!(
            r#"{{"chats":{{"amy":[{{"id":"m1","text":"hi","attachments":[{{"name":"a.png","dataUrl":"{photo}"}}]}},{{"clientId":"c2","attachments":[{{"name":"b","data_url":"{photo}"}}]}}]}},"serverChats":{{}}}}"#
        );
        fs::create_dir_all(base_dir()).unwrap();
        fs::write(cache_file(key), &cache).unwrap();
        let lite = migrate_payloads(key).expect("payloads moved");
        assert!(!lite.contains("base64"), "{lite}");
        assert_eq!(read_message_cache(key), lite);
        assert_eq!(get(key, "m1#0#a.png").as_deref(), Some(photo));
        assert_eq!(get(key, "c2#0#b").as_deref(), Some(photo));
        // Ключи переживают «перезапуск» (память о ключах сброшена — перечисление папки).
        known().lock().unwrap().clear();
        assert!(keys(key).contains("m1#0#a.png"));
        // Второй проход ничего не трогает: байтов в файле уже нет.
        assert!(migrate_payloads(key).is_none());
        assert_eq!(drop_keys(key, &["m1#0#a.png".to_string()]), 1);
        assert!(get(key, "m1#0#a.png").is_none());
        assert!(!put(key, "x", "data:a\",alert(1)//"));
        assert!(!write_message_cache(key, "[]"));
    }

    #[test]
    fn data_url_safety() {
        assert!(is_safe_data_url("data:image/png;base64,QUJD"));
        assert!(!is_safe_data_url("data:a\",alert(1)//"));
        assert!(!is_safe_data_url("data:a\\u0022"));
        assert!(!is_safe_data_url("blob:x"));
        assert!(!is_safe_data_url("data:text/plain,привет"));
    }

    #[test]
    fn storage_key_matches_macos() {
        assert_eq!(storage_key("bob"), "zali_message_cache_v1_bob");
        assert_eq!(safe_name("a/b:c"), "a_b_c");
    }
}
