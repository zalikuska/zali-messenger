//! In-flight send dedup, decrypted-message LRU-ish cache, and conversation
//! key-scope candidate derivation.

use serde_json::Value;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};

pub(crate) fn in_flight_send_client_ids() -> &'static Mutex<HashSet<String>> {
    static IDS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    IDS.get_or_init(|| Mutex::new(HashSet::new()))
}

// Successfully decrypted message payloads ({sender, text, attachments}) keyed by
// message id — the Rust-shell mirror of the Swift client's decryptedMessageCache.
// Message archives are immutable once stored, so a hit is always valid. Without
// this, EVERY history refresh (open chat, key event, reconnect catch-up across all
// contacts) re-downloaded every archive and re-ran PBKDF2 (210k iterations, ~100ms
// CPU) per message; volatile fields (reactions, timestamps) are merged from the
// fresh server record on each pass, so they stay live despite the cache.
//
// Ограничение — общий бюджет в байтах с вытеснением самых старых записей, а не
// потолок одной записи. Раньше записи больше 1 МБ (вложения едут внутри как
// data:-URL, то есть любое фото/видео крупнее ~750 КБ) не кешировались вовсе:
// такие сообщения скачивались и расшифровывались (PBKDF2 210k) заново на каждом
// обновлении истории — на каждом переключении чата. Зеркало macOS
// (WebView.swift, decryptedCacheMaxTotalBytes) и Android (NativeBridge.kt).
pub(crate) struct DecryptedMessageCache {
    entries: HashMap<String, (Value, usize)>,
    order: std::collections::VecDeque<String>,
    bytes: usize,
}

impl DecryptedMessageCache {
    pub(crate) fn get(&self, id: &str) -> Option<&Value> {
        self.entries.get(id).map(|(value, _)| value)
    }

    pub(crate) fn remove(&mut self, id: &str) {
        if let Some((_, size)) = self.entries.remove(id) {
            self.bytes = self.bytes.saturating_sub(size);
            self.order.retain(|key| key != id);
        }
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.bytes = 0;
    }

    fn insert(&mut self, id: String, value: Value, size: usize) {
        self.remove(&id);
        while !self.order.is_empty()
            && (self.entries.len() >= DECRYPTED_CACHE_MAX_ENTRIES
                || self.bytes + size > DECRYPTED_CACHE_MAX_TOTAL_BYTES)
        {
            if let Some(oldest) = self.order.pop_front() {
                if let Some((_, old_size)) = self.entries.remove(&oldest) {
                    self.bytes = self.bytes.saturating_sub(old_size);
                }
            }
        }
        self.bytes += size;
        self.order.push_back(id.clone());
        self.entries.insert(id, (value, size));
    }
}

pub(crate) fn decrypted_message_cache() -> &'static Mutex<DecryptedMessageCache> {
    static CACHE: OnceLock<Mutex<DecryptedMessageCache>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(DecryptedMessageCache {
            entries: HashMap::new(),
            order: std::collections::VecDeque::new(),
            bytes: 0,
        })
    })
}

pub(crate) const DECRYPTED_CACHE_MAX_ENTRIES: usize = 2048;
/// Потолок одной записи — больше любого сообщения (100 МиБ файлов × 4/3 base64):
/// он отсекает только мусор, а не обычные вложения.
pub(crate) const DECRYPTED_CACHE_MAX_ENTRY_BYTES: usize = 160 * 1024 * 1024;
/// Общий бюджет кеша: при переполнении вытесняются самые старые записи.
pub(crate) const DECRYPTED_CACHE_MAX_TOTAL_BYTES: usize = 384 * 1024 * 1024;
/// Ceiling on the keys tried against one archive — see the fallback loop in
/// `candidate_message_keys`. Kept identical to the macOS shell's
/// `Coordinator.maxDecryptCandidates`.
pub(crate) const MAX_DECRYPT_CANDIDATES: usize = 12;

/// Очередь на расшифровку одного сообщения (`process_history_record`): пока одна
/// задача качает и открывает архив, вторая с тем же id ждёт и потом читает кеш.
/// Запись в карте живёт, только пока кто-то держит или ждёт очередь.
fn message_decrypt_turns() -> &'static Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>> {
    static TURNS: OnceLock<Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    TURNS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) struct MessageDecryptTurn {
    id: String,
    gate: std::sync::Arc<tokio::sync::Mutex<()>>,
    _guard: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl MessageDecryptTurn {
    pub(crate) async fn acquire(message_id: &str) -> Self {
        let id = message_id.trim().to_string();
        let gate = {
            let mut turns = message_decrypt_turns().lock().unwrap_or_else(|e| e.into_inner());
            turns
                .entry(id.clone())
                .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        let guard = gate.clone().lock_owned().await;
        Self { id, gate, _guard: Some(guard) }
    }
}

impl Drop for MessageDecryptTurn {
    fn drop(&mut self) {
        // Сначала отпускаем саму очередь, потом убираем запись, если больше никто
        // её не держит и не ждёт (карта + мы = 2 ссылки).
        self._guard.take();
        let mut turns = message_decrypt_turns().lock().unwrap_or_else(|e| e.into_inner());
        if std::sync::Arc::strong_count(&self.gate) <= 2 {
            if let Some(current) = turns.get(&self.id) {
                if std::sync::Arc::ptr_eq(current, &self.gate) {
                    turns.remove(&self.id);
                }
            }
        }
    }
}

pub(crate) fn cache_decrypted_message(message_id: &str, entry: &Value) {
    let id = message_id.trim();
    if id.is_empty() {
        return;
    }
    // Attachments arrive as inline data URLs; the total byte budget (with eviction of
    // the oldest entries) keeps the cache a CPU shield, not a memory sink.
    let size = entry.to_string().len();
    if size > DECRYPTED_CACHE_MAX_ENTRY_BYTES {
        return;
    }
    if let Ok(mut cache) = decrypted_message_cache().lock() {
        cache.insert(id.to_string(), entry.clone(), size);
    }
}

/// Message ids that could NOT be opened, against the key material that failed.
///
/// Mirror of the positive cache above, and needed for the same reason: a wrong
/// candidate key costs two PBKDF2-SHA256 passes at 210 000 iterations (the archive
/// session key, then the body), so a screenful of unreadable history re-ran
/// thousands of derivations on every history refresh — and a refresh fires on every
/// `key_envelope_available` push, which is precisely what happens while a
/// conversation is unreadable.
///
/// The self-repair is preserved by keying on a fingerprint of the whole key set:
/// any new key material moves it, every entry goes stale at once, and the retry
/// happens on the very next pass.
pub(crate) fn failed_decrypt_cache() -> &'static Mutex<HashMap<String, u64>> {
    static CACHE: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn decrypt_known_to_fail(message_id: &str, fingerprint: u64) -> bool {
    failed_decrypt_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(message_id).copied())
        .map(|seen| seen == fingerprint)
        .unwrap_or(false)
}

pub(crate) fn remember_decrypt_failure(message_id: &str, fingerprint: u64) {
    let id = message_id.trim();
    if id.is_empty() {
        return;
    }
    if let Ok(mut cache) = failed_decrypt_cache().lock() {
        if cache.len() >= DECRYPTED_CACHE_MAX_ENTRIES {
            cache.clear();
        }
        cache.insert(id.to_string(), fingerprint);
    }
}

/// Drops one message from the decrypt cache.
///
/// Needed because an edit replaces the archive an entry was decrypted from: the
/// id stays the same while its contents do not, which is the one case this cache
/// cannot detect on its own. Mirrors macOS `Coordinator.forgetDecryptedMessage`.
pub(crate) fn forget_decrypted_message(message_id: &str) {
    let id = message_id.trim();
    if id.is_empty() {
        return;
    }
    if let Ok(mut cache) = decrypted_message_cache().lock() {
        cache.remove(id);
    }
    // The archive behind this id was replaced, so an earlier "no key opens it"
    // verdict was about different bytes and must not survive.
    if let Ok(mut cache) = failed_decrypt_cache().lock() {
        cache.remove(id);
    }
}

/// Drops every decryption verdict, positive and negative.
///
/// Called from CLEAR_LOCAL_DATA. Both caches are process-global while everything
/// else that reset clears is per-account state, so without this they were the one
/// thing that survived a "wipe local data" — including, now, "no key of ours opens
/// this message", a verdict about key material the reset just deleted.
pub(crate) fn clear_decrypted_message_caches() {
    if let Ok(mut cache) = decrypted_message_cache().lock() {
        cache.clear();
    }
    if let Ok(mut cache) = failed_decrypt_cache().lock() {
        cache.clear();
    }
    // Кэш снова холодный — следующая загрузка каждого разговора опять просит
    // архивы прямо в ответе истории.
    if let Ok(mut taken) = history_inline_taken().lock() {
        taken.clear();
    }
}

/// Разговоры, историю которых в этом запуске уже просили с вложенными архивами
/// (`inlineArchives=true`, server/src/messages.rs). Кэш расшифрованных живёт в
/// памяти, поэтому именно первая загрузка разговора после запуска стоила бы
/// отдельного GET /api/download/:id на каждую строку; дальше почти всё берётся из
/// кэша, и вложенные байты гонялись бы впустую. Зеркало Swift-клиента
/// (WebView.swift, takeHistoryInlineArchives) и веба.
fn history_inline_taken() -> &'static Mutex<HashSet<String>> {
    static TAKEN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    TAKEN.get_or_init(|| Mutex::new(HashSet::new()))
}

/// true — эта загрузка должна попросить архивы в ответе (первая для `scope`).
pub(crate) fn take_history_inline_archives(scope: &str) -> bool {
    history_inline_taken()
        .lock()
        .map(|mut taken| taken.insert(scope.to_string()))
        .unwrap_or(false)
}

/// Хоть одна из строк этой загрузки не расшифровалась (ключ придёт позже)?
/// Тогда право на архивы в ответе возвращается: иначе ровно та загрузка, что их
/// откроет, пойдёт по GET /api/download/:id на строку.
pub(crate) fn any_decrypt_failed(message_ids: &[String]) -> bool {
    failed_decrypt_cache()
        .lock()
        .map(|cache| message_ids.iter().any(|id| cache.contains_key(id.trim())))
        .unwrap_or(false)
}

/// Неудачная загрузка отдаёт право обратно — следующая попросит архивы снова.
pub(crate) fn release_history_inline_archives(scope: &str, taken: bool) {
    if !taken {
        return;
    }
    if let Ok(mut set) = history_inline_taken().lock() {
        set.remove(scope);
    }
}

pub(crate) fn cached_decrypted_message(message_id: &str) -> Option<Value> {
    decrypted_message_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(message_id.trim()).cloned())
}

/// Cached entry for `message_id`, but only if it was decrypted from `archive`.
///
/// An edit replaces the archive behind an id. When this device misses the live
/// `message_edited` frame (socket down, app suspended), `forget_decrypted_message`
/// never runs, and the history refresh that does bring the new `filename` would
/// otherwise get the pre-edit text back from this cache — the device shows the old
/// version until restart while the others show the new one. Entries remember the
/// archive name they came from (`"archive"`), so a different one is a miss.
/// Mirrors macOS `renderHistoryRecordOnce` and Android `cachedDecryptedMessage`.
pub(crate) fn cached_decrypted_message_for(message_id: &str, archive: &str) -> Option<Value> {
    let cached = cached_decrypted_message(message_id)?;
    let stored = cached.get("archive").and_then(Value::as_str).unwrap_or("");
    let archive = archive.trim();
    if !archive.is_empty() && !stored.is_empty() && stored != archive {
        forget_decrypted_message(message_id);
        return None;
    }
    Some(cached)
}

pub(crate) fn clear_in_flight_send_client_id(client_id: &str) {
    let id = client_id.trim();
    if id.is_empty() {
        return;
    }
    if let Ok(mut ids) = in_flight_send_client_ids().lock() {
        ids.remove(id);
    }
}

/// Mirror of `conversationScopeKey`/`canonicalConversationScope` in
/// `web/src/interface.js` (and of `ZaliCore.dmConversationScope` in the Swift
/// client) — these scope strings index the very same conversation-key map the web
/// layer writes, so all three must agree character for character.
///
/// Participants are lowercased: they arrive here from a message record, in whatever
/// casing the server stores, while the web layer may have filed the key under a
/// scope built from a contact entry. One differing character used to make the scope
/// lookup miss silently, leaving decryption to brute-force every known key. Sorting
/// happens on the lowercased values rather than after sorting the original spelling,
/// since `Zulu` sorts before `test` but `zulu` sorts after it — otherwise the
/// participant order would itself depend on casing.
pub(crate) fn dm_conversation_scope(a: &str, b: &str) -> Option<String> {
    let first = a.trim().to_lowercase();
    let second = b.trim().to_lowercase();
    if first.is_empty() || second.is_empty() {
        return None;
    }
    let mut names = [first, second];
    names.sort();
    Some(format!("dm:{}:{}", names[0], names[1]))
}

pub(crate) fn server_conversation_scope(server_id: &str, channel_id: &str) -> Option<String> {
    let server_id = server_id.trim();
    let channel_id = channel_id.trim();
    if server_id.is_empty() || channel_id.is_empty() {
        return None;
    }
    Some(format!("server:{}:{}", server_id, channel_id))
}

pub(crate) fn push_candidate_key(keys: &mut Vec<String>, key: impl Into<String>) {
    let key = key.into();
    let trimmed = key.trim();
    if trimmed.is_empty() || keys.iter().any(|existing| existing == trimmed) {
        return;
    }
    keys.push(trimmed.to_string());
}

pub(crate) fn candidate_message_keys(
    current_key: &str,
    conversation_keys: &HashMap<String, String>,
    current_username: &str,
    record: &Value,
    server_id: Option<&str>,
    channel_id: Option<&str>,
) -> Vec<String> {
    let mut keys = Vec::new();
    // The scope this message belongs to; its key — and the `alt:` keys this device
    // holds for the SAME scope — are the only candidates that can realistically work.
    let own_scope: Option<String> = if let (Some(server_id), Some(channel_id)) = (server_id, channel_id) {
        server_conversation_scope(server_id, channel_id)
    } else {
        let sender = record.get("sender").and_then(Value::as_str).unwrap_or("");
        let receiver = record.get("receiver").and_then(Value::as_str).unwrap_or("");
        // Case-insensitive: usernames differ from the login the user typed only in
        // casing, and a case-sensitive test turned the OTHER side into «me» and
        // produced the scope `dm:me:me`.
        let peer = if sender.trim().to_lowercase() == current_username.trim().to_lowercase() {
            receiver
        } else {
            sender
        };
        dm_conversation_scope(current_username, peer)
    };
    if let Some(scope) = &own_scope {
        if let Some(key) = conversation_keys.get(scope) {
            push_candidate_key(&mut keys, key.clone());
        }
    }
    if keys.is_empty() {
        push_candidate_key(&mut keys, current_key);
    }
    // This conversation's own older keys, BEFORE the generic tail. The tail walks the
    // whole map in sorted order under a cap of MAX_DECRYPT_CANDIDATES, and `alt:`
    // entries sort ahead of `dm:`/`server:` ones — so on a device with a long key
    // history the first slots were taken by the `alt:` keys of conversations whose
    // names come earlier in the alphabet, and the key a message was actually written
    // under never got tried («зашифровано другим ключом» with the key on the device).
    if let Some(scope) = &own_scope {
        let prefix = format!("alt:{}:", scope);
        let mut own_alts: Vec<&String> = conversation_keys
            .keys()
            .filter(|name| name.starts_with(&prefix))
            .collect();
        own_alts.sort();
        for name in own_alts {
            push_candidate_key(&mut keys, conversation_keys[name].clone());
        }
    }
    // Last-resort fallback: try every other known conversation key too. Mirrors the macOS
    // client (WebView.swift renderHistoryRecord) — a message whose scope→key mapping is
    // stale or missing may still decrypt under a key filed under a different scope, so the
    // scoped candidate above is tried first but not treated as the only option.
    //
    // Bounded, because the cost is charged per message: every candidate that does not
    // fit costs two PBKDF2-SHA256 passes at 210 000 iterations, and `alt:` keys
    // accumulate for the life of a conversation with nothing pruning them. The scoped
    // candidates above are the ones that can realistically work; this tail is a
    // heuristic for mis-scoped material and does not deserve an unbounded budget.
    //
    // Walked in sorted scope order, not `HashMap::values()`. Once the tail is capped,
    // an unordered iteration would make the *contents* of the candidate list vary
    // between calls for the same message — decryption would succeed or fail depending
    // on which twelve keys the map happened to yield, and the "we already tried this
    // key set" fingerprint below would never match twice.
    let mut scopes: Vec<&String> = conversation_keys.keys().collect();
    scopes.sort();
    for scope in scopes {
        if keys.len() >= MAX_DECRYPT_CANDIDATES {
            break;
        }
        push_candidate_key(&mut keys, conversation_keys[scope].clone());
    }
    keys
}

/// Identity of the exact candidate list a message was tried against. Used by the
/// negative decrypt cache: same list, same outcome, so there is nothing to redo.
pub(crate) fn candidate_keys_fingerprint(keys: &[String]) -> u64 {
    let mut hasher = DefaultHasher::new();
    keys.len().hash(&mut hasher);
    for key in keys {
        key.hash(&mut hasher);
    }
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dm_conversation_scope_is_order_independent() {
        assert_eq!(
            dm_conversation_scope("alice", "bob"),
            dm_conversation_scope("bob", "alice")
        );
        assert_eq!(
            dm_conversation_scope("alice", "bob"),
            Some("dm:alice:bob".to_string())
        );
    }

    /// The two sides of a conversation reach this with different spellings — the
    /// server's stored casing on one, a contact entry's on the other — and both must
    /// land on the scope the web layer filed the key under.
    #[test]
    fn dm_conversation_scope_is_case_independent() {
        assert_eq!(
            dm_conversation_scope("Alice", "BOB"),
            Some("dm:alice:bob".to_string())
        );
        assert_eq!(
            dm_conversation_scope("Pivovarca", "zalikus"),
            dm_conversation_scope("pivovarca", "zalikus")
        );
        // Participant order must not flip with casing: `Zulu` sorts before `test`
        // by byte, `zulu` sorts after it.
        assert_eq!(
            dm_conversation_scope("Zulu", "test"),
            Some("dm:test:zulu".to_string())
        );
    }

    #[test]
    fn dm_conversation_scope_rejects_empty_participant() {
        assert_eq!(dm_conversation_scope("", "bob"), None);
        assert_eq!(dm_conversation_scope("alice", "  "), None);
    }

    #[test]
    fn server_conversation_scope_formats_and_rejects_empty() {
        assert_eq!(
            server_conversation_scope("srv1", "chan1"),
            Some("server:srv1:chan1".to_string())
        );
        assert_eq!(server_conversation_scope("", "chan1"), None);
    }

    #[test]
    fn push_candidate_key_dedups_and_trims_and_skips_empty() {
        let mut keys = Vec::new();
        push_candidate_key(&mut keys, " key-a ");
        push_candidate_key(&mut keys, "key-a");
        push_candidate_key(&mut keys, "   ");
        push_candidate_key(&mut keys, "key-b");
        assert_eq!(keys, vec!["key-a".to_string(), "key-b".to_string()]);
    }

    #[test]
    fn candidate_message_keys_prefers_dm_scoped_key_over_current_key() {
        let mut conversation_keys = HashMap::new();
        conversation_keys.insert("dm:alice:bob".to_string(), "scoped-key".to_string());
        let record = serde_json::json!({ "sender": "bob", "receiver": "alice" });

        let keys = candidate_message_keys(
            "current-key",
            &conversation_keys,
            "alice",
            &record,
            None,
            None,
        );
        assert_eq!(keys[0], "scoped-key");
    }

    /// A device with a long key history: `alt:` entries of earlier-sorted conversations
    /// must not push this conversation's own older key out of the capped candidate list.
    #[test]
    fn candidate_message_keys_tries_own_scope_alts_before_other_conversations() {
        let mut conversation_keys = HashMap::new();
        conversation_keys.insert("dm:pivovarca:zalikus".to_string(), "active".to_string());
        conversation_keys.insert(
            "alt:dm:pivovarca:zalikus:old-own".to_string(),
            "old-own".to_string(),
        );
        for peer in ["amidaland", "griboed", "igorek", "kleywo", "6742", "abc"] {
            for i in 0..3 {
                conversation_keys.insert(
                    format!("alt:dm:{}:zalikus:old{}", peer, i),
                    format!("other-{}-{}", peer, i),
                );
            }
        }
        let record = serde_json::json!({ "sender": "Pivovarca", "receiver": "zalikus" });
        let keys = candidate_message_keys("current", &conversation_keys, "zalikus", &record, None, None);
        assert_eq!(keys[0], "active");
        assert_eq!(keys[1], "old-own");
        assert!(keys.len() <= MAX_DECRYPT_CANDIDATES);
    }

    #[test]
    fn candidate_message_keys_finds_server_channel_alts() {
        let mut conversation_keys = HashMap::new();
        conversation_keys.insert("server:s1:s1-general".to_string(), "derived".to_string());
        conversation_keys.insert(
            "alt:server:s1:s1-general:random".to_string(),
            "random".to_string(),
        );
        for i in 0..20 {
            conversation_keys.insert(format!("alt:dm:a{}:b:k", i), format!("noise-{}", i));
        }
        let record = serde_json::json!({ "sender": "x", "receiver": "s1-general" });
        let keys = candidate_message_keys(
            "current", &conversation_keys, "zalikus", &record, Some("s1"), Some("s1-general"),
        );
        assert_eq!(&keys[..2], &["derived".to_string(), "random".to_string()]);
    }

    /// The login casing may differ from the server's; the peer must still be the
    /// other participant, not «me» again.
    #[test]
    fn candidate_message_keys_peer_detection_ignores_username_case() {
        let mut conversation_keys = HashMap::new();
        conversation_keys.insert("dm:bob:zalikus".to_string(), "scoped".to_string());
        let record = serde_json::json!({ "sender": "zalikus", "receiver": "Bob" });
        let keys = candidate_message_keys("cur", &conversation_keys, "Zalikus", &record, None, None);
        assert_eq!(keys[0], "scoped");
    }

    #[test]
    fn candidate_message_keys_falls_back_to_current_key_when_no_scope_match() {
        let conversation_keys = HashMap::new();
        let record = serde_json::json!({ "sender": "bob", "receiver": "alice" });

        let keys = candidate_message_keys(
            "current-key",
            &conversation_keys,
            "alice",
            &record,
            None,
            None,
        );
        assert_eq!(keys, vec!["current-key".to_string()]);
    }

    #[test]
    fn candidate_message_keys_uses_server_channel_scope_when_provided() {
        let mut conversation_keys = HashMap::new();
        conversation_keys.insert("server:srv1:chan1".to_string(), "channel-key".to_string());
        let record = serde_json::json!({});

        let keys = candidate_message_keys(
            "current-key",
            &conversation_keys,
            "alice",
            &record,
            Some("srv1"),
            Some("chan1"),
        );
        assert_eq!(keys[0], "channel-key");
    }

    #[test]
    fn candidate_message_keys_includes_other_scopes_as_last_resort() {
        let mut conversation_keys = HashMap::new();
        conversation_keys.insert("dm:alice:bob".to_string(), "matched-key".to_string());
        conversation_keys.insert("dm:alice:carol".to_string(), "other-key".to_string());
        let record = serde_json::json!({ "sender": "bob", "receiver": "alice" });

        let keys = candidate_message_keys(
            "current-key",
            &conversation_keys,
            "alice",
            &record,
            None,
            None,
        );
        assert_eq!(keys[0], "matched-key");
        assert!(keys.contains(&"other-key".to_string()));
        // No duplicates even though matched-key would otherwise reappear via the
        // "every other known conversation key" fallback loop.
        assert_eq!(keys.iter().filter(|k| *k == "matched-key").count(), 1);
    }

    #[test]
    fn decrypted_message_cache_round_trips_and_skips_oversized_entries() {
        let big = Value::String("x".repeat(DECRYPTED_CACHE_MAX_ENTRY_BYTES + 1));
        cache_decrypted_message("oversized-id", &big);
        assert!(cached_decrypted_message("oversized-id").is_none());

        let small = serde_json::json!({ "sender": "alice", "text": "hi" });
        cache_decrypted_message("small-id", &small);
        assert_eq!(cached_decrypted_message("small-id"), Some(small));
    }

    // Сообщение с фото в несколько МБ обязано кешироваться: раньше потолок 1 МБ
    // на запись отправлял такие на повторную расшифровку при каждом обновлении истории.
    #[test]
    fn decrypted_message_cache_keeps_multi_megabyte_attachments() {
        let photo = serde_json::json!({
            "sender": "alice",
            "attachments": [{ "dataUrl": format!("data:image/jpeg;base64,{}", "A".repeat(4 * 1024 * 1024)) }],
        });
        cache_decrypted_message("photo-id", &photo);
        assert!(cached_decrypted_message("photo-id").is_some());
    }

    #[test]
    fn decrypt_turn_serialises_same_message_and_cleans_up() {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        rt.block_on(async {
            let active = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let peak = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let mut tasks = Vec::new();
            for _ in 0..4 {
                let active = active.clone();
                let peak = peak.clone();
                tasks.push(tokio::spawn(async move {
                    let _turn = MessageDecryptTurn::acquire("same-msg").await;
                    let now = active.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                    peak.fetch_max(now, std::sync::atomic::Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                }));
            }
            for task in tasks {
                task.await.unwrap();
            }
            assert_eq!(peak.load(std::sync::atomic::Ordering::SeqCst), 1, "one decrypt per message at a time");
            // A different id is not blocked by an outstanding turn.
            let _a = MessageDecryptTurn::acquire("msg-a").await;
            let _b = tokio::time::timeout(std::time::Duration::from_millis(200), MessageDecryptTurn::acquire("msg-b"))
                .await
                .expect("other message not blocked");
        });
        assert!(!message_decrypt_turns().lock().unwrap().contains_key("same-msg"), "entry removed");
    }

    #[test]
    fn decrypted_message_cache_evicts_oldest_over_byte_budget() {
        let mut cache = DecryptedMessageCache {
            entries: HashMap::new(),
            order: std::collections::VecDeque::new(),
            bytes: 0,
        };
        let chunk = DECRYPTED_CACHE_MAX_TOTAL_BYTES / 3;
        for id in ["a", "b", "c", "d"] {
            cache.insert(id.to_string(), Value::Null, chunk);
        }
        assert!(cache.get("a").is_none(), "oldest entry evicted");
        assert!(cache.get("d").is_some());
        assert!(cache.bytes <= DECRYPTED_CACHE_MAX_TOTAL_BYTES);
        cache.remove("d");
        assert_eq!(cache.bytes, chunk * 2);
    }

    #[test]
    fn cache_decrypted_message_ignores_empty_id() {
        cache_decrypted_message("   ", &Value::String("x".to_string()));
        assert!(cached_decrypted_message("   ").is_none());
    }

    #[test]
    fn edited_archive_is_a_cache_miss() {
        let entry = serde_json::json!({ "text": "до правки", "archive": "old.zali" });
        cache_decrypted_message("edited-offline-id", &entry);
        assert!(cached_decrypted_message_for("edited-offline-id", "old.zali").is_some());
        // The device missed `message_edited`; history now names a new archive.
        assert!(cached_decrypted_message_for("edited-offline-id", "new.zali").is_none());
        assert!(cached_decrypted_message("edited-offline-id").is_none());
    }

    #[test]
    fn in_flight_send_client_id_clear_is_idempotent() {
        in_flight_send_client_ids()
            .lock()
            .unwrap()
            .insert("client-1".to_string());
        clear_in_flight_send_client_id("client-1");
        assert!(!in_flight_send_client_ids()
            .lock()
            .unwrap()
            .contains("client-1"));
        // Clearing again (or clearing something never inserted) must not panic.
        clear_in_flight_send_client_id("client-1");
        clear_in_flight_send_client_id("never-inserted");
    }
}
