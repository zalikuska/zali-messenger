import AppKit
import WebKit
import UserNotifications

// Pure AppKit host. There is no SwiftUI anywhere in the window: the WKWebView is a
// direct subview of the window's content view.
//
// This is not a style preference — it is the fix for a hard crash. WebKit installs a
// `WKMouseTrackingObserver` tracking area on the web view and, on EVERY mouse-moved
// event, calls `-hitTest:` on the window's content view to decide whether the web view
// is topmost under the cursor. While the content view was SwiftUI's `NSHostingView`,
// that hit test ran SwiftUI's responder machinery, whose
// `NSViewResponder.platformCurrentEvent` getter goes through `MainActor.assumeIsolated`
// — and on macOS 27 (26A5425a) that call dereferences a garbage executor pointer and
// segfaults. Stack, identical across every report:
//
//   swift_getObjectType <- swift_task_isMainExecutorImpl <- MainActor.assumeIsolated
//   <- NSViewResponder.platformCurrentEvent.getter <- ...ViewResponder.hitTest
//   <- NSHostingView.hitTest <- -[WKMouseTrackingObserver mouseMoved:]
//
// With a plain NSView content view the same tracking area hit-tests plain AppKit views
// and never enters that code path, so the crash cannot occur. It also stops running a
// full SwiftUI hit test on every mouse move over a window that is 100% web view.
//
// Everything the SwiftUI `App`/`WindowGroup` used to provide is reproduced here: the
// hidden title bar, the minimum size, the dark appearance, the window background colour,
// and the main menu (without it Cmd+C/V/X/A/Q do not work in a WKWebView — the same
// reason the Rust shell builds a menu with `muda`).
class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, UNUserNotificationCenterDelegate {
    private var window: NSWindow?
    private let webViewFactory = WebView()
    private var coordinator: WebView.Coordinator?
    /// Отказ от App Nap на всё время работы — см. applicationDidFinishLaunching.
    private var appNapOptOut: NSObjectProtocol?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        // App Nap: окно спрятано (закрытие окна его только прячет), звука нет — и система
        // «усыпляет» приложение: таймеры сдвигаются на десятки секунд, сеть тоже. Под это
        // попадали heartbeat сокета (сервер и клиент считали соединение живым, кадры шли в
        // никуда), повторы отправки и решение веба об уведомлении — сообщения в фоне
        // опаздывали. Мессенджеру нужно быть на связи; сон самой машины это не запрещает.
        appNapOptOut = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep],
            reason: "Доставка сообщений и звонков в фоне"
        )
        // Кеш видео из прошлого запуска: токены в памяти не сохраняются.
        MediaPlayback.shared.clearCache()
        installMainMenu()
        buildWindow()
        NSApp.activate(ignoringOtherApps: true)
        maximizeMainWindow()
        // Системный простой → маршрут уведомлений по активности (DeviceIdleWatcher).
        DeviceIdleWatcher.shared.start()
        observeScreenLock()
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            DispatchQueue.main.async {
                if settings.authorizationStatus == .denied {
                    self.showNotificationDeniedAlert()
                } else {
                    NativeNotificationService.shared.requestAuthorization()
                }
            }
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        NativeNotificationService.shared.recheckAuthorizationStatus()
        syncWebAppFocus()
    }

    func applicationDidResignActive(_ notification: Notification) { syncWebAppFocus() }
    func windowDidBecomeKey(_ notification: Notification) { syncWebAppFocus() }
    func windowDidResignKey(_ notification: Notification) { syncWebAppFocus() }
    func windowDidMiniaturize(_ notification: Notification) { syncWebAppFocus() }
    func windowDidDeminiaturize(_ notification: Notification) { syncWebAppFocus() }

    /// Экран заблокирован или погас: приложение остаётся «активным» и с ключевым окном,
    /// и открытый чат глушил уведомление — а на заблокированном экране его никто не
    /// видит, зато баннер на экране блокировки увидят.
    private var screenLocked = false

    private func observeScreenLock() {
        let distributed = DistributedNotificationCenter.default()
        let workspace = NSWorkspace.shared.notificationCenter
        let lock: (Notification) -> Void = { [weak self] _ in
            self?.screenLocked = true
            self?.syncWebAppFocus()
        }
        let unlock: (Notification) -> Void = { [weak self] _ in
            self?.screenLocked = false
            self?.syncWebAppFocus()
        }
        distributed.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main, using: lock)
        distributed.addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main, using: unlock)
        workspace.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main, using: lock)
        workspace.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main, using: lock)
        workspace.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main, using: unlock)
        // Экран просто погас и проснулся без пароля — снятия блокировки не будет.
        workspace.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.screenLocked = AppDelegate.isScreenLockedNow()
            self?.syncWebAppFocus()
        }
    }

    private static func isScreenLockedNow() -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["CGSSessionScreenIsLocked"] as? Bool) ?? false
    }

    // Уведомление и звук идут, когда приложение не в фокусе, даже при открытом чате
    // (isAppAttended в web/src/interface/notifications.js). document.hasFocus() в
    // WKWebView не всегда меняется при уходе в другое приложение — фокус сообщаем явно.
    //
    // Не private: то же самое обязан сделать didFinish в WebView.swift. Флаг живёт в
    // документе, поэтому любая перезагрузка вебвью его стирает, а события фокуса до
    // следующего переключения приложений не приходят — и до тех пор isAppAttended()
    // снова опирается на ненадёжный document.hasFocus(). Зеркало Android
    // (onPageFinished в MainActivity.kt) и Windows (опрос в main.rs).
    func syncWebAppFocus() {
        let focused = NSApp.isActive && (window?.isKeyWindow ?? false) && !(window?.isMiniaturized ?? true)
            && !screenLocked
        let script = "window.__zaliNativeAppFocus = \(focused); var ui = window.__ZALI_INTERFACE; if (ui && ui.onNativeAppFocusChange) ui.onNativeAppFocusChange();"
        coordinator?.webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    // Ссылка из браузера (`zalimsg://c/@тег`, `…/server/<код>`, `…/profile/<имя>`): схема
    // объявлена в Info.plist (scripts/build_app.sh). Разбирает и подтверждает её веб
    // (openZaliLink в deep_links.js): вступление всё равно спрашивает «Вступить?».
    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls where url.scheme?.lowercased() == "zalimsg" {
            showMainWindow()
            openAppLink(url.absoluteString)
        }
    }

    /// Веб может быть ещё не загружен (запуск ссылкой): ждём вебвью, затем страница сама
    /// ждёт `__ZALI_INTERFACE`, как и Android (openConversationFromNotification).
    private func openAppLink(_ link: String, attempt: Int = 0) {
        guard let webView = coordinator?.webView else {
            if attempt < 40 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.openAppLink(link, attempt: attempt + 1) } }
            return
        }
        guard let data = try? JSONSerialization.data(withJSONObject: [link]), let literal = String(data: data, encoding: .utf8) else { return }
        let script = "(function go(n){var ui=window.__ZALI_INTERFACE;if(ui&&ui.openZaliLink){ui.openZaliLink(\(literal)[0]);}else if(n<60){setTimeout(function(){go(n+1)},250);}})(0);"
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    // Closing the window does not quit. Whether an incoming message deserves a
    // notification is decided inside the WebView (receiveMessage → SHOW_NOTIFICATION),
    // so an app that exits on the red button stopped notifying the moment the user did
    // what every other macOS messenger allows. The window is hidden instead (see
    // windowShouldClose) and comes back from the Dock or a notification; Cmd+Q quits.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { showMainWindow() }
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // orderOut on a fullscreen window leaves an empty black Space behind; hiding the
        // app gives the same "gone, but still running" result there.
        if sender.styleMask.contains(.fullScreen) {
            NSApp.hide(nil)
        } else {
            sender.orderOut(nil)
        }
        return false
    }

    private func showMainWindow() {
        if NSApp.isHidden { NSApp.unhide(nil) }
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    // Clicking a notification only activates the app — with the window closed that
    // would leave the user looking at nothing.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        DispatchQueue.main.async {
            self.showMainWindow()
            completionHandler()
        }
    }

    // MARK: - Window

    private func buildWindow() {
        let coordinator = webViewFactory.makeCoordinator()
        self.coordinator = coordinator
        let webView = webViewFactory.makeWebView(coordinator: coordinator)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 820),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Zali Messenger"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = true
        window.minSize = NSSize(width: 900, height: 700)
        // Светлота и фон — как в прошлый раз (SET_APPEARANCE из styler.js), чтобы
        // окно не открывалось тёмным, пока грузится светлая страница.
        window.appearance = NSAppearance(named: WindowAppearance.storedIsLight ? .aqua : .darkAqua)
        window.backgroundColor = WindowAppearance.storedBackground
        // Restoration would otherwise reopen whatever size the window was left at, and
        // maximizeMainWindow() below already picks the frame on every launch.
        window.isRestorable = false
        // Close hides instead of quitting — see windowShouldClose.
        window.delegate = self

        let container = NSView(frame: window.contentLayoutRect)
        container.autoresizingMask = [.width, .height]
        container.wantsLayer = true
        container.layer?.backgroundColor = window.backgroundColor.cgColor
        window.contentView = container

        webView.frame = container.bounds
        webView.autoresizingMask = [.width, .height]
        container.addSubview(webView)

        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(webView)
        self.window = window
    }

    // Fills the screen like clicking the zoom button, without going into native
    // fullscreen (no Space switch, menu bar/dock stay visible, traffic lights stay put).
    private func maximizeMainWindow() {
        DispatchQueue.main.async { [weak self] in
            guard let window = self?.window else { return }
            guard let screen = window.screen ?? NSScreen.main else { return }
            window.setFrame(screen.visibleFrame, display: true)
        }
    }

    // MARK: - Menu

    private func installMainMenu() {
        let appName = (Bundle.main.infoDictionary?["CFBundleName"] as? String) ?? "Zali Messenger"
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "О программе \(appName)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Скрыть \(appName)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "Скрыть остальные", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Показать все", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Завершить \(appName)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Правка")
        editMenu.addItem(withTitle: "Отменить", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = editMenu.addItem(withTitle: "Повторить", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Вырезать", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Копировать", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Вставить", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Выбрать все", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Окно")
        windowMenu.addItem(withTitle: "Свернуть", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Закрыть", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    private func showNotificationDeniedAlert() {
        let alert = NSAlert()
        alert.messageText = "Уведомления отключены"
        alert.informativeText = "Разрешите уведомления для Zali Messenger в Системных настройках."
        alert.addButton(withTitle: "Открыть настройки")
        alert.addButton(withTitle: "Позже")

        if alert.runModal() == .alertFirstButtonReturn {
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.notifications") {
                NSWorkspace.shared.open(url)
            }
        }
    }
}

@main
enum ZaliMessengerMain {
    // NSApplication.delegate is a weak reference, so the delegate has to outlive main().
    private static let delegate = AppDelegate()

    static func main() {
        let app = NSApplication.shared
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }
}
