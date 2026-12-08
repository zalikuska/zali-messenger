package org.zalikus.messenger

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Кеш сообщений и байты его вложений на диске — зеркало macOS `Services/AttachmentStore.swift`
 * и Windows `native/attachment_store.rs`. Раскладка одна на все оболочки, в `filesDir/MessageCache/`
 * (не cacheDir: система чистит его без спроса):
 * - `<ключ кеша>.json` — копия кеша сообщений веб-слоя, **только текст** (`SAVE_MESSAGE_CACHE`);
 * - `<ключ кеша>.att/<sha256>.dataurl` + `.key` — байты одного вложения (`ATTACHMENT_STORE`),
 *   ключ — тройной ключ веб-слоя `id#позиция#имя` (attachmentStorageKey без префикса аккаунта).
 *
 * Раньше копии кеша у Android не было вовсе (`saveMessageCache: false`), а байты вложений жили в
 * localStorage вебвью с квотой в несколько МБ: сверх неё фото после перезапуска становились
 * серыми карточками. Перенос оттуда делает веб (`migrateLocalAttachmentBytes` в storage.js).
 *
 * Все операции с диском — на одном потоке [io] в порядке постановки. data URL принимается и
 * отдаётся только печатным ASCII без `"` и `\` ([isSafeDataUrl]), поэтому ответ встаёт в скрипт
 * между кавычками без повторного кодирования мегабайт.
 */
class MessageCacheStore(filesDir: File) {
    companion object {
        const val EMPTY_CACHE = """{"chats":{},"serverChats":{}}"""
        /** Больше этого файл кеша в страницу не вставляется: текстовый кеш до такого не дорастает. */
        const val INLINE_LIMIT = 16L * 1024 * 1024

        /** Ключ кеша аккаунта — тот же, что у macOS и Windows. */
        fun storageKey(user: String): String {
            val trimmed = user.trim().lowercase()
            return if (trimmed.isEmpty()) "zali_message_cache_v1" else "zali_message_cache_v1_$trimmed"
        }

        fun isSafeDataUrl(value: String): Boolean {
            if (!value.startsWith("data:")) return false
            for (ch in value) {
                if (ch.code < 0x20 || ch.code > 0x7e || ch == '"' || ch == '\\') return false
            }
            return true
        }

        private fun safeName(key: String): String =
            key.map { if (it.isLetterOrDigit() || it == '_' || it == '-' || it == '.') it else '_' }.joinToString("")

        private fun fileStem(key: String): String =
            MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8))
                .joinToString("") { "%02x".format(it) }
    }

    private val base = File(filesDir, "MessageCache")
    private val known = HashMap<String, MutableSet<String>>()

    val io: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "zali-cache-io").apply { isDaemon = true }
    }

    private fun cacheFile(storageKey: String) = File(base, "${safeName(storageKey)}.json")
    private fun attDir(storageKey: String) = File(base, "${safeName(storageKey)}.att")

    private fun writeAtomic(file: File, text: String): Boolean = try {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(text, Charsets.UTF_8)
        tmp.renameTo(file) || run { file.delete(); tmp.renameTo(file) }
    } catch (e: Exception) {
        false
    }

    /** Текст кеша для вставки в страницу. Можно с любого потока: только читает. */
    fun readMessageCache(storageKey: String): String {
        val file = cacheFile(storageKey)
        if (!file.isFile || file.length() > INLINE_LIMIT) return EMPTY_CACHE
        return try {
            val text = file.readText(Charsets.UTF_8)
            JSONObject(text)
            text
        } catch (e: Exception) {
            EMPTY_CACHE
        }
    }

    /** Только на [io]. Не-объект не пишется: пустая заглушка вместо истории — потеря данных. */
    fun writeMessageCache(storageKey: String, json: String): Boolean {
        val trimmed = json.trim()
        if (!trimmed.startsWith("{")) return false
        try { JSONObject(trimmed) } catch (e: Exception) { return false }
        return writeAtomic(cacheFile(storageKey), trimmed)
    }

    // ---- байты вложений (всё ниже — только на [io]) ----

    private fun loaded(storageKey: String): MutableSet<String> = known.getOrPut(storageKey) {
        val found = HashSet<String>()
        val dir = attDir(storageKey)
        dir.listFiles()?.forEach { file ->
            val name = file.name
            if (!name.endsWith(".key")) return@forEach
            val stem = name.removeSuffix(".key")
            if (!File(dir, "$stem.dataurl").isFile) return@forEach
            val key = runCatching { file.readText(Charsets.UTF_8) }.getOrNull() ?: return@forEach
            if (key.isNotEmpty() && fileStem(key) == stem) found.add(key)
        }
        found
    }

    fun keys(storageKey: String): Set<String> = HashSet(loaded(storageKey))

    /** Байты под одним ключом не меняются: файл того же размера уже лежит — запись пропускается. */
    fun put(storageKey: String, key: String, dataUrl: String): Boolean {
        if (key.isEmpty() || !isSafeDataUrl(dataUrl)) return false
        val dir = attDir(storageKey)
        val stem = fileStem(key)
        val payload = File(dir, "$stem.dataurl")
        val set = loaded(storageKey)
        if (set.contains(key) && payload.length() == dataUrl.length.toLong()) return true
        if (!writeAtomic(payload, dataUrl)) return false
        // Ключ — вторым: без него файл байтов при перечислении не считается.
        if (!writeAtomic(File(dir, "$stem.key"), key)) return false
        set.add(key)
        return true
    }

    fun get(storageKey: String, key: String): String? {
        if (key.isEmpty()) return null
        val file = File(attDir(storageKey), "${fileStem(key)}.dataurl")
        val text = runCatching { file.readText(Charsets.UTF_8) }.getOrNull() ?: return null
        return text.takeIf { isSafeDataUrl(it) }
    }

    fun drop(storageKey: String, keys: List<String>): Int {
        val dir = attDir(storageKey)
        val set = loaded(storageKey)
        var removed = 0
        for (key in keys) {
            if (key.isEmpty()) continue
            val stem = fileStem(key)
            File(dir, "$stem.key").delete()
            File(dir, "$stem.dataurl").delete()
            if (set.remove(key)) removed += 1
        }
        return removed
    }

    /** CLEAR_LOCAL_DATA: копии кеша и байты всех аккаунтов. */
    fun clearAll() {
        base.deleteRecursively()
        known.clear()
    }

    /** Ключи для ответа `list`. */
    fun keysJson(storageKey: String): JSONArray = JSONArray().apply { keys(storageKey).forEach { put(it) } }
}
