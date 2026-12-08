import CryptoKit
import Foundation

/// Байты вложений из кеша сообщений — по файлу на вложение, рядом с файлом кеша
/// (`MessageCache/<аккаунт>.att/`), а не внутри него.
///
/// Раньше веб-слой отдавал кеш одной строкой вместе с байтами всех вложений (base64 в
/// `dataUrl`), а при запуске оболочка читала и разбирала этот файл на главном потоке и
/// вставляла его в страницу литералом. На живой машине файл дорос до 221 МБ (пять видео
/// и файлов по 30–40 МБ): ~0,5 с в Swift и ~2,5 с разбора в WebKit до старта страницы на
/// каждом запуске, плюс та же строка через мост при сохранениях. Теперь в кеше только
/// текст, а байты страница забирает после запуска по одному вложению (`ATTACHMENT_STORE`,
/// op `get`) и пишет один раз (`put`) — веб-часть в `storage.js`, `restoreNativeAttachmentBytes`.
///
/// Ключ — тройной ключ веб-слоя `id#позиция#имя` (attachmentStorageKey без префикса
/// аккаунта: аккаунт — это папка). Имя файла — SHA-256 ключа, сам ключ лежит рядом в
/// `.key`: имя вложения в путь не попадает. Значение — data URL как есть; принимается и
/// отдаётся только строка без `"`, `\` и управляющих символов (`isSafeDataURL`), поэтому
/// ответ страница получает в кавычках без повторного кодирования мегабайт.
///
/// Все вызовы, кроме `has`, — на messageCacheIOQueue NetworkService (последовательная):
/// перенос байтов из старого кеша (`extractPayloads`) заканчивается раньше, чем страница
/// спросит список, и раньше, чем она перезапишет файл кеша текстовой копией.
final class AttachmentStore {
    static let shared = AttachmentStore()

    private let lock = NSLock()
    /// Ключи по папке аккаунта; заполняются при первом обращении, дальше — put/drop.
    private var known: [String: Set<String>] = [:]

    private static let baseDirectory: URL? = {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        return base
            .appendingPathComponent("ZaliMessenger", isDirectory: true)
            .appendingPathComponent("MessageCache", isDirectory: true)
    }()

    static func directory(storageKey: String) -> URL? {
        let safe = String(storageKey.map { ch -> Character in
            ch.isLetter || ch.isNumber || ch == "_" || ch == "-" || ch == "." ? ch : "_"
        })
        return baseDirectory?.appendingPathComponent(safe + ".att", isDirectory: true)
    }

    private static func fileStem(_ key: String) -> String {
        SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// data URL, который можно вставить в скрипт между кавычками как есть: печатный ASCII
    /// без `"` и `\`. base64 и заголовок `data:<mime>;base64,` в это укладываются целиком.
    static func isSafeDataURL(_ value: String) -> Bool {
        guard value.hasPrefix("data:") else { return false }
        let scan: (UnsafeBufferPointer<UInt8>) -> Bool = { bytes in
            for byte in bytes where byte < 0x20 || byte > 0x7e || byte == 0x22 || byte == 0x5c {
                return false
            }
            return true
        }
        if let result = value.utf8.withContiguousStorageIfAvailable(scan) { return result }
        return Array(value.utf8).withUnsafeBufferPointer(scan)
    }

    /// Ключи, у которых лежат байты. Перечисление папки — под замком, один раз на аккаунт.
    func keys(storageKey: String) -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return loadedKeys(storageKey: storageKey)
    }

    /// Только под `lock`.
    private func loadedKeys(storageKey: String) -> Set<String> {
        if let cached = known[storageKey] { return cached }
        var found = Set<String>()
        let fm = FileManager.default
        if let dir = Self.directory(storageKey: storageKey),
           let names = try? fm.contentsOfDirectory(atPath: dir.path) {
            for name in names where name.hasSuffix(".key") {
                let stem = String(name.dropLast(4))
                guard fm.fileExists(atPath: dir.appendingPathComponent(stem + ".dataurl").path),
                      let key = try? String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8),
                      !key.isEmpty, Self.fileStem(key) == stem else { continue }
                found.insert(key)
            }
        }
        known[storageKey] = found
        return found
    }

    func has(storageKey: String, key: String) -> Bool {
        guard !key.isEmpty else { return false }
        return keys(storageKey: storageKey).contains(key)
    }

    /// Записывает байты вложения. Байты под одним ключом не меняются: файл того же
    /// размера уже лежит — запись пропускается.
    @discardableResult
    func put(storageKey: String, key: String, dataUrl: String) -> Bool {
        guard !key.isEmpty, Self.isSafeDataURL(dataUrl), let dir = Self.directory(storageKey: storageKey) else { return false }
        let stem = Self.fileStem(key)
        let payloadURL = dir.appendingPathComponent(stem + ".dataurl")
        let fm = FileManager.default
        if has(storageKey: storageKey, key: key),
           let size = (try? fm.attributesOfItem(atPath: payloadURL.path))?[.size] as? NSNumber,
           size.intValue == dataUrl.utf8.count {
            return true
        }
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data(dataUrl.utf8).write(to: payloadURL, options: .atomic)
            // Ключ — вторым: без него файл байтов при перечислении не считается.
            try Data(key.utf8).write(to: dir.appendingPathComponent(stem + ".key"), options: .atomic)
        } catch {
            return false
        }
        lock.lock()
        var set = loadedKeys(storageKey: storageKey)
        set.insert(key)
        known[storageKey] = set
        lock.unlock()
        return true
    }

    func get(storageKey: String, key: String) -> String? {
        guard !key.isEmpty, let dir = Self.directory(storageKey: storageKey),
              let data = try? Data(contentsOf: dir.appendingPathComponent(Self.fileStem(key) + ".dataurl"), options: .mappedIfSafe),
              let text = String(data: data, encoding: .utf8),
              Self.isSafeDataURL(text) else { return nil }
        return text
    }

    /// Удаляет байты названных вложений (сообщение удалено или вложения больше нет).
    @discardableResult
    func drop(storageKey: String, keys: [String]) -> Int {
        guard let dir = Self.directory(storageKey: storageKey) else { return 0 }
        let fm = FileManager.default
        var removed = 0
        lock.lock()
        var set = loadedKeys(storageKey: storageKey)
        for key in keys where !key.isEmpty {
            let stem = Self.fileStem(key)
            try? fm.removeItem(at: dir.appendingPathComponent(stem + ".key"))
            try? fm.removeItem(at: dir.appendingPathComponent(stem + ".dataurl"))
            if set.remove(key) != nil { removed += 1 }
        }
        known[storageKey] = set
        lock.unlock()
        return removed
    }

    /// Папки удалены целиком (CLEAR_LOCAL_DATA): память о ключах — тоже.
    func forgetAll() {
        lock.lock()
        known = [:]
        lock.unlock()
    }

    /// Перенос из старого кеша: байты вложений уходят в файлы, в JSON остаются пустые
    /// `dataUrl`. `nil` — переносить нечего (байтов в файле нет) или файл не разобрался.
    /// Ключ — как у веб-слоя: `id` сообщения (или `clientId`), позиция, имя.
    func extractPayloads(fromCacheData data: Data, storageKey: String) -> (lite: String, moved: Int, dropped: Int)? {
        guard data.range(of: Data(#""dataUrl":"data:"#.utf8)) != nil
                || data.range(of: Data(#""data_url":"data:"#.utf8)) != nil else { return nil }
        guard let root = (try? JSONSerialization.jsonObject(with: data, options: [.mutableContainers])) as? NSMutableDictionary else {
            return nil
        }
        var moved = 0
        var dropped = 0
        for storeKey in ["chats", "serverChats"] {
            guard let store = root[storeKey] as? NSMutableDictionary else { continue }
            for case let messages as NSMutableArray in store.allValues {
                for case let message as NSMutableDictionary in messages {
                    guard let attachments = message["attachments"] as? NSMutableArray else { continue }
                    let rawId = (message["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (message["clientId"] as? String) ?? ""
                    let messageId = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
                    for (index, element) in attachments.enumerated() {
                        guard let attachment = element as? NSMutableDictionary else { continue }
                        let name = (attachment["name"] as? String) ?? ""
                        for field in ["dataUrl", "data_url"] {
                            guard let payload = attachment[field] as? String, payload.hasPrefix("data:") else { continue }
                            if !messageId.isEmpty, put(storageKey: storageKey, key: "\(messageId)#\(index)#\(name)", dataUrl: payload) {
                                moved += 1
                            } else {
                                dropped += 1
                            }
                            attachment[field] = ""
                        }
                    }
                }
            }
        }
        guard let lite = zaliJSONString(root) else { return nil }
        return (lite, moved, dropped)
    }
}
