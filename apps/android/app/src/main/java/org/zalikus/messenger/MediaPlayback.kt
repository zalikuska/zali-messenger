package org.zalikus.messenger

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.File
import java.io.RandomAccessFile
import java.util.UUID

/**
 * Воспроизведение крупного видео из сообщения (DOWNLOAD_MESSAGE_ATTACHMENT, режим `play`).
 *
 * Видео больше INLINE_ATTACHMENT_MAX_BYTES в веб не едет. Расшифрованный файл переносится в
 * кеш, а веб получает адрес `https://zali-media.invalid/<токен>`. Этот адрес перехватывает
 * `shouldInterceptRequest` (MainActivity) и отдаёт файл диапазонами (`Range`), поэтому
 * `<video>` перематывает без загрузки целиком. Токен случайный, путь берётся из реестра.
 * Зеркала: `apps/windows/src/native/playback.rs`, `MediaPlayback.swift` (macOS).
 */
class MediaPlayback(private val context: Context) {

    private class Entry(val file: File, val mime: String, val size: Long, val key: String)

    /** Готовое видео из кеша: адрес для веба и MIME. */
    class Hit(val url: String, val mime: String)

    private val lock = Any()
    private val byToken = HashMap<String, Entry>()
    private val byKey = HashMap<String, String>()
    private val order = ArrayDeque<String>()

    private val cacheDir: File
        get() = File(context.cacheDir, CACHE_DIR_NAME).apply { mkdirs() }

    /** Кеш прошлого запуска не нужен: реестр токенов в памяти и вместе с ним пропадает. */
    fun clearCache() {
        synchronized(lock) {
            byToken.clear()
            byKey.clear()
            order.clear()
        }
        cacheDir.deleteRecursively()
    }

    /** Уже расшифрованное вложение: повторное нажатие не качает и не расшифровывает заново. */
    fun existing(key: String): Hit? = synchronized(lock) {
        val token = byKey[key] ?: return null
        val entry = byToken[token] ?: return null
        if (!entry.file.isFile) return null
        Hit(url(token), entry.mime)
    }

    /** Переносит расшифрованный файл в кеш (он уже не нужен в каталоге распаковки) и регистрирует его. */
    fun adopt(source: File, key: String, mime: String): String = synchronized(lock) {
        val token = UUID.randomUUID().toString().replace("-", "")
        val target = File(cacheDir, token)
        if (!source.renameTo(target)) source.copyTo(target, overwrite = true)

        byKey[key]?.let { previous ->
            byToken.remove(previous)?.file?.delete()
            order.remove(previous)
        }
        byKey[key] = token
        byToken[token] = Entry(target, mime, target.length(), key)
        order.addLast(token)

        // Бюджет: вытесняем самые старые, текущее видео не трогаем.
        while (order.size > 1 && byToken.values.sumOf { it.size } > CACHE_BUDGET_BYTES) {
            val oldest = order.removeFirst()
            byToken.remove(oldest)?.let { entry ->
                byKey.remove(entry.key)
                entry.file.delete()
            }
        }
        url(token)
    }

    /**
     * Ответ на `https://zali-media.invalid/<токен>` или null — не наш адрес.
     * Вызывается вебвью на фоновом потоке. `range` — заголовок `Range` запроса.
     */
    fun intercept(uri: Uri, range: String?): WebResourceResponse? {
        if (!uri.host.equals(HOST, ignoreCase = true)) return null
        val token = uri.pathSegments.firstOrNull() ?: return notFound()
        val entry = synchronized(lock) { byToken[token] } ?: return notFound()
        if (entry.size <= 0L || !entry.file.isFile) return notFound()
        val bounds: Pair<Long, Long> = if (range == null) {
            0L to entry.size - 1
        } else {
            parseRange(range, entry.size) ?: return unsatisfiable(entry.size)
        }
        val start = bounds.first
        val end = minOf(bounds.second, start + CHUNK_BYTES - 1)
        val length = (end - start + 1).toInt()
        val buffer = ByteArray(length)
        try {
            RandomAccessFile(entry.file, "r").use { file ->
                file.seek(start)
                file.readFully(buffer)
            }
        } catch (e: java.io.IOException) {
            return notFound()
        }
        return WebResourceResponse(
            entry.mime, null, 206, "Partial Content",
            mapOf(
                "Accept-Ranges" to "bytes",
                "Content-Range" to "bytes $start-$end/${entry.size}",
                "Content-Length" to length.toString(),
                "Cache-Control" to "no-store",
            ),
            ByteArrayInputStream(buffer),
        )
    }

    private fun url(token: String) = "https://$HOST/$token"

    private fun notFound() = WebResourceResponse(
        "text/plain", null, 404, "Not Found", mapOf("Cache-Control" to "no-store"),
        ByteArrayInputStream(ByteArray(0)),
    )

    private fun unsatisfiable(size: Long) = WebResourceResponse(
        "text/plain", null, 416, "Range Not Satisfiable",
        mapOf("Content-Range" to "bytes */$size", "Cache-Control" to "no-store"),
        ByteArrayInputStream(ByteArray(0)),
    )

    companion object {
        const val HOST = "zali-media.invalid"
        const val PLAY_MODE = "play"
        private const val CACHE_DIR_NAME = "media-cache"
        /** Один отрезок ответа — 4 МиБ; вебвью просит следующий сам. */
        private const val CHUNK_BYTES = 4L * 1024 * 1024
        /** Сколько расшифрованных видео держать на диске. */
        private const val CACHE_BUDGET_BYTES = 2L * 1024 * 1024 * 1024

        /** Первый диапазон из `bytes=a-b`, `bytes=a-`, `bytes=-n`; null — не выполнить. */
        internal fun parseRange(value: String, size: Long): Pair<Long, Long>? {
            if (size <= 0L) return null
            val trimmed = value.trim()
            if (!trimmed.startsWith("bytes=")) return null
            val spec = trimmed.removePrefix("bytes=")
            val first = spec.split(',').firstOrNull()?.trim() ?: return null
            val dash = first.indexOf('-')
            if (dash < 0) return null
            val from = first.substring(0, dash)
            val to = first.substring(dash + 1)
            if (from.isEmpty()) {
                val suffix = to.toLongOrNull() ?: return null
                if (suffix <= 0L) return null
                return (size - minOf(suffix, size)) to (size - 1)
            }
            val start = from.toLongOrNull() ?: return null
            if (start < 0L || start >= size) return null
            val end = if (to.isEmpty()) size - 1 else (to.toLongOrNull() ?: return null).coerceAtMost(size - 1)
            if (end < start) return null
            return start to end
        }
    }
}
