//! С какого устройства вывода снимать опорный звук эхоподавления.
//!
//! AEC3 вычитает из микрофона то, что играет в комнате, поэтому опорный нужен с того
//! устройства, в которое играет звонок. Страница выбирает динамики через `setSinkId`, а id
//! WebView2 — хеш и с WASAPI не совпадает: общее у них только имя. Чистый код: тесты на
//! любой машине.

/// То же ли это устройство: `chosen` — подпись из `enumerateDevices()` страницы, `name` —
/// `PKEY_Device_FriendlyName`. Chromium дописывает к имени USB-устройства « (vid:pid)».
pub fn same_speaker(chosen: &str, name: &str) -> bool {
    let (chosen, name) = (chosen.trim(), name.trim());
    if chosen.is_empty() || name.is_empty() {
        return false;
    }
    match chosen.strip_prefix(name) {
        Some("") => true,
        Some(rest) => is_usb_suffix(rest),
        None => false,
    }
}

/// « (046d:0a87)».
fn is_usb_suffix(text: &str) -> bool {
    let Some(ids) = text.strip_prefix(" (").and_then(|t| t.strip_suffix(')')) else { return false };
    let hex4 = |s: &str| s.len() == 4 && s.bytes().all(|b| b.is_ascii_hexdigit());
    ids.split_once(':').is_some_and(|(vid, pid)| hex4(vid) && hex4(pid))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_label_matches_the_wasapi_name() {
        assert!(same_speaker("Динамики (Realtek(R) Audio)", "Динамики (Realtek(R) Audio)"));
        assert!(same_speaker("Speakers (Logitech G432) (046d:0a9c)", "Speakers (Logitech G432)"));
        assert!(!same_speaker("Speakers (Logitech G432) (046d:0a9c)", "Speakers"), "другое устройство с похожим именем");
        assert!(!same_speaker("Динамики (Realtek(R) Audio)", "Динамики (USB Audio)"));
        assert!(!same_speaker("", "Динамики"), "подписи нет — берём устройство по умолчанию");
        assert!(!same_speaker("Динамики", ""));
    }
}
