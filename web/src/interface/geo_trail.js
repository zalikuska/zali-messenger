// --- ZaliInterface: «Карта» — остывающий след за сутки и стоянки. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Сервер — server/src/geo.rs
// (`PUT|GET /api/geo/tracks`), математика — Rust (geo/wasm через modules/geo_core.js).
//
// След включает только сам человек и только для конкретного круга (флаг `trail` его шаринга).
// Пока он включён хоть где-то, устройство пишет свои точки за последние сутки (в памяти и
// сжатыми в localStorage — переживает перезапуск); выключил везде — запись стирается.
// Раз в GEO_TRAIL_SEND_MS устройство пересчитывает след целиком: упрощает линию, находит
// стоянки (ядро на Rust, по полным точкам — точнее, чем у получателя) и выкладывает
// зашифрованным для каждого участника круга, заменяя прежний. Сервер внутрь не смотрит.
//
// Внутри шифротекста (вид `track`): `{ v: 1, track: base64(формат v1 ядра), dwells: [{lat, lon,
// start, end}], at }`.
//
// На карте линия «остывает»: свежие отрезки — акцент, к суточной давности — цвет чернил и
// почти прозрачные. Стоянки — кольца с подписью «здесь 1 ч 20 мин» (у выбранного человека и
// по наведению).

const GEO_TRAIL_KEY = 'zali_geo_trail_v1';
const GEO_TRAIL_DAY_MS = 24 * 60 * 60 * 1000;
/** Новая точка в записи — если сдвинулся на столько метров или прошло столько времени. */
const GEO_TRAIL_STEP_M = 5;
const GEO_TRAIL_STEP_MS = 60 * 1000;
const GEO_TRAIL_SAVE_MS = 60 * 1000;
const GEO_TRAIL_SEND_MS = 2 * 60 * 1000;
// След уходит целиком (до 96 КБ на получателя), поэтому в фоне — реже, а пока человек
// стоит, перевыкладывать нечего: только продлить стоянку и не дать следу истечь.
const GEO_TRAIL_SEND_BG_MS = 5 * 60 * 1000;
const GEO_TRAIL_SEND_IDLE_MS = 15 * 60 * 1000;
const GEO_TRAIL_IDLE_RADIUS_M = 30;
/** Допуск упрощения: хранение (точнее) и отправка (короче). */
const GEO_TRAIL_KEEP_TOL_M = 2;
const GEO_TRAIL_SEND_TOL_M = 6;
const GEO_DWELL_RADIUS_M = 50;
const GEO_DWELL_MIN_MS = 5 * 60 * 1000;
/** На сколько ступеней «остывания» делится линия (каждая — один штрих холста). */
const GEO_TRAIL_STEPS = 12;

/**
 * Быстрее человек по земле не едет (скоростной поезд ~85 м/с): всё, что требует большей
 * скорости, — выброс GPS (перескок по Wi‑Fi/вышкам), а не движение. Запас на погрешность
 * точек вычитается из расстояния, чтобы медленный «дрейф» с плохой точностью не резался.
 */
const GEO_TRAIL_MAX_SPEED_MPS = 100;
/**
 * Грубые фиксы (точность ≥ GEO_COARSE_ACC_M) принимаются в след только при скорости пешком/на
 * машине: Wi‑Fi‑фикс на 3 км в минуте от настоящего места иначе проходит фильтр (50 м/с < 100)
 * и рисует прямую линию через город.
 */
const GEO_COARSE_MAX_SPEED_MPS = 25;
/** Новое место принимаем, если подряд пришло столько согласованных между собой точек. */
const GEO_TRAIL_JUMP_CONFIRM = 3;
/** Точки ближе этого к центру кучки сливаются в одну (дрожание GPS на месте). */
const GEO_TRAIL_MERGE_M = 8;
/** Сглаживаем угол только там, где оба соседа ближе этого — длинные прямые не трогаем. */
const GEO_TRAIL_SMOOTH_MAX_M = 80;
/**
 * Грубые фиксы (Wi‑Fi/сотовые, точность хуже этого в среднем) дают рваный след: точки прыгают
 * на десятки метров. Для таких пользователей слияние шире, сглаживание длиннее и проходов больше.
 */
const GEO_COARSE_ACC_M = 50;
const GEO_COARSE_MERGE_M = 25;
const GEO_COARSE_SMOOTH_MAX_M = 200;
const GEO_COARSE_PASSES = 3;

/** Расстояние между двумя точками в метрах (хаверсинус). */
function geoTrailMeters(lat1, lon1, lat2, lon2) {
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad;
    const dLon = (lon2 - lon1) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Можно ли добраться из a в b за прошедшее время (с запасом на погрешность `slack` м). */
function geoTrailReachable(a, b, slack = 0, maxSpeed = GEO_TRAIL_MAX_SPEED_MPS) {
    const dt = (b.at - a.at) / 1000;
    const dist = Math.max(0, geoTrailMeters(a.lat, a.lon, b.lat, b.lon) - slack);
    if (dt <= 0) return dist <= 0;
    return dist / dt <= maxSpeed;
}

/** Точка массива `pts` (lat, lon, at) под номером i. */
function geoTrailAt(pts, i) {
    return { lat: pts[i * 3], lon: pts[i * 3 + 1], at: pts[i * 3 + 2] };
}

/**
 * Убрать из следа невозможные по скорости точки. Если за «выбросом» идут ещё две точки,
 * согласованные с ним, — это настоящий переезд (самолёт, тоннель без сигнала), точку оставляем.
 */
function geoTrailDropJumps(pts) {
    const n = Math.floor(pts.length / 3);
    if (n < 3) return pts;
    const out = [];
    let good = geoTrailAt(pts, 0);
    out.push(good.lat, good.lon, good.at);
    for (let i = 1; i < n; i++) {
        const p = geoTrailAt(pts, i);
        let ok = geoTrailReachable(good, p);
        if (!ok) {
            // Подтверждение: следующие точки идут от неё, а не возвращаются к прежнему месту.
            let chain = 0;
            let prev = p;
            for (let k = i + 1; k < n && chain < GEO_TRAIL_JUMP_CONFIRM - 1; k++) {
                const q = geoTrailAt(pts, k);
                if (!geoTrailReachable(prev, q)) break;
                prev = q;
                chain++;
            }
            ok = chain >= GEO_TRAIL_JUMP_CONFIRM - 1;
        }
        if (!ok) continue;
        out.push(p.lat, p.lon, p.at);
        good = p;
    }
    return Float64Array.from(out);
}

/** Слить подряд идущие точки в радиусе GEO_TRAIL_MERGE_M в одну (центр кучки, среднее время). */
function geoTrailMerge(pts, radiusM = GEO_TRAIL_MERGE_M) {
    const n = Math.floor(pts.length / 3);
    if (n < 3) return pts;
    const out = [];
    let cnt = 0, sLat = 0, sLon = 0, sAt = 0, first = 0, last = 0;
    const flush = () => {
        if (!cnt) return;
        // Концы следа не сдвигаем: начало и конец остаются настоящими точками.
        if (first === 0 || last === n - 1) {
            const ends = first === 0 && last === n - 1 && cnt > 1 ? [first, last] : [first === 0 ? first : last];
            for (const i of ends) out.push(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]);
        } else {
            out.push(sLat / cnt, sLon / cnt, Math.round(sAt / cnt));
        }
        cnt = 0; sLat = 0; sLon = 0; sAt = 0;
    };
    for (let i = 0; i < n; i++) {
        const lat = pts[i * 3], lon = pts[i * 3 + 1], at = pts[i * 3 + 2];
        if (cnt && geoTrailMeters(sLat / cnt, sLon / cnt, lat, lon) > radiusM) flush();
        if (!cnt) first = i;
        cnt++; sLat += lat; sLon += lon; sAt += at; last = i;
    }
    flush();
    return Float64Array.from(out);
}

/** Один проход 1‑2‑1: срезает мелкие углы, концы и длинные прямые остаются как есть. */
function geoTrailSmooth(pts, maxM = GEO_TRAIL_SMOOTH_MAX_M) {
    const n = Math.floor(pts.length / 3);
    if (n < 3) return pts;
    const out = Float64Array.from(pts);
    for (let i = 1; i < n - 1; i++) {
        const a = i - 1, b = i, c = i + 1;
        if (geoTrailMeters(pts[a * 3], pts[a * 3 + 1], pts[b * 3], pts[b * 3 + 1]) > maxM) continue;
        if (geoTrailMeters(pts[b * 3], pts[b * 3 + 1], pts[c * 3], pts[c * 3 + 1]) > maxM) continue;
        out[b * 3] = 0.25 * pts[a * 3] + 0.5 * pts[b * 3] + 0.25 * pts[c * 3];
        out[b * 3 + 1] = 0.25 * pts[a * 3 + 1] + 0.5 * pts[b * 3 + 1] + 0.25 * pts[c * 3 + 1];
    }
    return out;
}

/**
 * Стоянки в радиусе `radiusM` друг от друга — одно место: одна метка со счётчиком визитов и
 * суммарным временем. Жадно: стоянка идёт в первую группу, центр которой рядом, иначе — новая.
 */
function geoGroupDwells(dwells, radiusM = GEO_DWELL_RADIUS_M) {
    const out = [];
    for (const d of dwells) {
        const g = out.find(c => geoTrailMeters(c.lat, c.lon, d.lat, d.lon) <= radiusM);
        if (!g) {
            out.push({ lat: d.lat, lon: d.lon, sumLat: d.lat, sumLon: d.lon, n: 1, start: d.start, end: d.end, ms: d.end - d.start });
            continue;
        }
        g.n += 1;
        g.sumLat += d.lat;
        g.sumLon += d.lon;
        g.lat = g.sumLat / g.n;
        g.lon = g.sumLon / g.n;
        g.start = Math.min(g.start, d.start);
        g.end = Math.max(g.end, d.end);
        g.ms += d.end - d.start;
    }
    return out;
}

/** Линия для рисования и отправки: без выбросов, без дрожания, чуть сглаженная. */
function geoTrailTidy(pts, coarse = false) {
    if (!coarse) return geoTrailSmooth(geoTrailMerge(geoTrailDropJumps(pts)));
    let out = geoTrailMerge(geoTrailDropJumps(pts), GEO_COARSE_MERGE_M);
    for (let i = 0; i < GEO_COARSE_PASSES; i++) out = geoTrailSmooth(out, GEO_COARSE_SMOOTH_MAX_M);
    return out;
}

ZaliMixin(ZaliInterface, class {

    // ---- Запись своего следа -------------------------------------------------------------

    geoTrailStorageKey() {
        return `${GEO_TRAIL_KEY}:${String(this.myName() || '').toLowerCase()}`;
    }

    /** Круги, где я делюсь со следом. */
    geoTrailCircles() {
        return this.geoSharingCircles().filter(c => !!this.geoMyShare(c)?.trail);
    }

    geoTrailInit() {
        const geo = this.geoInit();
        if (geo.trail) return geo.trail;
        geo.trail = { pts: [], loaded: false, savedAt: 0, sentAt: 0, sending: false };
        return geo.trail;
    }

    /** Поднять сохранённую запись (после ядра — формат его). */
    async geoTrailLoad() {
        const trail = this.geoTrailInit();
        if (trail.loaded) return;
        trail.loaded = true;
        if (!(await window.ZaliGeoCore?.ready())) return;
        let raw = '';
        try { raw = localStorage.getItem(this.geoTrailStorageKey()) || ''; } catch (e) {}
        if (!raw) return;
        let bytes;
        try { bytes = this.bytesFromB64u(raw); } catch (e) { return; }
        const pts = window.ZaliGeoCore.decode(bytes);
        if (!pts) return;
        // Записанное до перезапуска идёт раньше того, что успело прийти после.
        trail.pts = Array.from(pts).concat(trail.pts);
        this.geoTrailPrune();
    }

    geoTrailPrune() {
        const trail = this.geo?.trail;
        if (!trail?.pts.length) return;
        const cutoff = Date.now() - GEO_TRAIL_DAY_MS;
        let i = 0;
        while (i < trail.pts.length && trail.pts[i + 2] < cutoff) i += 3;
        if (i) trail.pts.splice(0, i);
    }

    /** Новая своя точка (из geoOnPosition). */
    geoTrailRecord(pos) {
        if (!this.geoTrailCircles().length) return;
        const trail = this.geoTrailInit();
        if (!trail.loaded) void this.geoTrailLoad();
        if (pos.acc > 0) trail.accAvg = trail.accAvg == null ? pos.acc : 0.9 * trail.accAvg + 0.1 * pos.acc;
        const n = trail.pts.length;
        if (n) {
            const last = { lat: trail.pts[n - 3], lon: trail.pts[n - 2] };
            const since = pos.at - trail.pts[n - 1];
            if (since < 0) return;
            const moved = window.ZaliGeoMap ? window.ZaliGeoMap.distance(last, pos) : Infinity;
            if (moved < GEO_TRAIL_STEP_M && since < GEO_TRAIL_STEP_MS) return;
            // Невозможная по скорости точка (перескок GPS) в след не попадает. Если же несколько
            // подряд согласованы между собой — человек правда оказался в другом месте.
            const from = { lat: last.lat, lon: last.lon, at: trail.pts[n - 1] };
            const slack = (pos.acc || 0) + (trail.lastAcc || 0);
            // Грубый фикс проверяем строже (пешеходная скорость); без точности — как раньше.
            const maxSpeed = pos.acc >= GEO_COARSE_ACC_M ? GEO_COARSE_MAX_SPEED_MPS : GEO_TRAIL_MAX_SPEED_MPS;
            if (!geoTrailReachable(from, pos, slack, maxSpeed)) {
                const jump = trail.jump || (trail.jump = []);
                const tail = jump[jump.length - 1];
                if (tail && !geoTrailReachable(tail, pos, (pos.acc || 0) + (tail.acc || 0), maxSpeed)) jump.length = 0;
                jump.push({ lat: pos.lat, lon: pos.lon, at: pos.at, acc: pos.acc || 0 });
                if (jump.length < GEO_TRAIL_JUMP_CONFIRM) return;
                for (const j of jump) trail.pts.push(j.lat, j.lon, j.at);
                trail.jump = null;
                trail.lastAcc = pos.acc || 0;
                this.geoTrailPrune();
                return;
            }
            trail.jump = null;
        }
        trail.lastAcc = pos.acc || 0;
        trail.pts.push(pos.lat, pos.lon, pos.at);
        this.geoTrailPrune();
        const now = Date.now();
        if (now - trail.savedAt > GEO_TRAIL_SAVE_MS) this.geoTrailSave();
        if (this.geoTrailDue(now)) void this.geoTrailSend();
    }

    /** Пора ли перевыложить след после новой точки. */
    geoTrailDue(now) {
        const trail = this.geo?.trail;
        if (!trail) return false;
        const since = now - trail.sentAt;
        if (since <= (this.isPhoneInBackground?.() ? GEO_TRAIL_SEND_BG_MS : GEO_TRAIL_SEND_MS)) return false;
        const sent = trail.sentTail;
        const n = trail.pts.length;
        if (!sent || !window.ZaliGeoMap || since > GEO_TRAIL_SEND_IDLE_MS) return true;
        return window.ZaliGeoMap.distance(sent, { lat: trail.pts[n - 3], lon: trail.pts[n - 2] }) >= GEO_TRAIL_IDLE_RADIUS_M;
    }

    /** Точность фиксов в среднем грубая (Wi‑Fi/сотовые, не GPS) — тогда след сглаживаем сильнее. */
    geoTrailCoarse() {
        const avg = this.geo?.trail?.accAvg;
        return avg != null && avg >= GEO_COARSE_ACC_M;
    }

    geoTrailSave() {
        const trail = this.geo?.trail;
        const core = window.ZaliGeoCore;
        if (!trail || !core?.isReady()) return;
        trail.savedAt = Date.now();
        try {
            if (!trail.pts.length) {
                localStorage.removeItem(this.geoTrailStorageKey());
                return;
            }
            const bytes = core.encode(core.simplify(trail.pts, GEO_TRAIL_KEEP_TOL_M));
            if (bytes) localStorage.setItem(this.geoTrailStorageKey(), this.b64uFromBytes(bytes));
        } catch (e) { /* место кончилось — запись живёт в памяти */ }
    }

    /** След выключен во всех кругах — запись стереть (по желанию человека, не копить впрок). */
    geoTrailSync() {
        if (this.geoTrailCircles().length) {
            void this.geoTrailLoad();
            return;
        }
        if (this.geo?.trail?.pts.length || this.geo?.trail?.loaded) {
            this.geo.trail = null;
            try { localStorage.removeItem(this.geoTrailStorageKey()); } catch (e) {}
        }
    }

    /** Пересчитать и выложить след во все круги, где он включён. */
    async geoTrailSend({ force = false } = {}) {
        const trail = this.geoTrailInit();
        const circles = this.geoTrailCircles();
        const core = window.ZaliGeoCore;
        if (!circles.length || trail.sending || !(await core?.ready())) return;
        if (!force && Date.now() - trail.sentAt < GEO_TRAIL_SEND_MS) return;
        await this.geoTrailLoad();
        this.geoTrailPrune();
        if (trail.pts.length < 6) return;
        trail.sending = true;
        trail.sentAt = Date.now();
        trail.sentTail = { lat: trail.pts[trail.pts.length - 3], lon: trail.pts[trail.pts.length - 2] };
        try {
            const real = geoTrailDropJumps(trail.pts);
            const bytes = core.encode(core.simplify(geoTrailTidy(real, this.geoTrailCoarse()), GEO_TRAIL_SEND_TOL_M));
            const dwells = (core.dwells(real, GEO_DWELL_RADIUS_M, GEO_DWELL_MIN_MS) || []).map(d => ({
                lat: Math.round(d.lat * 1e5) / 1e5, lon: Math.round(d.lon * 1e5) / 1e5, start: d.start, end: d.end,
            }));
            const payload = { v: 1, track: this.b64uFromBytes(bytes), dwells, at: Date.now() };
            const me = String(this.myName() || '').toLowerCase();
            for (const circle of circles) {
                const blobs = {};
                for (const m of circle.members || []) {
                    if (m.status !== 'active' || String(m.username).toLowerCase() === me) continue;
                    const blob = await this.geoEncrypt(m.username, 'track', circle.id, payload);
                    if (blob) blobs[m.username] = blob;
                }
                if (!Object.keys(blobs).length) continue;
                try {
                    await this.geoApi('/api/geo/tracks', { method: 'PUT', body: { circleId: circle.id, blobs }, interactive: false });
                } catch (e) {
                    this.trace?.(`geo: след в ${circle.id}: ${e?.message || e}`);
                }
            }
        } finally {
            trail.sending = false;
        }
        this.geoTrailSave();
    }

    /** Включить или выключить свой след в круге (только пока я делюсь). */
    async geoSetTrail(circleId, on) {
        const share = this.geoMyShare(this.geoCircle(circleId));
        if (!share) throw new Error('Сначала включите «Делиться».');
        await this.geoApi(`/api/geo/circles/${encodeURIComponent(circleId)}/share`, {
            method: 'PUT', body: { until: share.until ?? null, trail: !!on },
        });
        await this.geoRefresh();
        this.geoTrailSync();
        if (on) {
            const pos = this.geo?.myPos;
            if (pos) this.geoTrailRecord(pos);
            void this.geoTrailSend({ force: true });
        }
    }

    // ---- Чужие следы ---------------------------------------------------------------------

    /** Из GET /api/geo/state: какие следы есть и когда обновлены; изменившиеся — скачать. */
    async geoAcceptTracks(meta) {
        const geo = this.geoInit();
        if (!geo.trails) geo.trails = new Map();
        const live = new Map((meta || []).map(t => [`${t.circleId}|${t.from}`, t]));
        for (const key of [...geo.trails.keys()]) if (!live.has(key)) geo.trails.delete(key);
        const stale = [...live.entries()].filter(([key, t]) => (geo.trails.get(key)?.at || 0) < t.at);
        if (!stale.length || !(await window.ZaliGeoCore?.ready())) return;
        let res;
        try {
            res = await this.geoApi('/api/geo/tracks', { interactive: false });
        } catch (e) {
            this.trace?.(`geo: следы: ${e?.message || e}`);
            return;
        }
        const wanted = new Set(stale.map(([key]) => key));
        await Promise.all((res?.tracks || []).map(async (t) => {
            const key = `${t.circleId}|${t.from}`;
            if (!wanted.has(key)) return;
            const value = await this.geoDecrypt(t.from, 'track', t.circleId, t.blob);
            if (!value?.track) return;
            let pts = null;
            try { pts = window.ZaliGeoCore.decode(this.bytesFromB64u(value.track)); } catch (e) {}
            if (!pts) return;
            const dwells = (Array.isArray(value.dwells) ? value.dwells : [])
                .filter(d => Number.isFinite(d?.lat) && Number.isFinite(d?.lon) && Number.isFinite(d?.start) && Number.isFinite(d?.end))
                .slice(0, 200);
            geo.trails.set(key, { from: t.from, pts: geoTrailTidy(pts), dwells, at: t.at });
        }));
    }

    /** Следы для отрисовки: по одному на человека (самый свежий), плюс мой, если я его включил. */
    geoVisibleTrails() {
        const geo = this.geo;
        const byUser = new Map();
        for (const t of geo?.trails?.values() || []) {
            const prev = byUser.get(t.from);
            if (!prev || t.at > prev.at) byUser.set(t.from, t);
        }
        const list = [...byUser.values()];
        if (this.geoTrailCircles().length && geo?.trail?.pts.length >= 6 && window.ZaliGeoCore?.isReady()) {
            // Свои стоянки пересчитываем не на каждый кадр — раз в минуту хватает.
            const now = Date.now();
            // Новая точка — не повод пересчитывать сутки сразу: на слабом железе это десятки мс
            // на каждую позицию; хватает раз в 15 с (и раз в минуту без новых точек).
            const view = geo.myTrailView;
            if (!view || now - view.at > 60000 || (view.n !== geo.trail.pts.length && now - view.at > 15000)) {
                const core = window.ZaliGeoCore;
                // Стоянки считаем по точкам без выбросов, но не слитым: им нужно время на месте.
                const real = geoTrailDropJumps(geo.trail.pts);
                geo.myTrailView = {
                    at: now,
                    n: geo.trail.pts.length,
                    pts: core.simplify(geoTrailTidy(real, this.geoTrailCoarse()), GEO_TRAIL_KEEP_TOL_M) || new Float64Array(0),
                    dwells: core.dwells(real, GEO_DWELL_RADIUS_M, GEO_DWELL_MIN_MS) || [],
                };
            }
            list.push({ from: this.myName(), mine: true, pts: geo.myTrailView.pts, dwells: geo.myTrailView.dwells });
        }
        return list;
    }

    // ---- Отрисовка -------------------------------------------------------------------------

    /** Цвета «горячего» и «холодного» конца линии из темы (кешируются до смены темы). */
    geoTrailColors() {
        const root = document.documentElement;
        const sig = `${root.getAttribute('data-appearance') || ''}|${root.getAttribute('data-theme') || ''}`;
        // Схема (акцент) меняется без атрибута — заодно перечитываем раз в 5 с.
        if (this._geoTrailColors?.sig === sig && Date.now() - this._geoTrailColors.at < 5000) return this._geoTrailColors;
        const css = getComputedStyle(root);
        const parse = (value, fallback) => {
            const v = String(value || '').trim();
            const m = v.match(/^#([0-9a-f]{6})$/i);
            if (m) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16));
            const nums = v.match(/\d+(\.\d+)?/g);
            return nums && nums.length >= 3 ? nums.slice(0, 3).map(Number) : fallback;
        };
        this._geoTrailColors = {
            sig,
            at: Date.now(),
            hot: parse(css.getPropertyValue('--lime'), [198, 244, 50]),
            cold: parse(css.getPropertyValue('--ink-rgb'), [255, 255, 255]),
            halo: parse(css.getPropertyValue('--surface-rgb'), [20, 20, 24]),
        };
        return this._geoTrailColors;
    }

    /**
     * Подпись всего, от чего зависит рисунок следов: карта перерисовывает холст линий только
     * при её смене (geo_map.js: invalidatePaths), а не на каждом кадре. Остывание — ступенями
     * по 5 минут.
     */
    geoTrailSignature() {
        const geo = this.geo;
        if (!geo) return '';
        const parts = [geo.selected || '', this.geoTrailColors().sig, Math.floor(Date.now() / 300000)];
        for (const [key, t] of geo.trails || []) parts.push(`${key}:${t.at}`);
        if (geo.myTrailView) parts.push(`me:${geo.myTrailView.at}:${this.geoTrailCircles().length}`);
        return parts.join('|');
    }

    /** Рисовалка слоя линий движка карты (geo_map.js: setPathRenderer). false — рисовать нечего. */
    geoDrawTrails({ ctx, zoom, originX, originY }) {
        const core = window.ZaliGeoCore;
        if (!core?.isReady()) return false;
        const trails = this.geoVisibleTrails();
        if (!trails.length) return false;
        const { hot, cold, halo } = this.geoTrailColors();
        const now = Date.now();
        const selected = this.geo?.selected || '';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        let drew = false;
        for (const trail of trails) {
            // Проекция и раскладка по возрасту — в Rust за один заход (geo/wasm: zali_track_age_runs).
            const res = core.projectRuns(trail.pts, zoom, originX, originY, 1.5, now, GEO_TRAIL_DAY_MS, GEO_TRAIL_STEPS);
            const xy = res?.xy;
            if (!xy || xy.length < 6) continue;
            drew = true;
            const focus = selected && selected === trail.from;
            const dim = selected && !focus ? 0.45 : 1;
            const width = focus ? 5 : 3.5;
            // Подложка под всей линией — читается на любой подложке карты.
            ctx.beginPath();
            ctx.moveTo(xy[0], xy[1]);
            for (let i = 3; i < xy.length; i += 3) ctx.lineTo(xy[i], xy[i + 1]);
            ctx.strokeStyle = `rgba(${halo.join(',')},${(0.55 * dim).toFixed(3)})`;
            ctx.lineWidth = width + 3;
            ctx.stroke();
            // Остывание: ломаные по ступеням возраста (корень от доли суток: первые часы остывают
            // заметно, дальше — медленнее), свежие — акцент, суточные — бледные чернила.
            // Прогоны отсортированы по ступени: один штрих на ступень.
            ctx.lineWidth = width;
            const runs = res.runs;
            for (let r = 0; r < runs.length;) {
                const step = runs[r];
                const k = step / (GEO_TRAIL_STEPS - 1);
                const rgb = hot.map((h, j) => Math.round(h + (cold[j] - h) * Math.min(1, k * 1.25)));
                const alpha = (0.95 - 0.75 * k) * dim;
                ctx.beginPath();
                for (; r < runs.length && runs[r] === step; r += 3) {
                    const a = runs[r + 1];
                    const b = runs[r + 2];
                    ctx.moveTo(xy[(a - 1) * 3], xy[(a - 1) * 3 + 1]);
                    for (let i = a; i <= b; i++) ctx.lineTo(xy[i * 3], xy[i * 3 + 1]);
                }
                ctx.strokeStyle = `rgba(${rgb.join(',')},${alpha.toFixed(3)})`;
                ctx.stroke();
            }
        }
        return drew;
    }

    /** Маркеры стоянок (из renderGeoMarkers). */
    renderGeoDwellMarkers(map, wanted) {
        const geo = this.geo;
        const selected = geo.selected || '';
        for (const trail of this.geoVisibleTrails()) {
            const focus = selected === trail.from;
            geoGroupDwells(trail.dwells.slice(-200)).slice(-40).forEach((d, i) => {
                const id = `d:${trail.from}:${i}`;
                wanted.add(id);
                const el = this.geoMarkerEl(id, () => {
                    const node = document.createElement('div');
                    node.className = 'gm-dwell';
                    node.setAttribute('role', 'img');
                    return node;
                });
                const span = this.geoSpan(d.ms);
                // Форматтер — один на все стоянки: toLocaleTimeString создаёт его заново на каждый вызов.
                const fmt = this._geoTimeFmt || (this._geoTimeFmt = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }));
                const time = (ms) => fmt.format(ms);
                const who = trail.mine ? 'Вы' : trail.from;
                el.classList.toggle('is-focus', focus);
                el.classList.toggle('is-mine', !!trail.mine);
                const visits = d.n > 1 ? ` · ×${d.n}` : '';
                const html = `<span class="gm-dwell-ring" aria-hidden="true"></span><span class="gm-dwell-label"><strong>${this.esc(`здесь ${span}`)}</strong><span>${this.esc(`${who}${visits} · ${time(d.start)}–${time(d.end)}`)}</span></span>`;
                this.setHTMLIfChanged ? this.setHTMLIfChanged(el, html) : (el.innerHTML = html);
                el.setAttribute('aria-label', `${who}: здесь ${span}${d.n > 1 ? `, визитов: ${d.n}` : ''}, ${time(d.start)}–${time(d.end)}`);
                map.setMarker(id, d.lat, d.lon, el);
            });
        }
    }

    /** Подключить слой линий к карте (из geoEnsureMap). */
    geoAttachTrailLayer(map) {
        map?.setPathRenderer?.((view) => this.geoDrawTrails(view));
    }
});
