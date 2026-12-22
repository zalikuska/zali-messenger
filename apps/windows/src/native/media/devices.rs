//! Список микрофонов (MMDevice) и камер (Media Foundation), уведомления об изменениях.

use super::com::{take_co_string, ComGuard};
use super::mic_choice::{self, Jack, MicFacts};
use super::EventSink;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use windows::core::{implement, Interface, Result, PCWSTR};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::Media::Audio::{
    eCapture, eConsole, eRender, EDataFlow, ERole, IAudioClient, IDeviceTopology, IPart, IMMDevice, IMMDeviceEnumerator, IMMNotificationClient,
    IMMNotificationClient_Impl, MMDeviceEnumerator, DEVICE_STATE, DEVICE_STATE_ACTIVE,
};
use windows::Win32::Media::KernelStreaming::{
    ePortConnBothIntegratedAndJack, ePortConnIntegratedDevice, IKsJackDescription, IKsJackDescription2,
    JACKDESC2_PRESENCE_DETECT_CAPABILITY, KSJACK_DESCRIPTION,
};
use windows::Win32::Media::MediaFoundation::{
    IMFActivate, MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME, MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
    MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID, MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK,
};
use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PropVariantToStringAlloc};
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL, STGM_READ};

pub fn enumerator() -> Result<IMMDeviceEnumerator> {
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
}

pub fn device_id(device: &IMMDevice) -> String {
    unsafe { device.GetId().map(|id| take_co_string(id)).unwrap_or_default() }
}

pub fn friendly_name(device: &IMMDevice) -> String {
    property_string(device, &PKEY_Device_FriendlyName)
}

fn property_string(device: &IMMDevice, key: &PROPERTYKEY) -> String {
    unsafe {
        let Ok(store) = device.OpenPropertyStore(STGM_READ) else {
            return String::new();
        };
        let Ok(mut value) = store.GetValue(key) else {
            return String::new();
        };
        let text = PropVariantToStringAlloc(&value).map(|s| take_co_string(s)).unwrap_or_default();
        let _ = PropVariantClear(&mut value);
        text
    }
}

/// `PKEY_Device_EnumeratorName` (Devpkey.h, pid 24): шина, на которой висит устройство —
/// `USB`, `HDAUDIO`, `BTHENUM`/`BTHHFENUM` (Bluetooth Hands-Free) и т. д. В `windows`-крейте
/// ключа в виде `PROPERTYKEY` нет, поэтому задан руками.
const PKEY_DEVICE_ENUMERATOR_NAME: PROPERTYKEY = PROPERTYKEY {
    fmtid: windows::core::GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
    pid: 24,
};

/// Гнездо или встроенный микрофон — из топологии устройства (`IKsJackDescription`). У USB и
/// многих цифровых массивов описания нет — `None`.
fn jack(device: &IMMDevice) -> Option<Jack> {
    unsafe {
        let topology = device.Activate::<IDeviceTopology>(CLSCTX_ALL, None).ok()?;
        let part: IPart = topology.GetConnector(0).ok()?.GetConnectedTo().ok()?.cast().ok()?;
        let mut raw = std::ptr::null_mut();
        part.Activate(CLSCTX_ALL.0, &IKsJackDescription::IID, Some(&mut raw)).ok()?;
        if raw.is_null() {
            return None;
        }
        let description = IKsJackDescription::from_raw(raw);
        if description.GetJackCount().ok()? == 0 {
            return None;
        }
        let mut info = KSJACK_DESCRIPTION::default();
        description.GetJackDescription(0, &mut info).ok()?;
        let mut detects = false;
        let mut raw2 = std::ptr::null_mut();
        if part.Activate(CLSCTX_ALL.0, &IKsJackDescription2::IID, Some(&mut raw2)).is_ok() && !raw2.is_null() {
            detects = IKsJackDescription2::from_raw(raw2)
                .GetJackDescription2(0)
                .is_ok_and(|info| info.JackCapabilities & JACKDESC2_PRESENCE_DETECT_CAPABILITY != 0);
        }
        Some(Jack {
            detects,
            integrated: info.PortConnection == ePortConnIntegratedDevice || info.PortConnection == ePortConnBothIntegratedAndJack,
            connected: info.IsConnected.as_bool(),
        })
    }
}

fn mic_facts(device: &IMMDevice) -> MicFacts {
    MicFacts {
        bus: property_string(device, &PKEY_DEVICE_ENUMERATOR_NAME),
        label: friendly_name(device),
        mix_hz: endpoint_mix_hz(device),
        jack: jack(device),
    }
}

/// Микрофон — Bluetooth Hands-Free: пока он открыт, вся гарнитура играет 8–16 кГц моно.
pub fn is_bluetooth_handsfree(device: &IMMDevice) -> bool {
    mic_choice::is_handsfree(&mic_facts(device))
}

pub struct CaptureChoice {
    pub device: IMMDevice,
    /// Имя микрофона гарнитуры, вместо которого взят этот (пусто — замены не было): страница
    /// говорит об этом человеку, молча подменять нельзя.
    pub replaced: String,
}

/// Микрофон по id или по умолчанию (роль `eConsole` — см. шапку mod.rs).
///
/// Bluetooth-гарнитуру заменяем другим микрофоном (`mic_choice`), чтобы наушники остались в
/// стерео. Не заменяем, если человек сам выбрал её микрофон (`allow_bluetooth`) или надёжной
/// замены нет.
pub fn capture_device(id: &str, allow_bluetooth: bool) -> Result<CaptureChoice> {
    let enumerator = enumerator()?;
    let device = unsafe {
        if id.is_empty() {
            enumerator.GetDefaultAudioEndpoint(eCapture, eConsole)?
        } else {
            let wide = super::com::wide(id);
            enumerator.GetDevice(PCWSTR(wide.as_ptr()))?
        }
    };
    if (allow_bluetooth && !id.is_empty()) || !is_bluetooth_handsfree(&device) {
        return Ok(CaptureChoice { device, replaced: String::new() });
    }
    let mut best: Option<(u8, IMMDevice)> = None;
    unsafe {
        let collection = enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE)?;
        for i in 0..collection.GetCount().unwrap_or(0) {
            let Ok(candidate) = collection.Item(i) else { continue };
            let facts = mic_facts(&candidate);
            let rank = mic_choice::substitute_rank(&facts);
            tracing::info!("[ZALI][WIN] media mic candidate {facts:?} rank={rank:?}");
            if let Some(rank) = rank {
                if best.as_ref().map_or(true, |(b, _)| rank < *b) {
                    best = Some((rank, candidate));
                }
            }
        }
    }
    Ok(match best {
        Some((_, other)) => CaptureChoice { device: other, replaced: friendly_name(&device) },
        None => CaptureChoice { device, replaced: String::new() },
    })
}

/// Динамики, выбранные на странице (подпись `enumerateDevices`); пусто — по умолчанию.
static CALL_SPEAKER: Mutex<String> = Mutex::new(String::new());

/// `options.speakerLabel` страницы (`start` и `set_processing`); нет ключа — без изменений.
pub fn set_call_speaker(options: &Value) {
    if let (Some(label), Ok(mut guard)) = (options.get("speakerLabel").and_then(Value::as_str), CALL_SPEAKER.lock()) {
        *guard = label.to_string();
    }
}

/// Устройство, в которое сейчас играет звонок: выбранное на странице, иначе — по умолчанию.
pub fn call_output(enumerator: &IMMDeviceEnumerator) -> Result<IMMDevice> {
    let chosen = CALL_SPEAKER.lock().map(|s| s.clone()).unwrap_or_default();
    unsafe {
        if !chosen.is_empty() {
            let active = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
            for i in 0..active.GetCount().unwrap_or(0) {
                let Ok(device) = active.Item(i) else { continue };
                if super::speaker_choice::same_speaker(&chosen, &friendly_name(&device)) {
                    return Ok(device);
                }
            }
        }
        enumerator.GetDefaultAudioEndpoint(eRender, eConsole)
    }
}

/// Частота, в которой устройство работает в общем режиме (`GetMixFormat`): 8000/16000 у
/// Bluetooth Hands-Free — узкая/широкая телефонная полоса, 44100/48000 — обычное устройство.
/// 0 — не удалось прочитать. Идёт в отчёт: «Discord звучит нормально, мы нет» разбирается
/// по этим числам, а не наугад.
pub fn endpoint_mix_hz(device: &IMMDevice) -> u32 {
    unsafe {
        let Ok(client) = device.Activate::<IAudioClient>(CLSCTX_ALL, None) else { return 0 };
        let Ok(format) = client.GetMixFormat() else { return 0 };
        if format.is_null() {
            return 0;
        }
        let hz = (*format).nSamplesPerSec;
        CoTaskMemFree(Some(format as *const _));
        hz
    }
}

/// Имя устройства вывода по умолчанию и его частота — чем реально играет голос собеседника.
pub fn default_render_info() -> (String, u32) {
    let Ok(enumerator) = enumerator() else { return (String::new(), 0) };
    let Ok(device) = (unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }) else { return (String::new(), 0) };
    (friendly_name(&device), endpoint_mix_hz(&device))
}

fn list_audio_inputs() -> Vec<Value> {
    let Ok(enumerator) = enumerator() else {
        return Vec::new();
    };
    let default_id = unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eConsole) }
        .map(|d| device_id(&d))
        .unwrap_or_default();
    let mut out = Vec::new();
    unsafe {
        let Ok(collection) = enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE) else {
            return out;
        };
        let count = collection.GetCount().unwrap_or(0);
        for i in 0..count {
            let Ok(device) = collection.Item(i) else { continue };
            let id = device_id(&device);
            if id.is_empty() {
                continue;
            }
            out.push(json!({
                "id": id,
                "label": friendly_name(&device),
                "isDefault": id == default_id,
                "bluetooth": is_bluetooth_handsfree(&device),
            }));
        }
    }
    out
}

/// Камера: символьная ссылка (стабильный id) + имя + активатор.
pub struct CameraDevice {
    pub id: String,
    pub label: String,
    pub activate: IMFActivate,
}

unsafe fn allocated_string(attrs: &IMFActivate, key: &windows::core::GUID) -> String {
    let mut raw = windows::core::PWSTR::null();
    let mut len = 0u32;
    if attrs.GetAllocatedString(key, &mut raw, &mut len).is_err() {
        return String::new();
    }
    take_co_string(raw)
}

pub fn cameras() -> Vec<CameraDevice> {
    let attrs = match super::mf::create_attributes(1) {
        Ok(attrs) => attrs,
        // Нет Media Foundation (Windows N без Media Feature Pack) — камер нет.
        Err(error) => {
            tracing::warn!("[ZALI][WIN] media camera enumeration unavailable: {error}");
            return Vec::new();
        }
    };
    let listed = unsafe {
        attrs
            .SetGUID(&MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID)
            .and_then(|_| super::mf::enum_device_sources(&attrs))
    };
    match &listed {
        Ok(list) if list.is_empty() => tracing::warn!("[ZALI][WIN] media camera enumeration: Media Foundation видит 0 камер"),
        Ok(_) => {}
        Err(error) => tracing::warn!("[ZALI][WIN] media camera enumeration failed: {error}"),
    }
    listed
        .unwrap_or_default()
        .into_iter()
        .filter_map(|activate| {
            let id = unsafe { allocated_string(&activate, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK) };
            let label = unsafe { allocated_string(&activate, &MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME) };
            (!id.is_empty()).then_some(CameraDevice { id, label, activate })
        })
        .collect()
}

/// Ответ на `list_devices`.
pub fn list_devices() -> Value {
    let _com = ComGuard::new();
    let video: Vec<Value> = cameras()
        .iter()
        .enumerate()
        .map(|(i, cam)| json!({ "id": cam.id, "label": cam.label, "isDefault": i == 0 }))
        .collect();
    json!({
        "event": "devices",
        "audioinput": list_audio_inputs(),
        "videoinput": video,
    })
}

// --- Уведомления об изменении набора аудиоустройств -------------------------------

#[implement(IMMNotificationClient)]
struct DeviceNotifier;

static NOTIFY_SINK: Mutex<Option<EventSink>> = Mutex::new(None);
static LAST_NOTIFY_MS: AtomicU64 = AtomicU64::new(0);

fn notify_devices_changed() {
    // Одно подключение гарнитуры — это пачка из 3–6 обратных вызовов; странице
    // хватает одного события.
    let now = (super::com::now_us() / 1000).max(1);
    let last = LAST_NOTIFY_MS.load(Ordering::Relaxed);
    if last != 0 && now.saturating_sub(last) < 500 {
        return;
    }
    LAST_NOTIFY_MS.store(now, Ordering::Relaxed);
    if let Some(sink) = NOTIFY_SINK.lock().ok().and_then(|g| g.clone()) {
        sink.emit(json!({ "event": "devices_changed" }));
    }
}

impl IMMNotificationClient_Impl for DeviceNotifier_Impl {
    fn OnDeviceStateChanged(&self, _id: &PCWSTR, _state: DEVICE_STATE) -> Result<()> {
        notify_devices_changed();
        Ok(())
    }
    fn OnDeviceAdded(&self, _id: &PCWSTR) -> Result<()> {
        notify_devices_changed();
        Ok(())
    }
    fn OnDeviceRemoved(&self, _id: &PCWSTR) -> Result<()> {
        notify_devices_changed();
        Ok(())
    }
    fn OnDefaultDeviceChanged(&self, flow: EDataFlow, role: ERole, _id: &PCWSTR) -> Result<()> {
        if flow == eCapture && role == eConsole {
            notify_devices_changed();
        }
        Ok(())
    }
    fn OnPropertyValueChanged(&self, _id: &PCWSTR, _key: &PROPERTYKEY) -> Result<()> {
        Ok(())
    }
}

/// Подписка на изменения — один раз за процесс, в своём MTA-потоке: объекты должны
/// жить, пока жив процесс, а поток окна — STA WebView2.
pub fn watch_device_changes(sink: &EventSink) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if let Ok(mut guard) = NOTIFY_SINK.lock() {
        *guard = Some(sink.clone());
    }
    STARTED.get_or_init(|| {
        let _ = std::thread::Builder::new().name("zali-media-devwatch".into()).spawn(|| {
            let _com = ComGuard::new();
            let Ok(enumerator) = enumerator() else { return };
            let client: IMMNotificationClient = DeviceNotifier.into();
            if unsafe { enumerator.RegisterEndpointNotificationCallback(&client) }.is_err() {
                return;
            }
            // Держим enumerator и client живыми до конца процесса.
            loop {
                std::thread::park();
            }
        });
    });
}
