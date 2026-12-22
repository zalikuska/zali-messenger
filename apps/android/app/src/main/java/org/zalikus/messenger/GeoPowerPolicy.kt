package org.zalikus.messenger

import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/** Замер для политики. `speed` — м/с, отрицательная — неизвестна; `gps` — спутниковый. */
data class GeoFix(
    val lat: Double,
    val lon: Double,
    val acc: Float,
    val speed: Float,
    val gps: Boolean,
    /** Время замера по часам устройства, мс: уходит собеседникам как есть. */
    val time: Long,
)

/** Что должно быть включено прямо сейчас. */
data class GeoPlan(
    /** `null` — спутники выключены. */
    val gpsIntervalMs: Long?,
    val networkIntervalMs: Long,
    /** Ждать датчик значительного движения. */
    val watchMotion: Boolean,
)

/**
 * Когда включать спутники, пока человек делится, а карта не открыта. Главный расход — не
 * частота замеров, а сам включённый GPS: без сигнала (в помещении) он ищет спутники без
 * остановки, а у лежащего телефона раз за разом меряет одно и то же.
 *
 * - `TRACK` — человек движется: спутники раз в 30 с (в транспорте — 15 с).
 * - `COARSE` — спутники не ловятся: только сеть, повтор через 2, 4, 8 мин.
 * - `STILL` — стоит на месте: спутники выключены; будит датчик движения или сдвиг по
 *   сетевым замерам. Собеседникам раз в ~4 мин уходит та же точка со свежим временем,
 *   иначе она «устарела» бы у них на карте (GEO_STALE_MS, 5 мин). Если сеть молчит
 *   (провайдера нет или он ничего не даёт), покой изредка перепроверяется одним замером GPS.
 *
 * Без Android-зависимостей: `now` — монотонные часы вызывающего (elapsedRealtime).
 */
class GeoPowerPolicy(private val hasMotionSensor: Boolean) {

    enum class Phase { TRACK, COARSE, STILL }

    var phase = Phase.TRACK
        private set

    private var anchor: GeoFix? = null
    /** С какого момента человек не уходил от [anchor]. */
    private var anchorSince = 0L
    private var trackSince = 0L
    private var lastGpsAt = NEVER
    private var lastGpsAcc = Float.MAX_VALUE
    private var gpsInterval = WALK_INTERVAL_MS
    private var failures = 0
    private var gpsBlockedUntil = 0L
    private var lastEmitAt = NEVER
    private var lastNetworkAt = NEVER
    private var restSince = 0L

    fun start(now: Long) {
        anchorSince = now
        track(now)
    }

    fun plan(): GeoPlan = when (phase) {
        Phase.TRACK -> GeoPlan(gpsInterval, MOVING_NETWORK_MS, watchMotion = false)
        Phase.COARSE -> GeoPlan(null, MOVING_NETWORK_MS, watchMotion = true)
        Phase.STILL -> GeoPlan(null, if (hasMotionSensor) STILL_NETWORK_MS else STILL_NETWORK_NO_SENSOR_MS, watchMotion = true)
    }

    /** Пришёл замер. Возвращает то, что отдать вебу, или `null`. */
    fun onFix(fix: GeoFix, now: Long): GeoFix? {
        // Сетевая точка не перебивает свежую и более точную спутниковую.
        if (!fix.gps && phase == Phase.TRACK && lastGpsAt >= trackSince &&
            now - lastGpsAt < GPS_PREFERRED_MS && lastGpsAcc <= fix.acc
        ) {
            settle(now)
            return null
        }
        if (!fix.gps) lastNetworkAt = now
        if (fix.gps) {
            lastGpsAt = now
            lastGpsAcc = fix.acc
            failures = 0
            gpsBlockedUntil = 0L
            gpsInterval = if (fix.speed > VEHICLE_SPEED_MPS) VEHICLE_INTERVAL_MS else WALK_INTERVAL_MS
        }
        val previous = anchor
        val moved = previous == null ||
            distance(previous, fix) > max(STILL_RADIUS_M, (previous.acc + fix.acc).toDouble()) ||
            (fix.gps && fix.speed > MOVING_SPEED_MPS && fix.acc < TRUSTED_ACC_M)
        if (moved) {
            anchor = fix
            // Первый замер — ещё не движение: будить спутники из-за него незачем.
            if (previous != null) {
                anchorSince = now
                if (phase != Phase.TRACK) resume(now)
            }
        } else if (fix.acc < previous!!.acc) {
            anchor = fix
        }
        settle(now)
        val best = anchor ?: fix
        return when {
            // Стоим: дрожание замеров наружу не идёт, только «всё ещё здесь».
            phase == Phase.STILL && !moved -> heartbeat(now)?.copy(time = fix.time)
            else -> emit(if (moved || fix.gps) fix else best.copy(time = fix.time), now)
        }
    }

    /** Датчик значительного движения: человек пошёл или поехал. */
    fun onMotion(now: Long) {
        if (phase == Phase.TRACK) return
        // Ложное срабатывание (взял телефон, прошёл по комнате) — быстро обратно в покой.
        anchorSince = now - (STILL_AFTER_MS - RECHECK_MS)
        resume(now)
    }

    /** Таймер. Возвращает точку-«пульс», если пора напомнить о себе. */
    fun onTick(now: Long, wallClock: Long): GeoFix? {
        settle(now)
        return if (phase == Phase.STILL) heartbeat(now)?.copy(time = wallClock) else null
    }

    /** Когда вызвать [onTick]. */
    fun nextDeadline(): Long = when (phase) {
        Phase.TRACK ->
            if (gotGpsFix() && anchor != null) min(gpsDeadline(), anchorSince + STILL_AFTER_MS) else gpsDeadline()
        Phase.COARSE -> min(gpsBlockedUntil, anchorSince + STILL_AFTER_MS)
        Phase.STILL -> min(if (lastEmitAt == NEVER) Long.MAX_VALUE else lastEmitAt + HEARTBEAT_MS, checkDeadline())
    }

    /** Когда перепроверить покой спутниками, если сеть так и не отзовётся. */
    private fun checkDeadline(): Long =
        max(lastNetworkAt, restSince) + if (hasMotionSensor) SILENT_CHECK_MS else SILENT_CHECK_NO_SENSOR_MS

    private fun gotGpsFix(): Boolean = lastGpsAt != NEVER && lastGpsAt >= trackSince

    private fun stands(now: Long): Boolean = anchor != null && now - anchorSince >= STILL_AFTER_MS

    private fun gpsDeadline(): Long =
        if (gotGpsFix()) lastGpsAt + gpsInterval + ACQUIRE_TIMEOUT_MS else trackSince + ACQUIRE_TIMEOUT_MS

    private fun settle(now: Long) {
        when (phase) {
            Phase.TRACK -> when {
                gotGpsFix() && stands(now) -> rest(now)
                // Поиск, не давший ни одного замера, засчитывается как неудача, даже если
                // человек при этом стоит: иначе следующее срабатывание датчика включило бы
                // спутники снова без всякой паузы.
                now >= gpsDeadline() -> {
                    failures++
                    gpsBlockedUntil = now + min(RETRY_BASE_MS shl min(failures - 1, 4), RETRY_MAX_MS)
                    if (stands(now)) rest(now) else phase = Phase.COARSE
                }
            }
            Phase.COARSE -> when {
                now - anchorSince >= STILL_AFTER_MS -> rest(now)
                now >= gpsBlockedUntil -> track(now)
            }
            // Ни сети, ни (возможно) датчика: «стоит на месте» подтвердить нечем — один замер.
            Phase.STILL -> if (now >= checkDeadline()) {
                anchorSince = now - STILL_AFTER_MS // тот же замер на том же месте вернёт в покой
                restSince = now
                resume(now)
            }
        }
    }

    private fun rest(now: Long) {
        phase = Phase.STILL
        restSince = now
    }

    private fun resume(now: Long) {
        if (now >= gpsBlockedUntil) track(now) else phase = Phase.COARSE
    }

    private fun track(now: Long) {
        phase = Phase.TRACK
        trackSince = now
    }

    private fun heartbeat(now: Long): GeoFix? {
        val here = anchor ?: return null
        if (lastEmitAt != NEVER && now - lastEmitAt < HEARTBEAT_MS) return null
        return emit(here, now)
    }

    private fun emit(fix: GeoFix, now: Long): GeoFix {
        lastEmitAt = now
        return fix
    }

    companion object {
        const val ACQUIRE_TIMEOUT_MS = 45_000L
        const val STILL_AFTER_MS = 3 * 60_000L
        private const val RECHECK_MS = 90_000L
        private const val RETRY_BASE_MS = 2 * 60_000L
        private const val RETRY_MAX_MS = 8 * 60_000L
        private const val WALK_INTERVAL_MS = 30_000L
        private const val VEHICLE_INTERVAL_MS = 15_000L
        private const val MOVING_NETWORK_MS = 60_000L
        private const val STILL_NETWORK_MS = 4 * 60_000L
        private const val STILL_NETWORK_NO_SENSOR_MS = 90_000L
        private const val SILENT_CHECK_MS = 30 * 60_000L
        private const val SILENT_CHECK_NO_SENSOR_MS = 10 * 60_000L
        /** Чуть короче сетевого интервала, чтобы каждый его замер давал «пульс». */
        private const val HEARTBEAT_MS = 210_000L
        private const val GPS_PREFERRED_MS = 45_000L
        private const val STILL_RADIUS_M = 60.0
        private const val VEHICLE_SPEED_MPS = 7f
        private const val MOVING_SPEED_MPS = 1.5f
        private const val TRUSTED_ACC_M = 50f
        private const val NEVER = Long.MIN_VALUE

        /** Метры между замерами; на расстояниях в километры плоской формулы достаточно. */
        fun distance(a: GeoFix, b: GeoFix): Double {
            val north = (b.lat - a.lat) * 111_320.0
            var lon = b.lon - a.lon
            if (lon > 180) lon -= 360 else if (lon < -180) lon += 360
            val east = lon * 111_320.0 * cos(Math.toRadians((a.lat + b.lat) / 2))
            return sqrt(north * north + east * east)
        }
    }
}
