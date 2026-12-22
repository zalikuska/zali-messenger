import WebKit
import AppKit
import CoreBridge

class ZaliNativeWebView: WKWebView {
    override var acceptsFirstResponder: Bool { true }
    override var canBecomeKeyView: Bool { true }
    
    override func mouseDown(with event: NSEvent) {
        self.window?.makeFirstResponder(self)
        super.mouseDown(with: event)
    }

    override func keyDown(with event: NSEvent) {
        super.keyDown(with: event)
    }
    
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        self.window?.makeKeyAndOrderFront(nil)
    }
}

/// Bounds how many history reloads run at once (see Coordinator.historyReloadGate).
///
/// LIFO on purpose: the newest request is usually the chat the user just opened, and it
/// must not wait behind the tail of a background catch-up burst. A reload superseded
/// while it waited returns right after acquiring, so draining stale waiters is cheap.
fileprivate actor HistoryReloadGate {
    private var available: Int
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(limit: Int) {
        available = limit
    }

    func acquire() async {
        if available > 0 {
            available -= 1
            return
        }
        await withCheckedContinuation { waiters.append($0) }
    }

    func release() {
        if let next = waiters.popLast() {
            next.resume()
        } else {
            available += 1
        }
    }
}

struct WebView {
    class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
        // In-flight SEND_MESSAGE clientId guard, mirroring Windows' in_flight_send_client_ids
        // (native.rs). Without it a rapid double-trigger (double Enter, a retry racing the
        // first attempt) could pack+upload the same message twice.
        private static let sendGuardQueue = DispatchQueue(label: "com.zali.messenger.sendGuard")
        private static var inFlightSendClientIds = Set<String>()

        private static func tryClaimSendClientId(_ id: String) -> Bool {
            guard !id.isEmpty else { return true }
            return sendGuardQueue.sync {
                guard !inFlightSendClientIds.contains(id) else { return false }
                inFlightSendClientIds.insert(id)
                return true
            }
        }

        private static func releaseSendClientId(_ id: String) {
            guard !id.isEmpty else { return }
            sendGuardQueue.sync { _ = inFlightSendClientIds.remove(id) }
        }

        weak var webView: WKWebView?
        /// Reload tokens and tasks are per conversation (peer / "serverId:channelId"),
        /// not one shared slot. With a single slot every reload superseded the previous
        /// one, and the reconnect catch-up (catchUpBackgroundContactsAfterReconnect /
        /// catchUpBackgroundChannelsAfterReconnect in state_sync.js) sends one
        /// REFRESH_HISTORY per contact and one LOAD_SERVER_HISTORY per channel in a
        /// burst — so only the LAST conversation of the burst was ever reloaded.
        /// Messages that arrived anywhere else while the socket was down produced no
        /// notification and no unread badge until that chat was opened by hand. Only an
        /// older reload of the SAME conversation may be superseded. Guarded by
        /// historyReloadLock: the tokens are read from the reload Tasks, off main.
        private let historyReloadLock = NSLock()
        private var directHistoryReloadTokens: [String: UUID] = [:]
        private var serverHistoryReloadTokens: [String: UUID] = [:]
        private var reloadHistoryTasks: [String: Task<Void, Never>] = [:]
        private var reloadServerHistoryTasks: [String: Task<Void, Never>] = [:]
        /// `historyPage` из последнего REFRESH_HISTORY / LOAD_SERVER_HISTORY: дельта истории
        /// (HistoryDelta.swift) отдаёт странице только изменённое. Под historyReloadLock.
        private var historyPageSession = ""
        /// Сколько самых новых строк переписки уже отдано вебу в этой загрузке страницы (окно + догрузки
        /// вверх). LOAD_OLDER_HISTORY берёт отсюда `offset`. Под historyReloadLock, сбрасывается вместе с
        /// новой страницей.
        private var historyDepths: [String: Int] = [:]

        private func setHistoryPageSession(_ page: String) {
            historyReloadLock.lock()
            if page != historyPageSession { historyDepths = [:] }
            historyPageSession = page
            historyReloadLock.unlock()
        }

        /// Размер окна от веба (`limit`, см. historyWindowLimit в web/src/interface/native_bridge.js):
        /// по области, зажат в 10…200, по умолчанию — NetworkService.historyWindowSize.
        private var historyLimits: [String: Int] = [:]

        private func noteHistoryLimit(_ scope: String, _ dict: [String: Any]) {
            let raw = (dict["limit"] as? NSNumber)?.intValue ?? NetworkService.historyWindowSize
            historyReloadLock.lock()
            historyLimits[scope] = min(200, max(10, raw))
            historyReloadLock.unlock()
        }

        private func historyLimit(_ scope: String) -> Int {
            historyReloadLock.lock()
            defer { historyReloadLock.unlock() }
            return historyLimits[scope] ?? NetworkService.historyWindowSize
        }

        private func historyDepth(_ scope: String) -> Int {
            historyReloadLock.lock()
            defer { historyReloadLock.unlock() }
            return historyDepths[scope] ?? 0
        }

        private func recordHistoryDepth(_ scope: String, through count: Int) {
            historyReloadLock.lock()
            defer { historyReloadLock.unlock() }
            historyDepths[scope] = max(historyDepths[scope] ?? 0, count)
        }

        private func currentHistoryPageSession() -> String {
            historyReloadLock.lock()
            defer { historyReloadLock.unlock() }
            return historyPageSession
        }
        /// ...and since reloads no longer cancel each other, the burst is bounded here
        /// instead. Each reload pages the whole history through httpSession, where a
        /// queued request already ages against timeoutIntervalForRequest (see
        /// renderHistoryRecords): a catch-up of dozens of chats started all at once
        /// would time itself out, along with the live traffic sharing that pool.
        fileprivate static let historyReloadGate = HistoryReloadGate(limit: 2)
        /// Successful decryptions, keyed by message id. Archives are immutable once
        /// stored, so a hit is always valid (an edit replaces the archive behind the
        /// id and explicitly evicts it — see forgetDecryptedMessage).
        ///
        /// Bounded, unlike the version this replaces. Entries hold every attachment
        /// inline as a base64 data URL, and nothing ever evicted one, so a long
        /// conversation with photos pinned its entire decrypted self in memory for the
        /// life of the process. The Windows shell has carried these same two limits
        /// from the start (`DECRYPTED_CACHE_MAX_ENTRIES` / `_MAX_ENTRY_BYTES` in
        /// native/cache.rs); this is the missing half of that pair.
        private var decryptedMessageCache: [String: [String: Any]] = [:]
        /// Разговоры, историю которых в этом запуске уже просили с вложенными
        /// архивами (см. takeHistoryInlineArchives). Зовётся из фоновых задач.
        private var historyInlineTaken: Set<String> = []
        private let historyInlineLock = NSLock()
        private var decryptedMessageCacheOrder: [String] = []
        /// Guards the three decryption caches below.
        ///
        /// renderHistoryRecord runs inside a TaskGroup — four records concurrently —
        /// so every read and write of these lives on an arbitrary thread. The positive
        /// cache was already being mutated that way; adding the eviction order and the
        /// negative cache alongside it made an unsynchronised Dictionary/Array a
        /// genuine hazard rather than a latent one (a Dictionary resized from two
        /// threads corrupts, it does not merely lose a write). A plain lock is enough
        /// here: every critical section is a handful of dictionary operations, and the
        /// alternative — making the Coordinator an actor — would ripple through every
        /// bridge callback for no additional safety.
        private let decryptCacheLock = NSLock()
        private static let decryptedCacheMaxEntries = 2048
        /// Потолок одной записи — больше любого сообщения (100 МиБ файлов × 4/3 base64).
        /// Был 1 МБ: сообщение с фото/видео крупнее ~750 КБ (вложение едет внутри
        /// data:-URL) не кешировалось никогда и заново скачивалось и расшифровывалось
        /// (PBKDF2 210k) на каждом обновлении истории — на каждом переключении чата.
        /// Память держит общий бюджет ниже, с вытеснением самых старых записей.
        /// Зеркало Windows (native/cache.rs) и Android (NativeBridge.kt).
        private static let decryptedCacheMaxEntryBytes = 160 * 1024 * 1024
        private static let decryptedCacheMaxTotalBytes = 384 * 1024 * 1024
        private var decryptedMessageCacheSizes: [String: Int] = [:]
        private var decryptedMessageCacheBytes = 0
        /// Ceiling on the keys tried against one archive. See the fallback loop in
        /// renderHistoryRecord for why an unbounded sweep is not affordable.
        private static let maxDecryptCandidates = 12
        /// Вложение крупнее этого в веб строкой не идёт — только описание, байты по нажатию
        /// (DOWNLOAD_MESSAGE_ATTACHMENT). То же, что INLINE_ATTACHMENT_MAX_BYTES на Android.
        private static let inlineAttachmentMaxBytes: UInt64 = 16 * 1024 * 1024

        /// Message ids that could NOT be opened, and the key material that failed.
        ///
        /// Failures were deliberately not cached, on the reasoning that the state
        /// repairs itself once key sync converges. It does — but until it does, every
        /// history refresh re-downloaded each unreadable archive and re-ran the whole
        /// candidate sweep against it, and each attempt is two PBKDF2-SHA256 passes at
        /// 210 000 iterations. Twenty candidates on fifty unreadable messages is
        /// thousands of derivations, repeated on every `key_envelope_available` push —
        /// which is exactly when a conversation is unreadable and pushes are frequent.
        ///
        /// The self-repair is kept by storing WHICH key set failed: the moment any new
        /// key material arrives the fingerprint changes, every entry is stale, and the
        /// retry happens immediately. Re-running the sweep against a key set already
        /// known not to work is the only thing this removes.
        private var failedDecryptKeyFingerprint: [String: Int] = [:]
        // All trailing-edge debounced refreshes share one keyed store (see debounce()).
        // Distinct keys are independent, so e.g. per-peer history reloads
        // ("reloadHistory:<username>") never cancel each other — a single shared work item
        // would reload only the last peer of a reconnect catch-up burst.
        private var debounceWorkItems: [String: DispatchWorkItem] = [:]
        private var pendingUpdateArchivePath: URL?

        /// Plain file, not Keychain (see sharedAppSupportDir below for why): a Keychain
        /// item's ACL is bound to the app's code signature, and build_app.sh's ad-hoc
        /// signature changes on every rebuild — each rebuild made macOS treat the app as
        /// "a different app" wanting access to its own previously-stored key, showing a
        /// consent dialog on every single launch after a rebuild. This key is a single
        /// legacy value (not per-user, matching the original Keychain account naming).
        private static var legacyCryptoKeyFilePath: URL? {
            sharedAppSupportDir?.appendingPathComponent("legacy_crypto_key.txt")
        }

        static func saveLegacyCryptoKey(_ value: String) {
            guard let path = legacyCryptoKeyFilePath else { return }
            if value.isEmpty {
                try? FileManager.default.removeItem(at: path)
                return
            }
            try? writeSecretFile(value, to: path)
        }

        static func loadLegacyCryptoKey() -> String {
            guard let path = legacyCryptoKeyFilePath,
                  let value = try? String(contentsOf: path, encoding: .utf8) else { return "" }
            return value.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        /// Drops every `shared_device_identity_*.json` export (all accounts). After a
        /// server reset the device ids inside them are unknown to the server, and an
        /// injected unknown identity is worse than none: it keeps the client claiming a
        /// device nobody ever addressed a key envelope to.
        static func removeSharedDeviceIdentities() {
            guard let dir = sharedAppSupportDir else { return }
            let files = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
            for name in files where name.hasPrefix("shared_device_identity_") && name.hasSuffix(".json") {
                try? FileManager.default.removeItem(at: dir.appendingPathComponent(name))
            }
        }

        /// Loads the shared device identity for `username` so it can be injected at
        /// document-start (mirror of `exportDeviceIdentityToSharedFile`, and of the Rust
        /// shell's read at native.rs). Without this, a WebView localStorage wipe (rebuild
        /// or cleared data) mints a fresh device_id even though a valid identity sits on
        /// disk — orphaning every key envelope addressed to the old recipient_device_id.
        /// Returns the raw JSON only if it parses; a corrupt export must never break page load.
        static func loadSharedDeviceIdentity(for username: String) -> String? {
            let user = username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !user.isEmpty, let dir = sharedAppSupportDir else { return nil }
            let path = dir.appendingPathComponent("shared_device_identity_\(user).json")
            guard let raw = try? String(contentsOf: path, encoding: .utf8) else { return nil }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty,
                  let data = trimmed.data(using: .utf8),
                  (try? JSONSerialization.jsonObject(with: data)) != nil else { return nil }
            return trimmed
        }

        /// Deliberately a plain file, not Keychain: this app and the Rust shell
        /// (`dist/macos-rust`) run unsandboxed under the same OS user, so a shared
        /// directory needs no cross-app consent dialog. Mirrors native.rs's own
        /// app_data_dir() so both shells agree on the location.
        private static var sharedAppSupportDir: URL? = {
            guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
                return nil
            }
            let dir = base.appendingPathComponent("ZaliMessenger", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            // Здесь лежат ключ шифрования и приватный ключ устройства открытым
            // текстом (без Keychain — см. выше). Каталог и эти файлы создавались
            // 0755/0644: читать их мог любой пользователь этого Mac, которому
            // открыт путь. Ужимаем права и у уже существующих файлов.
            let fm = FileManager.default
            try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
            if let names = try? fm.contentsOfDirectory(atPath: dir.path) {
                for name in names where name == "legacy_crypto_key.txt"
                    || (name.hasPrefix("shared_device_identity_") && name.hasSuffix(".json")) {
                    try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: dir.appendingPathComponent(name).path)
                }
            }
            return dir
        }()

        /// Запись файла с секретом: сразу с правами 0600.
        static func writeSecretFile(_ value: String, to path: URL) throws {
            try value.write(to: path, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path.path)
        }

        /// Appends a line to zali-debug.log under the shared app-support dir. Fed by the
        /// injected console hook (all JS console.* output) so the full in-app journal is
        /// tail-able from disk. Serialized on a dedicated queue; best-effort, never throws.
        ///
        /// Строки уровня WARN/ERROR (console.warn/error: сбои трассы, ошибки журнала,
        /// исключения JS) пишутся ещё и в zali-errors.log — чтобы причину сбоя не искать
        /// среди тысяч строк нормальной работы. Формат строки один на все шеллы:
        /// `[время] УРОВЕНЬ [ZALI][категория] текст` (web/src/interface/native_bridge.js).
        private static let debugLogQueue = DispatchQueue(label: "com.zali.messenger.debuglog")
        /// Порог ротации: дальше текущий файл становится <имя>.1.log (прежний .1
        /// удаляется). Раньше файл рос без предела всю жизнь установки — 13 МБ на
        /// живой машине. Проверяется раз в сотню записей, а не на каждой: размер
        /// файла — лишний системный вызов на горячем пути журнала. Та же схема, что
        /// у zali-win.log (apps/windows/src/main.rs).
        private static let debugLogMaxBytes: UInt64 = 8 * 1024 * 1024
        private static var logWritesSinceCheck: [String: Int] = [:]
        private static let debugLogDateFormatter = ISO8601DateFormatter()
        static func appendDebugLog(_ line: String, level: String = "LOG") {
            guard let dir = sharedAppSupportDir else { return }
            debugLogQueue.async {
                let stamped = "[\(debugLogDateFormatter.string(from: Date()))] \(line)\n"
                guard let data = stamped.data(using: .utf8) else { return }
                appendRotating(data, dir: dir, name: "zali-debug")
                if level == "WARN" || level == "ERROR" {
                    appendRotating(data, dir: dir, name: "zali-errors")
                }
            }
        }

        /// Только на debugLogQueue.
        private static func appendRotating(_ data: Data, dir: URL, name: String) {
            let url = dir.appendingPathComponent("\(name).log")
            let writes = (logWritesSinceCheck[name] ?? 0) + 1
            logWritesSinceCheck[name] = writes
            if writes >= 100 {
                logWritesSinceCheck[name] = 0
                let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? UInt64) ?? 0
                if size > debugLogMaxBytes {
                    let previous = dir.appendingPathComponent("\(name).1.log")
                    try? FileManager.default.removeItem(at: previous)
                    if (try? FileManager.default.moveItem(at: url, to: previous)) == nil {
                        try? FileManager.default.removeItem(at: url)
                    }
                }
            }
            if let handle = try? FileHandle(forWritingTo: url) {
                defer { try? handle.close() }
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            } else {
                try? data.write(to: url, options: .atomic)
            }
        }

        /// Exports the JS-side device identity (ECDH keypair + deviceId) so a Rust-shell
        /// launch on this same Mac can adopt the already-approved device instead of
        /// registering a new, unknown one with no key envelopes waiting for it. Safe to
        /// call repeatedly — just overwrites the file with the current identity.
        fileprivate func exportDeviceIdentityToSharedFile() {
            let username = NetworkService.shared.currentUser.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !username.isEmpty, let dir = WebView.Coordinator.sharedAppSupportDir else { return }
            let script = """
            (function () {
                try {
                    const iface = window.__ZALI_INTERFACE;
                    const key = iface && typeof iface.deviceIdentityStorageKey === 'function'
                        ? iface.deviceIdentityStorageKey() : null;
                    return key ? localStorage.getItem(key) : null;
                } catch (e) { return null; }
            })()
            """
            runJavaScript(script) { result, error in
                guard error == nil, let raw = result as? String, !raw.isEmpty else { return }
                let path = dir.appendingPathComponent("shared_device_identity_\(username).json")
                do {
                    try WebView.Coordinator.writeSecretFile(raw, to: path)
                } catch {
                    print("[ZALI][WEBVIEW] exportDeviceIdentity write failed err=\(error.localizedDescription)")
                }
            }
        }

        fileprivate enum BusEvent: String {
            case tenorResolved = "zali_interface:tenor_resolved"
            case onSendSuccess = "zali_interface:on_send_success"
            case onSendError = "zali_interface:on_send_error"
            case onSendProgress = "zali_interface:on_send_progress"
            case onDownloadProgress = "zali_interface:on_download_progress"
            case syncActiveConversation = "zali_interface:sync_active_conversation"
            case authResponse = "zali_interface:auth_response"
            case nativeResponse = "zali_interface:native_response"
            case updateEvent = "zali_interface:update_event"
            case addonEvent = "zali_interface:addon_event"
            // Ответы на MEDIA_REQUEST и события нативного захвата (Services/Media).
            case mediaEvent = "zali_interface:media_event"
        }

        fileprivate enum WindowFunction: String {
            case addLog
            case setUsers
            case setContacts
            case setLoading
            case setConnectionStatus
            case loadHistory
            case loadServerHistory
            case receiveMessage
            case receiveReactionUpdate
            case receiveMessageDeleted
            case receiveMessageEdited
            case avatarUpdated
            case avatarDeleted
            case receiveVoiceEvent
            case refreshAfterKey
            case retryPublishKeys
            case keyRepublishRequest
            case receiveRealtimeEvent
        }

        private struct TenorResolvedPayload: Codable {
            let requestId: String
            let sourceUrl: String
            let mediaUrl: String?
            let mimeType: String?
            let kind: String?
        }

        private func decodedDataURL(_ value: String) -> (data: Data, mimeType: String, fileExtension: String) {
            let maxDataURLBytes = 100 * 1024 * 1024 // 100 MB
            guard value.utf8.count <= maxDataURLBytes,
                  value.hasPrefix("data:"),
                  let comma = value.firstIndex(of: ",") else {
                return (Data(), "application/octet-stream", "bin")
            }

            let meta = String(value[value.index(after: value.startIndex)..<comma])
            let payload = String(value[value.index(after: comma)...])
            let mimeType = meta.split(separator: ";").first.map(String.init) ?? "application/octet-stream"
            let fileExtension: String
            switch mimeType {
            case "image/png": fileExtension = "png"
            case "image/jpeg": fileExtension = "jpg"
            case "image/jpg": fileExtension = "jpg"
            case "image/gif": fileExtension = "gif"
            case "image/webp": fileExtension = "webp"
            case "video/mp4": fileExtension = "mp4"
            case "video/webm": fileExtension = "webm"
            default: fileExtension = "bin"
            }
            return (Data(base64Encoded: payload) ?? Data(), mimeType, fileExtension)
        }

        private func safeFileName(_ name: String, fallbackExtension: String) -> String {
            let invalid = CharacterSet(charactersIn: "/\\:?%*|\"<>")
            let cleaned = name.components(separatedBy: invalid).joined(separator: "_")
            if cleaned.isEmpty {
                return "attachment.\(fallbackExtension)"
            }
            return cleaned
        }

        private func inferMimeType(from url: String) -> String {
            let lower = url.lowercased()
            if lower.contains(".mp4") { return "video/mp4" }
            if lower.contains(".webm") { return "video/webm" }
            if lower.contains(".gif") { return "image/gif" }
            if lower.contains(".webp") { return "image/webp" }
            if lower.contains(".png") { return "image/png" }
            if lower.contains(".jpg") || lower.contains(".jpeg") { return "image/jpeg" }
            return "application/octet-stream"
        }

        private func inferKind(from mimeType: String) -> String {
            if mimeType.hasPrefix("video/") { return "video" }
            if mimeType == "image/gif" { return "gif" }
            if mimeType.hasPrefix("image/") { return "image" }
            return "file"
        }

        private nonisolated static func makeDataURL(data: Data, mimeType: String) -> String {
            let base64 = data.base64EncodedString()
            return "data:\(mimeType);base64,\(base64)"
        }

        fileprivate func runJavaScript(_ script: String, completion: ((Any?, Error?) -> Void)? = nil) {
            webView?.evaluateJavaScript(script, completionHandler: { result, error in
                completion?(result, error)
            })
        }

        fileprivate func callWindowFunction(_ function: WindowFunction, arguments: [String]) {
            let name = function.rawValue
            let args = arguments.joined(separator: ", ")
            runJavaScript("window.\(name) && window.\(name)(\(args))")
        }

        fileprivate func sendBusEvent(_ event: BusEvent, payload: String, completion: (() -> Void)? = nil) {
            runJavaScript("window.loader?.bus?.send(\(WebView.javascriptLiteral(event.rawValue)), \(payload));") { _, _ in
                completion?()
            }
        }

        fileprivate func logToWeb(level: String, text: String) {
            callWindowFunction(.addLog, arguments: [WebView.javascriptLiteral(level), WebView.javascriptLiteral(text)])
        }

        fileprivate func addLog(level: String, text: String) {
            logToWeb(level: level, text: text)
        }

        fileprivate func consoleLog(_ text: String) {
            runJavaScript("console.log(\(WebView.javascriptLiteral(text)))")
        }

        fileprivate func setUsers(_ encodedUsers: String) {
            callWindowFunction(.setUsers, arguments: [encodedUsers])
        }

        fileprivate func setContacts(_ encodedContacts: String) {
            callWindowFunction(.setContacts, arguments: [encodedContacts])
        }

        fileprivate func setLoading(_ on: Bool) {
            callWindowFunction(.setLoading, arguments: [on ? "true" : "false"])
        }

        fileprivate func setConnectionStatus(_ connected: Bool) {
            callWindowFunction(.setConnectionStatus, arguments: [connected ? "true" : "false"])
        }

        fileprivate func loadHistory(_ encodedHistory: String) {
            callWindowFunction(.loadHistory, arguments: [encodedHistory])
        }

        fileprivate func loadServerHistory(serverId: String, channelId: String, encodedHistory: String) {
            callWindowFunction(.loadServerHistory, arguments: [
                WebView.javascriptLiteral(serverId),
                WebView.javascriptLiteral(channelId),
                encodedHistory
            ])
        }

        fileprivate func receiveMessage(_ payload: String) {
            callWindowFunction(.receiveMessage, arguments: [payload])
        }

        fileprivate func receiveReactionUpdate(_ payload: String) {
            callWindowFunction(.receiveReactionUpdate, arguments: [payload])
        }

        fileprivate func receiveMessageDeleted(_ payload: String) {
            callWindowFunction(.receiveMessageDeleted, arguments: [payload])
        }

        fileprivate func receiveMessageEdited(_ payload: String) {
            callWindowFunction(.receiveMessageEdited, arguments: [payload])
        }

        fileprivate func avatarUpdated(_ username: String) {
            callWindowFunction(.avatarUpdated, arguments: [WebView.javascriptLiteral(username)])
        }

        fileprivate func avatarDeleted(_ username: String) {
            callWindowFunction(.avatarDeleted, arguments: [WebView.javascriptLiteral(username)])
        }

        fileprivate func receiveVoiceEvent(_ payload: String) {
            callWindowFunction(.receiveVoiceEvent, arguments: [payload])
        }

        fileprivate func refreshAfterKey() {
            callWindowFunction(.refreshAfterKey, arguments: [])
        }

        fileprivate func retryPublishKeys() {
            callWindowFunction(.retryPublishKeys, arguments: [])
        }

        /// Not debounced and not coalesced with retryPublishKeys: each request names a
        /// scope, and answering it is what hands a peer the historical key it is stuck
        /// on. Dropping or merging these is how a conversation stays unreadable.
        fileprivate func keyRepublishRequest(_ payload: [String: Any]) {
            callWindowFunction(.keyRepublishRequest, arguments: [WebView.javascriptLiteral(payload)])
        }

        /// Отдаёт в JS WS-кадр, который нативный слой не разобрал сам. Никакой
        /// интерпретации здесь нет намеренно: смысл события знает только JS
        /// (dispatchRealtimeEvent), и держать его знание ещё и тут означало бы
        /// обновлять три оболочки на каждый новый тип события.
        fileprivate func receiveRealtimeEvent(_ payload: [String: Any]) {
            callWindowFunction(.receiveRealtimeEvent, arguments: [WebView.javascriptLiteral(payload)])
        }

        /// Coalesces bursts of key_envelope_available notifications (e.g. several pending
        /// envelopes delivered together) into a single refreshAfterKey() call instead of
        /// triggering a redundant JS-side history re-decrypt for each one.
        fileprivate func scheduleRefreshAfterKey() {
            debounce("refreshAfterKey", delay: 0.5) { [weak self] in self?.refreshAfterKey() }
        }

        /// Trailing-edge debounce keyed by name. A new call for the same key cancels the
        /// pending one; different keys are independent. Used for all coalesced refreshes.
        private func debounce(_ key: String, delay: Double = 0.4, _ body: @escaping () -> Void) {
            debounceWorkItems[key]?.cancel()
            let workItem = DispatchWorkItem { [weak self] in
                self?.debounceWorkItems.removeValue(forKey: key)
                body()
            }
            debounceWorkItems[key] = workItem
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: workItem)
        }

        /// Drops one message from the decrypted-render cache. Called whenever the
        /// archive behind that id is replaced, locally or by the peer.
        fileprivate func forgetDecryptedMessage(_ messageId: String) {
            decryptCacheLock.lock()
            defer { decryptCacheLock.unlock() }
            decryptedMessageCache.removeValue(forKey: messageId)
            decryptedMessageCacheOrder.removeAll { $0 == messageId }
            decryptedMessageCacheBytes -= decryptedMessageCacheSizes.removeValue(forKey: messageId) ?? 0
            failedDecryptKeyFingerprint.removeValue(forKey: messageId)
        }

        /// Everything the caches can say about one message, read under one lock.
        private func decryptVerdict(for messageId: String) -> (cached: [String: Any]?, failedWith: Int?) {
            decryptCacheLock.lock()
            defer { decryptCacheLock.unlock() }
            return (decryptedMessageCache[messageId], failedDecryptKeyFingerprint[messageId])
        }

        private func rememberDecryptFailure(_ messageId: String, fingerprint: Int) {
            decryptCacheLock.lock()
            defer { decryptCacheLock.unlock() }
            failedDecryptKeyFingerprint[messageId] = fingerprint
            if failedDecryptKeyFingerprint.count > Coordinator.decryptedCacheMaxEntries {
                failedDecryptKeyFingerprint.removeAll()
            }
        }

        private func clearDecryptCaches() {
            decryptCacheLock.lock()
            defer { decryptCacheLock.unlock() }
            decryptedMessageCache.removeAll()
            decryptedMessageCacheOrder.removeAll()
            decryptedMessageCacheSizes.removeAll()
            decryptedMessageCacheBytes = 0
            failedDecryptKeyFingerprint.removeAll()
            // Кэш снова холодный — следующая загрузка каждого разговора опять
            // просит архивы прямо в ответе истории.
            historyInlineLock.lock()
            historyInlineTaken.removeAll()
            historyInlineLock.unlock()
        }

        /// Stores a decrypted message, evicting the oldest entries past the count cap
        /// or the total byte budget (attachments are inlined as data URLs): this
        /// exists to save CPU, and the budget keeps it from becoming a memory sink.
        private func cacheDecryptedMessage(_ messageId: String, _ entry: [String: Any]) {
            guard !messageId.isEmpty else { return }
            guard let data = zaliJSONData(entry) else { return }
            let size = data.count
            if size > Coordinator.decryptedCacheMaxEntryBytes { return }
            decryptCacheLock.lock()
            defer { decryptCacheLock.unlock() }
            if decryptedMessageCache[messageId] == nil {
                decryptedMessageCacheOrder.append(messageId)
            }
            decryptedMessageCache[messageId] = entry
            decryptedMessageCacheBytes += size - (decryptedMessageCacheSizes[messageId] ?? 0)
            decryptedMessageCacheSizes[messageId] = size
            // Succeeding voids any earlier "no key of ours opens this" verdict.
            failedDecryptKeyFingerprint.removeValue(forKey: messageId)
            while decryptedMessageCacheOrder.count > 1
                && (decryptedMessageCacheOrder.count > Coordinator.decryptedCacheMaxEntries
                    || decryptedMessageCacheBytes > Coordinator.decryptedCacheMaxTotalBytes) {
                let oldest = decryptedMessageCacheOrder.removeFirst()
                decryptedMessageCache.removeValue(forKey: oldest)
                decryptedMessageCacheBytes -= decryptedMessageCacheSizes.removeValue(forKey: oldest) ?? 0
            }
        }

        /// Cheap identity of the key material currently available for decryption.
        /// Any change — a new envelope imported, a key promoted, a vault merge — moves
        /// it, which is what makes the negative cache above self-repairing.
        private func currentKeyFingerprint() -> Int {
            var hasher = Hasher()
            hasher.combine(NetworkService.shared.currentKey)
            for key in NetworkService.shared.allConversationKeys.keys.sorted() {
                hasher.combine(key)
                hasher.combine(NetworkService.shared.allConversationKeys[key] ?? "")
            }
            return hasher.finalize()
        }

        /// Байты вложений кеша сообщений (ATTACHMENT_STORE, Services/AttachmentStore.swift).
        /// put/drop — без ответа; list/get — ответ по requestId. Диск — в очереди кеша
        /// NetworkService, на главный поток выходит только готовый скрипт ответа.
        private func handleAttachmentStore(_ dict: [String: Any]) {
            let op = (dict["op"] as? String) ?? ""
            let requestId = ((dict["requestId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let key = (dict["key"] as? String) ?? ""
            switch op {
            case "put":
                let dataUrl = (dict["dataUrl"] as? String) ?? ""
                NetworkService.shared.withAttachmentStore { store, account in
                    store.put(storageKey: account, key: key, dataUrl: dataUrl)
                }
            case "drop":
                let keys = (dict["keys"] as? [String]) ?? []
                NetworkService.shared.withAttachmentStore { store, account in
                    store.drop(storageKey: account, keys: keys)
                }
            case "list":
                NetworkService.shared.withAttachmentStore { [weak self] store, account in
                    let keys = Array(store.keys(storageKey: account))
                    DispatchQueue.main.async { self?.respondSave(requestId, ["ok": true, "keys": keys]) }
                }
            case "get":
                NetworkService.shared.withAttachmentStore { [weak self] store, account in
                    guard let dataUrl = store.get(storageKey: account, key: key) else {
                        DispatchQueue.main.async { self?.respondSave(requestId, ["ok": false, "error": "Нет байтов вложения"]) }
                        return
                    }
                    // data URL проверен (isSafeDataURL: печатный ASCII без кавычки и обратной
                    // косой) и встаёт в кавычки как есть: JSON-кодирование десятков МБ на
                    // главном потоке здесь не нужно. Скрипт собирается на этой очереди.
                    let head = WebView.javascriptLiteral(["requestId": requestId, "ok": true, "key": key])
                    let event = WebView.javascriptLiteral(BusEvent.nativeResponse.rawValue)
                    let script = "window.loader?.bus?.send(\(event), Object.assign(\(head), {dataUrl: \"\(dataUrl)\"}));"
                    DispatchQueue.main.async { self?.runJavaScript(script) }
                }
            default:
                respondSave(requestId, ["ok": false, "error": "Неизвестная операция"])
            }
        }

        private func sendNativeResponse(_ payload: [String: Any]) {
            sendBusEvent(.nativeResponse, payload: WebView.javascriptLiteral(payload))
        }

        private func sendAuthResponse(_ payload: [String: Any]) {
            sendBusEvent(.authResponse, payload: WebView.javascriptLiteral(payload))
        }

        /// Вход и регистрация идут через `API_REQUEST` из веба (схема derived-v1,
        /// docs/ACCOUNT_KEYS_PLAN.md): пароль не должен попадать в нативный код вовсе.
        /// Веб на macOS этот запрос и раньше не слал (transport `webkit`), прежний
        /// обработчик с паролем удалён — отвечаем отказом, а не молчим.
        private func handleAuthRequest(dict: [String: Any]) {
            let requestId = dict["requestId"] as? String ?? dict["request_id"] as? String ?? ""
            self.sendAuthResponse([
                "requestId": requestId,
                "ok": false,
                "error": "Вход через нативный слой не поддерживается",
            ])
        }

        private func handleContactRequest(dict: [String: Any], add: Bool) {
            let username = (dict["username"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let requestId = dict["requestId"] as? String ?? dict["request_id"] as? String ?? UUID().uuidString
            if username.isEmpty || requestId.isEmpty {
                self.sendNativeResponse([
                    "requestId": requestId,
                    "ok": false,
                    "error": "Не удалось выполнить операцию",
                ])
                return
            }

            NetworkService.shared.performContactsRequest(username: username, add: add) { [weak self] success, contacts, error in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    if success {
                        self.sendNativeResponse([
                            "requestId": requestId,
                            "ok": true,
                            "data": [
                                "contacts": contacts ?? [],
                            ],
                        ])
                    } else {
                        self.sendNativeResponse([
                            "requestId": requestId,
                            "ok": false,
                            "error": error ?? "Не удалось выполнить операцию",
                        ])
                    }
                }
            }
        }

        private func handleDownloadUpdateRequest(dict: [String: Any], requestId: String) {
            let url = (dict["url"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let sha256 = (dict["sha256"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !url.isEmpty, sha256.count == 64 else {
                self.sendNativeResponse(["requestId": requestId, "ok": false, "error": "Некорректные параметры обновления"])
                return
            }
            let version = (dict["version"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let signature = (dict["signature"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let currentVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0"
            guard UpdateService.isNewerVersion(version, than: currentVersion) else {
                self.sendNativeResponse(["requestId": requestId, "ok": false, "error": "Это не более новая версия — загрузка отменена"])
                return
            }
            guard UpdateService.verifyReleaseSignature(version: version, sha256: sha256, url: url, signatureB64: signature) else {
                self.sendNativeResponse(["requestId": requestId, "ok": false, "error": "Обновление не подписано разработчиками — загрузка отменена"])
                return
            }
            UpdateService.shared.downloadUpdate(
                urlString: url,
                expectedSha256: sha256,
                progress: { [weak self] fraction in
                    self?.sendBusEvent(.updateEvent, payload: WebView.javascriptLiteral(["kind": "progress", "progress": fraction]))
                },
                completion: { [weak self] ok, archivePath, errorMessage in
                    guard let self else { return }
                    if ok, let archivePath {
                        self.pendingUpdateArchivePath = archivePath
                        self.sendNativeResponse(["requestId": requestId, "ok": true, "data": [:]])
                    } else {
                        self.sendNativeResponse(["requestId": requestId, "ok": false, "error": errorMessage ?? "Не удалось загрузить обновление"])
                    }
                }
            )
        }

        private func handleInstallUpdateRequest(requestId: String) {
            guard let archivePath = self.pendingUpdateArchivePath else {
                self.sendNativeResponse(["requestId": requestId, "ok": false, "error": "Обновление ещё не загружено"])
                return
            }
            UpdateService.shared.installAndRelaunch(archivePath: archivePath) { [weak self] ok, errorMessage in
                if ok {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                        NSApp.terminate(nil)
                    }
                } else {
                    self?.sendNativeResponse(["requestId": requestId, "ok": false, "error": errorMessage ?? "Не удалось установить обновление"])
                }
            }
        }

        private func handleAvatarRequest(dict: [String: Any], delete: Bool) {
            let requestId = dict["requestId"] as? String ?? dict["request_id"] as? String ?? UUID().uuidString
            let dataUrl = dict["dataUrl"] as? String
            let mimeType = dict["mimeType"] as? String
            let filename = dict["filename"] as? String
            if requestId.isEmpty {
                self.sendNativeResponse([
                    "requestId": requestId,
                    "ok": false,
                    "error": "Не удалось выполнить операцию",
                ])
                return
            }

            NetworkService.shared.performAvatarRequest(mode: delete ? "delete" : "upload", dataUrl: dataUrl, mimeType: mimeType, filename: filename) { [weak self] success, usernameValue, error in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    if success {
                        let currentUsername = usernameValue ?? NetworkService.shared.currentUser
                        self.sendNativeResponse([
                            "requestId": requestId,
                            "ok": true,
                            "data": [
                                "username": currentUsername,
                            ],
                        ])
                        if delete {
                            self.avatarDeleted(currentUsername)
                        } else {
                            self.avatarUpdated(currentUsername)
                        }
                    } else {
                        self.sendNativeResponse([
                            "requestId": requestId,
                            "ok": false,
                            "error": error ?? "Не удалось выполнить операцию",
                        ])
                    }
                }
            }
        }

        private func extractTenorMediaURL(from html: String) -> (mediaUrl: String?, mimeType: String?, kind: String?) {
            let patterns = [
                #"property=["']og:video["'][^>]*content=["']([^"']+)["']"#,
                #"property=["']og:image["'][^>]*content=["']([^"']+)["']"#,
                #"name=["']twitter:image["'][^>]*content=["']([^"']+)["']"#,
                #"name=["']twitter:player:stream["'][^>]*content=["']([^"']+)["']"#
            ]

            for pattern in patterns {
                if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
                   let match = regex.firstMatch(in: html, options: [], range: NSRange(html.startIndex..., in: html)),
                   let range = Range(match.range(at: 1), in: html) {
                    let raw = String(html[range]).trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !raw.isEmpty else { continue }
                    let mimeType = inferMimeType(from: raw)
                    return (raw, mimeType, inferKind(from: mimeType))
                }
            }

            return (nil, nil, nil)
        }

        private func resolveTenor(url: String, requestId: String) {
            guard let pageURL = URL(string: url),
                  pageURL.scheme == "https",
                  let host = pageURL.host,
                  host == "tenor.com" || host.hasSuffix(".tenor.com") else {
                self.emitTenorResolution(requestId: requestId, sourceUrl: url, mediaUrl: nil, mimeType: nil, kind: nil)
                return
            }

            var request = URLRequest(url: pageURL)
            request.setValue("text/html,application/xhtml+xml", forHTTPHeaderField: "Accept")
            request.setValue("Mozilla/5.0", forHTTPHeaderField: "User-Agent")

            URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
                guard let self = self, error == nil, let data = data, !data.isEmpty else {
                    self?.emitTenorResolution(requestId: requestId, sourceUrl: url, mediaUrl: nil, mimeType: nil, kind: nil)
                    return
                }

                let html = String(decoding: data, as: UTF8.self)
                let resolved = self.extractTenorMediaURL(from: html)
                self.emitTenorResolution(requestId: requestId, sourceUrl: url, mediaUrl: resolved.mediaUrl, mimeType: resolved.mimeType, kind: resolved.kind)
            }.resume()
        }

        private func emitTenorResolution(requestId: String, sourceUrl: String, mediaUrl: String?, mimeType: String?, kind: String?) {
            let payload = TenorResolvedPayload(
                requestId: requestId,
                sourceUrl: sourceUrl,
                mediaUrl: mediaUrl,
                mimeType: mimeType,
                kind: kind
            )
            guard let json = try? JSONEncoder().encode(payload),
                  let jsonString = String(data: json, encoding: .utf8) else {
                return
            }

            DispatchQueue.main.async {
                self.sendBusEvent(.tenorResolved, payload: WebView.javascriptLiteral(jsonString))
            }
        }

        /// Режимы (настройки → «Скачивание файлов»): "ask" — окно «Сохранить как…»,
        /// "instant" — сразу в `folder` (пусто — «Загрузки»), пусто — как у старых страниц
        /// (окно). Ответ — NATIVE_RESPONSE по requestId: страница рисует анимацию и тост
        /// только по успеху; закрытое окно — error "cancelled", пропавшая папка —
        /// "folder_unavailable" (страница тогда спрашивает как в "ask").
        private func respondSave(_ requestId: String, _ payload: [String: Any]) {
            guard !requestId.isEmpty else { return }
            var body = payload
            body["requestId"] = requestId
            DispatchQueue.main.async { self.sendNativeResponse(body) }
        }

        private func saveAttachment(dataUrl: String, filename: String, mode: String = "", folder: String = "", requestId: String = "") {
            let decoded = decodedDataURL(dataUrl)
            guard !decoded.data.isEmpty else {
                respondSave(requestId, ["ok": false, "error": "Пустое вложение"])
                return
            }
            presentSave(filename: filename, fallbackExtension: decoded.fileExtension, mode: mode, folder: folder, requestId: requestId) { destination in
                try decoded.data.write(to: destination, options: [.atomic])
            }
        }

        /// Общая часть сохранения файла: место (тихо в «Загрузки» или папку режима «Сразу в папку»,
        /// иначе диалог), имя без перезаписи чужого файла, карантин. `perform` кладёт байты в
        /// выбранное место; `onDone` вызывается ровно один раз — после ответа веб-слою.
        private func presentSave(
            filename: String,
            fallbackExtension: String,
            mode: String,
            folder: String,
            requestId: String,
            onDone: @escaping () -> Void = {},
            perform: @escaping (URL) throws -> Void
        ) {
            let name = safeFileName(filename, fallbackExtension: fallbackExtension)
            func finish(_ payload: [String: Any]) {
                respondSave(requestId, payload)
                onDone()
            }

            func write(_ destination: URL) {
                do {
                    try perform(destination)
                    // Файл от собеседника — помечаем как скачанный из сети, как
                    // браузер: без карантина присланный .command/.app открылся бы
                    // двойным щелчком мимо Gatekeeper (Windows ставит Zone.Identifier;
                    // аудит 2026-11-19).
                    let quarantine: [String: Any] = [
                        kLSQuarantineAgentNameKey as String: "ZaliMessenger",
                        kLSQuarantineTypeKey as String: kLSQuarantineTypeOtherDownload as String,
                    ]
                    try? (destination as NSURL).setResourceValue(quarantine, forKey: .quarantinePropertiesKey)
                    finish(["ok": true, "data": [
                        "path": destination.path,
                        "name": destination.lastPathComponent,
                        "folder": destination.deletingLastPathComponent().path,
                    ]])
                } catch {
                    NSLog("Failed to save attachment: \(error.localizedDescription)")
                    finish(["ok": false, "error": error.localizedDescription])
                }
            }

            if mode == "instant" {
                let fm = FileManager.default
                var dir: URL
                if folder.isEmpty {
                    dir = fm.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Downloads")
                    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
                } else {
                    dir = URL(fileURLWithPath: folder, isDirectory: true)
                    var isDir: ObjCBool = false
                    guard folder.hasPrefix("/"), fm.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue else {
                        finish(["ok": false, "error": "folder_unavailable"])
                        return
                    }
                }
                // Имя не затирает чужой файл: «name (2).ext».
                var destination = dir.appendingPathComponent(name)
                if fm.fileExists(atPath: destination.path) {
                    let stem = (name as NSString).deletingPathExtension
                    let ext = (name as NSString).pathExtension
                    var index = 2
                    repeat {
                        let next = ext.isEmpty ? "\(stem) (\(index))" : "\(stem) (\(index)).\(ext)"
                        destination = dir.appendingPathComponent(next)
                        index += 1
                    } while fm.fileExists(atPath: destination.path) && index < 10_000
                }
                DispatchQueue.global(qos: .userInitiated).async { write(destination) }
                return
            }

            let panel = NSSavePanel()
            panel.nameFieldStringValue = name
            panel.canCreateDirectories = true
            panel.isExtensionHidden = false
            panel.title = "Сохранить вложение"
            panel.message = "Выберите место для сохранения файла"

            DispatchQueue.main.async {
                panel.begin { response in
                    guard response == .OK, let destination = panel.url else {
                        finish(["ok": false, "error": "cancelled"])
                        return
                    }
                    write(destination)
                }
            }
        }

        /// Крупное вложение (видео, APK) — по нажатию на карточку в ленте. Архив сообщения
        /// скачивается на диск, расшифровывается теми же ключами, что и история, и только этот
        /// файл уходит в «Загрузки» (или куда велит режим). Байты в веб и в кучу не идут.
        private func downloadMessageAttachment(_ dict: [String: Any]) {
            let requestId = (dict["requestId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            func text(_ key: String) -> String { (dict[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
            let messageId = text("messageId")
            guard !messageId.isEmpty else {
                respondSave(requestId, ["ok": false, "error": "Не указано сообщение"])
                return
            }
            let sender = text("sender")
            let receiver = text("receiver")
            let serverId = text("serverId").isEmpty ? nil : text("serverId")
            let channelId = text("channelId").isEmpty ? nil : text("channelId")
            let archivePath = text("archivePath")
            let wantedName = text("name")
            let mode = text("mode")
            let folder = text("folder")
            let wantedSize = (dict["size"] as? NSNumber)?.int64Value ?? -1
            // Видео по нажатию (режим play): уже расшифрованное открывается без новой загрузки.
            let playKey = "\(messageId)|\(archivePath.isEmpty ? wantedName : archivePath)"
            if mode == "play", let hit = MediaPlayback.shared.existing(key: playKey) {
                respondSave(requestId, ["ok": true, "data": ["url": hit.url, "name": wantedName, "mimeType": hit.mime]])
                return
            }

            NetworkService.shared.downloadMessage(messageId: messageId, progress: { received, total in
                DispatchQueue.main.async {
                    self.sendBusEvent(.onDownloadProgress, payload: WebView.javascriptLiteral(["requestId": requestId, "received": received, "total": total]))
                }
            }) { fileURL, status in
                guard let fileURL else {
                    let message = status == 413 ? "Файл сообщения превышает допустимый размер" : "Не удалось скачать файл"
                    self.respondSave(requestId, ["ok": false, "error": message])
                    return
                }
                DispatchQueue.global(qos: .userInitiated).async {
                    let fm = FileManager.default
                    // Архив нужен только для распаковки: удаляем в любом исходе.
                    defer { try? fm.removeItem(at: fileURL) }
                    let tempDir = (NSTemporaryDirectory() as NSString).appendingPathComponent(UUID().uuidString)
                    try? fm.createDirectory(atPath: tempDir, withIntermediateDirectories: true)
                    let cleanup: () -> Void = { try? fm.removeItem(atPath: tempDir) }
                    let fail = { (message: String) in
                        cleanup()
                        self.respondSave(requestId, ["ok": false, "error": message])
                    }

                    let keys = self.historyDecryptKeys(sender: sender, receiver: receiver, serverId: serverId, channelId: channelId)
                    guard let unpacked = ZaliCore.shared.unpackMessage(archivePath: fileURL.path, tempDir: tempDir, keys: keys) else {
                        return fail("Не удалось расшифровать файл: ключ ещё не получен")
                    }
                    // Сначала по пути в архиве; сообщения, закэшированные до появления пути, — по имени и размеру.
                    let list = unpacked.attachments ?? []
                    let attachment = list.first { !archivePath.isEmpty && $0.archivePath == archivePath }
                        ?? list.first { $0.name == wantedName && (wantedSize < 0 || Int64($0.size) == wantedSize) }
                        ?? list.first { $0.name == wantedName }
                    guard let attachment,
                          let source = NetworkService.safeAttachmentURL(tempDir: tempDir, archivePath: attachment.archivePath),
                          fm.fileExists(atPath: source.path) else {
                        return fail("Файл не найден в сообщении")
                    }
                    if mode == "play" {
                        // Не сохраняем на диск: файл переезжает в кеш и открывается в плеере на месте карточки.
                        do {
                            let url = try MediaPlayback.shared.adopt(source: source, key: playKey, mime: attachment.mimeType)
                            cleanup()
                            self.respondSave(requestId, ["ok": true, "data": ["url": url, "name": attachment.name, "mimeType": attachment.mimeType]])
                        } catch {
                            fail("Не удалось подготовить видео")
                        }
                        return
                    }
                    self.presentSave(
                        filename: attachment.name,
                        fallbackExtension: "bin",
                        mode: mode,
                        folder: folder,
                        requestId: requestId,
                        onDone: cleanup
                    ) { destination in
                        try fm.copyItem(at: source, to: destination)
                    }
                }
            }
        }

        /// Папка для режима «Сразу в папку»: путь уходит странице и хранится у неё.
        private func pickDownloadFolder(requestId: String, current: String) {
            DispatchQueue.main.async {
                let panel = NSOpenPanel()
                panel.canChooseDirectories = true
                panel.canChooseFiles = false
                panel.canCreateDirectories = true
                panel.allowsMultipleSelection = false
                panel.title = "Папка для скачанных файлов"
                panel.prompt = "Выбрать"
                if !current.isEmpty { panel.directoryURL = URL(fileURLWithPath: current, isDirectory: true) }
                panel.begin { response in
                    let path = (response == .OK ? panel.url?.path : nil) ?? ""
                    // Пустой путь — окно закрыли, ничего не менять.
                    self.sendNativeResponse(["requestId": requestId, "ok": true, "data": ["path": path]])
                }
            }
        }

        private func reloadHistory(for username: String) {
            print("[ZALI][WEBVIEW] reloadHistory start user=\(username) keySet=\(!NetworkService.shared.currentKey.isEmpty)")
            let reloadToken = UUID()
            historyReloadLock.lock()
            directHistoryReloadTokens[username] = reloadToken
            reloadHistoryTasks[username]?.cancel()
            historyReloadLock.unlock()
            let task = Task { [weak self] in
                let gate = WebView.Coordinator.historyReloadGate
                await gate.acquire()
                await self?.performReloadHistory(for: username, reloadToken: reloadToken)
                await gate.release()
            }
            historyReloadLock.lock()
            if directHistoryReloadTokens[username] == reloadToken { reloadHistoryTasks[username] = task }
            historyReloadLock.unlock()
        }

        private func isCurrentDirectHistoryReload(_ username: String, _ token: UUID) -> Bool {
            historyReloadLock.lock()
            defer { historyReloadLock.unlock() }
            return directHistoryReloadTokens[username] == token
        }

        private func performReloadHistory(for username: String, reloadToken: UUID) async {
            // Superseded while waiting for the gate: a newer reload of this chat is queued.
            guard isCurrentDirectHistoryReload(username, reloadToken) else { return }
            let (records, ok) = await fetchMessagesAsync(for: username, limit: historyLimit("dm:\(username)"))
            // Право на архивы в ответе остаётся использованным, только если эта
            // загрузка действительно отрисовала историю и всё в ней открылось.
            // Вытесненная загрузка или строки, которые не расшифровались (ключ
            // придёт позже), — вернуть: иначе та загрузка, что их откроет, пойдёт
            // по GET /api/download/:id на строку.
            var keepInlineRight = false
            defer { if !keepInlineRight { releaseHistoryInlineArchives("dm:\(username)", taken: true) } }
            guard isCurrentDirectHistoryReload(username, reloadToken) else { return }
            print("[ZALI][WEBVIEW] reloadHistory fetched user=\(username) count=\(records.count) ok=\(ok)")

            guard ok else {
                // Fetch failed (auth/HTTP/decode). Do NOT overwrite the view with an
                // empty history — that made a transient error look like "no messages".
                print("[ZALI][WEBVIEW] reloadHistory fetch failed user=\(username) — keeping existing view")
                DispatchQueue.main.async {
                    guard self.isCurrentDirectHistoryReload(username, reloadToken) else { return }
                    self.addLog(level: "ERROR", text: "Не удалось загрузить историю переписки с \(username). Показаны ранее загруженные сообщения.")
                }
                return
            }

            guard !records.isEmpty else {
                DispatchQueue.main.async {
                    guard self.isCurrentDirectHistoryReload(username, reloadToken) else { return }
                    self.loadHistory("[]")
                }
                print("[ZALI][WEBVIEW] reloadHistory empty user=\(username)")
                return
            }

            // Дельта (HistoryDelta.swift): расшифровываем и отдаём только новое и изменённое.
            let epoch = HistoryDelta.keyEpoch(
                currentKey: NetworkService.shared.currentKey,
                username: NetworkService.shared.currentUser,
                conversationKeys: NetworkService.shared.allConversationKeys
            )
            let (delta, changed) = HistoryDelta.begin(
                scope: "dm:\(username)",
                page: currentHistoryPageSession(),
                epoch: epoch,
                records: records
            )
            let changedRecords = changed.map { records[$0] }
            let renderedMessages = await renderHistoryRecords(
                records: changedRecords,
                serverId: nil,
                channelId: nil,
                logPrefix: "reloadHistory"
            )

            guard isCurrentDirectHistoryReload(username, reloadToken) else { return }
            keepInlineRight = !changedRecords.contains { decryptVerdict(for: $0.id.trimmingCharacters(in: .whitespacesAndNewlines)).failedWith != nil }
            let encodedHistory = WebView.javascriptLiteral(renderedMessages)
            DispatchQueue.main.async {
                guard self.isCurrentDirectHistoryReload(username, reloadToken) else { return }
                // Отмечаем только тогда, когда страница действительно получит строки.
                delta.delivered(renderedIDs: renderedMessages.compactMap { $0["id"] as? String })
                self.loadHistory(encodedHistory)
            }
            print("[ZALI][WEBVIEW] reloadHistory dispatch user=\(username) rendered=\(renderedMessages.count)")
        }

        private func syncCryptoKeyFromWebUI(reason: String, completion: @escaping () -> Void) {
            guard self.webView != nil else {
                completion()
                return
            }

            let script = """
            (function () {
                try {
                    const scope = String(window.__ZALI_ACTIVE_CONVERSATION_SCOPE || '').trim();
                    const stored = scope
                        ? (() => {
                            try {
                                const raw = localStorage.getItem('zali_conversation_keys_v2');
                                const parsed = raw ? JSON.parse(raw) : {};
                                return String(parsed?.[scope] || '').trim();
                            } catch (e) {
                                return '';
                            }
                        })()
                        : '';
                    const iface = window.__ZALI_INTERFACE;
                    const ifaceStored = scope && iface && typeof iface.getStoredConversationKey === 'function'
                        ? String(iface.getStoredConversationKey(scope) || '').trim()
                        : '';
                    const ifaceFallback = iface && typeof iface.loadStoredCryptoKey === 'function'
                        ? String(iface.loadStoredCryptoKey() || '').trim()
                        : '';
                    return String((ifaceStored || stored || ifaceFallback || '')).trim();
                } catch (e) {
                    return '';
                }
            })()
            """

            runJavaScript(script) { result, error in
                defer { completion() }

                if let error = error {
                    print("[ZALI][WEBVIEW] syncCryptoKey reason=\(reason) evalError=\(error.localizedDescription)")
                    return
                }

                let key = (result as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let currentKey = NetworkService.shared.currentKey.trimmingCharacters(in: .whitespacesAndNewlines)
                print("[ZALI][WEBVIEW] syncCryptoKey reason=\(reason) keySet=\(!key.isEmpty) currentKeySet=\(!currentKey.isEmpty)")

                if !key.isEmpty && currentKey != key {
                    NetworkService.shared.currentKey = key
                    NetworkService.shared.persistCurrentKey()
                    print("[ZALI][WEBVIEW] syncCryptoKey updated reason=\(reason) length=\(key.count)")
                }
            }
        }

        /// Coalesces bursts of setKey/refreshHistory bridge messages (e.g. postAuthSetup
        /// firing cloud-vault import, envelope sync, and key republish back-to-back, each
        /// emitting its own SET_KEY) into a single reload. Without this, reloadHistoryTask's
        /// cancel-on-new-task guard was not enough: cancellation races the network request,
        /// which had often already been dispatched — the burst saturated the connection
        /// pool and every request timed out ("чат не грузит" symptom).
        fileprivate func scheduleRefreshActiveConversationHistory(reason: String) {
            // Note: the cross-shell identity export is NOT piggybacked here. It ran a
            // runJavaScript round-trip + atomic file write on every setKey/refreshHistory
            // (which fire constantly), re-writing byte-identical data. The dedicated
            // PERSIST_DEVICE_IDENTITY IPC and the SET_SESSION handler already export it
            // exactly when the identity is created/changed.
            debounce("refreshActiveConversation") { [weak self] in
                self?.refreshActiveConversationHistory(reason: reason)
            }
        }

        /// Same rationale as scheduleRefreshActiveConversationHistory, for REFRESH_HISTORY's
        /// peer-addressed path which calls reloadHistory(for:) directly and previously bypassed
        /// any debounce entirely.
        fileprivate func scheduleReloadHistory(for username: String, reason: String) {
            // Per-peer key so distinct peers debounce independently — a shared item would
            // let a reconnect catch-up burst reload only the last peer.
            debounce("reloadHistory:\(username)") { [weak self] in self?.reloadHistory(for: username) }
        }

        fileprivate func refreshActiveConversationHistory(reason: String) {
            guard self.webView != nil else { return }
            let script = """
            (function () {
                try {
                    const iface = window.__ZALI_INTERFACE;
                    return {
                        navMode: String(iface?.S?.navMode || ''),
                        current: String(iface?.S?.current || ''),
                        activeServer: String(iface?.S?.activeServer || ''),
                        activeChannel: String(iface?.S?.activeChannel || ''),
                    };
                } catch (e) {
                    return {};
                }
            })()
            """

            runJavaScript(script) { result, error in
                if let error = error {
                    print("[ZALI][WEBVIEW] refreshActiveConversation reason=\(reason) evalError=\(error.localizedDescription)")
                    return
                }

                guard let dict = result as? [String: Any] else { return }
                let navMode = String(dict["navMode"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let current = String(dict["current"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let activeServer = String(dict["activeServer"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let activeChannel = String(dict["activeChannel"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

                if navMode == "servers", !activeServer.isEmpty, !activeChannel.isEmpty {
                    print("[ZALI][WEBVIEW] refreshActiveConversation server=\(activeServer) channel=\(activeChannel) reason=\(reason)")
                    self.reloadServerHistory(serverId: activeServer, channelId: activeChannel)
                    return
                }

                if !current.isEmpty {
                    print("[ZALI][WEBVIEW] refreshActiveConversation dm=\(current) reason=\(reason)")
                    self.reloadHistory(for: current)
                }
            }
        }

        // Архивы прямо в ответе истории (`inlineArchives`) — только при первой
        // загрузке разговора за запуск: кэш расшифрованных живёт в памяти, и
        // именно тогда каждая строка истории стоила бы своего GET /api/download/:id.
        // Дальше почти всё берётся из кэша, и вложенные байты гонялись бы впустую.
        // Неудачная загрузка отдаёт право обратно. Как в вебе (takeHistoryInlineArchives).
        private func takeHistoryInlineArchives(_ scope: String) -> Bool {
            historyInlineLock.lock()
            defer { historyInlineLock.unlock() }
            return historyInlineTaken.insert(scope).inserted
        }

        private func releaseHistoryInlineArchives(_ scope: String, taken: Bool) {
            guard taken else { return }
            historyInlineLock.lock()
            historyInlineTaken.remove(scope)
            historyInlineLock.unlock()
        }

        private func fetchMessagesAsync(for username: String, offset: Int = 0, limit: Int = NetworkService.historyWindowSize) async -> ([NetworkService.RemoteMessageRecord], Bool) {
            let scope = "dm:\(username)"
            let inline = takeHistoryInlineArchives(scope)
            let result: ([NetworkService.RemoteMessageRecord], Bool) = await withCheckedContinuation { continuation in
                NetworkService.shared.fetchMessages(for: username, inlineArchives: inline, offset: offset, limit: limit) { records, ok in
                    continuation.resume(returning: (records, ok))
                }
            }
            if !result.1 { releaseHistoryInlineArchives(scope, taken: inline) } else { recordHistoryDepth(scope, through: offset + result.0.count) }
            return result
        }

        private func fetchServerMessagesAsync(serverId: String, channelId: String, offset: Int = 0, limit: Int = NetworkService.historyWindowSize) async -> ([NetworkService.RemoteMessageRecord], Bool) {
            let scope = "channel:\(serverId):\(channelId)"
            let inline = takeHistoryInlineArchives(scope)
            let result: ([NetworkService.RemoteMessageRecord], Bool) = await withCheckedContinuation { continuation in
                NetworkService.shared.fetchServerMessages(serverId: serverId, channelId: channelId, inlineArchives: inline, offset: offset, limit: limit) { records, ok in
                    continuation.resume(returning: (records, ok))
                }
            }
            if !result.1 { releaseHistoryInlineArchives(scope, taken: inline) } else { recordHistoryDepth(scope, through: offset + result.0.count) }
            return result
        }

        private func downloadMessageAsync(messageId: String, inlineArchive: String? = nil) async -> (URL?, Int?) {
            if let inlineURL = NetworkService.shared.writeInlineArchive(messageId: messageId, inlineArchive: inlineArchive) {
                return (inlineURL, nil)
            }
            return await withCheckedContinuation { continuation in
                NetworkService.shared.downloadMessage(messageId: messageId) { fileURL, statusCode in
                    continuation.resume(returning: (fileURL, statusCode))
                }
            }
        }

        private func retryDelayNanoseconds(attempt: Int) -> UInt64 {
            let boundedAttempt = max(1, min(attempt, 5))
            let base: UInt64 = 250_000_000
            let multiplier = UInt64(1 << (boundedAttempt - 1))
            return min(base * multiplier, 2_000_000_000)
        }

        /// Распаковка архива истории и подготовка вложений — в фоне, не в главном
        /// потоке. Coordinator изолирован на MainActor (через WKScriptMessageHandler),
        /// и задачи withTaskGroup в renderHistoryRecords наследовали эту изоляцию:
        /// каждое сообщение истории — два PBKDF2 на 210 000 итераций (extract_all и
        /// decrypt_aes_gcm) плюс чтение вложений и base64 — выполнялось на главном
        /// потоке по очереди. Загрузка истории из ~220 сообщений держала его ~14 с:
        /// окно не рисовало ни кадра, «адские лаги» после запуска (sample, 2026-10-22).
        /// Ядро для этого вызова потокобезопасно: zali_bus_dispatch берёт загрузчик
        /// под read-блокировкой, распаковка пишет только в свой tempDir.
        private func unpackHistoryMessage(
            archivePath: String,
            tempDir: String,
            keys: [String]
        ) async -> (payload: ZaliCore.MessagePayload, attachments: [[String: Any]])? {
            await Task.detached(priority: .userInitiated) { () -> (payload: ZaliCore.MessagePayload, attachments: [[String: Any]])? in
                guard let unpacked = ZaliCore.shared.unpackMessage(archivePath: archivePath, tempDir: tempDir, keys: keys) else {
                    return nil
                }
                let attachments = (unpacked.attachments ?? []).compactMap { attachment -> [String: Any]? in
                    // Same peer-authored-archivePath validation as live delivery
                    // (NetworkService) and the Windows shell (native/messages.rs).
                    guard let attachmentURL = NetworkService.safeAttachmentURL(tempDir: tempDir, archivePath: attachment.archivePath) else { return nil }
                    var entry: [String: Any] = [
                        "name": attachment.name,
                        "mimeType": attachment.mimeType,
                        "kind": attachment.kind,
                        "size": attachment.size,
                        "archivePath": attachment.archivePath
                    ]
                    // Крупное (видео, APK) строкой не едет: веб покажет карточку, байты — по нажатию.
                    let fileSize = (try? FileManager.default.attributesOfItem(atPath: attachmentURL.path)[.size] as? UInt64) ?? 0
                    if max(attachment.size, fileSize) > Coordinator.inlineAttachmentMaxBytes { return entry }
                    guard let data = try? Data(contentsOf: attachmentURL) else { return nil }
                    entry["dataUrl"] = Coordinator.makeDataURL(data: data, mimeType: attachment.mimeType)
                    return entry
                }
                return (unpacked, attachments)
            }.value
        }

        /// Ключи-кандидаты для расшифровки сообщения истории и вложения (общие для обоих путей).
        private func historyDecryptKeys(sender: String, receiver: String, serverId: String?, channelId: String?) -> [String] {
            var candidates = ZaliCore.candidateMessageKeys(
                currentKey: NetworkService.shared.currentKey,
                conversationKeys: NetworkService.shared.allConversationKeys,
                participantA: sender,
                participantB: receiver,
                serverId: serverId,
                channelId: channelId
            )
            // Last-resort fallback: try every other known conversation key too.
            //
            // Bounded, because this is charged per message: every candidate that
            // does not fit costs two PBKDF2-SHA256 passes at 210 000 iterations
            // (the archive session key, then the message body), so an account that
            // has accumulated dozens of `alt:` keys was paying seconds of CPU per
            // unreadable message. The scope's own keys are added first by
            // candidateMessageKeys and are the ones that can realistically work;
            // this tail is a heuristic for mis-scoped material, and a heuristic
            // does not deserve an unbounded budget.
            //
            // Walked in sorted scope order, not Dictionary order. Once the tail is
            // capped, an unordered walk would make the *contents* of the list vary
            // between calls for the same message — decryption would succeed or fail
            // depending on which twelve keys the dictionary happened to yield first.
            for scope in NetworkService.shared.allConversationKeys.keys.sorted() {
                if candidates.count >= Coordinator.maxDecryptCandidates { break }
                let normalized = (NetworkService.shared.allConversationKeys[scope] ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !normalized.isEmpty, !candidates.contains(normalized) { candidates.append(normalized) }
            }
            return candidates
        }

        /// Расшифровки в полёте по id сообщения (под decryptCacheLock).
        private var decryptInFlight: [String: Task<[String: Any]?, Never>] = [:]

        /// Уже идущая расшифровка этого сообщения — или nil, и тогда `start` запускает
        /// новую и записывает её. Синхронно: NSLock нельзя брать из async-кода.
        private func joinOrStartDecrypt(_ messageId: String, start: () -> Task<[String: Any]?, Never>) -> (task: Task<[String: Any]?, Never>, owner: Bool) {
            decryptCacheLock.lock()
            defer { decryptCacheLock.unlock() }
            if let running = decryptInFlight[messageId] { return (running, false) }
            let task = start()
            decryptInFlight[messageId] = task
            return (task, true)
        }

        private func finishDecrypt(_ messageId: String) {
            decryptCacheLock.lock()
            defer { decryptCacheLock.unlock() }
            decryptInFlight.removeValue(forKey: messageId)
        }

        /// Одно сообщение — одна расшифровка за раз. Переключение чата и refreshAfterKey
        /// в пределах секунды запускают два обновления истории, а кэш наполняется только
        /// по окончании: оба качали один архив (на проде Windows-клиент — 30 МБ трижды за
        /// 14 с) и забивали канал так, что мелкие запросы ждали по 3–7 с. Второй ждёт
        /// первого. Зеркало Windows (`MessageDecryptTurn`, native/cache.rs) и Android.
        private func renderHistoryRecord(
            record: NetworkService.RemoteMessageRecord,
            serverId: String?,
            channelId: String?,
            logPrefix: String
        ) async -> [String: Any]? {
            let messageId = record.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !messageId.isEmpty else { return nil }
            let (task, owner) = joinOrStartDecrypt(messageId) {
                Task { [weak self] in
                    await self?.renderHistoryRecordOnce(record: record, serverId: serverId, channelId: channelId, logPrefix: logPrefix, messageId: messageId)
                }
            }
            let result = await task.value
            if owner { finishDecrypt(messageId) }
            return result
        }

        private func renderHistoryRecordOnce(
            record: NetworkService.RemoteMessageRecord,
            serverId: String?,
            channelId: String?,
            logPrefix: String,
            messageId: String
        ) async -> [String: Any]? {
            var verdict = decryptVerdict(for: messageId)
            // Правка заменяет архив за тем же id. Если устройство пропустило живой
            // `message_edited` (сокет лежал, приложение спало), forgetDecryptedMessage не
            // вызывался, и догрузка истории с НОВЫМ filename получала бы отсюда текст до
            // правки — до перезапуска, пока остальные устройства показывают новый. Запись
            // кэша помнит свой архив (`archive`): другой — промах. Зеркало Windows
            // `cached_decrypted_message_for` и Android `cachedDecryptedMessage`.
            if let cached = verdict.cached,
               let cachedArchive = cached["archive"] as? String,
               !cachedArchive.isEmpty, !record.filename.isEmpty,
               cachedArchive != record.filename {
                forgetDecryptedMessage(messageId)
                verdict = decryptVerdict(for: messageId)
            }
            if let cached = verdict.cached { return cached }

            // Уже расшифрованное и лежащее в кэше сообщений веб-слоя — без
            // скачивания и PBKDF2 (NetworkService.cachedHistoryMessage). Время и
            // реакции — из свежей строки истории.
            let archiveName = record.filename
            let recordClientId = record.clientId ?? record.client_id ?? ""
            let recordSender = record.sender
            if let reused = await Task.detached(priority: .userInitiated, operation: {
                NetworkService.shared.cachedHistoryMessage(id: messageId, archive: archiveName, clientId: recordClientId, sender: recordSender)
            }).value {
                var entry = reused
                entry["id"] = messageId
                entry["timestamp"] = record.timestamp
                entry["archive"] = archiveName
                entry["reactions"] = (record.reactions ?? []).map { ["emoji": $0.emoji, "count": $0.count] }
                entry["myReactions"] = record.myReactions ?? []
                self.cacheDecryptedMessage(messageId, entry)
                return entry
            }

            let keyFingerprint = currentKeyFingerprint()
            // Already tried, against exactly this key material, and none of it worked.
            // Re-running the sweep would burn the same thousands of PBKDF2 passes for
            // the same answer. A single new key anywhere moves the fingerprint and
            // this stops matching, so the repair still lands the moment it can.
            if verdict.failedWith == keyFingerprint {
                return decryptFailurePlaceholder(
                    record: record,
                    serverId: serverId,
                    channelId: channelId,
                    decryptFailed: true,
                    lastDownloadError: nil
                )
            }

            let keys = historyDecryptKeys(sender: record.sender, receiver: record.receiver, serverId: serverId, channelId: channelId)

            var lastDownloadError: String? = nil
            var decryptFailed = false

            for attempt in 1...3 {
                guard !Task.isCancelled else { return nil }

                // Первая попытка — из архива, вложенного в ответ истории, если он есть.
                let (fileURL, statusCode) = await self.downloadMessageAsync(
                    messageId: messageId,
                    inlineArchive: attempt == 1 ? record.inlineArchive : nil
                )
                guard let fileURL else {
                    if statusCode == 403 {
                        print("[ZALI][WEBVIEW] \(logPrefix) download forbidden messageId=\(messageId)")
                        DispatchQueue.main.async {
                            self.addLog(level: "ERROR", text: "Загрузка отклонена сервером (403): \(record.sender)→\(record.receiver) — нет доступа к файлу сообщения")
                        }
                        lastDownloadError = "403"
                        break
                    }
                    if statusCode == 413 {
                        // Sentinel from downloadMessage's size cap — permanent, not retryable.
                        print("[ZALI][WEBVIEW] \(logPrefix) download too large messageId=\(messageId)")
                        DispatchQueue.main.async {
                            self.addLog(level: "ERROR", text: "Файл сообщения превышает допустимый размер: \(record.sender)→\(record.receiver)")
                        }
                        lastDownloadError = "413"
                        break
                    }
                    lastDownloadError = "status=\(statusCode ?? -1)"
                    print("[ZALI][WEBVIEW] \(logPrefix) download retry=\(attempt) messageId=\(messageId)")
                    if attempt < 3 {
                        try? await Task.sleep(nanoseconds: self.retryDelayNanoseconds(attempt: attempt))
                    }
                    continue
                }

                // downloadMessage now hands back a uniquely-named temp file that nothing
                // else reclaims — delete it once this iteration is done with it.
                defer { try? FileManager.default.removeItem(at: fileURL) }

                let tempDirName = UUID().uuidString
                let tempDir = (NSTemporaryDirectory() as NSString).appendingPathComponent(tempDirName)
                try? FileManager.default.createDirectory(atPath: tempDir, withIntermediateDirectories: true)

                defer {
                    try? FileManager.default.removeItem(atPath: tempDir)
                }

                if let unpackedResult = await self.unpackHistoryMessage(
                    archivePath: fileURL.path,
                    tempDir: tempDir,
                    keys: keys
                ) {
                    let unpacked = unpackedResult.payload
                    let renderedAttachments = unpackedResult.attachments

                    let result: [String: Any] = [
                        "id": messageId,
                        "clientId": record.clientId ?? record.client_id ?? "",
                        // Автор от сервера (из JWT), не из архива — см. NetworkService.
                        "sender": record.sender.isEmpty ? unpacked.sender : record.sender,
                        "receiver": record.receiver,
                        "text": unpacked.text,
                        "call": unpacked.call ?? "",
                        "reply": unpacked.reply ?? "",
                        "attachments": renderedAttachments,
                        "timestamp": record.timestamp,
                        // Имя архива на сервере: по нему следующий запуск узнаёт,
                        // что это сообщение уже расшифровано (cachedHistoryMessage).
                        "archive": record.filename,
                        // Flattened to plain JSON types on purpose. `record.reactions` is
                        // [RemoteReactionSummary] — a Codable struct with no Foundation
                        // bridge, so leaving it here boxed each element as __SwiftValue and
                        // made every serialization of this payload raise an ObjC exception
                        // (see zaliJSONData). It also meant reactions never reached the UI
                        // on history load: javascriptLiteral's isValidJSONObject guard
                        // turned the whole message into `null`.
                        "reactions": (record.reactions ?? []).map { ["emoji": $0.emoji, "count": $0.count] },
                        "myReactions": record.myReactions ?? []
                    ]
                    self.cacheDecryptedMessage(messageId, result)
                    return result
                }

                // File downloaded but decryption failed — no point re-downloading
                decryptFailed = true
                print("[ZALI][WEBVIEW] \(logPrefix) decrypt failed messageId=\(messageId) keys=\(keys.count)")
                DispatchQueue.main.async {
                    self.addLog(level: "WARN", text: "Расшифровка не удалась: \(record.sender)→\(record.receiver) перебрано ключей \(keys.count) (ни один не подошёл)")
                }
                break
            }

            print("[ZALI][WEBVIEW] \(logPrefix) render failed messageId=\(messageId) decryptFailed=\(decryptFailed) downloadError=\(lastDownloadError ?? "none")")
            if decryptFailed {
                // Remembered against the key material that failed, so the identical
                // sweep is not re-run on the next refresh. Only decryption failures:
                // a download failure is transient and must always be retried.
                self.rememberDecryptFailure(messageId, fingerprint: keyFingerprint)
            }
            return decryptFailurePlaceholder(
                record: record,
                serverId: serverId,
                channelId: channelId,
                decryptFailed: decryptFailed,
                lastDownloadError: lastDownloadError
            )
        }

        /// The visible stand-in for a message this device could not render, so it shows
        /// up in the conversation instead of silently going missing.
        private func decryptFailurePlaceholder(
            record: NetworkService.RemoteMessageRecord,
            serverId: String?,
            channelId: String?,
            decryptFailed: Bool,
            lastDownloadError: String?
        ) -> [String: Any] {
            let placeholderText: String
            if decryptFailed {
                // A freshly logged-in device renders history before the conversation key
                // has arrived over /api/key-envelopes. Until then the only candidate is
                // currentKey, decryption fails, and the old wording claimed the message
                // was encrypted under someone else's key — a permanent-sounding verdict
                // on a state that repairs itself seconds later, once key sync converges
                // and history re-renders.
                let hasScopeKey = ZaliCore.hasConversationScopeKey(
                    conversationKeys: NetworkService.shared.allConversationKeys,
                    participantA: record.sender,
                    participantB: record.receiver,
                    serverId: serverId,
                    channelId: channelId
                )
                placeholderText = hasScopeKey
                    ? "🔒 Сообщение зашифровано другим ключом"
                    : "🔑 Получение ключа…"
            } else if lastDownloadError == "413" {
                placeholderText = "📦 Файл сообщения превышает допустимый размер"
            } else {
                placeholderText = "⚠️ Не удалось загрузить сообщение"
            }
            return [
                "id": record.id.trimmingCharacters(in: .whitespacesAndNewlines),
                "clientId": record.clientId ?? record.client_id ?? "",
                "sender": record.sender,
                "receiver": record.receiver,
                "text": placeholderText,
                "attachments": [],
                "timestamp": record.timestamp,
                "reactions": [],
                "myReactions": []
            ]
        }

        private func renderHistoryRecords(
            records: [NetworkService.RemoteMessageRecord],
            serverId: String?,
            channelId: String?,
            logPrefix: String
        ) async -> [[String: Any]] {
            // Sliding window instead of "one task per record, all at once".
            //
            // Every record that is not already in decryptedMessageCache costs a
            // download, and this used to start all of them simultaneously. URLSession
            // only opens httpMaximumConnectionsPerHost sockets, so on a history of any
            // size most tasks just queued — and a queued task still ages against
            // timeoutIntervalForRequest, so it expired without ever being sent. Each
            // expiry burned its three retries into the same jam and then rendered
            // "⚠️ Не удалось загрузить сообщение", which is why a single screenful mixed
            // perfectly readable messages with failed ones: the difference between them
            // was only whether they won a connection, not the key and not the data.
            //
            // Kept below the connection cap on purpose, so live message and avatar
            // downloads sharing httpSession are not starved by a history load.
            let maxConcurrentRenders = 4
            var renderedMessages = await withTaskGroup(of: [String: Any]?.self) { group -> [[String: Any]] in
                var items: [[String: Any]] = []
                var next = 0

                func addTask(for record: NetworkService.RemoteMessageRecord) {
                    group.addTask { [weak self] in
                        guard let self = self else { return nil }
                        return await self.renderHistoryRecord(
                            record: record,
                            serverId: serverId,
                            channelId: channelId,
                            logPrefix: logPrefix
                        )
                    }
                }

                while next < min(maxConcurrentRenders, records.count) {
                    addTask(for: records[next])
                    next += 1
                }
                while let item = await group.next() {
                    if let item = item { items.append(item) }
                    // Refill as each one finishes, so the window stays full without ever
                    // exceeding it.
                    if next < records.count {
                        addTask(for: records[next])
                        next += 1
                    }
                }
                return items
            }

            renderedMessages.sort {
                let lhs = ($0["timestamp"] as? String) ?? ""
                let rhs = ($1["timestamp"] as? String) ?? ""
                return lhs < rhs
            }
            return renderedMessages
        }

        private func isDirectMessageKey(_ key: String) -> Bool {
            key.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("zali-e2e:v1:dm:")
        }

        private func reloadServerHistory(serverId: String, channelId: String) {
            print("[ZALI][WEBVIEW] reloadServerHistory start server=\(serverId) channel=\(channelId)")
            let reloadToken = UUID()
            let reloadKey = "\(serverId):\(channelId)"
            historyReloadLock.lock()
            serverHistoryReloadTokens[reloadKey] = reloadToken
            reloadServerHistoryTasks[reloadKey]?.cancel()
            historyReloadLock.unlock()
            let task = Task { [weak self] in
                let gate = WebView.Coordinator.historyReloadGate
                await gate.acquire()
                await self?.performReloadServerHistory(serverId: serverId, channelId: channelId, reloadToken: reloadToken)
                await gate.release()
            }
            historyReloadLock.lock()
            if serverHistoryReloadTokens[reloadKey] == reloadToken { reloadServerHistoryTasks[reloadKey] = task }
            historyReloadLock.unlock()
        }

        private func isCurrentServerHistoryReload(_ serverId: String, _ channelId: String, _ token: UUID) -> Bool {
            historyReloadLock.lock()
            defer { historyReloadLock.unlock() }
            return serverHistoryReloadTokens["\(serverId):\(channelId)"] == token
        }

        private func performReloadServerHistory(serverId: String, channelId: String, reloadToken: UUID) async {
            // Superseded while waiting for the gate: a newer reload of this channel is queued.
            guard isCurrentServerHistoryReload(serverId, channelId, reloadToken) else { return }
            let (records, ok) = await fetchServerMessagesAsync(serverId: serverId, channelId: channelId, limit: historyLimit("channel:\(serverId):\(channelId)"))
            // См. performReloadHistory: право на архивы в ответе — только за
            // загрузкой, которая отрисовалась и всё расшифровала.
            var keepInlineRight = false
            defer { if !keepInlineRight { releaseHistoryInlineArchives("channel:\(serverId):\(channelId)", taken: true) } }
            guard isCurrentServerHistoryReload(serverId, channelId, reloadToken) else { return }
            print("[ZALI][WEBVIEW] reloadServerHistory fetched server=\(serverId) channel=\(channelId) count=\(records.count) ok=\(ok)")

            guard ok else {
                // Fetch failed — keep whatever is already shown instead of blanking
                // the channel, which is what an empty "[]" push would do here.
                print("[ZALI][WEBVIEW] reloadServerHistory fetch failed server=\(serverId) channel=\(channelId) — keeping existing view")
                DispatchQueue.main.async {
                    guard self.isCurrentServerHistoryReload(serverId, channelId, reloadToken) else { return }
                    self.addLog(level: "ERROR", text: "Не удалось загрузить историю канала. Показаны ранее загруженные сообщения.")
                }
                return
            }

            guard !records.isEmpty else {
                DispatchQueue.main.async {
                    guard self.isCurrentServerHistoryReload(serverId, channelId, reloadToken) else { return }
                    self.loadServerHistory(serverId: serverId, channelId: channelId, encodedHistory: "[]")
                }
                print("[ZALI][WEBVIEW] reloadServerHistory empty server=\(serverId) channel=\(channelId)")
                return
            }

            // Дельта (HistoryDelta.swift): как у личной переписки.
            let epoch = HistoryDelta.keyEpoch(
                currentKey: NetworkService.shared.currentKey,
                username: NetworkService.shared.currentUser,
                conversationKeys: NetworkService.shared.allConversationKeys
            )
            let (delta, changed) = HistoryDelta.begin(
                scope: "channel:\(serverId):\(channelId)",
                page: currentHistoryPageSession(),
                epoch: epoch,
                records: records
            )
            let changedRecords = changed.map { records[$0] }
            let renderedMessages = await renderHistoryRecords(
                records: changedRecords,
                serverId: serverId,
                channelId: channelId,
                logPrefix: "reloadServerHistory"
            )

            guard isCurrentServerHistoryReload(serverId, channelId, reloadToken) else { return }
            keepInlineRight = !changedRecords.contains { decryptVerdict(for: $0.id.trimmingCharacters(in: .whitespacesAndNewlines)).failedWith != nil }
            let encodedHistory = WebView.javascriptLiteral(renderedMessages)
            DispatchQueue.main.async {
                guard self.isCurrentServerHistoryReload(serverId, channelId, reloadToken) else { return }
                delta.delivered(renderedIDs: renderedMessages.compactMap { $0["id"] as? String })
                self.loadServerHistory(serverId: serverId, channelId: channelId, encodedHistory: encodedHistory)
            }
            print("[ZALI][WEBVIEW] reloadServerHistory dispatch server=\(serverId) channel=\(channelId) rendered=\(renderedMessages.count)")
        }

        /// LOAD_OLDER_HISTORY: страница старее окна (`offset` — сколько уже отдано, см. historyDepth).
        /// Строки уходят в ту же дельту и ту же загрузку, что и обновление; ответ — `requestId` с числом
        /// строк. 0 — старее ничего нет, веб перестаёт спрашивать.
        private func loadOlderHistory(dict: [String: Any]) {
            let requestId = (dict["requestId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let peer = (dict["peer"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let serverId = (dict["serverId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let channelId = (dict["channelId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let isChannel = !serverId.isEmpty && !channelId.isEmpty
            let scope = isChannel ? "channel:\(serverId):\(channelId)" : "dm:\(peer)"
            noteHistoryLimit(scope, dict)
            func respond(ok: Bool, count: Int) {
                DispatchQueue.main.async {
                    self.sendNativeResponse(["requestId": requestId, "ok": ok, "data": ["count": count]])
                }
            }
            guard isChannel || !peer.isEmpty else { return respond(ok: false, count: 0) }
            Task { [weak self] in
                guard let self else { return }
                let offset = self.historyDepth(scope)
                let (records, ok) = isChannel
                    ? await self.fetchServerMessagesAsync(serverId: serverId, channelId: channelId, offset: offset, limit: self.historyLimit(scope))
                    : await self.fetchMessagesAsync(for: peer, offset: offset, limit: self.historyLimit(scope))
                // Право на архивы в ответе — за страницей, которая отрисовалась и всё расшифровала.
                var keepInlineRight = false
                defer { if !keepInlineRight { self.releaseHistoryInlineArchives(scope, taken: true) } }
                guard ok else { return respond(ok: false, count: 0) }
                guard !records.isEmpty else { return respond(ok: true, count: 0) }

                let epoch = HistoryDelta.keyEpoch(
                    currentKey: NetworkService.shared.currentKey,
                    username: NetworkService.shared.currentUser,
                    conversationKeys: NetworkService.shared.allConversationKeys
                )
                let (delta, changed) = HistoryDelta.begin(
                    scope: scope,
                    page: self.currentHistoryPageSession(),
                    epoch: epoch,
                    records: records
                )
                let changedRecords = changed.map { records[$0] }
                let rendered = await self.renderHistoryRecords(
                    records: changedRecords,
                    serverId: isChannel ? serverId : nil,
                    channelId: isChannel ? channelId : nil,
                    logPrefix: "loadOlderHistory"
                )
                keepInlineRight = !changedRecords.contains { self.decryptVerdict(for: $0.id.trimmingCharacters(in: .whitespacesAndNewlines)).failedWith != nil }
                let encoded = WebView.javascriptLiteral(rendered)
                DispatchQueue.main.async {
                    delta.delivered(renderedIDs: rendered.compactMap { $0["id"] as? String })
                    if isChannel {
                        self.loadServerHistory(serverId: serverId, channelId: channelId, encodedHistory: encoded)
                    } else {
                        self.loadHistory(encoded)
                    }
                    self.sendNativeResponse(["requestId": requestId, "ok": true, "data": ["count": records.count]])
                }
            }
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame else { return }
            if message.name == "zaliLog" {
                if let batch = message.body as? String {
                    // JS batches multiple console.* lines per message.body (see
                    // consoleHook) — split back out so each still gets its own
                    // timestamped line on disk.
                    // Строка пачки начинается с уровня (LOG/INFO/WARN/ERROR — consoleHook);
                    // строки многострочного вызова (трасса склеивает кадр в один вызов)
                    // наследуют уровень предыдущей.
                    var level = "LOG"
                    for line in batch.split(separator: "\n", omittingEmptySubsequences: true) {
                        let text = String(line)
                        if let head = text.split(separator: " ", maxSplits: 1).first,
                           ["LOG", "INFO", "WARN", "ERROR"].contains(String(head)) {
                            level = String(head)
                            Coordinator.appendDebugLog(text, level: level)
                        } else {
                            Coordinator.appendDebugLog("\(level) \(text)", level: level)
                        }
                    }
                }
                return
            }
            if let dict = message.body as? [String: Any] {
                let type = dict["type"] as? String ?? ""
                let text = dict["text"] as? String ?? ""
                let clientId = dict["clientId"] as? String ?? UUID().uuidString
                let requestId = dict["requestId"] as? String ?? UUID().uuidString
                guard let messageType = BridgeProtocolMessageType(rawValue: type) else {
                    print("[ZALI][WEBVIEW] unknown native message type=\(type)")
                    return
                }
                switch messageType {
                case .startDrag: do {
                    DispatchQueue.main.async {
                        if let window = self.webView?.window, let event = NSApp.currentEvent {
                            window.performDrag(with: event)
                        }
                    }
                }

                case .downloadAttachment: do {
                    let dataUrl = dict["dataUrl"] as? String ?? ""
                    let filename = dict["filename"] as? String ?? "attachment"
                    self.saveAttachment(
                        dataUrl: dataUrl,
                        filename: filename,
                        mode: (dict["mode"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                        folder: (dict["folder"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                        requestId: (dict["requestId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    )
                }

                case .pickDownloadFolderRequest: do {
                    let requestId = (dict["requestId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let current = (dict["current"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    self.pickDownloadFolder(requestId: requestId, current: current)
                }

                case .openExternalUrl: do {
                    let urlString = dict["url"] as? String ?? ""
                    // The scheme check is defense in depth, not the primary gate — the
                    // JS side (openExternalLink in interface.js) already only calls
                    // this for http(s) hrefs it auto-linked itself. Still worth
                    // enforcing here so a message with a hand-crafted target="_blank"
                    // anchor (e.g. a future rich-text surface) can't get this to shell
                    // out to something like file:// or a registered custom scheme.
                    guard let url = URL(string: urlString),
                          let scheme = url.scheme?.lowercased(),
                          scheme == "http" || scheme == "https" else {
                        print("[ZALI][WEBVIEW] OPEN_EXTERNAL_URL rejected url=\(urlString)")
                        return
                    }
                    NSWorkspace.shared.open(url)
                }

                case .savePendingOutbox: do {
                    let items = dict["items"] as? [[String: Any]] ?? []
                    if let json = zaliJSONString(items) {
                        NetworkService.shared.savePendingOutboxJSON(json)
                    } else {
                        NetworkService.shared.savePendingOutboxJSON("[]")
                    }
                }

                case .saveMessageCache: do {
                    // The web layer sends the cache as one JSON string: a single string
                    // copy across the bridge instead of walking the whole archive graph
                    // on the main thread. The object form stays accepted for older bundles.
                    let cache = dict["cache"] ?? dict["messageCache"] ?? [:]
                    if let json = cache as? String {
                        if !json.isEmpty { NetworkService.shared.saveMessageCacheJSON(json) }
                    } else {
                        NetworkService.shared.saveMessageCacheObject(cache)
                    }
                }

                case .attachmentStore: do {
                    self.handleAttachmentStore(dict)
                }

                case .authRequest: do {
                    self.handleAuthRequest(dict: dict)
                    return
                }

                case .apiRequest: do {
                    let method = (dict["method"] as? String ?? "GET").uppercased()
                    let path = dict["path"] as? String ?? ""
                    let rawHeaders = dict["headers"] as? [String: Any] ?? [:]
                    var headers: [String: String] = [:]
                    for (k, v) in rawHeaders {
                        if let sv = v as? String { headers[k] = sv }
                    }
                    let body = dict["body"] as? String
                    let timeoutMs = (dict["timeoutMs"] as? Double) ?? 12000
                    NetworkService.shared.performApiRequest(
                        method: method, path: path, headers: headers,
                        body: body, timeoutMs: timeoutMs
                    ) { [weak self] status, bodyStr, bodyBase64, respHeaders, error in
                        DispatchQueue.main.async {
                            guard let self else { return }
                            if let error, status == 0 {
                                // Genuine transport failure (no HTTP response at all — DNS,
                                // connection refused, timeout). Top-level "ok": false here
                                // is correct: onNativeResponse() rejects the JS promise.
                                self.sendNativeResponse([
                                    "requestId": requestId,
                                    "ok": false,
                                    "error": error,
                                ])
                                return
                            }
                            // Any real HTTP response, even 4xx/5xx, is a successful native
                            // round-trip — top-level "ok" must stay true so onNativeResponse()
                            // resolves the JS promise instead of rejecting it. The actual
                            // HTTP-level outcome goes in data.ok/status, which
                            // nativeApiResponse() on the JS side already expects (matches
                            // the Windows/Rust client's perform_api_request). Previously this
                            // set top-level "ok" from the HTTP status itself, so every
                            // non-2xx server response (409 "user exists", 400 validation,
                            // 429 rate limit, ...) was treated as a native failure and
                            // collapsed into the generic "Операция не удалась" — hiding the
                            // real reason and breaking executeAuth's 409 recovery logic.
                            // Только String/Number/Bool/Array/Dictionary — см. JSONSafe.swift:
                            // Optional и любой Swift-тип приезжают к писателю как
                            // __SwiftValue и поднимают ObjC-исключение прямо сквозь
                            // async-кадры.
                            var responseData: [String: Any] = [
                                "status": status,
                                "ok": (status >= 200 && status < 300),
                                "body": bodyStr ?? "",
                                "headers": respHeaders ?? [:],
                            ]
                            // Непустой только для нетекстовых ответов — см.
                            // NetworkService.isTextualContentType.
                            if let bodyBase64, !bodyBase64.isEmpty {
                                responseData["bodyBase64"] = bodyBase64
                            }
                            self.sendNativeResponse([
                                "requestId": requestId,
                                "ok": true,
                                "data": responseData,
                            ])
                        }
                    }
                    return
                }

                case .addContactRequest: do {
                    self.handleContactRequest(dict: dict, add: true)
                    return
                }

                case .removeContactRequest: do {
                    self.handleContactRequest(dict: dict, add: false)
                    return
                }

                case .uploadAvatarRequest: do {
                    self.handleAvatarRequest(dict: dict, delete: false)
                    return
                }

                case .deleteAvatarRequest: do {
                    self.handleAvatarRequest(dict: dict, delete: true)
                    return
                }

                case .loadAvatarRequest: do {
                    let requestId = dict["requestId"] as? String ?? dict["request_id"] as? String ?? UUID().uuidString
                    let username = (dict["username"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if username.isEmpty || requestId.isEmpty {
                        self.sendBusEvent(.nativeResponse, payload: WebView.javascriptLiteral([
                            "requestId": requestId,
                            "ok": false,
                            "error": "Не удалось загрузить аватар",
                        ]))
                        return
                    }
                    NetworkService.shared.performAvatarFetch(username: username) { [weak self] success, payload, error in
                        DispatchQueue.main.async {
                            guard let self = self else { return }
                            if success, let payload {
                                self.sendBusEvent(.nativeResponse, payload: WebView.javascriptLiteral([
                                    "requestId": requestId,
                                    "ok": true,
                                    "data": payload,
                                ]))
                            } else {
                                self.sendBusEvent(.nativeResponse, payload: WebView.javascriptLiteral([
                                    "requestId": requestId,
                                    "ok": false,
                                    "error": error ?? "Не удалось загрузить аватар",
                                ]))
                            }
                        }
                    }
                    return
                }

                case .downloadUpdateRequest: do {
                    self.handleDownloadUpdateRequest(dict: dict, requestId: requestId)
                    return
                }

                case .installUpdateRequest: do {
                    self.handleInstallUpdateRequest(requestId: requestId)
                    return
                }

                case .sendMessage: do {
                    guard Coordinator.tryClaimSendClientId(clientId) else {
                        print("[ZALI][WEBVIEW] SEND_MESSAGE duplicate_in_flight clientId=\(clientId)")
                        return
                    }
                    let recipient = dict["recipient"] as? String ?? "Alice"
                    let sender = dict["sender"] as? String ?? NetworkService.shared.currentUser
                    let requestedKey = (dict["key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let keyVersion = (dict["keyVersion"] as? NSNumber)?.intValue
                        ?? (dict["key_version"] as? NSNumber)?.intValue
                        ?? (dict["keyVersion"] as? Int)
                        ?? (dict["key_version"] as? Int)
                        ?? 2
                    let serverId = dict["serverId"] as? String
                    let channelId = dict["channelId"] as? String
                    let key = requestedKey
                    guard !key.isEmpty else {
                        print("[ZALI][WEBVIEW] SEND_MESSAGE missing requested key clientId=\(clientId)")
                        Coordinator.releaseSendClientId(clientId)
                        DispatchQueue.main.async {
                            self.addLog(level: "ERROR", text: "Core: E2E-ключ не задан")
                            self.sendBusEvent(.onSendError, payload: WebView.javascriptLiteral([
                                "clientId": clientId,
                                "statusCode": 0,
                                "responseBody": "Core: E2E-ключ не задан"
                            ]))
                        }
                        return
                    }
                    // Упаковка — в фоне: PBKDF2 на 210 000 итераций, декодирование
                    // вложений из base64 и запись их на диск раньше шли прямо в
                    // обработчике моста, на главном потоке, и каждая отправка
                    // подвешивала окно (тем дольше, чем больше вложение). Всё, что
                    // трогает UI, ниже и так уходит через DispatchQueue.main.async.
                    DispatchQueue.global(qos: .userInitiated).async {
                        let tempPath = NSTemporaryDirectory() + UUID().uuidString + ".zali"
                        let attachments = dict["attachments"] as? [[String: Any]] ?? []
                        var packedAttachments: [[String: Any]] = []
                        var tempAttachmentURLs: [URL] = []
                        print("[ZALI][WEBVIEW] SEND_MESSAGE start clientId=\(clientId) sender=\(sender) recipient=\(recipient) serverId=\(serverId ?? "nil") channelId=\(channelId ?? "nil") attachments=\(attachments.count) textBytes=\(text.count) requestedKeySet=\(!requestedKey.isEmpty)")

                        for attachment in attachments {
                            guard let dataUrl = attachment["dataUrl"] as? String else { continue }
                            let name = attachment["name"] as? String ?? "attachment.bin"
                            let kind = attachment["kind"] as? String ?? "file"
                            let (data, mimeType, fileExtension) = self.decodedDataURL(dataUrl)
                            guard !data.isEmpty else { continue }

                            let safeName = self.safeFileName(name, fallbackExtension: fileExtension)
                            let tempAttachmentURL = URL(fileURLWithPath: NSTemporaryDirectory())
                                .appendingPathComponent("\(UUID().uuidString)_\(safeName)")
                            try? data.write(to: tempAttachmentURL)

                            tempAttachmentURLs.append(tempAttachmentURL)
                            packedAttachments.append([
                                "path": tempAttachmentURL.path,
                                "archivePath": "attachments/\(safeName)",
                                "name": name,
                                "mimeType": attachment["mimeType"] as? String ?? mimeType,
                                "kind": kind,
                                "size": (attachment["size"] as? NSNumber).map { $0.uint64Value } ?? UInt64(data.count)
                            ])
                        }
                    
                        // Opaque structured payload (call records) — forwarded to the core,
                        // which encrypts it with the conversation key like the body.
                        let callPayload = (dict["call"] as? String)?
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                        // Quote of the message being replied to — opaque here, encrypted
                        // by the core exactly like the call payload above.
                        let replyPayload = (dict["reply"] as? String)?
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                        // Комментарий канала: логин автора, на чей комментарий ответили (пуш только ему).
                        let notifyUser = (dict["notifyUser"] as? String)?
                            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        if ZaliCore.shared.packMessage(sender: sender, text: text, output: tempPath, key: key, keyVersion: keyVersion, attachments: packedAttachments, call: (callPayload?.isEmpty == false) ? callPayload : nil, reply: (replyPayload?.isEmpty == false) ? replyPayload : nil) {
                            DispatchQueue.main.async {
                                self.addLog(level: "SUCCESS", text: "Core: Сообщение успешно упаковано и зашифровано в Rust бэкенде")
                            }
                            tempAttachmentURLs.forEach { try? FileManager.default.removeItem(at: $0) }
                            print("[ZALI][WEBVIEW] SEND_MESSAGE packed clientId=\(clientId) tempPath=\(tempPath) packedAttachments=\(packedAttachments.count)")
                        
                            let fileURL = URL(fileURLWithPath: tempPath)
                            NetworkService.shared.uploadMessage(sender: sender, receiver: recipient, clientId: clientId, fileURL: fileURL, serverId: serverId, channelId: channelId, keyVersion: keyVersion, notifyUser: notifyUser, progress: { sent, total in
                                DispatchQueue.main.async {
                                    self.sendBusEvent(.onSendProgress, payload: WebView.javascriptLiteral(["clientId": clientId, "sent": sent, "total": total]))
                                }
                            }) { success, messageId, statusCode, responseBody in
                                print("[ZALI][WEBVIEW] SEND_MESSAGE upload callback clientId=\(clientId) success=\(success) messageId=\(messageId ?? "nil") status=\(statusCode.map(String.init) ?? "nil") body=\((responseBody ?? "").prefix(200))")
                                Coordinator.releaseSendClientId(clientId)
                                DispatchQueue.main.async {
                                    let safeClientId = WebView.javascriptLiteral(clientId)
                                    let safeMessageId = WebView.javascriptLiteral(messageId ?? "")
                                    if success {
                                        self.addLog(level: "SUCCESS", text: "Network: Сообщение отправлено на сервер")
                                        self.sendBusEvent(.onSendSuccess, payload: "{ clientId: \(safeClientId), messageId: \(safeMessageId) }")
                                    } else {
                                        let statusLabel = statusCode.map { "HTTP \($0)" } ?? "без статуса"
                                        let bodyText = (responseBody ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                                        let detail = bodyText.isEmpty ? "" : " (\(bodyText.prefix(140)))"
                                        self.addLog(level: "ERROR", text: "Network: Не удалось отправить сообщение на сервер \(statusLabel)\(detail)")
                                        self.sendBusEvent(.onSendError, payload: WebView.javascriptLiteral([
                                            "clientId": clientId,
                                            "statusCode": statusCode ?? 0,
                                            "responseBody": bodyText
                                        ]))
                                    }
                                }
                                try? FileManager.default.removeItem(at: fileURL)
                            }
                        } else {
                            tempAttachmentURLs.forEach { try? FileManager.default.removeItem(at: $0) }
                            Coordinator.releaseSendClientId(clientId)
                            DispatchQueue.main.async {
                                self.addLog(level: "ERROR", text: "Core: Ошибка при упаковке сообщения в Rust бэкенде")
                                self.sendBusEvent(.onSendError, payload: WebView.javascriptLiteral([
                                    "clientId": clientId,
                                    "statusCode": 0,
                                    "responseBody": "Core: Ошибка при упаковке сообщения в Rust бэкенде"
                                ]))
                            }
                        }
                    }
                }

                case .editMessage: do {
                    let requestId = dict["requestId"] as? String ?? dict["request_id"] as? String ?? UUID().uuidString
                    let messageId = (dict["messageId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let text = dict["text"] as? String ?? ""
                    let key = (dict["key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let keyVersion = (dict["keyVersion"] as? NSNumber)?.intValue
                        ?? (dict["key_version"] as? NSNumber)?.intValue
                        ?? (dict["keyVersion"] as? Int)
                        ?? (dict["key_version"] as? Int)
                        ?? 2
                    let callPayload = (dict["call"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let replyPayload = (dict["reply"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)

                    guard !messageId.isEmpty, !key.isEmpty else {
                        print("[ZALI][WEBVIEW] EDIT_MESSAGE missing messageId/key messageId=\(messageId) keySet=\(!key.isEmpty)")
                        self.sendNativeResponse([
                            "requestId": requestId,
                            "ok": false,
                            "error": key.isEmpty ? "Core: E2E-ключ не задан" : "Не указано сообщение",
                        ])
                        return
                    }

                    // Упаковка — в фоне, по той же причине, что и у SEND_MESSAGE.
                    DispatchQueue.global(qos: .userInitiated).async {
                        // The edit carries the WHOLE message, attachments included: the
                        // archive is replaced wholesale server-side, so anything omitted
                        // here is genuinely dropped from the message.
                        let tempPath = NSTemporaryDirectory() + UUID().uuidString + ".zali"
                        let attachments = dict["attachments"] as? [[String: Any]] ?? []
                        var packedAttachments: [[String: Any]] = []
                        var tempAttachmentURLs: [URL] = []
                        for attachment in attachments {
                            guard let dataUrl = attachment["dataUrl"] as? String else { continue }
                            let name = attachment["name"] as? String ?? "attachment.bin"
                            let kind = attachment["kind"] as? String ?? "file"
                            let (data, mimeType, fileExtension) = self.decodedDataURL(dataUrl)
                            guard !data.isEmpty else { continue }

                            let safeName = self.safeFileName(name, fallbackExtension: fileExtension)
                            let tempAttachmentURL = URL(fileURLWithPath: NSTemporaryDirectory())
                                .appendingPathComponent("\(UUID().uuidString)_\(safeName)")
                            try? data.write(to: tempAttachmentURL)
                            tempAttachmentURLs.append(tempAttachmentURL)
                            packedAttachments.append([
                                "path": tempAttachmentURL.path,
                                "archivePath": "attachments/\(safeName)",
                                "name": name,
                                "mimeType": attachment["mimeType"] as? String ?? mimeType,
                                "kind": kind,
                                "size": (attachment["size"] as? NSNumber).map { $0.uint64Value } ?? UInt64(data.count)
                            ])
                        }

                        print("[ZALI][WEBVIEW] EDIT_MESSAGE start messageId=\(messageId) attachments=\(packedAttachments.count) textBytes=\(text.count)")

                        guard ZaliCore.shared.packMessage(
                            sender: NetworkService.shared.currentUser,
                            text: text,
                            output: tempPath,
                            key: key,
                            keyVersion: keyVersion,
                            attachments: packedAttachments,
                            call: (callPayload?.isEmpty == false) ? callPayload : nil,
                            reply: (replyPayload?.isEmpty == false) ? replyPayload : nil
                        ) else {
                            tempAttachmentURLs.forEach { try? FileManager.default.removeItem(at: $0) }
                            DispatchQueue.main.async {
                                self.addLog(level: "ERROR", text: "Core: Ошибка при упаковке отредактированного сообщения")
                                self.sendNativeResponse([
                                    "requestId": requestId,
                                    "ok": false,
                                    "error": "Core: Ошибка при упаковке сообщения",
                                ])
                            }
                            return
                        }
                        tempAttachmentURLs.forEach { try? FileManager.default.removeItem(at: $0) }

                        let fileURL = URL(fileURLWithPath: tempPath)
                        NetworkService.shared.editMessage(messageId: messageId, fileURL: fileURL, keyVersion: keyVersion) { success, statusCode, responseBody in
                            try? FileManager.default.removeItem(at: fileURL)
                            DispatchQueue.main.async {
                                if success {
                                    // The cache is keyed by message id and holds the text
                                    // decrypted from the archive we just replaced — leaving
                                    // it would make every later history reload re-render the
                                    // pre-edit message and look like the edit was lost.
                                    // Through forgetDecryptedMessage, not a bare removeValue:
                                    // the entry also has a slot in the eviction order and may
                                    // have a "no key opens this" verdict attached, and both
                                    // describe the archive that was just replaced.
                                    self.forgetDecryptedMessage(messageId)
                                    self.addLog(level: "SUCCESS", text: "Network: Сообщение отредактировано")
                                    self.sendNativeResponse(["requestId": requestId, "ok": true])
                                } else {
                                    let bodyText = (responseBody ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                                    let statusLabel = statusCode.map { "HTTP \($0)" } ?? "без статуса"
                                    self.addLog(level: "ERROR", text: "Network: Не удалось отредактировать сообщение \(statusLabel)")
                                    self.sendNativeResponse([
                                        "requestId": requestId,
                                        "ok": false,
                                        "error": bodyText.isEmpty ? "Не удалось отредактировать сообщение (\(statusLabel))" : bodyText,
                                    ])
                                }
                            }
                        }
                    }
                }

                case .setSession: do {
                    let username = dict["username"] as? String ?? "Zalikus"
                    let token = dict["token"] as? String
                    let deviceId = dict["deviceId"] as? String
                    print("[ZALI][WEBVIEW] SET_SESSION username=\(username) tokenSet=\(!(token ?? "").isEmpty) deviceId=\(deviceId ?? "") currentUserBefore=\(NetworkService.shared.currentUser)")
                    NetworkService.shared.setSession(username: username, token: token, deviceId: deviceId) { [weak self] in
                        guard let self = self else { return }
                        print("[ZALI][WEBVIEW] SET_SESSION applied username=\(NetworkService.shared.currentUser) tokenSet=\(NetworkService.shared.currentKey.isEmpty ? "false" : "true")")
                        self.setLoading(false)
                        // setConnectionStatus is no longer forced true here — it used to fire
                        // unconditionally regardless of whether the message WebSocket (or even
                        // a valid token) existed, so the "Подключено" badge stayed green for
                        // sessions that could never receive anything live (e.g. a stale
                        // username with an empty token). onWebSocketConnected/Disconnected now
                        // own this signal end-to-end, driven by the actual socket state.

                        NetworkService.shared.fetchUsers { users in
                            let encodedUsers = WebView.javascriptLiteral(users)
                            DispatchQueue.main.async {
                                self.setUsers(encodedUsers)
                            }
                        }

                        NetworkService.shared.fetchContacts { contacts in
                            guard let contacts = contacts else { return }
                            let encodedContacts = WebView.javascriptLiteral(contacts)
                            DispatchQueue.main.async {
                                self.setContacts(encodedContacts)
                            }
                        }

                        self.syncCryptoKeyFromWebUI(reason: "setSession") {
                            self.refreshActiveConversationHistory(reason: "setSession")
                        }
                        self.exportDeviceIdentityToSharedFile()
                    }
                }

                case .loadServerHistory: do {
                    let serverId = dict["serverId"] as? String ?? ""
                    let channelId = dict["channelId"] as? String ?? ""
                    let key = (dict["key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let historyPage = (dict["historyPage"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !historyPage.isEmpty { self.setHistoryPageSession(historyPage) }
                    if !serverId.isEmpty && !channelId.isEmpty {
                        print("[ZALI][WEBVIEW] LOAD_SERVER_HISTORY request server=\(serverId) channel=\(channelId)")
                        if !key.isEmpty {
                            NetworkService.shared.currentKey = key
                            NetworkService.shared.persistCurrentKey()
                        }
                        self.noteHistoryLimit("channel:\(serverId):\(channelId)", dict)
                        self.reloadServerHistory(serverId: serverId, channelId: channelId)
                    }
                }

                case .loadOlderHistory: do {
                    let historyPage = (dict["historyPage"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !historyPage.isEmpty { self.setHistoryPageSession(historyPage) }
                    self.loadOlderHistory(dict: dict)
                }

                case .resolveTenor: do {
                    let url = dict["url"] as? String ?? ""
                    self.resolveTenor(url: url, requestId: requestId)
                }

                // Sent once by the JS side when it applies the local-data reset epoch
                // (see applyLocalDataResetIfNeeded in interface.js). Clearing
                // localStorage there is not enough: the crypto key, session, message
                // cache and conversation keys also live in UserDefaults and in plain
                // files under Application Support, and are injected back into every
                // fresh WebView at document-start.
                case .clearLocalData: do {
                    print("[ZALI][WEBVIEW] CLEAR_LOCAL_DATA received")
                    NetworkService.shared.clearAllLocalData()
                    Coordinator.saveLegacyCryptoKey("")
                    Coordinator.removeSharedDeviceIdentities()
                    self.clearDecryptCaches()
                    self.consoleLog("Swift: локальные данные очищены (сброс базы)")
                }
                
                case .setKey: do {
                    let key = (dict["key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let conversationKeys = (dict["conversationKeys"] as? [String: String]) ?? [:]
                    print("[ZALI][WEBVIEW] SET_KEY keySet=\(!key.isEmpty) length=\(key.count) scopes=\(conversationKeys.count)")
                    NetworkService.shared.currentKey = key
                    if !conversationKeys.isEmpty {
                        NetworkService.shared.allConversationKeys = conversationKeys
                        NetworkService.shared.persistConversationKeys()
                    }
                    if !key.isEmpty {
                        NetworkService.shared.persistCurrentKey()
                    }
                    Coordinator.saveLegacyCryptoKey(key)
                    DispatchQueue.main.async {
                        if self.isDirectMessageKey(key) {
                            self.consoleLog("Swift: E2E ключ обновлён")
                        }
                        self.scheduleRefreshActiveConversationHistory(reason: "setKey")
                    }
                }

                case .refreshHistory: do {
                    let key = (dict["key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let peer = (dict["peer"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !key.isEmpty {
                        NetworkService.shared.currentKey = key
                        NetworkService.shared.persistCurrentKey()
                        Coordinator.saveLegacyCryptoKey(key)
                    }
                    let historyPage = (dict["historyPage"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !historyPage.isEmpty { self.setHistoryPageSession(historyPage) }
                    if !peer.isEmpty {
                        print("[ZALI][WEBVIEW] REFRESH_HISTORY peer=\(peer)")
                        self.noteHistoryLimit("dm:\(peer)", dict)
                        DispatchQueue.main.async {
                            self.scheduleReloadHistory(for: peer, reason: "refreshHistory")
                        }
                        return
                    }
                    print("[ZALI][WEBVIEW] REFRESH_HISTORY user=\(NetworkService.shared.currentUser)")
                    DispatchQueue.main.async {
                        self.scheduleRefreshActiveConversationHistory(reason: "refreshHistory")
                    }
                }

                case .networkConfig: do {
                    let apiBaseURL = dict["apiBaseUrl"] as? String
                    let wsBaseURL = dict["wsBaseUrl"] as? String
                    NetworkService.shared.configure(apiBaseURL: apiBaseURL, wsBaseURL: wsBaseURL)
                    DispatchQueue.main.async {
                        self.addLog(level: "SUCCESS", text: "Swift: Network config applied")
                    }
                }

                case .setMessageReaction: do {
                    let messageId = dict["messageId"] as? String ?? ""
                    let emoji = dict["emoji"] as? String ?? ""
                    NetworkService.shared.setMessageReaction(messageId: messageId, emoji: emoji) { success, payload in
                        DispatchQueue.main.async {
                            if success, let payload {
                                let safePayload = WebView.javascriptLiteral(payload)
                                self.receiveReactionUpdate(safePayload)
                            } else {
                                self.addLog(level: "ERROR", text: "Не удалось сохранить реакцию на сервере")
                            }
                        }
                    }
                }

                case .voiceEvent: do {
                    let payload = dict["payload"] as? [String: Any] ?? dict["event"] as? [String: Any] ?? dict
                    let voiceType = payload["type"] as? String ?? ""
                    // client_activity (игровой статус) и client_view (открытый чат,
                    // device_activity.js) повторяются раз в ~25 с по этому же каналу — в
                    // лог звонков и в журнал интерфейса они не пишутся.
                    let quiet = voiceType == "client_activity" || voiceType == "client_view"
                    if !quiet {
                        print("[VOICE][BRIDGE][OUT] type=\(voiceType) roomId=\(payload["roomId"] as? String ?? "") roomType=\(payload["roomType"] as? String ?? "") to=\(payload["to"] as? String ?? "") target=\(payload["target"] as? String ?? "")")
                    }
                    // Успех в журнал не пишется: keepalive комнаты и voice_state уходят раз в
                    // несколько секунд, и «Голосовое событие отправлено» было самой частой
                    // строкой zali-debug.log (~2400 за сутки). Пишется только сбой.
                    NetworkService.shared.sendVoiceEvent(payload) { success in
                        if quiet || success { return }
                        DispatchQueue.main.async {
                            self.logToWeb(level: "ERROR", text: "Не удалось отправить голосовое событие type=\(voiceType)")
                        }
                    }
                }
                
                // Для Windows (WebView2 не отдаёт console.*): здесь те же строки уже
                // пришли через consoleHook → zaliLog, второй раз не пишем.
                case .webLog: break
                case .setAppearance: do {
                    // Светлота окна за веб-темой: «светофоры», системные меню и фон
                    // под WebView (виден при ресайзе). Запоминаем для следующего запуска.
                    let light = (dict["appearance"] as? String) == "light"
                    // "#rrggbb" — длиннее не бывает; обрезка, чтобы в UserDefaults не лёг мусор.
                    let background = String((dict["background"] as? String ?? "").prefix(16))
                    WindowAppearance.persist(mode: light ? "light" : "dark", background: background)
                    DispatchQueue.main.async {
                        let color = WindowAppearance.color(fromHex: background)
                            ?? (light ? WindowAppearance.lightBackground : WindowAppearance.darkBackground)
                        WindowAppearance.apply(to: self.webView?.window, light: light, background: color)
                    }
                }

                case .showNotification: do {
                    let sender = (dict["sender"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let text = dict["text"] as? String ?? ""
                    let attachmentCount = (dict["attachmentCount"] as? NSNumber)?.intValue ?? 0
                    let serverId = dict["serverId"] as? String
                    let channelId = dict["channelId"] as? String
                    let silent = (dict["silent"] as? Bool) ?? false
                    let conversation = dict["conversation"] as? String
                    let unreadCount = (dict["count"] as? NSNumber)?.intValue ?? 1
                    NativeNotificationService.shared.showMessageNotification(
                        sender: sender,
                        text: text,
                        attachmentCount: attachmentCount,
                        serverId: serverId,
                        channelId: channelId,
                        silent: silent,
                        conversation: conversation,
                        unreadCount: unreadCount,
                        title: dict["title"] as? String
                    )
                    // Входящий звонок (notifyIncomingCall в voice_call.js): иконка в доке
                    // прыгает, пока приложение не активируют, — звонок не теряется за
                    // другими окнами, даже если уведомления выключены.
                    if (dict["attention"] as? Bool) == true {
                        DispatchQueue.main.async {
                            if !NSApp.isActive { NSApp.requestUserAttention(.criticalRequest) }
                        }
                    }
                }

                case .persistDeviceIdentity: do {
                    // JS signals that the device identity was created/changed. Re-export it to
                    // the shared per-user file so a Rust-shell (or a rebuild that wipes this
                    // WebView's localStorage) re-adopts the same device_id instead of minting a
                    // fresh one — the churn that orphaned key envelopes. Reuses the existing
                    // localStorage-reading exporter; the JS payload itself is not trusted/needed.
                    DispatchQueue.main.async {
                        self.exportDeviceIdentityToSharedFile()
                    }
                }

                case .addonRequest:
                    // Хранилище аддонов хаба (Services/AddonStore.swift): диск — в своей
                    // последовательной очереди, ответ — на главном потоке.
                    // События бэкенда аддона (строки stdout, выход) — в веб, bus `addon_event`.
                    AddonElevated.emit = { [weak self] payload in
                        let literal = WebView.javascriptLiteral(payload)
                        DispatchQueue.main.async { self?.sendBusEvent(.addonEvent, payload: literal) }
                    }
                    AddonStore.queue.async { [weak self] in
                        let response: [String: Any]
                        do {
                            response = ["requestId": requestId, "ok": true, "data": try AddonStore.handle(dict)]
                        } catch let failure as AddonStore.Failure {
                            response = ["requestId": requestId, "ok": false, "error": failure.message]
                        } catch {
                            response = ["requestId": requestId, "ok": false, "error": error.localizedDescription]
                        }
                        DispatchQueue.main.async { self?.sendNativeResponse(response) }
                    }

                case .gameDetectorConfig: do {
                    // Игровой статус (web/src/interface/game_activity.js): веб включает
                    // опрос процессов и присылает каталог игр. Ответа нет — результат
                    // приходит событием native_game_activity (см. onChange ниже).
                    let enabled = dict["enabled"] as? Bool ?? false
                    let games = dict["games"] as? [[String: Any]] ?? []
                    GameDetector.shared.configure(enabled: enabled, games: games)
                }

                case .autostartRequest:
                    // Windows-only («Запускать при входе в Windows», свёрнутым в трей — see
                    // apps/windows/src/native/autostart.rs). `autostart` is never advertised
                    // as a supported capability here, so JS never sends it on macOS. No-op
                    // kept only for switch exhaustiveness.
                    break

                case .setUnreadBadge:
                    // Кружок со счётчиком непрочитанного на значке в Dock — то же, что
                    // оверлей на панели задач в Windows (taskbar_badge.rs). Нужен в
                    // том числе режиму «в игре»: когда тост и сигнал придержаны,
                    // это единственное, что видно поверх игры.
                    let count = (dict["count"] as? NSNumber)?.intValue ?? 0
                    DispatchQueue.main.async {
                        NSApp.dockTile.badgeLabel = count > 0 ? (count > 99 ? "99+" : String(count)) : nil
                    }

                case .controlRequest:
                    // Карточка «Управление из терминала»: включить/выключить вход, новый
                    // токен (Services/ControlServer.swift). Токен создаёт и сверяет оболочка.
                    let requestId = dict["requestId"] as? String ?? ""
                    let op = (dict["op"] as? String ?? "status").trimmingCharacters(in: .whitespaces)
                    let status = ControlServer.shared.handle(op: op)
                    self.sendBusEvent(.nativeResponse, payload: WebView.javascriptLiteral([
                        "requestId": requestId,
                        "ok": true,
                        "data": status,
                    ]))

                case .mediaRequest:
                    // Нативный захват микрофона/камеры/экрана (Services/Media/MediaController.swift,
                    // .claude/skills/voice-calls/native-capture.md). Кадры идут не здесь, а
                    // WebSocket-мостом на 127.0.0.1; сюда — только управление.
                    MediaController.shared.handle(dict)

                case .startScreenCapture, .stopScreenCapture:
                    // Android-only (MediaProjection capture, see NativeBridge.kt /
                    // ScreenCaptureService.kt). macOS shares the screen through
                    // MEDIA_REQUEST (ScreenCaptureKit, Services/Media) instead. No-op
                    // kept only for switch exhaustiveness.
                    break

                case .galleryList, .galleryRequestAccess, .galleryCapture, .galleryOpenSettings:
                    // Android-only: галерея внутри приложения (MediaGallery.kt). Веб шлёт
                    // их только при возможности `mediaGallery`, которой здесь нет.
                    break

                case .downloadMessageAttachment: do {
                    self.downloadMessageAttachment(dict)
                }

                case .geoWatch:
                    // «Карта»: точки от CoreLocation → window.receiveNativeGeo (geo.js).
                    GeoLocationService.shared.emit = { [weak self] json in
                        DispatchQueue.main.async { self?.runJavaScript("window.receiveNativeGeo && window.receiveNativeGeo(\(json));") }
                    }
                    GeoLocationService.shared.sync(active: (dict["active"] as? Bool) ?? false, prompt: (dict["prompt"] as? Bool) ?? true)

                case .callState, .screenRotation, .clearNotifications, .stageAttachment:
                    // Android-only: сервис переднего плана на время звонка
                    // (OngoingCallService.kt), поворот экрана только для медиа на весь
                    // экран (MainActivity) и снятие уведомлений открытого чата
                    // (MessageNotifier.clearConversation), скачивание и отправка крупных
                    // вложений мимо data:-URL. Веб шлёт их только при возможностях
                    // `callService` / `screenRotation` / `clearNotifications` /
                    // `downloadMessageAttachment` / `stageAttachment`, которых здесь нет.
                    break

                case .mobileNavProgress:
                    // Android-only (see MainActivity.kt/NativeBridge.kt): syncs the
                    // mobile list<->chat push-nav progress into the native Compose
                    // bottom bar, which sits outside the WebView there and can't see
                    // interface.js's own transform. macOS has no such native bar —
                    // `mobileNav` is never advertised as a supported capability here,
                    // so interface.js never sends this. No-op kept only for switch
                    // exhaustiveness.
                    break

                case .minimizeWindow, .maximizeWindow, .closeWindow:
                    // Windows-only (native OS decorations are switched off there in
                    // favor of an in-app titlebar, see apps/windows/src/main.rs). This
                    // client keeps native decorations with the real traffic-light
                    // buttons via titlebarAppearsTransparent, so `windowControls` is
                    // never advertised as a supported capability here and JS never
                    // sends these. No-op kept only for switch exhaustiveness.
                    break
            }
            }
        }

        /// Origin pin for the app's own web UI.
        ///
        /// The whole native API — session token, conversation keys, filesystem
        /// writes, message sending — is reachable from JS as
        /// `window.webkit.messageHandlers.*`, and WebKit hands those handlers to
        /// *whatever* document occupies the frame, not only to the one that was
        /// loaded at startup. So a single navigation away from `http://localhost`
        /// (a link the auto-linker missed, a `location.href` from anything
        /// injected into the 21.5k-line shared UI, a redirect) would put a remote
        /// page in the main frame holding the full bridge. `isMainFrame` checks in
        /// `userContentController` do not help there — the attacker page *is* the
        /// main frame.
        ///
        /// Nothing in this app ever needs to navigate: the UI is a single
        /// `loadHTMLString` document that talks to the server over the native
        /// HTTP bridge. So the policy is a pin, not a filter — allow the initial
        /// load and same-document/about: URLs, hand http(s) to the real browser
        /// (same path `openExternalUrl` already uses), and cancel everything else.
        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if WebView.isAppOriginURL(url) {
                decisionHandler(.allow)
                return
            }
            let scheme = url.scheme?.lowercased() ?? ""
            if ["http", "https", "mailto", "tel"].contains(scheme) {
                print("[ZALI][WEBVIEW] navigation to external origin handed to the OS url=\(url.absoluteString)")
                NSWorkspace.shared.open(url)
            } else {
                print("[ZALI][WEBVIEW] navigation blocked url=\(url.absoluteString)")
            }
            decisionHandler(.cancel)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            print("[ZALI][WEBVIEW] didFinish currentUser=\(NetworkService.shared.currentUser) keySet=\(!NetworkService.shared.currentKey.isEmpty)")
            self.setLoading(false)
            // Свежий документ не знает, в фокусе ли приложение: window.__zaliNativeAppFocus
            // живёт в странице и стирается любой перезагрузкой вебвью, а события фокуса
            // придут только при следующем переключении приложений. До тех пор
            // isAppAttended() падает на document.hasFocus(), который внутри WKWebView
            // остаётся true у фонового приложения — и уведомление об открытом чате не
            // приходит вовсе. Android делает это в onPageFinished, Windows — опросом.
            (NSApp.delegate as? AppDelegate)?.syncWebAppFocus()
            // Was unconditionally true here too — page load finishing says nothing about
            // network state. See the SET_SESSION handler's comment for the full story.
            self.syncCryptoKeyFromWebUI(reason: "didFinish") { [weak self] in
                guard let self = self else { return }
                NetworkService.shared.fetchUsers { users in
                    let encodedUsers = WebView.javascriptLiteral(users)
                    DispatchQueue.main.async {
                        self.setUsers(encodedUsers)
                    }
                }
                NetworkService.shared.fetchContacts { contacts in
                    guard let contacts = contacts else { return }
                    let encodedContacts = WebView.javascriptLiteral(contacts)
                    DispatchQueue.main.async {
                        self.setContacts(encodedContacts)
                    }
                }
                self.refreshActiveConversationHistory(reason: "didFinish")
            }
        }

        func webView(
            _ webView: WKWebView,
            runOpenPanelWith parameters: WKOpenPanelParameters,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping ([URL]?) -> Void
        ) {
            let panel = NSOpenPanel()
            panel.allowsMultipleSelection = parameters.allowsMultipleSelection
            panel.canChooseDirectories = false
            panel.canChooseFiles = true
            panel.canCreateDirectories = false
            panel.resolvesAliases = true
            panel.prompt = "Выбрать"
            panel.message = "Выберите изображение для аватара"
            panel.begin { response in
                completionHandler(response == .OK ? panel.urls : nil)
            }
        }

        func webView(
            _ webView: WKWebView,
            requestMediaCapturePermissionFor origin: WKSecurityOrigin,
            initiatedByFrame frame: WKFrameInfo,
            type: WKMediaCaptureType,
            decisionHandler: @escaping (WKPermissionDecision) -> Void
        ) {
            let allowed = ["localhost", "127.0.0.1", "::1"]
            guard frame.isMainFrame,
                  allowed.contains(origin.host) else {
                decisionHandler(.deny)
                return
            }
            decisionHandler(.grant)
        }
    }
    
    func makeCoordinator() -> Coordinator { Coordinator() }

    /// The only origin allowed to occupy the WebView's frames. Must stay in
    /// sync with the `baseURL` passed to `loadHTMLString` in `makeNSView`.
    static func isAppOriginURL(_ url: URL) -> Bool {
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" || scheme == "blob" { return true }
        guard scheme == "http" else { return false }
        // Документ приложения — `loadHTMLString(baseURL: http://localhost)`: ровно этот
        // origin, без порта. Раньше годился любой `http://localhost:*` и 127.0.0.1, и
        // локальный сервер на другом порту получал бы мост целиком (аудит 2026-11-18).
        let host = url.host?.lowercased() ?? ""
        return host == "localhost" && (url.port == nil || url.port == 80)
    }

    /// pid процессов WebKit GPU и WebContent этого WKWebView (SPI, через responds(to:)).
    static func webKitHelperPIDs(_ webView: WKWebView) -> [pid_t] {
        typealias GetPID = @convention(c) (AnyObject, Selector) -> pid_t
        return ["_gpuProcessIdentifier", "_webProcessIdentifier"].compactMap { name in
            let selector = NSSelectorFromString(name)
            guard webView.responds(to: selector) else { return nil }
            let pid = unsafeBitCast(webView.method(for: selector), to: GetPID.self)(webView, selector)
            return pid > 0 ? pid : nil
        }
    }

    /// `-[WKPreferences _setICECandidateFilteringEnabled:NO]`, если сеттер есть.
    static func disableICECandidateFiltering(_ preferences: WKPreferences) {
        let selector = NSSelectorFromString("_setICECandidateFilteringEnabled:")
        guard preferences.responds(to: selector) else {
            print("[ZALI][WEBVIEW] _setICECandidateFilteringEnabled: unavailable")
            return
        }
        typealias SetBool = @convention(c) (AnyObject, Selector, Bool) -> Void
        let fn = unsafeBitCast(preferences.method(for: selector), to: SetBool.self)
        fn(preferences, selector, false)
    }

    private static func loadBridgeProtocolBootstrap() -> String {
        // НЕ через Bundle.module: его аксессор SwiftPM делает fatalError, если
        // ресурс-бандл не найден (0.2b106 падал на старте именно так — бандл не лёг в
        // Contents/Resources). Протокол уже вшит в HTML (Assets.swift), поэтому здесь
        // это best-effort: ищем бандл сами, а при неудаче отдаём пустой фолбэк.
        let bundleName = "ZaliMessenger_ZaliMessenger.bundle"
        let roots: [URL] = [Bundle.main.resourceURL, Bundle.main.bundleURL].compactMap { $0 }
        for root in roots {
            guard let bundle = Bundle(url: root.appendingPathComponent(bundleName)) else { continue }
            let urls = [
                bundle.url(forResource: "bridge_protocol", withExtension: "json", subdirectory: "Web"),
                bundle.url(forResource: "bridge_protocol", withExtension: "json"),
            ]
            for url in urls.compactMap({ $0 }) {
                if let raw = try? String(contentsOf: url, encoding: .utf8) {
                    let json = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !json.isEmpty {
                        return "window.__ZALI_BRIDGE_PROTOCOL__ = \(json);"
                    }
                }
            }
        }
        return "window.__ZALI_BRIDGE_PROTOCOL__ = {\"version\":1,\"messages\":{}};"
    }
    
    func makeWebView(coordinator: Coordinator) -> WKWebView {
        let config = WKWebViewConfiguration()
        // Без getUserMedia (микрофон/камера теперь из оболочки) WebKit прячет локальные
        // ICE-адреса за mDNS (`….local`) — прямые соединения в LAN ломаются. Приватный
        // сеттер, поэтому через responds(to:) (проверено 2026-11-12 на macOS 27).
        WebView.disableICECandidateFiltering(config.preferences)
        // Видео из сообщения (MediaPlayback.swift): адрес zali-media://media/<токен> с диапазонами.
        config.setURLSchemeHandler(MediaPlayback.shared, forURLScheme: MediaPlayback.scheme)
        // Нативный захват (Services/Media): мост кадров поднимается ДО user-скриптов —
        // его порт и токен уходят в window.__ZALI_MEDIA_BRIDGE.
        let media = MediaController.shared
        mediaLogSink = { line in Coordinator.appendDebugLog(line) }
        media.startBridge()
        media.emit = { [weak coordinator] json, done in
            DispatchQueue.main.async {
                guard let coordinator else { done?(); return }
                coordinator.sendBusEvent(.mediaEvent, payload: json, completion: done)
            }
        }
        config.userContentController.add(coordinator, name: "nativeApp")
        // Debug log capture: mirror every JS console.* call to a file on disk
        // (~/Library/Application Support/ZaliMessenger/zali-debug.log) so the whole
        // in-app journal is readable without copy-pasting from the UI.
        config.userContentController.add(coordinator, name: "zaliLog")
        let consoleHook = """
        (function(){
          if (window.__zaliConsoleHooked) return; window.__zaliConsoleHooked = true;
          // Buffered: a naive per-call postMessage() here was the dominant source of
          // UI-click latency on macOS — every console.log/trace() in the app (there
          // are hundreds along common paths like switchChat) took its own synchronous
          // hop across the WKWebView JS<->native bridge, contending with the main
          // thread that also has to paint. Batch lines and flush on a short timer
          // instead, so one click costs at most one bridge hop, not dozens.
          var buf = [];
          var flushTimer = null;
          var flush = function(){
            flushTimer = null;
            if (!buf.length) return;
            var payload = buf.join('\\n');
            buf = [];
            try { window.webkit.messageHandlers.zaliLog.postMessage(payload); } catch(e){}
          };
          var post = function(lvl, args){
            try {
              var parts = Array.prototype.map.call(args, function(a){
                try { return (typeof a === 'string') ? a : JSON.stringify(a); } catch(e){ return String(a); }
              });
              buf.push(lvl + ' ' + parts.join(' '));
              if (buf.length > 200) { flush(); return; }
              if (!flushTimer) flushTimer = setTimeout(flush, 200);
            } catch(e){}
          };
          window.addEventListener('pagehide', flush);
          ['log','info','warn','error'].forEach(function(k){
            var orig = console[k] ? console[k].bind(console) : function(){};
            console[k] = function(){ post(k.toUpperCase(), arguments); orig.apply(console, arguments); };
          });
        })();
        """
        config.userContentController.addUserScript(WKUserScript(source: consoleHook, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let bridgeProtocolBootstrap = WebView.loadBridgeProtocolBootstrap()
        config.userContentController.addUserScript(WKUserScript(source: bridgeProtocolBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        var nativeCapabilities: [String: Any] = [
            "sendMessage": true,
            "sessionSync": true,
            "networkConfig": true,
            "setKey": true,
            // Светлота окна за темой (SET_APPEARANCE, Services/WindowAppearance.swift).
            "appearance": true,
            "saveMessageCache": true,
            // Байты вложений кеша — отдельными файлами (ATTACHMENT_STORE, Services/AttachmentStore.swift).
            "attachmentStore": true,
            "downloadAttachment": true,
            // Крупные вложения по нажатию (DOWNLOAD_MESSAGE_ATTACHMENT, downloadMessageAttachment).
            "downloadMessageAttachment": true,
            // Видео из сообщения играет в приложении (режим play → zali-media://, MediaPlayback.swift).
            "playMessageAttachment": true,
            // «Скачивание файлов» в настройках: выбор папки и ответ о сохранении.
            "downloadFolder": true,
            "openExternalUrl": true,
            "serverHistory": true,
            // Догрузка старее окна переписки по прокрутке (LOAD_OLDER_HISTORY).
            "olderHistory": true,
            "avatarFetch": true,
            "tenor": true,
            "voice": true,
            "windowDrag": true,
            "apiRequest": true,
            "appUpdate": true,
            // Определение запущенной игры (Services/GameDetector.swift, GAME_DETECTOR_CONFIG).
            "gameActivity": true,
            // Счётчик непрочитанного на значке в Dock (SET_UNREAD_BADGE).
            "taskbarBadge": true,
            // Мост закрыт от вложенных фреймов: все user-скрипты forMainFrameOnly,
            // userContentController(didReceive:) отбрасывает !isMainFrame — веб
            // может запускать песочницу аддонов (web/src/interface/addons*.js).
            "addonFrames": true,
            // Хранилище аддонов на диске (ADDON_REQUEST, Services/AddonStore.swift).
            "addonStore": true,
            // Повышенные права аддонов (Services/AddonElevated.swift): системный
            // диалог при установке и каждом запуске.
            "addonFs": true,
            "addonLaunch": true,
            "addonProcess": true,
            // Управление из терминала по токену (Services/ControlServer.swift, CONTROL_REQUEST).
            "controlServer": true,
            // Геопозиция «Карты» от CoreLocation (GEO_WATCH, Services/GeoLocationService.swift).
            "nativeGeo": true,
        ]
        // nativeMic/nativeCamera/nativeScreen/nativeScreenAudio — только если мост кадров
        // поднялся; без флага веб идёт в getUserMedia/getDisplayMedia.
        for (key, value) in media.capabilities { nativeCapabilities[key] = value }
        if let mediaBootstrap = media.bridgeBootstrapScript {
            config.userContentController.addUserScript(WKUserScript(source: mediaBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        let nativeCapsBootstrap = "window.__ZALI_NATIVE_CAPS__ = \(WebView.javascriptLiteral(nativeCapabilities));"
        config.userContentController.addUserScript(WKUserScript(source: nativeCapsBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let appVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0"
        let versionBootstrap = "window.__ZALI_NATIVE_APP_VERSION = \(WebView.javascriptLiteral(appVersion)); window.__ZALI_NATIVE_PLATFORM = \(WebView.javascriptLiteral("macos"));"
        config.userContentController.addUserScript(WKUserScript(source: versionBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // Замер фреймтайма (web/src/modules/perf_probe.js): только при запуске
        // бинарника с ZALI_PERF_PROBE=1; значение — пауза перед замером, мс.
        if let probe = ProcessInfo.processInfo.environment["ZALI_PERF_PROBE"], !probe.isEmpty {
            // `startup` — замер самого запуска, а не установившегося режима.
            let probeBootstrap: String
            if probe == "startup" {
                probeBootstrap = "window.__ZALI_PERF_PROBE = { mode: 'startup', durationMs: 30000 };"
            } else {
                let settleMs = Int(probe).map { $0 > 1 ? $0 : 8000 } ?? 8000
                probeBootstrap = "window.__ZALI_PERF_PROBE = { settleMs: \(settleMs) };"
            }
            config.userContentController.addUserScript(WKUserScript(source: probeBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        // До 0.2b109 веб слал по SAVE_STYLE весь :root{} темы, а оболочка вставляла его
        // слоем поверх style.css на каждом запуске. Тему веб собирает сам из localStorage.
        UserDefaults.standard.removeObject(forKey: "custom_css")
        let inMemorySavedKey = NetworkService.shared.currentKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let savedKey = inMemorySavedKey.isEmpty ? Coordinator.loadLegacyCryptoKey().trimmingCharacters(in: .whitespacesAndNewlines) : inMemorySavedKey
        let bootstrap = "window.__ZALI_SAVED_KEY = \(WebView.javascriptLiteral(savedKey));"
        config.userContentController.addUserScript(WKUserScript(source: bootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let conversationKeysForBootstrap = NetworkService.shared.allConversationKeys
        let convKeysBootstrap = "window.__ZALI_CONVERSATION_KEYS = \(WebView.javascriptLiteral(conversationKeysForBootstrap));"
        config.userContentController.addUserScript(WKUserScript(source: convKeysBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // Stamps whose account the injected key map and device identity belong to.
        // Both are read from the LAST logged-in user's storage and then live for the
        // whole life of the document, while applySession only swaps the in-page
        // session — so signing in as someone else afterwards used to merge the
        // previous account's conversation keys into the new one's store and hand it
        // the previous account's device identity, private ECDH key included. The
        // shared UI now refuses injected material stamped for a different account
        // (injectedMaterialMatchesAccount() in web/src/interface/key_resolution.js).
        let injectedForUser = NetworkService.shared.currentUser.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !injectedForUser.isEmpty {
            let injectedForUserBootstrap = "window.__ZALI_INJECTED_FOR_USER = \(WebView.javascriptLiteral(injectedForUser));"
            config.userContentController.addUserScript(WKUserScript(source: injectedForUserBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }

        // Re-adopt the on-disk device identity so a WebView localStorage wipe doesn't mint a
        // fresh device_id and orphan the key envelopes addressed to the old one. Raw JSON is
        // already validated by loadSharedDeviceIdentity; JS only consumes it when it has no
        // identity of its own (loadDeviceIdentity's injected-fallback). Mirrors native.rs.
        if let identityRaw = Coordinator.loadSharedDeviceIdentity(for: NetworkService.shared.currentUser) {
            let identityBootstrap = "window.__ZALI_INJECTED_DEVICE_IDENTITY = \(identityRaw);"
            config.userContentController.addUserScript(WKUserScript(source: identityBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        let savedSession: [String: Any] = [
            "username": NetworkService.shared.currentUser,
            "token": UserDefaults.standard.string(forKey: "zali_session_token_v1") ?? "",
            "guest": (UserDefaults.standard.string(forKey: "zali_session_token_v1") ?? "").isEmpty
        ]
        let sessionBootstrap = "window.__ZALI_SAVED_SESSION = \(WebView.javascriptLiteral(savedSession));"
        config.userContentController.addUserScript(WKUserScript(source: sessionBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let pendingOutbox = NetworkService.shared.currentPendingOutboxJSON()
        let pendingBootstrap = "window.__ZALI_PENDING_OUTBOX = \(pendingOutbox.isEmpty ? "[]" : pendingOutbox);"
        config.userContentController.addUserScript(WKUserScript(source: pendingBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let messageCache = NetworkService.shared.currentMessageCacheJSON()
        // The parse is the validity gate (only a JSON object may reach the page as
        // source); the text that passed it is injected as is. Re-serialising the
        // parsed object gave back the same JSON at the cost of a second full pass
        // over a multi-megabyte archive on the main thread, at every launch.
        let messageCacheIsObject = (try? JSONSerialization.jsonObject(with: Data(messageCache.utf8), options: [])) is [String: Any]
        let messageCacheLiteral = messageCacheIsObject ? messageCache : #"{"chats":{},"serverChats":{}}"#
        let messageCacheBootstrap = "window.__ZALI_MESSAGE_CACHE = \(messageCacheLiteral);"
        config.userContentController.addUserScript(WKUserScript(source: messageCacheBootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        
        let webView = ZaliNativeWebView(frame: .zero, configuration: config)
        coordinator.webView = webView
        // Управление из терминала (Services/ControlServer.swift): включается в настройках.
        WebView.attachControlServer(to: webView)
        // Звук экрана исключает процессы WebKit этого окна (там играют голоса собеседников),
        // см. ScreenAudioTap в Services/Media/RenderTap.swift.
        if #available(macOS 14.2, *) {
            ScreenAudioTap.ownHelperPIDs = { [weak webView] in
                let read = { () -> [pid_t] in webView.map { WebView.webKitHelperPIDs($0) } ?? [] }
                return Thread.isMainThread ? read() : DispatchQueue.main.sync(execute: read)
            }
        }
        webView.navigationDelegate = coordinator
        webView.uiDelegate = coordinator
        webView.setValue(false, forKey: "drawsBackground")
        webView.allowsMagnification = false
        webView.configuration.allowsAirPlayForMediaPlayback = true
        if #available(macOS 10.12, *) {
            webView.configuration.mediaTypesRequiringUserActionForPlayback = []
        }
        webView.configuration.preferences.setValue(false, forKey: "javaScriptCanOpenWindowsAutomatically")
        
        webView.loadHTMLString(WebAssets.html, baseURL: URL(string: "http://localhost"))
        
        NetworkService.shared.onMessageReceived = { id, clientId, sender, receiver, text, call, attachments, serverId, channelId, timestamp in
            let safeServerId = WebView.javascriptLiteral(serverId as Any)
            let safeChannelId = WebView.javascriptLiteral(channelId as Any)
            let safeId = WebView.javascriptLiteral(id)
            let safeClientId = WebView.javascriptLiteral(clientId as Any)
            let safeSender = WebView.javascriptLiteral(sender)
            let safeReceiver = WebView.javascriptLiteral(receiver)
            let safeText = WebView.javascriptLiteral(text)
            let safeCall = WebView.javascriptLiteral(call ?? "")
            let safeAttachments = WebView.javascriptLiteral(attachments)
            let safeTimestamp = WebView.javascriptLiteral(timestamp ?? "")
            
            DispatchQueue.main.async {
                let payload = "{ id: \(safeId), clientId: \(safeClientId), sender: \(safeSender), receiver: \(safeReceiver), text: \(safeText), call: \(safeCall), attachments: \(safeAttachments), serverId: \(safeServerId), channelId: \(safeChannelId), timestamp: \(safeTimestamp) }"
                coordinator.receiveMessage(payload)
            }
        }
        NetworkService.shared.onMessageDecryptFailed = { _, sender, receiver, serverId, channelId in
            let payload: [String: Any] = [
                "force": true,
                "peer": sender == NetworkService.shared.currentUser ? receiver : sender,
                "serverId": serverId ?? "",
                "channelId": channelId ?? "",
            ]
            let safePayload = WebView.javascriptLiteral(payload)
            DispatchQueue.main.async {
                coordinator.sendBusEvent(.syncActiveConversation, payload: safePayload)
            }
        }
        NetworkService.shared.onReactionUpdated = { payload in
            let safePayload = WebView.javascriptLiteral(payload)
            DispatchQueue.main.async {
                coordinator.receiveReactionUpdate(safePayload)
            }
        }
        NetworkService.shared.onMessageDeleted = { payload in
            let safePayload = WebView.javascriptLiteral(payload)
            DispatchQueue.main.async {
                coordinator.receiveMessageDeleted(safePayload)
            }
        }
        NetworkService.shared.onMessageEdited = { payload in
            // The stale entry must go before the JS side asks for history again,
            // otherwise renderHistoryRecord answers that request from the cache and
            // hands back the pre-edit text.
            if let editedId = (payload["messageId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !editedId.isEmpty {
                DispatchQueue.main.async {
                    coordinator.forgetDecryptedMessage(editedId)
                }
            }
            let safePayload = WebView.javascriptLiteral(payload)
            DispatchQueue.main.async {
                coordinator.receiveMessageEdited(safePayload)
            }
        }
        NetworkService.shared.onAvatarChanged = { username, deleted in
            DispatchQueue.main.async {
                if deleted {
                    coordinator.avatarDeleted(username)
                } else {
                    coordinator.avatarUpdated(username)
                }
            }
        }
        NetworkService.shared.onVoiceEvent = { payload in
            let safePayload = WebView.javascriptLiteral(payload)
            DispatchQueue.main.async {
                coordinator.receiveVoiceEvent(safePayload)
            }
        }
        NetworkService.shared.onKeyEnvelopeAvailable = {
            DispatchQueue.main.async {
                coordinator.scheduleRefreshAfterKey()
            }
        }
        NetworkService.shared.onDeviceApproved = {
            DispatchQueue.main.async {
                coordinator.retryPublishKeys()
            }
        }
        NetworkService.shared.onKeyRepublishRequest = { payload in
            DispatchQueue.main.async {
                coordinator.keyRepublishRequest(payload)
            }
        }
        NetworkService.shared.onRealtimeEvent = { payload in
            DispatchQueue.main.async {
                coordinator.receiveRealtimeEvent(payload)
            }
        }
        // Найденная игра отдаётся вебу тем же проходом, что кадры сервера: решает, что с
        // ней делать (включено ли, ручной статус, отправка), только game_activity.js.
        GameDetector.shared.onChange = { detection in
            var event: [String: Any] = ["type": "native_game_activity"]
            if let detection {
                var activity: [String: Any] = [
                    "name": detection.name,
                    "id": detection.id,
                    "source": detection.source,
                ]
                if let startedAt = detection.startedAt {
                    activity["startedAt"] = Int64(startedAt.timeIntervalSince1970 * 1000)
                }
                event["activity"] = activity
            }
            coordinator.receiveRealtimeEvent(event)
        }
        NetworkService.shared.onWebSocketConnected = {
            coordinator.setConnectionStatus(true)
            coordinator.refreshActiveConversationHistory(reason: "wsReconnect")
        }
        NetworkService.shared.onWebSocketDisconnected = {
            coordinator.setConnectionStatus(false)
        }
        NetworkService.shared.start()
        
        return webView
    }

    static func javascriptLiteral(_ value: Any) -> String {
        if let string = value as? String,
           let data = try? JSONEncoder().encode(string),
           let json = String(data: data, encoding: .utf8) {
            return json
        }

        guard let json = zaliJSONString(value) else {
            return "null"
        }
        return json
    }
    
}
