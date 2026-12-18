//! Геопозиция «Карты» (GEO_WATCH из веба, web/src/interface/geo.js) —
//! `Windows.Devices.Geolocation.Geolocator`.
//!
//! WebView2 отдаёт `navigator.geolocation` только через свой диалог разрешения, а мы его
//! не показываем, поэтому позицию даёт оболочка: точки уходят в страницу как
//! `window.receiveNativeGeo({ type: 'position', lat, lon, acc, at })`, шифрует и
//! отправляет их сам веб. Разрешение — системное «Расположение» Windows
//! (`RequestAccessAsync`); выключено — `{ type: 'error', code: 'denied' }`.
//!
//! Весь WinRT — в одном долгоживущем потоке с MTA: объекты Geolocator живут, пока жив
//! апартамент, а поток окна (STA) блокировать ожиданием `RequestAccessAsync` нельзя.
//! Фонового режима у десктопа нет: приложение работает, пока запущено (в том числе в
//! трее), поэтому `background` здесь ничего не меняет.

use super::AppEvent;
use serde_json::Value;
use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, OnceLock};
use tao::event_loop::EventLoopProxy;

#[cfg(target_os = "windows")]
pub const SUPPORTED: bool = true;
#[cfg(not(target_os = "windows"))]
pub const SUPPORTED: bool = false;

#[cfg(target_os = "windows")]
fn emit(proxy: &EventLoopProxy<AppEvent>, payload: Value) {
    let script = format!("window.receiveNativeGeo && window.receiveNativeGeo({payload});");
    let _ = proxy.send_event(AppEvent::EvaluateScript(script));
}

fn worker(proxy: &EventLoopProxy<AppEvent>) -> Option<Sender<bool>> {
    static WORKER: OnceLock<Mutex<Option<Sender<bool>>>> = OnceLock::new();
    let slot = WORKER.get_or_init(|| Mutex::new(None));
    let mut guard = slot.lock().ok()?;
    if guard.is_none() {
        let (tx, rx) = mpsc::channel::<bool>();
        let proxy = proxy.clone();
        std::thread::Builder::new()
            .name("zali-geo".into())
            .spawn(move || run(rx, proxy))
            .ok()?;
        *guard = Some(tx);
    }
    guard.clone()
}

/// GEO_WATCH: `active` — позиция нужна (экран карты или «Делиться»).
pub fn sync(payload: &Value, proxy: &EventLoopProxy<AppEvent>) {
    let active = payload.get("active").and_then(Value::as_bool).unwrap_or(false);
    if !SUPPORTED {
        return;
    }
    if let Some(tx) = worker(proxy) {
        let _ = tx.send(active);
    }
}

#[cfg(not(target_os = "windows"))]
fn run(rx: mpsc::Receiver<bool>, _proxy: EventLoopProxy<AppEvent>) {
    while rx.recv().is_ok() {}
}

#[cfg(target_os = "windows")]
fn run(rx: mpsc::Receiver<bool>, proxy: EventLoopProxy<AppEvent>) {
    use serde_json::json;
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
    use windows::Devices::Geolocation::{
        GeolocationAccessStatus, Geolocator, PositionAccuracy, PositionChangedEventArgs, PositionStatus,
        StatusChangedEventArgs,
    };
    use windows::Foundation::TypedEventHandler;

    // MTA на всю жизнь потока (поток не завершается — парный CoUninitialize не нужен).
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    // (Geolocator, токен PositionChanged, токен StatusChanged)
    let mut watch: Option<(Geolocator, i64, i64)> = None;

    let stop = |watch: &mut Option<(Geolocator, i64, i64)>| {
        if let Some((locator, pos, status)) = watch.take() {
            let _ = locator.RemovePositionChanged(pos);
            let _ = locator.RemoveStatusChanged(status);
        }
    };

    let start = |proxy: &EventLoopProxy<AppEvent>| -> windows::core::Result<Option<(Geolocator, i64, i64)>> {
        let access = Geolocator::RequestAccessAsync()?.get()?;
        if access != GeolocationAccessStatus::Allowed {
            emit(proxy, json!({ "type": "error", "code": "denied" }));
            return Ok(None);
        }
        let locator = Geolocator::new()?;
        locator.SetDesiredAccuracy(PositionAccuracy::High)?;
        locator.SetMovementThreshold(5.0)?;
        locator.SetReportInterval(5_000)?;
        let pos_proxy = proxy.clone();
        let pos = locator.PositionChanged(&TypedEventHandler::<Geolocator, PositionChangedEventArgs>::new(
            move |_, args| {
                let Some(args) = args.as_ref() else { return Ok(()) };
                let coordinate = args.Position()?.Coordinate()?;
                let point = coordinate.Point()?.Position()?;
                // DateTime — сотни наносекунд с 1601-01-01 UTC.
                let at = (coordinate.Timestamp()?.UniversalTime - 116_444_736_000_000_000) / 10_000;
                emit(&pos_proxy, json!({
                    "type": "position",
                    "lat": point.Latitude,
                    "lon": point.Longitude,
                    "acc": coordinate.Accuracy().unwrap_or(0.0),
                    "at": at,
                }));
                Ok(())
            },
        ))?;
        let status_proxy = proxy.clone();
        let status = locator.StatusChanged(&TypedEventHandler::<Geolocator, StatusChangedEventArgs>::new(
            move |_, args| {
                let Some(args) = args.as_ref() else { return Ok(()) };
                let status = args.Status()?;
                if status == PositionStatus::Disabled {
                    emit(&status_proxy, json!({ "type": "error", "code": "denied" }));
                } else if status == PositionStatus::NotAvailable {
                    emit(&status_proxy, json!({ "type": "error", "code": "unavailable" }));
                }
                Ok(())
            },
        ))?;
        Ok(Some((locator, pos, status)))
    };

    while let Ok(mut active) = rx.recv() {
        // Пачка команд подряд — важна последняя.
        while let Ok(next) = rx.try_recv() {
            active = next;
        }
        if !active {
            stop(&mut watch);
            continue;
        }
        if watch.is_some() {
            continue;
        }
        match start(&proxy) {
            Ok(w) => watch = w,
            Err(error) => {
                eprintln!("geo: Geolocator: {error}");
                emit(&proxy, json!({ "type": "error", "code": "unavailable", "message": error.message() }));
            }
        }
    }
    stop(&mut watch);
}
