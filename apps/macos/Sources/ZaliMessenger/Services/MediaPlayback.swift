import Foundation
import WebKit

/// Воспроизведение крупного видео из сообщения (DOWNLOAD_MESSAGE_ATTACHMENT, режим `play`).
///
/// Видео больше INLINE_ATTACHMENT_MAX_BYTES в веб не едет. Расшифрованный файл переносится в
/// кеш, а веб получает адрес `zali-media://media/<токен>`. Эту схему отдаёт WKURLSchemeHandler
/// и поддерживает `Range`, поэтому `<video>` читает файл по частям и перематывает без загрузки
/// целиком. Токен случайный (UUID), путь берётся из реестра, а не из адреса.
/// Зеркало: `apps/windows/src/native/playback.rs`, Android — `MediaPlayback` в `NativeBridge.kt`.
final class MediaPlayback: NSObject, WKURLSchemeHandler {
    static let shared = MediaPlayback()
    static let scheme = "zali-media"
    /// Один отрезок ответа — 4 МиБ; браузер просит следующий сам.
    private static let chunk = 4 * 1024 * 1024
    /// Сколько расшифрованных видео держать на диске; старые удаляются первыми.
    private static let cacheBudget: Int64 = 2 * 1024 * 1024 * 1024

    private struct Entry {
        let path: URL
        let mime: String
        let size: Int64
        let key: String
    }

    private let lock = NSLock()
    private var byToken: [String: Entry] = [:]
    private var byKey: [String: String] = [:]
    private var order: [String] = []

    private static var cacheDir: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        return base.appendingPathComponent("ZaliMessenger", isDirectory: true)
            .appendingPathComponent("media-cache", isDirectory: true)
    }

    /// Кеш прошлого запуска не нужен: реестр токенов в памяти и вместе с ним пропадает.
    func clearCache() {
        lock.lock()
        byToken = [:]
        byKey = [:]
        order = []
        lock.unlock()
        try? FileManager.default.removeItem(at: Self.cacheDir)
    }

    /// Адрес уже расшифрованного вложения: повторное нажатие не качает и не расшифровывает заново.
    func existing(key: String) -> (url: String, mime: String)? {
        lock.lock()
        defer { lock.unlock() }
        guard let token = byKey[key], let entry = byToken[token],
              FileManager.default.fileExists(atPath: entry.path.path) else { return nil }
        return ("\(Self.scheme)://media/\(token)", entry.mime)
    }

    /// Переносит расшифрованный файл в кеш и регистрирует его. Возвращает адрес для веба.
    func adopt(source: URL, key: String, mime: String) throws -> String {
        let fm = FileManager.default
        try fm.createDirectory(at: Self.cacheDir, withIntermediateDirectories: true)
        let token = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let path = Self.cacheDir.appendingPathComponent(token)
        do {
            try fm.moveItem(at: source, to: path)
        } catch {
            try fm.copyItem(at: source, to: path)
        }
        let size = ((try? fm.attributesOfItem(atPath: path.path))?[.size] as? NSNumber)?.int64Value ?? 0

        lock.lock()
        defer { lock.unlock() }
        if let previous = byKey[key] {
            if let old = byToken.removeValue(forKey: previous) { try? fm.removeItem(at: old.path) }
            order.removeAll { $0 == previous }
        }
        byKey[key] = token
        byToken[token] = Entry(path: path, mime: mime, size: size, key: key)
        order.append(token)

        // Бюджет: вытесняем самые старые, текущее видео не трогаем.
        while order.count > 1, byToken.values.reduce(Int64(0), { $0 + $1.size }) > Self.cacheBudget {
            let oldest = order.removeFirst()
            if let entry = byToken.removeValue(forKey: oldest) {
                byKey.removeValue(forKey: entry.key)
                try? fm.removeItem(at: entry.path)
            }
        }
        return "\(Self.scheme)://media/\(token)"
    }

    // MARK: WKURLSchemeHandler

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        // Ответ строится синхронно на главном потоке (как и stop), поэтому гонки с отменой нет.
        guard let url = urlSchemeTask.request.url else {
            return finish(urlSchemeTask, url: nil, status: 404, mime: "text/plain", body: Data())
        }
        let token = url.lastPathComponent
        lock.lock()
        let entry = byToken[token]
        lock.unlock()
        guard let entry, entry.size > 0 else {
            return finish(urlSchemeTask, url: url, status: 404, mime: "text/plain", body: Data())
        }
        let start: Int64
        let requestedEnd: Int64
        if let range = urlSchemeTask.request.value(forHTTPHeaderField: "Range") {
            guard let bounds = Self.parseRange(range, size: entry.size) else {
                return finish(urlSchemeTask, url: url, status: 416, mime: "text/plain", body: Data(), extra: ["Content-Range": "bytes */\(entry.size)"])
            }
            (start, requestedEnd) = bounds
        } else {
            (start, requestedEnd) = (0, entry.size - 1)
        }
        let end = min(requestedEnd, start + Int64(Self.chunk) - 1)
        guard let handle = try? FileHandle(forReadingFrom: entry.path) else {
            return finish(urlSchemeTask, url: url, status: 404, mime: "text/plain", body: Data())
        }
        defer { try? handle.close() }
        do {
            try handle.seek(toOffset: UInt64(start))
            let data = try handle.read(upToCount: Int(end - start + 1)) ?? Data()
            finish(urlSchemeTask, url: url, status: 206, mime: entry.mime, body: data, extra: [
                "Accept-Ranges": "bytes",
                "Content-Range": "bytes \(start)-\(start + Int64(data.count) - 1)/\(entry.size)",
            ])
        } catch {
            finish(urlSchemeTask, url: url, status: 500, mime: "text/plain", body: Data())
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}

    private func finish(_ task: WKURLSchemeTask, url: URL?, status: Int, mime: String, body: Data, extra: [String: String] = [:]) {
        var headers = extra
        headers["Content-Type"] = mime
        headers["Content-Length"] = String(body.count)
        headers["Cache-Control"] = "no-store"
        guard let response = HTTPURLResponse(url: url ?? URL(string: "\(Self.scheme)://media/")!,
                                             statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else {
            return task.didFailWithError(URLError(.badServerResponse))
        }
        task.didReceive(response)
        if !body.isEmpty { task.didReceive(body) }
        task.didFinish()
    }

    /// Первый диапазон из `bytes=a-b`, `bytes=a-`, `bytes=-n`. Несколько диапазонов не поддерживаем.
    static func parseRange(_ value: String, size: Int64) -> (Int64, Int64)? {
        guard size > 0 else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("bytes=") else { return nil }
        let spec = String(trimmed.dropFirst("bytes=".count))
        guard let first = spec.split(separator: ",").first?.trimmingCharacters(in: .whitespaces),
              let dash = first.firstIndex(of: "-") else { return nil }
        let from = String(first[..<dash])
        let to = String(first[first.index(after: dash)...])
        if from.isEmpty {
            guard let suffix = Int64(to), suffix > 0 else { return nil }
            let n = min(suffix, size)
            return (size - n, size - 1)
        }
        guard let start = Int64(from), start >= 0, start < size else { return nil }
        let end: Int64
        if to.isEmpty {
            end = size - 1
        } else {
            guard let parsed = Int64(to) else { return nil }
            end = min(parsed, size - 1)
        }
        guard end >= start else { return nil }
        return (start, end)
    }
}
