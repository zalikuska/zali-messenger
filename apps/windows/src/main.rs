// Release builds on Windows are GUI applications: without this the binary is linked
// against the console subsystem, so Windows allocates a console for it and a black
// command-prompt window opens next to the app on every single launch — including the
// installer's autostart entry and the post-update relaunch. Debug builds keep the
// console on purpose, so `cargo run` still prints straight to the terminal.
#![cfg_attr(all(target_os = "windows", not(debug_assertions)), windows_subsystem = "windows")]

mod native;

use native::{AppEvent, NativeState};
use std::borrow::Cow;
use std::sync::{Arc, Mutex};
use tao::{
    event::{Event, WindowEvent},
    event_loop::ControlFlow,
    window::WindowBuilder,
};
use tracing::{error, info};
use wry::{http::Response, WebViewBuilder};

/// Grabs a named mutex so a second launch can detect the first instead of starting
/// alongside it. Nothing enforced this before: `WindowEvent::CloseRequested` on
/// Windows minimizes to tray instead of exiting (see below), so users routinely
/// double-click the exe again believing the app isn't running, and end up with
/// several background instances of the same file. Each holds the running image
/// locked — that's what actually broke the self-updater (native/updates.rs):
/// `install.log` showed "Процесс не может получить доступ к файлу, так как этот
/// файл занят другим процессом" (sharing violation, not a permissions error) on
/// every one of the 60 retries, even when the exe lived in Downloads with no
/// admin rights involved at all. The stray instance — not the one being updated —
/// held the lock the whole time, so no amount of retrying or elevating could have
/// worked. If another instance is already running, this brings its window forward
/// and exits instead of launching a second copy.
#[cfg(target_os = "windows")]
fn ensure_single_instance_or_focus_existing() {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{CreateEventW, CreateMutexW, OpenEventW, SetEvent};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };
    // EVENT_MODIFY_STATE: SetEvent на чужое событие, больше ничего не нужно.
    const EVENT_MODIFY_STATE: u32 = 0x0002;

    let mutex_name: Vec<u16> = OsStr::new("Local\\ZaliMessengerSingleInstanceMutex")
        .encode_wide()
        .chain(Some(0))
        .collect();
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr()) };
    let already_running = handle.is_null() || unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    if !already_running {
        // `handle` is a raw HANDLE (plain pointer-sized value, no Drop) — nothing
        // to release here. The OS holds the mutex for as long as this process is
        // alive and frees it automatically on exit, whether or not the handle is
        // ever explicitly closed.
        //
        // Рядом с мьютексом — событие «покажи окно»: второй запуск зовёт им первый
        // экземпляр (`start_show_listener` → тот же `AppEvent::TrayShow`, что и клик
        // по значку в трее).
        let event_name: Vec<u16> = OsStr::new(SHOW_EVENT_NAME).encode_wide().chain(Some(0)).collect();
        let event = unsafe { CreateEventW(std::ptr::null(), 0, 0, event_name.as_ptr()) };
        SHOW_EVENT.store(event as usize, std::sync::atomic::Ordering::Release);
        return;
    }

    // Второй запуск. Окно первого экземпляра чаще всего спрятано в трее
    // (`window.set_visible(false)`, см. handle_close_request), и показывать его
    // чужим `ShowWindow` нельзя: tao не знает про такой показ, считает окно скрытым и
    // прячет его снова при ближайшем пересчёте флагов, а страница не узнаёт, что окно
    // вернулось. Жалоба: «если что-то остаётся в трее, при открытии окно не появляется».
    // Поэтому — событие: первый экземпляр сам пройдёт путь «Открыть» из трея.
    // Процесс, запущенный пользователем, вправе отдать первому право на передний план.
    // Запуск автозапуском (`--start-minimized`) окно не просит: вход в Windows при
    // уже работающем экземпляре не должен выпрыгнуть поверх чужих дел.
    if std::env::args().any(|arg| arg == native::START_MINIMIZED_ARG) {
        std::process::exit(0);
    }
    // Запуск ссылкой: отдаём её первому экземпляру (он прочтёт её по событию ниже).
    if let Some(link) = link_from_args() {
        save_pending_link(&link);
    }
    unsafe { AllowSetForegroundWindow(u32::MAX) };
    let event_name: Vec<u16> = OsStr::new(SHOW_EVENT_NAME).encode_wide().chain(Some(0)).collect();
    let event = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, event_name.as_ptr()) };
    if !event.is_null() {
        unsafe {
            SetEvent(event);
            CloseHandle(event);
        }
        std::process::exit(0);
    }
    // Нет события — первый экземпляр старой сборки (его не слушает никто): прежний путь.

    let title: Vec<u16> = OsStr::new("Zali Messenger").encode_wide().chain(Some(0)).collect();
    unsafe {
        let hwnd = FindWindowW(std::ptr::null(), title.as_ptr());
        if !hwnd.is_null() {
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
        }
    }
    std::process::exit(0);
}

/// Имя события «покажи окно» (см. `ensure_single_instance_or_focus_existing`).
#[cfg(target_os = "windows")]
const SHOW_EVENT_NAME: &str = "Local\\ZaliMessengerShowWindowEvent";

/// Дескриптор этого события у первого экземпляра (0 — не создан).
#[cfg(target_os = "windows")]
static SHOW_EVENT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Поток, который ждёт второго запуска и превращает его в `AppEvent::TrayShow`.
#[cfg(target_os = "windows")]
fn start_show_listener(proxy: tao::event_loop::EventLoopProxy<AppEvent>) {
    use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
    let handle = SHOW_EVENT.load(std::sync::atomic::Ordering::Acquire);
    if handle == 0 {
        return;
    }
    let _ = std::thread::Builder::new().name("zali-show-listener".into()).spawn(move || loop {
        // WAIT_OBJECT_0 == 0; любой другой исход (ошибка дескриптора) — выходим.
        if unsafe { WaitForSingleObject(handle as *mut std::ffi::c_void, INFINITE) } != 0 {
            return;
        }
        info!("Second launch requested the window");
        if proxy.send_event(AppEvent::TrayShow).is_err() {
            return;
        }
    });
}

/// Must match the `app_id` toasts are sent under (`show_message_notification` in
/// native/transport.rs) and the installer's `AppUserModelID` in ZaliMessenger.iss.
#[cfg(target_os = "windows")]
const WINDOWS_APP_USER_MODEL_ID: &str = "com.zali.messenger";

#[cfg(target_os = "windows")]
fn set_windows_app_user_model_id() {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

    register_windows_app_user_model_id();
    let app_id: Vec<u16> = OsStr::new(WINDOWS_APP_USER_MODEL_ID)
        .encode_wide()
        .chain(Some(0))
        .collect();
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(app_id.as_ptr());
    }
}

/// Naming the process with an AUMID is not enough for toasts: Windows shows a toast
/// from an unpackaged Win32 app only when that AUMID is also *registered*, and until
/// now the only thing registering it was the Start-menu shortcut the installer
/// creates. Anyone running the exe directly — downloaded by hand, or installed before
/// the online installer existed — got no notifications at all, and silently:
/// `ToastNotifier::Show` succeeds and the toast is dropped, so even the trace log
/// stayed clean. This per-user key is the shortcut-free registration for unpackaged
/// apps (the Windows App SDK writes the same one). HKCU needs no elevation, and
/// rewriting one string value per launch costs nothing.
#[cfg(target_os = "windows")]
fn register_windows_app_user_model_id() {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(Some(0)).collect()
    }

    let subkey = wide(&format!(
        "Software\\Classes\\AppUserModelId\\{}",
        WINDOWS_APP_USER_MODEL_ID
    ));
    let value_name = wide("DisplayName");
    let display_name = wide("Zali Messenger");
    let mut key: HKEY = std::ptr::null_mut();
    unsafe {
        let status = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            std::ptr::null(),
            &mut key,
            std::ptr::null_mut(),
        );
        if status != ERROR_SUCCESS {
            error!("AUMID registration failed: RegCreateKeyExW status={}", status);
            return;
        }
        let status = RegSetValueExW(
            key,
            value_name.as_ptr(),
            0,
            REG_SZ,
            display_name.as_ptr() as *const u8,
            (display_name.len() * std::mem::size_of::<u16>()) as u32,
        );
        if status != ERROR_SUCCESS {
            error!("AUMID registration failed: RegSetValueExW status={}", status);
        }
        RegCloseKey(key);
    }
}

/// Ссылки Zali из браузера: схема `zalimsg://` (c/@тег, server/<код>, profile/<имя>). Windows
/// запускает `Zali.exe "zalimsg://…"`; второй экземпляр кладёт ссылку в файл и зовёт первый
/// событием «покажи окно» (`ensure_single_instance_or_focus_existing`), тот отдаёт её веб-интерфейсу
/// (`deep_links.js: openZaliLink`), который сам спрашивает подтверждение. Файл вместо
/// общей памяти: одна короткая строка, живёт секунды, формат — только наша схема.
const URL_SCHEME_PREFIX: &str = "zalimsg://";

fn pending_link_path() -> std::path::PathBuf {
    std::env::temp_dir().join("zali-pending-link.txt")
}

fn link_from_args() -> Option<String> {
    std::env::args().skip(1).find(|arg| arg.to_ascii_lowercase().starts_with(URL_SCHEME_PREFIX))
}

fn save_pending_link(link: &str) {
    if link.len() > 512 || link.chars().any(char::is_control) {
        return;
    }
    let _ = std::fs::write(pending_link_path(), link);
}

/// Прочитать и удалить ожидающую ссылку; чужое содержимое файла отбрасывается.
fn take_pending_link() -> Option<String> {
    let path = pending_link_path();
    let text = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    let link = text.trim().to_string();
    (link.to_ascii_lowercase().starts_with(URL_SCHEME_PREFIX) && link.len() <= 512).then_some(link)
}

/// Отдать ссылку странице: она сама ждёт интерфейс и вход, как на macOS и Android.
fn dispatch_pending_link(webview: &wry::WebView) {
    let Some(link) = take_pending_link() else { return };
    let Ok(literal) = serde_json::to_string(&link) else { return };
    let script = format!(
        "(function go(n){{var ui=window.__ZALI_INTERFACE;if(ui&&ui.openZaliLink){{ui.openZaliLink({literal});}}else if(n<60){{setTimeout(function(){{go(n+1)}},250);}}}})(0);"
    );
    if let Err(error) = webview.evaluate_script(&script) {
        error!("open link script failed: {}", error);
    }
}

/// Регистрирует `zalimsg://` для текущего пользователя (HKCU, права не нужны): без этого
/// браузер не знает, чем открыть ссылку. Переписывается на каждом запуске — путь к exe мог смениться.
#[cfg(target_os = "windows")]
fn register_url_scheme() {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(Some(0)).collect()
    }
    let Ok(exe) = std::env::current_exe() else { return };
    let command = format!("\"{}\" \"%1\"", exe.display());
    // (подраздел, имя значения; None — значение по умолчанию, данные)
    let entries: [(&str, Option<&str>, String); 3] = [
        ("Software\\Classes\\zalimsg", None, "URL:Zali Messenger".to_string()),
        ("Software\\Classes\\zalimsg", Some("URL Protocol"), String::new()),
        ("Software\\Classes\\zalimsg\\shell\\open\\command", None, command),
    ];
    for (subkey, name, data) in entries {
        let subkey_w = wide(subkey);
        let name_w = name.map(wide);
        let data_w = wide(&data);
        let mut key: HKEY = std::ptr::null_mut();
        unsafe {
            let status = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                0,
                std::ptr::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                std::ptr::null(),
                &mut key,
                std::ptr::null_mut(),
            );
            if status != ERROR_SUCCESS {
                error!("URL scheme registration failed: RegCreateKeyExW {} status={}", subkey, status);
                return;
            }
            let status = RegSetValueExW(
                key,
                name_w.as_ref().map_or(std::ptr::null(), |n| n.as_ptr()),
                0,
                REG_SZ,
                data_w.as_ptr() as *const u8,
                (data_w.len() * std::mem::size_of::<u16>()) as u32,
            );
            if status != ERROR_SUCCESS {
                error!("URL scheme registration failed: RegSetValueExW {} status={}", subkey, status);
            }
            RegCloseKey(key);
        }
    }
}

/// App logo as raw RGBA, written by `brand/logo/gen_logo.py --export`: 16–32 are a
/// hand-tuned pixel-grid drawing (the full logo scaled that small turns into a lime
/// smear), 48/64 the rounded tile. Raw pixels instead of a PNG/`.ico`: both `tray_icon`
/// and `tao` take `from_rgba`, so the binary needs no image decoder. The exe itself has
/// no icon resource (the build has no rc compiler); the window/taskbar icon below and
/// the installer's `.ico` cover it.
#[cfg(target_os = "windows")]
const APP_ICONS: [(u32, &[u8]); 6] = [
    (16, include_bytes!("../assets/icon-16.rgba")),
    (20, include_bytes!("../assets/icon-20.rgba")),
    (24, include_bytes!("../assets/icon-24.rgba")),
    (32, include_bytes!("../assets/icon-32.rgba")),
    (48, include_bytes!("../assets/icon-48.rgba")),
    (64, include_bytes!("../assets/icon-64.rgba")),
];

/// The drawing for an icon slot of `metric` (SM_CXSMICON / SM_CXICON — already
/// DPI-scaled: tao makes the process DPI-aware when the event loop is built): the
/// smallest one that is at least that big, so Windows shows the pixel grid 1:1 at
/// 100/125/150% instead of resampling a bigger picture into mush.
#[cfg(target_os = "windows")]
fn app_icon_rgba(metric: i32, fallback: u32) -> (Vec<u8>, u32) {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetSystemMetrics;
    let want = match unsafe { GetSystemMetrics(metric) } {
        v if v > 0 => v as u32,
        _ => fallback,
    };
    let (size, bytes) = APP_ICONS
        .iter()
        .find(|(size, _)| *size >= want)
        .unwrap_or(&APP_ICONS[APP_ICONS.len() - 1]);
    (bytes.to_vec(), *size)
}

#[cfg(target_os = "windows")]
fn tray_icon_image() -> tray_icon::Icon {
    use windows_sys::Win32::UI::WindowsAndMessaging::SM_CXSMICON;
    let (rgba, size) = app_icon_rgba(SM_CXSMICON, 16);
    tray_icon::Icon::from_rgba(rgba, size, size).expect("valid RGBA app icon")
}

/// Small (Alt+Tab, window menu) and big (taskbar) window icons.
#[cfg(target_os = "windows")]
fn window_icons() -> (tao::window::Icon, tao::window::Icon) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SM_CXICON, SM_CXSMICON};
    let (rgba, size) = app_icon_rgba(SM_CXSMICON, 16);
    let small = tao::window::Icon::from_rgba(rgba, size, size).expect("valid RGBA app icon");
    let (rgba, size) = app_icon_rgba(SM_CXICON, 32);
    let big = tao::window::Icon::from_rgba(rgba, size, size).expect("valid RGBA app icon");
    (small, big)
}

/// Builds the tray icon + its context menu, and starts a background thread that
/// forwards tray/menu click events into the tao event loop via `proxy` — tray-icon's
/// events arrive on their own global channel (`TrayIconEvent`/`MenuEvent::receiver()`),
/// not through tao directly, so they need bridging the same way this codebase already
/// bridges async native work into the UI thread (`dispatch_ui_event`, `AppEvent::Quit`).
/// Returns the `TrayIcon` — like the macOS menu, it must be kept alive for the
/// lifetime of the process (dropping it removes the tray icon).
#[cfg(target_os = "windows")]
fn install_windows_tray(proxy: tao::event_loop::EventLoopProxy<AppEvent>) -> tray_icon::TrayIcon {
    use tray_icon::menu::{Menu, MenuItem, PredefinedMenuItem};

    let menu = Menu::new();
    let show_item = MenuItem::with_id("tray-show", "Открыть", true, None);
    let quit_item = MenuItem::with_id("tray-quit", "Выход", true, None);
    let _ = menu.append_items(&[
        &show_item,
        &PredefinedMenuItem::separator(),
        &quit_item,
    ]);

    // Меню — только по правой кнопке; левый клик открывает окно (см. поток ниже).
    // По умолчанию tray-icon показывает меню и на левый клик, и тогда оба действия
    // дрались за фокус.
    let tray = tray_icon::TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .with_icon(tray_icon_image())
        .with_tooltip("Zali Messenger")
        .build()
        .expect("failed to create tray icon");

    let show_id = show_item.id().clone();
    let quit_id = quit_item.id().clone();
    std::thread::spawn(move || {
        let menu_rx = tray_icon::menu::MenuEvent::receiver();
        let tray_rx = tray_icon::TrayIconEvent::receiver();
        loop {
            crossbeam_channel::select! {
                recv(menu_rx) -> event => {
                    if let Ok(event) = event {
                        let id = event.id().clone();
                        if id == show_id {
                            let _ = proxy.send_event(AppEvent::TrayShow);
                        } else if id == quit_id {
                            let _ = proxy.send_event(AppEvent::Quit);
                        }
                    }
                }
                recv(tray_rx) -> event => {
                    // Только левая кнопка, только отпускание. Раньше срабатывал любой
                    // Click, в том числе правая кнопка вниз: tray-icon в этот момент
                    // синхронно открывает меню (TrackPopupMenu), а TrayShow из очереди
                    // активировал главное окно и тут же закрывал меню — пункты не
                    // появлялись вовсе.
                    if let Ok(tray_icon::TrayIconEvent::Click {
                        button: tray_icon::MouseButton::Left,
                        button_state: tray_icon::MouseButtonState::Up,
                        ..
                    }) = event
                    {
                        let _ = proxy.send_event(AppEvent::TrayShow);
                    }
                }
            }
        }
    });

    tray
}

/// Standard shortcuts (Cmd+C/V/X/A/Q) inside WKWebView only work when the app has
/// a menu bar with the matching selectors, so install a minimal one. Returns the
/// menu because it must stay alive for the lifetime of the process.
#[cfg(target_os = "macos")]
fn install_macos_menu() -> muda::Menu {
    use muda::{Menu, PredefinedMenuItem, Submenu};

    let menu = Menu::new();
    let app_menu = Submenu::new("Zali Messenger", true);
    let _ = app_menu.append_items(&[
        &PredefinedMenuItem::hide(None),
        &PredefinedMenuItem::hide_others(None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::quit(None),
    ]);
    let edit_menu = Submenu::new("Edit", true);
    let _ = edit_menu.append_items(&[
        &PredefinedMenuItem::undo(None),
        &PredefinedMenuItem::redo(None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::cut(None),
        &PredefinedMenuItem::copy(None),
        &PredefinedMenuItem::paste(None),
        &PredefinedMenuItem::select_all(None),
    ]);
    let window_menu = Submenu::new("Window", true);
    let _ = window_menu.append_items(&[
        &PredefinedMenuItem::minimize(None),
        &PredefinedMenuItem::close_window(None),
    ]);
    let _ = menu.append_items(&[&app_menu, &edit_menu, &window_menu]);
    menu.init_for_nsapp();
    menu
}

/// Зеркало инварианта Swift-клиента (`WebView.swift`, `requestMediaCapturePermissionFor`):
/// камеру/микрофон получает только главный фрейм собственного origin приложения.
/// wry 0.35 на macOS >= 14 не реализует этот метод WKUIDelegate, из-за чего WebKit
/// показывает отдельный диалог разрешения на каждый origin; отвечаем сами —
/// Grant для zali:// и localhost, Deny для всего остального. Системный TCC-запрос
/// на микрофон при первом использовании остаётся, это ожидаемо.
#[cfg(target_os = "macos")]
fn install_media_capture_policy(webview: &wry::WebView) {
    use objc::runtime::{Class, Object, Sel, BOOL, NO, YES};
    use objc::{msg_send, sel, sel_impl};
    use std::ffi::c_void;
    use std::os::raw::c_char;
    use wry::WebViewExtMacOS;

    type Id = *mut Object;

    unsafe fn ns_string(value: Id) -> String {
        if value.is_null() {
            return String::new();
        }
        let utf8: *const c_char = msg_send![value, UTF8String];
        if utf8.is_null() {
            return String::new();
        }
        std::ffi::CStr::from_ptr(utf8)
            .to_string_lossy()
            .into_owned()
    }

    extern "C" fn request_media_capture_permission(
        _this: &Object,
        _sel: Sel,
        _webview: Id,
        origin: Id,
        frame: Id,
        _capture_type: isize,
        decision_handler: Id,
    ) {
        // WKPermissionDecision: 0 = Prompt, 1 = Grant, 2 = Deny
        let decision: isize = unsafe {
            let is_main_frame: BOOL = msg_send![frame, isMainFrame];
            let protocol = ns_string(msg_send![origin, protocol]);
            let host = ns_string(msg_send![origin, host]);
            let allowed = is_main_frame == YES
                && (protocol == "zali" || host == "localhost" || host == "127.0.0.1");
            if allowed {
                1
            } else {
                2
            }
        };
        unsafe {
            let handler = decision_handler as *mut block::Block<(isize,), c_void>;
            (*handler).call((decision,));
        }
    }

    unsafe {
        let wk: Id = webview.webview();
        if wk.is_null() {
            return;
        }
        let ui_delegate: Id = msg_send![wk, UIDelegate];
        if ui_delegate.is_null() {
            return;
        }
        let class: *mut Class = msg_send![ui_delegate, class];
        if class.is_null() {
            return;
        }
        let imp: objc::runtime::Imp = std::mem::transmute(
            request_media_capture_permission as extern "C" fn(&Object, Sel, Id, Id, Id, isize, Id),
        );
        let added = objc::runtime::class_addMethod(
            class,
            sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:),
            imp,
            c"v@:@@@q@?".as_ptr(),
        );
        if added == NO {
            // Метод уже есть — старый macOS, где wry сам добавляет грант. Тоже ок.
            info!("media capture delegate already present (wry builtin grant)");
        } else {
            info!("media capture policy installed: grant main frame zali:// only");
        }
    }
}

const INDEX_HTML: &str = include_str!("../../../web/index.html");
const STYLE_CSS: &str = include_str!("../../../web/style.css");
const APP_JS: &str = include_str!("../../../web/app.js");

/// The only origin allowed to occupy the webview, i.e. the bundled UI served by
/// the `zali://` custom protocol above. `about:` forms are allowed because the
/// embedder itself uses them; `blob:` because the shared UI's attachment-download
/// fallback clicks a blob URL. Everything else — including `file:` and `data:` —
/// is a foreign document and must not reach the frame that owns the IPC bridge.
///
/// WebView2 normalises the custom scheme to `https://zali.localhost/...`, while
/// WKWebView (the macOS build of this same crate) keeps `zali://localhost/...`,
/// so both spellings have to be accepted here.
fn is_app_origin_url(url: &str) -> bool {
    let lowered = url.trim().to_lowercase();
    // Сравнивается origin целиком, а не префикс строки: `starts_with("https://zali.localhost")`
    // пропускал `https://zali.localhost.attacker.example/` в главный фрейм вместе с
    // `window.ipc` (аудит 2026-11-18).
    const ORIGINS: [&str; 3] = ["zali://localhost", "https://zali.localhost", "http://zali.localhost"];
    ORIGINS.iter().any(|origin| {
        lowered
            .strip_prefix(origin)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(['/', '?', '#']))
    }) || lowered.starts_with("about:")
        || lowered.starts_with("blob:")
}

fn response_for_asset(path: &str) -> Response<Cow<'static, [u8]>> {
    let (content_type, body) = match path {
        "" | "index.html" => (
            "text/html; charset=utf-8",
            Cow::Borrowed(INDEX_HTML.as_bytes()),
        ),
        "style.css" => (
            "text/css; charset=utf-8",
            Cow::Borrowed(STYLE_CSS.as_bytes()),
        ),
        "app.js" => (
            "application/javascript; charset=utf-8",
            Cow::Borrowed(APP_JS.as_bytes()),
        ),
        _ => ("application/octet-stream", Cow::Owned(Vec::new())),
    };

    Response::builder()
        .header("Content-Type", content_type)
        .header("Cache-Control", "no-store")
        .body(body)
        .unwrap_or_else(|_| Response::new(Cow::Owned(Vec::new())))
}

const LOG_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// zali-win.log с ротацией: дальше LOG_MAX_BYTES текущий файл становится
/// zali-win.1.log (прежний .1 удаляется) — и при запуске, и посреди работы.
/// Проверка только при старте не спасала: с подробным уровнем (см. ниже) клиент,
/// неделями живущий в трее, раздувал файл до сотен мегабайт до следующего запуска.
/// Не удаляется сразу: сессия, которая только что сломалась, — именно та, что
/// перевалила порог. Та же схема, что у macOS zali-debug.log.
struct RotatingLog {
    path: std::path::PathBuf,
    previous: std::path::PathBuf,
    file: Option<std::fs::File>,
    written: u64,
}

impl RotatingLog {
    fn open(path: std::path::PathBuf, previous: std::path::PathBuf) -> std::io::Result<Self> {
        let mut log = RotatingLog { path, previous, file: None, written: 0 };
        let size = std::fs::metadata(&log.path).map(|m| m.len()).unwrap_or(0);
        if size > LOG_MAX_BYTES {
            log.rotate();
        } else {
            log.written = size;
        }
        log.file = Some(std::fs::OpenOptions::new().create(true).append(true).open(&log.path)?);
        Ok(log)
    }

    fn rotate(&mut self) {
        self.file = None;
        let _ = std::fs::remove_file(&self.previous);
        if std::fs::rename(&self.path, &self.previous).is_err() {
            let _ = std::fs::remove_file(&self.path);
        }
        self.written = 0;
    }
}

impl std::io::Write for RotatingLog {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.written + buf.len() as u64 > LOG_MAX_BYTES {
            self.rotate();
        }
        if self.file.is_none() {
            self.file = Some(std::fs::OpenOptions::new().create(true).append(true).open(&self.path)?);
        }
        let n = self.file.as_mut().map(|f| f.write(buf)).unwrap_or(Ok(buf.len()))?;
        self.written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.as_mut().map(|f| f.flush()).unwrap_or(Ok(()))
    }
}

/// Sends tracing output to `<app data>/zali-win.log` instead of stdout. A GUI-subsystem
/// process has no console, so the default stdout writer would drop every line on the
/// floor — and this shell's log is the only record of what the native layer did
/// (bridge traffic, WS reconnects, update installs). Mirrors the macOS client's
/// zali-debug.log. Falls back to stdout if the file cannot be opened.
fn init_logging() {
    let dir = NativeState::app_data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("zali-win.log");
    // Нативный слой пишет свои трейсы (`native::trace`) на уровне TRACE. Без
    // фильтра `fmt()` пропускал только INFO и выше, а RUST_LOG без фичи
    // `env-filter` не читался вовсе — то есть весь подробный журнал шелла (мост,
    // WS, история, загрузки) не попадал в этот файл никогда. По умолчанию — всё
    // своё, чужие крейты с INFO; RUST_LOG по-прежнему переопределяет.
    let filter = || {
        tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,zali_messenger_win=trace"))
    };
    // Два файла: zali-win.log — всё (нативный слой и строки веба, сообщение моста
    // WEB_LOG), zali-win-errors.log — только WARN/ERROR: причину сбоя видно сразу, не
    // листая тысячи строк нормальной работы. Ротация у каждого своя. Тот же раздел,
    // что у macOS (zali-debug.log / zali-errors.log).
    use tracing_subscriber::prelude::*;
    match (
        RotatingLog::open(path.clone(), dir.join("zali-win.1.log")),
        RotatingLog::open(dir.join("zali-win-errors.log"), dir.join("zali-win-errors.1.log")),
    ) {
        (Ok(log), errors) => {
            let errors_layer = errors.ok().map(|errors| {
                tracing_subscriber::fmt::layer()
                    .with_ansi(false)
                    .with_writer(Mutex::new(errors))
                    .with_filter(tracing_subscriber::filter::LevelFilter::WARN)
            });
            tracing_subscriber::registry()
                .with(
                    tracing_subscriber::fmt::layer()
                        .with_ansi(false)
                        .with_writer(Mutex::new(log))
                        .with_filter(filter()),
                )
                .with(errors_layer)
                .init();
            info!("logging to {}", path.display());
        }
        (Err(_), _) => tracing_subscriber::fmt().with_env_filter(filter()).init(),
    }
}

/// Пишет строку о падении прямо в zali-win.log, мимо tracing: писатель tracing держит
/// `Mutex`, и если сбой случился, пока он занят, лог через него повесил бы процесс
/// вместо того, чтобы его закрыть. Файл открыт на дозапись — с писателем tracing не
/// конфликтует.
fn append_crash_line(line: &str) {
    use std::io::Write;
    let path = NativeState::app_data_dir().join("zali-win.log");
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
        let _ = file.flush();
    }
}

/// Без этого любое падение шелла было невидимым: GUI-процесс без консоли, stderr уходит
/// в никуда, в zali-win.log — ни строчки, окно просто исчезает (так и выглядел вылет на
/// кнопке «развернуть»). Хук паники срабатывает в точке паники — до того, как tao
/// поймает её в своём wndproc и перевыбросит; фильтр необработанных исключений ловит
/// то, что паникой не является (access violation и т. п. в нативном коде).
fn install_crash_logging() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let backtrace = std::backtrace::Backtrace::force_capture();
        append_crash_line(&format!(
            "PANIC (если её никто не поймал — процесс завершится) on thread {:?}: {}\n{}",
            std::thread::current().name().unwrap_or("<unnamed>"),
            info,
            backtrace
        ));
        default_hook(info);
    }));

    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::System::Diagnostics::Debug::{SetUnhandledExceptionFilter, EXCEPTION_POINTERS};

        unsafe extern "system" fn on_unhandled_exception(info: *const EXCEPTION_POINTERS) -> i32 {
            let (code, address) = unsafe {
                info.as_ref()
                    .and_then(|p| p.ExceptionRecord.as_ref())
                    .map(|r| (r.ExceptionCode as u32, r.ExceptionAddress as usize))
                    .unwrap_or((0, 0))
            };
            let module = module_name_for_address(address);
            append_crash_line(&format!(
                "CRASH unhandled exception 0x{code:08X} at 0x{address:X} ({module})\n{}",
                std::backtrace::Backtrace::force_capture()
            ));
            0 // EXCEPTION_CONTINUE_SEARCH: дальше — обычная обработка (WER), процесс завершится
        }
        unsafe {
            SetUnhandledExceptionFilter(Some(on_unhandled_exception));
        }
    }
}

/// Модуль (DLL/exe), в который попадает адрес исключения, — чтобы по строке в логе
/// сразу было видно, чей это код: наш exe, WebView2Loader, драйвер видеокарты…
#[cfg(target_os = "windows")]
fn module_name_for_address(address: usize) -> String {
    use windows_sys::Win32::Foundation::HMODULE;
    use windows_sys::Win32::System::LibraryLoader::{
        GetModuleFileNameW, GetModuleHandleExW, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
        GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
    };
    let mut module: HMODULE = std::ptr::null_mut();
    let found = unsafe {
        GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            address as *const u16,
            &mut module,
        )
    };
    if found == 0 {
        return "unknown module".to_string();
    }
    let mut buf = [0u16; 512];
    let len = unsafe { GetModuleFileNameW(module, buf.as_mut_ptr(), buf.len() as u32) } as usize;
    format!("{} +0x{:X}", String::from_utf16_lossy(&buf[..len]), address - module as usize)
}

/// Кнопка «развернуть/восстановить» в нашем заголовке. Windows: тот же путь, что у
/// системной кнопки, Win+↑ и Aero Snap, — `WM_SYSCOMMAND` в очередь окна. Раньше здесь
/// был `window.set_maximized()` tao: он вызывает `ShowWindow`, а следом перезаписывает
/// стили окна и дёргает `SWP_FRAMECHANGED` прямо изнутри нашего обработчика событий,
/// и вся цепочка WM_SIZE/WM_NCCALCSIZE/ресайз WebView2 шла вложенно в нём — на этой
/// кнопке приложение и вылетало (2026-11, точная точка паники не установлена: на тот
/// момент лога падений не было). Через очередь сообщение обрабатывает `DefWindowProc` уже вне
/// обработчика, а флаг MAXIMIZED tao сам выставит по WM_SIZE. Состояние — `IsZoomed`,
/// то есть реальное состояние окна, а не флаг tao.
fn toggle_maximize(window: &tao::window::Window) {
    #[cfg(target_os = "windows")]
    {
        use raw_window_handle::{HasRawWindowHandle, RawWindowHandle};
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{IsZoomed, PostMessageW, SC_MAXIMIZE, SC_RESTORE, WM_SYSCOMMAND};
        if let RawWindowHandle::Win32(handle) = window.raw_window_handle() {
            let hwnd = handle.hwnd as HWND;
            let command = if unsafe { IsZoomed(hwnd) } != 0 { SC_RESTORE } else { SC_MAXIMIZE };
            if unsafe { PostMessageW(hwnd, WM_SYSCOMMAND, command as usize, 0) } != 0 {
                return;
            }
            error!("PostMessageW(WM_SYSCOMMAND) failed, falling back to tao set_maximized");
        }
    }
    window.set_maximized(!window.is_maximized());
}

fn main() -> wry::Result<()> {
    init_logging();
    install_crash_logging();
    info!("Zali Messenger starting...");
    // Кеш видео из прошлого запуска: токены в памяти не сохраняются, файлы не нужны.
    native::playback::clear_cache();
    #[cfg(target_os = "windows")]
    ensure_single_instance_or_focus_existing();
    #[cfg(target_os = "windows")]
    set_windows_app_user_model_id();
    // The app keeps its own «start with Windows» entry pointed at this exe on every
    // launch, unless the user turned it off (native/autostart.rs). The installer's
    // checkbox used to be the only thing that ever wrote it.
    #[cfg(target_os = "windows")]
    native::register_autostart_on_launch();
    #[cfg(target_os = "windows")]
    register_url_scheme();
    // Первый запуск ссылкой: страница ещё не загружена, ссылку отдадим после старта.
    let launched_with_link = link_from_args().map(|link| save_pending_link(&link)).is_some();
    // Set by that autostart entry so a login-triggered launch doesn't flash a window
    // before dropping to tray.
    let start_minimized = std::env::args().any(|arg| arg == native::START_MINIMIZED_ARG);

    let native_state = Arc::new(Mutex::new(NativeState::load()));
    let init_script = {
        let guard = native_state.lock().expect("native state lock");
        let mut script = guard.initialization_script();
        // Стартовая диагностика WebView-окружения (secure context, WebCrypto, WebRTC,
        // getUserMedia). Уходит в trace-лог шелла через ветку "IPC unknown type"
        // в handle_ipc_message — без расширения bridge-протокола.
        script.push_str(
            "\n;try{window.ipc&&window.ipc.postMessage(JSON.stringify({type:'DIAG_ENV;secure='+window.isSecureContext+';mediaDevices='+!!(navigator.mediaDevices&&navigator.mediaDevices.getUserMedia)+';subtle='+!!(window.crypto&&window.crypto.subtle)+';rtc='+(typeof RTCPeerConnection!=='undefined'),bridgeNonce:window.__ZALI_BRIDGE_NONCE__}));}catch(e){}",
        );
        // Транспорт кадров нативного захвата (native/media/): общая память WebView2,
        // только верхнему фрейму — как и всё в этом скрипте.
        script.push_str(native::media::media_bridge_script());
        // WebView2 выполняет init-скрипты и во вложенных фреймах (песочница
        // аддона) — всё выше только для верхнего фрейма, см. native/frame_guard.rs.
        native::top_frame_only_script(&script)
    };

    let event_loop = tao::event_loop::EventLoopBuilder::<AppEvent>::with_user_event().build();
    // NSApp exists once the event loop is built; the menu must be installed after that.
    #[cfg(target_os = "macos")]
    let _macos_menu = install_macos_menu();
    let proxy = event_loop.create_proxy();
    #[cfg(target_os = "windows")]
    start_show_listener(proxy.clone());

    #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
    let mut window_builder = WindowBuilder::new()
        .with_title("Zali Messenger")
        .with_inner_size(tao::dpi::LogicalSize::new(900.0, 600.0))
        .with_maximized(true)
        .with_visible(!start_minimized);
    // Windows only: drop the native title bar in favor of the in-app titlebar
    // (minimize/maximize/close buttons + drag handled via IPC, see native.rs
    // NativeCapabilities::window_controls). macOS keeps native decorations —
    // both the Swift client and this experimental Rust shell rely on the real
    // traffic-light buttons via titlebarAppearsTransparent instead.
    #[cfg(target_os = "windows")]
    {
        use tao::platform::windows::WindowBuilderExtWindows;
        let (small_icon, taskbar_icon) = window_icons();
        window_builder = window_builder
            .with_decorations(false)
            .with_window_icon(Some(small_icon))
            .with_taskbar_icon(Some(taskbar_icon));
    }
    let window = window_builder.build(&event_loop).unwrap();

    #[cfg(target_os = "windows")]
    let _tray_icon = install_windows_tray(proxy.clone());
    #[cfg(target_os = "windows")]
    spawn_windows_focus_watcher(&window, proxy.clone());

    let runtime = Arc::new(tokio::runtime::Runtime::new().expect("failed to create tokio runtime"));
    let voice_bridge = native::VoiceBridge::new(Arc::clone(&runtime), proxy.clone());
    let message_bridge = native::MessageBridge::new(Arc::clone(&runtime), proxy.clone());
    {
        let guard = native_state.lock().expect("native state lock");
        voice_bridge.configure(
            guard.ws_base_url.clone(),
            Some(guard.api_base_url()),
            guard.auth_token.clone(),
        );
        message_bridge.configure(&guard);
    }
    #[cfg(target_os = "windows")]
    spawn_windows_idle_reporter(Arc::clone(&native_state), Arc::clone(&voice_bridge));
    let native_state_for_ipc = Arc::clone(&native_state);
    let runtime_for_ipc = Arc::clone(&runtime);
    let voice_bridge_for_ipc = Arc::clone(&voice_bridge);
    let message_bridge_for_ipc = Arc::clone(&message_bridge);
    let proxy_for_ipc = proxy.clone();

    // WebView2 нужен писуемый каталог под профиль Chromium (localStorage,
    // IndexedDB, куки, HTTP-кэш, crashpad). Если его не задать, движок берёт
    // умолчание — `<путь к exe>\<имя exe>.WebView2`, то есть кладёт всё состояние
    // клиента рядом с бинарником. Это не косметика:
    //   * профиль привязан к МЕСТУ запуска, поэтому запуск скачанного exe и
    //     установленного даёт два независимых localStorage с разными device_id, а
    //     конверты с ключами при этом адресуются мёртвому устройству;
    //   * при перемещении/переустановке профиль остаётся позади мусором, и
    //     деинсталлятор о нём не знает;
    //   * из нераспиcуемого каталога (Program Files, сетевой шар, распакованный
    //     zip во временной папке) окружение WebView2 не создаётся вовсе, и
    //     приложение не стартует.
    // Кладём профиль туда же, где уже лежит native_config.json.
    #[cfg(target_os = "windows")]
    let mut web_context = {
        let dir = NativeState::app_data_dir().join("WebView2");
        // Разовый переезд со старого места. Ключи разговоров и device identity
        // переживают потерю профиля сами (они в native_config.json и инжектятся в
        // документ при старте), но кэш сообщений на Windows живёт только в
        // localStorage — без переноса история один раз перекачалась бы целиком.
        if !dir.exists() {
            if let Some(legacy) = std::env::current_exe().ok().and_then(|exe| {
                let name = exe.file_name()?.to_string_lossy().into_owned();
                Some(exe.parent()?.join(format!("{name}.WebView2")))
            }) {
                if legacy.is_dir() {
                    if let Some(parent) = dir.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    match std::fs::rename(&legacy, &dir) {
                        Ok(()) => info!("WebView2 profile migrated from {}", legacy.display()),
                        // Не фатально: не переехало — стартуем с чистого профиля,
                        // потеряв только кэш.
                        Err(error) => error!(
                            "WebView2 profile migration from {} failed: {}",
                            legacy.display(),
                            error
                        ),
                    }
                }
            }
        }
        wry::WebContext::new(Some(dir))
    };

    // Фон под страницей — цвет темы из прошлого запуска (светлая/тёмная), а не
    // белый WebView2 по умолчанию: виден до первой отрисовки и при ресайзе.
    let (bg_r, bg_g, bg_b) = native_state
        .lock()
        .map(|guard| guard.startup_background_rgb())
        .unwrap_or((9, 11, 14));
    let webview_builder = WebViewBuilder::new(&window)
        .with_background_color((bg_r, bg_g, bg_b, 255))
        .with_initialization_script(&init_script)
        // Lets F12 / right-click → Inspect open WebView2 DevTools so JS-side
        // trace()/console logs (e.g. publishConversationKeyToPeer failures) are
        // visible without shipping a separate debug build. Local desktop app,
        // no remote attack surface added — same tradeoff as isInspectable on
        // WKWebView on the macOS client.
        .with_devtools(true)
        .with_custom_protocol("zali".into(), move |request| {
            let path = request.uri().path().trim_start_matches('/');
            // Видео из сообщения (playback.rs): `/media/<токен>` на том же origin, с Range.
            if let Some(token) = path.strip_prefix(native::playback::PATH_PREFIX) {
                let range = request
                    .headers()
                    .get(wry::http::header::RANGE)
                    .and_then(|value| value.to_str().ok());
                return native::playback::respond(token, range);
            }
            response_for_asset(path)
        })
        .with_url("zali://localhost/index.html")?
        // Origin pin. `with_ipc_handler` below installs `window.ipc.postMessage`
        // into whatever document the webview holds — not just the bundled one —
        // and that IPC is the whole native API (session token, conversation keys,
        // message sending, file writes). Nothing here ever needs to navigate: the
        // UI is a single `zali://` document that reaches the server through that
        // bridge. Without this a link tap that the shared UI's `openExternalLink`
        // did not intercept loaded a remote page straight into the frame that owns
        // it. Mirrors `decidePolicyFor` on macOS/iOS and `shouldOverrideUrlLoading`
        // on Android.
        .with_navigation_handler(|url| {
            if is_app_origin_url(&url) {
                return true;
            }
            let lowered = url.trim().to_lowercase();
            if lowered.starts_with("http://")
                || lowered.starts_with("https://")
                || lowered.starts_with("mailto:")
                || lowered.starts_with("tel:")
            {
                let _ = native::open_external_url(url.trim());
            }
            false
        })
        // Same pin for `window.open` / `target="_blank"`: WebView2 would otherwise
        // spawn the requested URL in a new webview that inherits the same IPC.
        .with_new_window_req_handler(|url| {
            let lowered = url.trim().to_lowercase();
            if lowered.starts_with("http://") || lowered.starts_with("https://") {
                let _ = native::open_external_url(url.trim());
            }
            false
        })
        // Перезагрузка страницы: её нативные потоки захвата (native/media/) никому не
        // нужны — без этого микрофон и камера оставались бы заняты до выхода.
        .with_on_page_load_handler(|event, _url| {
            if matches!(event, wry::PageLoadEvent::Started) {
                native::media::stop_all();
            }
        })
        .with_ipc_handler(move |msg| {
            native::handle_ipc_message(
                msg,
                Arc::clone(&native_state_for_ipc),
                Arc::clone(&voice_bridge_for_ipc),
                Arc::clone(&message_bridge_for_ipc),
                Arc::clone(&runtime_for_ipc),
                proxy_for_ipc.clone(),
            );
        });

    #[cfg(target_os = "windows")]
    let webview_builder = webview_builder.with_web_context(&mut web_context);

    // Свои аргументы WebView2 заменяют умолчания wry целиком — они повторены (msWebOOUI…,
    // автозапуск звука). Сверх них — H.265 в WebRTC: без WebRtcAllowH265Receive/Send
    // WebView2 не объявлял H.265 в RTCRtpReceiver, и показ экрана с Mac (VideoToolbox: H.265
    // аппаратно, AV1 нет) шёл в H.264 при вдвое большем битрейте (живой звонок 2026-11-24:
    // зритель Windows декодировал AV1/H264/VP8/VP9). Аппаратного декодера HEVC нет — Chromium
    // кодек всё равно не объявит; незнакомое имя фичи он молча пропускает.
    // Фон: свёрнутое окно и окно в трее Chromium считает скрытым и душит таймеры (раз в
    // минуту после 5 мин), а закрытое другими окнами — ещё и рендерер. Так в трее замирали
    // heartbeat сокета, очередь отправки и разбор пришедших сообщений — сообщение ждало, пока
    // окно развернут. Флаги — те же, что у общего браузера показа экрана
    // (`shared_browser.rs`); `CalculateNativeWinOcclusion` — в общем `--disable-features`,
    // второй такой ключ Chromium не складывает с первым, а заменяет им.
    #[cfg(target_os = "windows")]
    let webview_builder = {
        use wry::WebViewBuilderExtWindows;
        webview_builder.with_additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion \
             --disable-background-timer-throttling --disable-renderer-backgrounding \
             --disable-backgrounding-occluded-windows \
             --enable-features=WebRtcAllowH265Receive,WebRtcAllowH265Send,PlatformHEVCDecoderSupport,PlatformHEVCEncoderSupport \
             --autoplay-policy=no-user-gesture-required",
        )
    };

    let webview = webview_builder.build()?;
    if launched_with_link {
        // Дать странице подняться; `TrayShow` заодно покажет окно и отдаст ссылку.
        let proxy_for_link = proxy.clone();
        let _ = std::thread::Builder::new().name("zali-open-link".into()).spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(2500));
            let _ = proxy_for_link.send_event(AppEvent::TrayShow);
        });
    }

    // Window focus (window.set_focus()) and WebView2's own child-HWND focus are
    // tracked separately on Windows — the OS window can be active while the
    // embedded WebView2 control never receives focus, so keystrokes reach no
    // DOM element and typing into e.g. the registration fields silently does
    // nothing. Most launches get WebView2 focus as a side effect of normal
    // window activation, but it is not guaranteed (seen when the window isn't
    // created in the foreground, e.g. right after the installer finishes or
    // via the autostart --start-minimized path once it un-minimizes) — hence
    // reports from only some users. Not gated on start_minimized: focusing a
    // hidden webview is a no-op, and TrayShow below re-focuses it anyway.
    #[cfg(target_os = "windows")]
    webview.focus();

    #[cfg(target_os = "macos")]
    install_media_capture_policy(&webview);

    // Кадры нативного захвата → страница (native/media/shared_buffer.rs). Живёт в
    // потоке окна: COM-объекты WebView2 другим потокам недоступны.
    #[cfg(target_os = "windows")]
    let mut media_poster = native::media::shared_buffer::Poster::default();
    #[cfg(target_os = "windows")]
    media_poster.prepare(&webview);
    #[cfg(target_os = "windows")]
    let media_proxy = proxy.clone();

    // Управление из терминала: поднимается, только если включено в настройках.
    native::control::init(proxy.clone());

    // «Общий браузер» (native/media/shared_browser.rs): его окна живут в этом потоке.
    #[cfg(target_os = "windows")]
    let mut shared_browsers = native::media::shared_browser::Browsers::default();

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        // Ловит паники только нашего кода в этом замыкании. Паники внутри wndproc tao
        // (в том числе вложенного, когда WinAPI-вызов отсюда синхронно шлёт сообщения
        // окну) сюда НЕ попадают: tao запоминает их в своём `catch_unwind` и
        // перевыбрасывает в цикле сообщений уже после возврата из этого замыкания
        // (tao 0.24.1 event_loop.rs, `take_panic_error` → `resume_unwind`), и процесс
        // завершается. Прошлая версия комментария обещала обратное — на этом держалась
        // «защита» от вылета на кнопке «развернуть», которая ничего не защищала (см.
        // `toggle_maximize`). Причину любого вылета теперь пишет `install_crash_logging`.
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        match event {
            Event::UserEvent(AppEvent::EvaluateScript(script)) => {
                if let Err(error) = webview.evaluate_script(&script) {
                    error!("Failed to evaluate JS: {}", error);
                }
            }
            Event::UserEvent(AppEvent::ControlEval(script, reply)) => {
                // native/control.rs: ответ уходит в канал HTTP-потока.
                if let Err(error) = webview.evaluate_script_with_callback(&script, move |value| {
                    let _ = reply.send(value);
                }) {
                    error!("Failed to evaluate control script: {}", error);
                }
            }
            Event::UserEvent(AppEvent::MediaFrame(frame)) => {
                #[cfg(target_os = "windows")]
                if media_poster.post(&webview, &frame) {
                    native::media::transport_unavailable(&media_proxy);
                }
                #[cfg(not(target_os = "windows"))]
                drop(frame);
            }
            #[cfg(target_os = "windows")]
            Event::UserEvent(AppEvent::SharedBrowser(command)) => {
                shared_browsers.handle(command);
            }
            Event::UserEvent(AppEvent::StartDrag) => {
                if let Err(error) = window.drag_window() {
                    error!("Failed to start window drag: {}", error);
                }
            }
            Event::UserEvent(AppEvent::MinimizeWindow) => {
                window.set_minimized(true);
            }
            Event::UserEvent(AppEvent::ToggleMaximizeWindow) => {
                toggle_maximize(&window);
            }
            Event::UserEvent(AppEvent::CloseWindowRequest) => {
                handle_close_request(&window, &webview, control_flow);
            }
            Event::UserEvent(AppEvent::Quit) => {
                info!("Quitting");
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(AppEvent::TrayShow) => {
                // Свёрнутое окно `set_visible(true)` не разворачивает.
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
                webview.focus();
                dispatch_pending_link(&webview);
            }
            Event::UserEvent(AppEvent::SetWindowBackground((r, g, b))) => {
                let _ = webview.set_background_color((r, g, b, 255));
            }
            Event::UserEvent(AppEvent::RequestAttention) => {
                if !window.is_focused() {
                    window.request_user_attention(Some(tao::window::UserAttentionType::Critical));
                }
            }
            Event::UserEvent(AppEvent::SetTaskbarBadge(count)) => {
                #[cfg(target_os = "windows")]
                {
                    use raw_window_handle::{HasRawWindowHandle, RawWindowHandle};
                    if let RawWindowHandle::Win32(handle) = window.raw_window_handle() {
                        native::set_unread_badge(handle.hwnd as isize, count);
                    }
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = count;
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                handle_close_request(&window, &webview, control_flow);
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(_),
                ..
            } => {
                // Windows only: native decorations are off (see WindowBuilder above), so
                // the in-app titlebar draws its own maximize/restore glyph — keep it in
                // sync with Aero-snap / double-click / our own toggle, all of which land
                // here as a resize with no dedicated "maximized changed" tao event.
                #[cfg(target_os = "windows")]
                {
                    let script = format!(
                        "document.getElementById('titlebar')?.classList.toggle('win-maximized', {});",
                        window.is_maximized()
                    );
                    if let Err(error) = webview.evaluate_script(&script) {
                        error!("Failed to sync maximized state: {}", error);
                    }
                }
            }
            _ => {}
        }
        }));
        if let Err(payload) = outcome {
            error!("Recovered from window event-loop panic: {}", panic_message(&payload));
        }
    })
}

/// Best-effort extraction of a human-readable message from a caught panic payload —
/// `std::panic::catch_unwind` only guarantees `Box<dyn Any + Send>`, and panics raised
/// via `panic!("{}", x)` / `.unwrap()` box either `&'static str` or `String`.
fn panic_message(payload: &(dyn std::any::Any + Send)) -> Cow<'static, str> {
    if let Some(s) = payload.downcast_ref::<&'static str>() {
        Cow::Borrowed(*s)
    } else if let Some(s) = payload.downcast_ref::<String>() {
        Cow::Owned(s.clone())
    } else {
        Cow::Borrowed("<non-string panic payload>")
    }
}

/// Shared by the OS close button (when decorations are on) and the in-app close
/// button (Windows, decorations off) so both behave identically.
/// Windows: сообщает вебу, в фокусе ли приложение (`window.__zaliNativeAppFocus`,
/// isAppAttended в web/src/interface/notifications.js). Без этого открытое, но не
/// активное окно с открытым чатом не давало ни уведомления, ни звука: `document.hasFocus()`
/// внутри WebView2 не узнаёт, что окно ушло за другое приложение.
///
/// Опрос, а не `WindowEvent::Focused`: tao шлёт `Focused(false)`, когда фокус просто
/// уходит внутрь дочернего окна WebView2, а при Alt+Tab из вебвью родитель события не
/// получает вовсе. `GetForegroundWindow` отвечает ровно на вопрос «активно ли окно».
/// Состояние повторяется раз в 5 с и без изменений — перезагруженная страница его не знает.
#[cfg(target_os = "windows")]
fn spawn_windows_focus_watcher(window: &tao::window::Window, proxy: tao::event_loop::EventLoopProxy<AppEvent>) {
    use raw_window_handle::{HasRawWindowHandle, RawWindowHandle};
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsIconic, IsWindowVisible};

    let RawWindowHandle::Win32(handle) = window.raw_window_handle() else {
        return;
    };
    let hwnd = handle.hwnd as isize;
    std::thread::spawn(move || {
        let mut last: Option<bool> = None;
        let mut ticks: u32 = 0;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(500));
            let focused = unsafe {
                let hwnd = hwnd as HWND;
                GetForegroundWindow() == hwnd && IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0
            };
            ticks = ticks.wrapping_add(1);
            if last == Some(focused) && ticks % 10 != 0 {
                continue;
            }
            last = Some(focused);
            let script = format!(
                "window.__zaliNativeAppFocus = {}; var ui = window.__ZALI_INTERFACE; if (ui && ui.onNativeAppFocusChange) ui.onNativeAppFocusChange();",
                focused
            );
            if proxy.send_event(AppEvent::EvaluateScript(script)).is_err() {
                break;
            }
        }
    });
}

/// Windows: системный простой для маршрута уведомлений (server/src/device_activity.rs) —
/// уведомление о сообщении уходит только на устройства, где человек что-то делал последние
/// две минуты, а если бездельничают все — на все.
///
/// «Что-то делал» — любой ввод в системе (`GetLastInputInfo`), а не в окне мессенджера:
/// вебвью свёрнутого окна или окна в трее ни мыши, ни клавиатуры не видит, а таймеры ему
/// Chromium режет. Поэтому `client_idle` шлёт оболочка, из своего потока: опрос раз в 5 с,
/// отправка — раз в 30 с, пока человек активен; перестал — молчим, простой на сервере
/// растёт сам. Зеркало macOS DeviceIdleWatcher.swift и Android NativeBridge.noteUserActivity.
#[cfg(target_os = "windows")]
fn spawn_windows_idle_reporter(state: Arc<Mutex<NativeState>>, voice_bridge: Arc<native::VoiceBridge>) {
    use std::time::{Duration, Instant};
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    std::thread::spawn(move || {
        let mut last_reported: Option<(String, Instant)> = None;
        loop {
            std::thread::sleep(Duration::from_secs(5));
            let idle_ms = unsafe {
                let mut info = LASTINPUTINFO {
                    cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
                    dwTime: 0,
                };
                if GetLastInputInfo(&mut info) == 0 {
                    continue;
                }
                // Оба счётчика 32-битные и переполняются раз в 49,7 суток — разность
                // по модулю остаётся верной.
                GetTickCount().wrapping_sub(info.dwTime)
            };
            let device_id = match state.lock() {
                Ok(guard) if guard.auth_token.is_some() => guard.current_device_id.trim().to_string(),
                _ => continue,
            };
            if device_id.is_empty() {
                continue;
            }
            let Some(last_activity) = Instant::now().checked_sub(Duration::from_millis(idle_ms as u64)) else {
                continue;
            };
            // Другой аккаунт или устройство — сообщить сразу.
            if let Some((reported_device, reported_at)) = &last_reported {
                if *reported_device == device_id
                    && last_activity.saturating_duration_since(*reported_at) < Duration::from_secs(30)
                {
                    continue;
                }
            }
            voice_bridge.send_event(serde_json::json!({
                "type": "client_idle",
                "deviceId": device_id,
                "idleSeconds": idle_ms / 1000,
                // Окно активности сервер выбирает по типу: компьютеру — 5 минут
                // (server/src/device_activity.rs, DeviceKind).
                "kind": "desktop",
            }));
            last_reported = Some((device_id, last_activity));
        }
    });
}

fn handle_close_request(window: &tao::window::Window, webview: &wry::WebView, control_flow: &mut ControlFlow) {
    // Windows: hide to tray instead of exiting — the tray icon (and its "Выход"
    // item, which sends AppEvent::Quit) is the only way to actually quit, so local
    // notifications keep working while the window is closed. Other platforms have
    // no tray icon here (macOS quits via the menu bar's PredefinedMenuItem::quit
    // instead) and keep the old close-to-exit behavior.
    #[cfg(target_os = "windows")]
    {
        info!("Hiding to tray");
        // Звонок продолжается, а вот показ экрана, общий браузер и отдача управления
        // без окна на экране нужны только в тягость (и опасны: человек считает, что
        // закрыл приложение) — страница их гасит (events.js, __zaliWindowHidden).
        if let Err(error) = webview.evaluate_script("window.__zaliWindowHidden && window.__zaliWindowHidden()") {
            error!("Failed to notify page about hiding to tray: {}", error);
        }
        window.set_visible(false);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, webview);
        info!("Closing application");
        *control_flow = ControlFlow::Exit;
    }
}
