import AppKit
import Foundation
import Network

/// Держит KVO-наблюдение прогресса, пока задача не завершилась (completion обнуляет его).
final class TransferProgressToken {
    var observation: NSKeyValueObservation?
}

/// Ход передачи по `task.progress` (URLSession ведёт его сам). Шаг — целый процент; без известного
/// размера (`totalUnitCount` ≤ 0) отчётов нет.
func observeTransferProgress(of task: URLSessionTask, report: ((Int64, Int64) -> Void)?) -> NSKeyValueObservation? {
    guard let report else { return nil }
    var lastPercent = -1
    return task.progress.observe(\.fractionCompleted, options: [.new]) { progress, _ in
        let total = progress.totalUnitCount
        guard total > 0 else { return }
        let percent = Int(progress.fractionCompleted * 100)
        guard percent != lastPercent else { return }
        lastPercent = percent
        report(progress.completedUnitCount, total)
    }
}

class NetworkService: NSObject, URLSessionWebSocketDelegate {
    static let shared = NetworkService()
    
    private let connectionQueue = DispatchQueue(label: "zali.network.websocket")
    /// Таймер прогрева HTTP-пула — см. scheduleApiWarmup.
    private var warmupWorkItem: DispatchWorkItem?
    /// Смена сети и пробуждение — см. startNetworkWatch.
    private var pathMonitor: NWPathMonitor?
    private var lastPathSignature: String?
    private var wakeObserver: NSObjectProtocol?
    private var lastKickAt: Date?
    private let configQueue = DispatchQueue(label: "zali.network.config")
    /// Кодирование и запись кэша сообщений — отдельная очередь, не connectionQueue:
    /// архив с вложениями весит десятки мегабайт, и пока он кодировался и писался,
    /// очередь сокета стояла (приём сообщений, реконнект, heartbeat).
    private let messageCacheIOQueue = DispatchQueue(label: "zali.messagecache.io", qos: .utility)
    /// Последнее записанное содержимое — только на messageCacheIOQueue.
    private var lastWrittenMessageCache: (key: String, json: String)?
    private let apiBaseURLStorageKey = "zali_network_api_base_url"
    private let wsBaseURLStorageKey = "zali_network_ws_base_url"
    private let cryptoKeyStorageKey = "zali_crypto_key_v2"
    private let sessionUsernameStorageKey = "zali_session_username_v1"
    private let sessionTokenStorageKey = "zali_session_token_v1"
    private let deviceIdStorageKey = "zali_device_id_v1"
    private let pendingOutboxBaseKey = "zali_pending_outbox_v1"
    private let messageCacheBaseKey = "zali_message_cache_v1"
    private let conversationKeysBaseKey = "zali_conversation_keys_v1"

    // Per-account UserDefaults keys. Previously these were bare constants shared by
    // every account ever logged into on this Mac — switching accounts silently kept
    // the PREVIOUS account's chat history, pending outbox, and E2E conversation keys
    // in memory and re-injected them into the new account's WebView bootstrap via
    // currentMessageCacheJSON()/currentPendingOutboxJSON() below. Confirmed live: a
    // brand-new account's own localStorage ended up with byte-for-byte the same
    // message cache as a different, previously-active account. Scoping by username
    // here (and reloading on setSession, see below) is the actual fix; unlike the
    // JS-side per-account keys this deliberately has NO legacy-unsuffixed-key
    // migration fallback, since that exact pattern was what caused the JS-side
    // instance of this same bug (see interface.js's loadStoredMessageCache et al.).
    private var pendingOutboxStorageKey: String {
        currentUsername.isEmpty ? pendingOutboxBaseKey : "\(pendingOutboxBaseKey)_\(currentUsername)"
    }
    private var messageCacheStorageKey: String {
        currentUsername.isEmpty ? messageCacheBaseKey : "\(messageCacheBaseKey)_\(currentUsername)"
    }
    private var conversationKeysStorageKey: String {
        currentUsername.isEmpty ? conversationKeysBaseKey : "\(conversationKeysBaseKey)_\(currentUsername)"
    }


    private var webSocketTask: URLSessionWebSocketTask?
    // Separate session for WebSocket (needs delegate); shared session for HTTP requests
    private var wsSession: URLSession?
    private let httpSession: URLSession
    /// Отправка сообщений — своя сессия, см. `uploadMessage`.
    private let uploadSession: URLSession
    private let apiSession: URLSession
    private var configuredServerURL: String?
    private var configuredWSBaseURL: String?
    private var authToken: String?
    private var currentUsername: String = ""
    private var currentDeviceId: String = ""
    private var connectionGeneration: Int = 0
    private var reconnectAttempt: Int = 0
    /// Сокет, прожившийся меньше `stableAfter`, не сбрасывает бэкофф: путь, принимающий
    /// апгрейд и тут же рвущий (мобильная сеть, провайдер, прокси), иначе крутил бы
    /// реконнект с первой же паузой бесконечно. Токен гасит отложенный сброс при обрыве.
    private static let stableAfter: TimeInterval = 15
    private var reconnectStableToken: Int = 0
    private var voiceReconnectStableToken: Int = 0
    private var reconnectWorkItem: DispatchWorkItem?
    private var heartbeatWorkItem: DispatchWorkItem?
    /// Deadline for the message socket's in-flight ping — see scheduleHeartbeat.
    private var pingTimeoutWorkItem: DispatchWorkItem?
    private var receiveLoopTask: Task<Void, Never>?
    private var pendingOutboxJSON: String = "[]"
    private var messageCacheJSON: String = #"{"chats":{},"serverChats":{}}"# {
        didSet { messageCacheGeneration &+= 1 }
    }
    /// Растёт при каждой замене messageCacheJSON — по нему cachedHistoryMessage
    /// понимает, что индекс устарел, не сравнивая мегабайтные строки.
    private var messageCacheGeneration = 0
    private let historyReuseLock = NSLock()
    private var historyReuseGeneration = -1
    private var historyReuseBuiltAt: TimeInterval = 0
    private var historyReuseIndex: [String: [String: Any]] = [:]

    // Voice signaling runs on its own dedicated WebSocket, independent of the
    // message socket's connection health — mirrors Windows' VoiceBridge/run_voice_transport.
    private var voiceWebSocketTask: URLSessionWebSocketTask?
    private var voiceSession: URLSession?
    private var voiceConnectionGeneration: Int = 0
    private var voiceReconnectAttempt: Int = 0
    private var voiceReconnectWorkItem: DispatchWorkItem?
    private var voiceHeartbeatWorkItem: DispatchWorkItem?
    /// Deadline for the in-flight ping — see scheduleVoiceHeartbeat.
    private var voicePingTimeoutWorkItem: DispatchWorkItem?
    private var voiceReceiveLoopTask: Task<Void, Never>?
    private var voicePendingQueue: [(payload: [String: Any], completion: ((Bool) -> Void)?)] = []

    private func apiURL(_ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.hasPrefix("/") ? String(trimmed.dropFirst()) : trimmed
        return "\(serverURL)/api/\(normalized)"
    }
    
    private func trace(_ message: String) {
        print("[ZALI][NET] \(message)")
    }
    
    // Callback to notify UI when a message is successfully received and unpacked
    /// `timestamp` — время сервера из кадра доставки (RFC 3339). Без него веб ставил
    /// сообщению момент, когда оно дошло до страницы, — «время отправки = время получения».
    var onMessageReceived: ((_ id: String, _ clientId: String?, _ sender: String, _ receiver: String, _ text: String, _ call: String?, _ attachments: [[String: Any]], _ serverId: String?, _ channelId: String?, _ timestamp: String?) -> Void)?
    var onMessageDecryptFailed: ((_ id: String, _ sender: String, _ receiver: String, _ serverId: String?, _ channelId: String?) -> Void)?
    var onReactionUpdated: ((_ payload: [String: Any]) -> Void)?
    var onMessageDeleted: ((_ payload: [String: Any]) -> Void)?
    var onMessageEdited: ((_ payload: [String: Any]) -> Void)?
    var onAvatarChanged: ((_ username: String, _ deleted: Bool) -> Void)?
    var onVoiceEvent: ((_ payload: [String: Any]) -> Void)?
    var onKeyEnvelopeAvailable: (() -> Void)?
    var onDeviceApproved: (() -> Void)?
    var onKeyRepublishRequest: ((_ payload: [String: Any]) -> Void)?
    /// Общий проброс: любой типизированный WS-кадр, который этот слой не
    /// разобрал сам. Существует, чтобы новый тип события с сервера не требовал
    /// правки в каждой из трёх нативных оболочек — разбор целиком в JS
    /// (dispatchRealtimeEvent в web/src/interface/state_sync.js).
    var onRealtimeEvent: ((_ payload: [String: Any]) -> Void)?
    var onWebSocketConnected: (() -> Void)?
    var onWebSocketDisconnected: (() -> Void)?
    var currentKey: String = ""
    var allConversationKeys: [String: String] = [:]

    override init() {
        let httpConfig = URLSessionConfiguration.default
        httpConfig.timeoutIntervalForRequest = 60
        httpConfig.timeoutIntervalForResource = 300
        // Same reason apiSession raises this (see below), for the session that carries
        // message-archive and avatar downloads. Opening a conversation renders its whole
        // history, and renderHistoryRecords used to start one download per record at
        // once; on the system default of 6 connections/host the overflow sat queued,
        // burned its timeout without ever being sent, and each one of those rendered as
        // "⚠️ Не удалось загрузить сообщение" next to the few that got a slot.
        // renderHistoryRecords now also bounds its own fan-out — both halves are needed:
        // this cap alone would still let a big enough history outrun the pool.
        httpConfig.httpMaximumConnectionsPerHost = 8
        httpSession = URLSession(configuration: httpConfig)

        // Отправка сообщений — отдельно от загрузок: открытие переписки ставит в
        // httpSession пачку скачиваний, и отправка ждала своей очереди за ними.
        let uploadConfig = URLSessionConfiguration.default
        uploadConfig.timeoutIntervalForRequest = 60
        uploadConfig.timeoutIntervalForResource = 300
        uploadConfig.httpMaximumConnectionsPerHost = 4
        uploadConfig.waitsForConnectivity = false
        uploadSession = URLSession(configuration: uploadConfig)

        let apiConfig = URLSessionConfiguration.default
        apiConfig.timeoutIntervalForRequest = 12
        apiConfig.timeoutIntervalForResource = 15
        apiConfig.waitsForConnectivity = false
        // postAuthSetup fires 8-10+ concurrent apiFetch calls (contacts, users, servers,
        // device trust, vault, key envelopes, republish, history reload) all sharing this
        // one session. The system default (6 connections/host on Apple platforms) meant
        // the overflow just queued for a free slot and blew its 12s timeout before ever
        // sending — a burst of simultaneous "request timed out" across every endpoint at
        // once, not any single slow request.
        apiConfig.httpMaximumConnectionsPerHost = 16
        apiSession = URLSession(configuration: apiConfig)

        super.init()
        let storedKey = WebView.Coordinator.loadLegacyCryptoKey().trimmingCharacters(in: .whitespacesAndNewlines)
        if !storedKey.isEmpty {
            currentKey = storedKey
        } else {
            // One-time migration: an earlier version of this app stored the crypto key in
            // UserDefaults, then a later version moved it into Keychain (since replaced by
            // a plain file — see loadLegacyCryptoKey). Move any UserDefaults leftover into
            // the current storage and stop reading/writing UserDefaults for it.
            let legacyKey = (UserDefaults.standard.string(forKey: cryptoKeyStorageKey) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !legacyKey.isEmpty {
                WebView.Coordinator.saveLegacyCryptoKey(legacyKey)
            }
            currentKey = legacyKey
        }
        UserDefaults.standard.removeObject(forKey: cryptoKeyStorageKey)
        currentUsername = (UserDefaults.standard.string(forKey: sessionUsernameStorageKey) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if let storedToken = UserDefaults.standard.string(forKey: sessionTokenStorageKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !storedToken.isEmpty {
            authToken = storedToken
        } else {
            authToken = nil
        }
        currentDeviceId = (UserDefaults.standard.string(forKey: deviceIdStorageKey) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        pendingOutboxJSON = (UserDefaults.standard.string(forKey: pendingOutboxStorageKey) ?? "[]").trimmingCharacters(in: .whitespacesAndNewlines)
        if pendingOutboxJSON.isEmpty {
            pendingOutboxJSON = "[]"
        }
        messageCacheJSON = loadMessageCache(storageKey: messageCacheStorageKey)
        scheduleMessageCachePayloadMigration(storageKey: messageCacheStorageKey)
        if let storedKeysJSON = UserDefaults.standard.string(forKey: conversationKeysStorageKey),
           let data = storedKeysJSON.data(using: .utf8),
           let decoded = try? JSONDecoder().decode([String: String].self, from: data) {
            allConversationKeys = decoded
        }
        trace("init user=\(currentUsername) hasToken=\(authToken != nil) keySet=\(!currentKey.isEmpty) pendingBytes=\(pendingOutboxJSON.count)")
        startNetworkWatch()
    }

    /// Drops every persisted per-account artifact of the pre-reset server: session,
    /// crypto key, device id, pending outbox, message cache and conversation keys —
    /// for ALL accounts ever used on this Mac, not just the current one, since the
    /// per-account keys are suffixed with the username (see the storage keys above)
    /// and a stale account would otherwise keep its cache waiting for a re-login that
    /// the wiped server can no longer honour. Network configuration is deliberately
    /// untouched. Called from the CLEAR_LOCAL_DATA bridge message.
    func clearAllLocalData() {
        let defaults = UserDefaults.standard
        let prefixes = [
            cryptoKeyStorageKey,
            sessionUsernameStorageKey,
            sessionTokenStorageKey,
            deviceIdStorageKey,
            pendingOutboxBaseKey,
            messageCacheBaseKey,
            conversationKeysBaseKey,
        ]
        for (key, _) in defaults.dictionaryRepresentation() {
            if prefixes.contains(where: { key == $0 || key.hasPrefix("\($0)_") }) {
                defaults.removeObject(forKey: key)
            }
        }
        messageCacheIOQueue.async { [weak self] in
            self?.lastWrittenMessageCache = nil
            if let dir = Self.messageCacheDirectory {
                try? FileManager.default.removeItem(at: dir)
            }
            AttachmentStore.shared.forgetAll()
        }
        authToken = nil
        currentUsername = ""
        currentDeviceId = ""
        currentKey = ""
        allConversationKeys = [:]
        pendingOutboxJSON = "[]"
        messageCacheJSON = #"{"chats":{},"serverChats":{}}"#
        trace("clearAllLocalData done")
    }

    func persistCurrentKey() {
        let key = currentKey
        connectionQueue.async {
            WebView.Coordinator.saveLegacyCryptoKey(key)
        }
    }

    func persistConversationKeys() {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            guard let data = try? JSONEncoder().encode(self.allConversationKeys),
                  let json = String(data: data, encoding: .utf8) else { return }
            UserDefaults.standard.set(json, forKey: self.conversationKeysStorageKey)
        }
    }

    var currentUser: String {
        currentUsername
    }

    private var serverURL: String {
        if let configured = configQueue.sync(execute: { configuredServerURL }), !configured.isEmpty {
            return configured
        }
        if let stored = normalizedBaseURL(UserDefaults.standard.string(forKey: apiBaseURLStorageKey)) {
            return stored
        }
        let env = ProcessInfo.processInfo.environment
        if let value = normalizedBaseURL(env["ZALI_API_BASE_URL"]) {
            return value
        }
        return "https://msgs.zalikus.org"
    }

    private var wsBaseURL: String {
        if let configured = configQueue.sync(execute: { configuredWSBaseURL }), !configured.isEmpty {
            return configured
        }
        if let apiBaseURL = configQueue.sync(execute: { configuredServerURL }), !apiBaseURL.isEmpty {
            if apiBaseURL.hasPrefix("https://") {
                return apiBaseURL.replacingOccurrences(of: "https://", with: "wss://") + "/ws"
            }
            if apiBaseURL.hasPrefix("http://") {
                return apiBaseURL.replacingOccurrences(of: "http://", with: "ws://") + "/ws"
            }
        }
        if let stored = normalizedWebSocketURL(UserDefaults.standard.string(forKey: wsBaseURLStorageKey)) {
            return stored
        }
        let env = ProcessInfo.processInfo.environment
        if let value = normalizedWebSocketURL(env["ZALI_WS_BASE_URL"]) {
            return value
        }
        if let apiBaseURL = normalizedBaseURL(env["ZALI_API_BASE_URL"]) {
            if apiBaseURL.hasPrefix("https://") {
                return apiBaseURL.replacingOccurrences(of: "https://", with: "wss://") + "/ws"
            }
            if apiBaseURL.hasPrefix("http://") {
                return apiBaseURL.replacingOccurrences(of: "http://", with: "ws://") + "/ws"
            }
        }
        return "wss://msgs.zalikus.org/ws"
    }

    private func normalizedBaseURL(_ value: String?) -> String? {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return nil }
        return trimmed.replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
    }

    private func normalizedWebSocketURL(_ value: String?) -> String? {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return nil }
        return trimmed.replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
    }

    func currentPendingOutboxJSON() -> String {
        connectionQueue.sync {
            pendingOutboxJSON
        }
    }

    func savePendingOutboxJSON(_ value: String) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            self.pendingOutboxJSON = trimmed.isEmpty ? "[]" : trimmed
            UserDefaults.standard.set(self.pendingOutboxJSON, forKey: self.pendingOutboxStorageKey)
            self.trace("pendingOutbox saved bytes=\(self.pendingOutboxJSON.count)")
        }
    }

    func currentMessageCacheJSON() -> String {
        connectionQueue.sync {
            messageCacheJSON
        }
    }

    /// Сообщение истории, которое веб-слой уже держит расшифрованным в своём кэше
    /// сообщений (тот же messageCacheJSON, что подкладывается в WebView при запуске),
    /// — чтобы не скачивать и не расшифровывать его заново. Без этого каждый запуск
    /// заново расшифровывал всю загружаемую историю: два PBKDF2 на 210 000 итераций
    /// на сообщение, ~230 мс CPU; 222 сообщения — ~50 с процессора и ~14 с до
    /// появления чата (sample + perf_probe, 2026-10-22).
    ///
    /// Годится только запись, расшифрованная из ТОГО ЖЕ архива: поле `archive`
    /// ставит WebView.renderHistoryRecord, а правка сообщения пишет на сервере новый
    /// файл под новым именем — отредактированное сообщение расшифруется заново.
    /// Вложения обязаны быть с данными — в записи или в хранилище вложений
    /// (AttachmentStore): иначе веб-слою нечем было бы их показать.
    /// Своё отправленное сообщение (тот же clientId) веб-слой при загрузке истории
    /// сопоставляет по clientId и содержимое ответа не берёт (state_sync.js,
    /// finalizePendingMessage) — его расшифровка была чистой потерей.
    ///
    /// Зовётся из фоновых задач: первый вызов после изменения кэша разбирает JSON.
    func cachedHistoryMessage(id: String, archive: String, clientId: String, sender: String) -> [String: Any]? {
        guard !id.isEmpty else { return nil }
        let (json, generation, storageKey) = connectionQueue.sync { (messageCacheJSON, messageCacheGeneration, messageCacheStorageKey) }
        let me = currentUser
        historyReuseLock.lock()
        defer { historyReuseLock.unlock() }
        let now = Date().timeIntervalSince1970
        // Пока история грузится, веб-слой пересохраняет кэш часто; нужные здесь
        // записи — из прошлых запусков и от этого не меняются, так что индекс
        // перестраивается не чаще раза в 5 с.
        if historyReuseGeneration < 0 || (generation != historyReuseGeneration && now - historyReuseBuiltAt > 5) {
            historyReuseIndex = Self.buildHistoryReuseIndex(json)
            historyReuseGeneration = generation
            historyReuseBuiltAt = now
        }
        guard let cached = historyReuseIndex[id] else { return nil }
        let cachedClientId = (cached["clientId"] as? String) ?? (cached["client_id"] as? String) ?? ""
        if !clientId.isEmpty, cachedClientId == clientId, !me.isEmpty, sender == me {
            return cached
        }
        guard !archive.isEmpty, (cached["archive"] as? String) == archive, cached["text"] is String else { return nil }
        let attachments = (cached["attachments"] as? [[String: Any]]) ?? []
        for (index, attachment) in attachments.enumerated() {
            if let dataUrl = attachment["dataUrl"] as? String, !dataUrl.isEmpty { continue }
            // Байты — в хранилище вложений (AttachmentStore), кеш их больше не держит:
            // веб-слой досыпает их сам и при слиянии истории своих не стирает.
            let name = (attachment["name"] as? String) ?? ""
            guard AttachmentStore.shared.has(storageKey: storageKey, key: "\(id)#\(index)#\(name)") else { return nil }
        }
        return cached
    }

    private static func buildHistoryReuseIndex(_ json: String) -> [String: [String: Any]] {
        guard let data = json.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        var index: [String: [String: Any]] = [:]
        for storeKey in ["chats", "serverChats"] {
            guard let store = root[storeKey] as? [String: Any] else { continue }
            for value in store.values {
                guard let messages = value as? [[String: Any]] else { continue }
                for message in messages {
                    guard let id = (message["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                          !id.isEmpty else { continue }
                    let hasArchive = !((message["archive"] as? String) ?? "").isEmpty
                    let hasClientId = !(((message["clientId"] as? String) ?? (message["client_id"] as? String)) ?? "").isEmpty
                    if hasArchive || hasClientId { index[id] = message }
                }
            }
        }
        return index
    }

    func saveMessageCacheJSON(_ value: String) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            let storageKey = self.messageCacheStorageKey
            self.messageCacheIOQueue.async { [weak self] in
                self?.writeMessageCache(value, storageKey: storageKey)
            }
        }
    }

    /// Same as `saveMessageCacheJSON`, but the JSON encoding itself also happens on
    /// `connectionQueue`. The caller is the WKScriptMessageHandler bridge, which runs on
    /// the main thread: serializing the whole message cache there stalled the UI for as
    /// long as the encode took, once per save, and the save fires after bursts of
    /// received messages — exactly when the UI is busiest.
    func saveMessageCacheObject(_ object: Any) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            // Аккаунт фиксируется здесь, где его меняет setSession, а тяжёлая работа
            // уходит на messageCacheIOQueue.
            let storageKey = self.messageCacheStorageKey
            self.messageCacheIOQueue.async { [weak self] in
                // An object that does not encode is not an empty cache: writing the
                // empty placeholder here used to wipe the stored history outright.
                guard let json = zaliJSONString(object) else {
                    self?.trace("messageCache save skipped: payload is not JSON-encodable")
                    return
                }
                self?.writeMessageCache(json, storageKey: storageKey)
            }
        }
    }

    private static let emptyMessageCacheJSON = #"{"chats":{},"serverChats":{}}"#

    /// Больше этого файл кеша на старте не читается (см. loadMessageCache): текстовый
    /// кеш без байтов вложений до такого размера не дорастает.
    private static let messageCacheInlineLimit: Int64 = 16 * 1024 * 1024

    /// Переносит байты вложений из файла кеша в AttachmentStore и оставляет в файле
    /// текст. На messageCacheIOQueue — раньше любой записи кеша страницей и раньше её
    /// запроса списка вложений. Файл без байтов проверяется поиском подстроки, без разбора.
    private func scheduleMessageCachePayloadMigration(storageKey: String) {
        messageCacheIOQueue.async { [weak self] in
            guard let self, let url = Self.messageCacheFileURL(storageKey: storageKey),
                  let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return }
            let startedAt = Date()
            guard let result = AttachmentStore.shared.extractPayloads(fromCacheData: data, storageKey: storageKey) else { return }
            do {
                try Data(result.lite.utf8).write(to: url, options: .atomic)
                self.lastWrittenMessageCache = (storageKey, result.lite)
            } catch {
                self.trace("messageCache payload migration write failed error=\(error.localizedDescription)")
                return
            }
            let ms = Int(Date().timeIntervalSince(startedAt) * 1000)
            self.trace("messageCache payloads moved=\(result.moved) dropped=\(result.dropped) before=\(data.count) after=\(result.lite.utf8.count) ms=\(ms)")
            self.connectionQueue.async { [weak self] in
                guard let self, self.messageCacheStorageKey == storageKey else { return }
                self.messageCacheJSON = result.lite
            }
        }
    }

    /// ATTACHMENT_STORE из веб-слоя: аккаунт фиксируется на connectionQueue (его меняет
    /// setSession), диск — на messageCacheIOQueue, в порядке прихода запросов.
    func withAttachmentStore(_ work: @escaping (AttachmentStore, String) -> Void) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            let storageKey = self.messageCacheStorageKey
            self.messageCacheIOQueue.async { work(AttachmentStore.shared, storageKey) }
        }
    }

    /// Каталог кэша сообщений: по файлу на аккаунт, в той же папке Application
    /// Support, что и остальные файлы приложения (WebView.Coordinator.sharedAppSupportDir).
    ///
    /// Раньше архив лежал в UserDefaults. Архив с вложениями — это десятки мегабайт
    /// base64 (на живой машине plist домена вырос до 26 МБ), а UserDefaults держит
    /// весь домен в памяти процесса и cfprefsd и переписывает plist целиком на каждое
    /// изменение: каждое сохранение кэша после пачки сообщений было записью 26 МБ на
    /// диск, и весь этот объём читался при каждом запуске, даже чтобы узнать адрес
    /// сервера. Файл пишется только сам и только когда изменился.
    private static let messageCacheDirectory: URL? = {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        return base
            .appendingPathComponent("ZaliMessenger", isDirectory: true)
            .appendingPathComponent("MessageCache", isDirectory: true)
    }()

    private static func messageCacheFileURL(storageKey: String) -> URL? {
        let safeName = storageKey.map { ch -> Character in
            ch.isLetter || ch.isNumber || ch == "_" || ch == "-" || ch == "." ? ch : "_"
        }
        return messageCacheDirectory?.appendingPathComponent(String(safeName) + ".json")
    }

    /// Только на messageCacheIOQueue.
    private func writeMessageCache(_ json: String, storageKey: String) {
        let trimmed = json.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.isEmpty ? Self.emptyMessageCacheJSON : trimmed
        // Redundant saves (state churn that normalises back to the same shape) would
        // otherwise re-write the file with byte-identical content every time.
        if let last = lastWrittenMessageCache, last.key == storageKey, last.json == normalized { return }
        guard let url = Self.messageCacheFileURL(storageKey: storageKey) else { return }
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(normalized.utf8).write(to: url, options: .atomic)
            lastWrittenMessageCache = (storageKey, normalized)
            trace("messageCache saved bytes=\(normalized.utf8.count)")
        } catch {
            trace("messageCache save failed error=\(error.localizedDescription)")
        }
        connectionQueue.async { [weak self] in
            guard let self, self.messageCacheStorageKey == storageKey else { return }
            self.messageCacheJSON = normalized
        }
    }

    /// Кэш аккаунта: файл, а если его ещё нет — прежняя копия из UserDefaults,
    /// которая тут же переносится в файл и удаляется из UserDefaults. Идёт через
    /// messageCacheIOQueue синхронно, чтобы не прочитать файл раньше ещё не
    /// дописанного сохранения (быстрое переключение аккаунтов туда-обратно).
    private func loadMessageCache(storageKey: String) -> String {
        messageCacheIOQueue.sync {
            // Кеш прежних версий держал байты вложений внутри и дорастал до сотен МБ
            // (221 МБ на живой машине). Такой файл здесь не читается — этот вызов идёт
            // на старте синхронно, а текст из него всё равно вставлялся бы в страницу
            // целиком. Байты перенесёт scheduleMessageCachePayloadMigration (та же
            // очередь, сразу следом), текст придёт в messageCacheJSON оттуда же. Страница
            // тем временем берёт свою копию из localStorage.
            if let url = Self.messageCacheFileURL(storageKey: storageKey),
               let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber,
               size.int64Value > Self.messageCacheInlineLimit {
                trace("messageCache deferred to migration bytes=\(size.int64Value)")
                return Self.emptyMessageCacheJSON
            }
            if let url = Self.messageCacheFileURL(storageKey: storageKey),
               let data = try? Data(contentsOf: url),
               let text = String(data: data, encoding: .utf8) {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    lastWrittenMessageCache = (storageKey, trimmed)
                    return trimmed
                }
            }
            let legacy = (UserDefaults.standard.string(forKey: storageKey) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !legacy.isEmpty else { return Self.emptyMessageCacheJSON }
            if let url = Self.messageCacheFileURL(storageKey: storageKey) {
                do {
                    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try Data(legacy.utf8).write(to: url, options: .atomic)
                    lastWrittenMessageCache = (storageKey, legacy)
                    // Only once the file holds it — a failed write keeps the old copy.
                    UserDefaults.standard.removeObject(forKey: storageKey)
                    trace("messageCache migrated from UserDefaults bytes=\(legacy.utf8.count)")
                } catch {
                    trace("messageCache migration failed error=\(error.localizedDescription)")
                }
            }
            return legacy
        }
    }
    
    func start() {
        trace("start api=\(serverURL) ws=\(wsBaseURL) user=\(currentUsername)")
        connectWebSocket()
        connectVoiceWebSocket()
    }

    /// Адрес сервера приходит из JS (NETWORK_CONFIG), а с ним уходит Bearer-токен.
    /// Открытый http допустим только для локальной/частной сети (свой сервер в LAN).
    static func isAcceptableBaseURL(_ value: String, secureScheme: String, plainScheme: String) -> Bool {
        guard let url = URL(string: value), let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased(), !host.isEmpty else { return false }
        if scheme == secureScheme { return true }
        guard scheme == plainScheme else { return false }
        if host == "localhost" || host.hasSuffix(".local") || host.hasSuffix(".localhost") || host == "::1" { return true }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4 else { return false }
        return parts[0] == 10 || parts[0] == 127
            || (parts[0] == 192 && parts[1] == 168)
            || (parts[0] == 172 && (16...31).contains(parts[1]))
    }

    func configure(apiBaseURL: String?, wsBaseURL: String?) {
        var normalizedAPI = normalizedBaseURL(apiBaseURL)
        var normalizedWS = normalizedWebSocketURL(wsBaseURL)
        if let api = normalizedAPI, !Self.isAcceptableBaseURL(api, secureScheme: "https", plainScheme: "http") {
            trace("configure rejected api=\(api)")
            normalizedAPI = nil
        }
        if let ws = normalizedWS, !Self.isAcceptableBaseURL(ws, secureScheme: "wss", plainScheme: "ws") {
            trace("configure rejected ws=\(ws)")
            normalizedWS = nil
        }
        // Токен выдан конкретным сервером. Сменился хост — старый токен новому
        // серверу не отдаём: иначе JS (в т. ч. внедрённый) одной командой
        // перенаправлял все запросы с токеном на свой адрес, и это переживало
        // перезапуск. Новый сервер — новый вход.
        let previousHost = URL(string: serverURL)?.host?.lowercased()
        let nextHost = normalizedAPI.flatMap { URL(string: $0)?.host?.lowercased() }
            ?? URL(string: "https://msgs.zalikus.org")?.host
        // WS — только на хосте API: отдельный `wsBaseUrl` уносил токен в хендшейке на
        // любой хост мимо сброса ниже (аудит 2026-11-18). Тот же запрет в native.rs.
        if let ws = normalizedWS, URL(string: ws)?.host?.lowercased() != nextHost {
            trace("configure rejected ws=\(ws): host differs from api host")
            normalizedWS = nil
        }
        if previousHost != nextHost, authToken != nil {
            trace("configure host changed \(previousHost ?? "nil") -> \(nextHost ?? "nil"); dropping session token")
            authToken = nil
            UserDefaults.standard.removeObject(forKey: sessionTokenStorageKey)
        }
        trace("configure api=\(normalizedAPI ?? "nil") ws=\(normalizedWS ?? "nil")")
        let changed = configQueue.sync {
            configuredServerURL != normalizedAPI || configuredWSBaseURL != normalizedWS
        }
        configQueue.sync {
            configuredServerURL = normalizedAPI
            configuredWSBaseURL = normalizedWS
        }
        if let normalizedAPI {
            UserDefaults.standard.set(normalizedAPI, forKey: apiBaseURLStorageKey)
        } else {
            UserDefaults.standard.removeObject(forKey: apiBaseURLStorageKey)
        }
        if let normalizedWS {
            UserDefaults.standard.set(normalizedWS, forKey: wsBaseURLStorageKey)
        } else {
            UserDefaults.standard.removeObject(forKey: wsBaseURLStorageKey)
        }
        if changed || webSocketTask == nil {
            connectWebSocket()
        } else {
            trace("configure unchanged; keeping existing websocket")
        }
        if changed || voiceWebSocketTask == nil {
            connectVoiceWebSocket()
        }
    }

    func setSession(username: String, token: String?, completion: (() -> Void)? = nil) {
        setSession(username: username, token: token, deviceId: nil, completion: completion)
    }

    func setSession(username: String, token: String?, deviceId: String?, completion: (() -> Void)? = nil) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            let nextUsername = username.trimmingCharacters(in: .whitespacesAndNewlines)
            let nextToken = token?.isEmpty == false ? token : nil
            let nextDeviceId = (deviceId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let usernameChanged = self.currentUsername != nextUsername
            let changed = usernameChanged
                || self.authToken != nextToken
                || self.currentDeviceId != nextDeviceId
            self.currentUsername = nextUsername
            self.authToken = nextToken
            self.currentDeviceId = nextDeviceId
            // Пул соединений держим тёплым только при живой сессии; на выходе из
            // аккаунта таймер снимается сам — см. scheduleApiWarmup.
            if nextToken != nil {
                self.scheduleApiWarmup()
            } else {
                self.stopApiWarmup()
            }
            if usernameChanged {
                // Reload from the NEW account's own scoped keys (storageKey computed
                // properties above already reflect currentUsername at this point) —
                // without this, the previous account's cache/outbox/keys stay in memory
                // and get re-injected into the new account's WebView bootstrap.
                self.pendingOutboxJSON = (UserDefaults.standard.string(forKey: self.pendingOutboxStorageKey) ?? "[]")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if self.pendingOutboxJSON.isEmpty { self.pendingOutboxJSON = "[]" }
                self.messageCacheJSON = self.loadMessageCache(storageKey: self.messageCacheStorageKey)
                self.scheduleMessageCachePayloadMigration(storageKey: self.messageCacheStorageKey)
                if let storedKeysJSON = UserDefaults.standard.string(forKey: self.conversationKeysStorageKey),
                   let data = storedKeysJSON.data(using: .utf8),
                   let decoded = try? JSONDecoder().decode([String: String].self, from: data) {
                    self.allConversationKeys = decoded
                } else {
                    self.allConversationKeys = [:]
                }
                self.trace("setSession reloaded per-account caches user=\(nextUsername) pendingBytes=\(self.pendingOutboxJSON.count) cacheBytes=\(self.messageCacheJSON.count) keys=\(self.allConversationKeys.count)")
            }
            UserDefaults.standard.set(self.currentUsername, forKey: self.sessionUsernameStorageKey)
            if let token, !token.isEmpty {
                UserDefaults.standard.set(token, forKey: self.sessionTokenStorageKey)
            } else {
                UserDefaults.standard.removeObject(forKey: self.sessionTokenStorageKey)
            }
            if self.currentDeviceId.isEmpty {
                UserDefaults.standard.removeObject(forKey: self.deviceIdStorageKey)
            } else {
                UserDefaults.standard.set(self.currentDeviceId, forKey: self.deviceIdStorageKey)
            }
            self.trace("setSession user=\(self.currentUsername) hasToken=\(self.authToken != nil) changed=\(changed)")
            if changed || self.webSocketTask == nil {
                self.connectWebSocketLocked()
            } else {
                self.trace("setSession unchanged; keeping existing websocket")
            }
            if changed || self.voiceWebSocketTask == nil {
                self.connectVoiceWebSocketLocked()
            }
            if let completion {
                DispatchQueue.main.async {
                    completion()
                }
            }
        }
    }
    
    private func connectWebSocket() {
        connectionQueue.async { [weak self] in
            self?.connectWebSocketLocked()
        }
    }

    private func connectWebSocketLocked() {
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        heartbeatWorkItem?.cancel()
        heartbeatWorkItem = nil
        pingTimeoutWorkItem?.cancel()
        pingTimeoutWorkItem = nil
        receiveLoopTask?.cancel()
        receiveLoopTask = nil
        connectionGeneration += 1
        let generation = connectionGeneration

        guard let url = URL(string: wsBaseURL) else { return }
        trace("ws connect generation=\(generation) url=\(wsBaseURL) token=\(authToken != nil)")
        // Cancel the previous task and let its session finish and release. A session
        // retains its delegate (self) and its connection pool until invalidated, so
        // every reconnect used to leak one — dozens over a day of sleep/wake cycles.
        webSocketTask?.cancel(with: .goingAway, reason: nil)
        wsSession?.finishTasksAndInvalidate()
        let config = URLSessionConfiguration.default
        let newSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        wsSession = newSession
        let request = makeWebSocketRequest(url: url)
        webSocketTask = newSession.webSocketTask(with: request)
        webSocketTask?.resume()
        trace("ws resume generation=\(generation) authHeader=\(authToken != nil)")
        
        listenWebSocket(generation: generation)
    }

    private func makeWebSocketRequest(url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        if !currentDeviceId.isEmpty {
            request.setValue(currentDeviceId, forHTTPHeaderField: "X-Zali-Device-ID")
        }
        return request
    }

    private func addHistoryHeaders(to request: inout URLRequest) {
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        if !currentDeviceId.isEmpty {
            request.setValue(currentDeviceId, forHTTPHeaderField: "X-Zali-Device-ID")
        }
    }

    private func scheduleReconnect(reason: String, generation: Int) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            guard generation == self.connectionGeneration else { return }

            // Report the drop on EVERY reconnect path — not just clean didCloseWith.
            // Ping-failure and receive-failure land here too; without this the badge
            // stays green on silent drops (wifi switch / sleep / NAT idle) and, worse,
            // the JS reconnect catch-up sweep is gated on a false→true transition
            // (interface.js), so background messages to non-open chats never get pulled.
            DispatchQueue.main.async {
                self.onWebSocketDisconnected?()
            }

            self.heartbeatWorkItem?.cancel()
            self.heartbeatWorkItem = nil
            self.pingTimeoutWorkItem?.cancel()
            self.pingTimeoutWorkItem = nil
            self.reconnectWorkItem?.cancel()
            self.reconnectStableToken += 1
            self.reconnectAttempt = min(self.reconnectAttempt + 1, 6)
            let baseDelay = min(pow(2.0, Double(self.reconnectAttempt - 1)) * 1.5, 30.0)
            let jitter = Double.random(in: 0.0...0.75)
            let delay = baseDelay + jitter
            let workItem = DispatchWorkItem { [weak self] in
                guard let self else { return }
                guard generation == self.connectionGeneration else { return }
                self.connectWebSocketLocked()
            }
            self.reconnectWorkItem = workItem
            self.trace("ws reconnect scheduled reason=\(reason) delay=\(String(format: "%.2f", delay))s gen=\(generation)")
            self.connectionQueue.asyncAfter(deadline: .now() + delay, execute: workItem)
        }
    }

    // MARK: - Тёплый HTTP-пул
    //
    // Пул соединений остывает между сообщениями (nginx держит keepalive 180 с), и
    // первая же отправка после паузы платит полный TCP+TLS. Замер 2026-09-16 с
    // боевого сервера: 390 мс по холодному соединению против 155 мс по живому — на
    // каждое сообщение после паузы в переписке. Один крошечный запрос в минуту
    // дешевле. Зеркало Windows (`warm_api_connections` в native.rs) и Android
    // (`warmApiConnection` в NativeBridge.kt).
    //
    // Запрос без `Authorization`: `/api/version` открыт, и таскать токен в фоновом
    // пинге незачем. Ответ не читается — нужен живой сокет, а не данные.
    private func scheduleApiWarmup() {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            self.warmupWorkItem?.cancel()
            let workItem = DispatchWorkItem { [weak self] in
                guard let self else { return }
                guard self.authToken != nil else { return }
                self.warmApiConnections()
                self.scheduleApiWarmup()
            }
            self.warmupWorkItem = workItem
            self.connectionQueue.asyncAfter(deadline: .now() + 60, execute: workItem)
        }
    }

    private func stopApiWarmup() {
        connectionQueue.async { [weak self] in
            self?.warmupWorkItem?.cancel()
            self?.warmupWorkItem = nil
        }
    }

    private func warmApiConnections() {
        guard let url = URL(string: apiURL("version?platform=macos")) else { return }
        var request = URLRequest(url: url)
        request.timeoutInterval = 8
        // Обе сессии: сообщения и архивы идут через httpSession, остальной API —
        // через apiSession, и у каждой свой пул соединений.
        for session in [httpSession, apiSession] {
            session.dataTask(with: request) { _, _, _ in }.resume()
        }
    }

    // MARK: - Смена сети и пробуждение
    //
    // Без этого после сна или смены Wi-Fi сокеты висели на мёртвом пути, пока их не
    // находил heartbeat: до 25 с до пинга плюс 20 с дедлайна, а если реконнект уже
    // крутил бэкофф — ещё до 30 с ожидания. Всё это время значок «Подключено» и ни
    // одного входящего. Теперь по событию: живой сокет получает пинг с коротким
    // дедлайном (без ответа — переподключение сразу, без бэкоффа), ждущий бэкоффа —
    // подключается немедленно, а HTTP-пулы сбрасываются: соединения старой сети
    // мертвы, и первый запрос иначе сжигал бы на них свою первую попытку.

    private static let kickProbeTimeout: TimeInterval = 5

    private func startNetworkWatch() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            // Already on connectionQueue (monitor.start below).
            guard let self else { return }
            let signature = Self.pathSignature(path)
            let previous = self.lastPathSignature
            self.lastPathSignature = signature
            // The first callback only reports the current state.
            guard let previous, previous != signature else { return }
            self.trace("network path changed \(previous) -> \(signature)")
            guard path.status == .satisfied else { return }
            self.kickConnections(reason: "network change")
        }
        monitor.start(queue: connectionQueue)
        pathMonitor = monitor

        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.connectionQueue.async {
                self?.kickConnections(reason: "wake")
            }
        }
    }

    /// Status + interfaces + gateways: a switch to another Wi-Fi keeps the interface
    /// name (en0) but changes the gateway.
    private static func pathSignature(_ path: NWPath) -> String {
        let interfaces = path.availableInterfaces.map(\.name).joined(separator: ",")
        let gateways = path.gateways.map { "\($0)" }.sorted().joined(separator: ",")
        return "\(path.status)|\(interfaces)|\(gateways)"
    }

    /// Must run on connectionQueue.
    private func kickConnections(reason: String) {
        guard authToken != nil else { return }
        // Wake and the path change it causes arrive together; one kick is enough.
        if let lastKickAt, Date().timeIntervalSince(lastKickAt) < 2 { return }
        lastKickAt = Date()
        trace("kick connections reason=\(reason)")
        // flush: «ensures that future requests occur on a new TCP connection».
        let warm = DispatchGroup()
        for session in [httpSession, apiSession] {
            warm.enter()
            session.flush { warm.leave() }
        }
        warm.notify(queue: connectionQueue) { [weak self] in
            // Re-open TCP+TLS right away so the user's next send doesn't pay for it.
            self?.warmApiConnections()
        }
        kickMessageSocket(reason: reason)
        kickVoiceSocket(reason: reason)
    }

    private func kickMessageSocket(reason: String) {
        if reconnectWorkItem != nil {
            trace("ws kick reason=\(reason): skipping backoff")
            reconnectAttempt = 0
            connectWebSocketLocked()
            return
        }
        guard let task = webSocketTask else { return }
        let generation = connectionGeneration
        probeSocket(task, label: "ws", isCurrent: { [weak self] in
            self?.connectionGeneration == generation
        }) { [weak self] in
            guard let self else { return }
            DispatchQueue.main.async { self.onWebSocketDisconnected?() }
            self.reconnectAttempt = 0
            self.connectWebSocketLocked()
        }
    }

    private func kickVoiceSocket(reason: String) {
        if voiceReconnectWorkItem != nil {
            trace("voice ws kick reason=\(reason): skipping backoff")
            voiceReconnectAttempt = 0
            connectVoiceWebSocketLocked()
            return
        }
        guard let task = voiceWebSocketTask else { return }
        let generation = voiceConnectionGeneration
        probeSocket(task, label: "voice ws", isCurrent: { [weak self] in
            self?.voiceConnectionGeneration == generation
        }) { [weak self] in
            guard let self else { return }
            self.emitVoiceTransportState("down", reason: "kick probe failed")
            self.voiceReconnectAttempt = 0
            self.connectVoiceWebSocketLocked()
        }
    }

    /// Ping with a short deadline; `onDead` runs on connectionQueue only if the link
    /// is still the current one and did not answer in time.
    private func probeSocket(_ task: URLSessionWebSocketTask, label: String, isCurrent: @escaping () -> Bool, onDead: @escaping () -> Void) {
        var settled = false
        let timeout = DispatchWorkItem { [weak self] in
            guard !settled, isCurrent() else { return }
            settled = true
            self?.trace("\(label) kick probe timed out; reconnecting now")
            onDead()
        }
        connectionQueue.asyncAfter(deadline: .now() + Self.kickProbeTimeout, execute: timeout)
        task.sendPing { [weak self] error in
            self?.connectionQueue.async {
                guard !settled, isCurrent() else { return }
                settled = true
                timeout.cancel()
                if let error {
                    self?.trace("\(label) kick probe failed err=\(error); reconnecting now")
                    onDead()
                } else {
                    self?.trace("\(label) kick probe ok")
                }
            }
        }
    }

    private func scheduleHeartbeat(generation: Int) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            guard generation == self.connectionGeneration else { return }

            self.heartbeatWorkItem?.cancel()
            let workItem = DispatchWorkItem { [weak self] in
                guard let self else { return }
                guard generation == self.connectionGeneration else { return }
                guard let task = self.webSocketTask else { return }

                // Same hole scheduleVoiceHeartbeat already closed for the voice socket:
                // sendPing's completion never fires on a path that died without a FIN,
                // and this heartbeat only re-arms from that completion — so the message
                // socket stopped pinging, receive() never failed either, nothing
                // reconnected, the badge stayed «Подключено» and messages simply
                // stopped arriving until the app was restarted.
                var answered = false
                let timeout = DispatchWorkItem { [weak self] in
                    guard let self else { return }
                    guard generation == self.connectionGeneration else { return }
                    guard !answered else { return }
                    answered = true
                    self.trace("ws ping timed out gen=\(generation)")
                    self.scheduleReconnect(reason: "ping timeout", generation: generation)
                }
                self.pingTimeoutWorkItem = timeout
                self.connectionQueue.asyncAfter(deadline: .now() + 20, execute: timeout)

                task.sendPing { [weak self] error in
                    guard let self else { return }
                    self.connectionQueue.async {
                        guard generation == self.connectionGeneration else { return }
                        // A late pong must not resurrect a link the deadline gave up on.
                        guard !answered else { return }
                        answered = true
                        timeout.cancel()
                        if let error {
                            self.trace("ws ping failed err=\(error)")
                            self.scheduleReconnect(reason: "ping failure", generation: generation)
                            return
                        }
                        self.trace("ws ping ok gen=\(generation)")
                        self.scheduleHeartbeat(generation: generation)
                    }
                }
            }

            self.heartbeatWorkItem = workItem
            self.connectionQueue.asyncAfter(deadline: .now() + 25, execute: workItem)
        }
    }

    private func listenWebSocket(generation: Int) {
        guard let task = webSocketTask else { return }
        receiveLoopTask?.cancel()
        receiveLoopTask = Task { [weak self] in
            guard let self else { return }

            while !Task.isCancelled {
                guard self.connectionQueue.sync(execute: { self.connectionGeneration == generation }) else {
                    return
                }

                do {
                    let message = try await task.receive()
                    guard self.connectionQueue.sync(execute: { self.connectionGeneration == generation }) else {
                        return
                    }

                    switch message {
                    case .string(let text):
                        self.trace("ws recv string bytes=\(text.count)")
                        if let data = text.data(using: .utf8),
                           let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                           let eventType = raw["type"] as? String,
                           eventType.hasPrefix("voice_") {
                            self.trace("ws recv voice type=\(eventType) roomId=\(raw["roomId"] as? String ?? "") from=\(raw["from"] as? String ?? "") target=\(raw["target"] as? String ?? "")")
                        }
                        self.handleWebSocketMessage(text)
                    case .data(let data):
                        self.trace("ws recv binary bytes=\(data.count)")
                        if let text = String(data: data, encoding: .utf8) {
                            if let rawData = text.data(using: .utf8),
                               let raw = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any],
                               let eventType = raw["type"] as? String,
                               eventType.hasPrefix("voice_") {
                                self.trace("ws recv voice type=\(eventType) roomId=\(raw["roomId"] as? String ?? "") from=\(raw["from"] as? String ?? "") target=\(raw["target"] as? String ?? "")")
                            }
                            self.handleWebSocketMessage(text)
                        }
                    @unknown default:
                        break
                    }
                } catch {
                    guard self.connectionQueue.sync(execute: { self.connectionGeneration == generation }) else {
                        return
                    }
                    self.trace("ws connection error=\(error)")
                    self.connectionQueue.async {
                        guard self.connectionGeneration == generation else { return }
                        if self.webSocketTask === task {
                            self.webSocketTask = nil
                        }
                    }
                    self.scheduleReconnect(reason: "receive failure", generation: generation)
                    return
                }
            }
        }
    }

    // MARK: - Voice transport (dedicated WebSocket, independent of the message socket)

    private func connectVoiceWebSocket() {
        connectionQueue.async { [weak self] in
            self?.connectVoiceWebSocketLocked()
        }
    }

    private func connectVoiceWebSocketLocked() {
        voiceReconnectWorkItem?.cancel()
        voiceReconnectWorkItem = nil
        voiceHeartbeatWorkItem?.cancel()
        voiceHeartbeatWorkItem = nil
        voicePingTimeoutWorkItem?.cancel()
        voicePingTimeoutWorkItem = nil
        voiceReceiveLoopTask?.cancel()
        voiceReceiveLoopTask = nil
        voiceConnectionGeneration += 1
        let generation = voiceConnectionGeneration

        guard let url = URL(string: wsBaseURL) else { return }
        trace("voice ws connect generation=\(generation) url=\(wsBaseURL) token=\(authToken != nil)")
        voiceWebSocketTask?.cancel(with: .goingAway, reason: nil)
        voiceSession?.finishTasksAndInvalidate()
        let config = URLSessionConfiguration.default
        let newSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        voiceSession = newSession
        var request = URLRequest(url: url)
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        voiceWebSocketTask = newSession.webSocketTask(with: request)
        voiceWebSocketTask?.resume()
        trace("voice ws resume generation=\(generation)")

        listenVoiceWebSocket(generation: generation)
    }

    /// Cap on the offline outbound queue.
    ///
    /// Unbounded, it grows for as long as the link is down — a call in progress
    /// produces ICE candidates continuously — and then delivers, on reconnect,
    /// signalling that describes a negotiation the call gave up on minutes ago. A
    /// stale offer landing on the far side is worse than a lost one: the peer
    /// answers a session neither end is in. Keep a short tail of the most recent
    /// payloads and report what gets dropped.
    private static let voicePendingQueueMax = 64

    /// Feeds a locally-produced event into the same path server events take, so the
    /// web layer handles it in handleVoiceEvent with everything else.
    private func emitLocalVoiceEvent(_ payload: [String: Any]) {
        DispatchQueue.main.async {
            self.onVoiceEvent?(payload)
        }
    }

    /// Tells the web layer the voice signalling link went up or down.
    ///
    /// This socket lives entirely inside NetworkService — JS never sees it, and
    /// never used to learn that it had dropped and come back. The cost was real:
    /// the server evicts a participant whose socket stays shut, and the only thing
    /// that put them back was the client's 8-second presence keepalive, so every
    /// reconnect risked up to a full keepalive period as a ghost in the room. Every
    /// signal sent while the link was down is also simply gone, and nothing
    /// re-drove negotiation afterwards.
    private func emitVoiceTransportState(_ state: String, reason: String) {
        emitLocalVoiceEvent([
            "type": "voice_transport_state",
            "state": state,
            "reason": reason,
            "queued": voicePendingQueue.count,
        ])
    }

    /// Reports a payload this transport will never deliver. Over the native bridge
    /// the web layer's sendVoiceEvent is fire-and-forget and always reports success,
    /// so without this a dropped offer leaves that peer latched as "offered" for the
    /// rest of the call.
    private func emitVoiceSendFailed(_ payload: [String: Any], reason: String) {
        emitLocalVoiceEvent([
            "type": "voice_send_failed",
            "eventType": payload["type"] as? String ?? "",
            // Which KIND of signal was lost. Without it the web layer had to treat
            // every dropped payload as a lost offer and unlatch the peer, forcing a
            // redundant renegotiation for what was usually one ICE candidate.
            "signalType": (payload["signal"] as? [String: Any])?["type"] as? String ?? "",
            "to": payload["to"] as? String ?? "",
            "roomId": payload["roomId"] as? String ?? "",
            "reason": reason,
        ])
    }

    /// Когда на этом Mac последний раз был ввод, уже сообщённое серверу (`client_idle`).
    private var lastReportedActivityAt: Date?

    /// Маршрут уведомлений по активности (server/src/device_activity.rs): сервер шлёт
    /// уведомление только на устройства, где что-то делали последние две минуты. Простой —
    /// системный (DeviceIdleWatcher), не только окна мессенджера.
    ///
    /// По сокету сообщений, а не голосовому: тот поднимается не всегда. Пока человек
    /// активен — раз в 30 с; перестал — молчим, простой на сервере растёт сам. После
    /// переподключения (lastReportedActivityAt = nil) — сразу.
    func reportDeviceIdle(idleSeconds: TimeInterval) {
        connectionQueue.async { [weak self] in
            guard let self, let task = self.webSocketTask, !self.currentDeviceId.isEmpty else { return }
            let idle = max(0, idleSeconds)
            let lastActivity = Date().addingTimeInterval(-idle)
            if let last = self.lastReportedActivityAt, lastActivity.timeIntervalSince(last) < 30 { return }
            let payload: [String: Any] = [
                "type": "client_idle",
                "deviceId": self.currentDeviceId,
                "idleSeconds": Int(idle),
                // Окно активности сервер выбирает по типу: компьютеру — 5 минут
                // (server/src/device_activity.rs, DeviceKind).
                "kind": "desktop",
            ]
            guard let text = zaliJSONString(payload) else { return }
            self.lastReportedActivityAt = lastActivity
            task.send(.string(text)) { [weak self] error in
                guard error != nil else { return }
                self?.connectionQueue.async { self?.lastReportedActivityAt = nil }
            }
        }
    }

    /// Appends to the offline queue, dropping the oldest once it is full.
    private func enqueueVoicePayload(_ payload: [String: Any], completion: ((Bool) -> Void)?) {
        while voicePendingQueue.count >= NetworkService.voicePendingQueueMax {
            let dropped = voicePendingQueue.removeFirst()
            trace("voice ws pending queue full; dropping oldest payload")
            dropped.completion?(false)
            emitVoiceSendFailed(dropped.payload, reason: "queue-overflow")
        }
        voicePendingQueue.append((payload, completion))
    }

    func sendVoiceEvent(_ payload: [String: Any], completion: ((Bool) -> Void)? = nil) {
        connectionQueue.async { [weak self] in
            guard let self else {
                completion?(false)
                return
            }

            guard let task = self.voiceWebSocketTask else {
                self.enqueueVoicePayload(payload, completion: completion)
                self.trace("voice ws queued while disconnected queueLen=\(self.voicePendingQueue.count)")
                self.connectVoiceWebSocketLocked()
                // Do not report success yet — completion fires later, once flushVoicePendingQueue
                // actually sends (or permanently fails to send) this payload.
                return
            }

            guard let text = zaliJSONString(payload) else {
                completion?(false)
                return
            }

            task.send(.string(text)) { error in
                if let error {
                    self.trace("voice ws send error=\(error)")
                    self.connectionQueue.async {
                        self.voicePendingQueue.insert((payload, completion), at: 0)
                        if self.voiceWebSocketTask === task {
                            self.voiceWebSocketTask = nil
                            self.scheduleVoiceReconnect(reason: "send failure", generation: self.voiceConnectionGeneration)
                        }
                    }
                } else {
                    completion?(true)
                }
            }
        }
    }

    private func flushVoicePendingQueue(generation: Int) {
        connectionQueue.async { [weak self] in
            self?.flushNextVoicePendingItem(generation: generation)
        }
    }

    /// Sends queued voice payloads one at a time (rather than firing all sends at once and
    /// clearing the queue upfront) so a mid-flush failure re-queues the failed item — and
    /// everything still behind it — instead of silently dropping it.
    private func flushNextVoicePendingItem(generation: Int) {
        guard generation == voiceConnectionGeneration else { return }
        guard let task = voiceWebSocketTask else { return }
        guard let item = voicePendingQueue.first else { return }

        guard let text = zaliJSONString(item.payload) else {
            // Malformed payload — drop just this one and keep draining the rest.
            voicePendingQueue.removeFirst()
            item.completion?(false)
            connectionQueue.async { [weak self] in
                self?.flushNextVoicePendingItem(generation: generation)
            }
            return
        }

        task.send(.string(text)) { [weak self] error in
            guard let self else { return }
            self.connectionQueue.async {
                guard generation == self.voiceConnectionGeneration else { return }
                if let error {
                    self.trace("voice ws flush send failed err=\(error)")
                    if self.voiceWebSocketTask === task {
                        self.voiceWebSocketTask = nil
                        self.scheduleVoiceReconnect(reason: "flush failure", generation: generation)
                    }
                    return
                }
                if !self.voicePendingQueue.isEmpty {
                    let sent = self.voicePendingQueue.removeFirst()
                    sent.completion?(true)
                }
                self.flushNextVoicePendingItem(generation: generation)
            }
        }
    }

    private func scheduleVoiceReconnect(reason: String, generation: Int) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            guard generation == self.voiceConnectionGeneration else { return }

            self.voiceHeartbeatWorkItem?.cancel()
            self.voiceHeartbeatWorkItem = nil
            self.voicePingTimeoutWorkItem?.cancel()
            self.voicePingTimeoutWorkItem = nil
            self.voiceReconnectWorkItem?.cancel()
            self.emitVoiceTransportState("down", reason: reason)
            self.voiceReconnectStableToken += 1
            self.voiceReconnectAttempt += 1
            let delay = min(pow(2.0, Double(self.voiceReconnectAttempt - 1)), 30.0)
            let workItem = DispatchWorkItem { [weak self] in
                guard let self else { return }
                guard generation == self.voiceConnectionGeneration else { return }
                self.connectVoiceWebSocketLocked()
            }
            self.voiceReconnectWorkItem = workItem
            self.trace("voice ws reconnect scheduled reason=\(reason) delay=\(String(format: "%.2f", delay))s gen=\(generation)")
            self.connectionQueue.asyncAfter(deadline: .now() + delay, execute: workItem)
        }
    }

    private func scheduleVoiceHeartbeat(generation: Int) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            guard generation == self.voiceConnectionGeneration else { return }

            self.voiceHeartbeatWorkItem?.cancel()
            let workItem = DispatchWorkItem { [weak self] in
                guard let self else { return }
                guard generation == self.voiceConnectionGeneration else { return }
                guard let task = self.voiceWebSocketTask else { return }

                // sendPing's completion fires when the pong comes back OR when the
                // task fails — and on a path that died without a FIN (Wi-Fi drop, VPN
                // re-key, NAT eviction) neither happens for as long as TCP keeps
                // retransmitting, which is minutes. This heartbeat only re-arms
                // itself from that completion, so the effect was that the client
                // stopped pinging entirely and never noticed the link was gone: it
                // sat in the call, believing it was signalling, until something else
                // failed. The deadline below is the only thing that turns a silent
                // link into a reconnect.
                var answered = false
                let timeout = DispatchWorkItem { [weak self] in
                    guard let self else { return }
                    guard generation == self.voiceConnectionGeneration else { return }
                    guard !answered else { return }
                    answered = true
                    self.trace("voice ws ping timed out gen=\(generation)")
                    self.scheduleVoiceReconnect(reason: "ping timeout", generation: generation)
                }
                self.voicePingTimeoutWorkItem = timeout
                self.connectionQueue.asyncAfter(deadline: .now() + 20, execute: timeout)

                task.sendPing { [weak self] error in
                    guard let self else { return }
                    self.connectionQueue.async {
                        guard generation == self.voiceConnectionGeneration else { return }
                        // The deadline may already have declared this link dead and
                        // started a reconnect; a late pong must not resurrect it.
                        guard !answered else { return }
                        answered = true
                        timeout.cancel()
                        if let error {
                            self.trace("voice ws ping failed err=\(error)")
                            self.scheduleVoiceReconnect(reason: "ping failure", generation: generation)
                            return
                        }
                        self.trace("voice ws ping ok gen=\(generation)")
                        self.scheduleVoiceHeartbeat(generation: generation)
                    }
                }
            }
            self.voiceHeartbeatWorkItem = workItem
            self.connectionQueue.asyncAfter(deadline: .now() + 25, execute: workItem)
        }
    }

    private func listenVoiceWebSocket(generation: Int) {
        guard let task = voiceWebSocketTask else { return }
        voiceReceiveLoopTask?.cancel()
        voiceReceiveLoopTask = Task { [weak self] in
            guard let self else { return }

            while !Task.isCancelled {
                guard self.connectionQueue.sync(execute: { self.voiceConnectionGeneration == generation }) else {
                    return
                }

                do {
                    let message = try await task.receive()
                    guard self.connectionQueue.sync(execute: { self.voiceConnectionGeneration == generation }) else {
                        return
                    }

                    var text: String?
                    switch message {
                    case .string(let s): text = s
                    case .data(let d): text = String(data: d, encoding: .utf8)
                    @unknown default: text = nil
                    }

                    if let text,
                       let data = text.data(using: .utf8),
                       let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let eventType = raw["type"] as? String,
                       eventType.hasPrefix("voice_") {
                        self.trace("voice ws recv type=\(eventType) roomId=\(raw["roomId"] as? String ?? "")")
                        DispatchQueue.main.async {
                            self.onVoiceEvent?(raw)
                        }
                    }
                } catch {
                    guard self.connectionQueue.sync(execute: { self.voiceConnectionGeneration == generation }) else {
                        return
                    }
                    self.trace("voice ws connection error=\(error)")
                    self.connectionQueue.async {
                        guard self.voiceConnectionGeneration == generation else { return }
                        if self.voiceWebSocketTask === task {
                            self.voiceWebSocketTask = nil
                        }
                    }
                    self.scheduleVoiceReconnect(reason: "receive failure", generation: generation)
                    return
                }
            }
        }
    }

    private func handleWebSocketMessage(_ jsonString: String) {
        struct AvatarEvent: Codable {
            let type: String
            let username: String
            let deleted: Bool?
        }

        struct WsMessage: Codable {
            let id: String
            let clientId: String?
            let client_id: String?
            let sender: String
            let receiver: String
            let filename: String
            /// Время сервера (RFC 3339) — момент, когда сообщение принято сервером.
            let timestamp: String?
            /// Архив целиком, base64, если он влез в кадр доставки
            /// (server/src/messages.rs, потолок 32 КиБ) — тогда отдельного
            /// GET /api/download/:id не нужно. Отсутствует — качаем как раньше.
            let inlineArchive: String?
            let keyVersion: Int?
            let key_version: Int?
            let serverId: String?
            let channelId: String?
            let server_id: String?
            let channel_id: String?
        }
        
        guard let data = jsonString.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            trace("handleWebSocketMessage invalid json bytes=\(jsonString.count)")
            return
        }

        if let eventType = raw["type"] as? String,
           eventType == "avatar_updated" || eventType == "avatar_deleted",
           let avatarEvent = try? JSONDecoder().decode(AvatarEvent.self, from: data) {
            trace("handleWebSocketMessage avatar event type=\(eventType) username=\(avatarEvent.username)")
            DispatchQueue.main.async {
                self.onAvatarChanged?(avatarEvent.username, avatarEvent.deleted ?? (eventType == "avatar_deleted"))
            }
            return
        }

        if let eventType = raw["type"] as? String, eventType == "reaction_updated" {
            trace("handleWebSocketMessage reaction_updated")
            DispatchQueue.main.async {
                self.onReactionUpdated?(raw)
            }
            return
        }

        if let eventType = raw["type"] as? String, eventType == "message_deleted" {
            trace("handleWebSocketMessage message_deleted")
            DispatchQueue.main.async {
                self.onMessageDeleted?(raw)
            }
            return
        }

        // Pushed when an author replaces a message's archive. The event carries no
        // plaintext, so the UI reacts by re-fetching that conversation's history —
        // the same download+decrypt path a freshly received message takes.
        if let eventType = raw["type"] as? String, eventType == "message_edited" {
            let editedId = (raw["messageId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            trace("handleWebSocketMessage message_edited messageId=\(editedId)")
            DispatchQueue.main.async {
                self.onMessageEdited?(raw)
            }
            return
        }

        // Voice events are normally handled by the dedicated voice WebSocket (see
        // listenVoiceWebSocket) — the server delivers voice_* events to every
        // active connection for this user, including this message socket. This
        // used to unconditionally drop them here to avoid double-dispatch, but
        // that meant a mid-call reconnect hiccup on the *voice* socket (it has
        // its own independent reconnect/heartbeat cycle) silently lost call
        // signaling — hangup, camera/screen-share toggles — with no fallback,
        // even though this socket was still alive and had the same message. Now
        // forwarded here too as a reliability fallback; the JS side dedupes via
        // each event's `vid` (see voiceEventPayload/isDuplicateVoiceEvent in
        // interface.js), so double-delivery is harmless.
        if let eventType = raw["type"] as? String, eventType.hasPrefix("voice_") {
            trace("message ws voice event fallback type=\(eventType) roomId=\(raw["roomId"] as? String ?? "")")
            DispatchQueue.main.async {
                self.onVoiceEvent?(raw)
            }
            return
        }

        if let eventType = raw["type"] as? String, eventType == "key_envelope_available" {
            trace("handleWebSocketMessage key_envelope_available")
            DispatchQueue.main.async {
                self.onKeyEnvelopeAvailable?()
            }
            return
        }

        // Scope-targeted, and it needs its payload. This used to share the
        // `device_approved` callback on the theory that the republish sweep is an
        // idempotent superset of the targeted answer. It is not: the sweep publishes
        // each scope's ACTIVE key only, whereas a peer sends this event precisely
        // because the messages it cannot read were encrypted under a key we have
        // since demoted to an `alt:` candidate. Collapsing the two meant the only
        // code path that republishes historical keys (handleKeyRepublishRequest)
        // never ran on this platform, and the requester kept reporting "перебрано
        // ключей N, ни один не подошёл" no matter how often we answered.
        if let eventType = raw["type"] as? String, eventType == "key_republish_request" {
            trace("handleWebSocketMessage key_republish_request scope=\(raw["scope"] as? String ?? "")")
            DispatchQueue.main.async {
                self.onKeyRepublishRequest?(raw)
            }
            return
        }

        if let eventType = raw["type"] as? String, eventType == "device_approved" {
            trace("handleWebSocketMessage \(eventType)")
            DispatchQueue.main.async {
                self.onDeviceApproved?()
            }
            return
        }

        // Всё, что не разобрано выше, но имеет `type`, — событие, а не сообщение.
        // Раньше оно молча терялось в ветке ниже ("non-message keys=..."), из-за
        // чего каждая новая серверная нотификация требовала правки здесь, в
        // Windows и в Android по отдельности. Теперь кадр уходит в JS как есть.
        if let eventType = (raw["type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !eventType.isEmpty {
            trace("handleWebSocketMessage realtime passthrough type=\(eventType)")
            DispatchQueue.main.async {
                self.onRealtimeEvent?(raw)
            }
            return
        }

        guard let wsMsg = try? JSONDecoder().decode(WsMessage.self, from: data) else {
            trace("handleWebSocketMessage non-message keys=\(raw.keys.sorted())")
            return
        }
        
        let serverId = wsMsg.serverId ?? wsMsg.server_id
        let channelId = wsMsg.channelId ?? wsMsg.channel_id
        trace("handleWebSocketMessage message id=\(wsMsg.id) sender=\(wsMsg.sender) receiver=\(wsMsg.receiver) server=\(serverId ?? "nil") channel=\(channelId ?? "nil") currentUser=\(currentUsername) clientId=\(wsMsg.clientId ?? wsMsg.client_id ?? "")")

        // Server messages are broadcast to all connected clients.
        // For DMs, accept messages that involve the current account on either side,
        // so a second session of the same user also receives its own outgoing echoes.
        if serverId != nil || wsMsg.receiver == currentUsername || wsMsg.sender == currentUsername {
            downloadMessageWithRetry(messageId: wsMsg.id, inlineArchive: wsMsg.inlineArchive) { [weak self] fileURL, statusCode in
                guard let fileURL = fileURL else {
                    if statusCode == 403 {
                        self?.trace("download forbidden messageId=\(wsMsg.id)")
                    } else if statusCode == 413 {
                        self?.trace("download too_large messageId=\(wsMsg.id)")
                    }
                    return
                }
                self?.trace("download complete messageId=\(wsMsg.id) path=\(fileURL.path)")

                autoreleasepool {
                    // Temp directory for unpacking
                    let tempDirName = UUID().uuidString
                    let tempDir = (NSTemporaryDirectory() as NSString).appendingPathComponent(tempDirName)
                    try? FileManager.default.createDirectory(atPath: tempDir, withIntermediateDirectories: true)

                    defer {
                        try? FileManager.default.removeItem(at: fileURL)
                        try? FileManager.default.removeItem(atPath: tempDir)
                    }

                    var candidateKeys = ZaliCore.candidateMessageKeys(
                        currentKey: self?.currentKey ?? "",
                        conversationKeys: self?.allConversationKeys ?? [:],
                        participantA: wsMsg.sender,
                        participantB: wsMsg.receiver,
                        serverId: serverId,
                        channelId: channelId
                    )
                    // Last-resort fallback: try every other known conversation key too,
                    // matching WebView.renderHistoryRecord's fallback for history replay —
                    // without this, the same message can decrypt via history reload but
                    // fail on live delivery if allConversationKeys hasn't caught up yet.
                    (self?.allConversationKeys ?? [:]).values.forEach { k in
                        let normalized = k.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !normalized.isEmpty, !candidateKeys.contains(normalized) { candidateKeys.append(normalized) }
                    }
	                    if let unpacked = ZaliCore.shared.unpackMessage(archivePath: fileURL.path, tempDir: tempDir, keys: candidateKeys) {
	                        self?.trace("unpack success messageId=\(wsMsg.id) sender=\(unpacked.sender) textBytes=\(unpacked.text.count) attachments=\((unpacked.attachments ?? []).count)")
	                        let renderedAttachments = (unpacked.attachments ?? []).compactMap { attachment -> [String: Any]? in
	                            let attachmentURL = Self.safeAttachmentURL(tempDir: tempDir, archivePath: attachment.archivePath)
	                            var rendered: [String: Any] = [
	                                "name": attachment.name,
	                                "mimeType": attachment.mimeType,
	                                "kind": attachment.kind,
	                                "size": attachment.size
	                            ]
	                            // No size cap here: history reload (WebView.renderHistoryRecord)
	                            // builds dataUrl for every attachment regardless of size, so a cap
	                            // here just meant a large attachment rendered fine after a reload
	                            // but arrived as an undownloadable name-only placeholder on live
	                            // WS delivery -- an inconsistency, not an intentional limit.
	                            if let attachmentURL, let data = try? Data(contentsOf: attachmentURL) {
	                                rendered["dataUrl"] = Self.makeDataURL(data: data, mimeType: attachment.mimeType)
	                            }
	                            return rendered
	                        }

                        DispatchQueue.main.async {
                            // Notification decision (self-sender filter, "is this chat already
                            // open" guard, mute state) lives in JS's receiveMessage() ->
                            // SHOW_NOTIFICATION bridge message, matching Windows (see
                            // transport.rs handle_message_ws_payload) — native has no visibility
                            // into which chat is open in the WebView, so it can't apply that
                            // guard itself. Calling showMessageNotification directly here (as
                            // this used to) fired unconditionally for every incoming message
                            // regardless of visibility, duplicating/short-circuiting the JS gate.
                            // Автор — тот, кого сервер проставил из JWT; `sender` внутри архива пишет
                            // сам отправитель, им можно назваться кем угодно (аудит 2026-11-19).
                            self?.onMessageReceived?(wsMsg.id, wsMsg.clientId ?? wsMsg.client_id, wsMsg.sender.isEmpty ? unpacked.sender : wsMsg.sender, wsMsg.receiver, unpacked.text, unpacked.call, renderedAttachments, serverId, channelId, wsMsg.timestamp)
                        }
                    } else {
                        let keyPreview = candidateKeys
                            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                            .filter { !$0.isEmpty }
                            .map { String($0.prefix(12)) }
                            .joined(separator: ",")
                        self?.trace("unpack failed messageId=\(wsMsg.id) keysTried=\(keyPreview.isEmpty ? "none" : keyPreview) tempDir=\(tempDir)")
                        DispatchQueue.main.async {
                            self?.onMessageDecryptFailed?(wsMsg.id, wsMsg.sender, wsMsg.receiver, serverId, channelId)
                        }
                    }
                }
            }
        }
    }
    
    func uploadMessage(
        sender: String,
        receiver: String,
        clientId: String,
        fileURL: URL,
        serverId: String? = nil,
        channelId: String? = nil,
        keyVersion: Int = 2,
        notifyUser: String = "",
        progress: ((Int64, Int64) -> Void)? = nil,
        completion: @escaping (Bool, String?, Int?, String?) -> Void
    ) {
        trace("upload start sender=\(sender) receiver=\(receiver) clientId=\(clientId) server=\(serverId ?? "nil") channel=\(channelId ?? "nil") file=\(fileURL.lastPathComponent)")
        guard let uploadURL = URL(string: apiURL("upload")) else {
            completion(false, nil, nil, "invalid upload URL")
            return
        }
        
        var request = URLRequest(url: uploadURL)
        request.httpMethod = "POST"
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        if !currentDeviceId.isEmpty {
            request.setValue(currentDeviceId, forHTTPHeaderField: "X-Zali-Device-ID")
        }
        
        let boundary = "Boundary-\(UUID().uuidString)"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        
        let bodyURL = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("upload-\(UUID().uuidString).multipart")
        guard FileManager.default.createFile(atPath: bodyURL.path, contents: nil) else {
            completion(false, nil, nil, "failed to create multipart body")
            return
        }

        do {
            let handle = try FileHandle(forWritingTo: bodyURL)
            defer { try? handle.close() }

            func write(_ string: String) throws {
                guard let data = string.data(using: .utf8) else { return }
                try handle.write(contentsOf: data)
            }

            try write("--\(boundary)\r\n")
            try write("Content-Disposition: form-data; name=\"sender\"\r\n\r\n")
            try write(sender)
            try write("\r\n")

            try write("--\(boundary)\r\n")
            try write("Content-Disposition: form-data; name=\"client_id\"\r\n\r\n")
            try write(clientId)
            try write("\r\n")

            try write("--\(boundary)\r\n")
            try write("Content-Disposition: form-data; name=\"key_version\"\r\n\r\n")
            try write(String(max(1, keyVersion)))
            try write("\r\n")

            try write("--\(boundary)\r\n")
            try write("Content-Disposition: form-data; name=\"receiver\"\r\n\r\n")
            try write(receiver)
            try write("\r\n")

            if let serverId, !serverId.isEmpty, let channelId, !channelId.isEmpty {
                try write("--\(boundary)\r\n")
                try write("Content-Disposition: form-data; name=\"server_id\"\r\n\r\n")
                try write(serverId)
                try write("\r\n")

                try write("--\(boundary)\r\n")
                try write("Content-Disposition: form-data; name=\"channel_id\"\r\n\r\n")
                try write(channelId)
                try write("\r\n")

                // Комментарий канала: кому пушить (логин, на чей комментарий ответили). Пусто — никому.
                if !notifyUser.isEmpty {
                    try write("--\(boundary)\r\n")
                    try write("Content-Disposition: form-data; name=\"notify_user\"\r\n\r\n")
                    try write(notifyUser)
                    try write("\r\n")
                }
            }

            try write("--\(boundary)\r\n")
            try write("Content-Disposition: form-data; name=\"file\"; filename=\"msg.zali\"\r\n")
            try write("Content-Type: application/octet-stream\r\n\r\n")

            let inputHandle = try FileHandle(forReadingFrom: fileURL)
            defer { try? inputHandle.close() }
            while true {
                let chunk = try inputHandle.read(upToCount: 64 * 1024) ?? Data()
                if chunk.isEmpty { break }
                try handle.write(contentsOf: chunk)
            }

            try write("\r\n")
            try write("--\(boundary)--\r\n")
        } catch {
            try? FileManager.default.removeItem(at: bodyURL)
            completion(false, nil, nil, "failed to build multipart body")
            return
        }

        // Отправка — своя сессия и две попытки.
        //
        // Раньше она шла через общий `httpSession` (загрузки истории и вложений, 8
        // соединений) с 60-секундным пределом простоя. После сна или смены сети первая
        // отправка садилась на мёртвое соединение из пула и висела до этого предела;
        // веб снимал «зависшую» отправку и повторял её только через 45 с. Сообщение
        // уходило через минуту. Теперь первая попытка ждёт тишины не дольше 10 с (предел
        // простоя: идущая загрузка большого вложения его не трогает), вторая — по новому
        // соединению. Повтор безопасен: сервер склеивает одинаковый `client_id`.
        // Зеркало Windows (`upload_message`) и Android (`uploadMessage`).
        func attempt(_ number: Int) {
            var attemptRequest = request
            attemptRequest.timeoutInterval = number == 1 ? NetworkService.uploadFirstAttemptIdleTimeout : 60
            let session: URLSession
            if number == 1 {
                session = uploadSession
            } else {
                let config = URLSessionConfiguration.ephemeral
                config.timeoutIntervalForRequest = 60
                config.timeoutIntervalForResource = 300
                session = URLSession(configuration: config)
            }
            let progressToken = TransferProgressToken()
            let task = session.uploadTask(with: attemptRequest, fromFile: bodyURL) { data, response, error in
                progressToken.observation = nil
                if number > 1 { session.finishTasksAndInvalidate() }
                if let error = error {
                    if number == 1, NetworkService.isRetryableTransportError(error) {
                        self.trace("upload attempt=1 failed error=\(error) — retry on a fresh connection")
                        attempt(2)
                        return
                    }
                    self.trace("upload failed attempt=\(number) error=\(error)")
                    try? FileManager.default.removeItem(at: bodyURL)
                    completion(false, nil, nil, error.localizedDescription)
                    return
                }
                handleResponse(data, response)
            }
            progressToken.observation = observeTransferProgress(of: task, report: progress)
            task.resume()
        }

        func handleResponse(_ data: Data?, _ response: URLResponse?) {
            
            if let httpResponse = response as? HTTPURLResponse, httpResponse.statusCode == 201 {
                let messageId: String? = {
                    guard let data else { return nil }
                    guard let json = try? JSONSerialization.jsonObject(with: data, options: []),
                          let dict = json as? [String: Any] else {
                        return nil
                    }
                    return dict["id"] as? String
                }()
                let bodyPreview = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                self.trace("upload success http=201 messageId=\(messageId ?? "nil") body=\(bodyPreview.prefix(300))")
                try? FileManager.default.removeItem(at: bodyURL)
                completion(true, messageId, httpResponse.statusCode, bodyPreview)
            } else {
                let status = (response as? HTTPURLResponse)?.statusCode ?? -1
                let bodyPreview = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                self.trace("upload rejected http=\(status) body=\(bodyPreview.prefix(300))")
                try? FileManager.default.removeItem(at: bodyURL)
                completion(false, nil, status, bodyPreview)
            }
        }
        attempt(1)
    }

    /// Предел простоя первой попытки отправки — см. `uploadMessage`.
    static let uploadFirstAttemptIdleTimeout: TimeInterval = 10

    /// Ошибки, после которых имеет смысл повторить на новом соединении: таймаут,
    /// оборванное или потерянное соединение. Отказ сервера (HTTP-статус) сюда не
    /// попадает — он приходит ответом, а не ошибкой.
    static func isRetryableTransportError(_ error: Error) -> Bool {
        let code = (error as NSError).code
        guard (error as NSError).domain == NSURLErrorDomain else { return false }
        return [
            NSURLErrorTimedOut,
            NSURLErrorNetworkConnectionLost,
            NSURLErrorNotConnectedToInternet,
            NSURLErrorCannotConnectToHost,
            NSURLErrorSecureConnectionFailed,
            NSURLErrorCannotFindHost,
            NSURLErrorDNSLookupFailed,
        ].contains(code)
    }

    /// Replaces an already-sent message's encrypted archive (`PUT /api/message/:id`).
    ///
    /// Deliberately a separate method from `uploadMessage` rather than a flag on it:
    /// the server route, the method, and the accepted multipart fields all differ
    /// (no sender/receiver/server_id — the message's scope is fixed and re-sending
    /// it would only invite a mismatch), and only the author may call it.
    func editMessage(
        messageId: String,
        fileURL: URL,
        keyVersion: Int = 2,
        completion: @escaping (Bool, Int?, String?) -> Void
    ) {
        let trimmedMessageId = messageId.trimmingCharacters(in: .whitespacesAndNewlines)
        trace("editMessage start messageId=\(trimmedMessageId) file=\(fileURL.lastPathComponent)")
        guard !trimmedMessageId.isEmpty, let baseURL = URL(string: serverURL) else {
            completion(false, nil, "invalid message id")
            return
        }

        // Built by path components, never string interpolation — the id comes from
        // server data and must not be able to escape the path.
        let requestURL = baseURL
            .appendingPathComponent("api")
            .appendingPathComponent("message")
            .appendingPathComponent(trimmedMessageId)

        var request = URLRequest(url: requestURL)
        request.httpMethod = "PUT"
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        if !currentDeviceId.isEmpty {
            request.setValue(currentDeviceId, forHTTPHeaderField: "X-Zali-Device-ID")
        }

        let boundary = "Boundary-\(UUID().uuidString)"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")

        let bodyURL = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("edit-\(UUID().uuidString).multipart")
        guard FileManager.default.createFile(atPath: bodyURL.path, contents: nil) else {
            completion(false, nil, "failed to create multipart body")
            return
        }

        do {
            let handle = try FileHandle(forWritingTo: bodyURL)
            defer { try? handle.close() }

            func write(_ string: String) throws {
                guard let data = string.data(using: .utf8) else { return }
                try handle.write(contentsOf: data)
            }

            try write("--\(boundary)\r\n")
            try write("Content-Disposition: form-data; name=\"key_version\"\r\n\r\n")
            try write(String(max(1, keyVersion)))
            try write("\r\n")

            try write("--\(boundary)\r\n")
            try write("Content-Disposition: form-data; name=\"file\"; filename=\"msg.zali\"\r\n")
            try write("Content-Type: application/octet-stream\r\n\r\n")

            let inputHandle = try FileHandle(forReadingFrom: fileURL)
            defer { try? inputHandle.close() }
            while true {
                let chunk = try inputHandle.read(upToCount: 64 * 1024) ?? Data()
                if chunk.isEmpty { break }
                try handle.write(contentsOf: chunk)
            }

            try write("\r\n")
            try write("--\(boundary)--\r\n")
        } catch {
            try? FileManager.default.removeItem(at: bodyURL)
            completion(false, nil, "failed to build multipart body")
            return
        }

        httpSession.uploadTask(with: request, fromFile: bodyURL) { data, response, error in
            try? FileManager.default.removeItem(at: bodyURL)
            if let error = error {
                self.trace("editMessage failed error=\(error)")
                completion(false, nil, error.localizedDescription)
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? -1
            let bodyPreview = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            if status == 200 {
                self.trace("editMessage success messageId=\(trimmedMessageId) body=\(bodyPreview.prefix(200))")
                // The edited archive replaced the one this cache is keyed on, so a
                // stale entry here would keep re-rendering the pre-edit text.
                completion(true, status, bodyPreview)
            } else {
                self.trace("editMessage rejected http=\(status) body=\(bodyPreview.prefix(300))")
                completion(false, status, bodyPreview)
            }
        }.resume()
    }

    func setMessageReaction(messageId: String, emoji: String, completion: @escaping (Bool, [String: Any]?) -> Void) {
        let trimmedMessageId = messageId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedEmoji = emoji.trimmingCharacters(in: .whitespacesAndNewlines)
        trace("setMessageReaction start messageId=\(trimmedMessageId) emoji=\(trimmedEmoji)")

        guard !trimmedMessageId.isEmpty else {
            completion(false, nil)
            return
        }

        guard let baseURL = URL(string: serverURL) else {
            completion(false, nil)
            return
        }

        let requestURL = baseURL
            .appendingPathComponent("api")
            .appendingPathComponent("message")
            .appendingPathComponent(trimmedMessageId)
            .appendingPathComponent("reaction")

        var request = URLRequest(url: requestURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        if !currentDeviceId.isEmpty {
            request.setValue(currentDeviceId, forHTTPHeaderField: "X-Zali-Device-ID")
        }

        guard let body = try? JSONSerialization.data(withJSONObject: ["emoji": trimmedEmoji], options: []) else {
            completion(false, nil)
            return
        }
        request.httpBody = body

        apiSession.dataTask(with: request) { data, response, error in
            if let error = error {
                self.trace("setMessageReaction failed messageId=\(trimmedMessageId) err=\(error.localizedDescription)")
                completion(false, nil)
                return
            }

            guard let httpResponse = response as? HTTPURLResponse else {
                self.trace("setMessageReaction missing response messageId=\(trimmedMessageId)")
                completion(false, nil)
                return
            }

            guard (200..<300).contains(httpResponse.statusCode) else {
                let bodyPreview = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                self.trace("setMessageReaction rejected http=\(httpResponse.statusCode) messageId=\(trimmedMessageId) body=\(bodyPreview.prefix(200))")
                completion(false, nil)
                return
            }

            let payload = data.flatMap { try? JSONSerialization.jsonObject(with: $0, options: []) as? [String: Any] }
            self.trace("setMessageReaction success messageId=\(trimmedMessageId) hasPayload=\(payload != nil)")
            completion(true, payload)
        }.resume()
    }

    func performContactsRequest(username: String, add: Bool, completion: @escaping (Bool, [String]?, String?) -> Void) {
        let endpoint = add ? apiURL("contacts") : apiURL("contacts/\(username.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? username)")
        guard let url = URL(string: endpoint) else {
            completion(false, nil, "Не удалось выполнить операцию")
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = add ? "POST" : "DELETE"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        if !currentDeviceId.isEmpty {
            request.setValue(currentDeviceId, forHTTPHeaderField: "X-Zali-Device-ID")
        }
        if add {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: ["username": username], options: [])
        }

        apiSession.dataTask(with: request) { data, response, error in
            if let error {
                self.trace("CONTACT_REQUEST transport_error add=\(add) username=\(username) err=\(error)")
                completion(false, nil, "Не удалось выполнить операцию")
                return
            }
            guard let httpResponse = response as? HTTPURLResponse else {
                completion(false, nil, "Не удалось выполнить операцию")
                return
            }
            guard (200..<300).contains(httpResponse.statusCode) else {
                let bodyPreview = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                completion(false, nil, bodyPreview.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "\(httpResponse.statusCode)" : bodyPreview)
                return
            }
            guard let data,
                  let payload = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
                completion(true, [], nil)
                return
            }
            let contacts = (payload["contacts"] as? [String]) ?? []
            completion(true, contacts, nil)
        }.resume()
    }

    func performAvatarRequest(mode: String, dataUrl: String?, mimeType: String?, filename: String?, completion: @escaping (Bool, String?, String?) -> Void) {
        let delete = mode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "delete"
        guard let url = URL(string: apiURL("avatar")) else {
            completion(false, nil, "Не удалось выполнить операцию")
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = delete ? "DELETE" : "POST"
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        if !currentDeviceId.isEmpty {
            request.setValue(currentDeviceId, forHTTPHeaderField: "X-Zali-Device-ID")
        }

        if !delete {
            guard let dataUrl,
                  let data = Data(base64Encoded: dataUrl.components(separatedBy: ",").last ?? "") else {
                completion(false, nil, "Invalid avatar data URL")
                return
            }
            let boundary = "Boundary-\(UUID().uuidString)"
            request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
            let bodyURL = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("avatar-\(UUID().uuidString).multipart")
            guard FileManager.default.createFile(atPath: bodyURL.path, contents: nil) else {
                completion(false, nil, "Не удалось выполнить операцию")
                return
            }

            do {
                let handle = try FileHandle(forWritingTo: bodyURL)
                defer { try? handle.close() }
                func write(_ string: String) throws {
                    if let data = string.data(using: .utf8) { try handle.write(contentsOf: data) }
                }
                try write("--\(boundary)\r\n")
                // Имя из страницы: без кавычек и переводов строки, иначе они дописывали
                // свои заголовки в часть multipart.
                let safeFilename = (filename ?? "avatar.png").unicodeScalars
                    .filter { $0 != "\"" && $0 != "\r" && $0 != "\n" && $0 != "\\" }
                    .map(String.init).joined()
                try write(#"Content-Disposition: form-data; name="file"; filename="\#(safeFilename.isEmpty ? "avatar.png" : safeFilename)"\#r\#n"#)
                try write(#"Content-Type: \#(mimeType ?? "image/png")\#r\#n\#r\#n"#)
                try handle.write(contentsOf: data)
                try write("\r\n--\(boundary)--\r\n")
            } catch {
                try? FileManager.default.removeItem(at: bodyURL)
                completion(false, nil, "Не удалось выполнить операцию")
                return
            }

            httpSession.uploadTask(with: request, fromFile: bodyURL) { data, response, error in
                try? FileManager.default.removeItem(at: bodyURL)
                if let error {
                    self.trace("AVATAR_REQUEST transport_error mode=\(mode) err=\(error)")
                    completion(false, nil, "Не удалось выполнить операцию")
                    return
                }
                guard let httpResponse = response as? HTTPURLResponse, (200..<300).contains(httpResponse.statusCode) else {
                    let bodyPreview = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                    completion(false, nil, bodyPreview.isEmpty ? "Не удалось выполнить операцию" : bodyPreview)
                    return
                }
                completion(true, self.currentUsername, nil)
            }.resume()
            return
        }

        apiSession.dataTask(with: request) { data, response, error in
            if let error {
                self.trace("AVATAR_REQUEST transport_error mode=\(mode) err=\(error)")
                completion(false, nil, "Не удалось выполнить операцию")
                return
            }
            guard let httpResponse = response as? HTTPURLResponse, (200..<300).contains(httpResponse.statusCode) else {
                let bodyPreview = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                completion(false, nil, bodyPreview.isEmpty ? "Не удалось выполнить операцию" : bodyPreview)
                return
            }
            completion(true, self.currentUsername, nil)
        }.resume()
    }

    /// A URLSessionDataDelegate that aborts a download as soon as either the server's
    /// declared Content-Length or the actually-received byte count exceeds `maxBytes`,
    /// instead of buffering the full body first — mirrors Windows' content_length()
    /// pre-check plus streamed-byte-counter pattern for the same endpoints.
    private final class SizeCappedDataTaskDelegate: NSObject, URLSessionDataDelegate {
        static let tooLargeErrorDomain = "SizeCappedDataTaskDelegate.tooLarge"

        private let maxBytes: Int
        private let completion: (Data?, URLResponse?, Error?) -> Void
        private var buffer = Data()
        private var response: URLResponse?
        private var finished = false
        /// Keeps the dedicated one-off URLSession (which retains this delegate) alive
        /// for the duration of the request.
        var retainedSession: URLSession?

        init(maxBytes: Int, completion: @escaping (Data?, URLResponse?, Error?) -> Void) {
            self.maxBytes = maxBytes
            self.completion = completion
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            self.response = response
            if response.expectedContentLength > 0, response.expectedContentLength > Int64(maxBytes) {
                completionHandler(.cancel)
                finishTooLarge()
                return
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            buffer.append(data)
            if buffer.count > maxBytes {
                dataTask.cancel()
                finishTooLarge()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            finish(data: error == nil ? buffer : nil, response: response, error: error)
        }

        private func finishTooLarge() {
            let error = NSError(domain: Self.tooLargeErrorDomain, code: 413, userInfo: [NSLocalizedDescriptionKey: "Payload exceeds size cap"])
            finish(data: nil, response: response, error: error)
        }

        private func finish(data: Data?, response: URLResponse?, error: Error?) {
            guard !finished else { return }
            finished = true
            completion(data, response, error)
            retainedSession = nil
        }
    }

    func performAvatarFetch(username: String, completion: @escaping (Bool, [String: Any]?, String?) -> Void) {
        guard let url = URL(string: apiURL("avatar/\(username.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? username)")) else {
            completion(false, nil, "Не удалось загрузить аватар")
            return
        }

        var request = URLRequest(url: url)
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }

        // Same stale-HTTP/2-connection resilience as performApiRequest (see attemptApiRequest):
        // the shared apiSession's connection pool can hand back a half-open socket that just
        // stalls for the full 12s timeout — routinely hit during the post-login request burst.
        // First attempt uses the shared session with a SHORT timeout; on any transport error we
        // retry once on a fresh ephemeral connection. Kept separate from attemptApiRequest
        // because that path stringifies the body, which would corrupt the binary image bytes.
        attemptAvatarFetch(request, username: username, attempt: 1)  { success, payload, error in
            completion(success, payload, error)
        }
    }

    private func attemptAvatarFetch(_ request: URLRequest, username: String, attempt: Int, completion: @escaping (Bool, [String: Any]?, String?) -> Void) {
        let maxAvatarBytes = 2 * 1024 * 1024
        let maxAttempts = 2
        var attemptRequest = request
        attemptRequest.timeoutInterval = attempt == 1 ? 3.0 : 8.0

        let session: URLSession
        if attempt == 1 {
            session = apiSession
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 8.0
            config.waitsForConnectivity = false
            session = URLSession(configuration: config)
        }

        defer {
            // The fresh-connection retry session is one-shot: release it once its
            // task completes instead of leaking it (and its connection) forever.
            if attempt > 1 { session.finishTasksAndInvalidate() }
        }
        session.dataTask(with: attemptRequest) { data, response, error in
            if let error {
                if attempt < maxAttempts {
                    self.trace("LOAD_AVATAR_REQUEST attempt=\(attempt) failed err=\(error.localizedDescription); retrying on fresh connection")
                    self.attemptAvatarFetch(request, username: username, attempt: attempt + 1, completion: completion)
                    return
                }
                self.trace("LOAD_AVATAR_REQUEST transport_error username=\(username) err=\(error)")
                completion(false, nil, "Не удалось загрузить аватар")
                return
            }
            guard let httpResponse = response as? HTTPURLResponse, (200..<300).contains(httpResponse.statusCode), let data else {
                let bodyPreview = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                completion(false, nil, bodyPreview.isEmpty ? "Не удалось загрузить аватар" : bodyPreview)
                return
            }
            guard data.count <= maxAvatarBytes else {
                self.trace("LOAD_AVATAR_REQUEST too_large username=\(username) bytes=\(data.count)")
                completion(false, nil, "Аватар слишком большой")
                return
            }
            let mimeType = httpResponse.value(forHTTPHeaderField: "Content-Type")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "image/png"
            let dataUrl = Self.makeDataURL(data: data, mimeType: mimeType)
            completion(true, [
                "username": username,
                "mimeType": mimeType,
                "dataUrl": dataUrl,
            ], nil)
        }.resume()
    }

    func fetchUsers(completion: @escaping ([String]) -> Void) {
        trace("fetchUsers start user=\(currentUsername)")
        guard let usersURL = URL(string: apiURL("users")) else {
            completion(["Alice", "Bob", currentUsername])
            return
        }

        var request = URLRequest(url: usersURL)
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }

        apiSession.dataTask(with: request) { data, response, error in
            guard error == nil,
                  let httpResponse = response as? HTTPURLResponse,
                  (200..<300).contains(httpResponse.statusCode),
                  let data = data,
                  let users = try? JSONDecoder().decode([String].self, from: data) else {
                self.trace("fetchUsers fallback user=\(self.currentUsername) status=\((response as? HTTPURLResponse)?.statusCode ?? -1) err=\(error?.localizedDescription ?? "nil")")
                completion(["Alice", "Bob", self.currentUsername])
                return
            }

            self.trace("fetchUsers success count=\(users.count) users=\(users.joined(separator: ","))")
            completion(users)
        }.resume()
    }

    func fetchContacts(completion: @escaping ([String]?) -> Void) {
        trace("fetchContacts start user=\(currentUsername)")
        guard let contactsURL = URL(string: apiURL("contacts")) else {
            completion(nil)
            return
        }

        var request = URLRequest(url: contactsURL)
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }

        apiSession.dataTask(with: request) { data, response, error in
            guard error == nil,
                  let httpResponse = response as? HTTPURLResponse,
                  (200..<300).contains(httpResponse.statusCode),
                  let data = data,
                  let payload = try? JSONDecoder().decode([String: [String]].self, from: data) else {
                self.trace("fetchContacts fallback status=\((response as? HTTPURLResponse)?.statusCode ?? -1) err=\(error?.localizedDescription ?? "nil")")
                completion(nil)
                return
            }

            let contacts = payload["contacts"] ?? []
            self.trace("fetchContacts success count=\(contacts.count) contacts=\(contacts.joined(separator: ","))")
            completion(contacts)
        }.resume()
    }

    func performApiRequest(method: String, path: String, headers: [String: String], body: String?, timeoutMs: Double, completion: @escaping (Int, String?, String?, [String: String]?, String?) -> Void) {
        // %2e: «/api/%2e%2e/…» после нормализации URL уходит за /api/ с тем же токеном
        // (Android это уже отсекал; аудит 2026-11-19).
        let forbiddenPathTokens = ["..", "%2F", "%2f", "%5C", "%5c", "%2E", "%2e"]
        guard path.hasPrefix("/api/"), !forbiddenPathTokens.contains(where: path.contains) else {
            completion(0, nil, nil, nil, "Некорректный путь запроса")
            return
        }
        guard let url = URL(string: "\(serverURL)\(path)") else {
            completion(0, nil, nil, nil, "Некорректный путь запроса")
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = method
        if let authToken, !authToken.isEmpty {
            request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        for (key, value) in headers {
            request.setValue(value, forHTTPHeaderField: key)
        }
        if let body {
            request.httpBody = body.data(using: .utf8)
        }

        // Force a brand-new connection on retry — the shared apiSession's HTTP/2
        // connection pool can hand back a half-open connection that just stalls, and
        // reusing that same session/pool on retry would hit the identical stall again.
        //
        // The first attempt gets a SHORT timeout, not half the total budget: a stale
        // pooled connection doesn't mean the server is slow, it means this particular
        // socket is dead, so waiting several seconds to find that out just delays the
        // fresh-connection retry that was going to succeed quickly anyway. Confirmed
        // live: with an even 50/50 split (e.g. 4s/4s of an 8s budget) a UI action like
        // "add contact" routinely burned the entire first-attempt timeout on a stale
        // connection before succeeding on attempt 2, making a sub-second operation
        // visibly take ~5s. The final attempt still gets the bulk of the budget so a
        // genuinely slow-but-working request isn't cut short.
        let maxAttempts = 2
        let totalBudget = timeoutMs / 1000.0
        let firstAttemptTimeout = min(2.0, totalBudget * 0.4)
        let finalAttemptTimeout = max(totalBudget - firstAttemptTimeout, 3.0)
        attemptApiRequest(request, attempt: 1, maxAttempts: maxAttempts, perAttemptTimeout: firstAttemptTimeout, finalAttemptTimeout: finalAttemptTimeout, completion: completion)
    }

    private func attemptApiRequest(_ request: URLRequest, attempt: Int, maxAttempts: Int, perAttemptTimeout: TimeInterval, finalAttemptTimeout: TimeInterval, completion: @escaping (Int, String?, String?, [String: String]?, String?) -> Void) {
        var attemptRequest = request
        attemptRequest.timeoutInterval = perAttemptTimeout

        let session: URLSession
        if attempt == 1 {
            session = apiSession
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = perAttemptTimeout
            config.waitsForConnectivity = false
            session = URLSession(configuration: config)
        }

        defer {
            // One-shot fresh-connection session — see attemptAvatarFetch.
            if attempt > 1 { session.finishTasksAndInvalidate() }
        }
        session.dataTask(with: attemptRequest) { [weak self] data, response, error in
            guard let self else { return }
            if let error {
                if attempt < maxAttempts {
                    let nextAttempt = attempt + 1
                    let nextTimeout = nextAttempt == maxAttempts ? finalAttemptTimeout : perAttemptTimeout
                    self.trace("performApiRequest attempt=\(attempt) failed err=\(error.localizedDescription); retrying on fresh connection")
                    self.attemptApiRequest(request, attempt: nextAttempt, maxAttempts: maxAttempts, perAttemptTimeout: nextTimeout, finalAttemptTimeout: finalAttemptTimeout, completion: completion)
                    return
                }
                completion(0, nil, nil, nil, error.localizedDescription)
                return
            }
            let httpResponse = response as? HTTPURLResponse
            let status = httpResponse?.statusCode ?? 0
            var respHeaders: [String: String] = [:]
            httpResponse?.allHeaderFields.forEach { key, value in
                respHeaders[String(describing: key)] = String(describing: value)
            }
            // Бинарь не проходит через строковое поле, и здесь это было особенно
            // тихо: `String(data:encoding:.utf8)` возвращает nil на первом же байте
            // PNG, который не является валидным UTF-8, — то есть тело приезжало в
            // вебвью ПУСТЫМ, `res.blob()` отдавал Blob нулевого размера, а
            // `loadServerAsset` трактовал это как «ассета нет» и молча рисовал
            // букву вместо иконки сервера. Текстовые ответы едут прежним полем,
            // всё остальное — base64 (`bodyBase64`); оба разбирает
            // `nativeApiResponse()` в web/src/interface/api.js.
            let contentType = httpResponse?.value(forHTTPHeaderField: "Content-Type")
            if NetworkService.isTextualContentType(contentType) {
                completion(status, data.flatMap { String(data: $0, encoding: .utf8) }, nil, respHeaders, nil)
            } else {
                completion(status, nil, (data ?? Data()).base64EncodedString(), respHeaders, nil)
            }
        }.resume()
    }

    /// Можно ли отдать это тело в вебвью строкой без потерь.
    ///
    /// Правило одно на все оболочки (Android `NativeBridge.isTextualContentType`,
    /// Windows `native/api::is_textual_content_type`) — иначе одна и та же ссылка
    /// приезжала бы текстом на одной платформе и base64 на другой.
    ///
    /// Отсутствующий Content-Type считается текстом: так вели себя все ответы до
    /// появления этой развилки, и менять это для эндпойнтов, которые тип не ставят,
    /// незачем.
    static func isTextualContentType(_ value: String?) -> Bool {
        let typeOnly = (value ?? "")
            .split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
            .first
            .map(String.init)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        if typeOnly.isEmpty { return true }
        if typeOnly.hasPrefix("text/") { return true }
        if typeOnly.hasSuffix("+json") || typeOnly.hasSuffix("+xml") { return true }
        return [
            "application/json",
            "application/javascript",
            "application/xml",
            "application/x-www-form-urlencoded",
        ].contains(typeOnly)
    }

    struct RemoteMessageRecord: Codable {
        let id: String
        let clientId: String?
        let client_id: String?
        let sender: String
        let receiver: String
        let filename: String
        let timestamp: String
        let keyVersion: Int?
        let key_version: Int?
        let serverId: String?
        let channelId: String?
        let server_id: String?
        let channel_id: String?
        let reactions: [RemoteReactionSummary]?
        let myReactions: [String]?
        /// Архив целиком (base64), если историю запросили с `inlineArchives=true`
        /// и он влез в бюджет страницы — тогда GET /api/download/:id не нужен.
        let inlineArchive: String?
    }

    struct RemoteReactionSummary: Codable {
        let emoji: String
        let count: Int
    }

    // completion carries `ok`: true only when the whole history was fetched cleanly.
    // false means a page failed (auth/HTTP/decode) — callers must NOT treat the
    // (possibly empty) list as authoritative, or a transient error wipes the view.
    // `inlineArchives`: попросить небольшие архивы прямо в ответе истории
    // (server/src/messages.rs) — иначе каждая строка, которой нет в кэше
    // расшифрованных, стоит отдельного GET /api/download/:id.
    /// Размер окна переписки: сколько самых новых сообщений шелл отдаёт вебу на открытие и обновление.
    /// Полной выгрузки больше нет — её цена росла вместе с историей. Старее окна — страница с `offset`.
    static let historyWindowSize = 40

    func fetchMessages(for user: String, inlineArchives: Bool = false, offset: Int = 0, limit: Int = NetworkService.historyWindowSize, completion: @escaping ([RemoteMessageRecord], Bool) -> Void) {
        // Encode `/` too: a username is a single path segment, so a stray slash must not inject segments.
        let encodedUser = user.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? user
        fetchHistoryPage(path: "messages/\(encodedUser)", name: "fetchMessages", limit: limit, offset: offset, inlineArchives: inlineArchives, completion: completion)
    }

    func fetchServerMessages(serverId: String, channelId: String, inlineArchives: Bool = false, offset: Int = 0, limit: Int = NetworkService.historyWindowSize, completion: @escaping ([RemoteMessageRecord], Bool) -> Void) {
        let sid = serverId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? serverId
        let cid = channelId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? channelId
        fetchHistoryPage(path: "servers/\(sid)/channels/\(cid)/messages", name: "fetchServerMessages", limit: limit, offset: offset, inlineArchives: inlineArchives, completion: completion)
    }

    /// Одна страница истории: самые новые сначала (`newest_first`), в ответе — по возрастанию времени.
    private func fetchHistoryPage(
        path: String,
        name: String,
        limit: Int,
        offset: Int,
        inlineArchives: Bool,
        completion: @escaping ([RemoteMessageRecord], Bool) -> Void
    ) {
        trace("\(name) page start limit=\(limit) offset=\(offset)")
        guard var components = URLComponents(string: apiURL(path)) else {
            completion([], false)
            return
        }
        components.queryItems = [
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "offset", value: String(offset)),
            URLQueryItem(name: "newest_first", value: "true")
        ]
        if inlineArchives {
            components.queryItems?.append(URLQueryItem(name: "inlineArchives", value: "true"))
        }
        guard let url = components.url else {
            completion([], false)
            return
        }

        var request = URLRequest(url: url)
        addHistoryHeaders(to: &request)

        httpSession.dataTask(with: request) { data, response, error in
            guard error == nil,
                  let httpResponse = response as? HTTPURLResponse,
                  (200..<300).contains(httpResponse.statusCode),
                  let data = data else {
                self.trace("\(name) fallback http=\((response as? HTTPURLResponse)?.statusCode ?? -1) err=\(error?.localizedDescription ?? "nil")")
                completion([], false)
                return
            }
            guard let messages = try? JSONDecoder().decode([RemoteMessageRecord].self, from: data) else {
                self.trace("\(name) decode failed bytes=\(data.count)")
                completion([], false)
                return
            }
            self.trace("\(name) page success offset=\(offset) count=\(messages.count)")
            completion(Array(messages.reversed()), true)
        }.resume()
    }
    
    /// Retries transient download failures (mirrors Windows' retry_with_backoff(3),
    /// 250ms/500ms/... capped at 2s). 403 (forbidden) and 413 (too-large sentinel) are
    /// permanent conditions — retrying them would just waste 3 round-trips, so only the
    /// live WS-push path (which previously dropped the message on any single failure)
    /// gets this; history replay already has its own attempt loop in WebView.swift.
    /// `inlineArchive` — архив, приехавший прямо в кадре доставки (server/src/messages.rs).
    /// Тогда скачивать нечего: это целый круг до сервера на каждое входящее сообщение,
    /// а на остывшем пуле ещё и TLS-рукопожатие поверх него (замер 2026-09-16: 155 мс
    /// по живому соединению против 390 мс по холодному). Файл кладём туда же, куда его
    /// положил бы загрузчик, и удаляет его тот же самый вызывающий код.
    /// id сообщения приходит от сервера (в т. ч. «своего»), а идёт в путь временного
    /// файла и в URL: только буквы, цифры, `-` и `_` (аудит 2026-11-18).
    static func isSafeMessageId(_ value: String) -> Bool {
        !value.isEmpty && value.count <= 128
            && value.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_" }
    }

    func downloadMessageWithRetry(messageId: String, inlineArchive: String? = nil, attempt: Int = 1, completion: @escaping (URL?, Int?) -> Void) {
        guard Self.isSafeMessageId(messageId) else {
            trace("downloadMessage rejected unsafe id")
            completion(nil, 400)
            return
        }
        if attempt == 1, let inlineURL = writeInlineArchive(messageId: messageId, inlineArchive: inlineArchive) {
            completion(inlineURL, nil)
            return
        }
        downloadMessage(messageId: messageId) { [weak self] fileURL, statusCode in
            if fileURL != nil || statusCode == 403 || statusCode == 413 || attempt >= 3 {
                completion(fileURL, statusCode)
                return
            }
            let delayMs = min(250 * (1 << (attempt - 1)), 2000)
            self?.trace("downloadMessage retry id=\(messageId) nextAttempt=\(attempt + 1) delayMs=\(delayMs)")
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(delayMs)) {
                self?.downloadMessageWithRetry(messageId: messageId, attempt: attempt + 1, completion: completion)
            }
        }
    }

    /// Архив, приехавший прямо в кадре доставки или в ответе истории
    /// (`inlineArchive`, server/src/messages.rs), — во временный файл, туда же,
    /// куда его положил бы загрузчик; удаляет его тот же вызывающий код.
    /// nil — поля нет или оно битое: тогда качаем как обычно.
    func writeInlineArchive(messageId: String, inlineArchive: String?) -> URL? {
        guard let encoded = inlineArchive?.trimmingCharacters(in: .whitespacesAndNewlines),
              !encoded.isEmpty,
              let data = Data(base64Encoded: encoded),
              !data.isEmpty else { return nil }
        let inlineURL = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("\(messageId)-\(UUID().uuidString).zali")
        guard (try? data.write(to: inlineURL)) != nil else {
            trace("downloadMessage inline write failed id=\(messageId) — falling back to download")
            return nil
        }
        trace("downloadMessage inline id=\(messageId) bytes=\(data.count)")
        return inlineURL
    }

    func downloadMessage(messageId: String, progress: ((Int64, Int64) -> Void)? = nil, completion: @escaping (URL?, Int?) -> Void) {
        trace("downloadMessage start id=\(messageId)")
        guard let downloadURL = URL(string: apiURL("download/\(messageId)")) else {
            completion(nil, nil)
            return
        }

        var request = URLRequest(url: downloadURL)
        addHistoryHeaders(to: &request)

	        let progressToken = TransferProgressToken()
	        let task = httpSession.downloadTask(with: request) { sourceURL, response, error in
	            progressToken.observation = nil
	            guard let httpResponse = response as? HTTPURLResponse,
	                  (200..<300).contains(httpResponse.statusCode),
	                  let sourceURL = sourceURL,
	                  error == nil else {
	                self.trace("downloadMessage failed id=\(messageId) http=\((response as? HTTPURLResponse)?.statusCode ?? -1) err=\(error?.localizedDescription ?? "nil")")
	                completion(nil, (response as? HTTPURLResponse)?.statusCode)
	                return
	            }
	            
	            let maxMessageFileBytes = 512 * 1024 * 1024
	            // Unique per download: two concurrent downloads of the SAME message id
	            // (e.g. a history reload racing a WS-triggered fetch) previously shared
	            // "\(messageId).zali" and clobbered/deleted each other's file mid-use.
	            // Callers are responsible for deleting the returned URL when done.
	            let tempFileURL = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("\(messageId)-\(UUID().uuidString).zali")
	            do {
	                try? FileManager.default.removeItem(at: tempFileURL)
	                try FileManager.default.moveItem(at: sourceURL, to: tempFileURL)
	                let bytes = (try? FileManager.default.attributesOfItem(atPath: tempFileURL.path)[.size] as? NSNumber)?.intValue ?? 0
	                guard bytes <= maxMessageFileBytes else {
	                    self.trace("downloadMessage too_large id=\(messageId) bytes=\(bytes)")
	                    try? FileManager.default.removeItem(at: tempFileURL)
	                    // 413 (Payload Too Large) is a sentinel, not a real HTTP status from the
	                    // server — callers use it to skip pointless retries for a permanent condition.
	                    completion(nil, 413)
	                    return
	                }
	                self.trace("downloadMessage saved id=\(messageId) bytes=\(bytes) path=\(tempFileURL.path)")
	                completion(tempFileURL, nil)
	            } catch {
                self.trace("downloadMessage save failed id=\(messageId) err=\(error)")
                completion(nil, nil)
            }
        }
        progressToken.observation = observeTransferProgress(of: task, report: progress)
        task.resume()
    }

    private static func makeDataURL(data: Data, mimeType: String) -> String {
        let base64 = data.base64EncodedString()
        return "data:\(mimeType);base64,\(base64)"
    }

    /// archivePath comes from message.json inside a peer-authored archive and is
    /// never validated by the SDK (only extracted entry NAMES are) — reject
    /// absolute paths and ".." components so a malicious value can't make the
    /// client read an arbitrary local file into the message payload. Mirrors the
    /// Windows shell's check in native/messages.rs.
    static func safeAttachmentURL(tempDir: String, archivePath: String) -> URL? {
        guard !archivePath.isEmpty, !archivePath.hasPrefix("/"), !archivePath.hasPrefix("~") else { return nil }
        let components = archivePath.split(separator: "/")
        guard !components.isEmpty, components.allSatisfy({ $0 != ".." }) else { return nil }
        return URL(fileURLWithPath: tempDir).appendingPathComponent(archivePath)
    }
    
    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        trace("ws didClose code=\(closeCode.rawValue) reasonBytes=\(reason?.count ?? 0)")
        connectionQueue.async { [weak self] in
            guard let self else { return }
            if self.voiceWebSocketTask === webSocketTask {
                self.voiceWebSocketTask = nil
                self.scheduleVoiceReconnect(reason: "didCloseWith", generation: self.voiceConnectionGeneration)
                return
            }
            guard self.webSocketTask === webSocketTask else {
                self.trace("ws didClose ignored for stale task")
                return
            }
            self.heartbeatWorkItem?.cancel()
            self.heartbeatWorkItem = nil
            self.pingTimeoutWorkItem?.cancel()
            self.pingTimeoutWorkItem = nil
            self.webSocketTask = nil
            // onWebSocketDisconnected is fired centrally inside scheduleReconnect now.
            self.scheduleReconnect(reason: "didCloseWith", generation: self.connectionGeneration)
        }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol `protocol`: String?) {
        connectionQueue.async { [weak self] in
            guard let self else { return }
            if self.voiceWebSocketTask === webSocketTask {
                self.voiceReconnectStableToken += 1
                let token = self.voiceReconnectStableToken
                self.connectionQueue.asyncAfter(deadline: .now() + NetworkService.stableAfter) { [weak self] in
                    if let self, token == self.voiceReconnectStableToken { self.voiceReconnectAttempt = 0 }
                }
                self.trace("voice ws didOpen user=\(self.currentUsername)")
                let generation = self.voiceConnectionGeneration
                self.emitVoiceTransportState("up", reason: "connected")
                self.flushVoicePendingQueue(generation: generation)
                self.scheduleVoiceHeartbeat(generation: generation)
                return
            }
            guard self.webSocketTask === webSocketTask else {
                self.trace("ws didOpen ignored for stale task")
                return
            }
            self.reconnectStableToken += 1
            let stableToken = self.reconnectStableToken
            self.connectionQueue.asyncAfter(deadline: .now() + NetworkService.stableAfter) { [weak self] in
                if let self, stableToken == self.reconnectStableToken { self.reconnectAttempt = 0 }
            }
            // Сервер мог перезапуститься — активность сообщается заново (reportDeviceIdle).
            self.lastReportedActivityAt = nil
            let proto = `protocol` ?? "nil"
            self.trace("ws didOpen protocol=\(proto) user=\(self.currentUsername)")
            DispatchQueue.main.async {
                self.onWebSocketConnected?()
            }
            self.scheduleHeartbeat(generation: self.connectionGeneration)
        }
    }
}
