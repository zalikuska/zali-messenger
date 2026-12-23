use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::TryFrom;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tao::event_loop::EventLoopProxy;
use tokio::runtime::Runtime;
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

mod addon_elevated;
pub(crate) use addon_elevated::*;
mod addons;
pub(crate) use addons::*;
mod api;
pub(crate) use api::*;
mod attachment_store;
mod autostart;
pub(crate) use autostart::*;
mod cache;
pub(crate) use cache::*;
mod file_dialog;
mod frame_guard;
pub(crate) use frame_guard::*;
// Игровой статус: опрос процессов (web/src/interface/game_activity.js).
mod game_detector;
mod geo;
mod http;
pub(crate) use http::*;
mod keyring;
pub(crate) use keyring::*;
// Нативный захват микрофона/камеры/экрана (.claude/skills/voice-calls/native-capture.md).
pub(crate) mod media;
/// Управление из терминала по токену (CONTROL_REQUEST, scripts/zali_ctl.py).
pub(crate) mod control;
mod history_delta;
mod messages;
pub(crate) mod playback;
pub(crate) use messages::*;
mod transport;
pub(crate) use transport::*;
mod updates;
pub(crate) use updates::*;
mod util;
pub(crate) use util::*;
// Растеризация кружка (чистый код, тестируется на любой платформе).
mod badge_render;
#[cfg(target_os = "windows")]
mod taskbar_badge;
#[cfg(target_os = "windows")]
pub use taskbar_badge::set_unread_badge;

fn trace(message: impl AsRef<str>) {
    tracing::trace!("[ZALI][WIN] {}", message.as_ref());
}

/// Приглушение периодических строк (статистика звонка, опрос, keepalive): `None` —
/// промолчать, `Some(n)` — писать, n — сколько таких же пропущено с прошлой записи.
/// Ключ — «что + чьё» (`mic-stats`, `video-stats:<stream>`, `api:GET /api/…`).
pub(crate) fn log_every(key: &str, window: std::time::Duration) -> Option<u64> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use std::time::Instant;
    static SEEN: OnceLock<Mutex<HashMap<String, (Instant, u64)>>> = OnceLock::new();
    let Ok(mut map) = SEEN.get_or_init(|| Mutex::new(HashMap::new())).lock() else {
        return Some(0);
    };
    let now = Instant::now();
    if map.len() > 2000 {
        map.clear();
    }
    match map.get_mut(key) {
        Some((at, skipped)) if now.duration_since(*at) < window => {
            *skipped += 1;
            None
        }
        Some(entry) => {
            let skipped = entry.1;
            *entry = (now, 0);
            Some(skipped)
        }
        None => {
            map.insert(key.to_string(), (now, 0));
            Some(0)
        }
    }
}

/// Раз в минуту для периодических строк.
pub(crate) const LOG_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

/// Суффикс «(+N за минуту)» к строке, если что-то было пропущено.
pub(crate) fn skipped_note(skipped: u64) -> String {
    if skipped == 0 { String::new() } else { format!(" (+{skipped} за минуту)") }
}

const MAX_AVATAR_BYTES: u64 = 2 * 1024 * 1024;
const BRIDGE_PROTOCOL_JSON: &str = include_str!("../../../web/bridge_protocol.json");
// The user-facing version, in the app's own MAJOR.MINOR{a|b|r}BUILD scheme
// (r > b > a — see compareVersions in interface.js). Distinct from Cargo.toml's
// `version`, which must stay strict SemVer for Cargo itself and no longer tracks
// this value 1:1. Bump this — and the mirror in scripts/build_app.sh's
// APP_VERSION — on every release published via POST /api/version.
const APP_DISPLAY_VERSION: &str = "0.2b133";

include!(concat!(env!("OUT_DIR"), "/bridge_protocol.rs"));

#[derive(Debug, Clone, Deserialize)]
struct AuthRequestPayload {
    username: String,
    /// Устаревшая форма (до 0.2b100): пароль, который оболочка сама клала в тело.
    #[serde(default)]
    password: String,
    /// Готовое JSON-тело запроса от веба (вход без пароля на сервере,
    /// docs/ACCOUNT_KEYS_PLAN.md): в нём ключ входа, а не пароль, — оболочка его не
    /// разбирает и шлёт как есть.
    #[serde(default)]
    body: Option<String>,
}

#[derive(Debug, Clone)]
pub enum AppEvent {
    EvaluateScript(String),
    StartDrag,
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    Quit,
    /// Windows only: tray icon "Открыть" / left-click — restore and focus the window.
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    TrayShow,
    /// Windows only: total unread count changed — update the taskbar overlay badge
    /// (see native/taskbar_badge.rs). Carries the raw count; 0 clears the overlay.
    SetTaskbarBadge(u32),
    /// Входящий звонок при неактивном окне: мигание на панели задач / иконка в доке.
    RequestAttention,
    /// Windows only: in-app titlebar minimize button (native OS decorations are
    /// switched off there — see NativeCapabilities::window_controls).
    MinimizeWindow,
    /// Windows only: in-app titlebar maximize/restore button, and titlebar double-click.
    ToggleMaximizeWindow,
    /// Windows only: in-app titlebar close button — mirrors the hide-to-tray
    /// behavior of the native close button it replaces.
    CloseWindowRequest,
    /// Кадр нативного захвата (native/media/) — в страницу через общую память
    /// WebView2; её COM-объекты доступны только из потока окна.
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    MediaFrame(media::MediaFrame),
    /// Управление из терминала (native/control.rs): выполнить скрипт в странице и
    /// вернуть его значение (строку JSON, как её отдаёт WRY) в канал.
    ControlEval(String, std::sync::mpsc::Sender<String>),
    /// Светлота темы сменилась (SET_APPEARANCE из styler.js): фон WebView2 под
    /// страницей — тот, что виден при ресайзе и до первой отрисовки.
    SetWindowBackground((u8, u8, u8)),
    /// «Общий браузер» (native/media/shared_browser.rs): скрытый WebView2 создаётся и
    /// управляется из потока окна — вне обработчиков событий WebView2 основного окна.
    #[cfg(target_os = "windows")]
    SharedBrowser(media::shared_browser::Command),
}

/// "#rrggbb" → (r, g, b).
pub fn parse_hex_rgb(raw: &str) -> Option<(u8, u8, u8)> {
    let hex = raw.trim().trim_start_matches('#');
    if hex.len() != 6 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let value = u32::from_str_radix(hex, 16).ok()?;
    Some(((value >> 16) as u8, (value >> 8) as u8, value as u8))
}

/// `--bg-rgb: r,g,b` из `custom_style.css` старых сборок. До 0.2b109 веб слал
/// по SAVE_STYLE весь `:root{}` темы, оболочка хранила его и вставляла слоем
/// поверх style.css; теперь файл читается один раз ради цвета фона и удаляется.
pub fn legacy_background_rgb(css: &str) -> Option<(u8, u8, u8)> {
    let start = css.find("--bg-rgb:")? + "--bg-rgb:".len();
    let rest = &css[start..];
    let value = &rest[..rest.find(';')?];
    let mut parts = value.split(',').map(|p| p.trim().parse::<u8>().ok());
    Some((parts.next()??, parts.next()??, parts.next()??))
}

impl NativeState {
    /// Фон окна при старте — последний цвет из SET_APPEARANCE, чтобы светлая тема
    /// не открывалась тёмным (или белым WebView2) прямоугольником до загрузки страницы.
    pub fn startup_background_rgb(&self) -> (u8, u8, u8) {
        self.window_background.unwrap_or((9, 11, 14))
    }

    fn remember_window_background(&mut self, rgb: (u8, u8, u8)) {
        if self.window_background == Some(rgb) {
            return;
        }
        self.window_background = Some(rgb);
        let hex = format!("#{:02x}{:02x}{:02x}", rgb.0, rgb.1, rgb.2);
        let _ = fs::write(&self.background_path, hex);
    }
}

#[derive(Debug, Clone, Copy)]
enum UiBusEvent {
    VoiceEvent,
    AddLogEntry,
    ReactionUpdated,
    MessageDeleted,
    ReceiveMessage,
    RefreshAfterKey,
    RetryPublishKeys,
    KeyRepublishRequest,
    AuthResponse,
    NativeResponse,
    MessageEdited,
    TenorResolved,
    SetUsers,
    SetContacts,
    SetLoading,
    SetConnectionStatus,
    LoadServerHistory,
    OnSendSuccess,
    OnSendError,
    OnSendProgress,
    OnDownloadProgress,
    AvatarUpdated,
    SyncActiveConversation,
    UpdateEvent,
    /// Общий проброс WS-кадра, который нативный слой не разобрал сам.
    /// Разбор целиком в JS (dispatchRealtimeEvent), чтобы новый тип события
    /// с сервера не требовал правки в каждой из трёх оболочек.
    RealtimeEvent,
    /// События аддона хаба от оболочки: строки бэкенд-процесса, его выход.
    AddonEvent,
    /// Нативный захват: ответы на MEDIA_REQUEST и события потоков (native/media/).
    MediaEvent,
}

impl UiBusEvent {
    fn as_str(self) -> &'static str {
        match self {
            UiBusEvent::VoiceEvent => "voice_event",
            UiBusEvent::AddLogEntry => "add_log_entry",
            UiBusEvent::ReactionUpdated => "reaction_updated",
            UiBusEvent::MessageDeleted => "message_deleted",
            UiBusEvent::MessageEdited => "message_edited",
            UiBusEvent::ReceiveMessage => "receive_message",
            UiBusEvent::RefreshAfterKey => "refresh_after_key",
            UiBusEvent::RetryPublishKeys => "retry_publish_keys",
            UiBusEvent::KeyRepublishRequest => "key_republish_request",
            UiBusEvent::RealtimeEvent => "realtime_event",
            UiBusEvent::AuthResponse => "auth_response",
            UiBusEvent::NativeResponse => "native_response",
            UiBusEvent::TenorResolved => "tenor_resolved",
            UiBusEvent::SetUsers => "set_users",
            UiBusEvent::SetContacts => "set_contacts",
            UiBusEvent::SetLoading => "set_loading",
            UiBusEvent::SetConnectionStatus => "set_connection_status",
            UiBusEvent::LoadServerHistory => "load_server_history",
            UiBusEvent::OnSendSuccess => "on_send_success",
            UiBusEvent::OnSendError => "on_send_error",
            UiBusEvent::OnSendProgress => "on_send_progress",
            UiBusEvent::OnDownloadProgress => "on_download_progress",
            UiBusEvent::AvatarUpdated => "avatar_updated",
            UiBusEvent::SyncActiveConversation => "sync_active_conversation",
            UiBusEvent::UpdateEvent => "update_event",
            UiBusEvent::AddonEvent => "addon_event",
            UiBusEvent::MediaEvent => "media_event",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct VoiceConfig {
    ws_url: String,
    auth_token: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct MessageConfig {
    ws_url: String,
    api_base_url: String,
    auth_token: Option<String>,
    current_key: String,
    conversation_keys: HashMap<String, String>,
    current_username: String,
    current_device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PersistedConfig {
    api_base_url: Option<String>,
    ws_base_url: Option<String>,
    #[serde(
        default,
        rename = "crypto_key_v2",
        skip_serializing_if = "Option::is_none"
    )]
    crypto_key: Option<String>,
    session_username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
    #[serde(default, rename = "conversation_keys_v2")]
    conversation_keys: HashMap<String, String>,
    #[serde(default)]
    pending_outbox: Vec<Value>,
    /// Устаревшее: копия кеша сообщений жила здесь до 2026-12-08, теперь — в
    /// `MessageCache/<ключ>.json` (native/attachment_store.rs). Только читается при
    /// запуске для переноса и больше не пишется.
    #[serde(default, skip_serializing)]
    message_cache: Option<String>,
    #[serde(default)]
    pending_outbox_by_user: HashMap<String, Vec<Value>>,
    #[serde(default, skip_serializing)]
    message_cache_by_user: HashMap<String, String>,
    #[serde(default, rename = "crypto_keys_v2_by_user")]
    crypto_keys_by_user: HashMap<String, String>,
    #[serde(default, rename = "conversation_keys_v2_by_user")]
    conversation_keys_by_user: HashMap<String, HashMap<String, String>>,
}

/// Serialize-only mirror of [`PersistedConfig`] that borrows every field instead of
/// owning it. `persist_config` runs on the UI thread on every outbox save, and building
/// an owned `PersistedConfig` meant cloning the outbox and both key maps (and, until the
/// message cache moved to its own files, every account's whole cache JSON). Field names,
/// renames and `skip_serializing_if` must stay byte-identical to `PersistedConfig` or
/// the file this writes stops round-tripping through the reader.
#[derive(Serialize)]
struct PersistedConfigRef<'a> {
    api_base_url: Option<&'a str>,
    ws_base_url: Option<&'a str>,
    #[serde(rename = "crypto_key_v2", skip_serializing_if = "Option::is_none")]
    crypto_key: Option<&'a str>,
    session_username: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_token: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_id: Option<&'a str>,
    #[serde(rename = "conversation_keys_v2")]
    conversation_keys: &'a HashMap<String, String>,
    pending_outbox: &'a Vec<Value>,
    pending_outbox_by_user: &'a HashMap<String, Vec<Value>>,
    #[serde(rename = "crypto_keys_v2_by_user")]
    crypto_keys_by_user: &'a HashMap<String, String>,
    #[serde(rename = "conversation_keys_v2_by_user")]
    conversation_keys_by_user: &'a HashMap<String, HashMap<String, String>>,
}

#[derive(Debug, Clone)]
pub struct NativeState {
    pub api_base_url: Option<String>,
    pub ws_base_url: Option<String>,
    pub current_username: String,
    pub auth_token: Option<String>,
    pub current_key: String,
    pub conversation_keys: HashMap<String, String>,
    pub current_device_id: String,
    /// Последний фон окна из SET_APPEARANCE (`window_background.txt`).
    pub window_background: Option<(u8, u8, u8)>,
    pub pending_outbox: Vec<Value>,
    /// Текст кеша сообщений текущего аккаунта для вставки в страницу при (пере)загрузке.
    /// Файл — `MessageCache/<ключ>.json`, пишет его поток кеша (native/attachment_store.rs).
    pub message_cache_json: String,
    pub pending_outbox_by_user: HashMap<String, Vec<Value>>,
    pub crypto_keys_by_user: HashMap<String, String>,
    pub conversation_keys_by_user: HashMap<String, HashMap<String, String>>,
    config_path: PathBuf,
    background_path: PathBuf,
    /// What `persist_config` last actually wrote/stored, so repeat saves that produce
    /// identical bytes skip the disk write and the credential-store round trips
    /// entirely. Not persisted itself — a fresh process starts with `None` and so
    /// always performs its first write.
    last_written_config: Option<String>,
    last_stored_crypto_key: Option<Option<String>>,
    last_stored_session_token: Option<Option<String>>,
    /// Raw JSON of the JS-side device identity (ECDH keypair + deviceId) exported by
    /// the Swift client's WKWebView localStorage, if present for this user. macOS only
    /// — lets a first Rust-shell launch on the same Mac reuse the already-approved
    /// device instead of registering a brand-new one with no key envelopes.
    injected_device_identity: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeCapabilities {
    api_request: bool,
    send_message: bool,
    session_sync: bool,
    network_config: bool,
    set_key: bool,
    set_reaction: bool,
    avatar_fetch: bool,
    /// Фон окна за светлотой темы (SET_APPEARANCE).
    appearance: bool,
    download_attachment: bool,
    /// Крупные вложения по нажатию (DOWNLOAD_MESSAGE_ATTACHMENT): архив на диск, не строкой.
    download_message_attachment: bool,
    /// Видео из сообщения играет в приложении: DOWNLOAD_MESSAGE_ATTACHMENT с режимом `play`
    /// отдаёт адрес `/media/<токен>` (playback.rs), а не сохраняет файл.
    play_message_attachment: bool,
    open_external_url: bool,
    server_history: bool,
    /// Догрузка старее окна переписки по прокрутке (LOAD_OLDER_HISTORY).
    older_history: bool,
    tenor: bool,
    voice: bool,
    window_drag: bool,
    /// Веб отдаёт текстовую копию кеша (SAVE_MESSAGE_CACHE) — она вставляется в страницу
    /// при запуске. Раньше поле называлось `message_cache` (в JSON — `messageCache`), а веб
    /// спрашивает `saveMessageCache`: копия не обновлялась вовсе.
    save_message_cache: bool,
    /// Байты вложений кеша — по файлу на вложение (ATTACHMENT_STORE), не в localStorage.
    attachment_store: bool,
    app_update: bool,
    /// Windows-only: taskbar overlay icon showing the total unread count (see
    /// native/taskbar_badge.rs). False on the experimental macOS Rust shell — that
    /// build has no taskbar to overlay, and the dock/Swift client isn't touched by
    /// this feature at all (user asked for Windows specifically).
    taskbar_badge: bool,
    /// Windows-only: native OS window decorations are switched off there (see
    /// main.rs's WindowBuilder) in favor of an in-app titlebar with its own
    /// minimize/maximize/close buttons. False everywhere else — macOS (Swift and
    /// this experimental Rust shell) keeps its native traffic-light buttons.
    window_controls: bool,
    /// Windows-only: «Запускать при входе в Windows» свёрнутым в трей (see
    /// native/autostart.rs). Elsewhere there is no tray to start into.
    autostart: bool,
    /// «Скачивание файлов» в настройках: выбор папки и «Сохранить как…» (native/file_dialog.rs).
    download_folder: bool,
    /// Windows-only: определение запущенной игры для статуса «Играет в …»
    /// (native/game_detector.rs). Экспериментальный macOS Rust-шелл процессы не
    /// опрашивает — основной macOS-клиент это Swift.
    game_activity: bool,
    /// Мост изолирован от вложенных фреймов (native/frame_guard.rs): init-скрипт
    /// только в верхнем фрейме, сообщения только с `bridgeNonce`. Без этого
    /// веб не запускает песочницу аддонов.
    addon_frames: bool,
    /// Хранилище аддонов хаба на диске (ADDON_REQUEST, native/addons.rs).
    addon_store: bool,
    /// Повышенные права аддонов (native/addon_elevated.rs): файлы на всём
    /// диске, запуск программ, свой процесс. Нужен системный диалог
    /// подтверждения — он есть только в Windows-сборке.
    addon_fs: bool,
    addon_launch: bool,
    addon_process: bool,
    /// Нативный захват (native/media/): микрофон WASAPI с обработкой core APM,
    /// камера Media Foundation, экран/окна Windows.Graphics.Capture, звук
    /// демонстрации через process loopback. Только Windows-сборка; без флага
    /// страница идёт в getUserMedia/getDisplayMedia движка.
    native_mic: bool,
    native_camera: bool,
    native_screen: bool,
    native_screen_audio: bool,
    /// Экран напрямую на SFU: слои Media Foundation → издатель ядра (media/screen.rs).
    native_sfu_screen: bool,
    /// Удалённое управление по разрешению (native/media/remote_control.rs).
    native_remote_control: bool,
    /// «Общий браузер» — скрытый WebView2 (native/media/shared_browser.rs).
    native_shared_browser: bool,
    /// Звук его страниц участникам: process loopback по дереву процессов этого WebView2
    /// тем же потоком (screen.rs, `audioPid`). Без флага страница не заводит приёмник звука.
    native_shared_browser_audio: bool,
    /// Скрытые приложения в трансляции (native/media/privacy.rs), глобальные горячие
    /// клавиши звонка и плашки поверх окон вне захвата (native/media/desktop_ui.rs).
    native_screen_privacy: bool,
    native_hotkeys: bool,
    native_overlay: bool,
    /// Управление из терминала по токену (native/control.rs), включается в настройках.
    control_server: bool,
    /// Геопозиция «Карты» от Windows.Devices.Geolocation (GEO_WATCH, native/geo.rs).
    native_geo: bool,
}

impl Default for NativeCapabilities {
    fn default() -> Self {
        Self {
            api_request: true,
            send_message: true,
            session_sync: true,
            network_config: true,
            set_key: true,
            set_reaction: true,
            avatar_fetch: true,
            appearance: true,
            download_attachment: true,
            download_message_attachment: true,
            play_message_attachment: cfg!(target_os = "windows"),
            open_external_url: true,
            server_history: true,
            older_history: true,
            tenor: true,
            voice: true,
            window_drag: true,
            save_message_cache: true,
            attachment_store: true,
            app_update: true,
            taskbar_badge: cfg!(target_os = "windows"),
            window_controls: cfg!(target_os = "windows"),
            autostart: cfg!(target_os = "windows"),
            download_folder: cfg!(target_os = "windows"),
            game_activity: cfg!(target_os = "windows"),
            addon_frames: true,
            addon_store: true,
            addon_fs: cfg!(target_os = "windows"),
            addon_launch: cfg!(target_os = "windows"),
            addon_process: cfg!(target_os = "windows"),
            native_mic: media::NATIVE_MEDIA,
            native_camera: media::NATIVE_MEDIA,
            native_screen: media::NATIVE_MEDIA,
            native_screen_audio: media::NATIVE_MEDIA,
            native_sfu_screen: media::NATIVE_MEDIA,
            native_remote_control: media::NATIVE_MEDIA,
            native_shared_browser: media::NATIVE_MEDIA,
            native_shared_browser_audio: media::NATIVE_MEDIA,
            native_screen_privacy: media::NATIVE_MEDIA,
            native_hotkeys: media::NATIVE_MEDIA,
            native_overlay: media::NATIVE_MEDIA,
            control_server: true,
            native_geo: geo::SUPPORTED,
        }
    }
}

pub struct VoiceBridge {
    config_tx: watch::Sender<VoiceConfig>,
    outbound_tx: mpsc::UnboundedSender<Value>,
}

impl VoiceBridge {
    pub fn new(runtime: Arc<Runtime>, proxy: EventLoopProxy<AppEvent>) -> Arc<Self> {
        let (config_tx, config_rx) = watch::channel(VoiceConfig::default());
        let (outbound_tx, outbound_rx) = mpsc::unbounded_channel::<Value>();
        let bridge = Arc::new(Self {
            config_tx,
            outbound_tx,
        });

        let proxy_for_task = proxy.clone();
        runtime.spawn(async move {
            run_voice_transport(config_rx, outbound_rx, proxy_for_task).await;
        });

        bridge
    }

    pub fn configure(
        &self,
        ws_base_url: Option<String>,
        api_base_url: Option<String>,
        auth_token: Option<String>,
    ) {
        let ws_url = normalize_voice_ws_url(ws_base_url, api_base_url);
        let auth_token = auth_token
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let next = VoiceConfig { ws_url, auth_token };
        let unchanged = {
            let current = self.config_tx.borrow();
            *current == next
        };
        if unchanged {
            trace("voice configure unchanged; keeping existing websocket");
            return;
        }
        let _ = self.config_tx.send(next);
    }

    pub fn send_event(&self, payload: Value) {
        let _ = self.outbound_tx.send(payload);
    }
}

/// Держит HTTP-пул тёплым, пока в приложении есть сессия.
///
/// nginx закрывает keepalive-соединение через 180 с, пул reqwest — раньше, и первая
/// же отправка после паузы платит полный TCP+TLS. Замер 2026-09-16 с боевого сервера:
/// 390 мс по холодному соединению против 155 мс по живому — на КАЖДОЕ сообщение после
/// паузы в переписке. Один крошечный публичный запрос в минуту дешевле этого.
///
/// Запрос намеренно без `Authorization`: `/api/version` открыт, а таскать токен в
/// фоновом пинге незачем. Ответ не проверяется — нужен живой сокет, а не данные.
async fn warm_api_connections(config_rx: watch::Receiver<MessageConfig>) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        let (api_base_url, has_session) = {
            let current = config_rx.borrow();
            (
                current.api_base_url.clone(),
                current.auth_token.is_some(),
            )
        };
        if !has_session || api_base_url.trim().is_empty() {
            continue;
        }
        let url = format!(
            "{}/api/version?platform=windows",
            api_base_url.trim_end_matches('/')
        );
        // Оба пула: сообщения уходят через http_client(), остальной API — через
        // api_http_client(), и у каждого своё соединение.
        let _ = api_http_client().get(url.as_str()).send().await;
        let _ = http_client().get(url.as_str()).send().await;
    }
}

pub struct MessageBridge {
    config_tx: watch::Sender<MessageConfig>,
}

impl MessageBridge {
    pub fn new(runtime: Arc<Runtime>, proxy: EventLoopProxy<AppEvent>) -> Arc<Self> {
        let (config_tx, config_rx) = watch::channel(MessageConfig::default());
        let bridge = Arc::new(Self { config_tx });
        let warm_rx = config_rx.clone();
        runtime.spawn(async move {
            run_message_transport(config_rx, proxy).await;
        });
        runtime.spawn(async move {
            warm_api_connections(warm_rx).await;
        });
        bridge
    }

    /// Пересобирает конфиг транспорта из актуального состояния приложения.
    /// Все поля берутся напрямую из `NativeState`, поэтому вызывающему коду
    /// не нужно вручную клонировать каждое из них.
    pub fn configure(&self, state: &NativeState) {
        let ws_url = normalize_voice_ws_url(state.ws_base_url.clone(), Some(state.api_base_url()));
        let auth_token = state
            .auth_token
            .clone()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let next = MessageConfig {
            ws_url,
            api_base_url: state.api_base_url(),
            auth_token,
            current_key: state.current_key.trim().to_string(),
            conversation_keys: state.conversation_keys.clone(),
            current_username: state.current_username.trim().to_string(),
            current_device_id: state.current_device_id.trim().to_string(),
        };
        let unchanged = {
            let current = self.config_tx.borrow();
            *current == next
        };
        if unchanged {
            trace("message configure unchanged; keeping existing websocket");
            return;
        }
        let _ = self.config_tx.send(next);
    }
}

fn user_storage_key(username: &str) -> String {
    username.trim().to_lowercase()
}

/// Перенос копий кеша из native_config.json (до 2026-12-08) в файлы `MessageCache/`:
/// файл аккаунта, которого ещё нет, получает прежнюю копию. Возвращает текст кеша текущего
/// аккаунта для вставки в страницу и ставит в очередь перенос байтов из его файла.
fn legacy_message_cache_to_files(
    by_user: HashMap<String, String>,
    unscoped: Option<String>,
    user_key: &str,
) -> String {
    let mut legacy = by_user;
    if let Some(json) = unscoped.filter(|value| !value.trim().is_empty()) {
        legacy.entry(user_key.to_string()).or_insert(json);
    }
    for (user, json) in legacy {
        let key = attachment_store::storage_key(&user);
        if !attachment_store::cache_file(&key).exists() {
            let _ = attachment_store::write_message_cache(&key, json.trim());
        }
    }
    let text = attachment_store::read_message_cache(&attachment_store::storage_key(user_key));
    schedule_message_cache_migration(user_key);
    text
}

/// Старый файл кеша с байтами вложений внутри — разобрать на потоке кеша (один раз: в
/// файле без байтов это один поиск подстроки).
fn schedule_message_cache_migration(user_key: &str) {
    let key = attachment_store::storage_key(user_key);
    attachment_store::enqueue(move || {
        let _ = attachment_store::migrate_payloads(&key);
    });
}

/// ATTACHMENT_STORE: байты вложений кеша (native/attachment_store.rs). `put`/`drop` без ответа,
/// `list`/`get` — ответом NATIVE_RESPONSE. Всё — на потоке кеша, в порядке прихода.
fn handle_attachment_store(payload: &Value, user_key: String, proxy: &EventLoopProxy<AppEvent>) {
    let op = payload.get("op").and_then(Value::as_str).unwrap_or("").to_string();
    let request_id = payload.get("requestId").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let key = payload.get("key").and_then(Value::as_str).unwrap_or("").to_string();
    let storage = attachment_store::storage_key(&user_key);
    match op.as_str() {
        "put" => {
            let data_url = payload.get("dataUrl").and_then(Value::as_str).unwrap_or("").to_string();
            attachment_store::enqueue(move || {
                if !attachment_store::put(&storage, &key, &data_url) {
                    trace(format!("ATTACHMENT_STORE put rejected bytes={}", data_url.len()));
                }
            });
        }
        "drop" => {
            let keys: Vec<String> = payload
                .get("keys")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            attachment_store::enqueue(move || {
                attachment_store::drop_keys(&storage, &keys);
            });
        }
        "list" => {
            let proxy = proxy.clone();
            attachment_store::enqueue(move || {
                let keys: Vec<String> = attachment_store::keys(&storage).into_iter().collect();
                dispatch_ui_event(&proxy, UiBusEvent::NativeResponse, json!({ "requestId": request_id, "ok": true, "keys": keys }));
            });
        }
        "get" => {
            let proxy = proxy.clone();
            attachment_store::enqueue(move || {
                let response = match attachment_store::get(&storage, &key) {
                    Some(data_url) => json!({ "requestId": request_id, "ok": true, "dataUrl": data_url }),
                    None => json!({ "requestId": request_id, "ok": false, "error": "Нет байтов вложения" }),
                };
                dispatch_ui_event(&proxy, UiBusEvent::NativeResponse, response);
            });
        }
        _ => {
            if !request_id.is_empty() {
                dispatch_ui_event(proxy, UiBusEvent::NativeResponse, json!({ "requestId": request_id, "ok": false, "error": "Неизвестная операция" }));
            }
        }
    }
}

impl NativeState {
    pub fn load() -> Self {
        let root = Self::app_data_dir();
        let _ = fs::create_dir_all(&root);
        let config_path = root.join("native_config.json");
        let background_path = root.join("window_background.txt");
        let persisted = Self::load_config(&config_path).unwrap_or_default();
        let legacy_css_path = root.join("custom_style.css");
        let window_background = fs::read_to_string(&background_path)
            .ok()
            .and_then(|raw| parse_hex_rgb(&raw))
            .or_else(|| {
                fs::read_to_string(&legacy_css_path)
                    .ok()
                    .and_then(|css| legacy_background_rgb(&css))
            });
        let _ = fs::remove_file(&legacy_css_path);
        let current_username = persisted.session_username.clone().unwrap_or_default();
        let user_key = user_storage_key(&current_username);
        // Plain file, not Keychain: both shells run unsandboxed as the same OS user, so
        // this needs no cross-app consent dialog. Consistent with native_config.json's
        // own plaintext fallback tier for secrets.
        //
        // Read on ALL platforms (previously macOS-only, where the Swift client authored the
        // file). Windows/Rust now writes it too (PERSIST_DEVICE_IDENTITY handler), so a
        // rebuild/restart that wipes WebView localStorage re-adopts the same device_id
        // instead of minting a fresh one — the churn that orphaned key envelopes and broke
        // key convergence (envelopes are addressed to a specific recipient_device_id).
        let injected_device_identity: Option<String> = if user_key.is_empty() {
            None
        } else {
            let path = root.join(format!("shared_device_identity_{}.json", user_key));
            fs::read_to_string(&path).ok().and_then(|raw| {
                // Validate before ever splicing into the WebView init script — a
                // corrupt/partial export must not break page load entirely.
                serde_json::from_str::<Value>(&raw).ok().map(|_| raw)
            })
        };
        let legacy_current_key = load_secret_from_keyring("crypto_key_v2")
            .or_else(|| persisted.crypto_key.clone())
            .unwrap_or_default()
            .trim()
            .to_string();
        let current_key = persisted
            .crypto_keys_by_user
            .get(&user_key)
            .cloned()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| legacy_current_key.clone())
            .trim()
            .to_string();
        let auth_token = load_secret_from_keyring("session_token")
            .or_else(|| persisted.session_token.clone())
            .and_then(|token| {
                let trimmed = token.trim().to_string();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed)
                }
            });

        let mut state = Self {
            api_base_url: persisted.api_base_url,
            ws_base_url: persisted.ws_base_url,
            current_username,
            current_device_id: persisted.device_id.unwrap_or_default().trim().to_string(),
            auth_token,
            current_key,
            conversation_keys: persisted
                .conversation_keys_by_user
                .get(&user_key)
                .cloned()
                .filter(|map| !map.is_empty())
                .unwrap_or_else(|| persisted.conversation_keys.clone()),
            window_background,
            pending_outbox: persisted
                .pending_outbox_by_user
                .get(&user_key)
                .cloned()
                .unwrap_or_else(|| persisted.pending_outbox.clone()),
            message_cache_json: legacy_message_cache_to_files(
                persisted.message_cache_by_user,
                persisted.message_cache,
                &user_key,
            ),
            pending_outbox_by_user: persisted.pending_outbox_by_user,
            crypto_keys_by_user: persisted.crypto_keys_by_user,
            conversation_keys_by_user: persisted.conversation_keys_by_user,
            config_path,
            background_path,
            last_written_config: None,
            last_stored_crypto_key: None,
            last_stored_session_token: None,
            injected_device_identity,
        };
        trace(format!(
            "load user={} has_token={} key_set={} pending_count={} config={}",
            state.current_username,
            state.auth_token.is_some(),
            !state.current_key.trim().is_empty(),
            state.pending_outbox.len(),
            state.config_path.display()
        ));
        state.persist_config();
        state
    }

    /// Mirror of the macOS client's NetworkService.clearAllLocalData +
    /// removeSharedDeviceIdentities, driven by the same CLEAR_LOCAL_DATA bridge
    /// message: drops session, crypto keys, conversation keys, pending outbox and
    /// message cache for EVERY account stored here, the keyring copies of the secrets
    /// (which are read back at startup and would otherwise resurrect a dead session),
    /// and the shared_device_identity_*.json exports. Server URLs and custom CSS are
    /// deliberately kept — they are not tied to the wiped database.
    pub(crate) fn clear_all_local_data(&mut self) {
        // Process-global, unlike everything else here, so it is the one thing that
        // used to survive a local-data wipe.
        clear_decrypted_message_caches();
        self.current_username = String::new();
        self.current_device_id = String::new();
        self.auth_token = None;
        self.current_key = String::new();
        self.conversation_keys = HashMap::new();
        self.pending_outbox = Vec::new();
        self.message_cache_json = attachment_store::EMPTY_CACHE.to_string();
        self.pending_outbox_by_user = HashMap::new();
        // Копии кеша и байты вложений всех аккаунтов — после всего, что уже стоит в очереди.
        attachment_store::enqueue(attachment_store::clear_all);
        self.crypto_keys_by_user = HashMap::new();
        self.conversation_keys_by_user = HashMap::new();
        self.injected_device_identity = None;

        // Passing None deletes the entry; the cached "already stored" values must go
        // too, or store_secret_if_changed would treat a later write as a no-op.
        let _ = store_secret_in_keyring("crypto_key_v2", None);
        let _ = store_secret_in_keyring("session_token", None);
        self.last_stored_crypto_key = None;
        self.last_stored_session_token = None;

        let root = Self::app_data_dir();
        if let Ok(entries) = fs::read_dir(&root) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with("shared_device_identity_") && name.ends_with(".json") {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        self.persist_config();
        trace("clear_all_local_data done");
    }

    pub(crate) fn app_data_dir() -> PathBuf {
        #[cfg(target_os = "windows")]
        {
            std::env::var_os("LOCALAPPDATA")
                .or_else(|| std::env::var_os("APPDATA"))
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir)
                .join("ZaliMessenger")
        }
        #[cfg(target_os = "macos")]
        {
            // LOCALAPPDATA/APPDATA do not exist on macOS; without this branch the
            // config landed in temp_dir() and was wiped by the OS between launches.
            std::env::var_os("HOME")
                .map(|home| {
                    PathBuf::from(home)
                        .join("Library")
                        .join("Application Support")
                })
                .unwrap_or_else(std::env::temp_dir)
                .join("ZaliMessenger")
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            std::env::var_os("XDG_DATA_HOME")
                .map(PathBuf::from)
                .or_else(|| {
                    std::env::var_os("HOME")
                        .map(|home| PathBuf::from(home).join(".local").join("share"))
                })
                .unwrap_or_else(std::env::temp_dir)
                .join("ZaliMessenger")
        }
    }

    fn load_config(path: &Path) -> Option<PersistedConfig> {
        let raw = fs::read_to_string(path).ok()?;
        serde_json::from_str(&raw).ok()
    }

    fn update_scoped_maps_for_current_user(&mut self) {
        let user_key = user_storage_key(&self.current_username);
        if user_key.is_empty() {
            return;
        }
        self.pending_outbox_by_user
            .insert(user_key.clone(), self.pending_outbox.clone());
        if self.current_key.trim().is_empty() {
            self.crypto_keys_by_user.remove(&user_key);
        } else {
            self.crypto_keys_by_user
                .insert(user_key.clone(), self.current_key.clone());
        }
        self.conversation_keys_by_user
            .insert(user_key, self.conversation_keys.clone());
    }

    fn load_scoped_state_for_current_user(&mut self, legacy_fallback: bool) {
        let user_key = user_storage_key(&self.current_username);
        if user_key.is_empty() {
            return;
        }
        self.current_key = self
            .crypto_keys_by_user
            .get(&user_key)
            .cloned()
            .filter(|value| !value.trim().is_empty())
            .or_else(|| {
                if legacy_fallback {
                    Some(self.current_key.clone()).filter(|value| !value.trim().is_empty())
                } else {
                    None
                }
            })
            .unwrap_or_default();
        self.conversation_keys = self
            .conversation_keys_by_user
            .get(&user_key)
            .cloned()
            .filter(|map| !map.is_empty())
            .or_else(|| {
                if legacy_fallback && !self.conversation_keys.is_empty() {
                    Some(self.conversation_keys.clone())
                } else {
                    None
                }
            })
            .unwrap_or_default();
        self.pending_outbox = self
            .pending_outbox_by_user
            .get(&user_key)
            .cloned()
            .unwrap_or_default();
        self.message_cache_json = attachment_store::read_message_cache(&attachment_store::storage_key(&user_key));
        schedule_message_cache_migration(&user_key);
        self.update_scoped_maps_for_current_user();
    }

    fn persist_config(&mut self) {
        // Was: two unconditional credential-store writes per call. Windows Credential
        // Manager round trips are slow and this runs on the UI thread on every save,
        // including the message-cache save that fires after each received message —
        // while the secrets themselves change only at login/logout/key rotation.
        let key_ref = if self.current_key.trim().is_empty() {
            None
        } else {
            Some(self.current_key.clone())
        };
        let token_ref = self.auth_token.clone();
        let keyring_key_ok = self.store_secret_if_changed("crypto_key_v2", key_ref.as_deref());
        let keyring_token_ok = self.store_secret_if_changed("session_token", token_ref.as_deref());

        // The per-user maps used to be cloned wholesale and then have the current
        // user's entries inserted. That insert is exactly what
        // update_scoped_maps_for_current_user does in place, so doing it here first
        // lets the payload borrow the real maps and copy nothing.
        self.update_scoped_maps_for_current_user();

        let payload = PersistedConfigRef {
            api_base_url: self.api_base_url.as_deref(),
            ws_base_url: self.ws_base_url.as_deref(),
            crypto_key: if keyring_key_ok || self.current_key.trim().is_empty() {
                None
            } else {
                Some(self.current_key.as_str())
            },
            session_username: Some(self.current_username.as_str()),
            session_token: if keyring_token_ok {
                None
            } else {
                self.auth_token
                    .as_deref()
                    .filter(|value| !value.trim().is_empty())
            },
            device_id: if self.current_device_id.trim().is_empty() {
                None
            } else {
                Some(self.current_device_id.as_str())
            },
            conversation_keys: &self.conversation_keys,
            pending_outbox: &self.pending_outbox,
            pending_outbox_by_user: &self.pending_outbox_by_user,
            crypto_keys_by_user: &self.crypto_keys_by_user,
            conversation_keys_by_user: &self.conversation_keys_by_user,
        };
        // Compact rather than pretty: nothing reads this file by eye.
        let Ok(json) = serde_json::to_string(&payload) else {
            return;
        };
        if self.last_written_config.as_deref() == Some(json.as_str()) {
            return;
        }
        if fs::write(&self.config_path, &json).is_ok() {
            self.last_written_config = Some(json);
        } else {
            self.last_written_config = None;
        }
        trace(format!(
            "persist_config user={} has_token={} key_set={} pending_count={} config={}",
            self.current_username,
            self.auth_token.is_some(),
            !self.current_key.trim().is_empty(),
            self.pending_outbox.len(),
            self.config_path.display()
        ));
    }

    /// `store_secret_in_keyring`, skipped when the value is already what we stored in
    /// this process. Returns the same "did the keyring take it" answer as a real write
    /// would, so the caller's decision to leave the secret out of the plaintext config
    /// file is unchanged.
    fn store_secret_if_changed(&mut self, name: &str, value: Option<&str>) -> bool {
        let normalized = value
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let slot = match name {
            "crypto_key_v2" => &mut self.last_stored_crypto_key,
            "session_token" => &mut self.last_stored_session_token,
            _ => {
                return store_secret_in_keyring(name, value);
            }
        };
        if let Some(previous) = slot.as_ref() {
            if *previous == normalized {
                // Nothing to write; the earlier write is what made this cache non-None,
                // and it succeeded (failures are not cached below).
                return true;
            }
        }
        let ok = store_secret_in_keyring(name, value);
        *slot = if ok { Some(normalized) } else { None };
        ok
    }

    fn persist_pending_outbox(&mut self, items: Vec<Value>) {
        self.pending_outbox = items;
        self.update_scoped_maps_for_current_user();
        trace(format!(
            "persist_pending_outbox count={} user={}",
            self.pending_outbox.len(),
            self.current_username
        ));
        self.persist_config();
    }

    /// Текстовая копия кеша — в свой файл на потоке кеша, не в native_config.json: тот
    /// переписывался целиком (ключи, очередь, копии всех аккаунтов) на каждое сохранение.
    fn persist_message_cache(&mut self, json: String) {
        if json.trim().is_empty() {
            return;
        }
        let key = attachment_store::storage_key(&user_storage_key(&self.current_username));
        trace(format!(
            "persist_message_cache bytes={} user={}",
            json.len(),
            self.current_username
        ));
        self.message_cache_json = json.clone();
        attachment_store::enqueue(move || {
            if !attachment_store::write_message_cache(&key, &json) {
                trace(format!("persist_message_cache rejected bytes={}", json.len()));
            }
        });
    }

    // Write the JS-authored device identity to shared_device_identity_{user}.json next to
    // native_config.json. Read back by NativeState::load()'s injected_device_identity on the
    // next launch. Validates the JSON and requires a non-empty username + deviceId so a
    // pre-auth/garbage payload never overwrites a good file. See the PERSIST_DEVICE_IDENTITY
    // IPC handler and interface.js persistDeviceIdentityToNative.
    fn persist_shared_device_identity(&self, username: &str, identity_json: &str) {
        let user_key = user_storage_key(username);
        if user_key.is_empty() || identity_json.trim().is_empty() {
            return;
        }
        let parsed = match serde_json::from_str::<Value>(identity_json) {
            Ok(value) => value,
            Err(error) => {
                trace(format!(
                    "persist_shared_device_identity invalid json err={}",
                    error
                ));
                return;
            }
        };
        let device_id = parsed
            .get("deviceId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if device_id.is_empty() {
            return;
        }
        let Some(root) = self.config_path.parent() else {
            return;
        };
        let path = root.join(format!("shared_device_identity_{}.json", user_key));
        match fs::write(&path, identity_json) {
            Ok(_) => trace(format!(
                "persist_shared_device_identity user={} device_id={}",
                user_key, device_id
            )),
            Err(error) => trace(format!(
                "persist_shared_device_identity write failed user={} err={}",
                user_key, error
            )),
        }
    }

    pub fn initialization_script(&self) -> String {
        trace(format!(
            "initialization_script user={} has_token={} key_set={} pending_count={}",
            self.current_username,
            self.auth_token.is_some(),
            !self.current_key.trim().is_empty(),
            self.pending_outbox.len()
        ));
        let mut script = String::new();

        let config = json!({
            "apiBaseUrl": self.api_base_url.clone().unwrap_or_default(),
            "wsBaseUrl": self.ws_base_url.clone().unwrap_or_default(),
        });
        if let Ok(json) = serde_json::to_string(&config) {
            script.push_str(&format!("window.__ZALI_CONFIG = {};\n", json));
        }

        script.push_str(&format!(
            "window.__ZALI_BRIDGE_PROTOCOL__ = {};\n",
            BRIDGE_PROTOCOL_JSON
        ));

        if let Ok(json) = serde_json::to_string(&self.native_capabilities()) {
            script.push_str(&format!("window.__ZALI_NATIVE_CAPS__ = {};\n", json));
        }
        if let Ok(version_json) = serde_json::to_string(APP_DISPLAY_VERSION) {
            script.push_str(&format!(
                "window.__ZALI_NATIVE_APP_VERSION = {}; window.__ZALI_NATIVE_PLATFORM = \"windows\";\n",
                version_json
            ));
        }

        if !self.current_key.trim().is_empty() {
            if let Ok(json) = serde_json::to_string(&self.current_key) {
                script.push_str(&format!("window.__ZALI_SAVED_KEY = {};\n", json));
            }
        }
        if let Ok(json) = serde_json::to_string(&self.conversation_keys) {
            script.push_str(&format!("window.__ZALI_CONVERSATION_KEYS = {};\n", json));
        }

        if let Some(raw) = &self.injected_device_identity {
            // JS only consumes this if it has no device identity of its own yet
            // (loadDeviceIdentity's injected-fallback) — safe to always inject.
            script.push_str(&format!(
                "window.__ZALI_INJECTED_DEVICE_IDENTITY = {};\n",
                raw
            ));
        }
        // Stamps whose account the two injections above belong to. Both are read from
        // the LAST logged-in user's storage and then live for the whole life of the
        // document, while applySession only swaps the in-page session — so signing in
        // as someone else afterwards used to merge the previous account's conversation
        // keys into the new one's store and hand it the previous account's device
        // identity, private ECDH key included. The shared UI refuses injected material
        // stamped for a different account — see injectedMaterialMatchesAccount() in
        // web/src/interface/key_resolution.js.
        let injected_for_user = self.current_username.trim().to_lowercase();
        if !injected_for_user.is_empty() {
            if let Ok(json) = serde_json::to_string(&injected_for_user) {
                script.push_str(&format!("window.__ZALI_INJECTED_FOR_USER = {};\n", json));
            }
        }

        let session = json!({
            "username": self.current_username,
            "token": self.auth_token.clone().unwrap_or_default(),
            "guest": self.auth_token.as_ref().map(|t| t.trim().is_empty()).unwrap_or(true),
        });
        if let Ok(json) = serde_json::to_string(&session) {
            script.push_str(&format!("window.__ZALI_SAVED_SESSION = {};\n", json));
        }

        if let Ok(json) = serde_json::to_string(&self.pending_outbox) {
            script.push_str(&format!("window.__ZALI_PENDING_OUTBOX = {};\n", json));
        } else {
            script.push_str("window.__ZALI_PENDING_OUTBOX = [];\n");
        }

        if let Ok(json) = serde_json::to_string(&self.message_cache_json) {
            script.push_str(&format!("window.__ZALI_MESSAGE_CACHE = {};\n", json));
        } else {
            script.push_str(
                "window.__ZALI_MESSAGE_CACHE = \"{\\\"chats\\\":{},\\\"serverChats\\\":{}}\";\n",
            );
        }

        script
    }

    pub fn api_base_url(&self) -> String {
        self.api_base_url
            .clone()
            .filter(|value| !value.trim().is_empty())
            .or_else(|| {
                std::env::var("ZALI_API_BASE_URL")
                    .ok()
                    .filter(|value| !value.trim().is_empty())
            })
            .unwrap_or_else(|| "https://msgs.zalikus.org".to_string())
    }

    fn native_capabilities(&self) -> NativeCapabilities {
        NativeCapabilities::default()
    }
}

fn script_eval_command(command: &str, payload: Value) -> String {
    let command_literal = json_string_literal(command);
    let payload_literal = payload.to_string();
    format!(
        "window.loader?.bus?.send({}, {});",
        command_literal, payload_literal
    )
}

/// Диалоги и события для аддонов хаба (native/addon_elevated.rs).
struct ShellAddonHost {
    proxy: EventLoopProxy<AppEvent>,
}

impl AddonHost for ShellAddonHost {
    /// Системное окно «Да/Нет» поверх всего, «Нет» по умолчанию. Вызывается из
    /// пула блокирующих задач, поэтому поток окна не ждёт ответа.
    #[cfg(target_os = "windows")]
    fn confirm(&self, title: &str, message: &str) -> bool {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_SETFOREGROUND, MB_TOPMOST, MB_YESNO,
        };
        let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
        let text = wide(message);
        let caption = wide(title);
        let answer = unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                caption.as_ptr(),
                MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 | MB_TOPMOST | MB_SETFOREGROUND,
            )
        };
        answer == IDYES
    }

    /// Экспериментальный macOS Rust-шелл диалога не умеет — и повышенные права
    /// там не объявлены (NativeCapabilities::addon_fs и др.).
    #[cfg(not(target_os = "windows"))]
    fn confirm(&self, _title: &str, _message: &str) -> bool {
        false
    }

    fn emit(&self, payload: Value) {
        dispatch_ui_event(&self.proxy, UiBusEvent::AddonEvent, payload);
    }
}

fn dispatch_ui_event(proxy: &EventLoopProxy<AppEvent>, event: UiBusEvent, payload: Value) {
    let command = format!("zali_interface:{}", event.as_str());
    let _ = proxy.send_event(AppEvent::EvaluateScript(script_eval_command(
        &command, payload,
    )));
}

/// Адрес сервера приходит из JS, а с ним уходит Bearer-токен. Открытый http/ws
/// допустим только для локальной/частной сети (свой сервер в LAN).
fn acceptable_base_url(value: &str, secure: &str, plain: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(value.trim()) else {
        return false;
    };
    let scheme = url.scheme();
    if scheme == secure {
        return url.host_str().is_some();
    }
    if scheme != plain {
        return false;
    }
    let Some(host) = url.host_str().map(|h| h.trim_matches(|c| c == '[' || c == ']').to_lowercase()) else {
        return false;
    };
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip.is_private() || ip.is_loopback(),
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback(),
        Err(_) => host == "localhost" || host.ends_with(".local") || host.ends_with(".localhost"),
    }
}

pub fn handle_ipc_message(
    message: String,
    state: Arc<Mutex<NativeState>>,
    voice_bridge: Arc<VoiceBridge>,
    message_bridge: Arc<MessageBridge>,
    runtime: Arc<Runtime>,
    proxy: EventLoopProxy<AppEvent>,
) {
    let parsed = serde_json::from_str::<Value>(&message).ok();
    let Some(payload) = parsed else {
        return;
    };

    // Только наш верхний фрейм: см. native/frame_guard.rs.
    if !bridge_nonce_matches(&payload) {
        trace("IPC rejected: missing or wrong bridgeNonce");
        return;
    }

    let Some(kind_name) = payload.get("type").and_then(Value::as_str) else {
        return;
    };

    let Some(kind) = parse_bridge_protocol_message_type(kind_name) else {
        trace(format!("IPC unknown type kind={}", kind_name));
        return;
    };

    match kind {
        BridgeProtocolMessageType::ClearLocalData => {
            trace("IPC CLEAR_LOCAL_DATA");
            if let Ok(mut guard) = state.lock() {
                guard.clear_all_local_data();
            }
        }
        BridgeProtocolMessageType::WebLog => {
            // Строки трассы и журнала веба (native_bridge.js mirrorLogToNative): WebView2
            // не отдаёт console.* шеллу, без этого их не было в zali-win.log вовсе.
            // Уровень от веба: WARN/ERROR попадают ещё и в zali-win-errors.log.
            for line in payload.get("lines").and_then(Value::as_array).into_iter().flatten().take(500) {
                let text: String = line.get("text").and_then(Value::as_str).unwrap_or("").chars().take(4000).collect();
                if text.is_empty() {
                    continue;
                }
                match line.get("level").and_then(Value::as_str).unwrap_or("INFO") {
                    "ERROR" => tracing::error!(target: "web", "{}", text),
                    "WARN" => tracing::warn!(target: "web", "{}", text),
                    _ => tracing::info!(target: "web", "{}", text),
                }
            }
        }
        BridgeProtocolMessageType::SetAppearance => {
            if let Some(rgb) = payload
                .get("background")
                .and_then(Value::as_str)
                .and_then(parse_hex_rgb)
            {
                if let Ok(mut guard) = state.lock() {
                    guard.remember_window_background(rgb);
                }
                let _ = proxy.send_event(AppEvent::SetWindowBackground(rgb));
            }
        }
        BridgeProtocolMessageType::DownloadMessageAttachment => {
            let text = |name: &str| payload.get(name).and_then(Value::as_str).unwrap_or("").trim().to_string();
            let request = messages::AttachmentRequest {
                message_id: text("messageId"),
                request_id: text("requestId"),
                archive_path: text("archivePath"),
                name: text("name"),
                size: payload.get("size").and_then(Value::as_i64).unwrap_or(-1),
                mode: text("mode"),
                folder: text("folder"),
            };
            if request.message_id.is_empty() {
                if !request.request_id.is_empty() {
                    dispatch_ui_event(
                        &proxy,
                        UiBusEvent::NativeResponse,
                        json!({ "requestId": request.request_id, "ok": false, "error": "Не указано сообщение" }),
                    );
                }
                return;
            }
            let sender = text("sender");
            let receiver = text("receiver");
            let server_id = text("serverId");
            let channel_id = text("channelId");
            let snapshot = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                (
                    guard.api_base_url(),
                    guard.auth_token.clone(),
                    guard.current_device_id.clone(),
                    guard.current_key.clone(),
                    guard.conversation_keys.clone(),
                    guard.current_username.trim().to_string(),
                )
            };
            // Ключи — те же кандидаты, что у истории этой переписки (см. candidate_message_keys).
            let record = json!({ "sender": sender, "receiver": receiver });
            let (scope_server, scope_channel) = if !server_id.is_empty() && !channel_id.is_empty() {
                (Some(server_id.as_str()), Some(channel_id.as_str()))
            } else {
                (None, None)
            };
            let keys = candidate_message_keys(
                &snapshot.3,
                &snapshot.4,
                &snapshot.5,
                &record,
                scope_server,
                scope_channel,
            );
            let session = ApiSession {
                api_base_url: snapshot.0,
                auth_token: snapshot.1,
                device_id: snapshot.2,
            };
            let proxy = proxy.clone();
            runtime.spawn(async move {
                messages::download_message_attachment(session, keys, request, proxy).await;
            });
        }
        BridgeProtocolMessageType::DownloadAttachment => {
            let data_url = payload
                .get("dataUrl")
                .or_else(|| payload.get("data_url"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let filename = payload
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or("attachment")
                .to_string();
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let mode = payload.get("mode").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let folder = payload.get("folder").and_then(Value::as_str).unwrap_or("").to_string();

            if data_url.trim().is_empty() {
                trace("DOWNLOAD_ATTACHMENT skipped: empty dataUrl");
                if !request_id.is_empty() {
                    dispatch_ui_event(&proxy, UiBusEvent::NativeResponse, json!({ "requestId": request_id, "ok": false, "error": "Пустое вложение" }));
                }
                return;
            }

            // Диалог «Сохранить как…» модальный: не в потоке окна и не в потоке IPC.
            let proxy = proxy.clone();
            let spawned = std::thread::Builder::new().name("zali-download".into()).spawn(move || {
                match save_attachment(&data_url, &filename, &mode, &folder) {
                    Ok(saved) => {
                        trace(format!(
                            "DOWNLOAD_ATTACHMENT saved filename={} path={}",
                            filename,
                            saved.path.display()
                        ));
                        if !request_id.is_empty() {
                            let response = json!({
                                "requestId": request_id,
                                "ok": true,
                                "data": {
                                    "path": saved.path.to_string_lossy(),
                                    "name": saved.name,
                                    "folder": saved.folder.to_string_lossy(),
                                },
                            });
                            dispatch_ui_event(&proxy, UiBusEvent::NativeResponse, response);
                        }
                    }
                    Err(error) => {
                        trace(format!("DOWNLOAD_ATTACHMENT failed filename={} err={}", filename, error));
                        if !request_id.is_empty() {
                            dispatch_ui_event(
                                &proxy,
                                UiBusEvent::NativeResponse,
                                json!({ "requestId": request_id, "ok": false, "error": error }),
                            );
                        } else if error != "cancelled" {
                            let log = format!(
                                "window.addLog({}, {});",
                                json_string_literal("ERROR"),
                                json_string_literal(&format!("Не удалось сохранить вложение: {}", error))
                            );
                            let _ = proxy.send_event(AppEvent::EvaluateScript(log));
                        }
                    }
                }
            });
            if spawned.is_err() {
                trace("DOWNLOAD_ATTACHMENT: не удалось запустить поток сохранения");
            }
        }
        BridgeProtocolMessageType::PickDownloadFolderRequest => {
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let current = payload.get("current").and_then(Value::as_str).unwrap_or("").to_string();
            let proxy = proxy.clone();
            let _ = std::thread::Builder::new().name("zali-pick-folder".into()).spawn(move || {
                let current_path = std::path::PathBuf::from(current.trim());
                let start = (!current.trim().is_empty()).then_some(current_path.as_path());
                let response = match file_dialog::pick_folder(start) {
                    Ok(path) => json!({
                        "requestId": request_id,
                        "ok": true,
                        // Пустой путь — человек закрыл диалог, ничего не менять.
                        "data": { "path": path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default() },
                    }),
                    Err(error) => json!({ "requestId": request_id, "ok": false, "error": error }),
                };
                dispatch_ui_event(&proxy, UiBusEvent::NativeResponse, response);
            });
        }
        BridgeProtocolMessageType::OpenExternalUrl => {
            let url = payload
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let lower = url.to_ascii_lowercase();
            // Кроме http(s) — только страница параметров микрофона Windows (кнопка под ошибкой
            // в звонке): прочие схемы запускали бы на машине что угодно.
            let allowed = lower.starts_with("http://")
                || lower.starts_with("https://")
                || lower == "ms-settings:privacy-microphone";
            if !allowed {
                trace(format!("OPEN_EXTERNAL_URL rejected non-http url={}", url));
                return;
            }
            match open_external_url(&url) {
                Ok(_) => trace(format!("OPEN_EXTERNAL_URL opened url={}", url)),
                Err(error) => trace(format!(
                    "OPEN_EXTERNAL_URL failed url={} err={}",
                    url, error
                )),
            }
        }
        BridgeProtocolMessageType::AuthRequest => {
            let mode = payload
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("login")
                .trim()
                .to_lowercase();
            let auth_payload = match serde_json::from_value::<AuthRequestPayload>(payload.clone()) {
                Ok(value) => value,
                Err(error) => {
                    trace(format!("AUTH_REQUEST payload_error err={}", error));
                    dispatch_ui_event(
                        &proxy,
                        UiBusEvent::AuthResponse,
                        json!({
                            "requestId": payload.get("requestId").or_else(|| payload.get("request_id")).and_then(Value::as_str).unwrap_or("").trim(),
                            "ok": false,
                            "error": "Не удалось связаться с сервером",
                        }),
                    );
                    return;
                }
            };
            let request_id = payload
                .get("requestId")
                .or_else(|| payload.get("request_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();

            let has_body = auth_payload
                .body
                .as_deref()
                .map(|b| !b.trim().is_empty())
                .unwrap_or(false);
            if auth_payload.username.trim().is_empty()
                || (auth_payload.password.is_empty() && !has_body)
                || request_id.is_empty()
            {
                trace("AUTH_REQUEST skipped: missing username/password/requestId");
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::AuthResponse,
                    json!({
                        "requestId": request_id,
                        "ok": false,
                        "error": "Не удалось связаться с сервером",
                    }),
                );
                return;
            }

            let api_base_url = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                guard.api_base_url()
            };
            let proxy = proxy.clone();
            runtime.spawn(async move {
                perform_auth_request(
                    api_base_url,
                    mode,
                    auth_payload.username,
                    auth_payload.password,
                    auth_payload.body,
                    request_id,
                    proxy,
                )
                .await;
            });
        }
        BridgeProtocolMessageType::ApiRequest => {
            let request_id = payload
                .get("requestId")
                .or_else(|| payload.get("request_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let method = payload
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("GET")
                .trim()
                .to_string();
            let path = payload
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let headers = payload.get("headers").cloned().unwrap_or_else(|| json!({}));
            let body = payload
                .get("body")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let include_device_id = payload
                .get("includeDeviceId")
                .or_else(|| payload.get("include_device_id"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let (api_base_url, auth_token, device_id) = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                (
                    guard.api_base_url(),
                    guard.auth_token.clone(),
                    guard.current_device_id.clone(),
                )
            };

            if request_id.is_empty() || path.is_empty() {
                trace("API_REQUEST skipped: empty requestId/path");
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({
                        "requestId": request_id,
                        "ok": false,
                        "error": "Некорректный API запрос",
                    }),
                );
                return;
            }

            let timeout = api_request_timeout(payload.get("timeoutMs").and_then(Value::as_f64));
            let proxy = proxy.clone();
            runtime.spawn(async move {
                match perform_api_request_with_timeout(
                    ApiSession {
                        api_base_url,
                        auth_token,
                        device_id,
                    },
                    method,
                    path,
                    headers,
                    body,
                    include_device_id,
                    timeout,
                )
                .await
                {
                    Ok(data) => dispatch_ui_event(
                        &proxy,
                        UiBusEvent::NativeResponse,
                        json!({
                            "requestId": request_id,
                            "ok": true,
                            "data": data,
                        }),
                    ),
                    Err(error) => dispatch_ui_event(
                        &proxy,
                        UiBusEvent::NativeResponse,
                        json!({
                            "requestId": request_id,
                            "ok": false,
                            "error": error,
                        }),
                    ),
                }
            });
        }
        BridgeProtocolMessageType::AddonRequest => {
            // Файлы до 32 МБ — с диска в пуле блокирующих задач, не в потоке окна.
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let host: Arc<dyn AddonHost> = Arc::new(ShellAddonHost { proxy: proxy.clone() });
            let proxy = proxy.clone();
            runtime.spawn_blocking(move || {
                let response = match handle_addon_request_with_host(host, &addons_root(), &payload) {
                    Ok(data) => json!({ "requestId": request_id, "ok": true, "data": data }),
                    Err(error) => json!({ "requestId": request_id, "ok": false, "error": error }),
                };
                dispatch_ui_event(&proxy, UiBusEvent::NativeResponse, response);
            });
        }
        BridgeProtocolMessageType::GameDetectorConfig => {
            // Игровой статус: веб включает опрос процессов и присылает каталог игр.
            // Ответа нет — результат приходит событием native_game_activity.
            let enabled = payload
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let games = payload
                .get("games")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            game_detector::configure(&proxy, enabled, &games);
        }
        BridgeProtocolMessageType::ControlRequest => {
            // Карточка «Управление из терминала»: status | enable | disable | rotate.
            // Токен создаёт и сверяет оболочка (native/control.rs).
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let op = payload.get("op").and_then(Value::as_str).unwrap_or("status").trim().to_string();
            let status = control::handle(&op);
            dispatch_ui_event(
                &proxy,
                UiBusEvent::NativeResponse,
                json!({ "requestId": request_id, "ok": true, "data": status }),
            );
        }
        BridgeProtocolMessageType::AutostartRequest => {
            // No `enabled` = the settings card asking what the state is; a boolean sets
            // it. A few registry calls — answered inline, no runtime task needed.
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let result = match payload.get("enabled").and_then(Value::as_bool) {
                Some(enabled) => set_autostart(enabled),
                None => Ok(autostart_status()),
            };
            let response = match result {
                Ok(status) => json!({ "requestId": request_id, "ok": true, "data": status }),
                Err(error) => json!({ "requestId": request_id, "ok": false, "error": error }),
            };
            dispatch_ui_event(&proxy, UiBusEvent::NativeResponse, response);
        }
        BridgeProtocolMessageType::DownloadUpdateRequest => {
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let url = payload
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let sha256 = payload
                .get("sha256")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if request_id.is_empty() || url.is_empty() || sha256.len() != 64 {
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({ "requestId": request_id, "ok": false, "error": "Некорректные параметры обновления" }),
                );
                return;
            }
            let field = |key: &str| payload.get(key).and_then(Value::as_str).unwrap_or("").trim().to_string();
            if !crate::native::updates::is_newer_version(&field("version"), APP_DISPLAY_VERSION) {
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({ "requestId": request_id, "ok": false, "error": "Это не более новая версия — загрузка отменена" }),
                );
                return;
            }
            if !crate::native::updates::verify_release_signature(&field("version"), &sha256, &url, &field("signature")) {
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({ "requestId": request_id, "ok": false, "error": "Обновление не подписано разработчиками — загрузка отменена" }),
                );
                return;
            }
            let proxy_for_task = proxy.clone();
            let sha_for_install = sha256.clone();
            runtime.spawn(async move {
                match download_update(url, sha256, proxy_for_task.clone()).await {
                    Ok(path) => {
                        crate::native::updates::set_pending_update_sha(Some(sha_for_install));
                        set_pending_update_path(Some(path));
                        dispatch_ui_event(
                            &proxy_for_task,
                            UiBusEvent::NativeResponse,
                            json!({ "requestId": request_id, "ok": true, "data": {} }),
                        );
                    }
                    Err(error) => dispatch_ui_event(
                        &proxy_for_task,
                        UiBusEvent::NativeResponse,
                        json!({ "requestId": request_id, "ok": false, "error": error }),
                    ),
                }
            });
        }
        BridgeProtocolMessageType::InstallUpdateRequest => {
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let Some(path) = pending_update_path() else {
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({ "requestId": request_id, "ok": false, "error": "Обновление ещё не загружено" }),
                );
                return;
            };
            if let Err(error) = install_and_relaunch(path, proxy.clone()) {
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({ "requestId": request_id, "ok": false, "error": error }),
                );
            }
        }
        BridgeProtocolMessageType::AddContactRequest
        | BridgeProtocolMessageType::RemoveContactRequest => {
            let username = payload
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let request_id = payload
                .get("requestId")
                .or_else(|| payload.get("request_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();

            let (api_base_url, auth_token) = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                (guard.api_base_url(), guard.auth_token.clone())
            };

            if username.is_empty() || request_id.is_empty() {
                trace("CONTACT_REQUEST skipped: empty username/requestId");
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({
                        "requestId": request_id,
                        "ok": false,
                        "error": "Не удалось выполнить операцию",
                    }),
                );
                return;
            }

            if auth_token
                .as_ref()
                .map(|value| value.trim().is_empty())
                .unwrap_or(true)
            {
                trace("CONTACT_REQUEST skipped: missing session token");
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({
                        "requestId": request_id,
                        "ok": false,
                        "error": "Сначала войдите в аккаунт",
                    }),
                );
                return;
            }

            let add = matches!(kind, BridgeProtocolMessageType::AddContactRequest);
            let device_id = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                guard.current_device_id.clone()
            };
            let proxy = proxy.clone();
            runtime.spawn(async move {
                match perform_contacts_request(api_base_url, auth_token, device_id, username, add)
                    .await
                {
                    Ok(contacts) => dispatch_ui_event(
                        &proxy,
                        UiBusEvent::NativeResponse,
                        json!({
                            "requestId": request_id,
                            "ok": true,
                            "data": {
                                "contacts": contacts,
                            },
                        }),
                    ),
                    Err(error) => dispatch_ui_event(
                        &proxy,
                        UiBusEvent::NativeResponse,
                        json!({
                            "requestId": request_id,
                            "ok": false,
                            "error": error,
                        }),
                    ),
                }
            });
        }
        BridgeProtocolMessageType::UploadAvatarRequest
        | BridgeProtocolMessageType::DeleteAvatarRequest => {
            let request_id = payload
                .get("requestId")
                .or_else(|| payload.get("request_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let (api_base_url, auth_token, current_username) = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                (
                    guard.api_base_url(),
                    guard.auth_token.clone(),
                    guard.current_username.clone(),
                )
            };
            let device_id = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                guard.current_device_id.clone()
            };

            if request_id.is_empty() {
                trace("AVATAR_REQUEST skipped: empty requestId");
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({
                        "requestId": request_id,
                        "ok": false,
                        "error": "Не удалось выполнить операцию",
                    }),
                );
                return;
            }

            if auth_token
                .as_ref()
                .map(|value| value.trim().is_empty())
                .unwrap_or(true)
            {
                trace("AVATAR_REQUEST skipped: missing session token");
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({
                        "requestId": request_id,
                        "ok": false,
                        "error": "Сначала войдите в аккаунт",
                    }),
                );
                return;
            }

            let deleted = matches!(kind, BridgeProtocolMessageType::DeleteAvatarRequest);
            let data_url = payload
                .get("dataUrl")
                .or_else(|| payload.get("data_url"))
                .and_then(Value::as_str)
                .map(|value| value.to_string());
            let mime_type = payload
                .get("mimeType")
                .or_else(|| payload.get("mime_type"))
                .and_then(Value::as_str)
                .map(|value| value.to_string());
            let filename = payload
                .get("filename")
                .and_then(Value::as_str)
                .map(|value| value.to_string());
            let proxy = proxy.clone();
            runtime.spawn(async move {
                match perform_avatar_request(
                    api_base_url,
                    auth_token,
                    device_id,
                    if deleted {
                        "delete".to_string()
                    } else {
                        "upload".to_string()
                    },
                    data_url,
                    mime_type,
                    filename,
                )
                .await
                {
                    Ok(()) => {
                        dispatch_ui_event(
                            &proxy,
                            UiBusEvent::NativeResponse,
                            json!({
                                "requestId": request_id,
                                "ok": true,
                                "data": {
                                    "username": current_username,
                                },
                            }),
                        );
                        dispatch_ui_event(
                            &proxy,
                            UiBusEvent::AvatarUpdated,
                            json!({
                                "username": current_username,
                            "deleted": deleted,
                            }),
                        );
                    }
                    Err(error) => dispatch_ui_event(
                        &proxy,
                        UiBusEvent::NativeResponse,
                        json!({
                            "requestId": request_id,
                            "ok": false,
                            "error": error,
                        }),
                    ),
                }
            });
        }
        BridgeProtocolMessageType::LoadAvatarRequest => {
            let request_id = payload
                .get("requestId")
                .or_else(|| payload.get("request_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let username = payload
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let (api_base_url, auth_token) = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                (guard.api_base_url(), guard.auth_token.clone())
            };

            if request_id.is_empty() || username.is_empty() {
                trace("LOAD_AVATAR_REQUEST skipped: empty requestId/username");
                dispatch_ui_event(
                    &proxy,
                    UiBusEvent::NativeResponse,
                    json!({
                        "requestId": request_id,
                        "ok": false,
                        "error": "Не удалось загрузить аватар",
                    }),
                );
                return;
            }

            let proxy = proxy.clone();
            runtime.spawn(async move {
                match perform_avatar_fetch(api_base_url, auth_token, username.clone()).await {
                    Ok(payload) => dispatch_ui_event(
                        &proxy,
                        UiBusEvent::NativeResponse,
                        json!({
                            "requestId": request_id,
                            "ok": true,
                            "data": payload,
                        }),
                    ),
                    Err(error) => dispatch_ui_event(
                        &proxy,
                        UiBusEvent::NativeResponse,
                        json!({
                            "requestId": request_id,
                            "ok": false,
                            "error": error,
                        }),
                    ),
                }
            });
        }
        BridgeProtocolMessageType::LoadOlderHistory => {
            let read = |name: &str| {
                payload
                    .get(name)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string()
            };
            let limit = messages::history_limit(&payload);
            let request_id = read("requestId");
            let history_page = read("historyPage");
            let server_id = read("serverId");
            let channel_id = read("channelId");
            let peer = read("peer");
            let target = if !server_id.is_empty() && !channel_id.is_empty() {
                messages::OlderTarget::Channel { server_id, channel_id }
            } else if !peer.is_empty() {
                messages::OlderTarget::Direct { peer }
            } else {
                trace("LOAD_OLDER_HISTORY skipped: no peer or channel");
                messages::respond_older(&proxy, &request_id, false, 0);
                return;
            };
            if let Ok(guard) = state.lock() {
                let snapshot = (
                    guard.api_base_url(),
                    guard.auth_token.clone(),
                    guard.current_device_id.clone(),
                    guard.current_key.clone(),
                    guard.conversation_keys.clone(),
                    guard.current_username.trim().to_string(),
                );
                let proxy = proxy.clone();
                runtime.spawn(async move {
                    messages::load_older_history(
                        snapshot.0, snapshot.1, snapshot.2, target, snapshot.3, snapshot.4,
                        snapshot.5, history_page, request_id, limit, proxy,
                    )
                    .await;
                });
            }
        }
        BridgeProtocolMessageType::LoadServerHistory => {
            let server_id = payload
                .get("serverId")
                .or_else(|| payload.get("server_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let channel_id = payload
                .get("channelId")
                .or_else(|| payload.get("channel_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let requested_key = payload
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let history_page = payload
                .get("historyPage")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let history_limit = messages::history_limit(&payload);

            if server_id.is_empty() || channel_id.is_empty() {
                trace("LOAD_SERVER_HISTORY skipped: empty serverId/channelId");
                return;
            }

            if !requested_key.is_empty() {
                if let Ok(mut guard) = state.lock() {
                    guard.current_key = requested_key.clone();
                    guard.update_scoped_maps_for_current_user();
                    guard.persist_config();
                    message_bridge.configure(&guard);
                }
            }

            let snapshot = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                (
                    guard.api_base_url(),
                    guard.auth_token.clone(),
                    if requested_key.is_empty() {
                        guard.current_key.clone()
                    } else {
                        requested_key.clone()
                    },
                    guard.current_device_id.clone(),
                    guard.conversation_keys.clone(),
                )
            };
            let proxy = proxy.clone();
            runtime.spawn(async move {
                refresh_server_history(
                    snapshot.0, snapshot.1, snapshot.3, server_id, channel_id, snapshot.2,
                    snapshot.4, history_page, history_limit, proxy,
                )
                .await;
            });
        }
        BridgeProtocolMessageType::ResolveTenor => {
            let url = payload
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let request_id = payload
                .get("requestId")
                .or_else(|| payload.get("request_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();

            if url.is_empty() {
                trace("RESOLVE_TENOR skipped: empty url");
                return;
            }

            let proxy = proxy.clone();
            runtime.spawn(async move {
                resolve_tenor_url(url, request_id, proxy).await;
            });
        }
        BridgeProtocolMessageType::SetKey => {
            if let Some(key) = payload.get("key").and_then(Value::as_str) {
                if let Ok(mut guard) = state.lock() {
                    let next_key = key.trim().to_string();
                    let mut next_conversation_keys = guard.conversation_keys.clone();
                    if let Some(map) = payload.get("conversationKeys").and_then(Value::as_object) {
                        next_conversation_keys = map
                            .iter()
                            .filter_map(|(scope, value)| {
                                let scope = scope.trim();
                                let key = value.as_str().unwrap_or("").trim();
                                if scope.is_empty() || key.is_empty() {
                                    None
                                } else {
                                    Some((scope.to_string(), key.to_string()))
                                }
                            })
                            .collect();
                    }
                    if let Some(scope) = payload.get("scope").and_then(Value::as_str) {
                        let scope = scope.trim();
                        if !scope.is_empty() {
                            if next_key.is_empty() {
                                next_conversation_keys.remove(scope);
                            } else {
                                next_conversation_keys.insert(scope.to_string(), next_key.clone());
                            }
                        }
                    }
                    if guard.current_key == next_key
                        && guard.conversation_keys == next_conversation_keys
                    {
                        return;
                    }
                    guard.current_key = next_key;
                    guard.conversation_keys = next_conversation_keys;
                    guard.update_scoped_maps_for_current_user();
                    guard.persist_config();
                    trace(format!(
                        "SET_KEY key_set={} length={} conversation_keys={}",
                        !guard.current_key.is_empty(),
                        guard.current_key.len(),
                        guard.conversation_keys.len()
                    ));
                    message_bridge.configure(&guard);
                    let proxy = proxy.clone();
                    runtime.spawn(async move {
                        dispatch_ui_event(&proxy, UiBusEvent::RefreshAfterKey, Value::Null);
                    });
                }
            }
        }
        BridgeProtocolMessageType::SetMessageReaction => {
            let message_id = payload
                .get("messageId")
                .or_else(|| payload.get("message_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let emoji = payload
                .get("emoji")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();

            let (api_base_url, auth_token) = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                (guard.api_base_url(), guard.auth_token.clone())
            };

            if message_id.is_empty() {
                trace("SET_MESSAGE_REACTION skipped: empty messageId");
                return;
            }

            let proxy = proxy.clone();
            let device_id = {
                let guard = state.lock().ok();
                let Some(guard) = guard else {
                    return;
                };
                guard.current_device_id.clone()
            };
            runtime.spawn(async move {
                match perform_reaction_request(
                    api_base_url,
                    auth_token,
                    device_id,
                    message_id.clone(),
                    emoji,
                )
                .await
                {
                    Ok(payload) => dispatch_ui_event(&proxy, UiBusEvent::ReactionUpdated, payload),
                    Err(error) => {
                        trace(format!(
                            "SET_MESSAGE_REACTION failed messageId={} err={}",
                            message_id, error
                        ));
                        let log = format!(
                            "window.addLog({}, {});",
                            json_string_literal("ERROR"),
                            json_string_literal("Не удалось сохранить реакцию на сервере")
                        );
                        let _ = proxy.send_event(AppEvent::EvaluateScript(log));
                    }
                }
            });
        }
        BridgeProtocolMessageType::SetSession => {
            if let Ok(mut guard) = state.lock() {
                let next_username = payload
                    .get("username")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let token = payload
                    .get("token")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let device_id = payload
                    .get("deviceId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let username_changed = guard.current_username != next_username;
                if username_changed {
                    guard.update_scoped_maps_for_current_user();
                    guard.current_username = next_username;
                    guard.load_scoped_state_for_current_user(true);
                } else {
                    guard.current_username = next_username;
                }
                guard.auth_token = if token.is_empty() {
                    None
                } else {
                    Some(token.to_string())
                };
                guard.current_device_id = device_id.to_string();
                guard.persist_config();
                trace(format!(
                    "SET_SESSION user={} has_token={} key_set={} device_id={}",
                    guard.current_username,
                    guard.auth_token.is_some(),
                    !guard.current_key.is_empty(),
                    guard.current_device_id
                ));
                voice_bridge.configure(
                    guard.ws_base_url.clone(),
                    Some(guard.api_base_url()),
                    guard.auth_token.clone(),
                );
                message_bridge.configure(&guard);
                let session_snapshot = (
                    guard.api_base_url(),
                    guard.auth_token.clone(),
                    guard.current_username.clone(),
                );
                let proxy_for_lists = proxy.clone();
                runtime.spawn(async move {
                    dispatch_ui_event(&proxy_for_lists, UiBusEvent::SetLoading, Value::Bool(false));
                    let users_task = fetch_users(
                        session_snapshot.0.clone(),
                        session_snapshot.1.clone(),
                        session_snapshot.2.clone(),
                    );
                    let contacts_task =
                        fetch_contacts(session_snapshot.0.clone(), session_snapshot.1.clone());
                    let (users, contacts) = tokio::join!(users_task, contacts_task);
                    dispatch_ui_event(
                        &proxy_for_lists,
                        UiBusEvent::SetUsers,
                        Value::Array(users.into_iter().map(Value::String).collect()),
                    );
                    match contacts {
                        Ok(contacts) => dispatch_ui_event(
                            &proxy_for_lists,
                            UiBusEvent::SetContacts,
                            Value::Array(contacts.into_iter().map(Value::String).collect()),
                        ),
                        Err(error) => {
                            trace(format!("SET_SESSION contacts sync skipped err={}", error))
                        }
                    }
                    // SetConnectionStatus is intentionally not dispatched here anymore. It
                    // used to fire unconditionally true on every SET_SESSION regardless of
                    // whether the message WebSocket (or even a valid token) existed, so the
                    // "Подключено" badge stayed green for sessions that could never receive
                    // anything live (e.g. a stale username with an empty auth_token).
                    // run_message_transport now owns this signal end-to-end, driven by the
                    // actual socket state (see its dispatch calls around message ws connect).
                });
                let proxy = proxy.clone();
                runtime.spawn(async move {
                    dispatch_ui_event(&proxy, UiBusEvent::RefreshAfterKey, Value::Null);
                });
            }
        }
        BridgeProtocolMessageType::RefreshHistory => {
            if let Ok(mut guard) = state.lock() {
                let requested_key = payload
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let requested_peer = payload
                    .get("peer")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let history_page = payload
                    .get("historyPage")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let history_limit = messages::history_limit(&payload);
                let key = if requested_key.is_empty() {
                    guard.current_key.clone()
                } else {
                    requested_key
                };
                if !key.trim().is_empty() {
                    guard.current_key = key.clone();
                    guard.update_scoped_maps_for_current_user();
                    guard.persist_config();
                    message_bridge.configure(&guard);
                }
                if requested_peer.is_empty() {
                    trace("REFRESH_HISTORY skipped: missing peer");
                    return;
                }
                let snapshot = (
                    guard.api_base_url(),
                    guard.auth_token.clone(),
                    requested_peer.clone(),
                    key,
                    guard.current_device_id.clone(),
                    guard.conversation_keys.clone(),
                    guard.current_username.trim().to_string(),
                );
                // Previously gated on is_direct_message_key(&snapshot.3), which checks for a
                // "zali-e2e:v1:dm:" prefix that no key produced anywhere in this codebase
                // (JS's stored conversation keys, Rust's own current_key/conversation_keys)
                // ever has — confirmed by grepping the whole repo, zero hits outside this
                // dead check and its Swift mirror (which is itself only used for a cosmetic
                // log line, never gates behavior there). The gate below always evaluated to
                // false, so refresh_direct_history — the ONLY call site in this file — was
                // NEVER spawned via REFRESH_HISTORY: DM history was never actually pulled
                // from the server on this shell, for the active conversation OR any other,
                // only real-time WS pushes and the locally persisted cache ever populated
                // chats. Matches live symptom: a message confirmed delivered server-side
                // never appeared even after the recipient reconnected and opened that exact
                // chat. Fix: just require peer + key non-empty, mirroring Swift's working
                // .refreshHistory case (WebView.swift), which never had this extra check.
                if !snapshot.3.trim().is_empty() {
                    let proxy = proxy.clone();
                    runtime.spawn(async move {
                        refresh_direct_history(
                            snapshot.0, snapshot.1, snapshot.2, snapshot.3, snapshot.5, snapshot.6,
                            snapshot.4, history_page, history_limit, proxy,
                        )
                        .await;
                    });
                }
            }
        }
        BridgeProtocolMessageType::NetworkConfig => {
            if let Ok(mut guard) = state.lock() {
                let previous_host = reqwest::Url::parse(&guard.api_base_url())
                    .ok()
                    .and_then(|url| url.host_str().map(str::to_lowercase));
                guard.api_base_url = payload
                    .get("apiBaseUrl")
                    .and_then(Value::as_str)
                    .map(|value| value.to_string())
                    .filter(|value| !value.trim().is_empty())
                    .filter(|value| acceptable_base_url(value, "https", "http"));
                guard.ws_base_url = payload
                    .get("wsBaseUrl")
                    .and_then(Value::as_str)
                    .map(|value| value.to_string())
                    .filter(|value| !value.trim().is_empty())
                    .filter(|value| acceptable_base_url(value, "wss", "ws"));
                // Токен выдан конкретным сервером: сменился хост — старый токен
                // новому не отдаём (иначе JS одной командой перенаправлял все
                // запросы с токеном на свой адрес, и это переживало перезапуск).
                let next_host = reqwest::Url::parse(&guard.api_base_url())
                    .ok()
                    .and_then(|url| url.host_str().map(str::to_lowercase));
                // WS — только на хосте API: отдельный `wsBaseUrl` уносил токен в
                // хендшейке на любой хост мимо сброса выше (аудит 2026-11-18).
                if let Some(ws) = guard.ws_base_url.clone() {
                    let ws_host = reqwest::Url::parse(&ws)
                        .ok()
                        .and_then(|url| url.host_str().map(str::to_lowercase));
                    if ws_host != next_host {
                        trace(format!("NETWORK_CONFIG ws host {:?} != api host {:?}; ws ignored", ws_host, next_host));
                        guard.ws_base_url = None;
                    }
                }
                if previous_host != next_host && guard.auth_token.is_some() {
                    trace(format!("NETWORK_CONFIG host changed {:?} -> {:?}; dropping session token", previous_host, next_host));
                    guard.auth_token = None;
                }
                guard.persist_config();
                trace(format!(
                    "NETWORK_CONFIG api={:?} ws={:?}",
                    guard.api_base_url, guard.ws_base_url
                ));
                voice_bridge.configure(
                    guard.ws_base_url.clone(),
                    Some(guard.api_base_url()),
                    guard.auth_token.clone(),
                );
                message_bridge.configure(&guard);
            }
        }
        BridgeProtocolMessageType::SavePendingOutbox => {
            if let Ok(mut guard) = state.lock() {
                let items = payload
                    .get("items")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                trace(format!("SAVE_PENDING_OUTBOX count={}", items.len()));
                guard.persist_pending_outbox(items);
            }
        }
        BridgeProtocolMessageType::SaveMessageCache => {
            if let Ok(mut guard) = state.lock() {
                let cache = payload
                    .get("cache")
                    .or_else(|| payload.get("messageCache"))
                    .cloned()
                    .unwrap_or_else(|| json!({"chats": {}, "serverChats": {}}));
                // Веб шлёт строку JSON (один кусок через мост); объект — от старых бандлов.
                let json = match cache {
                    Value::String(text) => text,
                    other => serde_json::to_string(&other).unwrap_or_default(),
                };
                guard.persist_message_cache(json);
            }
        }
        BridgeProtocolMessageType::AttachmentStore => {
            let user_key = state
                .lock()
                .map(|guard| user_storage_key(&guard.current_username))
                .unwrap_or_default();
            handle_attachment_store(&payload, user_key, &proxy);
        }
        BridgeProtocolMessageType::VoiceEvent => {
            let event = payload
                .get("payload")
                .cloned()
                .unwrap_or_else(|| payload.clone());
            let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
            // client_activity (игровой статус), client_idle и client_view (маршрут
            // уведомлений) повторяются раз в ~25–30 с — в трассу звонков не пишутся.
            // Keepalive комнаты (`voice_join` с keepalive и форсированный `voice_state`
            // каждые несколько секунд) — раз в минуту со счётом, остальное — каждое.
            let periodic = event.get("keepalive").and_then(Value::as_bool).unwrap_or(false)
                || event_type == "voice_state";
            let skipped = if periodic { log_every(&format!("voice-event:{event_type}"), LOG_EVERY) } else { Some(0) };
            if let (Some(skipped), false) = (skipped, matches!(event_type, "client_activity" | "client_idle" | "client_view")) {
                trace(format!(
                    "VOICE_EVENT queued type={} roomId={} roomType={} to={}{}",
                    event_type,
                    event.get("roomId").and_then(Value::as_str).unwrap_or(""),
                    event.get("roomType").and_then(Value::as_str).unwrap_or(""),
                    event.get("to").and_then(Value::as_str).unwrap_or(""),
                    skipped_note(skipped)
                ));
            }
            voice_bridge.send_event(event);
        }
        BridgeProtocolMessageType::SendMessage => {
            let request = payload.clone();
            let send_guard_client_id = request
                .get("clientId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if !send_guard_client_id.is_empty() {
                if let Ok(mut ids) = in_flight_send_client_ids().lock() {
                    if !ids.insert(send_guard_client_id.clone()) {
                        trace(format!(
                            "SEND_MESSAGE duplicate_in_flight clientId={}",
                            send_guard_client_id
                        ));
                        return;
                    }
                }
            }
            let state = Arc::clone(&state);
            let proxy = proxy.clone();
            trace(format!(
                "SEND_MESSAGE queued sender={} receiver={} clientId={} serverId={:?} channelId={:?}",
                request.get("sender").and_then(Value::as_str).unwrap_or(""),
                request.get("recipient").or_else(|| request.get("receiver")).and_then(Value::as_str).unwrap_or(""),
                request.get("clientId").and_then(Value::as_str).unwrap_or(""),
                request.get("serverId").and_then(Value::as_str),
                request.get("channelId").and_then(Value::as_str)
            ));
            runtime.spawn(async move {
                let snapshot = {
                    let guard = state.lock().ok();
                    let Some(guard) = guard else {
                        clear_in_flight_send_client_id(&send_guard_client_id);
                        return;
                    };
                    (
                        guard.api_base_url(),
                        guard.auth_token.clone(),
                        guard.current_username.clone(),
                        guard.current_key.clone(),
                        guard.current_device_id.clone(),
                    )
                };

                let sender = request
                    .get("sender")
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or(&snapshot.2)
                    .to_string();
                let receiver = request
                    .get("recipient")
                    .or_else(|| request.get("receiver"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let text = request.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                let key = request
                    .get("key")
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or(&snapshot.3)
                    .to_string();
                let key_version = request
                    .get("keyVersion")
                    .or_else(|| request.get("key_version"))
                    .and_then(Value::as_i64)
                    .and_then(|value| u8::try_from(value).ok())
                    .filter(|value| *value > 0)
                    .unwrap_or(2);
                let client_id = request
                    .get("clientId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let server_id = request.get("serverId").and_then(Value::as_str).map(|value| value.to_string());
                let channel_id = request.get("channelId").and_then(Value::as_str).map(|value| value.to_string());

                let attachments = request
                    .get("attachments")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();

                if key.trim().is_empty() {
                    trace(format!("SEND_MESSAGE missing_key clientId={}", client_id));
                    dispatch_ui_event(
                        &proxy,
                        UiBusEvent::OnSendError,
                        UploadError::permanent("Core: E2E-ключ не задан").to_ui_payload(&client_id),
                    );
                    let log = format!(
                        "window.addLog({}, {});",
                        json_string_literal("ERROR"),
                        json_string_literal("Core: E2E-ключ не задан")
                    );
                    let _ = proxy.send_event(AppEvent::EvaluateScript(log));
                    clear_in_flight_send_client_id(&send_guard_client_id);
                    return;
                }

                let temp_dir = std::env::temp_dir().join("zali-messenger");
                let _ = tokio::fs::create_dir_all(&temp_dir).await;
                let archive_path = temp_dir.join(format!("{}.zali", Uuid::new_v4()));

                let mut packed_attachments = Vec::<Value>::new();
                let mut cleanup_paths = Vec::<PathBuf>::new();

                for attachment in attachments {
                    let Some(data_url) = attachment.get("dataUrl").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some((data, mime_type, file_extension)) = decode_data_url(data_url) else {
                        continue;
                    };

                    let name = attachment
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("attachment.bin");
                    let kind = attachment.get("kind").and_then(Value::as_str).unwrap_or("file");
                    let safe_name = sanitize_file_name(name, &file_extension);
                    let attachment_path = temp_dir.join(format!("{}_{}", Uuid::new_v4(), safe_name));

                    if tokio::fs::write(&attachment_path, data).await.is_ok() {
                        let size = if let Some(size) = attachment.get("size").and_then(Value::as_u64) {
                            size
                        } else {
                            tokio::fs::metadata(&attachment_path)
                                .await
                                .map(|meta| meta.len())
                                .unwrap_or(0)
                        };
                        packed_attachments.push(json!({
                            "path": attachment_path.to_string_lossy().to_string(),
                            "archivePath": format!("attachments/{}", safe_name),
                            "name": name,
                            "mimeType": attachment.get("mimeType").and_then(Value::as_str).unwrap_or(&mime_type),
                            "kind": kind,
                            "size": size,
                        }));
                        cleanup_paths.push(attachment_path);
                    }
                }

                let call_payload = request
                    .get("call")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(|value| value.to_string());
                let reply_payload = request
                    .get("reply")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(|value| value.to_string());
                // Комментарий канала: логин автора, на чей комментарий ответили (пуш только ему).
                let notify_user_payload = request
                    .get("notifyUser")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(|value| value.to_string());
                let pack_result = pack_message(
                    &sender,
                    &text,
                    &key,
                    &archive_path,
                    key_version,
                    &packed_attachments,
                    call_payload.as_deref(),
                    reply_payload.as_deref(),
                );
                if let Err(error) = pack_result {
                    trace(format!("SEND_MESSAGE pack_failed clientId={} err={}", client_id, error));
                    dispatch_ui_event(
                        &proxy,
                        UiBusEvent::OnSendError,
                        UploadError::permanent(format!("Core: {}", error)).to_ui_payload(&client_id),
                    );
                    let log = format!("window.addLog({}, {});",
                        json_string_literal("ERROR"),
                        json_string_literal(&format!("Core: {}", error))
                    );
                    let _ = proxy.send_event(AppEvent::EvaluateScript(log));
                    for path in cleanup_paths {
                        let _ = tokio::fs::remove_file(path).await;
                    }
                    let _ = tokio::fs::remove_file(&archive_path).await;
                    clear_in_flight_send_client_id(&send_guard_client_id);
                    return;
                }

                let upload_result = messages::upload_message_with_progress(
                    ApiSession {
                        api_base_url: snapshot.0,
                        auth_token: snapshot.1,
                        device_id: snapshot.4,
                    },
                    OutgoingMessage {
                        sender: sender.clone(),
                        receiver,
                        client_id: client_id.clone(),
                        archive_path: archive_path.clone(),
                        server_id,
                        channel_id,
                        key_version,
                        notify_user: notify_user_payload,
                    },
                    Some(messages::TransferProgress::send(proxy.clone(), client_id.clone())),
                ).await;

                match upload_result {
                    Ok(message_id) => {
                        trace(format!("SEND_MESSAGE upload_ok clientId={} messageId={:?}", client_id, message_id));
                        let payload = json!({
                            "clientId": client_id,
                            "messageId": message_id.unwrap_or_default(),
                        });
                        dispatch_ui_event(&proxy, UiBusEvent::OnSendSuccess, payload);
                    }
                    Err(error) => {
                        trace(format!("SEND_MESSAGE upload_failed clientId={} err={}", client_id, error.message));
                        dispatch_ui_event(
                            &proxy,
                            UiBusEvent::OnSendError,
                            error.to_ui_payload(&client_id),
                        );
                        let log = format!("window.addLog({}, {});",
                            json_string_literal("ERROR"),
                            json_string_literal(&format!("Network: {}", error.message))
                        );
                        let _ = proxy.send_event(AppEvent::EvaluateScript(log));
                    }
                }

                for path in cleanup_paths {
                    let _ = tokio::fs::remove_file(path).await;
                }
                let _ = tokio::fs::remove_file(&archive_path).await;
                clear_in_flight_send_client_id(&send_guard_client_id);
            });
        }
        BridgeProtocolMessageType::EditMessage => {
            let request = payload.clone();
            let state = Arc::clone(&state);
            let proxy = proxy.clone();
            runtime.spawn(async move {
                let request_id = request
                    .get("requestId")
                    .or_else(|| request.get("request_id"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let respond = |ok: bool, error: Option<String>| {
                    let mut payload = json!({ "requestId": request_id, "ok": ok });
                    if let Some(error) = error {
                        payload["error"] = Value::String(error);
                    }
                    dispatch_ui_event(&proxy, UiBusEvent::NativeResponse, payload);
                };

                let snapshot = {
                    let Some(guard) = state.lock().ok() else {
                        respond(false, Some("Внутренняя ошибка".to_string()));
                        return;
                    };
                    (
                        guard.api_base_url(),
                        guard.auth_token.clone(),
                        guard.current_username.clone(),
                        guard.current_device_id.clone(),
                    )
                };

                let message_id = request
                    .get("messageId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let text = request.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                let key = request
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let key_version = request
                    .get("keyVersion")
                    .or_else(|| request.get("key_version"))
                    .and_then(Value::as_u64)
                    .and_then(|value| u8::try_from(value).ok())
                    .filter(|value| *value > 0)
                    .unwrap_or(2);

                if message_id.is_empty() || key.is_empty() {
                    trace(format!(
                        "EDIT_MESSAGE rejected messageId={} keySet={}",
                        message_id,
                        !key.is_empty()
                    ));
                    respond(
                        false,
                        Some(if key.is_empty() {
                            "Core: E2E-ключ не задан".to_string()
                        } else {
                            "Не указано сообщение".to_string()
                        }),
                    );
                    return;
                }

                // An edit replaces the archive wholesale, so it must carry the whole
                // message — attachments included, or they are genuinely dropped.
                let temp_dir = std::env::temp_dir();
                let archive_path = temp_dir.join(format!("{}.zali", Uuid::new_v4()));
                let mut packed_attachments = Vec::new();
                let mut cleanup_paths = Vec::new();
                if let Some(attachments) = request.get("attachments").and_then(Value::as_array) {
                    for attachment in attachments {
                        let Some(data_url) = attachment.get("dataUrl").and_then(Value::as_str) else {
                            continue;
                        };
                        let Some((data, mime_type, file_extension)) = decode_data_url(data_url) else {
                            continue;
                        };
                        let name = attachment
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("attachment.bin");
                        let kind = attachment.get("kind").and_then(Value::as_str).unwrap_or("file");
                        let safe_name = sanitize_file_name(name, &file_extension);
                        let attachment_path =
                            temp_dir.join(format!("{}_{}", Uuid::new_v4(), safe_name));
                        if tokio::fs::write(&attachment_path, data).await.is_ok() {
                            let size = if let Some(size) =
                                attachment.get("size").and_then(Value::as_u64)
                            {
                                size
                            } else {
                                tokio::fs::metadata(&attachment_path)
                                    .await
                                    .map(|meta| meta.len())
                                    .unwrap_or(0)
                            };
                            packed_attachments.push(json!({
                                "path": attachment_path.to_string_lossy().to_string(),
                                "archivePath": format!("attachments/{}", safe_name),
                                "name": name,
                                "mimeType": attachment.get("mimeType").and_then(Value::as_str).unwrap_or(&mime_type),
                                "kind": kind,
                                "size": size,
                            }));
                            cleanup_paths.push(attachment_path);
                        }
                    }
                }

                let call_payload = request
                    .get("call")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(|value| value.to_string());
                let reply_payload = request
                    .get("reply")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(|value| value.to_string());

                trace(format!(
                    "EDIT_MESSAGE start messageId={} attachments={} textBytes={}",
                    message_id,
                    packed_attachments.len(),
                    text.len()
                ));

                let pack_result = pack_message(
                    &snapshot.2,
                    &text,
                    &key,
                    &archive_path,
                    key_version,
                    &packed_attachments,
                    call_payload.as_deref(),
                    reply_payload.as_deref(),
                );
                for path in &cleanup_paths {
                    let _ = tokio::fs::remove_file(path).await;
                }
                if let Err(error) = pack_result {
                    trace(format!("EDIT_MESSAGE pack_failed messageId={} err={}", message_id, error));
                    let _ = tokio::fs::remove_file(&archive_path).await;
                    respond(false, Some(format!("Core: {}", error)));
                    return;
                }

                let result = edit_message(
                    ApiSession {
                        api_base_url: snapshot.0,
                        auth_token: snapshot.1,
                        device_id: snapshot.3,
                    },
                    &message_id,
                    &archive_path,
                    key_version,
                )
                .await;
                let _ = tokio::fs::remove_file(&archive_path).await;

                match result {
                    Ok(()) => respond(true, None),
                    Err(error) => {
                        trace(format!(
                            "EDIT_MESSAGE failed messageId={} err={}",
                            message_id, error.message
                        ));
                        respond(false, Some(error.message));
                    }
                }
            });
        }
        BridgeProtocolMessageType::StartDrag => {
            let _ = proxy.send_event(AppEvent::StartDrag);
        }
        BridgeProtocolMessageType::MinimizeWindow => {
            let _ = proxy.send_event(AppEvent::MinimizeWindow);
        }
        BridgeProtocolMessageType::MaximizeWindow => {
            let _ = proxy.send_event(AppEvent::ToggleMaximizeWindow);
        }
        BridgeProtocolMessageType::CloseWindow => {
            let _ = proxy.send_event(AppEvent::CloseWindowRequest);
        }
        BridgeProtocolMessageType::SetUnreadBadge => {
            let count = payload.get("count").and_then(Value::as_u64).unwrap_or(0) as u32;
            let _ = proxy.send_event(AppEvent::SetTaskbarBadge(count));
        }
        BridgeProtocolMessageType::ShowNotification => {
            let sender = payload
                .get("sender")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let text = payload
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let attachment_count = payload
                .get("attachmentCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let server_id = payload
                .get("serverId")
                .and_then(Value::as_str)
                .map(str::to_string);
            let channel_id = payload
                .get("channelId")
                .and_then(Value::as_str)
                .map(str::to_string);
            let current_username = state
                .lock()
                .map(|guard| guard.current_username.clone())
                .unwrap_or_default();
            let rendered = json!({
                "sender": sender,
                "text": text,
                "attachments": vec![Value::Null; attachment_count],
                "serverId": server_id,
                "title": payload.get("title").and_then(Value::as_str),
                "channelId": channel_id,
            });
            show_message_notification(&rendered, &current_username);
            // Входящий звонок (notifyIncomingCall в voice_call.js): кнопка на панели задач
            // мигает, пока окно не активируют (на macOS-сборке — прыгает иконка в доке).
            if payload.get("attention").and_then(Value::as_bool).unwrap_or(false) {
                let _ = proxy.send_event(AppEvent::RequestAttention);
            }
        }
        BridgeProtocolMessageType::PersistDeviceIdentity => {
            // Mirror the JS-side device identity to a per-user plain file so it survives a
            // WebView localStorage wipe (rebuild/restart). On the next launch NativeState::load
            // re-injects it as window.__ZALI_INJECTED_DEVICE_IDENTITY, so the same device_id
            // (and its ECDH private key) is reused instead of a fresh registration — the churn
            // that orphaned key envelopes. Stores the raw identity JSON verbatim, including
            // privateKeyJwk; same plaintext tier as native_config.json.
            let username = payload
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let identity = payload
                .get("identity")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Ok(guard) = state.lock() {
                guard.persist_shared_device_identity(&username, &identity);
            }
        }
        BridgeProtocolMessageType::StartScreenCapture | BridgeProtocolMessageType::StopScreenCapture => {
            // Android-only (MediaProjection capture, see apps/android's
            // NativeBridge.kt / ScreenCaptureService.kt). WebView2 already
            // supports getDisplayMedia() natively, so interface.js's
            // screen-share path never takes the native branch here.
        }
        BridgeProtocolMessageType::MediaRequest => {
            // Нативный захват: ответы и события — шиной media_event (native/media/).
            media::handle_media_request(&payload, &proxy);
        }
        BridgeProtocolMessageType::MobileNavProgress => {
            // Android-only (drives the system back-gesture progress indicator via
            // MainActivity's OnBackAnimationCallback). No desktop equivalent.
        }
        BridgeProtocolMessageType::GalleryList
        | BridgeProtocolMessageType::GalleryRequestAccess
        | BridgeProtocolMessageType::GalleryCapture
        | BridgeProtocolMessageType::GalleryOpenSettings => {
            // Android-only: галерея внутри приложения (MediaGallery.kt). Веб шлёт
            // их только при возможности `mediaGallery`, которой здесь нет.
        }
        BridgeProtocolMessageType::GeoWatch => {
            geo::sync(&payload, &proxy);
        }
        BridgeProtocolMessageType::CallState
        | BridgeProtocolMessageType::ScreenRotation
        | BridgeProtocolMessageType::ClearNotifications
        | BridgeProtocolMessageType::StageAttachment => {
            // Android-only: сервис переднего плана на время звонка (OngoingCallService.kt),
            // поворот экрана только для медиа на весь экран (MainActivity) и снятие
            // уведомлений открытого чата (MessageNotifier.clearConversation), скачивание и отправка
            // отправки крупных вложений мимо data:-URL (STAGE_ATTACHMENT). Веб шлёт их
            // только при возможностях `callService` / `screenRotation` / `clearNotifications` /
            // `stageAttachment`, которых здесь нет.
        }
    }
}

#[cfg(test)]
mod persisted_config_tests {
    use super::*;

    /// `PersistedConfigRef` exists purely so `persist_config` can serialize without
    /// cloning multi-megabyte per-user maps. It is a second, hand-maintained copy of
    /// `PersistedConfig`'s serde surface, so the two must produce byte-identical JSON —
    /// otherwise a saved config silently stops loading fields back on the next launch
    /// (session token, crypto key, cached messages), which looks like data loss rather
    /// than a serialization bug.
    #[test]
    fn borrowed_config_serializes_exactly_like_the_owned_one() {
        let mut conversation_keys = HashMap::new();
        conversation_keys.insert("dm:alice".to_string(), "key-a".to_string());
        let mut message_cache_by_user = HashMap::new();
        message_cache_by_user.insert("bob".to_string(), r#"{"chats":{}}"#.to_string());
        let mut crypto_keys_by_user = HashMap::new();
        crypto_keys_by_user.insert("bob".to_string(), "secret".to_string());
        let mut conversation_keys_by_user = HashMap::new();
        conversation_keys_by_user.insert("bob".to_string(), conversation_keys.clone());
        let mut pending_outbox_by_user = HashMap::new();
        pending_outbox_by_user.insert("bob".to_string(), vec![json!({"clientId": "c1"})]);
        let pending_outbox = vec![json!({"clientId": "c1"})];

        let owned = PersistedConfig {
            api_base_url: Some("https://example.test".to_string()),
            ws_base_url: Some("wss://example.test".to_string()),
            crypto_key: Some("secret".to_string()),
            session_username: Some("bob".to_string()),
            session_token: Some("token".to_string()),
            device_id: Some("dev-1".to_string()),
            conversation_keys: conversation_keys.clone(),
            pending_outbox: pending_outbox.clone(),
            message_cache: Some(r#"{"chats":{}}"#.to_string()),
            pending_outbox_by_user: pending_outbox_by_user.clone(),
            message_cache_by_user: message_cache_by_user.clone(),
            crypto_keys_by_user: crypto_keys_by_user.clone(),
            conversation_keys_by_user: conversation_keys_by_user.clone(),
        };
        let borrowed = PersistedConfigRef {
            api_base_url: Some("https://example.test"),
            ws_base_url: Some("wss://example.test"),
            crypto_key: Some("secret"),
            session_username: Some("bob"),
            session_token: Some("token"),
            device_id: Some("dev-1"),
            conversation_keys: &conversation_keys,
            pending_outbox: &pending_outbox,
            pending_outbox_by_user: &pending_outbox_by_user,
            crypto_keys_by_user: &crypto_keys_by_user,
            conversation_keys_by_user: &conversation_keys_by_user,
        };

        let owned_value: Value = serde_json::from_str(&serde_json::to_string(&owned).unwrap()).unwrap();
        let borrowed_value: Value =
            serde_json::from_str(&serde_json::to_string(&borrowed).unwrap()).unwrap();
        assert_eq!(owned_value, borrowed_value);
        // Устаревшая копия кеша читается, но больше не пишется.
        assert!(owned_value.get("message_cache").is_none());
        assert!(owned_value.get("message_cache_by_user").is_none());
    }

    #[test]
    fn legacy_message_cache_fields_still_load() {
        let raw = r#"{"api_base_url":null,"ws_base_url":null,"session_username":"bob","pending_outbox":[],"message_cache":"{}","message_cache_by_user":{"bob":"{\"chats\":{}}"}}"#;
        let parsed: PersistedConfig = serde_json::from_str(raw).unwrap();
        assert_eq!(parsed.message_cache_by_user.get("bob").map(String::as_str), Some(r#"{"chats":{}}"#));
    }

    /// The optional secrets are omitted, not written as `null`, when they live in the
    /// credential store instead of the file — same `skip_serializing_if` behaviour the
    /// owned struct has.
    #[test]
    fn borrowed_config_omits_absent_secrets() {
        let empty_keys: HashMap<String, String> = HashMap::new();
        let empty_outbox_by_user: HashMap<String, Vec<Value>> = HashMap::new();
        let empty_conv_by_user: HashMap<String, HashMap<String, String>> = HashMap::new();
        let outbox: Vec<Value> = Vec::new();
        let borrowed = PersistedConfigRef {
            api_base_url: None,
            ws_base_url: None,
            crypto_key: None,
            session_username: Some("bob"),
            session_token: None,
            device_id: None,
            conversation_keys: &empty_keys,
            pending_outbox: &outbox,
            pending_outbox_by_user: &empty_outbox_by_user,
            crypto_keys_by_user: &empty_keys,
            conversation_keys_by_user: &empty_conv_by_user,
        };
        let json = serde_json::to_string(&borrowed).unwrap();
        assert!(!json.contains("crypto_key_v2"), "{json}");
        assert!(!json.contains("session_token"), "{json}");
        assert!(!json.contains("device_id"), "{json}");
        // Round-trips through the reader the app actually uses.
        let parsed: PersistedConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.session_username.as_deref(), Some("bob"));
    }
}
