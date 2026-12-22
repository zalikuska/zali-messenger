package org.zalikus.messenger

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.util.Log

/**
 * Звук звонка у уха: телефон поднесли к лицу — разговорный динамик, убрали — снова громкий.
 *
 * Устройство вывода выбирает WebView (Chromium), и без наушников это громкий динамик: экран у
 * уха гас, а собеседника слышали все вокруг. Переключаем только громкий динамик — наушники и
 * Bluetooth не трогаем, а возвращаем громкий, только если уводили его сами.
 *
 * Живёт вместе с локом датчика приближения (OngoingCallService), вызовы — с главного потока.
 */
class CallEarRouter(context: Context) : SensorEventListener {
    private val sensors = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
    private val audio = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    private var routed = false

    fun start() {
        val sensor = sensors?.getDefaultSensor(Sensor.TYPE_PROXIMITY) ?: return
        sensors.registerListener(this, sensor, SensorManager.SENSOR_DELAY_NORMAL)
    }

    fun stop() {
        sensors?.unregisterListener(this)
        setNear(false)
    }

    override fun onSensorChanged(event: SensorEvent) {
        // У большинства датчиков два значения: 0 и maximumRange; у остальных — сантиметры.
        val distance = event.values.firstOrNull() ?: return
        setNear(distance < minOf(event.sensor.maximumRange, NEAR_CM))
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit

    private fun setNear(near: Boolean) {
        if (near == routed) return
        val manager = audio ?: return
        try {
            routed = if (near) toEarpiece(manager) else { toSpeaker(manager); false }
        } catch (e: Exception) {
            Log.w(TAG, "audio route failed near=$near: ${e.message}")
        }
    }

    /** `true` — звук шёл из громкого динамика и переведён в разговорный. */
    private fun toEarpiece(manager: AudioManager): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (manager.communicationDevice?.type != AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return false
            return select(manager, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)
        }
        @Suppress("DEPRECATION")
        if (!manager.isSpeakerphoneOn) return false
        @Suppress("DEPRECATION")
        manager.isSpeakerphoneOn = false
        return true
    }

    private fun toSpeaker(manager: AudioManager) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // Пока телефон был у уха, могли подключить наушники — тогда выбор уже не наш.
            if (manager.communicationDevice?.type != AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) return
            select(manager, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)
            return
        }
        @Suppress("DEPRECATION")
        if (manager.isBluetoothScoOn || manager.isWiredHeadsetOn) return
        @Suppress("DEPRECATION")
        manager.isSpeakerphoneOn = true
    }

    private fun select(manager: AudioManager, type: Int): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false
        val device = manager.availableCommunicationDevices.firstOrNull { it.type == type } ?: return false
        val ok = manager.setCommunicationDevice(device)
        Log.i(TAG, "call audio -> ${if (type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) "earpiece" else "speaker"} ok=$ok")
        return ok
    }

    private companion object {
        const val TAG = "ZaliCall"
        const val NEAR_CM = 5f
    }
}
