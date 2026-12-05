package org.zalikus.messenger

import org.json.JSONObject
import java.security.MessageDigest

/**
 * Дельта-доставка истории личных чатов и каналов — парная реализация
 * `apps/windows/src/native/history_delta.rs` (та же схема, см. там же).
 *
 * Раньше каждое обновление переписки расшифровывало ВСЕ её сообщения и отдавало
 * веб-странице одним `loadHistory([...])`. Теперь оболочка помнит отпечаток каждой
 * записи, которую отдала этой загрузке страницы (`historyPage` из запроса веба), и
 * расшифровывает и отдаёт только новые и изменённые. Отпечаток набора ключей (текущий
 * ключ, аккаунт и ключи переписок) меняет всё сразу: запись, которую прежний ключ не
 * открыл, новый может открыть. Записи, которые не расшифровались, не отмечаются.
 *
 * Отпечатки — SHA-256 строкой, а не `hashCode()`: коллизия 32-битного хеша здесь
 * означала бы молча не отданное сообщение.
 */
internal class HistoryDelta private constructor(
    private val scope: String,
    private val page: String,
    private val epoch: String,
    private val fingerprints: Map<String, String>,
) {
    /** Отметить записи, которые веб действительно получит (id отданных строк). */
    fun delivered(renderedIds: List<String>) {
        if (page.isEmpty()) return
        synchronized(lock) {
            val state = states[scope] ?: return
            if (state.page != page || state.epoch != epoch) return
            for (id in renderedIds) {
                val fingerprint = fingerprints[id] ?: continue
                state.delivered[id] = fingerprint
            }
        }
    }

    private class ScopeState(val page: String, val epoch: String) {
        val delivered = HashMap<String, String>()
    }

    companion object {
        private val lock = Any()
        private val states = HashMap<String, ScopeState>()

        /** Отпечаток набора ключей. Любой ключ или аккаунт меняет его. */
        fun keyEpoch(currentKey: String, username: String, conversationKeys: Map<String, String>): String {
            val canonical = buildString {
                append(currentKey).append('\n').append(username).append('\n')
                for ((peer, key) in conversationKeys.toSortedMap()) {
                    append(peer).append('\u0000').append(key).append('\n')
                }
            }
            return digest(canonical)
        }

        /**
         * Решение для одной загрузки: индексы записей, которые надо расшифровать и отдать,
         * и объект, которым потом отметить отданное. Без `page` отдаётся всё.
         */
        fun begin(scope: String, page: String, epoch: String, records: List<JSONObject>): Pair<HistoryDelta, List<Int>> {
            val pageId = page.trim()
            val fingerprints = HashMap<String, String>()
            for (record in records) {
                val id = record.optString("id", "").trim()
                if (id.isEmpty()) continue
                fingerprints[id] = digest(record.toString())
            }
            val delta = HistoryDelta(scope, pageId, epoch, fingerprints)
            if (pageId.isEmpty()) return delta to records.indices.toList()
            synchronized(lock) {
                val existing = states[scope]
                val state = if (existing != null && existing.page == pageId && existing.epoch == epoch) {
                    existing
                } else {
                    ScopeState(pageId, epoch).also { states[scope] = it }
                }
                val changed = records.indices.filter { index ->
                    val id = records[index].optString("id", "").trim()
                    id.isEmpty() || fingerprints[id] != state.delivered[id]
                }
                return delta to changed
            }
        }

        private fun digest(text: String): String =
            MessageDigest.getInstance("SHA-256")
                .digest(text.toByteArray(Charsets.UTF_8))
                .joinToString("") { byte -> "%02x".format(byte) }
    }
}
