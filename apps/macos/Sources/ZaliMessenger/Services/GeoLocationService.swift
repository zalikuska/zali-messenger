import CoreLocation
import Foundation

/// Геопозиция для «Карты» (GEO_WATCH из веба, web/src/interface/geo.js).
///
/// В WKWebView `navigator.geolocation` упирается в разрешения оболочки и показывает свой
/// диалог на каждый запуск, поэтому позицию даёт CoreLocation, а веб получает точки через
/// `window.receiveNativeGeo` и сам шифрует и отправляет их — как в браузере.
///
/// Разрешение — системное «Службы геолокации» для приложения (`NSLocationUsageDescription`
/// в Info.plist, scripts/build_app.sh). Фонового режима у Mac нет: приложение и так живёт,
/// пока открыто, поэтому `background` из GEO_WATCH здесь ничего не меняет.
final class GeoLocationService: NSObject, CLLocationManagerDelegate {
    static let shared = GeoLocationService()

    /// Куда отдавать JSON точки или ошибки (WebView.Coordinator → window.receiveNativeGeo).
    var emit: ((String) -> Void)?

    private var manager: CLLocationManager?
    private var active = false

    /// GEO_WATCH. Вызывается с главного потока (обработчик моста).
    /// `prompt: false` — системный запрос разрешения не показывать (вкладка «Карта» закрыта):
    /// уже выданное разрешение работает сразу, невыданное ждёт открытия вкладки.
    func sync(active: Bool, prompt: Bool = true) {
        self.active = active
        if !active {
            manager?.stopUpdatingLocation()
            return
        }
        let manager = self.manager ?? {
            let m = CLLocationManager()
            m.delegate = self
            m.distanceFilter = 5
            self.manager = m
            return m
        }()
        // Энергия уходит на точность, а не на фильтр расстояния: лучшая нужна только на
        // открытой вкладке «Карта» (`prompt`), для передачи кругам хватает сотни метров.
        manager.desiredAccuracy = prompt ? kCLLocationAccuracyBest : kCLLocationAccuracyHundredMeters
        switch manager.authorizationStatus {
        case .notDetermined:
            // Ответ придёт в locationManagerDidChangeAuthorization — там и начнём.
            if prompt { manager.requestWhenInUseAuthorization() }
        case .denied, .restricted:
            emitError("denied")
        default:
            if !CLLocationManager.locationServicesEnabled() {
                emitError("unavailable", message: "Службы геолокации выключены в настройках macOS")
                return
            }
            manager.startUpdatingLocation()
        }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard active else { return }
        switch manager.authorizationStatus {
        case .notDetermined:
            break
        case .denied, .restricted:
            emitError("denied")
        default:
            manager.startUpdatingLocation()
        }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard active, let location = locations.last, location.horizontalAccuracy >= 0 else { return }
        let payload: [String: Any] = [
            "type": "position",
            "lat": location.coordinate.latitude,
            "lon": location.coordinate.longitude,
            "acc": location.horizontalAccuracy,
            "at": Int64(location.timestamp.timeIntervalSince1970 * 1000),
        ]
        send(payload)
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        guard active else { return }
        let code = (error as? CLError)?.code
        if code == .locationUnknown { return } // временно: следующая попытка будет сама
        emitError(code == .denied ? "denied" : "unavailable", message: error.localizedDescription)
    }

    private func emitError(_ code: String, message: String = "") {
        var payload: [String: Any] = ["type": "error", "code": code]
        if !message.isEmpty { payload["message"] = message }
        send(payload)
    }

    private func send(_ payload: [String: Any]) {
        // Только через zaliJSONString (Services/JSONSafe.swift): JSONSerialization на
        // негодном значении бросает ObjC-исключение, которое try? не ловит.
        guard let json = zaliJSONString(payload) else { return }
        emit?(json)
    }
}
