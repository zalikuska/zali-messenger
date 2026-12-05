//! Дельта-доставка истории личных чатов и каналов.
//!
//! Раньше каждое обновление переписки (открытие чата, догрузка после обрыва, отложенное
//! обновление) расшифровывало ВСЕ её сообщения и отдавало веб-странице одним
//! `loadHistory([...])`. У переписки с фото это ~200 МБ base64 на каждый проход: разбор
//! на главном потоке, новые строки в куче (2,1 ГБ из 4,2 через три минуты работы у
//! 0.2b102) и подвисания кадра по сотни миллисекунд, а то и секунды.
//!
//! Теперь шелл помнит отпечаток каждой записи, которую отдал этой загрузке страницы, и
//! расшифровывает и отдаёт только новые и изменённые. Загрузка страницы — это
//! `historyPage` из запроса веба (см. `postNativeMessage` в `native_bridge.js`): новая
//! страница (или новый аккаунт) всегда получает полный набор. Без `historyPage` дельты
//! нет совсем — отдаётся всё, как раньше.
//!
//! Отпечаток записи — от её сырого JSON с сервера и от отпечатка набора ключей: смена
//! любого ключа переотдаёт всю переписку, потому что запись, которую прежний ключ не
//! открыл, новый может открыть.
//!
//! Парные реализации: `apps/macos/.../WebView.swift` (`HistoryDelta`) и
//! `apps/android/.../NativeBridge.kt` (`HistoryDelta`) — та же схема ключей и отпечатков.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};

use serde_json::Value;

/// Что уже отдано одной переписке (`dm:<peer>` или `channel:<server>:<channel>`) в одной
/// загрузке страницы.
#[derive(Default)]
struct ScopeState {
    page: String,
    epoch: u64,
    delivered: HashMap<String, u64>,
}

fn states() -> &'static Mutex<HashMap<String, ScopeState>> {
    static STATES: OnceLock<Mutex<HashMap<String, ScopeState>>> = OnceLock::new();
    STATES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Отпечаток набора ключей, которыми записи переписки можно открыть. Меняется вместе с
/// любым ключом или аккаунтом — тогда переписка переотдаётся целиком.
pub(crate) fn key_epoch(
    key: &str,
    conversation_keys: &HashMap<String, String>,
    username: &str,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    key.hash(&mut hasher);
    username.hash(&mut hasher);
    let mut pairs: Vec<(&String, &String)> = conversation_keys.iter().collect();
    pairs.sort();
    pairs.hash(&mut hasher);
    hasher.finish()
}

fn record_id(record: &Value) -> Option<&str> {
    record
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

/// Решение для одной загрузки: какие записи переписки отдать и чем потом отметить
/// отданное.
pub(crate) struct HistoryDelta {
    scope: String,
    page: String,
    epoch: u64,
    /// Отпечатки всех записей этой выборки по id — отмечаются только реально отданные.
    fingerprints: HashMap<String, u64>,
}

impl HistoryDelta {
    /// Возвращает решение и индексы записей, которые надо расшифровать и отдать. Без
    /// `page` отдаётся всё, и ничего не запоминается.
    pub(crate) fn begin(
        scope: &str,
        page: &str,
        epoch: u64,
        records: &[Value],
    ) -> (Self, Vec<usize>) {
        let mut fingerprints = HashMap::new();
        for record in records {
            if let Some(id) = record_id(record) {
                let mut hasher = DefaultHasher::new();
                record.to_string().hash(&mut hasher);
                epoch.hash(&mut hasher);
                fingerprints.insert(id.to_string(), hasher.finish());
            }
        }
        let delta = Self {
            scope: scope.to_string(),
            page: page.trim().to_string(),
            epoch,
            fingerprints,
        };
        if delta.page.is_empty() {
            return (delta, (0..records.len()).collect());
        }
        let mut all = states().lock().unwrap_or_else(|e| e.into_inner());
        let state = all.entry(delta.scope.clone()).or_default();
        if state.page != delta.page || state.epoch != epoch {
            state.page = delta.page.clone();
            state.epoch = epoch;
            state.delivered.clear();
        }
        let changed = records
            .iter()
            .enumerate()
            .filter(|(_, record)| match record_id(record) {
                Some(id) => {
                    delta.fingerprints.get(id) != state.delivered.get(id)
                }
                None => true,
            })
            .map(|(index, _)| index)
            .collect();
        (delta, changed)
    }

    /// Отметить записи, которые веб действительно получил (расшифрованы и отданы).
    /// Нерасшифрованные не отмечаются — их отдадут снова в следующий раз.
    pub(crate) fn delivered(&self, rendered: &[Value]) {
        if self.page.is_empty() {
            return;
        }
        let mut all = states().lock().unwrap_or_else(|e| e.into_inner());
        let Some(state) = all.get_mut(&self.scope) else {
            return;
        };
        if state.page != self.page || state.epoch != self.epoch {
            return;
        }
        for record in rendered {
            if let Some(id) = record_id(record) {
                if let Some(fp) = self.fingerprints.get(id) {
                    state.delivered.insert(id.to_string(), *fp);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rec(id: &str, text: &str) -> Value {
        json!({ "id": id, "text": text })
    }

    #[test]
    fn first_load_sends_everything_then_only_changes() {
        let scope = "dm:test-first-load";
        let epoch = key_epoch("k", &HashMap::new(), "me");
        let records = vec![rec("a", "1"), rec("b", "2")];
        let (delta, send) = HistoryDelta::begin(scope, "page-1", epoch, &records);
        assert_eq!(send, vec![0, 1]);
        delta.delivered(&records);

        let (_, again) = HistoryDelta::begin(scope, "page-1", epoch, &records);
        assert!(again.is_empty(), "unchanged history must not be resent");

        let edited = vec![rec("a", "1"), rec("b", "2 (исправлено)"), rec("c", "3")];
        let (_, changed) = HistoryDelta::begin(scope, "page-1", epoch, &edited);
        assert_eq!(changed, vec![1, 2]);
    }

    #[test]
    fn new_page_or_new_keys_resend_everything() {
        let scope = "dm:test-reset";
        let epoch = key_epoch("k", &HashMap::new(), "me");
        let records = vec![rec("a", "1")];
        let (delta, _) = HistoryDelta::begin(scope, "page-1", epoch, &records);
        delta.delivered(&records);

        let (_, other_page) = HistoryDelta::begin(scope, "page-2", epoch, &records);
        assert_eq!(other_page, vec![0]);

        let (delta, _) = HistoryDelta::begin(scope, "page-2", epoch, &records);
        delta.delivered(&records);
        let new_epoch = key_epoch("k2", &HashMap::new(), "me");
        let (_, other_keys) = HistoryDelta::begin(scope, "page-2", new_epoch, &records);
        assert_eq!(other_keys, vec![0]);
    }

    #[test]
    fn undelivered_records_are_retried() {
        let scope = "dm:test-undelivered";
        let epoch = key_epoch("k", &HashMap::new(), "me");
        let records = vec![rec("a", "1"), rec("b", "2")];
        let (delta, _) = HistoryDelta::begin(scope, "page-1", epoch, &records);
        // Расшифровалась только «a»: «b» не отмечена и уйдёт снова.
        delta.delivered(&records[..1]);
        let (_, retry) = HistoryDelta::begin(scope, "page-1", epoch, &records);
        assert_eq!(retry, vec![1]);
    }

    #[test]
    fn no_page_means_no_delta() {
        let scope = "dm:test-no-page";
        let epoch = key_epoch("k", &HashMap::new(), "me");
        let records = vec![rec("a", "1")];
        let (delta, first) = HistoryDelta::begin(scope, "", epoch, &records);
        delta.delivered(&records);
        let (_, second) = HistoryDelta::begin(scope, "", epoch, &records);
        assert_eq!(first, vec![0]);
        assert_eq!(second, vec![0]);
    }
}
