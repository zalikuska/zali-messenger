package org.zalikus.messenger

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

/**
 * Уведомление о сообщении — одно на переписку, на оба пути доставки: живой (веб →
 * SHOW_NOTIFICATION в NativeBridge) и фоновый (FCM → PushMessagingService).
 *
 * Новое сообщение заменяет уведомление своей переписки и увеличивает счётчик
 * («Новых сообщений: N»), а не добавляет строку в шторку. Счётчик и id уже учтённых
 * сообщений лежат в extras самого уведомления, поэтому переживают перезапуск процесса.
 * Приложение, ушедшее в фон с ещё живым WebSocket, получает одно сообщение дважды — по
 * сокету и пушем: id сообщения уже в списке — второй раз не показываем.
 */
object MessageNotifier {
    private const val CHANNEL_ID = "zali-message"
    // Тихий канал для режима «в игре»: без звука, вибрации и всплывающей плашки —
    // нужен только затем, чтобы лаунчер нарисовал кружок на значке.
    private const val QUIET_CHANNEL_ID = "zali-quiet"
    private const val QUIET_TAG = "zali-quiet"
    private const val NOTIFICATION_TAG = "zali-message"
    // Акцент приложения (--accent-rgb 203,255,0): им система красит маленький значок.
    private const val ACCENT_COLOR = 0xFFCBFF00.toInt()
    // Ключ переписки на самом уведомлении (extras): по нему clearConversation находит
    // стоящие в шторке уведомления, когда чат открыли. Формат — как у client_view в вебе:
    // `dm:<собеседник>` или `<сервер>:<канал>`, без учёта регистра.
    const val EXTRA_CONVERSATION = "org.zalikus.messenger.extra.CONVERSATION"
    // Уведомление, которое никто не открыл за сутки, уже не новость — система уберёт само,
    // иначе шторка копит их неделями (приложение само их не трогало).
    private const val MESSAGE_TTL_MS = 24L * 60 * 60 * 1000
    const val EXTRA_SENDER = "org.zalikus.messenger.extra.SENDER"
    const val EXTRA_SERVER_ID = "org.zalikus.messenger.extra.SERVER_ID"
    const val EXTRA_CHANNEL_ID = "org.zalikus.messenger.extra.CHANNEL_ID"
    // Сколько сообщений стоит в уведомлении переписки и их id (через запятую, последние N) —
    // для счётчика и для того, чтобы второй приход того же сообщения не звучал.
    private const val EXTRA_COUNT = "org.zalikus.messenger.extra.COUNT"
    private const val EXTRA_MESSAGE_IDS = "org.zalikus.messenger.extra.MESSAGE_IDS"
    private const val MAX_BUNDLED_IDS = 50

    fun hasPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    fun canNotify(context: Context): Boolean =
        hasPermission(context) && NotificationManagerCompat.from(context).areNotificationsEnabled()

    private fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(CHANNEL_ID, "Сообщения", NotificationManager.IMPORTANCE_HIGH)
            .apply { description = "Новые сообщения Zali Messenger" }
        manager.createNotificationChannel(channel)
    }

    private fun ensureQuietChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(QUIET_CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            QUIET_CHANNEL_ID, "Тихие (пока вы играете)", NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Сообщения, уведомления о которых отложены до конца игры"
            setSound(null, null)
            enableVibration(false)
            setShowBadge(true)
        }
        manager.createNotificationChannel(channel)
    }

    fun conversationKey(sender: String, serverId: String?, channelId: String?): String =
        if (!serverId.isNullOrEmpty() && !channelId.isNullOrEmpty()) "$serverId:$channelId"
        else "dm:$sender"

    /**
     * Чат открыт и виден — снять всё, что о нём напоминает: сообщения (в том числе тихие
     * «в игре») и пропущенные звонки собеседника. Идёт по реально стоящим уведомлениям,
     * поэтому не нужно хранить список и переживает перезапуск процесса.
     */
    fun clearConversation(context: Context, conversation: String) {
        val key = conversation.trim()
        if (key.isEmpty()) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        try {
            for (active in manager.activeNotifications) {
                val tagged = active.notification.extras?.getString(EXTRA_CONVERSATION) ?: continue
                if (tagged.equals(key, ignoreCase = true)) manager.cancel(active.tag, active.id)
            }
        } catch (e: Exception) {
            // activeNotifications бросает при отозванном разрешении и на редких прошивках.
        }
    }

    private fun quietId(sender: String): Int = "zali-quiet:${sender.lowercase()}".hashCode()

    /**
     * Режим «в игре» (game_focus.js): отложенные сообщения от [sender] — одно тихое
     * уведомление со счётчиком. Лаунчер рисует по нему кружок на значке; ни звука, ни
     * вибрации, ни всплытия поверх игры.
     */
    fun showQuiet(context: Context, sender: String, count: Int) {
        if (!canNotify(context)) return
        val appContext = context.applicationContext
        ensureQuietChannel(appContext)
        val id = quietId(sender)
        val intent = Intent(appContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(EXTRA_SENDER, sender)
        }
        val pendingIntent = PendingIntent.getActivity(
            appContext, id, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(appContext, QUIET_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ACCENT_COLOR)
            .apply {
                if (sender.isNotEmpty()) {
                    val photo = NotificationAvatar.cached(appContext, sender) ?: NotificationAvatar.letter(sender)
                    setLargeIcon(NotificationAvatar.withLogo(appContext, photo))
                }
            }
            .setContentTitle(sender.ifEmpty { "Zali Messenger" })
            .setContentText("Новых сообщений: $count")
            .setNumber(count)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setTimeoutAfter(MESSAGE_TTL_MS)
            .addExtras(android.os.Bundle().apply { putString(EXTRA_CONVERSATION, conversationKey(sender, null, null)) })
            .setContentIntent(pendingIntent)
            .build()
        try {
            NotificationManagerCompat.from(appContext).notify(QUIET_TAG, id, notification)
        } catch (e: SecurityException) {
            // Разрешение отозвали между проверкой и показом.
        }
    }

    fun clearQuiet(context: Context, sender: String) {
        try {
            NotificationManagerCompat.from(context.applicationContext).cancel(QUIET_TAG, quietId(sender))
        } catch (e: SecurityException) {
        }
    }

    private fun conversationNotificationId(conversation: String): Int =
        "zali-conv:${conversation.lowercase()}".hashCode()

    /** Уведомление переписки, если оно уже стоит в шторке. */
    private fun activeConversation(context: Context, id: Int): StatusBarNotification? {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return null
        return try {
            manager.activeNotifications.firstOrNull { it.id == id && it.tag == NOTIFICATION_TAG }
        } catch (e: Exception) {
            null
        }
    }

    private fun bundledIds(extras: android.os.Bundle?): List<String> =
        extras?.getString(EXTRA_MESSAGE_IDS)?.split(',')?.filter { it.isNotEmpty() } ?: emptyList()

    /** Это сообщение уже учтено в каком-либо уведомлении переписки (живой путь или FCM). */
    fun isShowing(context: Context, messageId: String): Boolean {
        if (messageId.isBlank()) return false
        val manager = context.getSystemService(NotificationManager::class.java) ?: return false
        return try {
            manager.activeNotifications.any { active ->
                active.tag == NOTIFICATION_TAG && bundledIds(active.notification.extras).contains(messageId)
            }
        } catch (e: Exception) {
            false
        }
    }

    /** Пост канала одной строкой, без разметки — как `plainPostText` в вебе. */
    fun plainPost(text: String): String = text
        .replace(Regex("\\[([^\\]]+)\\]\\([^)]*\\)"), "$1")
        .replace(Regex("(?m)^[#>\\-*•]+\\s*"), "")
        .replace(Regex("\\*\\*|~~|`"), "")

    /** Текст, затем вложения, затем общее — как `notificationBodyFor` в вебе и Windows. */
    fun bodyFor(text: String, attachmentCount: Int): String {
        var trimmed = text.trim()
        // Карточка ZaliCoin несёт служебную ссылку последней строкой — в уведомлении ей не место.
        val lastBreak = trimmed.lastIndexOf('\n')
        if (lastBreak >= 0) {
            val last = trimmed.substring(lastBreak + 1).trim()
            if ((last.startsWith("[zc-gift:") || last.startsWith("[zc-tx:")) && last.endsWith("]")) {
                trimmed = trimmed.substring(0, lastBreak).trim()
            }
        }
        return when {
            trimmed.isNotEmpty() -> trimmed.take(180)
            attachmentCount == 1 -> "Вложение"
            attachmentCount > 1 -> "Вложения: $attachmentCount"
            else -> "Новое сообщение"
        }
    }

    fun show(
        context: Context,
        sender: String,
        text: String,
        attachmentCount: Int,
        serverId: String?,
        channelId: String?,
        messageId: String,
        // Режим «в игре» получателя (game_focus.js, server/src/focus.rs): показать, но
        // без звука. `alertAgain` — «Всё равно оповестить»: учесть сообщение, даже если оно
        // уже учтено, и зазвучать.
        silent: Boolean = false,
        alertAgain: Boolean = false,
        // Фоновый приём FCM уже на рабочем потоке и живёт считанные секунды: аватарку
        // ждём (до 4 с), иначе уведомление ушло бы без неё и поток бы убили до дозагрузки.
        // Живая доставка идёт с потока моста — там сеть не ждём, а аватарку дорисовываем.
        waitForAvatar: Boolean = false,
        // Группа или канал: заголовок — их название, автор уже в тексте (spaces.js, push.rs).
        title: String = "",
    ) {
        if (!canNotify(context)) return
        val appContext = context.applicationContext
        ensureChannel(appContext)

        val conversation = conversationKey(sender, serverId, channelId)
        val id = conversationNotificationId(conversation)
        val prior = activeConversation(appContext, id)?.notification?.extras
        val priorIds = bundledIds(prior)
        val priorCount = prior?.getInt(EXTRA_COUNT, 0) ?: 0
        val already = messageId.isNotBlank() && priorIds.contains(messageId)
        if (already && !alertAgain) return
        val count = if (already) priorCount else priorCount + 1
        val ids = if (messageId.isBlank() || already) priorIds
            else (priorIds + messageId).takeLast(MAX_BUNDLED_IDS)

        // Пост выходит от имени канала: человека с таким логином нет, аватарку не ищем.
        val person = if (title.isNotEmpty() && (sender.startsWith("@") || sender == title)) "" else sender
        var avatar = if (person.isEmpty()) null else NotificationAvatar.cached(appContext, person)
        if (person.isNotEmpty() && avatar == null && waitForAvatar) {
            avatar = NotificationAvatar.fetch(appContext, person)
        }
        post(appContext, id, conversation, sender, text, attachmentCount, serverId, channelId, silent, true, avatar, count, ids, title)

        if (person.isEmpty()) return
        if (avatar != null && !NotificationAvatar.isStale(appContext, sender)) return
        // Нет аватарки или она устарела: скачиваем в фоне. Если картинки не было совсем —
        // перерисовываем то же уведомление (тот же id, без повторного звука). Перерисовка
        // только пока это сообщение всё ещё последнее в переписке: иначе откатила бы текст.
        val hadAvatar = avatar != null
        NotificationAvatar.refreshAsync(appContext, sender) { fresh ->
            if (hadAvatar) return@refreshAsync
            val now = activeConversation(appContext, id)?.notification?.extras ?: return@refreshAsync
            if (bundledIds(now).lastOrNull() != messageId) return@refreshAsync
            post(
                appContext, id, conversation, sender, text, attachmentCount, serverId, channelId,
                silent, false, fresh, now.getInt(EXTRA_COUNT, count), bundledIds(now), title,
            )
        }
    }

    private fun post(
        appContext: Context,
        id: Int,
        conversation: String,
        sender: String,
        text: String,
        attachmentCount: Int,
        serverId: String?,
        channelId: String?,
        silent: Boolean,
        // Новое сообщение — звучит; перерисовка того же сообщения (аватарка) — молча.
        alert: Boolean,
        avatar: android.graphics.Bitmap?,
        count: Int,
        ids: List<String>,
        spaceTitle: String,
    ) {
        // Заголовок — только отправитель: пометка «в канале» была неясна пользователю.
        val title = spaceTitle.ifEmpty { sender.ifEmpty { "Zali Messenger" } }
        // Нажатие ведёт в переписку уведомления (MainActivity.consumeNotificationIntent).
        val intent = Intent(appContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(EXTRA_SENDER, sender)
            serverId?.let { putExtra(EXTRA_SERVER_ID, it) }
            channelId?.let { putExtra(EXTRA_CHANNEL_ID, it) }
        }
        val pendingIntent = PendingIntent.getActivity(
            appContext, id, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(appContext, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ACCENT_COLOR)
            // Фото отправителя; нет его — буква на лайме, как заглушка в приложении.
            .apply {
                if (sender.isNotEmpty()) {
                    setLargeIcon(NotificationAvatar.withLogo(appContext, avatar ?: NotificationAvatar.letter(if (sender.startsWith("@")) title else sender)))
                }
            }
            .setContentTitle(title)
            .setContentText(bodyFor(text, attachmentCount))
            .apply { if (count > 1) setSubText("Новых сообщений: $count") }
            .setNumber(count)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setOnlyAlertOnce(!alert)
            .setSilent(silent)
            .setContentIntent(pendingIntent)
            .setTimeoutAfter(MESSAGE_TTL_MS)
            .addExtras(android.os.Bundle().apply {
                putString(EXTRA_CONVERSATION, conversation)
                putString(EXTRA_MESSAGE_IDS, ids.joinToString(","))
                putInt(EXTRA_COUNT, count)
            })
            .setGroup(serverId ?: "dm")
            .build()

        try {
            NotificationManagerCompat.from(appContext).notify(NOTIFICATION_TAG, id, notification)
        } catch (e: SecurityException) {
            // Разрешение отозвали между проверкой и показом.
        }
    }
}
