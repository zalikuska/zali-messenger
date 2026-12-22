//! Какой микрофон взять вместо микрофона Bluetooth-гарнитуры.
//!
//! Классический Bluetooth не умеет стерео и микрофон одновременно: открытый микрофон переводит
//! всю гарнитуру в телефонный режим (HFP, 8–16 кГц моно), и «из бочки» звучит всё, что в ней
//! играет. Поэтому без явного выбора человека берём другой микрофон — но только тот, про который
//! известно, что он физически есть: пустой разъём стационарного компьютера Windows часто тоже
//! числит активным, и собеседник слышал бы тишину. Чистый код: тесты на любой машине.

/// Что известно об устройстве ввода (заполняет `devices.rs`).
#[derive(Debug, Clone, Default)]
pub struct MicFacts {
    /// Шина (`PKEY_Device_EnumeratorName`): `USB`, `HDAUDIO`, `BTHHFENUM`…; пусто — неизвестна.
    pub bus: String,
    pub label: String,
    /// Частота общего режима, 0 — неизвестна.
    pub mix_hz: u32,
    pub jack: Option<Jack>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Jack {
    /// Встроен в корпус (а не гнездо).
    pub integrated: bool,
    pub connected: bool,
    /// Гнездо само чувствует штекер — только тогда `connected` что-то значит.
    pub detects: bool,
}

/// Микрофон в телефонном режиме Bluetooth. LE Audio (`BTHLE…`) — другой кодек, без этой беды.
/// По имени судим, только когда шина неизвестна: «Головной телефон» Windows называет и
/// USB-гарнитуры, а у них звук не портится.
pub fn is_handsfree(facts: &MicFacts) -> bool {
    let bus = facts.bus.to_uppercase();
    if !bus.is_empty() {
        return bus.starts_with("BTH") && !bus.starts_with("BTHLE");
    }
    let label = facts.label.to_lowercase();
    label.contains("hands-free") || label.contains("handsfree") || (1..=16_000).contains(&facts.mix_hz)
}

/// Насколько устройство годится в замену: меньше — лучше, `None` — не годится.
pub fn substitute_rank(facts: &MicFacts) -> Option<u8> {
    const NOT_A_MIC: [&str; 16] = [
        "stereo mix", "стерео микшер", "loopback", "virtual", "виртуал", "cable", "vb-audio", "voicemeeter",
        "line in", "линейный", "hdmi", "spdif", "capture", "controller", "контроллер", "digital audio",
    ];
    let bus = facts.bus.to_uppercase();
    let label = facts.label.to_lowercase();
    if bus.starts_with("BTH") || bus == "ROOT" || is_handsfree(facts) || NOT_A_MIC.iter().any(|m| label.contains(m)) {
        return None;
    }
    if let Some(jack) = facts.jack {
        if !jack.connected {
            return None;
        }
        if jack.integrated {
            return Some(0);
        }
        if jack.detects {
            return Some(1);
        }
    } else if ["microphone array", "набор микрофонов", "internal mic", "встроенный микрофон"].iter().any(|m| label.contains(m)) {
        return Some(0);
    }
    // USB-микрофон физически воткнут. Гнездо без датчика — неизвестно, есть ли в нём что-то.
    (bus == "USB").then_some(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mic(bus: &str, label: &str, jack: Option<Jack>) -> MicFacts {
        MicFacts { bus: bus.into(), label: label.into(), mix_hz: 48_000, jack }
    }
    const BUILT_IN: Option<Jack> = Some(Jack { integrated: true, connected: true, detects: false });
    const SOCKET: Option<Jack> = Some(Jack { integrated: false, connected: true, detects: false });
    const PLUGGED: Option<Jack> = Some(Jack { integrated: false, connected: true, detects: true });

    #[test]
    fn handsfree_is_decided_by_bus_not_by_name() {
        assert!(is_handsfree(&mic("BTHHFENUM", "Головной телефон (AirPods Pro)", None)));
        assert!(is_handsfree(&mic("BTHENUM", "Headset (WH-1000XM4 Hands-Free AG Audio)", None)));
        assert!(!is_handsfree(&mic("USB", "Головной телефон (HyperX Cloud)", None)), "USB-гарнитура");
        assert!(!is_handsfree(&mic("BTHLEENUM", "Headset (LE Audio)", None)));
        assert!(is_handsfree(&MicFacts { mix_hz: 16_000, label: "Головной телефон".into(), ..Default::default() }));
        assert!(!is_handsfree(&MicFacts { mix_hz: 48_000, label: "Головной телефон".into(), ..Default::default() }));
    }

    #[test]
    fn built_in_mic_first_then_usb() {
        assert_eq!(substitute_rank(&mic("HDAUDIO", "Микрофон (Realtek Audio)", BUILT_IN)), Some(0));
        assert_eq!(substitute_rank(&mic("INTELAUDIO", "Набор микрофонов (Intel Smart Sound)", None)), Some(0));
        assert_eq!(substitute_rank(&mic("USB", "Микрофон (Blue Yeti)", SOCKET)), Some(1));
        assert_eq!(substitute_rank(&mic("HDAUDIO", "Микрофон (Realtek(R) Audio)", PLUGGED)), Some(1), "гнездо чувствует штекер");
        assert_eq!(substitute_rank(&mic("USB", "Микрофон (HD Webcam C920)", None)), Some(1));
    }

    #[test]
    fn never_picks_what_may_be_silent() {
        assert_eq!(substitute_rank(&mic("HDAUDIO", "Микрофон (Realtek Audio)", SOCKET)), None, "гнездо может быть пустым");
        assert_eq!(substitute_rank(&mic("HDAUDIO", "Микрофон (Realtek Audio)", None)), None);
        assert_eq!(
            substitute_rank(&mic("HDAUDIO", "Микрофон", Some(Jack { integrated: true, connected: false, detects: true }))),
            None
        );
        assert_eq!(substitute_rank(&mic("HDAUDIO", "Стерео микшер (Realtek)", BUILT_IN)), None);
        // Настоящие устройства ПК пользователя (2026-12-22): Steam и VB-Cable — шина ROOT.
        assert_eq!(substitute_rank(&mic("ROOT", "CABLE Output (VB-Audio Virtual Cable)", None)), None);
        assert_eq!(substitute_rank(&mic("ROOT", "Микрофон (Steam Streaming Microphone)", None)), None);
        assert_eq!(substitute_rank(&mic("HDAUDIO", "Стерео микшер (Realtek(R) Audio)", PLUGGED)), None);
        assert_eq!(substitute_rank(&mic("USB", "Микрофон (Wireless Controller)", None)), None);
        assert_eq!(substitute_rank(&mic("USB", "Digital Audio Interface (Cam Link 4K)", None)), None);
        assert_eq!(substitute_rank(&mic("BTHHFENUM", "Другая гарнитура", None)), None);
    }
}
