package org.zalikus.messenger

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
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
 * Вебвью в фоне живо и исполняет JS — тот же механизм держит звонок (OngoingCallService).
 * Частота: на экране — раз в 5 с / 5 м, в фоне — раз в 15 с / 15 м (батарея).
 */
object GeoTracker {
    private const val TAG = "ZaliGeo"
    private const val FOREGROUND_INTERVAL_MS = 5_000L
    private const val FOREGROUND_DISTANCE_M = 5f
    private const val BACKGROUND_INTERVAL_MS = 15_000L
    private const val BACKGROUND_DISTANCE_M = 15f
    /** Сетевая точка не перебивает свежую и более точную спутниковую. */
    private const val GPS_PREFERRED_MS = 20_000L

    /** Куда отдавать точки и ошибки (NativeBridge → window.receiveNativeGeo). */
    @Volatile var emit: ((JSONObject) -> Unit)? = null
    /** Попросить разрешение у пользователя (MainActivity); колбэк — выдано ли. */
    @Volatile var requestPermission: ((done: (Boolean) -> Unit) -> Unit)? = null

    private val main = Handler(Looper.getMainLooper())
    private var appContext: Context? = null
    private var wantActive = false
    private var wantBackground = false
    private var visible = true
    private var listeningMode: String? = null   // "fg" | "bg" | null
    private var asking = false
    /** Можно ли показать системный запрос разрешения: только из открытой вкладки «Карта». */
    private var mayPrompt = true
    private var lastGps: Location? = null

    private val listener = object : LocationListener {
        override fun onLocationChanged(location: Location) = deliver(location)
        // До API 30 эти методы абстрактные — без реализации падение AbstractMethodError.
        override fun onProviderEnabled(provider: String) {}
        override fun onProviderDisabled(provider: String) {}
        @Deprecated("Deprecated in API 29")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    }

    fun hasPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    /** GEO_WATCH из веба. */
    fun sync(context: Context, active: Boolean, background: Boolean, prompt: Boolean = true) = main.post {
        appContext = context.applicationContext
        mayPrompt = prompt
        wantActive = active
        wantBackground = active && background
        apply()
    }

    /** Активити на экране / ушла (MainActivity.onStart/onStop через NativeBridge.setAppVisible). */
    fun setAppVisible(value: Boolean) = main.post {
        visible = value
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
            if (!mayPrompt && !asking) return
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
        val mode = when {
            visible -> "fg"
            wantBackground -> "bg"
            else -> null
        }
        if (mode == null) stopUpdates(context) else startUpdates(context, mode)
    }

    @SuppressLint("MissingPermission") // проверено в apply()
    private fun startUpdates(context: Context, mode: String) {
        if (listeningMode == mode) return
        val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        if (manager == null) {
            emitError("unavailable")
            return
        }
        stopUpdates(context)
        val interval = if (mode == "fg") FOREGROUND_INTERVAL_MS else BACKGROUND_INTERVAL_MS
        val distance = if (mode == "fg") FOREGROUND_DISTANCE_M else BACKGROUND_DISTANCE_M
        val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val providers = buildList {
            if (fine && manager.isProviderEnabled(LocationManager.GPS_PROVIDER)) add(LocationManager.GPS_PROVIDER)
            if (manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) add(LocationManager.NETWORK_PROVIDER)
        }
        if (providers.isEmpty()) {
            // Геолокация выключена в шторке/настройках.
            emitError("unavailable", "Геолокация выключена в настройках телефона")
            return
        }
        var started = false
        for (provider in providers) {
            try {
                manager.requestLocationUpdates(provider, interval, distance, listener, Looper.getMainLooper())
                started = true
                manager.getLastKnownLocation(provider)?.let { last ->
                    if (System.currentTimeMillis() - last.time < 2 * 60_000L) deliver(last)
                }
            } catch (e: Exception) {
                Log.w(TAG, "requestLocationUpdates($provider) failed: ${e.message}")
            }
        }
        listeningMode = if (started) mode else null
        if (!started) emitError("unavailable")
        Log.i(TAG, "listening mode=$mode providers=$providers")
    }

    private fun stopUpdates(context: Context) {
        if (listeningMode == null) return
        val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        try { manager?.removeUpdates(listener) } catch (_: Exception) {}
        listeningMode = null
    }

    private fun deliver(location: Location) {
        if (location.provider == LocationManager.GPS_PROVIDER) {
            lastGps = location
        } else {
            val gps = lastGps
            if (gps != null && location.time - gps.time < GPS_PREFERRED_MS && gps.accuracy <= location.accuracy) return
        }
        val payload = JSONObject().apply {
            put("type", "position")
            put("lat", location.latitude)
            put("lon", location.longitude)
            put("acc", if (location.hasAccuracy()) location.accuracy.toDouble() else 0.0)
            put("at", location.time)
        }
        emit?.invoke(payload)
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
