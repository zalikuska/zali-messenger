import Foundation

/// Дельта-доставка истории личных чатов и каналов — парная реализация
/// `apps/windows/src/native/history_delta.rs`, та же схема.
///
/// Раньше каждое обновление переписки расшифровывало ВСЕ её сообщения и отдавало
/// веб-странице одним `loadHistory([...])` — у переписки с фото это сотни мегабайт
/// base64 на каждый проход. Теперь шелл помнит отпечаток каждой записи, которую отдал
/// этой загрузке страницы (`historyPage` из запроса веба), и расшифровывает и отдаёт
/// только новые и изменённые. Отпечаток набора ключей меняет всё сразу: запись, которую
/// прежний ключ не открыл, новый может открыть. Записи, которые не расшифровались, не
/// отмечаются — отдадут снова.
final class HistoryDelta {
    private struct ScopeState {
        var page = ""
        var epoch = 0
        var delivered: [String: Int] = [:]
    }

    // Hasher сидится на процесс — отпечатки сравниваются только внутри одного запуска,
    // этого достаточно.
    private static let lock = NSLock()
    private static var states: [String: ScopeState] = [:]

    private let scope: String
    private let page: String
    private let epoch: Int
    /// Отпечатки всех записей выборки по id — отмечаются только реально отданные.
    private let fingerprints: [String: Int]

    private init(scope: String, page: String, epoch: Int, fingerprints: [String: Int]) {
        self.scope = scope
        self.page = page
        self.epoch = epoch
        self.fingerprints = fingerprints
    }

    /// Отпечаток набора ключей: текущий ключ, аккаунт и все ключи переписок.
    static func keyEpoch(currentKey: String, username: String, conversationKeys: [String: String]) -> Int {
        var hasher = Hasher()
        hasher.combine(currentKey)
        hasher.combine(username)
        for (peer, key) in conversationKeys.sorted(by: { $0.key < $1.key }) {
            hasher.combine(peer)
            hasher.combine(key)
        }
        return hasher.finalize()
    }

    /// Решение для одной загрузки: индексы записей, которые надо расшифровать и отдать,
    /// и объект, которым потом отметить отданное. Без `page` отдаётся всё.
    static func begin(
        scope: String,
        page rawPage: String,
        epoch: Int,
        records: [NetworkService.RemoteMessageRecord]
    ) -> (HistoryDelta, [Int]) {
        let page = rawPage.trimmingCharacters(in: .whitespacesAndNewlines)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        var fingerprints: [String: Int] = [:]
        for record in records {
            let id = record.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty else { continue }
            var hasher = Hasher()
            hasher.combine(epoch)
            hasher.combine((try? encoder.encode(record)) ?? Data())
            fingerprints[id] = hasher.finalize()
        }
        let delta = HistoryDelta(scope: scope, page: page, epoch: epoch, fingerprints: fingerprints)
        if page.isEmpty {
            return (delta, Array(records.indices))
        }
        lock.lock()
        defer { lock.unlock() }
        var state = states[scope] ?? ScopeState()
        if state.page != page || state.epoch != epoch {
            state = ScopeState(page: page, epoch: epoch, delivered: [:])
        }
        states[scope] = state
        var changed: [Int] = []
        for (index, record) in records.enumerated() {
            let id = record.id.trimmingCharacters(in: .whitespacesAndNewlines)
            if id.isEmpty || fingerprints[id] != state.delivered[id] {
                changed.append(index)
            }
        }
        return (delta, changed)
    }

    /// Отметить записи, которые веб получил (id из отданных строк).
    func delivered(renderedIDs: [String]) {
        guard !page.isEmpty else { return }
        HistoryDelta.lock.lock()
        defer { HistoryDelta.lock.unlock() }
        guard var state = HistoryDelta.states[scope], state.page == page, state.epoch == epoch else { return }
        for id in renderedIDs {
            if let fingerprint = fingerprints[id] {
                state.delivered[id] = fingerprint
            }
        }
        HistoryDelta.states[scope] = state
    }
}
