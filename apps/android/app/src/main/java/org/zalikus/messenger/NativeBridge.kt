package org.zalikus.messenger

import android.Manifest
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.app.NotificationManagerCompat
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebMessagePortCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.buffer
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random

/**
 * Native bridge for the shared web UI (`Web/src/interface.js`), registered as
 * `window.ZaliAndroidBridge` via `WebView.addJavascriptInterface`. Mirrors the iOS
 * shell's `WebViewStore` (see `iOS/ZaliMessenger/WebView.swift`) — same protocol,
 * same timeouts/backoff: HTTP `API_REQUEST` bridge, WS transport, device identity
 * persistence, and message send/receive via `.zali` pack/unpack (see
 * `ZaliCoreBridge.kt`, the Rust Core FFI wrapper).
 *
 * Why a bridge is needed at all: the shared UI loads via `file:///android_asset/...`,
 * and a `file://` page's `fetch()` sends `Origin: null`, which the server's CORS
 * allowlist (`allowed_origins` in `src/lib.rs`, no wildcard) always rejects. Routing
 * requests through OkHttp instead sidesteps the WebView's CORS enforcement entirely
 * — exactly the same fix as iOS's `URLSession`-based bridge.
 */
class NativeBridge(private val context: Context, private val webView: WebView) {

    private val mainHandler = Handler(Looper.getMainLooper())
    private val deliverySeq = java.util.concurrent.atomic.AtomicInteger()

    /**
     * Секрет моста на жизнь этого вебвью. `addJavascriptInterface` отдаёт
     * `ZaliAndroidBridge` КАЖДОМУ фрейму, включая песочницу аддона
     * (`web/src/interface/addons*.js`), и не говорит, из какого фрейма пришёл
     * вызов. Поэтому [postMessage] принимает только сообщения с этим полем:
     * [documentStartScript] кладёт его в верхний фрейм, `bootstrap.js` прячет в
     * замыкание. То же самое у Windows/WRY (`native/frame_guard.rs`); macOS Swift
     * проверяет `isMainFrame`.
     */
    private val bridgeNonce: String = ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }
        .joinToString("") { "%02x".format(it) }

    private fun bridgeNonceMatches(value: String): Boolean =
        java.security.MessageDigest.isEqual(value.toByteArray(Charsets.UTF_8), bridgeNonce.toByteArray(Charsets.UTF_8))

    /** Matches the JS default in `Web/index.html`'s server-address field. */
    @Volatile
    private var apiBaseUrl = "https://msgs.zalikus.org"

    // `startPostAuthSetup()` in interface.js fires ~5 API calls the instant login
    // succeeds; capping per-host connections avoids asking a slow/narrow link to
    // open several at once (same reasoning as iOS's httpMaximumConnectionsPerHost).
    //
    // Small JSON API calls ONLY. Bulk transfers must never share this client: every
    // `.zali` archive download during a history load, every avatar, and every send
    // used to run through here too, so a history reload (which downloads and
    // decrypts each message one by one) held both slots for its entire duration and
    // everything else — including the user's own outgoing message — queued behind
    // it. That is the "huge send delay + requests timing out" symptom macOS
    // documents from the other direction in NetworkService.swift (it raised its API
    // pool to 16 after the same burst-timeout signature). Splitting the two pools
    // keeps iOS's deliberately narrow API cap while giving transfers their own.
    //
    // 4, not 2: over HTTP/2 (nginx in front of the server) every call shares ONE
    // connection whatever this cap is, so it no longer limits connections at all —
    // it only serializes calls. With 2, the login burst queued in pairs and each
    // pair paid a full round trip before the next could start; the web layer already
    // caps itself at 5 in-flight (`_acquireApiSlot` in web/src/interface/api.js).
    private val httpClient = OkHttpClient.Builder()
        .dispatcher(okhttp3.Dispatcher().apply { maxRequestsPerHost = 4 })
        .build()

    // Message uploads/downloads and avatars. Mirrors macOS's separate `httpSession`
    // (NetworkService.swift), including its far more generous timeouts — OkHttp
    // defaults to a 10s read timeout, which a multi-megabyte attachment upload on a
    // mobile link can easily exceed, silently failing the send.
    private val transferClient = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .callTimeout(300, TimeUnit.SECONDS)
        .build()

    // Отправка сообщений — свой клиент со своим диспетчером и пулом (как `uploadSession` macOS):
    // в общем transferClient она стояла в очереди за скачиванием истории и вложений, а в
    // соединении, умершем без FIN (сон, смена сети), ждала полные 60 с таймаута чтения.
    // Таймауты OkHttp на запись/чтение — простой между операциями, а не на всё тело, поэтому
    // 15/20 с не мешают большим вложениям. Не ушло — повтор по свежему пулу (`uploadRetryClient`).
    private val uploadClient = OkHttpClient.Builder()
        .dispatcher(okhttp3.Dispatcher().apply { maxRequestsPerHost = 3 })
        .connectTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .callTimeout(300, TimeUnit.SECONDS)
        .build()

    private fun uploadRetryClient(): OkHttpClient = uploadClient.newBuilder()
        .connectionPool(okhttp3.ConnectionPool(0, 1, TimeUnit.SECONDS))
        .connectTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .callTimeout(900, TimeUnit.SECONDS)
        .build()

    // Упаковка отправляемого — свой поток. На общих двух потоках cryptoExecutor отправка ждала,
    // пока догрузка истории после переподключения расшифрует пачку сообщений.
    private val sendExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "zali-send").apply { isDaemon = true }
    }

    // Pack/unpack are CPU-bound (PBKDF2-SHA256 at 210 000 iterations + AES-GCM over
    // the whole payload) and MUST NOT run on either the JS bridge thread or the
    // Android main thread — see handleSendMessage / decryptAndDeliver for why.
    private val cryptoExecutor = java.util.concurrent.Executors.newFixedThreadPool(2) { runnable ->
        Thread(runnable, "zali-crypto").apply { isDaemon = true }
    }

    // MARK: - WebSocket transport (connection status, message decrypt, metadata push)
    //
    // OkHttp's WebSocket has a built-in ping interval (unlike iOS's URLSessionWebSocketTask,
    // which needs a hand-rolled heartbeat), so this is a little leaner than the iOS version.
    // A message-envelope frame (id/sender/receiver) triggers download + decrypt via
    // ZaliCoreBridge — see handleWsFrame / downloadAndDecryptMessage below.
    private val wsClient = OkHttpClient.Builder()
        .pingInterval(25, TimeUnit.SECONDS)
        .build()
    private var wsInstance: WebSocket? = null
    private var wsGeneration = 0
    private var wsReconnectAttempt = 0
    /** Между onOpen и обрывом. */
    @Volatile
    private var wsOpen = false
    /** Сброс счётчика попыток после WS_STABLE_AFTER_MS жизни сокета (см. onOpen). */
    @Volatile
    private var wsStableRunnable: Runnable? = null
    /** Отложенный реконнект бэкоффа — хранится, чтобы смена сети могла его отменить. */
    @Volatile
    private var wsReconnectRunnable: Runnable? = null
    private var wsProbeToken = 0
    @Volatile
    private var wsProbeAnswered = true
    @Volatile
    private var wsAuthToken = ""
    @Volatile
    private var wsDeviceId = ""

    private val prefs = context.getSharedPreferences("zali_native_bridge", Context.MODE_PRIVATE)

    /** Текстовая копия кеша сообщений и байты вложений по файлу (MessageCacheStore.kt). */
    private val messageCacheStore = MessageCacheStore(context.filesDir)

    // Set via SET_KEY — JS pushes the active E2E key and the full per-conversation
    // key map here whenever either changes. Used by candidateMessageKeys when
    // decrypting an incoming message.
    @Volatile
    private var currentE2eKey = ""
    @Volatile
    private var conversationKeys: Map<String, String> = emptyMap()

    /** In-flight SEND_MESSAGE clientId guard — mirrors macOS/iOS's dedup guard. */
    private val inFlightSendClientIds = java.util.Collections.synchronizedSet(mutableSetOf<String>())

    // MARK: - Screen capture (START_SCREEN_CAPTURE / STOP_SCREEN_CAPTURE)
    //
    // ScreenCaptureService can't be handed a NativeBridge reference directly
    // (Android starts services via Intent, not direct construction), so it
    // reaches back through this static instance to push frames/errors — same
    // reasoning as why it can't just call back into MainActivity. Set/cleared
    // alongside this bridge's own lifecycle (init / teardown below).
    @Volatile
    private var activeScreenCaptureRequestId = ""

    /** Set by MainActivity right after constructing this bridge: launches the
     * system screen-capture consent dialog via ActivityResultContracts, which
     * only an Activity can own. */
    var requestScreenCapturePermission: ((requestId: String) -> Unit)? = null

    // MARK: - Галерея внутри приложения (GALLERY_*, MediaGallery.kt)
    //
    // Лист с плитками фото рисует веб (media_sheet.js); здесь — доступ к MediaStore,
    // камера и ответы. Системные окна (разрешение, камера, настройки) открывает только
    // Activity — она ставит эти колбэки сразу после создания моста.
    val mediaGallery = MediaGallery(context)
    /** Видео из сообщения, открытое в плеере (режим play, MediaPlayback.kt). */
    val mediaPlayback = MediaPlayback(context)
    var requestGalleryAccess: ((requestId: String, permissions: Array<String>) -> Unit)? = null
    var captureGalleryPhoto: ((requestId: String) -> Unit)? = null
    var openAppSettings: (() -> Unit)? = null
    /** Светлота темы из веба (SET_APPEARANCE): светлая ли и цвет фона ARGB. */
    var applyAppearance: ((light: Boolean, background: Int) -> Unit)? = null
    /** Поворот экрана свободен (медиа на весь экран) — SCREEN_ROTATION → MainActivity.applyOrientation. */
    var setScreenRotationFree: ((free: Boolean) -> Unit)? = null
    private val galleryExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "zali-gallery").apply { isDaemon = true }
    }

    // MARK: - Автообновление (DOWNLOAD_UPDATE_REQUEST / INSTALL_UPDATE_REQUEST, AppUpdater.kt)
    private val appUpdater = AppUpdater(context)
    private val updateExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "zali-update").apply { isDaemon = true }
    }

    init {
        val lastUser = prefs.getString(LAST_USERNAME_KEY, null)
        if (!lastUser.isNullOrEmpty()) {
            wsDeviceId = readSharedDeviceIdentity(lastUser)?.let { json ->
                try { JSONObject(json).optString("deviceId", "") } catch (e: Exception) { "" }
            }.orEmpty()
        }
        activeInstance = this
    }

    // MARK: - Смена сети
    //
    // Телефон меняет сеть постоянно (Wi-Fi ↔ мобильная, лифт, метро), а без этого
    // сокет узнавал о мёртвом пути только от OkHttp pingInterval — до 25 с до пинга
    // плюс ещё 25 с до вердикта, — а если реконнект уже крутил бэкофф, ждал до 30 с
    // даже в новой сети. Всё это время ни одного входящего. Теперь при смене сети
    // по умолчанию: ждущий бэкоффа подключается сразу; открытый получает пинг с
    // коротким дедлайном (жив — остаётся, без лишней догрузки истории; нет —
    // переподключение без бэкоффа); пулы HTTP сбрасывают соединения старой сети.
    // Зеркало macOS (`kickConnections` в NetworkService.swift).
    private val connectivityManager =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as? android.net.ConnectivityManager
    private var defaultNetwork: android.net.Network? = null
    private var networkCallbackPrimed = false

    private val networkCallback = object : android.net.ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: android.net.Network) {
            mainHandler.post {
                val previous = defaultNetwork
                defaultNetwork = network
                // Первый вызов после регистрации лишь сообщает текущую сеть.
                if (!networkCallbackPrimed) {
                    networkCallbackPrimed = true
                    return@post
                }
                if (previous != network) kickConnections("network change")
            }
        }

        override fun onLost(network: android.net.Network) {
            mainHandler.post {
                networkCallbackPrimed = true
                if (defaultNetwork == network) defaultNetwork = null
            }
        }
    }

    // Отдельный init ПОСЛЕ объявлений выше: свойства и init-блоки Kotlin
    // инициализируются в порядке записи, и в первом init оба поля ещё null.
    init {
        try {
            connectivityManager?.registerDefaultNetworkCallback(networkCallback)
        } catch (e: RuntimeException) {
            // SecurityException без ACCESS_NETWORK_STATE или лимит колбэков — работаем
            // как раньше, только на OkHttp pingInterval.
        }
    }

    /** Main thread. */
    private fun kickConnections(reason: String) {
        if (wsAuthToken.isEmpty()) return
        android.util.Log.i("ZaliNative", "kick connections reason=$reason")
        // Сокет звонков — в вебвью, а не этот (см. kickBrowserVoiceSocketJs): его event
        // `online` в WebView приходит не всегда и не сразу.
        kickBrowserVoiceSocketJs(reason)
        // Простаивающие соединения старой сети мертвы: следующий запрос иначе ушёл бы
        // в одно из них и сжёг на нём первую попытку (attemptApiRequest).
        httpClient.connectionPool.evictAll()
        transferClient.connectionPool.evictAll()
        if (PushSession.appVisible) warmApiConnection()

        kickWebSocket(WS_KICK_PROBE_TIMEOUT_MS)
    }

    /**
     * Сокет сообщений: ждущий бэкоффа подключается сразу, открытый получает пинг с дедлайном
     * [probeTimeoutMs] (жив — остаётся, нет — переподключение без бэкоффа). Main thread.
     */
    private fun kickWebSocket(probeTimeoutMs: Long) {
        val pending = wsReconnectRunnable
        if (pending != null) {
            mainHandler.removeCallbacks(pending)
            wsReconnectRunnable = null
            wsReconnectAttempt = 0
            connectWebSocket()
            return
        }
        val socket = wsInstance ?: return
        // Ещё подключается — ему хватит своего connectTimeout.
        if (!wsOpen) return
        val generation = wsGeneration
        val token = ++wsProbeToken
        wsProbeAnswered = false
        // Сервер отвечает на {"type":"ping"} кадром {"type":"pong"} (server/src/realtime.rs);
        // протокольный ping OkHttp вручную не отправить.
        if (!socket.send("{\"type\":\"ping\"}")) {
            reconnectWebSocketNow(generation)
            return
        }
        mainHandler.postDelayed({
            if (generation != wsGeneration || token != wsProbeToken || wsProbeAnswered) return@postDelayed
            android.util.Log.i("ZaliNative", "ws kick probe unanswered; reconnecting now")
            reconnectWebSocketNow(generation)
        }, probeTimeoutMs)
    }

    private fun reconnectWebSocketNow(generation: Int) {
        if (generation != wsGeneration) return
        wsOpen = false
        setConnectionStatusJs(false)
        wsReconnectAttempt = 0
        connectWebSocket()
    }

    /**
     * JS injected at document-start (before `bootstrap.js` runs), mirroring iOS's
     * `WKUserScript(.atDocumentStart)`. Sets `window.__ZALI_NATIVE_CAPS__` so
     * `bootstrap.js` wires this bridge into `window.__ZALI_NATIVE`, re-adopts a
     * previously persisted device identity, and defines the tab-switch/dock-hide
     * helpers the native bottom bar drives.
     *
     * `window.ZaliAndroidBridge` falls into `bootstrap.js`'s generic "transport but
     * not macBridge" branch, whose *defaults* already claim `sendMessage`,
     * `setKey`, `sessionSync` and `saveMessageCache` — before any of
     * those were actually handled here, JS believed outgoing messages were
     * natively sent and silently dropped them instead of queueing them for retry
     * (`flushPendingOutbox()` in interface.js). Every capability is listed
     * explicitly below so that never happens silently again — update this list
     * when adding a new case to `postMessage`.
     */
    fun documentStartScript(): String {
        val lastUser = prefs.getString(LAST_USERNAME_KEY, null)
        val identityJson = if (!lastUser.isNullOrEmpty()) readSharedDeviceIdentity(lastUser) else null
        val identityLine = if (identityJson != null) "window.__ZALI_INJECTED_DEVICE_IDENTITY = $identityJson;" else ""
        // Re-adopt the conversation keys saved on the last run. The shared UI cannot
        // tell an empty key map apart from "this conversation has no key yet" — it
        // generates a fresh random key and encrypts real messages with it — so losing
        // them across a relaunch or a WebView data wipe silently forks every chat.
        // macOS and Windows already mirror + re-inject these; Android did not.
        val conversationKeysJson = if (!lastUser.isNullOrEmpty()) readStoredConversationKeys(lastUser) else null
        val conversationKeysLine = if (conversationKeysJson != null) "window.__ZALI_CONVERSATION_KEYS = $conversationKeysJson;" else ""
        // Who the two lines above belong to. Everything injected here is read out of
        // the LAST logged-in user's files and then lives for the whole life of the
        // document, so without this stamp a different account signing in afterwards
        // merged the previous account's conversation keys into its own store and
        // adopted its device identity (private ECDH key included). The shared UI
        // refuses injected material whose stamp does not match the signed-in account
        // — see injectedMaterialMatchesAccount() in web/src/interface/key_resolution.js.
        // Текстовая копия кеша сообщений (SAVE_MESSAGE_CACHE) — запасная, если localStorage
        // вебвью пуст. Строкой, а не литералом объекта; веб берёт её, только если штамп
        // аккаунта ниже совпадает (loadInjectedMessageCache).
        val messageCacheLine = if (!lastUser.isNullOrEmpty()) {
            val text = messageCacheStore.readMessageCache(MessageCacheStore.storageKey(lastUser))
            if (text != MessageCacheStore.EMPTY_CACHE) "window.__ZALI_MESSAGE_CACHE = ${JSONObject.quote(text)};" else ""
        } else ""
        val injectedForUserLine = if (!lastUser.isNullOrEmpty()) {
            "window.__ZALI_INJECTED_FOR_USER = ${JSONObject.quote(lastUser)};"
        } else ""
        return """
        (function () {
          // addDocumentStartJavaScript(…, setOf("*")) выполняет это и во вложенных
          // фреймах — в песочнице аддона. Ключи, личность устройства и секрет моста
          // — только верхнему фрейму.
          if (window.top !== window) return;
          window.__ZALI_BRIDGE_NONCE__ = ${JSONObject.quote(bridgeNonce)};
          $injectedForUserLine
          $identityLine
          $conversationKeysLine
          $messageCacheLine
          // Платформа и версия сборки: по ним веб спрашивает /api/version?platform=android
          // (updates.js) и подписывает диагностику. Раньше Android их не задавал вовсе.
          window.__ZALI_NATIVE_PLATFORM = "android";
          window.__ZALI_NATIVE_APP_VERSION = ${JSONObject.quote(installedVersionName())};
          window.__ZALI_NATIVE_CAPS__ = {
            apiRequest: true,
            networkConfig: true,
            setKey: true,
            sendMessage: true,
            sessionSync: false,
            // Светлота окна за темой (SET_APPEARANCE → MainActivity.applyAppearance).
            appearance: true,
            // Текстовая копия кеша — в filesDir/MessageCache, байты вложений — по файлу на
            // вложение (ATTACHMENT_STORE), а не в localStorage с его квотой (MessageCacheStore.kt).
            saveMessageCache: true,
            attachmentStore: true,
            downloadAttachment: true,
            // Ответ о сохранении (NATIVE_RESPONSE) и режим «сразу» — в «Загрузки/ZaliMessenger».
            // Выбора папки на телефоне нет: capability downloadFolder не заявляется.
            downloadResult: true,
            // История канала расшифровывается ЗДЕСЬ, тем же нативным конвейером,
            // что и личная переписка. Пока стояло false, веб уходил в браузерную
            // ветку loadServerMessages(), а та требует WASM-сборки ядра, которой в
            // ассетах нет и из `file://`-документа быть не может (Chromium не
            // грузит ES-модули с этой схемы). Каналы на телефоне просто не имели
            // истории: живые сообщения приходили, всё до открытия — нет.
            serverHistory: true,
            avatarFetch: true,
            // Правка тоже нативная, по той же причине: browserEditMessage()
            // переупаковывает архив в WASM и отправляет его multipart'ом мимо моста,
            // то есть с Origin: null, который сервер отвергает по CORS.
            editMessage: true,
            tenor: true,
            voice: false,
            windowDrag: false,
            screenCapture: true,
            // Экран по протоколу MEDIA_REQUEST: аппаратный H.264 → WebCodecs (как на
            // macOS/Windows). Без поддержки WebMessage с ArrayBuffer — прежний JPEG-путь.
            nativeScreen: ${mediaScreenSupported},
            // Экран слоями прямо на SFU издателем ядра (ScreenSfuLayers.kt), мимо WebRTC страницы.
            nativeSfuScreen: ${sfuScreenSupported},
            // Звонок держит сервис переднего плана (CALL_STATE → OngoingCallService):
            // без него погасший экран замораживал процесс и рвал звонок через ~10 с.
            callService: true,
            // Геопозиция «Карты» от оболочки (GEO_WATCH → GeoLocation.kt), с фоном через
            // сервис переднего плана location, пока человек делится.
            nativeGeo: true,
            // Портрет по умолчанию, поворот — только медиа на весь экран (SCREEN_ROTATION).
            screenRotation: true,
            // Галерея внутри приложения: лист плиток с камерой (GALLERY_*, MediaGallery.kt).
            mediaGallery: true,
            // Кружок на значке в режиме «в игре»: тихое уведомление на канале LOW
            // (SHOW_NOTIFICATION с quiet, MessageNotifier.showQuiet).
            quietBadge: true,
            // Чат открыт — снять его уведомления из шторки (CLEAR_NOTIFICATIONS).
            clearNotifications: true,
            // Крупные вложения не идут строкой через мост: скачивание по id сообщения и
            // отправка кусками (DOWNLOAD_MESSAGE_ATTACHMENT, STAGE_ATTACHMENT).
            downloadMessageAttachment: true,
            // Видео из сообщения играет в приложении (режим play → zali-media.invalid, MediaPlayback.kt).
            playMessageAttachment: true,
            stageAttachment: true,
            // Догрузка старее окна переписки по прокрутке (LOAD_OLDER_HISTORY).
            olderHistory: true,
            // Снятие устройства с FCM-пушей при выходе (web_push.js, unregisterNativePushDevice).
            pushDevice: true,
            // Мост закрыт от вложенных фреймов (bridgeNonce + проверка верхнего
            // фрейма выше) — веб может запускать песочницу аддонов.
            addonFrames: true,
            // Хранилище аддонов (ADDON_REQUEST, AddonStore.kt). IndexedDB на file:// нет.
            addonStore: true,
            // Автообновление APK (DOWNLOAD/INSTALL_UPDATE_REQUEST, AppUpdater.kt).
            appUpdate: true
          };
          // Метка оболочки для CSS (web/style.css, `.is-android-shell`): на Android
          // отключается размытие фона, а у веб-дока (нижняя панель — своей нативной
          // с 2026-11-15 нет) плашка почти сплошная. Именно documentElement — на document-start
          // body ещё нет.
          document.documentElement.classList.add('is-android-shell');
          ${if (mediaScreenSupported) "window.__ZALI_MEDIA_BRIDGE = { kind: 'webmessage' };" else ""}
          // Здесь стояло document.body.classList.add('zali-native-android') — мёртвый
          // код с двух сторон: на document-start document.body ещё null, а в CSS этот
          // класс не используется нигде.
        })();
        """.trimIndent()
    }

    /**
     * Версия установленного APK — у PackageManager, а не `BuildConfig.VERSION_NAME`:
     * та — compile-time константа, Kotlin вклеивает её в байткод этого класса, и
     * инкрементальная сборка после бампа версии оставляла здесь СТАРУЮ (проверено
     * живьём: APK 0.2b57 отдавал вебу 0.2b58). Апдейтер тогда видел бы «новую»
     * версию после каждой установки и предлагал её бесконечно.
     */
    private fun installedVersionName(): String = try {
        context.packageManager.getPackageInfo(context.packageName, 0).versionName.orEmpty()
    } catch (e: Exception) {
        ""
    }

    /**
     * Одна очередь на весь мост. `@JavascriptInterface` Android вызывает СИНХРОННО: пока метод
     * не вернулся, главный поток рендерера WebView стоит. Живой замер на телефоне (трасса
     * DevTools, 2026-11-27): таймер `reportConversationView` — «сравнить строку» — висел
     * 200 мс при каждом открытии чата, а EvaluateScript с мостом внутри — до 200 мс, и в
     * обоих случаях в рендерере ни одного события: он ждал нас. Причина — работа, которую
     * обработчики делали прямо на этом потоке: `NotificationManager.activeNotifications`
     * (binder в system_server со всеми уведомлениями и их bitmap) на каждое открытие чата
     * (CLEAR_NOTIFICATIONS), запись файла ключей (SET_KEY) на каждую смену чата,
     * `connectWebSocket`/`PushSession.update` на первом API-запросе, `JSONObject` разбор
     * больших кадров. Кадр теперь только принимается, всё остальное — на этом потоке.
     *
     * Один поток, а не пул: порядок сообщений моста значим (NETWORK_CONFIG и SET_KEY должны
     * лечь раньше следующего SEND_MESSAGE/API_REQUEST). Долгое внутри обработчиков и так
     * вынесено в свои очереди (crypto, stage, addon, gallery) или в OkHttp enqueue.
     */
    private val bridgeExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "zali-bridge").apply { isDaemon = true }
    }

    /** Entry point for every `postNativeMessage(...)` call from `Web/src/interface.js`. */
    @JavascriptInterface
    fun postMessage(json: String) {
        try {
            bridgeExecutor.execute {
                // Необработанное исключение на потоке очереди уронило бы процесс; раньше оно
                // уходило в JS как «Java exception was raised».
                try {
                    dispatchMessage(json)
                } catch (e: Throwable) {
                    android.util.Log.w("NativeBridge", "bridge message failed: ${e.message}", e)
                }
            }
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            // Процесс гасится — принимать уже некому.
        }
    }

    private fun dispatchMessage(json: String) {
        val dict = try { JSONObject(json) } catch (e: Exception) { return }
        // Только наш верхний фрейм — см. [bridgeNonce].
        if (!bridgeNonceMatches(dict.optString("bridgeNonce", ""))) return
        when (dict.optString("type", "")) {
            "NETWORK_CONFIG" -> {
                val base = normalizeApiBaseUrl(dict.optString("apiBaseUrl", ""))
                if (base.isNotEmpty() && base != apiBaseUrl && isAcceptableApiBaseUrl(base)) {
                    // Токен выдан прежним сервером: новому хосту его не отдаём — ни
                    // сокетом, ни фоновым FCM (PushSession хранит адрес и токен вместе).
                    // Иначе JS одной командой уводил все запросы с токеном на свой адрес.
                    val hostChanged = runCatching { java.net.URI(base).host } .getOrNull()?.lowercase() !=
                        runCatching { java.net.URI(apiBaseUrl).host }.getOrNull()?.lowercase()
                    apiBaseUrl = base
                    if (hostChanged) {
                        wsAuthToken = ""
                        PushSession.dropToken(context)
                    }
                    PushSession.update(context, apiBaseUrl = base)
                    if (wsAuthToken.isNotEmpty()) connectWebSocket()
                }
            }
            "SET_APPEARANCE" -> {
                // Значки статус-бара/навигации, фон под вебвью и нативная панель
                // вкладок — за темой веба (styler.js). Иначе в светлой теме часы и
                // батарея белые на светлом.
                val light = dict.optString("appearance", "dark") == "light"
                val hex = dict.optString("background", "").removePrefix("#")
                val color = hex.takeIf { it.length == 6 }?.toLongOrNull(16)
                    ?.let { (0xFF000000L or it).toInt() }
                    ?: if (light) 0xFFE7E7E0.toInt() else 0xFF0B0D12.toInt()
                applyAppearance?.invoke(light, color)
            }
            "API_REQUEST" -> handleApiRequest(dict)
            "ADDON_REQUEST" -> handleAddonRequest(dict)
            "PERSIST_DEVICE_IDENTITY" -> handlePersistDeviceIdentity(dict)
            "SAVE_MESSAGE_CACHE" -> {
                // Веб шлёт строку JSON (один кусок через мост); объект — от старых бандлов.
                val json = dict.optJSONObject("cache")?.toString() ?: dict.optString("cache", "")
                if (json.isNotBlank()) {
                    val key = MessageCacheStore.storageKey(currentUsername())
                    messageCacheStore.io.execute { messageCacheStore.writeMessageCache(key, json) }
                }
            }
            "ATTACHMENT_STORE" -> handleAttachmentStore(dict)
            "CLEAR_LOCAL_DATA" -> messageCacheStore.io.execute { messageCacheStore.clearAll() }
            "SET_KEY" -> {
                if (dict.has("key")) currentE2eKey = dict.optString("key", currentE2eKey)
                dict.optJSONObject("conversationKeys")?.let { convKeys ->
                    val next = mutableMapOf<String, String>()
                    val keys = convKeys.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        next[k] = convKeys.optString(k)
                    }
                    conversationKeys = next
                    persistConversationKeys()
                }
            }
            "REFRESH_HISTORY" -> handleRefreshHistory(dict)
            "LOAD_SERVER_HISTORY" -> handleLoadServerHistory(dict)
            "LOAD_OLDER_HISTORY" -> handleLoadOlderHistory(dict)
            "SEND_MESSAGE" -> handleSendMessage(dict)
            "EDIT_MESSAGE" -> handleEditMessage(dict)
            "UPLOAD_AVATAR_REQUEST" -> handleAvatarUploadRequest(dict, delete = false)
            "DELETE_AVATAR_REQUEST" -> handleAvatarUploadRequest(dict, delete = true)
            "LOAD_AVATAR_REQUEST" -> handleLoadAvatarRequest(dict)
            "RESOLVE_TENOR" -> resolveTenor(dict.optString("url", ""), dict.optString("requestId", UUID.randomUUID().toString()))
            "DOWNLOAD_ATTACHMENT" -> saveAttachment(
                dict.optString("dataUrl", ""),
                dict.optString("filename", "attachment"),
                dict.optString("mode", "").trim(),
                dict.optString("requestId", "").trim(),
            )
            // Большие вложения мимо строки через мост: приём — скачать и расшифровать архив
            // на месте и сохранить файл (handleDownloadMessageAttachment); отправка — файл
            // приезжает кусками в app-private каталог (handleStageAttachment).
            "DOWNLOAD_MESSAGE_ATTACHMENT" -> handleDownloadMessageAttachment(dict)
            "STAGE_ATTACHMENT" -> handleStageAttachment(dict)
            "START_SCREEN_CAPTURE" -> handleStartScreenCapture(dict)
            "MEDIA_REQUEST" -> handleMediaRequest(dict)
            "DOWNLOAD_UPDATE_REQUEST" -> handleDownloadUpdate(dict)
            "INSTALL_UPDATE_REQUEST" -> handleInstallUpdate(dict)
            "GALLERY_LIST" -> emitGalleryList(dict.optString("requestId", ""), dict.optInt("limit", 240))
            "GALLERY_REQUEST_ACCESS" -> {
                val requestId = dict.optString("requestId", "")
                val launcher = requestGalleryAccess
                if (launcher == null) emitGalleryList(requestId, 240)
                else mainHandler.post { launcher(requestId, mediaGallery.requiredPermissions()) }
            }
            "GALLERY_CAPTURE" -> {
                val requestId = dict.optString("requestId", "")
                val launcher = captureGalleryPhoto
                if (launcher == null) emitGalleryEvent(JSONObject().apply {
                    put("event", "capture_failed")
                    put("requestId", requestId)
                })
                else mainHandler.post { launcher(requestId) }
            }
            "GALLERY_OPEN_SETTINGS" -> openAppSettings?.let { mainHandler.post { it() } }
            "STOP_SCREEN_CAPTURE" -> handleStopScreenCapture()
            // Интерфейс телефона — только портрет; альбомный — пока медиа на весь экран
            // (web/src/interface/media_viewer.js).
            "SCREEN_ROTATION" -> {
                val free = dict.optBoolean("free", false)
                setScreenRotationFree?.let { apply -> mainHandler.post { apply(free) } }
            }
            // Идущий звонок: сервис переднего плана + Wi‑Fi/wake lock (OngoingCallService).
            "GEO_WATCH" -> GeoTracker.sync(
                context,
                active = dict.optBoolean("active", false),
                background = dict.optBoolean("background", false),
                prompt = dict.optBoolean("prompt", true),
            )
            "CALL_STATE" -> OngoingCallService.sync(
                context,
                active = dict.optBoolean("active", false),
                camera = dict.optBoolean("camera", false),
                video = dict.optBoolean("video", false),
            )
            "CLEAR_NOTIFICATIONS" -> MessageNotifier.clearConversation(
                context,
                dict.optString("conversation", ""),
            )
            "SHOW_NOTIFICATION" -> if (dict.optBoolean("quiet", false)) {
                // Режим «в игре»: тихое уведомление ради кружка на значке (или его снятие).
                val sender = dict.optString("sender", "").trim()
                if (dict.optBoolean("clear", false)) {
                    MessageNotifier.clearQuiet(context, sender)
                } else if (hasNotificationPermission()) {
                    MessageNotifier.showQuiet(context, sender, dict.optInt("count", 1).coerceAtLeast(1))
                }
            } else showMessageNotification(
                sender = dict.optString("sender", "").trim(),
                text = dict.optString("text", ""),
                attachmentCount = dict.optInt("attachmentCount", 0),
                serverId = dict.optStringOrNull("serverId"),
                channelId = dict.optStringOrNull("channelId"),
                messageId = dict.optString("messageId", "").trim(),
                silent = dict.optBoolean("silent", false),
                alertAgain = dict.optBoolean("force", false),
                title = dict.optString("title", "").trim(),
            )
        }
    }

    // MARK: - Device identity persistence (key envelope sync)
    //
    // Mirrors iOS's WebViewStore / macOS's exportDeviceIdentityToSharedFile: without
    // this, a WebView data wipe mints a fresh device_id, orphaning every key envelope
    // addressed to the old one. Plain file under app-private storage — Android has no
    // Keychain-style consent friction, so there's no "no Keychain" workaround needed
    // here the way there is on macOS/iOS; filesDir is already private and simple.
    private fun readSharedDeviceIdentity(username: String): String? {
        val user = username.trim().lowercase()
        if (user.isEmpty()) return null
        val file = File(context.filesDir, "shared_device_identity_$user.json")
        if (!file.exists()) return null
        return try {
            val raw = file.readText().trim()
            if (raw.isEmpty()) return null
            JSONObject(raw) // validate it parses before handing back to JS
            raw
        } catch (e: Exception) {
            null
        }
    }

    /// Per-conversation E2E keys mirrored out of the WebView so they survive a
    /// relaunch or a WebView data wipe. See documentStartScript() for why.
    private fun readStoredConversationKeys(username: String): String? {
        val user = username.trim().lowercase()
        if (user.isEmpty()) return null
        val file = File(context.filesDir, "conversation_keys_$user.json")
        if (!file.exists()) return null
        return try {
            val raw = file.readText().trim()
            if (raw.isEmpty()) return null
            JSONObject(raw) // validate it parses before handing back to JS
            raw
        } catch (e: Exception) {
            null
        }
    }

    private fun persistConversationKeys() {
        val user = currentUsername()
        if (user.isEmpty()) return
        try {
            val obj = JSONObject()
            for ((scope, key) in conversationKeys) obj.put(scope, key)
            File(context.filesDir, "conversation_keys_$user.json").writeText(obj.toString())
        } catch (e: Exception) {
            // Best effort — a failed mirror still leaves the in-memory map usable.
        }
    }

    private fun handlePersistDeviceIdentity(dict: JSONObject) {
        val username = dict.optString("username", "").trim().lowercase()
        val identityJson = dict.optString("identity", "")
        if (username.isEmpty() || identityJson.isEmpty()) return
        prefs.edit().putString(LAST_USERNAME_KEY, username).apply()
        try {
            val file = File(context.filesDir, "shared_device_identity_$username.json")
            file.writeText(identityJson)
        } catch (e: Exception) {
            return
        }
        try {
            wsDeviceId = JSONObject(identityJson).optString("deviceId", wsDeviceId)
        } catch (e: Exception) {
            // keep previous wsDeviceId
        }
        PushSession.update(context, username = username, deviceId = wsDeviceId)
        sendClientPresence()
    }

    // MARK: - HTTP API bridge

    private fun handleApiRequest(dict: JSONObject) {
        val requestId = dict.optString("requestId", UUID.randomUUID().toString())
        val method = dict.optString("method", "GET").uppercase()
        val path = dict.optString("path", "")
        val rawHeaders = dict.optJSONObject("headers") ?: JSONObject()
        val bodyStr = if (dict.has("body") && !dict.isNull("body")) dict.optString("body", "") else null
        val timeoutMs = dict.optDouble("timeoutMs", 12000.0)

        val authKey = rawHeaders.keys().asSequence().firstOrNull { it.equals("Authorization", ignoreCase = true) }
        if (authKey != null) {
            val token = rawHeaders.optString(authKey, "").removePrefix("Bearer ").trim()
            if (token.isNotEmpty() && token != wsAuthToken) {
                wsAuthToken = token
                connectWebSocket()
                // Фоновому приёму FCM (PushMessagingService) нужна та же сессия, а моста
                // с его памятью в тот момент может и не быть.
                PushSession.update(context, apiBaseUrl = apiBaseUrl, authToken = token, username = currentUsername(), deviceId = wsDeviceId)
                if (PushSession.firebaseAvailable(context)) {
                    mainHandler.post { requestNotificationPermissionIfNeeded() }
                }
            }
        }
        val deviceHeader = rawHeaders.keys().asSequence().firstOrNull { it.equals("X-Zali-Device-ID", ignoreCase = true) }
        if (deviceHeader != null) {
            val device = rawHeaders.optString(deviceHeader, "").trim()
            if (device.isNotEmpty() && device != wsDeviceId) {
                wsDeviceId = device
                PushSession.update(context, deviceId = device)
                sendClientPresence()
            }
        }

        // %2e — закодированная точка: OkHttp нормализует `%2e%2e` как `..`.
        val forbidden = listOf("..", "%2F", "%2f", "%5C", "%5c", "%2e", "%2E")
        if (!path.startsWith("/api/") || forbidden.any { path.contains(it) }) {
            sendNativeResponse(requestId, ok = false, error = "Некорректный путь запроса")
            return
        }
        // Выход из аккаунта (web_push.js, unregisterNativePushDevice): с этого момента
        // фоновый приём FCM не расшифровывает и не показывает пуши ушедшего аккаунта,
        // даже если сервер ещё успеет что-то прислать.
        if (path == "/api/push/device/unregister") {
            PushSession.clear(context)
            PendingPush.clearAll(context)
        }
        val url = apiBaseUrl + path

        // Two attempts, second on a brand-new client (own connection pool) — a
        // half-open pooled connection otherwise gets reused on retry and stalls
        // again (mirrors iOS's ephemeral-session retry). First attempt is short:
        // a dead pooled socket shouldn't cost the whole budget before falling
        // back to a fresh connection.
        val totalBudget = max(timeoutMs / 1000.0, 3.0)
        val firstAttemptTimeout = min(2.0, totalBudget * 0.4)
        val finalAttemptTimeout = max(totalBudget - firstAttemptTimeout, 3.0)
        attemptApiRequest(url, method, rawHeaders, bodyStr, requestId, attempt = 1, maxAttempts = 2,
            perAttemptTimeout = firstAttemptTimeout, finalAttemptTimeout = finalAttemptTimeout)
    }

    /**
     * Адрес сервера, введённый без схемы (`192.168.0.104:3000`), OkHttp не принимает.
     * Схему подставляем сами: `http://` для localhost и частных адресов (LAN, dev-сервер),
     * иначе `https://`. Адрес с уже указанной схемой не трогаем.
     */
    /** https — любой хост; http — только локальная/частная сеть (свой сервер в LAN). */
    private fun isAcceptableApiBaseUrl(url: String): Boolean {
        val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return false
        val host = uri.host?.lowercase() ?: return false
        return when (uri.scheme?.lowercase()) {
            "https" -> true
            "http" -> host == "localhost" || host.endsWith(".local") || host.startsWith("127.") ||
                host.startsWith("10.") || host.startsWith("192.168.") ||
                Regex("""172\.(1[6-9]|2\d|3[01])\..*""").matches(host)
            else -> false
        }
    }

    private fun normalizeApiBaseUrl(raw: String): String {
        val trimmed = raw.trim().trimEnd('/')
        if (trimmed.isEmpty() || trimmed.contains("://")) return trimmed
        val host = trimmed.substringBefore(':').substringBefore('/')
        val isPrivate = host == "localhost" || host == "127.0.0.1" ||
            host.startsWith("10.") || host.startsWith("192.168.") ||
            Regex("""172\.(1[6-9]|2\d|3[01])\..*""").matches(host)
        return (if (isPrivate) "http://" else "https://") + trimmed
    }

    private fun attemptApiRequest(
        url: String, method: String, rawHeaders: JSONObject, bodyStr: String?,
        requestId: String, attempt: Int, maxAttempts: Int,
        perAttemptTimeout: Double, finalAttemptTimeout: Double,
    ) {
        val timeoutSeconds = perAttemptTimeout.toLong().coerceAtLeast(1)
        val client = if (attempt == 1) {
            httpClient.newBuilder()
                .connectTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .callTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .build()
        } else {
            OkHttpClient.Builder()
                .connectTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .callTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .build()
        }

        // Битый адрес OkHttp отвергает исключением. Раньше оно уходило наверх из
        // @JavascriptInterface и вебвью показывало «Java exception was raised».
        val builder = try {
            Request.Builder().url(url)
        } catch (e: IllegalArgumentException) {
            sendNativeResponse(requestId, ok = false, error = "Некорректный адрес сервера: $url")
            return
        }
        val keys = rawHeaders.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            builder.header(k, rawHeaders.optString(k))
        }
        // OkHttp's BridgeInterceptor overwrites the "Content-Type" header with
        // the RequestBody's own contentType() unconditionally, even when the
        // header above was already set explicitly — a hardcoded
        // "application/octet-stream" here silently clobbered JS's
        // "application/json" on every POST (e.g. login), and the server's JSON
        // extractor rejected the request outright. Must reuse whatever
        // Content-Type JS actually sent.
        val contentTypeKey = rawHeaders.keys().asSequence().firstOrNull { it.equals("Content-Type", ignoreCase = true) }
        val mediaType = (contentTypeKey?.let { rawHeaders.optString(it) } ?: "application/octet-stream").toMediaTypeOrNull()
        val needsBody = method == "POST" || method == "PUT" || method == "PATCH"
        // interface.js's nativeApiFetch always sends body:'' (empty string, not
        // null/undefined) even for bodyless GETs — bodyStr is therefore "" rather
        // than null there. OkHttp's Request.Builder throws synchronously
        // ("method GET must not have a request body") if ANY RequestBody,
        // even an empty one, is attached to GET/HEAD/DELETE — so the body must
        // be gated on the method needing one, not merely on bodyStr being
        // non-null. This crashed every native GET call (contacts/users/key
        // envelopes) with "Java exception was raised during method invocation".
        val reqBody = if (needsBody) (bodyStr ?: "").toRequestBody(mediaType) else null
        builder.method(method, reqBody)

        client.newCall(builder.build()).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (attempt < maxAttempts) {
                    val nextAttempt = attempt + 1
                    val nextTimeout = if (nextAttempt == maxAttempts) finalAttemptTimeout else perAttemptTimeout
                    attemptApiRequest(url, method, rawHeaders, bodyStr, requestId, nextAttempt, maxAttempts,
                        nextTimeout, finalAttemptTimeout)
                    return
                }
                sendNativeResponse(requestId, ok = false, error = e.message ?: "Не удалось связаться с сервером")
            }

            override fun onResponse(call: Call, response: Response) {
                response.use {
                    val headers = JSONObject()
                    for (name in it.headers.names()) {
                        headers.put(name, it.header(name))
                    }
                    val contentType = it.header("Content-Type")
                    val data = JSONObject().apply {
                        put("status", it.code)
                        put("ok", it.code in 200..299)
                        put("headers", headers)
                    }
                    // Бинарь не проходит через строковое поле: `body.string()` декодирует
                    // байты как UTF-8 и подставляет replacement-символы вместо всего, что
                    // в UTF-8 не укладывается, — то есть портит PNG/JPEG необратимо. Так
                    // молча не работали иконки и баннеры серверов.
                    if (isTextualContentType(contentType)) {
                        data.put("body", try { it.body?.string() ?: "" } catch (e: IOException) { "" })
                    } else {
                        val raw = try { it.body?.bytes() } catch (e: IOException) { null } ?: ByteArray(0)
                        data.put("body", "")
                        data.put("bodyBase64", android.util.Base64.encodeToString(raw, android.util.Base64.NO_WRAP))
                    }
                    sendNativeResponse(requestId, ok = true, data = data)
                }
            }
        })
    }

    /**
     * Можно ли отдать это тело JS-у строкой без потерь.
     *
     * Правило одно на все оболочки (macOS `NetworkService.isTextualContentType`,
     * Windows `native/api::is_textual_content_type`) — иначе одна и та же ссылка
     * приезжала бы текстом на одной платформе и base64 на другой.
     *
     * Отсутствующий Content-Type считается текстом: так вели себя все ответы до
     * появления этой развилки, и менять это для эндпойнтов, которые тип не ставят,
     * незачем.
     */
    private fun isTextualContentType(value: String?): Boolean {
        val type = value.orEmpty().substringBefore(';').trim().lowercase()
        if (type.isEmpty()) return true
        if (type.startsWith("text/")) return true
        if (type.endsWith("+json") || type.endsWith("+xml")) return true
        return type == "application/json" ||
            type == "application/javascript" ||
            type == "application/xml" ||
            type == "application/x-www-form-urlencoded"
    }

    // MARK: - Hub addons storage (ADDON_REQUEST)
    //
    // Файлы до 32 МБ: postMessage вызывается синхронно из JS, поэтому диск — в
    // своём однопоточном исполнителе (операции одного аддона не перемешиваются).
    private val addonExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "zali-addons").apply { isDaemon = true }
    }

    private fun handleAddonRequest(dict: JSONObject) {
        val requestId = dict.optString("requestId", "")
        addonExecutor.execute {
            try {
                val data = AddonStore.handle(File(context.filesDir, "addons"), dict)
                sendNativeResponse(requestId, true, data = data)
            } catch (e: AddonStore.Failure) {
                sendNativeResponse(requestId, false, error = e.message ?: "Ошибка хранилища аддонов")
            } catch (e: Exception) {
                sendNativeResponse(requestId, false, error = "Ошибка хранилища аддонов: ${e.message}")
            }
        }
    }

    /**
     * ATTACHMENT_STORE: байты вложений кеша (MessageCacheStore.kt). `put`/`drop` без ответа,
     * `list`/`get` — ответом NATIVE_RESPONSE с полями на верхнем уровне (`keys`, `dataUrl`), как у
     * macOS и Windows. Всё — на потоке кеша, в порядке прихода.
     */
    private fun handleAttachmentStore(dict: JSONObject) {
        val op = dict.optString("op", "")
        val requestId = dict.optString("requestId", "").trim()
        val key = dict.optString("key", "")
        val storage = MessageCacheStore.storageKey(currentUsername())
        val store = messageCacheStore
        when (op) {
            "put" -> {
                val dataUrl = dict.optString("dataUrl", "")
                store.io.execute { store.put(storage, key, dataUrl) }
            }
            "drop" -> {
                val list = dict.optJSONArray("keys")
                val keys = (0 until (list?.length() ?: 0)).map { list!!.optString(it, "") }
                store.io.execute { store.drop(storage, keys) }
            }
            "list" -> store.io.execute {
                val payload = JSONObject().put("requestId", requestId).put("ok", true).put("keys", store.keysJson(storage))
                val js = "window.loader && window.loader.bus.send('zali_interface:native_response', $payload);"
                mainHandler.post { webView.evaluateJavascript(js, null) }
            }
            "get" -> store.io.execute {
                val dataUrl = store.get(storage, key)
                val json = if (dataUrl != null) {
                    // data URL проверен isSafeDataUrl: встаёт между кавычками как есть, без
                    // второго прохода экранирования по мегабайтам.
                    val head = JSONObject().put("requestId", requestId).put("ok", true).toString()
                    head.dropLast(1) + ",\"dataUrl\":\"" + dataUrl + "\"}"
                } else {
                    JSONObject().put("requestId", requestId).put("ok", false).put("error", "Нет байтов вложения").toString()
                }
                deliverJson("window.loader && window.loader.bus.send('zali_interface:native_response', ", json, ");")
            }
            else -> if (requestId.isNotEmpty()) sendNativeResponse(requestId, false, error = "Неизвестная операция")
        }
    }

    /** Delivers a native bridge response into the JS bus (`onNativeResponse` in interface.js). */
    private fun sendNativeResponse(requestId: String, ok: Boolean, data: JSONObject? = null, error: String? = null) {
        val payload = JSONObject().apply {
            put("requestId", requestId)
            put("ok", ok)
            if (data != null) put("data", data)
            if (error != null) put("error", error)
        }
        deliverJson("window.loader && window.loader.bus.send('zali_interface:native_response', ", payload.toString(), ");")
    }

    // MARK: - Message sending (ZaliCoreBridge pack + multipart upload)
    //
    // Ported from macOS's `.sendMessage` IPC case + `NetworkService.uploadMessage`.
    // Packing (`ZaliCoreBridge.packMessage`) does the actual AES-256-GCM encryption
    // via Rust Core; this just builds the multipart body and uploads it.

    private fun handleSendMessage(dict: JSONObject) {
        val clientId = dict.optString("clientId", UUID.randomUUID().toString())
        // Dedup guard stays on the calling thread so two rapid sends of the same
        // clientId can't both get past it.
        if (!inFlightSendClientIds.add(clientId)) return
        // Everything below is heavy (base64-decoding every attachment data URL,
        // writing temp files, then PBKDF2 210k + AES-GCM in packMessage) and this
        // method is reached straight from `@JavascriptInterface postMessage`, which
        // Android runs SYNCHRONOUSLY — the JS caller blocks until it returns. Doing
        // the work inline froze the entire web UI for the whole pack (hundreds of ms
        // for text, seconds with an attachment) on every single send. macOS/iOS
        // (WKScriptMessageHandler) and Windows (async IPC) never block their JS side
        // this way, which is why only Android showed it.
        sendExecutor.execute { performSendMessage(dict, clientId) }
    }

    private fun performSendMessage(dict: JSONObject, clientId: String) {
        val text = dict.optString("text", "")
        val recipient = dict.optString("recipient", "")
        val sender = dict.optString("sender", "")
        val key = dict.optString("key", "").trim()
        val keyVersion = if (dict.has("keyVersion")) dict.optInt("keyVersion", 2) else 2
        val serverId = dict.optStringOrNull("serverId")
        val channelId = dict.optStringOrNull("channelId")
        // Цитата ответа и запись о звонке — непрозрачные JSON-строки, которые ядро
        // шифрует тем же ключом, что и текст. До 0.2b33 их здесь просто не читали,
        // и ответ, отправленный с телефона, приезжал собеседнику без цитаты —
        // безвозвратно, потому что восстанавливать её неоткуда.
        val callPayload = dict.optStringOrNull("call", trim = true)
        val replyPayload = dict.optStringOrNull("reply", trim = true)
        // Комментарий канала: логин автора, на чей комментарий ответили (пуш только ему).
        val notifyUser = dict.optStringOrNull("notifyUser", trim = true)

        if (key.isEmpty()) {
            inFlightSendClientIds.remove(clientId)
            sendBusEvent("on_send_error", JSONObject().apply {
                put("clientId", clientId); put("statusCode", 0); put("responseBody", "Core: E2E-ключ не задан")
            })
            return
        }
        if (!ZaliCoreBridge.isAvailable) {
            inFlightSendClientIds.remove(clientId)
            sendBusEvent("on_send_error", JSONObject().apply {
                put("clientId", clientId); put("statusCode", 0); put("responseBody", "Core: нативная библиотека не загружена")
            })
            return
        }

        val tempPath = File(context.cacheDir, "${UUID.randomUUID()}.zali").path
        val pack = stageAttachmentsForPacking(dict.optJSONArray("attachments"))
        if (pack.missing) {
            pack.tempFiles.forEach { it.delete() }
            inFlightSendClientIds.remove(clientId)
            // 400: «окончательная» ошибка для веба — повторять нечего, файла больше нет
            // (приложение чистило каталог или его перепрограммировали).
            sendBusEvent("on_send_error", JSONObject().apply {
                put("clientId", clientId); put("statusCode", 400)
                put("responseBody", "Файл больше недоступен — прикрепите его заново")
            })
            return
        }
        val packedAttachments = pack.attachments
        val tempAttachmentFiles = pack.tempFiles

        val packed = ZaliCoreBridge.packMessage(
            sender, text, tempPath, key, keyVersion, packedAttachments,
            call = callPayload, reply = replyPayload,
        )
        tempAttachmentFiles.forEach { it.delete() }
        if (!packed) {
            inFlightSendClientIds.remove(clientId)
            sendBusEvent("on_send_error", JSONObject().apply {
                put("clientId", clientId); put("statusCode", 0)
                put("responseBody", "Core: Ошибка при упаковке сообщения в Rust бэкенде")
            })
            return
        }

        val archiveFile = File(tempPath)
        uploadMessage(sender, recipient, clientId, archiveFile, serverId, channelId, keyVersion, notifyUser) { success, messageId, statusCode, responseBody ->
            inFlightSendClientIds.remove(clientId)
            if (success) {
                // Доставлено — файлы, присланные кусками, больше не нужны; до этого они
                // должны пережить повторы отправки (и перезапуск приложения).
                pack.stagedFiles.forEach { it.delete() }
                sendBusEvent("on_send_success", JSONObject().apply {
                    put("clientId", clientId); put("messageId", messageId ?: "")
                })
            } else {
                sendBusEvent("on_send_error", JSONObject().apply {
                    put("clientId", clientId); put("statusCode", statusCode ?: 0)
                    put("responseBody", (responseBody ?: "").trim())
                })
            }
            archiveFile.delete()
        }
    }

    /**
     * Раскладывает вложения из `data:`-URL по временным файлам и собирает описания
     * в том виде, в каком их ждёт `zali_net:pack_message`.
     *
     * Общая для отправки и для правки: правка заменяет архив ЦЕЛИКОМ, поэтому она
     * обязана переупаковать сообщение вместе со всеми вложениями — пропустить их
     * значит молча выбросить их из сообщения.
     *
     * Возвращает и список временных файлов: вызывающий удаляет их сразу после
     * упаковки, независимо от её исхода.
     */
    /** Итог раскладки вложений перед упаковкой. */
    private class StagedPack(
        val attachments: List<JSONObject>,
        /** Временные копии из data:-URL — удаляются сразу после упаковки. */
        val tempFiles: List<File>,
        /** Файлы, присланные кусками (STAGE_ATTACHMENT) — удаляются после УСПЕШНОЙ отправки. */
        val stagedFiles: List<File>,
        /** Вложение объявлено, а его байтов нет: отправлять нельзя, иначе оно молча пропадёт. */
        val missing: Boolean,
    )

    private fun stageAttachmentsForPacking(attachmentsIn: JSONArray?): StagedPack {
        val packedAttachments = mutableListOf<JSONObject>()
        val tempAttachmentFiles = mutableListOf<File>()
        val stagedFiles = mutableListOf<File>()
        var missing = false
        val source = attachmentsIn ?: JSONArray()

        for (i in 0 until source.length()) {
            val attachment = source.optJSONObject(i) ?: continue
            val dataUrl = attachment.optString("dataUrl", "")
            val stageId = attachment.optString("stageId", "").trim()
            val name = attachment.optString("name", "attachment.bin")
            val kind = attachment.optString("kind", "file")

            if (dataUrl.isEmpty() && stageId.isNotEmpty()) {
                // Файл, присланный кусками: упаковка читает его по пути, копировать незачем.
                val staged = stagedFile(stageId)?.takeIf { it.isFile && it.length() > 0 }
                if (staged == null) { missing = true; continue }
                val safeName = safeFileName(name, "bin")
                stagedFiles.add(staged)
                packedAttachments.add(JSONObject().apply {
                    put("path", staged.path)
                    put("archivePath", "attachments/$safeName")
                    put("name", name)
                    put("mimeType", attachment.optString("mimeType", "application/octet-stream"))
                    put("kind", kind)
                    put("size", staged.length())
                })
                continue
            }

            if (dataUrl.isEmpty()) continue
            val (bytes, mimeType, fileExtension) = decodeDataUrl(dataUrl)
            if (bytes.isEmpty()) continue

            val safeName = safeFileName(name, fileExtension)
            val tempFile = File(context.cacheDir, "${UUID.randomUUID()}_$safeName")
            tempFile.writeBytes(bytes)
            tempAttachmentFiles.add(tempFile)

            packedAttachments.add(JSONObject().apply {
                put("path", tempFile.path)
                put("archivePath", "attachments/$safeName")
                put("name", name)
                put("mimeType", if (attachment.has("mimeType")) attachment.optString("mimeType") else mimeType)
                put("kind", kind)
                put("size", if (attachment.has("size")) attachment.optLong("size") else bytes.size.toLong())
            })
        }
        return StagedPack(packedAttachments, tempAttachmentFiles, stagedFiles, missing)
    }

    // MARK: - Message edit (EDIT_MESSAGE)
    //
    // Порт macOS'ового `.editMessage` (WebView.swift) + `NetworkService.editMessage`.
    // Правка заменяет архив целиком: сервер принимает `PUT /api/message/:id` с тем же
    // multipart'ом, что и отправка (`key_version` + `file`), и сам проверяет, что
    // правит автор.

    private fun handleEditMessage(dict: JSONObject) {
        val requestId = dict.optString("requestId", dict.optString("request_id", UUID.randomUUID().toString()))
        sendExecutor.execute { performEditMessage(dict, requestId) }
    }

    private fun performEditMessage(dict: JSONObject, requestId: String) {
        val messageId = dict.optString("messageId", "").trim()
        val text = dict.optString("text", "")
        val key = dict.optString("key", "").trim()
        val keyVersion = if (dict.has("keyVersion")) dict.optInt("keyVersion", 2) else 2
        val callPayload = dict.optStringOrNull("call", trim = true)
        val replyPayload = dict.optStringOrNull("reply", trim = true)

        if (messageId.isEmpty() || key.isEmpty()) {
            sendNativeResponse(requestId, ok = false,
                error = if (key.isEmpty()) "Core: E2E-ключ не задан" else "Не указано сообщение")
            return
        }
        if (!ZaliCoreBridge.isAvailable) {
            sendNativeResponse(requestId, ok = false, error = "Core: нативная библиотека не загружена")
            return
        }

        val tempPath = File(context.cacheDir, "${UUID.randomUUID()}.zali").path
        val pack = stageAttachmentsForPacking(dict.optJSONArray("attachments"))
        if (pack.missing) {
            pack.tempFiles.forEach { it.delete() }
            sendNativeResponse(requestId, ok = false, error = "Вложение сообщения недоступно — правка отменена")
            return
        }
        val packedAttachments = pack.attachments
        val tempAttachmentFiles = pack.tempFiles
        // Автор берётся из payload'а, а не из currentUsername(): последний хранится в
        // нижнем регистре (см. handlePersistDeviceIdentity), а это поле попадает
        // внутрь архива и оттуда читается при отрисовке — правка переименовала бы
        // автора. currentUsername() остаётся страховкой на случай старого веба.
        val sender = dict.optString("sender", "").trim().ifEmpty { currentUsername() }
        val packed = ZaliCoreBridge.packMessage(
            sender, text, tempPath, key, keyVersion, packedAttachments,
            call = callPayload, reply = replyPayload,
        )
        tempAttachmentFiles.forEach { it.delete() }
        if (!packed) {
            sendNativeResponse(requestId, ok = false, error = "Core: Ошибка при упаковке сообщения")
            return
        }

        val archiveFile = File(tempPath)
        val bodyBuilder = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("key_version", max(1, keyVersion).toString())
            .addFormDataPart(
                "file", "msg.zali",
                archiveFile.asRequestBody("application/octet-stream".toMediaTypeOrNull())
            )

        // Путь собирается сегментами (`addPathSegment` кодирует их сам), а не
        // интерполяцией: id приходит из серверных данных и не должен уметь выйти за
        // пределы пути. Тот же приём, что у Windows-шелла (`path_segments_mut().push()`)
        // и macOS (`appendingPathComponent`).
        val base = apiBaseUrl.toHttpUrlOrNull()
        if (base == null) {
            archiveFile.delete()
            sendNativeResponse(requestId, ok = false, error = "Некорректный адрес сервера")
            return
        }
        val url = base.newBuilder()
            .addPathSegment("api").addPathSegment("message").addPathSegment(messageId)
            .build()

        val requestBuilder = Request.Builder().url(url).put(bodyBuilder.build())
        if (wsAuthToken.isNotEmpty()) requestBuilder.header("Authorization", "Bearer $wsAuthToken")
        if (wsDeviceId.isNotEmpty()) requestBuilder.header("X-Zali-Device-ID", wsDeviceId)

        transferClient.newCall(requestBuilder.build()).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                archiveFile.delete()
                sendNativeResponse(requestId, ok = false, error = e.message ?: "Не удалось отправить изменения")
            }
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    archiveFile.delete()
                    val bodyString = try { it.body?.string() ?: "" } catch (e: IOException) { "" }
                    if (!it.isSuccessful) {
                        sendNativeResponse(requestId, ok = false,
                            error = bodyString.trim().ifEmpty { "Не удалось отправить изменения" })
                        return
                    }
                    // Кэш расшифровки ключуется id, а содержимое под этим id только что
                    // сменилось — без сброса история вечно перерисовывала бы текст «до
                    // правки». Отрицательный кэш сбрасывается по той же причине: архив
                    // другой, прежний вердикт «не открывается» к нему не относится.
                    forgetDecryptedMessage(messageId)
                    sendNativeResponse(requestId, ok = true, data = JSONObject().put("messageId", messageId))
                }
            }
        })
    }

    private fun decodeDataUrl(value: String): Triple<ByteArray, String, String> {
        val maxDataUrlBytes = 100 * 1024 * 1024 // 100 MB
        if (value.length > maxDataUrlBytes || !value.startsWith("data:")) return Triple(ByteArray(0), "application/octet-stream", "bin")
        val comma = value.indexOf(',')
        if (comma < 0) return Triple(ByteArray(0), "application/octet-stream", "bin")
        val meta = value.substring(5, comma)
        val payload = value.substring(comma + 1)
        val mimeType = meta.split(";").firstOrNull() ?: "application/octet-stream"
        val fileExtension = when (mimeType) {
            "image/png" -> "png"
            "image/jpeg", "image/jpg" -> "jpg"
            "image/gif" -> "gif"
            "image/webp" -> "webp"
            "video/mp4" -> "mp4"
            "video/webm" -> "webm"
            else -> "bin"
        }
        val bytes = try { android.util.Base64.decode(payload, android.util.Base64.DEFAULT) } catch (e: Exception) { ByteArray(0) }
        return Triple(bytes, mimeType, fileExtension)
    }

    private fun safeFileName(name: String, fallbackExtension: String): String {
        val cleaned = name.replace(Regex("[/\\\\:?%*|\"<>]"), "_")
        return cleaned.ifEmpty { "attachment.$fallbackExtension" }
    }

    /** Считает байты, уходящие в сокет: `writeTo` пишет через прозрачный приёмник, длина не меняется. */
    private class ProgressRequestBody(
        private val delegate: okhttp3.RequestBody,
        private val onProgress: (sent: Long, total: Long) -> Unit,
    ) : okhttp3.RequestBody() {
        override fun contentType() = delegate.contentType()
        override fun contentLength() = delegate.contentLength()
        override fun writeTo(sink: okio.BufferedSink) {
            val total = contentLength()
            var sent = 0L
            val counting = object : okio.ForwardingSink(sink) {
                override fun write(source: okio.Buffer, byteCount: Long) {
                    super.write(source, byteCount)
                    sent += byteCount
                    onProgress(sent, total)
                }
            }.buffer()
            delegate.writeTo(counting)
            counting.flush()
        }
    }

    /** Multipart upload to `/api/upload`, mirroring macOS `NetworkService.uploadMessage`. */
    private fun uploadMessage(
        sender: String, receiver: String, clientId: String, archiveFile: File,
        serverId: String?, channelId: String?, keyVersion: Int, notifyUser: String?,
        completion: (success: Boolean, messageId: String?, statusCode: Int?, responseBody: String?) -> Unit,
    ) {
        val bodyBuilder = okhttp3.MultipartBody.Builder().setType(okhttp3.MultipartBody.FORM)
            .addFormDataPart("sender", sender)
            .addFormDataPart("client_id", clientId)
            .addFormDataPart("key_version", max(1, keyVersion).toString())
            .addFormDataPart("receiver", receiver)
        if (!serverId.isNullOrEmpty() && !channelId.isNullOrEmpty()) {
            bodyBuilder.addFormDataPart("server_id", serverId)
            bodyBuilder.addFormDataPart("channel_id", channelId)
            if (!notifyUser.isNullOrEmpty()) bodyBuilder.addFormDataPart("notify_user", notifyUser)
        }
        bodyBuilder.addFormDataPart(
            "file", "msg.zali",
            archiveFile.asRequestBody("application/octet-stream".toMediaTypeOrNull())
        )

        // Ход отправки — событие `on_send_progress` (кольцо на иконке файла в вебе). Шаг — целый
        // процент: иначе на быстром канале событие на каждый 8 КБ буфера OkHttp.
        var lastPercent = -1
        val uploadBody = ProgressRequestBody(bodyBuilder.build()) { sent, total ->
            if (total <= 0) return@ProgressRequestBody
            val percent = (sent * 100 / total).toInt()
            if (percent == lastPercent) return@ProgressRequestBody
            lastPercent = percent
            sendBusEvent("on_send_progress", JSONObject()
                .put("clientId", clientId).put("sent", sent).put("total", total))
        }
        val requestBuilder = Request.Builder().url("$apiBaseUrl/api/upload").post(uploadBody)
        if (wsAuthToken.isNotEmpty()) requestBuilder.header("Authorization", "Bearer $wsAuthToken")
        if (wsDeviceId.isNotEmpty()) requestBuilder.header("X-Zali-Device-ID", wsDeviceId)
        val request = requestBuilder.build()

        // Две попытки, как в macOS/Windows: транспортный сбой первой — повтор по новому
        // соединению. Тело из файла читается заново; дубль сервер склеивает по client_id.
        startUploadAttempt(uploadClient, request, retryOnFailure = true, completion = completion)
    }

    private fun startUploadAttempt(
        client: OkHttpClient,
        request: Request,
        retryOnFailure: Boolean,
        completion: (success: Boolean, messageId: String?, statusCode: Int?, responseBody: String?) -> Unit,
    ) {
        client.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (retryOnFailure && !call.isCanceled()) {
                    android.util.Log.w("ZaliNative", "upload transport error, retrying on a fresh connection: ${e.message}")
                    startUploadAttempt(uploadRetryClient(), request, retryOnFailure = false, completion = completion)
                    return
                }
                mainHandler.post { completion(false, null, null, e.message) }
            }
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    val bodyString = try { it.body?.string() ?: "" } catch (e: IOException) { "" }
                    mainHandler.post {
                        if (it.code == 201) {
                            val messageId = try { JSONObject(bodyString).optString("id") } catch (e: Exception) { null }
                            completion(true, messageId, it.code, bodyString)
                        } else {
                            completion(false, null, it.code, bodyString)
                        }
                    }
                }
            }
        })
    }

    // MARK: - Attachment download (DOWNLOAD_ATTACHMENT)
    //
    // Ported from macOS's `.downloadAttachment` IPC case + `saveAttachment`
    // (`NSSavePanel`), mirroring the iOS shell's `saveAttachment`
    // (`UIActivityViewController`). Android has no save panel either — writes to
    // the app's cache dir and launches the system share sheet via a FileProvider
    // `content://` Uri (a raw `file://` Uri throws `FileUriExposedException` on
    // targetSdk 24+); "Save to Downloads"/"Save to Drive" etc. are share-sheet
    // targets the OS already provides.

    private fun saveAttachment(dataUrl: String, filename: String, mode: String = "", requestId: String = "") {
        val (bytes, mimeType, fileExtension) = decodeDataUrl(dataUrl)
        if (bytes.isEmpty()) {
            if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = false, error = "Пустое вложение")
            return
        }
        val safeName = safeFileName(filename, fileExtension)

        // «Сразу»: файл ложится в «Загрузки/ZaliMessenger» через MediaStore, без окна выбора
        // (Android 10+; на старых системах — общий лист «Поделиться», как и в режиме «Спрашивать»).
        if (mode == "instant" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            Thread {
                try {
                    val uri = insertIntoDownloads(safeName, mimeType) { out -> out.write(bytes) }
                    if (requestId.isNotEmpty()) {
                        sendNativeResponse(
                            requestId,
                            ok = true,
                            data = JSONObject().put("name", safeName).put("folder", "Загрузки/ZaliMessenger").put("path", uri.toString()),
                        )
                    }
                } catch (e: Exception) {
                    if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = false, error = e.message ?: "Не удалось сохранить файл")
                }
            }.start()
            return
        }

        val file = File(attachmentsCacheDir(), "${UUID.randomUUID()}_$safeName")
        try {
            file.writeBytes(bytes)
        } catch (e: Exception) {
            if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = false, error = "Не удалось записать файл")
            return
        }
        shareAttachmentFile(file, safeName, requestId)
    }

    /** Каталог кэша под FileProvider (`file_paths.xml`); заодно подметает забытые файлы. */
    private fun attachmentsCacheDir(): File {
        val dir = File(context.cacheDir, "attachments").apply { mkdirs() }
        pruneOldFiles(dir, 24L * 60 * 60 * 1000)
        return dir
    }

    private fun pruneOldFiles(dir: File, maxAgeMs: Long) {
        val cutoff = System.currentTimeMillis() - maxAgeMs
        try {
            dir.listFiles()?.forEach { if (it.isFile && it.lastModified() < cutoff) it.delete() }
        } catch (e: Exception) {
        }
    }

    /** Лист «Поделиться» для файла из кэша. Ответ — «открыт», сохранит ли человек, решает он. */
    private fun shareAttachmentFile(file: File, safeName: String, requestId: String) {
        val uri = try {
            androidx.core.content.FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        } catch (e: Exception) {
            if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = false, error = "Не удалось открыть файл")
            return
        }

        val shareIntent = android.content.Intent(android.content.Intent.ACTION_SEND).apply {
            type = context.contentResolver.getType(uri) ?: "application/octet-stream"
            putExtra(android.content.Intent.EXTRA_STREAM, uri)
            addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = android.content.Intent.createChooser(shareIntent, null).apply {
            addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        mainHandler.post {
            try {
                context.startActivity(chooser)
                // Лист «Поделиться» открыт, сохранено ли — решит человек: страница
                // анимацию и тост «сохранён» не показывает (shared).
                if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = true, data = JSONObject().put("shared", true).put("name", safeName))
            } catch (e: Exception) {
                if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = false, error = "Нет приложения для сохранения файла")
            }
        }
    }

    /** Создаёт файл в «Загрузки/ZaliMessenger» (Android 10+), пишет `writer` и снимает IS_PENDING. */
    @android.annotation.SuppressLint("InlinedApi")
    private fun insertIntoDownloads(safeName: String, mimeType: String, writer: (java.io.OutputStream) -> Unit): android.net.Uri {
        val values = android.content.ContentValues().apply {
            put(android.provider.MediaStore.Downloads.DISPLAY_NAME, safeName)
            put(android.provider.MediaStore.Downloads.MIME_TYPE, mimeType.ifEmpty { "application/octet-stream" })
            put(android.provider.MediaStore.Downloads.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS + "/ZaliMessenger")
            put(android.provider.MediaStore.Downloads.IS_PENDING, 1)
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw java.io.IOException("Не удалось создать файл в «Загрузках»")
        try {
            resolver.openOutputStream(uri)?.use { writer(it) }
                ?: throw java.io.IOException("Не удалось открыть файл на запись")
        } catch (e: Exception) {
            // Не оставляем в «Загрузках» полуфайл с IS_PENDING, который галерея не покажет никогда.
            try { resolver.delete(uri, null, null) } catch (ignored: Exception) {}
            throw e
        }
        values.clear()
        values.put(android.provider.MediaStore.Downloads.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
        return uri
    }

    // MARK: - Large attachments: download by message id (DOWNLOAD_MESSAGE_ATTACHMENT)
    //
    // Вложение больше INLINE_ATTACHMENT_MAX_BYTES в веб строкой не едет (память телефона).
    // Вместо этого веб называет сообщение и файл, а мы скачиваем архив потоком на диск,
    // расшифровываем теми же ключами, что и историю, и кладём ровно этот файл в
    // «Загрузки» (или в «Поделиться») — без data:-URL и без байтов в куче.

    private fun handleDownloadMessageAttachment(dict: JSONObject) {
        val requestId = dict.optString("requestId", "")
        fun fail(message: String) {
            if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = false, error = message)
        }
        val messageId = dict.optString("messageId", "").trim()
        if (messageId.isEmpty()) return fail("Не указано сообщение")
        if (!ZaliCoreBridge.isAvailable) return fail("Core: нативная библиотека не загружена")
        if (wsAuthToken.isEmpty()) return fail("Нужно войти в аккаунт")
        val sender = dict.optString("sender", "").trim()
        val receiver = dict.optString("receiver", "").trim()
        val serverId = dict.optStringOrNull("serverId", trim = true)
        val channelId = dict.optStringOrNull("channelId", trim = true)
        val archivePath = dict.optString("archivePath", "").trim()
        val wantedName = dict.optString("name", "").trim()
        val wantedSize = dict.optLong("size", -1)
        val mode = dict.optString("mode", "").trim()
        // Видео по нажатию (режим play): уже расшифрованное открывается без новой загрузки.
        val playKey = "$messageId|${if (archivePath.isEmpty()) wantedName else archivePath}"
        if (mode == MediaPlayback.PLAY_MODE) {
            mediaPlayback.existing(playKey)?.let { hit ->
                if (requestId.isNotEmpty()) {
                    sendNativeResponse(requestId, ok = true, data = JSONObject()
                        .put("url", hit.url).put("name", wantedName).put("mimeType", hit.mime))
                }
                return
            }
        }

        val request = Request.Builder()
            .url("$apiBaseUrl/api/download/${java.net.URLEncoder.encode(messageId, "UTF-8")}")
            .header("Authorization", "Bearer $wsAuthToken")
            .build()
        transferClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                fail("Не удалось скачать файл: ${e.message ?: "нет сети"}")
            }

            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (it.code == 413) return fail("Файл сообщения превышает допустимый размер")
                    val body = it.body
                    if (!it.isSuccessful || body == null) return fail("Не удалось скачать файл")
                    val workDirName = UUID.randomUUID().toString()
                    val archiveFile = File(context.cacheDir, "dl-$workDirName.zali")
                    try {
                        // Потоком на диск: архив бывает до 100 МБ, в куче ему не место.
                        val total = body.contentLength()
                        body.byteStream().use { input ->
                            archiveFile.outputStream().use { out ->
                                val buffer = ByteArray(64 * 1024)
                                var received = 0L
                                var lastPercent = -1
                                while (true) {
                                    val read = input.read(buffer)
                                    if (read < 0) break
                                    out.write(buffer, 0, read)
                                    received += read
                                    if (total <= 0 || requestId.isEmpty()) continue
                                    val percent = (received * 100 / total).toInt()
                                    if (percent == lastPercent) continue
                                    lastPercent = percent
                                    sendBusEvent("on_download_progress", JSONObject()
                                        .put("requestId", requestId).put("received", received).put("total", total))
                                }
                            }
                        }
                    } catch (e: IOException) {
                        archiveFile.delete()
                        return fail("Загрузка прервалась: ${e.message ?: "нет сети"}")
                    }
                    cryptoExecutor.execute {
                        unpackAndDeliverAttachment(
                            archiveFile, workDirName, sender, receiver, serverId, channelId,
                            archivePath, wantedName, wantedSize, mode, requestId, playKey,
                        ) { message -> fail(message) }
                    }
                }
            }
        })
    }

    private fun unpackAndDeliverAttachment(
        archiveFile: File, workDirName: String, sender: String, receiver: String,
        serverId: String?, channelId: String?, archivePath: String, wantedName: String,
        wantedSize: Long, mode: String, requestId: String, playKey: String, fail: (String) -> Unit,
    ) {
        val tempDir = File(context.cacheDir, "dl-$workDirName-unpack")
        var delivered = false
        try {
            tempDir.mkdirs()
            val keys = ZaliCoreBridge.candidateMessageKeys(
                currentKey = currentE2eKey, conversationKeys = conversationKeys,
                participantA = sender, participantB = receiver, serverId = serverId, channelId = channelId,
            )
            val payload = ZaliCoreBridge.unpackMessage(archiveFile.path, tempDir.path, keys)
            if (payload == null) return fail("Не удалось расшифровать файл: ключ ещё не получен")
            // Сначала по пути в архиве; сообщения, закэшированные до появления пути, — по
            // имени и размеру.
            val attachment = payload.attachments.firstOrNull { archivePath.isNotEmpty() && it.archivePath == archivePath }
                ?: payload.attachments.firstOrNull { it.name == wantedName && (wantedSize < 0 || it.size == wantedSize) }
                ?: payload.attachments.firstOrNull { it.name == wantedName }
            if (attachment == null || !isSafeArchivePath(attachment.archivePath)) return fail("Файл не найден в сообщении")
            val source = File(tempDir, attachment.archivePath)
            if (!source.isFile || source.length() == 0L) return fail("Файл не найден в сообщении")
            val safeName = safeFileName(attachment.name, "bin")
            val mime = attachment.mimeType.ifEmpty { "application/octet-stream" }
            if (mode == MediaPlayback.PLAY_MODE) {
                // Не в «Загрузки»: файл переезжает в кеш и открывается в плеере на месте карточки.
                val url = try {
                    mediaPlayback.adopt(source, playKey, mime)
                } catch (e: Exception) {
                    return fail("Не удалось подготовить видео")
                } finally {
                    tempDir.deleteRecursively()
                }
                delivered = true
                if (requestId.isNotEmpty()) {
                    sendNativeResponse(requestId, ok = true, data = JSONObject()
                        .put("url", url).put("name", safeName).put("mimeType", mime))
                }
                return
            }
            delivered = true
            deliverAttachmentFile(source, safeName, mime, mode, requestId) {
                tempDir.deleteRecursively()
            }
        } finally {
            archiveFile.delete()
            // После успешной передачи каталог разбирает сам deliverAttachmentFile (файл
            // ещё нужен: его копируют в «Загрузки» или кладут под лист «Поделиться»).
            if (!delivered) tempDir.deleteRecursively()
        }
    }

    /** Файл уже расшифрован на диске: в «Загрузки» (instant, Android 10+) или под «Поделиться». */
    private fun deliverAttachmentFile(src: File, safeName: String, mimeType: String, mode: String, requestId: String, cleanup: () -> Unit) {
        if (mode == "instant" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                val uri = insertIntoDownloads(safeName, mimeType) { out -> src.inputStream().use { it.copyTo(out) } }
                if (requestId.isNotEmpty()) {
                    sendNativeResponse(
                        requestId,
                        ok = true,
                        data = JSONObject().put("name", safeName).put("folder", "Загрузки/ZaliMessenger").put("path", uri.toString()),
                    )
                }
            } catch (e: Exception) {
                if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = false, error = e.message ?: "Не удалось сохранить файл")
            } finally {
                cleanup()
            }
            return
        }
        val target = File(attachmentsCacheDir(), "${UUID.randomUUID()}_$safeName")
        try {
            if (!src.renameTo(target)) {
                src.copyTo(target, overwrite = true)
            }
        } catch (e: Exception) {
            cleanup()
            if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = false, error = "Не удалось записать файл")
            return
        }
        cleanup()
        shareAttachmentFile(target, safeName, requestId)
    }

    // MARK: - Large attachments: upload in chunks (STAGE_ATTACHMENT)
    //
    // Файл из выбора идёт в веб как data:-URL: base64-строка в JS, ещё одна копия в JSON
    // моста, ещё одна — после разбора и байты — после декодирования; на 50 МБ это сотни
    // мегабайт кучи. Для крупных файлов веб режет их на куски по 1 МиБ и присылает по одному
    // (с ответом на каждый — это и порядок, и «противодавление»); SEND_MESSAGE потом ссылается
    // на `stageId`. Каталог — filesDir, а не cacheDir: файл обязан пережить повторы отправки
    // и перезапуск приложения, система чистить кэш вправе в любой момент.

    private val stagedDir: File
        get() = File(context.filesDir, "staged_attachments").apply { mkdirs() }

    private val stageIdPattern = Regex("^[A-Za-z0-9_-]{8,64}$")
    private val stageNextIndex = java.util.concurrent.ConcurrentHashMap<String, Int>()
    private val stageExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "zali-stage").apply { isDaemon = true }
    }
    private var stagedPruned = false

    private fun stagedFile(stageId: String): File? =
        if (stageIdPattern.matches(stageId)) File(stagedDir, "$stageId.part") else null

    private fun handleStageAttachment(dict: JSONObject) {
        val requestId = dict.optString("requestId", "")
        fun respond(ok: Boolean, error: String? = null, received: Long = 0) {
            if (requestId.isEmpty()) return
            sendNativeResponse(requestId, ok, data = if (ok) JSONObject().put("received", received) else null, error = error)
        }
        val stageId = dict.optString("stageId", "").trim()
        val file = stagedFile(stageId)
        if (file == null) return respond(false, "Некорректный идентификатор файла")
        val abort = dict.optBoolean("abort", false)
        val index = dict.optInt("index", -1)
        val data = dict.optString("data", "")
        stageExecutor.execute {
            try {
                if (!stagedPruned) {
                    stagedPruned = true
                    // Файлы старше суток — хозяева ушли (сообщение отправлено или отменено).
                    pruneOldFiles(stagedDir, 24L * 60 * 60 * 1000)
                }
                if (abort) {
                    file.delete()
                    stageNextIndex.remove(stageId)
                    return@execute respond(true)
                }
                if (index == 0) {
                    file.delete()
                    stageNextIndex[stageId] = 0
                }
                if (index < 0 || index != stageNextIndex[stageId]) throw IOException("Нарушен порядок частей файла")
                val bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT)
                if (file.length() + bytes.size > MAX_STAGED_BYTES) throw IOException("Файл слишком большой")
                java.io.FileOutputStream(file, true).use { it.write(bytes) }
                stageNextIndex[stageId] = index + 1
                respond(true, received = file.length())
            } catch (e: Exception) {
                file.delete()
                stageNextIndex.remove(stageId)
                respond(false, e.message ?: "Не удалось принять файл")
            }
        }
    }

    // MARK: - Avatar (UPLOAD/DELETE/LOAD_AVATAR_REQUEST)
    //
    // Ported from macOS's `.uploadAvatarRequest`/`.deleteAvatarRequest`/`.loadAvatarRequest`
    // IPC cases + `NetworkService.performAvatarRequest`/`performAvatarFetch`, mirroring
    // the iOS shell's `handleAvatarUploadRequest`/`handleLoadAvatarRequest`.

    private fun handleAvatarUploadRequest(dict: JSONObject, delete: Boolean) {
        val requestId = dict.optString("requestId", UUID.randomUUID().toString())
        val requestBuilder = Request.Builder().url("$apiBaseUrl/api/avatar")
        if (wsAuthToken.isNotEmpty()) requestBuilder.header("Authorization", "Bearer $wsAuthToken")
        if (wsDeviceId.isNotEmpty()) requestBuilder.header("X-Zali-Device-ID", wsDeviceId)

        if (delete) {
            requestBuilder.delete()
            transferClient.newCall(requestBuilder.build()).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    sendNativeResponse(requestId, ok = false, error = e.message ?: "Не удалось выполнить операцию")
                }
                override fun onResponse(call: Call, response: Response) {
                    response.use {
                        if (!it.isSuccessful) {
                            val bodyPreview = try { it.body?.string() ?: "" } catch (e: IOException) { "" }
                            sendNativeResponse(requestId, ok = false, error = bodyPreview.ifEmpty { "Не удалось выполнить операцию" })
                            return
                        }
                        sendNativeResponse(requestId, ok = true, data = JSONObject().put("username", currentUsername()))
                    }
                }
            })
            return
        }

        val dataUrl = dict.optString("dataUrl", "")
        val mimeType = dict.optString("mimeType", "image/png")
        val filename = dict.optString("filename", "avatar.png")
        val base64 = dataUrl.substringAfterLast(",", "")
        val imageBytes = try { android.util.Base64.decode(base64, android.util.Base64.DEFAULT) } catch (e: Exception) { null }
        if (imageBytes == null || imageBytes.isEmpty()) {
            sendNativeResponse(requestId, ok = false, error = "Invalid avatar data URL")
            return
        }

        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("file", filename, imageBytes.toRequestBody(mimeType.toMediaTypeOrNull()))
            .build()
        requestBuilder.post(body)

        transferClient.newCall(requestBuilder.build()).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                sendNativeResponse(requestId, ok = false, error = e.message ?: "Не удалось выполнить операцию")
            }
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (!it.isSuccessful) {
                        val bodyPreview = try { it.body?.string() ?: "" } catch (e: IOException) { "" }
                        sendNativeResponse(requestId, ok = false, error = bodyPreview.ifEmpty { "Не удалось выполнить операцию" })
                        return
                    }
                    sendNativeResponse(requestId, ok = true, data = JSONObject().put("username", currentUsername()))
                }
            }
        })
    }

    private fun handleLoadAvatarRequest(dict: JSONObject) {
        val requestId = dict.optString("requestId", UUID.randomUUID().toString())
        val username = dict.optString("username", "").trim()
        if (username.isEmpty()) {
            sendNativeResponse(requestId, ok = false, error = "Не удалось загрузить аватар")
            return
        }
        val encoded = java.net.URLEncoder.encode(username, "UTF-8")
        val maxAvatarBytes = 2 * 1024 * 1024
        val requestBuilder = Request.Builder().url("$apiBaseUrl/api/avatar/$encoded")
        if (wsAuthToken.isNotEmpty()) requestBuilder.header("Authorization", "Bearer $wsAuthToken")

        transferClient.newCall(requestBuilder.build()).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                // No avatar set is a normal, non-error outcome (mirrors macOS's 404-as-empty).
                sendNativeResponse(requestId, ok = true, data = JSONObject().put("dataUrl", ""))
            }
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (!it.isSuccessful) {
                        sendNativeResponse(requestId, ok = true, data = JSONObject().put("dataUrl", ""))
                        return
                    }
                    val bytes = try { it.body?.bytes() } catch (e: IOException) { null }
                    if (bytes == null || bytes.size > maxAvatarBytes) {
                        sendNativeResponse(requestId, ok = false, error = "Аватар слишком большой")
                        return
                    }
                    val mimeType = it.header("Content-Type")?.trim().takeUnless { m -> m.isNullOrEmpty() } ?: "image/png"
                    val dataUrl = "data:$mimeType;base64," + android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
                    sendNativeResponse(requestId, ok = true, data = JSONObject().put("dataUrl", dataUrl))
                }
            }
        })
    }

    /** The bridge doesn't track a `SET_SESSION`-supplied username (unlike macOS), so
     * the avatar response falls back to the last-persisted device-identity username. */
    private fun currentUsername(): String = prefs.getString(LAST_USERNAME_KEY, "") ?: ""

    // MARK: - Screen capture (START_SCREEN_CAPTURE / STOP_SCREEN_CAPTURE)
    //
    // Android WebView has no getDisplayMedia() at all (Chromium/WebView
    // limitation — see project_mobile_parity_effort memory), so this drives
    // native MediaProjection capture (ScreenCaptureService) instead. Frames
    // come back on that service's own background thread via
    // onScreenCaptureFrame and are relayed to JS as screen_capture_frame bus
    // events; interface.js's onNativeScreenCaptureFrame paints them onto an
    // offscreen <canvas> and turns canvas.captureStream() into the same kind
    // of MediaStreamTrack a desktop getDisplayMedia() call would produce.

    private fun handleStartScreenCapture(dict: JSONObject) {
        val requestId = dict.optString("requestId", "")
        if (requestId.isEmpty()) return
        activeScreenCaptureRequestId = requestId
        val launcher = requestScreenCapturePermission
        if (launcher == null) {
            emitScreenCaptureError(requestId, "Демонстрация экрана недоступна")
            return
        }
        mainHandler.post { launcher(requestId) }
    }

    private fun handleStopScreenCapture() {
        if (activeScreenCaptureRequestId.isEmpty()) return
        activeScreenCaptureRequestId = ""
        context.stopService(android.content.Intent(context, ScreenCaptureService::class.java))
    }

    /** Called by MainActivity when the user declines the system screen-capture
     * consent dialog (or it's dismissed without a result). */
    fun onScreenCaptureDenied(requestId: String) {
        if (requestId != activeScreenCaptureRequestId) return
        activeScreenCaptureRequestId = ""
        if (mediaScreen?.requestId == requestId) {
            mediaScreen = null
            emitMediaError(requestId, "denied", "")
            return
        }
        emitScreenCaptureError(requestId, null)
    }

    /** Called by [ScreenCaptureService] on its own background capture thread —
     * the base64 encode happens off the main thread on purpose; only the
     * final evaluateJavascript hop needs to run there. */
    fun onScreenCaptureFrame(requestId: String, jpegBytes: ByteArray) {
        if (requestId != activeScreenCaptureRequestId) return
        val dataUrl = "data:image/jpeg;base64," + android.util.Base64.encodeToString(jpegBytes, android.util.Base64.NO_WRAP)
        val payload = JSONObject().apply {
            put("requestId", requestId)
            put("dataUrl", dataUrl)
        }
        val js = "window.loader && window.loader.bus.send('zali_interface:screen_capture_frame', $payload);"
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    /** Called by [ScreenCaptureService] when MediaProjection setup itself fails
     * (distinct from the user simply declining the consent dialog). */
    fun onScreenCaptureError(requestId: String, message: String?) {
        if (requestId != activeScreenCaptureRequestId) return
        activeScreenCaptureRequestId = ""
        val media = mediaScreen
        if (media?.requestId == requestId) {
            mediaScreen = null
            if (media.started) {
                emitMediaEvent(JSONObject().apply {
                    put("event", "error")
                    put("stream", media.stream)
                    put("message", message ?: "")
                })
            } else {
                emitMediaError(requestId, "failed", message ?: "")
            }
            return
        }
        emitScreenCaptureError(requestId, message)
    }

    // MARK: - Экран по протоколу MEDIA_REQUEST (H.264 из MediaCodec → WebMessage-порт)
    //
    // Тот же протокол, что у macOS/Windows (web/src/interface/native_media.js, скилл
    // voice-calls → native-capture.md): op start/stop/request_keyframe, ответы событием
    // шины media_event, кадры — двоичные (32 байта заголовка + Annex B). Транспорт —
    // WebMessage-порт: страница шлёт op 'transport', мы создаём канал и отдаём ей один
    // конец сообщением "zali-media-port:<секрет моста>" (вложенные фреймы секрета не
    // знают). Пока поддержки нет, страница идёт старым путём START_SCREEN_CAPTURE.

    /** `sfu` — слои прямо на SFU (options.sfu страницы, ScreenSfuLayers.kt); null — обычный поток. */
    data class MediaScreenRequest(val requestId: String, val stream: Int, val fps: Int, val maxShort: Int, val sfu: JSONObject? = null) {
        @Volatile var started = false
    }

    @Volatile private var mediaScreen: MediaScreenRequest? = null
    private var mediaPort: WebMessagePortCompat? = null
    private val mediaFramesInFlight = java.util.concurrent.atomic.AtomicInteger(0)

    fun mediaScreenRequestFor(requestId: String): MediaScreenRequest? = mediaScreen?.takeIf { it.requestId == requestId }

    /** Запрос показа ещё нужен странице (не отменён и не пережит перезагрузкой). */
    fun screenCaptureWanted(requestId: String): Boolean =
        requestId.isNotEmpty() && requestId == activeScreenCaptureRequestId

    /**
     * Новая загрузка страницы (перезагрузка, перезапуск WebView): её показ экрана умер вместе
     * с ней — новая страница не знает номера потока и `stop` не пришлёт. Без сброса `start`
     * отказывал `busy` до перезапуска приложения, а проекция и системный индикатор записи
     * оставались включёнными. Как `media::stop_all` на Windows при перезагрузке страницы.
     */
    fun onPageStarted() {
        val had = mediaScreen != null || activeScreenCaptureRequestId.isNotEmpty()
        mediaScreen = null
        activeScreenCaptureRequestId = ""
        if (had) context.stopService(android.content.Intent(context, ScreenCaptureService::class.java))
    }

    private fun handleMediaRequest(dict: JSONObject) {
        val op = dict.optString("op", "")
        val requestId = dict.optString("requestId", "")
        val stream = dict.optInt("stream", 0)
        when (op) {
            "transport" -> mainHandler.post { openMediaPort() }
            "start" -> {
                val launcher = requestScreenCapturePermission
                if (dict.optString("kind", "") != "screen" || !mediaScreenSupported || launcher == null) {
                    emitMediaError(requestId, "unsupported", "Нативный захват недоступен")
                    return
                }
                if (mediaScreen != null || activeScreenCaptureRequestId.isNotEmpty()) {
                    emitMediaError(requestId, "busy", "Экран уже показывается")
                    return
                }
                val options = dict.optJSONObject("options") ?: JSONObject()
                val maxHeight = options.optInt("maxHeight", 0)
                val req = MediaScreenRequest(
                    requestId,
                    stream,
                    options.optInt("fps", 30).coerceIn(5, 60),
                    if (maxHeight <= 0) 1080 else maxHeight.coerceIn(360, 2160),
                    options.optJSONObject("sfu")?.takeIf { sfuScreenSupported },
                )
                mediaScreen = req
                activeScreenCaptureRequestId = requestId
                mainHandler.post { launcher(requestId) }
            }
            "stop" -> {
                val media = mediaScreen ?: return
                if (media.stream != stream) return
                mediaScreen = null
                activeScreenCaptureRequestId = ""
                context.stopService(android.content.Intent(context, ScreenCaptureService::class.java))
            }
            "request_keyframe" -> ScreenCaptureService.requestKeyframe()
            "sfu_answer" -> {
                val sdp = dict.optJSONObject("options")?.optString("sdp", "") ?: ""
                if (sdp.isNotEmpty() && ScreenCaptureService.sfuAnswer(stream, sdp)) {
                    emitMediaEvent(JSONObject().apply {
                        put("event", "sfu_answer_ok")
                        if (requestId.isNotEmpty()) put("requestId", requestId)
                        put("stream", stream)
                    })
                } else {
                    emitMediaError(requestId, "not_found", "издатель экрана не найден")
                }
            }
            "sfu_fallback" -> {
                if (ScreenCaptureService.sfuFallback(stream)) {
                    emitMediaEvent(JSONObject().apply {
                        put("event", "sfu_fallback_ok")
                        if (requestId.isNotEmpty()) put("requestId", requestId)
                        put("stream", stream)
                    })
                } else {
                    emitMediaError(requestId, "not_found", "слои экрана не найдены")
                }
            }
            else -> if (requestId.isNotEmpty()) emitMediaError(requestId, "unsupported", op)
        }
    }

    /** Новый канал на каждый запрос: после перезагрузки страницы старый порт мёртв. */
    private fun openMediaPort() {
        try {
            try { mediaPort?.close() } catch (e: Exception) {}
            val ports = WebViewCompat.createWebMessageChannel(webView)
            mediaPort = ports[0]
            WebViewCompat.postWebMessage(
                webView,
                WebMessageCompat("zali-media-port:$bridgeNonce", arrayOf(ports[1])),
                android.net.Uri.parse("*"),
            )
        } catch (e: Exception) {
            mediaPort = null
            emitMediaEvent(JSONObject().apply { put("event", "transport_unavailable") })
        }
    }

    fun onMediaScreenStarted(req: MediaScreenRequest, codec: String, width: Int, height: Int, sfu: JSONObject? = null, sfuError: String? = null) {
        if (mediaScreen !== req || req.started) return
        req.started = true
        emitMediaEvent(JSONObject().apply {
            put("event", "started")
            put("requestId", req.requestId)
            put("stream", req.stream)
            put("codec", codec)
            put("label", "Экран")
            put("width", width)
            put("height", height)
            put("fps", req.fps)
            if (sfu != null) put("sfu", sfu)
            if (sfuError != null) put("sfuError", sfuError)
        })
    }

    /** Событие издателя ядра (connected, bitrates, stats, closed) → странице. */
    fun onMediaSfuEvent(req: MediaScreenRequest, ev: JSONObject) {
        if (mediaScreen !== req) return
        emitMediaEvent(JSONObject().apply {
            put("event", "sfu")
            put("stream", req.stream)
            put("sfu", ev)
        })
    }

    fun onMediaScreenEnded(req: MediaScreenRequest, reason: String) {
        if (mediaScreen !== req) return
        mediaScreen = null
        activeScreenCaptureRequestId = ""
        emitMediaEvent(JSONObject().apply {
            put("event", "ended")
            put("stream", req.stream)
            put("reason", reason)
        })
    }

    /**
     * Кадр в страницу. Порт живёт на главном потоке; если он не успевает (больше 6 кадров
     * в очереди), разностные кадры выбрасываются — кодировщик тогда даёт ключевой.
     */
    fun postMediaFrame(req: MediaScreenRequest, bytes: ByteArray, keyframe: Boolean): Boolean {
        if (mediaScreen !== req) return false
        if (!keyframe && mediaFramesInFlight.get() > 6) return false
        mediaFramesInFlight.incrementAndGet()
        mainHandler.post {
            try {
                mediaPort?.postMessage(WebMessageCompat(bytes))
            } catch (e: Exception) {
            } finally {
                mediaFramesInFlight.decrementAndGet()
            }
        }
        return true
    }

    private fun emitMediaError(requestId: String, code: String, message: String) {
        emitMediaEvent(JSONObject().apply {
            put("event", "error")
            if (requestId.isNotEmpty()) put("requestId", requestId)
            put("code", code)
            put("message", message)
        })
    }

    private fun emitMediaEvent(payload: JSONObject) {
        val js = "window.loader && window.loader.bus.send('zali_interface:media_event', $payload);"
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    private fun emitScreenCaptureError(requestId: String, message: String?) {
        val payload = JSONObject().apply {
            put("requestId", requestId)
            if (message != null) put("message", message)
        }
        val js = "window.loader && window.loader.bus.send('zali_interface:screen_capture_error', $payload);"
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    // MARK: - Автообновление: ответы вебу

    private fun handleDownloadUpdate(dict: JSONObject) {
        val requestId = dict.optString("requestId", UUID.randomUUID().toString())
        val url = dict.optString("url", "")
        val sha256 = dict.optString("sha256", "")
        // Подпись сверяет сама оболочка, как на macOS/Windows: проверке в JS одной
        // верить нельзя — мост принял бы любой адрес от любого скрипта (аудит 2026-11-19).
        val version = dict.optString("version", "")
        val signature = dict.optString("signature", "")
        if (!ReleaseSignature.verify(version, sha256, url, signature)) {
            sendNativeResponse(requestId, false, error = "Обновление не подписано официальным ключом — загрузка отменена")
            return
        }
        updateExecutor.execute {
            try {
                appUpdater.download(url, sha256) { progress ->
                    emitUpdateEvent(JSONObject().apply {
                        put("kind", "progress")
                        put("progress", progress)
                    })
                }
                sendNativeResponse(requestId, true)
            } catch (e: AppUpdater.UpdateException) {
                sendNativeResponse(requestId, false, error = e.message)
            } catch (e: Exception) {
                sendNativeResponse(requestId, false, error = "Не удалось скачать обновление: ${e.message}")
            }
        }
    }

    /** Веб не ждёт ответа на установку (на десктопе процесс к этому моменту уже
     * выходит), поэтому причина, по которой установщик не открылся, уходит ещё и
     * событием `install_error` — его показывает handleUpdateEvent. */
    private fun handleInstallUpdate(dict: JSONObject) {
        val requestId = dict.optString("requestId", UUID.randomUUID().toString())
        mainHandler.post {
            val error = appUpdater.install()
            if (error == null) {
                sendNativeResponse(requestId, true)
            } else {
                sendNativeResponse(requestId, false, error = error)
                emitUpdateEvent(JSONObject().apply {
                    put("kind", "install_error")
                    put("message", error)
                })
            }
        }
    }

    private fun emitUpdateEvent(payload: JSONObject) {
        val js = "window.loader && window.loader.bus.send('zali_interface:update_event', $payload);"
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    // MARK: - Галерея: ответы вебу

    /** Список плиток и состояние доступа. `askedBefore` — ответ пришёл после
     * системного окна разрешения: веб по нему отличает «ещё не спрашивали» от
     * «запретили» (второй раз Android окно уже может не показать). */
    fun emitGalleryList(requestId: String, limit: Int, askedBefore: Boolean = false) {
        galleryExecutor.execute {
            val access = mediaGallery.access()
            val items = mediaGallery.list(limit.coerceIn(1, 1000))
            emitGalleryEvent(JSONObject().apply {
                put("event", "list")
                put("requestId", requestId)
                put("access", access)
                put("asked", askedBefore)
                put("items", items)
            })
        }
    }

    /** Снимок с камеры готов (или отменён) — MainActivity, TakePicture. */
    fun onGalleryCapture(requestId: String, name: String?, success: Boolean) {
        val item = if (success && name != null) mediaGallery.captureItem(name) else null
        if (item == null && name != null) mediaGallery.discardCapture(name)
        emitGalleryEvent(JSONObject().apply {
            put("event", if (item != null) "captured" else "capture_cancelled")
            put("requestId", requestId)
            if (item != null) put("item", item)
        })
    }

    private fun emitGalleryEvent(payload: JSONObject) {
        val js = "window.loader && window.loader.bus.send('zali_interface:gallery_event', $payload);"
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    // MARK: - Tenor GIF preview resolution (RESOLVE_TENOR)
    //
    // Ported from macOS's `.resolveTenor` IPC case + `resolveTenor`/`extractTenorMediaURL`,
    // mirroring the iOS shell's `resolveTenor`/`extractTenorMediaURL`. Fire-and-forget:
    // result comes back via the `tenor_resolved` bus event, not `native_response`.

    private val tenorHttpClient = OkHttpClient.Builder().build()

    private fun resolveTenor(url: String, requestId: String) {
        val pageUrl = try { java.net.URL(url) } catch (e: Exception) { null }
        val host = pageUrl?.host
        if (pageUrl == null || pageUrl.protocol != "https" || host == null ||
            !(host == "tenor.com" || host.endsWith(".tenor.com"))) {
            emitTenorResolution(requestId, url, null, null, null)
            return
        }

        val request = Request.Builder().url(url)
            .header("Accept", "text/html,application/xhtml+xml")
            .header("User-Agent", "Mozilla/5.0")
            .build()

        tenorHttpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                emitTenorResolution(requestId, url, null, null, null)
            }
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    // Редирект мог увести за пределы tenor.com, а тело читалось без предела.
                    val finalHost = it.request.url.host
                    val body = it.body
                    val html = if (!(finalHost == "tenor.com" || finalHost.endsWith(".tenor.com")) ||
                        (body?.contentLength() ?: 0L) > 2L * 1024 * 1024) {
                        ""
                    } else {
                        try {
                            body?.source()?.let { src ->
                                src.request(2L * 1024 * 1024)
                                src.buffer.snapshot(minOf(src.buffer.size, 2L * 1024 * 1024).toInt()).utf8()
                            } ?: ""
                        } catch (e: IOException) { "" }
                    }
                    if (html.isEmpty()) {
                        emitTenorResolution(requestId, url, null, null, null)
                        return
                    }
                    val resolved = extractTenorMediaUrl(html)
                    emitTenorResolution(requestId, url, resolved?.first, resolved?.second, resolved?.third)
                }
            }
        })
    }

    private fun extractTenorMediaUrl(html: String): Triple<String, String, String>? {
        val patterns = listOf(
            Regex("""property=["']og:video["'][^>]*content=["']([^"']+)["']""", RegexOption.IGNORE_CASE),
            Regex("""property=["']og:image["'][^>]*content=["']([^"']+)["']""", RegexOption.IGNORE_CASE),
            Regex("""name=["']twitter:image["'][^>]*content=["']([^"']+)["']""", RegexOption.IGNORE_CASE),
            Regex("""name=["']twitter:player:stream["'][^>]*content=["']([^"']+)["']""", RegexOption.IGNORE_CASE),
        )
        for (pattern in patterns) {
            val raw = pattern.find(html)?.groupValues?.get(1)?.trim()
            if (!raw.isNullOrEmpty()) {
                val mimeType = inferTenorMimeType(raw)
                val kind = if (mimeType.startsWith("video/")) "video" else "image"
                return Triple(raw, mimeType, kind)
            }
        }
        return null
    }

    private fun inferTenorMimeType(url: String): String {
        val lower = url.lowercase()
        return when {
            lower.contains(".mp4") -> "video/mp4"
            lower.contains(".webm") -> "video/webm"
            lower.contains(".gif") -> "image/gif"
            lower.contains(".webp") -> "image/webp"
            else -> "image/png"
        }
    }

    // MARK: - Local notifications (SHOW_NOTIFICATION)
    //
    // Ported from macOS's `.showNotification` IPC case + `NativeNotificationService`,
    // mirroring the iOS shell's `showMessageNotification`/`deliverMessageNotification`.
    // Background delivery is FCM (PushMessagingService). `Web/src/interface.js`'s
    // `notifyBackgroundMessage()` fires this unconditionally (no capability gate), so
    // this always attempts delivery and just no-ops if permission isn't granted.

    private fun hasNotificationPermission(): Boolean = MessageNotifier.hasPermission(context)

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || hasNotificationPermission()) {
            requestBatteryOptimizationExemptionOnce()
            return
        }
        val activity = context as? Activity ?: return
        ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_CODE_NOTIFICATIONS)
    }

    /**
     * Один раз за установку — открываем системный экран «Оптимизация батареи», где человек сам
     * выбирает «не ограничивать» для приложения. Под экономией батареи (Doze, App Standby) FCM с
     * высоким приоритетом понижается до обычного, когда приложение долго не открывали: пуш приходит
     * пачкой при следующем пробуждении, а сокет приложения в фоне рвётся раньше. Спрашиваем уже
     * после разрешения на уведомления (при следующем входе), чтобы два системных окна не налезали
     * друг на друга.
     *
     * Прямой диалог (ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS) требует разрешения
     * REQUEST_IGNORE_BATTERY_OPTIMIZATIONS в манифесте — Play Protect блокирует установку APK с
     * ним (0.2b107–0.2b112, проверено на телефоне и в эмуляторе), поэтому разрешения нет, а экран
     * настроек открывается без него.
     */
    private fun requestBatteryOptimizationExemptionOnce() {
        val activity = context as? Activity ?: return
        val power = context.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager ?: return
        if (power.isIgnoringBatteryOptimizations(context.packageName)) return
        val prefs = context.getSharedPreferences(BATTERY_PROMPT_PREFS, Context.MODE_PRIVATE)
        if (prefs.getBoolean(BATTERY_PROMPT_ASKED, false)) return
        prefs.edit().putBoolean(BATTERY_PROMPT_ASKED, true).apply()
        try {
            activity.startActivity(
                android.content.Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            )
        } catch (e: Exception) {
            android.util.Log.w("ZaliNative", "battery optimization prompt failed: ${e.message}")
        }
    }

    // Показ — в MessageNotifier: тем же кодом пользуется фоновый приём FCM, и id
    // уведомления там и здесь выводится из id сообщения. Иначе живая доставка по
    // WebSocket и пуш об одном сообщении давали бы два уведомления.
    private fun showMessageNotification(
        sender: String,
        text: String,
        attachmentCount: Int,
        serverId: String?,
        channelId: String?,
        messageId: String,
        silent: Boolean = false,
        alertAgain: Boolean = false,
        title: String = "",
    ) {
        if (!hasNotificationPermission()) {
            requestNotificationPermissionIfNeeded()
            return
        }
        MessageNotifier.show(context, sender, text, attachmentCount, serverId, channelId, messageId, silent, alertAgain, title = title)
    }

    private fun emitTenorResolution(requestId: String, sourceUrl: String, mediaUrl: String?, mimeType: String?, kind: String?) {
        val payload = JSONObject().apply {
            put("requestId", requestId)
            put("sourceUrl", sourceUrl)
            if (mediaUrl != null) put("mediaUrl", mediaUrl)
            if (mimeType != null) put("mimeType", mimeType)
            if (kind != null) put("kind", kind)
        }
        val js = "window.loader && window.loader.bus.send('zali_interface:tenor_resolved', $payload);"
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    /** Delivers a bus event (send success/error) into the JS bus — same envelope
     * macOS/iOS use (`zali_interface:on_send_success/on_send_error`). */
    private fun sendBusEvent(event: String, payload: JSONObject) {
        val js = "window.loader && window.loader.bus.send('zali_interface:$event', $payload);"
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    // MARK: - WebSocket connect / reconnect

    private fun wsUrl(): String? {
        val base = when {
            apiBaseUrl.startsWith("https://") -> "wss://" + apiBaseUrl.removePrefix("https://")
            apiBaseUrl.startsWith("http://") -> "ws://" + apiBaseUrl.removePrefix("http://")
            else -> return "wss://msgs.zalikus.org/ws"
        }
        return "$base/ws"
    }

    private fun connectWebSocket() {
        if (wsAuthToken.isEmpty()) return
        val url = wsUrl() ?: return
        wsGeneration += 1
        val generation = wsGeneration
        wsOpen = false
        wsReconnectRunnable?.let { mainHandler.removeCallbacks(it) }
        wsReconnectRunnable = null
        wsInstance?.cancel()

        val reqBuilder = Request.Builder().url(url).header("Authorization", "Bearer $wsAuthToken")
        if (wsDeviceId.isNotEmpty()) reqBuilder.header("X-Zali-Device-ID", wsDeviceId)

        wsInstance = wsClient.newWebSocket(reqBuilder.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                mainHandler.post {
                    if (generation != wsGeneration) return@post
                    // Счётчик попыток обнуляем не на открытии, а когда сокет продержался
                    // WS_STABLE_AFTER_MS: путь, который принимает апгрейд и тут же рвёт
                    // (мобильная сеть, провайдер), иначе крутил бы реконнект с первой же
                    // паузой в 1,5 с бесконечно.
                    wsStableRunnable?.let { mainHandler.removeCallbacks(it) }
                    val stable = Runnable {
                        wsStableRunnable = null
                        if (generation == wsGeneration && wsOpen) wsReconnectAttempt = 0
                    }
                    wsStableRunnable = stable
                    mainHandler.postDelayed(stable, WS_STABLE_AFTER_MS)
                    wsOpen = true
                    setConnectionStatusJs(true)
                    sendClientPresence()
                    reportDeviceIdle(force = true)
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                mainHandler.post {
                    if (generation != wsGeneration) return@post
                    wsProbeAnswered = true
                    handleWsFrame(text)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                mainHandler.post { scheduleWsReconnect(generation) }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                mainHandler.post { scheduleWsReconnect(generation) }
            }
        })
    }

    private fun scheduleWsReconnect(generation: Int) {
        if (generation != wsGeneration) return
        wsStableRunnable?.let { mainHandler.removeCallbacks(it) }
        wsStableRunnable = null
        wsOpen = false
        setConnectionStatusJs(false)
        wsReconnectAttempt = min(wsReconnectAttempt + 1, 6)
        val baseDelay = min(2.0.pow((wsReconnectAttempt - 1).toDouble()) * 1.5, 30.0)
        val delay = baseDelay + Random.nextDouble(0.0, 0.75)
        wsReconnectRunnable?.let { mainHandler.removeCallbacks(it) }
        val runnable = Runnable {
            wsReconnectRunnable = null
            if (generation == wsGeneration) connectWebSocket()
        }
        wsReconnectRunnable = runnable
        mainHandler.postDelayed(runnable, (delay * 1000).toLong())
    }

    /**
     * Dispatches a decoded WS frame. A message-envelope frame (id/sender/receiver,
     * no `type` — matches macOS's `WsMessage`) triggers a download + decrypt via
     * [ZaliCoreBridge]; everything else here carries plaintext metadata already.
     */
    private fun handleWsFrame(text: String) {
        val raw = try { JSONObject(text) } catch (e: Exception) { return }
        val type = raw.optString("type", "")
        when (type) {
            // Ответ на пробу kickConnections — веб его не ждёт.
            "pong" -> {}
            "avatar_updated", "avatar_deleted" -> {
                val username = raw.optString("username", "")
                if (username.isEmpty()) return
                val fn = if (type == "avatar_updated") "avatarUpdated" else "avatarDeleted"
                val arg = JSONObject.quote(username)
                webView.evaluateJavascript("window.$fn && window.$fn($arg);", null)
            }
            "reaction_updated" -> {
                webView.evaluateJavascript("window.receiveReactionUpdate && window.receiveReactionUpdate($raw);", null)
            }
            "message_edited" -> {
                // Под этим id теперь другой архив, а оба кэша расшифровки ключуются
                // id: без сброса перечитанная история отвечала бы текстом «до правки»
                // до перезапуска приложения. forgetDecryptedMessage звался только у
                // автора (handleEditMessage), то есть получатель правок не видел
                // никогда. Обновление запускаем сами и ПОСЛЕ сброса: браузерный сокет
                // вебвью присылает то же событие и может успеть раньше этого кадра.
                // Зеркало Windows (native/transport.rs) и macOS (NetworkService.swift).
                val editedId = raw.optString("messageId", "")
                if (editedId.isNotEmpty()) forgetDecryptedMessage(editedId)
                webView.evaluateJavascript("window.receiveMessageEdited && window.receiveMessageEdited($raw);", null)
            }
            "key_envelope_available" -> {
                webView.evaluateJavascript("window.refreshAfterKey && window.refreshAfterKey();", null)
            }
            "device_approved" -> {
                // A peer registered or approved a device — push our conversation keys out
                // again instead of waiting for our own next login. Android handled neither
                // event before, so a phone was a permanent dead end for key redistribution.
                webView.evaluateJavascript("window.retryPublishKeys && window.retryPublishKeys();", null)
            }
            "key_republish_request" -> {
                // Deliberately NOT folded into retryPublishKeys() above, which is exactly
                // what this used to do. The sweep publishes each scope's ACTIVE key only,
                // while a participant sends this event precisely because the messages it
                // cannot read were encrypted under a key we have since demoted to an
                // `alt:` candidate — so the sweep answers with the one key the requester
                // is guaranteed to already have. It is also coalesced on a 60 s window,
                // so a targeted request often produced nothing at all. Only
                // handleKeyRepublishRequest replies with every candidate for the scope,
                // and it needs the payload to know which scope that is. Mirrors Windows
                // (native/transport.rs) and macOS (NetworkService.swift).
                webView.evaluateJavascript("window.keyRepublishRequest && window.keyRepublishRequest($raw);", null)
            }
            "" -> {
                val id = raw.optString("id", "")
                val sender = if (raw.has("sender")) raw.optString("sender") else null
                val receiver = if (raw.has("receiver")) raw.optString("receiver") else null
                if (id.isNotEmpty() && sender != null && receiver != null) {
                    val serverId = (raw.optStringOrNull("serverId") ?: raw.optStringOrNull("server_id"))
                    val channelId = (raw.optStringOrNull("channelId") ?: raw.optStringOrNull("channel_id"))
                    // Метка отправки: по ней веб склеивает своё сообщение с эхом сервера. Без неё
                    // эхо, пришедшее раньше ответа на загрузку (архив теперь едет в самом кадре и
                    // расшифровывается за миллисекунды), ложилось вторым пузырём.
                    val clientId = (raw.optStringOrNull("client_id") ?: raw.optStringOrNull("clientId"))
                    // Время сервера (RFC 3339): без него веб ставил сообщению момент, когда оно
                    // дошло до страницы, — «время отправки = время получения».
                    val sentAt = raw.optStringOrNull("timestamp")
                    // Имя архива — к записи кэша расшифровки (см. decryptedMessageArchives).
                    val archiveName = raw.optString("filename", "")
                    // Маленький архив сервер кладёт прямо в кадр (server/src/messages.rs,
                    // `inlineArchive`) — тогда отдельного GET /api/download/:id не нужно.
                    // Это круг до сервера на каждое входящее сообщение, а на мобильной
                    // сети он же ещё и заново поднимает соединение.
                    val inline = raw.optString("inlineArchive", "")
                    val inlineBytes = if (inline.isNotEmpty()) {
                        try { android.util.Base64.decode(inline, android.util.Base64.DEFAULT) } catch (e: IllegalArgumentException) { null }
                    } else null
                    if (inlineBytes != null && inlineBytes.isNotEmpty()) {
                        // Тот же исполнитель, что и у скачанного архива: unpackMessage —
                        // это PBKDF2 210k + AES-GCM, на UI-потоке он вешает приложение.
                        cryptoExecutor.execute { decryptAndDeliver(inlineBytes, id, sender, receiver, serverId, channelId, clientId, sentAt, archiveName) }
                    } else {
                        downloadAndDecryptMessage(id, sender, receiver, serverId, channelId, clientId, sentAt, archiveName)
                    }
                }
            }
            else -> {
                // Общий проброс: кадр уходит в JS как есть, смысл события знает
                // только он (dispatchRealtimeEvent в web/src/interface/state_sync.js).
                // До этого `when` просто не имел ветки else, и каждая новая
                // серверная нотификация молча терялась на Android до тех пор,
                // пока сюда не впишут её тип руками — ровно так фичи и «выходили
                // на десктопе, минуя телефон».
                //
                // voice_* исключены намеренно: голосовой сигналинг в вебе идёт по
                // собственному сокету JS, а ICE-кандидаты летят десятками в секунду —
                // гнать их ещё и через evaluateJavascript значит греть телефон впустую.
                if (!type.startsWith("voice_")) {
                    webView.evaluateJavascript(
                        "window.receiveRealtimeEvent && window.receiveRealtimeEvent($raw);",
                        null,
                    )
                }
            }
        }
    }

    // MARK: - DM history load (REFRESH_HISTORY)
    //
    // Ported from macOS's `.refreshHistory` IPC case + `WebView.reloadHistory(for:)` /
    // `NetworkService.fetchMessages`. interface.js sends this whenever a chat is
    // opened or refreshed (`syncActiveConversation()`, `refreshAfterKey()`) — until
    // this handler existed, it was silently dropped here, so DM history never loaded
    // on Android ("Начните диалог" for every real contact).
    // Токен перезагрузки — свой у каждой переписки, а не один на все.
    //
    // Раньше один счётчик делили ВСЕ личные чаты и каналы: каждый новый
    // REFRESH_HISTORY / LOAD_SERVER_HISTORY молча отменял предыдущий. Догрузка после
    // обрыва WS (catchUpBackgroundContactsAfterReconnect и ...ChannelsAfterReconnect
    // в state_sync.js) шлёт их пачкой, по одному на контакт и канал, — и загружалась
    // только последняя переписка пачки. Сообщения, пришедшие за время обрыва во все
    // остальные, не давали ни уведомления, ни счётчика, пока чат не откроешь руками.
    // Отменять имеет смысл только более старую загрузку ТОЙ ЖЕ переписки.
    private val historyReloadSeq = java.util.concurrent.atomic.AtomicInteger(0)
    private val historyReloadTokens = java.util.concurrent.ConcurrentHashMap<String, Int>()

    private fun claimHistoryReload(reloadKey: String): Int {
        val token = historyReloadSeq.incrementAndGet()
        historyReloadTokens[reloadKey] = token
        return token
    }

    private fun isCurrentHistoryReload(reloadKey: String, token: Int): Boolean =
        historyReloadTokens[reloadKey] == token

    // ...а раз загрузки больше не гасят друг друга, их число ограничено здесь.
    // Метаданные истории идут через httpClient с maxRequestsPerHost = 2 — тот же, что
    // у всех мелких API-запросов, — и пачка параллельных цепочек держала бы оба слота
    // всю догрузку. Одна загрузка за раз, самая свежая заявка первой (LIFO): чат,
    // который пользователь только что открыл, не ждёт хвоста фоновой догрузки.
    private val historyReloadGateLock = Any()
    private val pendingHistoryReloads = ArrayDeque<(() -> Unit) -> Unit>()
    private var runningHistoryReloads = 0

    private fun scheduleHistoryReload(job: (done: () -> Unit) -> Unit) {
        synchronized(historyReloadGateLock) {
            if (runningHistoryReloads >= MAX_CONCURRENT_HISTORY_RELOADS) {
                pendingHistoryReloads.addLast(job)
                return
            }
            runningHistoryReloads += 1
        }
        startHistoryReload(job)
    }

    /** `done` обязан прозвучать на любом пути выхода из `job` — иначе слот не
     * освободится, и история перестанет грузиться вовсе. Повторный вызов безвреден. */
    // Очередь загрузок, ждущих своей очереди на ЭТОМ потоке. Если задача целиком отрабатывает
    // синхронно (всё в кэше расшифровки), её done() раньше тут же запускало следующую — и так
    // вложенно на всю очередь: StackOverflowError в OkHttp Dispatcher (20.12.2026, после серии
    // перезагрузок страницы, каждая ставила свою загрузку). Теперь следующая задача встаёт в
    // очередь потока и запускается циклом ниже, когда стек развернулся.
    private val historyReloadTrampoline = ThreadLocal<ArrayDeque<(() -> Unit) -> Unit>?>()

    private fun startHistoryReload(job: (done: () -> Unit) -> Unit) {
        val queued = historyReloadTrampoline.get()
        if (queued != null) {
            queued.addLast(job)
            return
        }
        val local = ArrayDeque<(() -> Unit) -> Unit>()
        local.addLast(job)
        historyReloadTrampoline.set(local)
        try {
            while (true) runHistoryReloadJob(local.removeFirstOrNull() ?: break)
        } finally {
            historyReloadTrampoline.remove()
        }
    }

    private fun runHistoryReloadJob(job: (done: () -> Unit) -> Unit) {
        val finished = java.util.concurrent.atomic.AtomicBoolean(false)
        val done: () -> Unit = release@{
            if (!finished.compareAndSet(false, true)) return@release
            val next = synchronized(historyReloadGateLock) {
                pendingHistoryReloads.removeLastOrNull().also { if (it == null) runningHistoryReloads -= 1 }
            }
            if (next != null) startHistoryReload(next)
        }
        try {
            job(done)
        } catch (e: Exception) {
            done()
        }
    }

    private fun handleRefreshHistory(dict: JSONObject) {
        val key = dict.optString("key", "").trim()
        if (key.isNotEmpty()) currentE2eKey = key
        val peer = dict.optString("peer", "").trim()
        if (peer.isEmpty()) return
        // Дельта истории (HistoryDelta.kt): загрузка страницы, которой уже отданы записи.
        val historyPage = dict.optString("historyPage", "").trim()
        syncHistoryDepthPage(historyPage)
        // Размер окна от веба (historyWindowLimit): зажат в 10…200, по умолчанию — HISTORY_WINDOW.
        val limit = dict.optInt("limit", HISTORY_WINDOW).coerceIn(10, 200)
        val stream = dict.optBoolean("stream", false)
        val reloadKey = "dm:$peer"
        val token = claimHistoryReload(reloadKey)
        val isCurrent = { isCurrentHistoryReload(reloadKey, token) }
        scheduleHistoryReload { done ->
            if (!isCurrent()) {
                done() // a newer reload of this chat superseded this one while it waited
                return@scheduleHistoryReload
            }
            val inlineArchives = takeHistoryInlineArchives(reloadKey)
            fetchMessagesPage(peer, limit, offset = 0, inlineArchives = inlineArchives) { records, ok ->
                // Superseded, or a transient fetch failure — keep whatever's already shown, don't blank it.
                if (!isCurrent() || !ok) {
                    releaseHistoryInlineArchives(reloadKey, inlineArchives)
                    done()
                    return@fetchMessagesPage
                }
                recordHistoryDepth(reloadKey, records.size)
                if (records.isEmpty()) {
                    done()
                    mainHandler.post { webView.evaluateJavascript("window.loadHistory && window.loadHistory([]);", null) }
                    return@fetchMessagesPage
                }
                val epoch = HistoryDelta.keyEpoch(currentE2eKey, currentUsername(), conversationKeys)
                val (delta, changed) = HistoryDelta.begin(reloadKey, historyPage, epoch, records)
                val changedRecords = changed.map { records[it] }
                var streamedFirst: List<JSONObject>? = null
                renderHistoryRecords(
                    changedRecords, peer, isCurrent,
                    streamFirst = if (stream) HISTORY_STREAM_FIRST else 0,
                    onFirst = { first ->
                        if (isCurrent()) {
                            streamedFirst = first
                            delta.delivered(first.mapNotNull { it.optString("id", "").trim().ifEmpty { null } })
                            emitDmHistory(JSONArray(first), continuation = false, partial = true)
                        }
                    },
                ) { rendered ->
                    done()
                    settleHistoryInlineArchives(reloadKey, inlineArchives, records, rendered != null && isCurrent())
                    if (rendered == null || !isCurrent()) return@renderHistoryRecords
                    val first = streamedFirst
                    val out = if (first != null) streamTail(rendered, first) else rendered
                    // Отмечаем только то, что сейчас уйдёт в веб.
                    delta.delivered(out.mapNotNull { it.optString("id", "").trim().ifEmpty { null } })
                    if (first != null && out.isEmpty()) return@renderHistoryRecords
                    emitDmHistory(JSONArray(out), continuation = first != null)
                }
            }
        }
    }

    // MARK: - Channel history load (LOAD_SERVER_HISTORY)
    //
    // Порт macOS'ового `.loadServerHistory` (WebView.swift::reloadServerHistory).
    // Тот же конвейер, что и у личной переписки: страничная выборка метаданных, затем
    // последовательное скачивание и расшифровка каждого архива нативным ядром — то
    // есть с теми же кандидатами ключей и теми же кэшами.
    //
    // До 0.2b33 Android объявлял `serverHistory: false`, веб уходил в браузерную
    // ветку на WASM, а её на этой платформе нет и быть не может (ES-модули с `file://`
    // Chromium не грузит). Каналы на телефоне просто не имели истории.

    private fun handleLoadServerHistory(dict: JSONObject) {
        val serverId = dict.optString("serverId", dict.optString("server_id", "")).trim()
        val channelId = dict.optString("channelId", dict.optString("channel_id", "")).trim()
        if (serverId.isEmpty() || channelId.isEmpty()) return
        val key = dict.optString("key", "").trim()
        if (key.isNotEmpty()) currentE2eKey = key
        // Дельта истории (HistoryDelta.kt), как у личной переписки.
        val historyPage = dict.optString("historyPage", "").trim()
        syncHistoryDepthPage(historyPage)
        // Размер окна от веба (historyWindowLimit): зажат в 10…200, по умолчанию — HISTORY_WINDOW.
        val limit = dict.optInt("limit", HISTORY_WINDOW).coerceIn(10, 200)
        val stream = dict.optBoolean("stream", false)

        val reloadKey = "server:$serverId:$channelId"
        val token = claimHistoryReload(reloadKey)
        val isCurrent = { isCurrentHistoryReload(reloadKey, token) }
        scheduleHistoryReload { done ->
            if (!isCurrent()) {
                done()
                return@scheduleHistoryReload
            }
            val inlineArchives = takeHistoryInlineArchives(reloadKey)
            fetchChannelMessagesPage(serverId, channelId, limit, offset = 0, inlineArchives = inlineArchives) { records, ok ->
                // Неудача выборки не бланкует канал: пустой пуш стёр бы то, что уже видно.
                if (!isCurrent() || !ok) {
                    releaseHistoryInlineArchives(reloadKey, inlineArchives)
                    done()
                    return@fetchChannelMessagesPage
                }
                recordHistoryDepth(reloadKey, records.size)
                if (records.isEmpty()) {
                    done()
                    emitServerHistory(serverId, channelId, JSONArray())
                    return@fetchChannelMessagesPage
                }
                val epoch = HistoryDelta.keyEpoch(currentE2eKey, currentUsername(), conversationKeys)
                val (delta, changed) = HistoryDelta.begin(reloadKey, historyPage, epoch, records)
                val changedRecords = changed.map { records[it] }
                var streamedFirst: List<JSONObject>? = null
                renderHistoryRecords(
                    changedRecords, peer = "", isCurrent = isCurrent, serverId = serverId, channelId = channelId,
                    streamFirst = if (stream) HISTORY_STREAM_FIRST else 0,
                    onFirst = { first ->
                        if (isCurrent()) {
                            streamedFirst = first
                            delta.delivered(first.mapNotNull { it.optString("id", "").trim().ifEmpty { null } })
                            emitServerHistory(serverId, channelId, JSONArray(first), partial = true)
                        }
                    },
                ) { rendered ->
                    done()
                    settleHistoryInlineArchives(reloadKey, inlineArchives, records, rendered != null && isCurrent())
                    if (rendered == null || !isCurrent()) return@renderHistoryRecords
                    val first = streamedFirst
                    val out = if (first != null) streamTail(rendered, first) else rendered
                    delta.delivered(out.mapNotNull { it.optString("id", "").trim().ifEmpty { null } })
                    if (first != null && out.isEmpty()) return@renderHistoryRecords
                    emitServerHistory(serverId, channelId, JSONArray(out))
                }
            }
        }
    }

    private fun emitServerHistory(serverId: String, channelId: String, messages: JSONArray, partial: Boolean = false) {
        val payload = JSONObject().apply {
            put("serverId", serverId)
            put("channelId", channelId)
            put("messages", messages)
            if (partial) put("partial", true)
        }
        deliverJson("window.loadServerHistory && window.loadServerHistory(", payload.toString(), ");")
    }

    /** Окно переписки канала: страница самых новых (`newest_first`), в ответе — по возрастанию времени.
     * Старее окна — следующая страница с `offset` (LOAD_OLDER_HISTORY). Полной выгрузки больше нет. */
    private fun fetchChannelMessagesPage(
        serverId: String,
        channelId: String,
        limit: Int,
        offset: Int,
        inlineArchives: Boolean,
        completion: (List<JSONObject>, Boolean) -> Unit,
    ) {
        val base = apiBaseUrl.toHttpUrlOrNull()
        if (base == null) {
            completion(emptyList(), false)
            return
        }
        val url = base.newBuilder()
            .addPathSegment("api").addPathSegment("servers").addPathSegment(serverId)
            .addPathSegment("channels").addPathSegment(channelId).addPathSegment("messages")
            .addQueryParameter("limit", limit.toString())
            .addQueryParameter("offset", offset.toString())
            .addQueryParameter("newest_first", "true")
            .apply { if (inlineArchives) addQueryParameter("inlineArchives", "true") }
            .build()
        val request = Request.Builder().url(url).apply {
            if (wsAuthToken.isNotEmpty()) header("Authorization", "Bearer $wsAuthToken")
        }.build()
        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                completion(emptyList(), false)
            }
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (!it.isSuccessful) {
                        completion(emptyList(), false)
                        return
                    }
                    val bodyString = try { it.body?.string() } catch (e: IOException) { null }
                    val page = try { bodyString?.let { s -> JSONArray(s) } } catch (e: Exception) { null }
                    if (page == null) {
                        completion(emptyList(), false)
                        return
                    }
                    completion(List(page.length()) { i -> page.getJSONObject(i) }.reversed(), true)
                }
            }
        })
    }

    /** `GET /api/messages/{user}?limit&offset&newest_first=true` — окно личной переписки, как у macOS
     * `NetworkService.fetchMessages`: одна страница, по возрастанию времени в ответе. */
    private fun fetchMessagesPage(
        username: String,
        limit: Int,
        offset: Int,
        inlineArchives: Boolean,
        completion: (List<JSONObject>, Boolean) -> Unit,
    ) {
        val encodedUser = java.net.URLEncoder.encode(username, "UTF-8")
        val request = Request.Builder().url("$apiBaseUrl/api/messages/$encodedUser?limit=$limit&offset=$offset&newest_first=true${if (inlineArchives) "&inlineArchives=true" else ""}").apply {
            if (wsAuthToken.isNotEmpty()) header("Authorization", "Bearer $wsAuthToken")
        }.build()
        httpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                completion(emptyList(), false)
            }
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (!it.isSuccessful) {
                        completion(emptyList(), false)
                        return
                    }
                    val bodyString = try { it.body?.string() } catch (e: IOException) { null }
                    val page = try { bodyString?.let { s -> JSONArray(s) } } catch (e: Exception) { null }
                    if (page == null) {
                        completion(emptyList(), false)
                        return
                    }
                    completion(List(page.length()) { i -> page.getJSONObject(i) }.reversed(), true)
                }
            }
        })
    }

    // MARK: - Окно переписки и догрузка старее (LOAD_OLDER_HISTORY)
    //
    // Размер окна — как у macOS (NetworkService.historyWindowSize). Сколько самых новых строк уже
    // отдано вебу в этой загрузке страницы, хранится в historyDepths: догрузка берёт offset отсюда.
    // Новая страница (historyPage) — новая загрузка, счётчик сбрасывается.
    private val historyDepths = java.util.concurrent.ConcurrentHashMap<String, Int>()
    @Volatile private var historyDepthPage = ""
    private val HISTORY_WINDOW = 40
    // Сколько самых новых записей уходит в веб сразу, до окончания всей загрузки (stream).
    private val HISTORY_STREAM_FIRST = 12

    private fun syncHistoryDepthPage(page: String) {
        if (page.isEmpty() || page == historyDepthPage) return
        historyDepths.clear()
        historyDepthPage = page
    }

    private fun recordHistoryDepth(scope: String, through: Int) {
        historyDepths.merge(scope, through) { a, b -> maxOf(a, b) }
    }

    private fun handleLoadOlderHistory(dict: JSONObject) {
        val requestId = dict.optString("requestId", "")
        fun respond(ok: Boolean, count: Int) {
            if (requestId.isNotEmpty()) sendNativeResponse(requestId, ok = ok, data = JSONObject().put("count", count))
        }
        val historyPage = dict.optString("historyPage", "").trim()
        syncHistoryDepthPage(historyPage)
        // Размер окна от веба (historyWindowLimit): зажат в 10…200, по умолчанию — HISTORY_WINDOW.
        val limit = dict.optInt("limit", HISTORY_WINDOW).coerceIn(10, 200)
        val serverId = dict.optStringOrNull("serverId", trim = true)
        val channelId = dict.optStringOrNull("channelId", trim = true)
        val peer = dict.optString("peer", "").trim()
        val isChannel = !serverId.isNullOrEmpty() && !channelId.isNullOrEmpty()
        if (!isChannel && peer.isEmpty()) return respond(false, 0)
        val reloadKey = if (isChannel) "server:$serverId:$channelId" else "dm:$peer"
        val offset = historyDepths[reloadKey] ?: 0
        scheduleHistoryReload { done ->
            val inlineArchives = takeHistoryInlineArchives(reloadKey)
            val onPage: (List<JSONObject>, Boolean) -> Unit = onPage@{ records, ok ->
                if (!ok) {
                    releaseHistoryInlineArchives(reloadKey, inlineArchives)
                    done()
                    respond(false, 0)
                    return@onPage
                }
                recordHistoryDepth(reloadKey, offset + records.size)
                if (records.isEmpty()) {
                    releaseHistoryInlineArchives(reloadKey, inlineArchives)
                    done()
                    respond(true, 0)
                    return@onPage
                }
                val epoch = HistoryDelta.keyEpoch(currentE2eKey, currentUsername(), conversationKeys)
                val (delta, changed) = HistoryDelta.begin(reloadKey, historyPage, epoch, records)
                val changedRecords = changed.map { records[it] }
                renderHistoryRecords(
                    changedRecords,
                    peer = if (isChannel) "" else peer,
                    isCurrent = { true },
                    serverId = if (isChannel) serverId else null,
                    channelId = if (isChannel) channelId else null,
                ) { rendered ->
                    done()
                    settleHistoryInlineArchives(reloadKey, inlineArchives, records, rendered != null)
                    if (rendered == null) {
                        respond(false, 0)
                        return@renderHistoryRecords
                    }
                    delta.delivered(rendered.mapNotNull { it.optString("id", "").trim().ifEmpty { null } })
                    if (isChannel) emitServerHistory(serverId!!, channelId!!, JSONArray(rendered))
                    else deliverJson("window.loadHistory && window.loadHistory(", JSONArray(rendered).toString(), ");")
                    respond(true, records.size)
                }
            }
            if (isChannel) fetchChannelMessagesPage(serverId!!, channelId!!, limit, offset, inlineArchives, onPage)
            else fetchMessagesPage(peer, limit, offset, inlineArchives, onPage)
        }
    }

    // MARK: - Архивы в ответе истории (`inlineArchives`)
    //
    // Кэш расшифрованных ниже живёт в памяти, поэтому первая загрузка каждого
    // разговора после запуска стоила отдельного GET /api/download/:id на КАЖДУЮ
    // строку — и здесь строго последовательно, то есть сумму всех кругов до
    // сервера по мобильной сети. Первая загрузка просит небольшие архивы прямо в
    // ответе (server/src/messages.rs); дальше почти всё берётся из кэша, и байты
    // гонялись бы впустую. Неудачная загрузка отдаёт право обратно. Зеркало
    // macOS (WebView.swift) и Windows (native/cache.rs).
    private val historyInlineTaken = mutableSetOf<String>()

    private fun takeHistoryInlineArchives(scope: String): Boolean =
        synchronized(historyInlineTaken) { historyInlineTaken.add(scope) }

    private fun releaseHistoryInlineArchives(scope: String, taken: Boolean) {
        if (!taken) return
        synchronized(historyInlineTaken) { historyInlineTaken.remove(scope) }
    }

    /** Право остаётся использованным, только если загрузка отрисовалась и всё в
     * ней открылось. Вытеснена или есть нерасшифрованные строки (ключ придёт
     * позже) — вернуть, иначе загрузка, что их откроет, пойдёт по скачиванию на
     * строку. */
    private fun settleHistoryInlineArchives(scope: String, taken: Boolean, records: List<JSONObject>, shown: Boolean) {
        if (!taken) return
        val anyFailed = synchronized(failedDecryptFingerprints) {
            records.any { failedDecryptFingerprints.containsKey(it.optString("id", "").trim()) }
        }
        if (!shown || anyFailed) releaseHistoryInlineArchives(scope, taken)
    }

    // MARK: - Decrypt caches (положительный и отрицательный)
    //
    // Расшифровка одного сообщения — это PBKDF2-SHA256 по 210 000 итераций дважды на
    // КАЖДЫЙ неподошедший ключ-кандидат. История перечитывается на каждый
    // `key_envelope_available`, а он приходит именно тогда, когда переписка ещё
    // нечитаема, — то есть ровно в тот момент, когда перебор самый дорогой и самый
    // бесполезный. Оба кэша есть у macOS (`WebView.swift`) и Windows
    // (`native/cache.rs`); на Android их не было вовсе.

    private val decryptedMessageCache = object : LinkedHashMap<String, JSONObject>(64, 0.75f, false) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, JSONObject>): Boolean =
            size > DECRYPTED_CACHE_MAX_ENTRIES
    }

    /**
     * id сообщений, которые открыть НЕ удалось, вместе с отпечатком того набора
     * ключей, которым пробовали. Самопочинка сохраняется: появился новый ключ —
     * отпечаток другой, запись протухла, и повтор происходит на следующем же проходе.
     */
    private val failedDecryptFingerprints = object : LinkedHashMap<String, String>(64, 0.75f, false) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>): Boolean =
            size > DECRYPTED_CACHE_MAX_ENTRIES
    }

    /**
     * Имя архива, из которого расшифрована запись кэша. Правка заменяет архив за тем же
     * id; если устройство пропустило живой `message_edited` (сокет лежал, приложение в
     * фоне), `forgetDecryptedMessage` не вызывался, и догрузка истории с НОВЫМ filename
     * получала бы отсюда текст до правки — до перезапуска, пока остальные устройства
     * показывают новый. Другой архив — промах. Зеркало Windows
     * `cached_decrypted_message_for` и macOS `renderHistoryRecordOnce`.
     */
    private val decryptedMessageArchives = HashMap<String, String>()

    private fun cachedDecryptedMessage(messageId: String, archive: String = ""): JSONObject? {
        val id = messageId.trim()
        val stale = synchronized(decryptedMessageCache) {
            val stored = decryptedMessageArchives[id].orEmpty()
            archive.isNotBlank() && stored.isNotEmpty() && stored != archive.trim()
        }
        if (stale) {
            forgetDecryptedMessage(id)
            return null
        }
        return synchronized(decryptedMessageCache) { decryptedMessageCache[id] }
    }

    /** Размер записей кэша в символах — для общего бюджета (под `decryptedMessageCache`). */
    private val decryptedMessageCacheSizes = HashMap<String, Int>()
    private var decryptedMessageCacheChars = 0L

    private fun cacheDecryptedMessage(messageId: String, decrypted: JSONObject, archive: String = "") {
        val id = messageId.trim()
        if (id.isEmpty()) return
        // Вложения лежат внутри как inline data:-URL, поэтому кэш обязан оставаться
        // щитом от процессора, а не свалкой в памяти: держит его общий бюджет с
        // вытеснением самых старых записей. Раньше был потолок 512 К символов на
        // запись — любое фото крупнее ~380 КБ не кешировалось никогда и заново
        // скачивалось и расшифровывалось на каждом обновлении истории (зеркало
        // Windows native/cache.rs и macOS WebView.swift).
        // Размер считается по полям, а не decrypted.toString().length: тот собирал бы ещё одну
        // копию вложений (до 24 М символов) только ради длины.
        var size = decrypted.optString("text").length + 512
        decrypted.optJSONArray("attachments")?.let { list ->
            for (i in 0 until list.length()) size += list.optJSONObject(i)?.optString("dataUrl", "")?.length ?: 0
        }
        if (size > DECRYPTED_CACHE_MAX_ENTRY_CHARS) return
        synchronized(decryptedMessageCache) {
            decryptedMessageCache.remove(id)
            decryptedMessageCacheChars -= decryptedMessageCacheSizes.remove(id) ?: 0
            val iterator = decryptedMessageCache.keys.iterator()
            while (iterator.hasNext() &&
                (decryptedMessageCache.size >= DECRYPTED_CACHE_MAX_ENTRIES ||
                    decryptedMessageCacheChars + size > DECRYPTED_CACHE_MAX_TOTAL_CHARS)
            ) {
                val oldest = iterator.next()
                iterator.remove()
                decryptedMessageCacheChars -= decryptedMessageCacheSizes.remove(oldest) ?: 0
                decryptedMessageArchives.remove(oldest)
            }
            decryptedMessageCache[id] = decrypted
            if (archive.isNotBlank()) decryptedMessageArchives[id] = archive.trim() else decryptedMessageArchives.remove(id)
            decryptedMessageCacheSizes[id] = size
            decryptedMessageCacheChars += size
        }
    }

    private fun decryptKnownToFail(messageId: String, fingerprint: String): Boolean =
        synchronized(failedDecryptFingerprints) { failedDecryptFingerprints[messageId] == fingerprint }

    private fun rememberDecryptFailure(messageId: String, fingerprint: String) {
        val id = messageId.trim()
        if (id.isEmpty()) return
        synchronized(failedDecryptFingerprints) { failedDecryptFingerprints[id] = fingerprint }
    }

    /**
     * Забывает про сообщение в ОБОИХ кэшах. Зовётся после правки: архив под этим id
     * заменён целиком, поэтому и расшифрованный текст, и вердикт «не открывается»
     * относятся к тому, чего больше нет.
     */
    private fun forgetDecryptedMessage(messageId: String) {
        val id = messageId.trim()
        if (id.isEmpty()) return
        synchronized(decryptedMessageCache) {
            decryptedMessageCache.remove(id)
            decryptedMessageCacheChars -= decryptedMessageCacheSizes.remove(id) ?: 0
            decryptedMessageArchives.remove(id)
        }
        synchronized(failedDecryptFingerprints) { failedDecryptFingerprints.remove(id) }
    }

    /** Копия сообщения без байтов вложений (имя, размер, тип остаются): для строки-«нахлёста»,
     * по которой веб узнаёт, что вторая часть потоковой выдачи продолжает первую. */
    private fun withoutAttachmentPayloads(message: JSONObject): JSONObject {
        val attachments = message.optJSONArray("attachments") ?: return message
        val copy = JSONArray()
        for (i in 0 until attachments.length()) {
            val att = attachments.optJSONObject(i)
            copy.put(if (att == null) attachments.opt(i) else shallowCopyWithout(att, "dataUrl"))
        }
        return shallowCopyWithout(message, "attachments").put("attachments", copy)
    }

    /** Вторая часть потоковой выдачи: всё, чего нет в первой, плюс одна строка нахлёста (самая
     * старая из первой, без байтов) — по ней noteHistoryGap видит, что это одна непрерывная
     * страница, а не дыра. */
    private fun streamTail(rendered: List<JSONObject>, first: List<JSONObject>): List<JSONObject> {
        val firstIds = first.mapNotNull { it.optString("id", "").trim().ifEmpty { null } }.toHashSet()
        val rest = rendered.filter { it.optString("id", "").trim().let { id -> id.isEmpty() || id !in firstIds } }
        if (rest.isEmpty()) return rest
        return listOf(withoutAttachmentPayloads(first.first())) + rest
    }

    private fun emitDmHistory(messages: JSONArray, continuation: Boolean, partial: Boolean = false) {
        val prefix = (if (continuation) "window.__zaliHistoryContinuation = true; " else "") +
            (if (partial) "window.__zaliHistoryPartial = true; " else "")
        deliverJson("${prefix}window.loadHistory && window.loadHistory(", messages.toString(), ");")
    }

    /**
     * Данные в страницу: `before` + json + `after`, не останавливая экран.
     *
     * Главный поток рисует кадры, а раньше на нём шли и сериализация (JSONArray внутри шаблона в
     * `mainHandler.post { … }`), и передача мегабайт base64 одной строкой: 598 и 194 мс замершего экрана на
     * одну переписку с фото (трассы V2036, 2026-12-22). Поэтому json приходит сюда готовой строкой, а
     * крупный уходит кусками — между ними Looper успевает отдать кадр (сообщения vsync идут вне очереди).
     * Порядок доставок сохраняется: последний скрипт встаёт в ту же очередь после своих кусков.
     */
    private fun deliverJson(before: String, json: String, after: String) {
        if (json.length <= DELIVERY_CHUNK_CHARS) {
            val js = before + json + after
            mainHandler.post { webView.evaluateJavascript(js, null) }
            return
        }
        val slot = "p" + deliverySeq.incrementAndGet()
        var parts = 0
        var from = 0
        while (from < json.length) {
            var to = minOf(from + DELIVERY_CHUNK_CHARS, json.length)
            // Не резать суррогатную пару: половинка не переживёт перекодировку на пути в страницу.
            if (to < json.length && Character.isHighSurrogate(json[to - 1])) to -= 1
            val js = "((window.__zaliParts = window.__zaliParts || {}).$slot = window.__zaliParts.$slot || []).push(${JSONObject.quote(json.substring(from, to))});"
            mainHandler.post { webView.evaluateJavascript(js, null) }
            parts += 1
            from = to
        }
        // Страница перезагрузилась посреди передачи — кусков не хватает; новая попросит историю сама.
        val js = "(() => { const all = window.__zaliParts || {}; const parts = all.$slot; delete all.$slot; " +
            "if (!parts || parts.length !== $parts) return; const data = JSON.parse(parts.join('')); ${before}data$after })();"
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    /** Sequentially downloads + decrypts every record (mirrors macOS's `for record in
     * records { await ... }` — not parallel: a burst of many concurrent downloads
     * previously saturated the connection pool and stalled every request, see
     * NativeBridge's httpClient dispatcher comment above). */
    private fun renderHistoryRecords(
        records: List<JSONObject>,
        peer: String,
        isCurrent: () -> Boolean,
        serverId: String? = null,
        channelId: String? = null,
        streamFirst: Int = 0,
        onFirst: ((List<JSONObject>) -> Unit)? = null,
        completion: (List<JSONObject>?) -> Unit,
    ) {
        // Идём от САМОГО НОВОГО сообщения к старому (records — по возрастанию времени): на всю
        // пачку действует бюджет inline-вложений (HISTORY_INLINE_BUDGET_CHARS), и его должны
        // получить те, что на экране. Что в бюджет не влезло, уходит в веб описанием без
        // `dataUrl` — карточкой «нажми, чтобы скачать» (DOWNLOAD_MESSAGE_ATTACHMENT). Раньше
        // 40–80 сообщений с вложениями до 16 МБ собирались в ОДНУ строку JSON: порядка 150 МБ
        // при куче 256 МБ — OutOfMemoryError в этом самом месте (12 падений с 17.12.2026 на V2036),
        // а до него — паузы сборщика мусора на главном потоке. Результат складывается по
        // исходному индексу, порядок для веба прежний.
        val slots = arrayOfNulls<JSONObject>(records.size)
        val budget = longArrayOf(HISTORY_INLINE_BUDGET_CHARS)
        // Не рекурсия: запись, найденная в кэше расшифровки, отдаёт результат синхронно, и вложенный
        // вызов на каждую запись упёрся в StackOverflowError (OkHttp Dispatcher, 19–20.12.2026).
        // Цикл ниже забирает синхронные завершения без роста стека; асинхронные просто запускают
        // цикл заново из своего потока.
        val running = java.util.concurrent.atomic.AtomicBoolean(false)
        val again = java.util.concurrent.atomic.AtomicBoolean(false)
        var step = 0
        var firstSent = false
        fun next() {
            if (!running.compareAndSet(false, true)) {
                again.set(true)
                return
            }
            try {
                do {
                    again.set(false)
                    // null = эту загрузку перебила более новая загрузка той же переписки.
                    // Молча выйти, как раньше, нельзя: completion освобождает слот
                    // scheduleHistoryReload.
                    if (!isCurrent()) {
                        completion(null)
                        return
                    }
                    if (step >= records.size) {
                        completion(slots.filterNotNull())
                        return
                    }
                    // Потоковая выдача: самые новые `streamFirst` записей уходят в веб, как только
                    // расшифрованы, — не дожидаясь остальных (раньше чат на телефоне пустел до
                    // конца всей загрузки и появлялся целиком). Остальное придёт в completion.
                    if (!firstSent && onFirst != null && streamFirst > 0 && records.size > streamFirst && step >= streamFirst) {
                        firstSent = true
                        val first = slots.slice((records.size - streamFirst) until records.size).filterNotNull()
                        if (first.isNotEmpty()) onFirst(first)
                    }
                    val index = records.size - 1 - step
                    step += 1
                    renderHistoryRecord(records[index], peer, serverId, channelId) { result ->
                        if (result != null) slots[index] = withinInlineBudget(result, budget)
                        next()
                    }
                } while (again.getAndSet(false))
            } finally {
                running.set(false)
            }
            // Асинхронное завершение могло прийти в щель между проверкой цикла и снятием флага.
            if (again.get()) next()
        }
        next()
    }

    /**
     * Сообщение для веба с учётом оставшегося бюджета inline-вложений: вложение, чей `dataUrl`
     * не влезает, отдаётся без него (имя, размер, тип, archivePath остаются). Исходный JSON
     * (он лежит в кэше расшифровки) не трогается — копируются только затронутые уровни.
     */
    private fun withinInlineBudget(message: JSONObject, budget: LongArray): JSONObject {
        val attachments = message.optJSONArray("attachments") ?: return message
        var replaced: JSONArray? = null
        for (i in 0 until attachments.length()) {
            val attachment = attachments.optJSONObject(i) ?: continue
            val length = attachment.optString("dataUrl", "").length
            if (length == 0) continue
            if (length <= budget[0]) {
                budget[0] -= length.toLong()
                continue
            }
            val array = replaced ?: JSONArray().also { copy ->
                for (j in 0 until attachments.length()) copy.put(attachments.opt(j))
                replaced = copy
            }
            array.put(i, shallowCopyWithout(attachment, "dataUrl"))
        }
        val array = replaced ?: return message
        return shallowCopyWithout(message, "attachments").put("attachments", array)
    }

    private fun shallowCopyWithout(source: JSONObject, skip: String): JSONObject {
        val copy = JSONObject()
        val keys = source.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (key != skip) copy.put(key, source.opt(key))
        }
        return copy
    }

    /** archivePath comes from message.json INSIDE the (peer-authored) archive — the
     * SDK never validates it, so a malicious value like "../../secret" would make
     * `File(tempDir, archivePath)` resolve outside tempDir and read an arbitrary
     * local file. Mirrors the guard in apps/windows/src/native/messages.rs and
     * macOS's NetworkService.safeAttachmentURL: only a plain relative path with no
     * ".." segments is accepted. */
    private fun isSafeArchivePath(path: String): Boolean {
        if (path.isEmpty() || path.startsWith("/") || path.contains('\\')) return false
        return path.split('/').none { it.isEmpty() || it == ".." }
    }

    /**
     * Вложения расшифрованного архива в том виде, в каком их ждёт веб. Вкладываются
     * inline как `data:`-URL до [INLINE_ATTACHMENT_MAX_BYTES]; крупнее едут только
     * описанием — докачки по требованию в вебе НЕТ (комментарий «докачиваются» был
     * обещанием, которого никто не исполнил), так что такое вложение скачать нельзя, и веб
     * показывает карточку с пояснением (`renderAttachmentPreview`). Раньше порог был 2 МБ
     * (перенесён с macOS, где его потом убрали именно за это): любой файл больше
     * приезжал на телефон безымянной заглушкой, и «Файлы на телефонах не скачиваются».
     * Потолок — память: файл копируется в base64, JSON и строку страницы одновременно,
     * поэтому «без предела», как на компьютерах, телефону не по силам.
     */
    private fun renderedAttachments(payload: ZaliCoreBridge.MessagePayload, tempDir: File): JSONArray {
        val attachments = JSONArray()
        for (attachment in payload.attachments) {
            val rendered = JSONObject().apply {
                put("name", attachment.name)
                put("mimeType", attachment.mimeType)
                put("kind", attachment.kind)
                put("size", attachment.size)
                // По нему DOWNLOAD_MESSAGE_ATTACHMENT находит файл в архиве, когда
                // содержимое сюда не поместилось.
                put("archivePath", attachment.archivePath)
            }
            if (attachment.size <= INLINE_ATTACHMENT_MAX_BYTES && isSafeArchivePath(attachment.archivePath)) {
                val attachmentFile = File(tempDir, attachment.archivePath)
                if (attachmentFile.exists()) {
                    val b64 = android.util.Base64.encodeToString(attachmentFile.readBytes(), android.util.Base64.NO_WRAP)
                    rendered.put("dataUrl", "data:${attachment.mimeType};base64,$b64")
                }
            }
            attachments.put(rendered)
        }
        return attachments
    }

    /**
     * Расшифрованное содержимое (`sender`/`text`/`call`/`reply`/`attachments`) —
     * ровно то, что кладётся в положительный кэш. Метаданные (реакции, время) в него
     * НЕ попадают: они меняются независимо от архива, и закэшировать их значило бы
     * показывать вчерашние реакции.
     */
    private fun decryptedContent(payload: ZaliCoreBridge.MessagePayload, tempDir: File): JSONObject =
        JSONObject().apply {
            put("sender", payload.sender)
            put("text", payload.text)
            payload.call?.let { put("call", it) }
            payload.reply?.let { put("reply", it) }
            put("attachments", renderedAttachments(payload, tempDir))
        }

    /** Склейка расшифрованного содержимого со свежими метаданными записи истории. */
    private fun buildHistoryOutput(
        messageId: String,
        record: JSONObject,
        decrypted: JSONObject,
        receiver: String,
        serverId: String?,
        channelId: String?,
    ): JSONObject = JSONObject().apply {
        put("id", messageId)
        put("clientId", record.optString("clientId", record.optString("client_id", "")))
        // Автор — тот, кого сервер проставил из JWT; `sender` внутри архива пишет сам
        // отправитель и может назваться кем угодно (аудит 2026-11-19).
        put("sender", record.optString("sender", "").trim().ifEmpty { decrypted.optString("sender") })
        put("receiver", receiver)
        put("text", decrypted.optString("text"))
        put("attachments", decrypted.optJSONArray("attachments") ?: JSONArray())
        if (decrypted.has("call")) put("call", decrypted.optString("call"))
        if (decrypted.has("reply")) put("reply", decrypted.optString("reply"))
        put("timestamp", record.opt("timestamp"))
        put("reactions", record.optJSONArray("reactions") ?: JSONArray())
        put("myReactions", record.optJSONArray("myReactions") ?: JSONArray())
        if (serverId != null) put("serverId", serverId)
        if (channelId != null) put("channelId", channelId)
    }

    private fun renderHistoryRecord(
        record: JSONObject,
        peer: String,
        serverId: String?,
        channelId: String?,
        completion: (JSONObject?) -> Unit,
    ) {
        val messageId = record.optString("id", "").trim()
        if (messageId.isEmpty()) {
            completion(null)
            return
        }
        val sender = record.optString("sender", peer)
        val receiver = record.optString("receiver", peer)
        val clientId = record.optString("clientId", record.optString("client_id", ""))

        fun placeholder(text: String): JSONObject = JSONObject().apply {
            put("id", messageId)
            put("clientId", clientId)
            put("sender", sender)
            put("receiver", receiver)
            put("text", text)
            put("attachments", JSONArray())
            put("timestamp", record.opt("timestamp"))
            put("reactions", record.optJSONArray("reactions") ?: JSONArray())
            put("myReactions", record.optJSONArray("myReactions") ?: JSONArray())
            if (serverId != null) put("serverId", serverId)
            if (channelId != null) put("channelId", channelId)
        }

        if (!ZaliCoreBridge.isAvailable) {
            completion(placeholder("⚠️ Не удалось загрузить сообщение"))
            return
        }

        // Уже расшифровано в этой сессии — ни скачивания, ни PBKDF2.
        cachedDecryptedMessage(messageId, record.optString("filename", ""))?.let { cached ->
            completion(buildHistoryOutput(messageId, record, cached, receiver, serverId, channelId))
            return
        }

        val keys = ZaliCoreBridge.candidateMessageKeys(
            currentKey = currentE2eKey, conversationKeys = conversationKeys,
            participantA = sender, participantB = receiver,
            serverId = serverId, channelId = channelId,
        )
        val fingerprint = ZaliCoreBridge.candidateKeysFingerprint(keys)
        if (decryptKnownToFail(messageId, fingerprint)) {
            // Тот же плейсхолдер, что и у неудачной ветки ниже, а не null: вернуть
            // ничего значило бы выкинуть сообщение из истории, то есть разменять
            // сэкономленный PBKDF2 на исчезающее сообщение.
            val hasScopeKey = ZaliCoreBridge.hasConversationScopeKey(
                conversationKeys = conversationKeys,
                participantA = sender, participantB = receiver,
                serverId = serverId, channelId = channelId,
            )
            completion(placeholder(
                if (hasScopeKey) "🔒 Сообщение зашифровано другим ключом"
                else "🔑 Получение ключа…"
            ))
            return
        }

        fun decryptArchive(bytes: ByteArray) {
            val workDirName = UUID.randomUUID().toString()
            val archiveFile = File(context.cacheDir, "$workDirName.zali")
            val tempDir = File(context.cacheDir, "$workDirName-unpack")
            try {
                archiveFile.writeBytes(bytes)
                tempDir.mkdirs()

                val payload = ZaliCoreBridge.unpackMessage(archiveFile.path, tempDir.path, keys)
                if (payload == null) {
                    rememberDecryptFailure(messageId, fingerprint)
                    // Before key sync converges on a freshly logged-in device the
                    // only candidate is currentE2eKey, so this fails for every
                    // message. "Encrypted with another key" is a permanent-sounding
                    // verdict on a state that repairs itself once the envelope lands.
                    val hasScopeKey = ZaliCoreBridge.hasConversationScopeKey(
                        conversationKeys = conversationKeys,
                        participantA = sender, participantB = receiver,
                        serverId = serverId, channelId = channelId,
                    )
                    completion(placeholder(
                        if (hasScopeKey) "🔒 Сообщение зашифровано другим ключом"
                        else "🔑 Получение ключа…"
                    ))
                    return
                }

                val decrypted = decryptedContent(payload, tempDir)
                cacheDecryptedMessage(messageId, decrypted, record.optString("filename", ""))
                completion(buildHistoryOutput(messageId, record, decrypted, receiver, serverId, channelId))
            } finally {
                archiveFile.delete()
                tempDir.deleteRecursively()
            }
        }

        // Архив приехал прямо в ответе истории (`inlineArchive`) — скачивать нечего.
        // Через cryptoExecutor, а не здесь же: расшифровка — PBKDF2, а прямой вызов
        // ещё и углублял бы цепочку next() → completion → next() на каждую строку.
        val inline = record.optString("inlineArchive", "")
        val inlineBytes = if (inline.isNotEmpty()) {
            try { android.util.Base64.decode(inline, android.util.Base64.DEFAULT) } catch (e: IllegalArgumentException) { null }
        } else null
        if (inlineBytes != null && inlineBytes.isNotEmpty()) {
            cryptoExecutor.execute { decryptArchive(inlineBytes) }
            return
        }

        val encodedId = java.net.URLEncoder.encode(messageId, "UTF-8")
        val request = Request.Builder().url("$apiBaseUrl/api/download/$encodedId").apply {
            if (wsAuthToken.isNotEmpty()) header("Authorization", "Bearer $wsAuthToken")
        }.build()
        transferClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                completion(placeholder("⚠️ Не удалось загрузить сообщение"))
            }
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (it.code == 413) {
                        completion(placeholder("📦 Файл сообщения превышает допустимый размер"))
                        return
                    }
                    if (!it.isSuccessful) {
                        completion(placeholder("⚠️ Не удалось загрузить сообщение"))
                        return
                    }
                    val bytes = try { it.body?.bytes() } catch (e: IOException) { null }
                    if (bytes == null) {
                        completion(placeholder("⚠️ Не удалось загрузить сообщение"))
                        return
                    }
                    decryptArchive(bytes)
                }
            }
        })
    }

    // MARK: - Message download + decrypt (ZaliCoreBridge)

    /** Downloads the `.zali` archive for a WS-pushed message envelope. Server-side
     * authorization (the download endpoint only serves archives the caller is
     * entitled to) is the relevance filter — no client-side pre-check. */
    private fun downloadAndDecryptMessage(id: String, sender: String, receiver: String, serverId: String?, channelId: String?, clientId: String? = null, sentAt: String? = null, archiveName: String = "") {
        if (!ZaliCoreBridge.isAvailable) return
        val encodedId = java.net.URLEncoder.encode(id, "UTF-8")
        val request = Request.Builder().url("$apiBaseUrl/api/download/$encodedId").apply {
            if (wsAuthToken.isNotEmpty()) header("Authorization", "Bearer $wsAuthToken")
        }.build()
        transferClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {}
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (!it.isSuccessful) return
                    val bytes = try { it.body?.bytes() } catch (e: IOException) { null } ?: return
                    // NOT mainHandler: unpackMessage is PBKDF2 210k + AES-GCM, and
                    // running it on the UI thread janked (and on slow devices ANR'd)
                    // the app on every single incoming message.
                    cryptoExecutor.execute { decryptAndDeliver(bytes, id, sender, receiver, serverId, channelId, clientId, sentAt, archiveName) }
                }
            }
        })
    }

    /** Unpacks + decrypts a downloaded `.zali` archive via [ZaliCoreBridge] and calls
     * `window.receiveMessage(...)` with the plaintext. A message encrypted under a
     * key this device hasn't synced yet is silently dropped, matching macOS. */
    private fun decryptAndDeliver(archiveBytes: ByteArray, id: String, sender: String, receiver: String, serverId: String?, channelId: String?, clientId: String? = null, sentAt: String? = null, archiveName: String = "") {
        val workDirName = UUID.randomUUID().toString()
        val archiveFile = File(context.cacheDir, "$workDirName.zali")
        val tempDir = File(context.cacheDir, "$workDirName-unpack")
        try {
            archiveFile.writeBytes(archiveBytes)
            tempDir.mkdirs()

            // Кандидаты: ключ своего scope, текущий активный, затем ограниченный и
            // отсортированный хвост из остальных (см. candidateMessageKeys). Раньше
            // здесь дописывались ВСЕ значения мапы без потолка — на каждый
            // неподошедший ключ два прохода PBKDF2 по 210 000 итераций.
            val keys = ZaliCoreBridge.candidateMessageKeys(
                currentKey = currentE2eKey, conversationKeys = conversationKeys,
                participantA = sender, participantB = receiver, serverId = serverId, channelId = channelId
            )
            val fingerprint = ZaliCoreBridge.candidateKeysFingerprint(keys)
            if (decryptKnownToFail(id, fingerprint)) return

            val payload = ZaliCoreBridge.unpackMessage(archiveFile.path, tempDir.path, keys)
            if (payload == null) {
                rememberDecryptFailure(id, fingerprint)
                return
            }

            val decrypted = decryptedContent(payload, tempDir)
            cacheDecryptedMessage(id, decrypted, archiveName)

            val messagePayload = JSONObject().apply {
                put("id", id)
                // Автор от сервера (из JWT), не из архива — см. buildHistoryOutput.
                put("sender", sender.trim().ifEmpty { payload.sender })
                put("receiver", receiver)
                put("text", payload.text)
                put("attachments", decrypted.optJSONArray("attachments") ?: JSONArray())
                // Цитата ответа и запись о звонке лежат ВНУТРИ шифротекста. receiveMessage()
                // в interface.js собирает сообщение по полям, а не спредом, — поле,
                // забытое здесь, теряется при живой доставке и «чинится» только
                // следующей перезагрузкой истории.
                payload.call?.let { put("call", it) }
                payload.reply?.let { put("reply", it) }
                // Время сервера из кадра доставки — то же, что у строк истории. Раньше его не
                // было, и веб подставлял момент, когда сообщение дошло до страницы: после сна
                // телефона или обрыва сокета вся пачка вставала с одним временем «сейчас», а
                // по нему двигалась отметка «прочитано» и глушила уведомления. Нет времени
                // сервера — время из архива (unix-секунды, часы отправителя): веб приводит
                // число к ISO сам (normalizeMessageTimestamp).
                if (!sentAt.isNullOrBlank()) put("timestamp", sentAt)
                else if (payload.timestamp > 0) put("timestamp", payload.timestamp)
                if (serverId != null) put("serverId", serverId)
                if (channelId != null) put("channelId", channelId)
                if (!clientId.isNullOrEmpty()) put("clientId", clientId)
            }
            // evaluateJavascript must be called on the main thread — this method now
            // runs on cryptoExecutor.
            deliverJson("window.receiveMessage && window.receiveMessage(", messagePayload.toString(), ");")
        } finally {
            archiveFile.delete()
            tempDir.deleteRecursively()
        }
    }

    /** MainActivity.onStart/onStop. См. PushSession.appVisible. */
    // Пул HTTP-соединений остывает: nginx держит keepalive 180 с, и следующая
    // отправка после паузы платит полный TCP+TLS. Замер 2026-09-16 с боевого
    // сервера: 390 мс по холодному соединению против 155 мс по живому. Пока
    // приложение на экране и есть сессия, держим соединение тёплым копеечным
    // запросом; в фоне таймер снят — там батарея дороже этих миллисекунд.
    private val warmupIntervalMs = 60_000L
    private val warmupRunnable = object : Runnable {
        override fun run() {
            warmApiConnection()
            mainHandler.postDelayed(this, warmupIntervalMs)
        }
    }

    private fun warmApiConnection() {
        if (wsAuthToken.isEmpty()) return
        // /health, а не /api/version: платформы `android` сервер не знает и отвечал бы
        // 400 раз в минуту с каждого телефона.
        val request = Request.Builder().url("$apiBaseUrl/health").build()
        // Ответ не нужен — нужен живой сокет. Ошибку глотаем: прогрев не обязан
        // ничего гарантировать, а шуметь в лог раз в минуту при плохой сети он не должен.
        for (client in listOf(httpClient, transferClient)) {
            client.newCall(request).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {}
                override fun onResponse(call: Call, response: Response) { response.close() }
            })
        }
    }

    /** Последнее действие в приложении и то, что о нём уже знает сервер (elapsedRealtime). */
    private var lastUserActivityAt = 0L
    private var lastReportedActivityAt = 0L

    /**
     * Маршрут уведомлений по активности (server/src/device_activity.rs): уведомление уходит
     * только на устройства, где человек что-то делал последние две минуты, а если
     * бездельничают все — на все. Телефон активен, если его касались, открыли, свернули
     * или закрыли приложение меньше двух минут назад — поэтому и onStart, и onStop здесь
     * тоже действия. После закрытия сокета не будет, но сервер помнит время по устройству
     * и шлёт пуш через FCM.
     *
     * Веб в вебвью этого не делает — он видит мост, а свёрнутый вебвью ничего не видит.
     * Отправка — раз в 30 с, пока человек активен; перестал — молчим, простой растёт сам.
     * Вызывается с главного потока (MainActivity.dispatchTouchEvent, setAppVisible).
     */
    fun noteUserActivity(force: Boolean = false) {
        lastUserActivityAt = SystemClock.elapsedRealtime()
        reportDeviceIdle(force)
    }

    private fun reportDeviceIdle(force: Boolean = false) {
        val socket = wsInstance ?: return
        if (wsDeviceId.isEmpty() || lastUserActivityAt == 0L) return
        if (!force && lastUserActivityAt - lastReportedActivityAt < DEVICE_IDLE_REPORT_MS) return
        val idleSeconds = (SystemClock.elapsedRealtime() - lastUserActivityAt) / 1000
        val payload = JSONObject().apply {
            put("type", "client_idle")
            put("deviceId", wsDeviceId)
            put("idleSeconds", idleSeconds)
            // Окно активности сервер выбирает по типу: телефону — минута
            // (server/src/device_activity.rs, DeviceKind).
            put("kind", "mobile")
        }
        if (socket.send(payload.toString())) lastReportedActivityAt = lastUserActivityAt
    }

    fun setAppVisible(visible: Boolean) {
        PushSession.appVisible = visible
        GeoTracker.setAppVisible(visible)
        noteUserActivity(force = true)
        mainHandler.removeCallbacks(warmupRunnable)
        if (visible) mainHandler.postDelayed(warmupRunnable, warmupIntervalMs)
        sendClientPresence()
        // Вернулись в приложение: сокет мог умереть или сидеть в бэкоффе, пока процесс был в
        // фоне, и сообщение, о котором сказал пуш, не пришло бы до пинга OkHttp (до 50 с) или
        // конца бэкоффа (до 30 с). Проверяем сразу, с коротким дедлайном; сеть не менялась,
        // пулы HTTP не трогаем.
        if (visible && wsAuthToken.isNotEmpty()) kickWebSocket(WS_FOREGROUND_PROBE_TIMEOUT_MS)
        // Вебвью без onPause остаётся «видимым» и в фоне — фокус сообщаем явно
        // (isAppAttended в web/src/interface/notifications.js).
        val js = "window.__zaliNativeAppFocus = $visible; var ui = window.__ZALI_INTERFACE; " +
            "if (ui && ui.onNativeAppFocusChange) ui.onNativeAppFocusChange();"
        mainHandler.post { webView.evaluateJavascript(js, null) }
        if (visible) deliverPendingPush()
    }

    /**
     * Тексты, которые фоновый пуш расшифровал до открытия (PendingPush.kt), — в веб через
     * тот же `receiveMessage`, что и живую доставку. Запись удаляем, только когда веб
     * подтвердил приём (`true`); страница ещё не готова — ждём следующего вызова
     * (onPageFinished и показ приложения). Дубли с сокетом отсекает `receiveMessage` по id.
     */
    fun deliverPendingPush() {
        val context = this.context
        val username = PushSession.load(context)?.username ?: return
        for (item in PendingPush.all(context, username)) {
            val id = item.optString("id")
            if (id.isEmpty()) continue
            val js = "(function(){ if (!window.receiveMessage) return false; " +
                "window.receiveMessage($item); return true; })();"
            mainHandler.post {
                webView.evaluateJavascript(js) { result ->
                    if (result == "true") PendingPush.remove(context, username, id)
                }
            }
        }
    }

    /**
     * Сообщает серверу, смотрят ли в приложение на этом устройстве, — тем же событием
     * `client_presence`, что и браузер (web/src/interface/web_push.js). По нему сервер не
     * шлёт FCM-пуш на телефон в руках и шлёт, когда приложение ушло в фон, даже если
     * WebSocket ещё жив (server/src/push.rs::push_suppressed_for). Веб в Android-вебвью
     * этого не делает: он видит нативный мост и молчит.
     */
    private fun sendClientPresence() {
        val socket = wsInstance ?: return
        val payload = JSONObject().apply {
            put("type", "client_presence")
            put("attended", PushSession.appVisible)
            put("deviceId", wsDeviceId)
        }
        socket.send(payload.toString())
    }

    /** Нажатие на уведомление (MainActivity): открыть его переписку, как только веб поднимется. */
    /** Кнопка уведомления-звонка — в веб (`handleCallNotificationAction`, voice_call.js). */
    fun handleCallNotificationAction(action: String, roomId: String, from: String) {
        val payload = JSONObject().apply {
            put("action", action)
            put("roomId", roomId)
            put("from", from)
        }
        val js = """
            (function act(attempt) {
              var ui = window.__ZALI_INTERFACE;
              if (ui && ui.S && ui.S.session && ui.S.session.token && ui.handleCallNotificationAction) {
                ui.handleCallNotificationAction($payload);
              } else if (attempt < 180) {
                setTimeout(function () { act(attempt + 1); }, 250);
              }
            })(0);
        """.trimIndent()
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    /**
     * Сигналинг звонков на Android идёт по сокету ВЕБВЬЮ (`voice: false`), а не по нативному
     * OkHttp-сокету: нативный сокет `voice_*` отбрасывает (handleWsFrame). Поэтому живость
     * нативного сокета ничего не говорит о том, дойдёт ли до страницы звонок, а в фоне сокет
     * вебвью умирает молча. Пинок заставляет страницу проверить свой сокет прямо сейчас
     * (kickBrowserVoiceSocket в voice_transport.js): жив — остаётся, нет — переподключение.
     * Главный поток.
     */
    private fun kickBrowserVoiceSocketJs(reason: String) {
        val js = "var ui = window.__ZALI_INTERFACE; " +
            "if (ui && ui.kickBrowserVoiceSocket) ui.kickBrowserVoiceSocket(${JSONObject.quote(reason)});"
        webView.evaluateJavascript(js, null)
    }

    /**
     * Пуш о звонке пришёл, пока приложение на экране. Раньше его просто отбрасывали
     * («приложение звонит само, по сокету»), но сокет вебвью мог быть мёртв — тогда звонок
     * пропадал совсем: страница о нём не знала, пуш не показан.
     *
     * Теперь страницу пинают (после переподключения звонок приезжает снимком комнаты), а
     * через несколько секунд проверяют, звонит ли она: нет — показываем уведомление-звонок.
     * Звонит, ответила или звонок уже кончился — не делаем ничего.
     */
    fun ensureIncomingCallRings(roomId: String, from: String, declineToken: String) {
        mainHandler.post {
            kickBrowserVoiceSocketJs("call push")
            mainHandler.postDelayed({
                if (CallNotifier.wasEnded(roomId)) return@postDelayed
                val room = JSONObject.quote(roomId)
                val js = "(function(){ var ui = window.__ZALI_INTERFACE; var v = ui && ui.voice; " +
                    "return !!(v && ((v.incomingInvite && v.incomingInvite.roomId === $room) || v.roomId === $room)); })();"
                webView.evaluateJavascript(js) { result ->
                    if (result == "true" || CallNotifier.wasEnded(roomId)) return@evaluateJavascript
                    if (!MessageNotifier.canNotify(context)) return@evaluateJavascript
                    android.util.Log.i("ZaliNative", "incoming call $roomId not rung by the page; showing the notification")
                    CallNotifier.showIncoming(context, roomId, from, declineToken)
                }
            }, INCOMING_CALL_PAGE_GRACE_MS)
        }
    }

    fun openConversationFromNotification(sender: String?, serverId: String?, channelId: String?) {
        val target = JSONObject().apply {
            put("sender", sender.orEmpty())
            put("serverId", serverId.orEmpty())
            put("channelId", channelId.orEmpty())
        }
        val js = """
            (function open(attempt) {
              var ui = window.__ZALI_INTERFACE;
              if (ui && ui.S && ui.S.session && ui.S.session.token && ui.openConversationFromNotification) {
                ui.openConversationFromNotification($target);
              } else if (attempt < 60) {
                setTimeout(function () { open(attempt + 1); }, 250);
              }
            })(0);
        """.trimIndent()
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    /** Ссылка из браузера: страница сама ждёт интерфейс и вход, затем открывает (deep_links.js). */
    fun openExternalLink(link: String) {
        val js = """
            (function open(attempt) {
              var ui = window.__ZALI_INTERFACE;
              if (ui && ui.openZaliLink) {
                ui.openZaliLink(${JSONObject.quote(link)});
              } else if (attempt < 60) {
                setTimeout(function () { open(attempt + 1); }, 250);
              }
            })(0);
        """.trimIndent()
        mainHandler.post { webView.evaluateJavascript(js, null) }
    }

    private fun setConnectionStatusJs(connected: Boolean) {
        webView.evaluateJavascript("window.setConnectionStatus && window.setConnectionStatus($connected);", null)
    }

    fun teardown() {
        cryptoExecutor.shutdown()
        sendExecutor.shutdown()
        try {
            connectivityManager?.unregisterNetworkCallback(networkCallback)
        } catch (e: IllegalArgumentException) {
            // Не был зарегистрирован (см. init).
        }
        wsReconnectRunnable?.let { mainHandler.removeCallbacks(it) }
        wsReconnectRunnable = null
        wsInstance?.cancel()
        if (activeInstance === this) activeInstance = null
        context.stopService(android.content.Intent(context, ScreenCaptureService::class.java))
    }

    companion object {
        private const val LAST_USERNAME_KEY = "last_username"

        /** Кусок deliverJson: 256 Ки символов главный поток передаёт за несколько мс. */
        private const val DELIVERY_CHUNK_CHARS = 256 * 1024

        /** Сколько ждать ответа на пробу сокета после смены сети (kickConnections). */
        private const val WS_KICK_PROBE_TIMEOUT_MS = 5_000L
        /** Возврат из фона: человек уже смотрит в экран, ждать пять секунд ответа нечем. */
        private const val WS_FOREGROUND_PROBE_TIMEOUT_MS = 2_000L
        /** Сколько сокет должен прожить, чтобы бэкофф реконнекта сбросился. */
        private const val WS_STABLE_AFTER_MS = 15_000L

        /** Сколько ждать, пока страница сама зазвонит, прежде чем показать звонок из пуша (ensureIncomingCallRings). */
        private const val INCOMING_CALL_PAGE_GRACE_MS = 3_000L

        /** Пока человек активен, `client_idle` уходит не чаще (noteUserActivity). */
        private const val DEVICE_IDLE_REPORT_MS = 30_000L

        /** Потолки обоих кэшей расшифровки — те же, что у Windows (`native/cache.rs`). */
        private const val DECRYPTED_CACHE_MAX_ENTRIES = 400
        // Inline-вложение — до INLINE_ATTACHMENT_MAX_BYTES (16 МБ) → ~22 М символов base64.
        private const val DECRYPTED_CACHE_MAX_ENTRY_CHARS = 24 * 1024 * 1024
        // Общий бюджет (символы JSON; в куче строка Java — до 2 байт на символ).
        private const val DECRYPTED_CACHE_MAX_TOTAL_CHARS = 48L * 1024 * 1024

        /** Потолок файла, присланного кусками: совпадает с лимитом сервера (MAX_UPLOAD_BYTES прода). */
        private const val MAX_STAGED_BYTES = 100L * 1024 * 1024

        /** Вложения до этого размера едут в веб inline (`renderedAttachments`), остальные нельзя скачать. */
        private const val INLINE_ATTACHMENT_MAX_BYTES = 16L * 1024 * 1024

        /**
         * Сколько символов inline `data:`-URL всего уходит в веб одной пачкой истории (≈12 МБ файлов).
         * Строка пачки собирается трижды (JSONArray, toString, склейка с вызовом loadHistory), поэтому
         * пик в куче — около 4× от этого числа; бюджет держит его заведомо ниже 256 МБ роста кучи.
         */
        private const val HISTORY_INLINE_BUDGET_CHARS = 16L * 1024 * 1024

        private const val REQUEST_CODE_NOTIFICATIONS = 4201
        private const val BATTERY_PROMPT_PREFS = "zali_battery_prompt"
        private const val BATTERY_PROMPT_ASKED = "asked"
        /** См. scheduleHistoryReload: одна загрузка истории за раз. */
        private const val MAX_CONCURRENT_HISTORY_RELOADS = 1
        /** Feature-checked at the call site before using [androidx.webkit.WebViewCompat.addDocumentStartJavaScript]. */
        val documentStartScriptSupported: Boolean
            get() = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        /** See the "Screen capture" section above — lets [ScreenCaptureService]
         * (started via Intent, not direct construction) reach back into the
         * live bridge to push frames/errors. */
        @Volatile
        var activeInstance: NativeBridge? = null

        /** Кадры двоичными через WebMessage-порт и есть кодировщик H.264. */
        val mediaScreenSupported: Boolean by lazy {
            try {
                WebViewFeature.isFeatureSupported(WebViewFeature.CREATE_WEB_MESSAGE_CHANNEL) &&
                    WebViewFeature.isFeatureSupported(WebViewFeature.POST_WEB_MESSAGE) &&
                    WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_PORT_POST_MESSAGE) &&
                    WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER) &&
                    ScreenH264Encoder.available()
            } catch (e: Exception) {
                false
            }
        }

        /** Слои прямо на SFU: нужен издатель ядра (libzali_messenger_core с фичей sfu). */
        val sfuScreenSupported: Boolean by lazy { mediaScreenSupported && ZaliCoreBridge.isAvailable }
    }
}
