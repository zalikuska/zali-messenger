package org.zalikus.messenger

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.hardware.Sensor
import android.hardware.SensorManager
import android.hardware.TriggerEvent
import android.hardware.TriggerEventListener
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Геопозиция для «Карты» (GEO_WATCH из веба, web/src/interface/geo.js).
 *
 * Точки берёт `LocationManager` (GPS + сеть, без Google Play Services) и отдаёт вебу через
 * `window.receiveNativeGeo`; шифрует и отправляет их сам веб — так же, как в браузере.
 *
 * `active` — позиция кому-то нужна (открыт экран карты или человек делится).
 * `background` — человек делится: тогда, пока приложение свёрнуто или экран погас, точки
 * продолжают идти. Для этого [GeoShareService] — сервис переднего плана типа `location` с
 * постоянным уведомлением. Его запускает открытое приложение (кнопка «Делиться»), поэтому
 * хватает разрешения «во время использования»: `ACCESS_BACKGROUND_LOCATION` не нужен
 * (Android 10+ считает местоположение из такого сервиса доступом во время использования).
 * Без `background` слежение стоит, пока приложение не на экране.
 *
 * Два режима. **Живой** — карта открыта и на экране: спутники и сеть раз в 5 с.
 * **Экономный** — всё остальное, пока человек делится: что и когда включать, решает
 * [GeoPowerPolicy] (стоит на месте — спутники выключены, не ловят — тоже).
 * Вебвью в фоне живо и исполняет JS — тот же механизм держит звонок (OngoingCallService).
 */
object GeoTracker {
    private const val TAG = "ZaliGeo"
    private const val LIVE_INTERVAL_MS = 5_000L
    private const val LIVE_DISTANCE_M = 5f
    /** Сетевая точка не перебивает свежую и более точную спутниковую (живой режим). */
    private const val GPS_PREFERRED_MS = 20_000L
    /** Процессор не спит, пока веб шифрует и отправляет фоновую точку. */
    private const val SEND_WAKE_MS = 8_000L
    private const val DISABLED_RECHECK_MS = 4 * 60_000L

    private const val MODE_LIVE = "live"
    private const val MODE_SAVING = "saving"

    /** Куда отдавать точки и ошибки (NativeBridge → window.receiveNativeGeo). */
    @Volatile var emit: ((JSONObject) -> Unit)? = null
    /** Попросить разрешение у пользователя (MainActivity); колбэк — выдано ли. */
    @Volatile var requestPermission: ((done: (Boolean) -> Unit) -> Unit)? = null

    private val main = Handler(Looper.getMainLooper())
    private var appContext: Context? = null
    private var wantActive = false
    private var wantBackground = false
    private var visible = true
    private var mode: String? = null
    private var asking = false
    /** Открыта ли вкладка «Карта» (`prompt` из веба): тогда можно спрашивать разрешение. */
    private var viewOpen = true
    private var lastGps: Location? = null

    // Экономный режим.
    private var policy: GeoPowerPolicy? = null
    private var gpsInterval: Long? = null
    private var networkInterval: Long? = null
    private var motionArmed = false
    private var deadline = Long.MAX_VALUE
    private var acquireLock: PowerManager.WakeLock? = null
    private var sendLock: PowerManager.WakeLock? = null

    private open class Listener(val onFix: (Location) -> Unit) : LocationListener {
        override fun onLocationChanged(location: Location) = onFix(location)
        // До API 30 эти методы абстрактные — без реализации падение AbstractMethodError.
        override fun onProviderEnabled(provider: String) {}
        override fun onProviderDisabled(provider: String) {}
        @Deprecated("Deprecated in API 29")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    }

    private val gpsListener = Listener(::onLocation)
    private val networkListener = Listener(::onLocation)

    private val tickRunnable = Runnable { tick() }
    private val tickAlarm = AlarmManager.OnAlarmListener { tick() }

    private val motionListener = object : TriggerEventListener() {
        override fun onTrigger(event: TriggerEvent?) {
            main.post {
                motionArmed = false // датчик одноразовый
                val current = policy ?: return@post
                current.onMotion(SystemClock.elapsedRealtime())
                applyPlan()
            }
        }
    }

    fun hasPermission(context: Context): Boolean =
        hasFine(context) ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    private fun hasFine(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    /** GEO_WATCH из веба. */
    fun sync(context: Context, active: Boolean, background: Boolean, prompt: Boolean = true) = main.post {
        appContext = context.applicationContext
        viewOpen = prompt
        wantActive = active
        wantBackground = active && background
        apply()
    }

    /** Активити на экране / ушла (MainActivity.onStart/onStop через NativeBridge.setAppVisible). */
    fun setAppVisible(value: Boolean) = main.post {
        visible = value
        apply()
    }

    /** Приложение смахнули: слушать некому и незачем. */
    fun shutdown() = main.post {
        wantActive = false
        wantBackground = false
        apply()
    }

    private fun apply() {
        val context = appContext ?: return
        if (!wantActive) {
            stopUpdates(context)
            GeoShareService.stop(context)
            return
        }
        if (!hasPermission(context)) {
            stopUpdates(context)
            GeoShareService.stop(context)
            // Спрашиваем только с экрана: из фона системный диалог не покажется.
            val ask = requestPermission
            if (!viewOpen && !asking) return
            if (visible && ask != null && !asking) {
                asking = true
                ask { granted ->
                    main.post {
                        asking = false
                        if (granted) apply() else emitError("denied")
                    }
                }
            } else if (!asking) {
                emitError("denied")
            }
            return
        }
        if (wantBackground) GeoShareService.start(context) else GeoShareService.stop(context)
        val next = when {
            visible && viewOpen -> MODE_LIVE
            wantBackground -> MODE_SAVING
            visible -> MODE_LIVE
            else -> null
        }
        if (next == null) stopUpdates(context) else startUpdates(context, next)
    }

    private fun startUpdates(context: Context, next: String) {
        if (mode == next) return
        val manager = locationManager(context)
        if (manager == null) {
            emitError("unavailable")
            return
        }
        stopUpdates(context)
        val providers = providers(context, manager)
        if (providers.isEmpty()) {
            // Геолокация выключена в шторке/настройках.
            emitError("unavailable", "Геолокация выключена в настройках телефона")
            return
        }
        mode = next
        if (next == MODE_LIVE) {
            var started = false
            for (provider in providers) {
                val listener = if (provider == LocationManager.GPS_PROVIDER) gpsListener else networkListener
                if (listen(manager, provider, LIVE_INTERVAL_MS, LIVE_DISTANCE_M, listener)) started = true
            }
            if (!started) {
                mode = null
                emitError("unavailable")
                return
            }
        } else {
            val sensors = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
            val created = GeoPowerPolicy(sensors?.getDefaultSensor(Sensor.TYPE_SIGNIFICANT_MOTION) != null)
            created.start(SystemClock.elapsedRealtime())
            policy = created
            applyPlan()
        }
        lastKnown(manager, providers)
        Log.i(TAG, "listening mode=$next providers=$providers")
    }

    /** Свежая известная системе позиция — сразу, не дожидаясь первого замера. */
    @SuppressLint("MissingPermission") // проверено в apply()
    private fun lastKnown(manager: LocationManager, providers: List<String>) {
        val last = providers.mapNotNull { runCatching { manager.getLastKnownLocation(it) }.getOrNull() }
            .filter { System.currentTimeMillis() - it.time < 2 * 60_000L }
            .maxByOrNull { it.time } ?: return
        onLocation(last, cached = true)
    }

    private fun locationManager(context: Context): LocationManager? =
        context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager

    private fun providers(context: Context, manager: LocationManager): List<String> = buildList {
        if (hasFine(context) && manager.isProviderEnabled(LocationManager.GPS_PROVIDER)) add(LocationManager.GPS_PROVIDER)
        if (manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) add(LocationManager.NETWORK_PROVIDER)
    }

    @SuppressLint("MissingPermission") // проверено в apply()
    private fun listen(manager: LocationManager, provider: String, interval: Long, distance: Float, listener: Listener): Boolean =
        try {
            manager.requestLocationUpdates(provider, interval, distance, listener, Looper.getMainLooper())
            true
        } catch (e: Exception) {
            Log.w(TAG, "requestLocationUpdates($provider) failed: ${e.message}")
            false
        }

    /** Привести спутники, сеть, датчик и таймер к тому, чего хочет политика. */
    private fun applyPlan() {
        val context = appContext ?: return
        val current = policy ?: return
        val manager = locationManager(context) ?: return
        val plan = current.plan()
        val providers = providers(context, manager)
        val gps = plan.gpsIntervalMs.takeIf { LocationManager.GPS_PROVIDER in providers }
        val network = plan.networkIntervalMs.takeIf { LocationManager.NETWORK_PROVIDER in providers }
        // Без порога расстояния: по замерам на одном месте политика и узнаёт, что человек стоит.
        if (gps != gpsInterval) {
            manager.removeUpdates(gpsListener)
            val wasOff = gpsInterval == null
            gpsInterval = gps?.takeIf { listen(manager, LocationManager.GPS_PROVIDER, it, 0f, gpsListener) }
            // Пока ищем спутники, процессор не должен уснуть — иначе таймаут поиска не сработает,
            // а приёмник так и будет жечь батарею.
            if (wasOff && gpsInterval != null) acquireLock(context) else if (gpsInterval == null) releaseAcquireLock()
            Log.i(TAG, "phase=${current.phase} gps=${gpsInterval ?: "off"} network=$network")
        }
        if (network != networkInterval) {
            manager.removeUpdates(networkListener)
            networkInterval = network?.takeIf { listen(manager, LocationManager.NETWORK_PROVIDER, it, 0f, networkListener) }
        }
        armMotion(context, plan.watchMotion)
        schedule(context, current.nextDeadline())
    }

    private fun armMotion(context: Context, wanted: Boolean) {
        if (wanted == motionArmed) return
        val sensors = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager ?: return
        val sensor = sensors.getDefaultSensor(Sensor.TYPE_SIGNIFICANT_MOTION) ?: return
        motionArmed = if (wanted) {
            sensors.requestTriggerSensor(motionListener, sensor)
        } else {
            sensors.cancelTriggerSensor(motionListener, sensor)
            false
        }
    }

    private fun schedule(context: Context, at: Long) {
        if (at == deadline) return
        cancelSchedule(context)
        if (at == Long.MAX_VALUE) return
        deadline = at
        main.postDelayed(tickRunnable, (at - SystemClock.elapsedRealtime()).coerceAtLeast(0L))
        // Handler стоит, пока процессор спит, — дублируем будильником.
        (context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager)
            ?.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, "zali:geo", tickAlarm, main)
    }

    private fun cancelSchedule(context: Context) {
        deadline = Long.MAX_VALUE
        main.removeCallbacks(tickRunnable)
        (context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager)?.cancel(tickAlarm)
    }

    private fun tick() {
        val context = appContext ?: return
        val current = policy ?: return
        cancelSchedule(context) // сработал один из двух таймеров — оба переставим
        val manager = locationManager(context) ?: return
        if (providers(context, manager).isEmpty()) {
            // Геолокацию выключили (в том числе режим энергосбережения): «я всё ещё здесь»
            // слать нельзя. Подписки не снимаем — вернётся сама.
            schedule(context, SystemClock.elapsedRealtime() + DISABLED_RECHECK_MS)
            return
        }
        current.onTick(SystemClock.elapsedRealtime(), System.currentTimeMillis())?.let { send(it) }
        applyPlan()
    }

    private fun wakeLock(context: Context, tag: String): PowerManager.WakeLock? =
        (context.getSystemService(Context.POWER_SERVICE) as? PowerManager)
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, tag)
            ?.apply { setReferenceCounted(false) }

    private fun acquireLock(context: Context) {
        val lock = acquireLock ?: wakeLock(context, "zali:geo-fix")?.also { acquireLock = it } ?: return
        lock.acquire(GeoPowerPolicy.ACQUIRE_TIMEOUT_MS + 2_000L)
    }

    private fun releaseAcquireLock() {
        acquireLock?.let { if (it.isHeld) it.release() }
    }

    private fun stopUpdates(context: Context) {
        if (mode == null) return
        val manager = locationManager(context)
        try {
            manager?.removeUpdates(gpsListener)
            manager?.removeUpdates(networkListener)
        } catch (_: Exception) {}
        armMotion(context, false)
        cancelSchedule(context)
        releaseAcquireLock()
        policy = null
        gpsInterval = null
        networkInterval = null
        mode = null
    }

    private fun onLocation(location: Location) = onLocation(location, cached = false)

    private fun onLocation(location: Location, cached: Boolean) {
        val fix = GeoFix(
            lat = location.latitude,
            lon = location.longitude,
            acc = if (location.hasAccuracy()) location.accuracy else 0f,
            speed = if (location.hasSpeed()) location.speed else -1f,
            // Кешированная точка не говорит, что спутники сейчас ловятся.
            gps = !cached && location.provider == LocationManager.GPS_PROVIDER,
            time = location.time,
        )
        val current = policy
        if (current != null) {
            if (fix.gps) releaseAcquireLock()
            current.onFix(fix, SystemClock.elapsedRealtime())?.let {
                // «Всё ещё здесь» — всегда с текущим временем: стоящему телефону система может
                // повторить старый замер, и у собеседников точка так и осталась бы «устаревшей».
                send(if (current.phase == GeoPowerPolicy.Phase.STILL) it.copy(time = System.currentTimeMillis()) else it)
            }
            applyPlan()
            return
        }
        if (location.provider == LocationManager.GPS_PROVIDER) {
            lastGps = location
        } else {
            val gps = lastGps
            if (gps != null && location.time - gps.time < GPS_PREFERRED_MS && gps.accuracy <= location.accuracy) return
        }
        send(fix)
    }

    private fun send(fix: GeoFix) {
        val context = appContext
        if (mode == MODE_SAVING && context != null) {
            val lock = sendLock ?: wakeLock(context, "zali:geo-send")?.also { sendLock = it }
            lock?.acquire(SEND_WAKE_MS)
        }
        emit?.invoke(JSONObject().apply {
            put("type", "position")
            put("lat", fix.lat)
            put("lon", fix.lon)
            put("acc", fix.acc.toDouble())
            put("at", fix.time)
        })
    }

    private fun emitError(code: String, message: String = "") {
        emit?.invoke(JSONObject().apply {
            put("type", "error")
            put("code", code)
            if (message.isNotEmpty()) put("message", message)
        })
    }
}

/**
 * Держит передачу геопозиции, пока человек делится, а приложение свёрнуто или экран погас.
 * Сам точек не собирает (это [GeoTracker]) — даёт процессу приоритет переднего плана и
 * показывает, что геопозиция уходит: постоянное уведомление, как требует Android.
 */
class GeoShareService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type)
        } catch (e: Exception) {
            // Приложение уже в фоне или разрешение отозвано: без переднего плана сервис не нужен,
            // точки пойдут, пока приложение на экране.
            Log.w(TAG, "startForeground(location) refused: ${e.message}")
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Приложение смахнули — вебвью, который шифрует и отправляет точки, умер с задачей.
        GeoTracker.shutdown()
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    private fun buildNotification(): android.app.Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (manager != null && manager.getNotificationChannel(CHANNEL_ID) == null) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Вы делитесь геопозицией", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Показывается, пока геопозиция уходит участникам кругов на «Карте»"
                    setShowBadge(false)
                }
            )
        }
        val open = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
        }
        val content = open?.let {
            PendingIntent.getActivity(this, 1, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Вы делитесь геопозицией")
            .setContentText("Остановить — на вкладке «Карта»")
            .setContentIntent(content)
            .setOngoing(true)
            .setCategory(NotificationCompat.CATEGORY_LOCATION_SHARING)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    companion object {
        private const val TAG = "ZaliGeo"
        private const val CHANNEL_ID = "zali-geo-share-v1"
        private const val NOTIFICATION_ID = 0x5A1E
        @Volatile private var running = false

        fun start(context: Context) {
            if (running) return
            try {
                ContextCompat.startForegroundService(context, Intent(context, GeoShareService::class.java))
                running = true
            } catch (e: Exception) {
                Log.w(TAG, "geo service start refused: ${e.message}")
            }
        }

        fun stop(context: Context) {
            if (!running) return
            running = false
            context.stopService(Intent(context, GeoShareService::class.java))
        }
    }
}
