// --- ZaliInterface: «Карта» — метки, отсчёт до события, напоминания. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Сервер — server/src/geo.rs
// (`/api/geo/marks`), остальная карта — geo.js (данные, шифрование) и geo_view.js (экран).
//
// Метка — место с названием и, по желанию, временем события и напоминанием. Личная видна
// только мне (на всех моих устройствах), общая — всем участникам круга. Всё, кроме срока
// уборки (`expiresAt`), лежит внутри шифротекста: сервер не знает ни места, ни названия, ни
// времени события.
//
// Ключи. Копию для участника круга шифрует тот же ключ, что и точки (geo.js: HKDF от ключа
// ЛС «я → он»). Копию для себя — ключ из DEK связки аккаунта (HKDF, `zali-geo-self-v1`):
// DEK одинаков на всех моих устройствах, а ключа ЛС «я → я» нет. Устройство без связки
// (старый вход) своих меток не откроет и новые не создаст.
//
// Внутри шифротекста: `{ v: 1, title, lat, lon, eventAt, remindMin, repeat }` (eventAt — мс или null,
// remindMin — за сколько минут напомнить, null — не напоминать, repeat — 'daily' | 'weekdays' |
// 'weekly' | 'monthly' или null).
//
// Повтор. `eventAt` повторяющейся метки — первое начало, «текущее» начало считает
// geoEventAt(): ближайшее, которое ещё не закончилось (GEO_REPEAT_HOLD_MS после старта), в
// местном времени (переход на летнее время не сдвигает час). Срока уборки у такой метки нет.
// Клиент без поддержки повтора видит её как прошедшее одиночное событие.
//
// Напоминания — на устройстве, пока приложение запущено (фон на Android — этап 5): за
// `remindMin` до события «через N мин, вы в X км от места» и в момент начала — «уже
// начинается, а вы не на месте», если до места дальше GEO_MARK_ARRIVE_M. Что уже
// напомнили — в localStorage, чтобы перезапуск не повторял. Отключить для себя
// напоминания чужой метки можно, не трогая саму метку.

const GEO_SELF_INFO = 'zali-geo-self-v1';
const GEO_MARK_TITLE_MAX = 80;
/** Метка с событием убирается сама через столько после начала. */
const GEO_MARK_GRACE_MS = 6 * 60 * 60 * 1000;
/** Ближе этого к месту — «вы на месте». */
const GEO_MARK_ARRIVE_M = 200;
/** Человек в этом радиусе от метки отображается ровно на ней (только на карте, данные не меняются). */
const GEO_MAGNET_M = 50;
/** Напоминание, которое проспали (приложение было закрыто), ещё показываем столько. */
const GEO_REMIND_LATE_MS = 30 * 60 * 1000;
const GEO_REMINDED_KEY = 'zali_geo_reminded_v1';
const GEO_MARK_MUTE_KEY = 'zali_geo_mark_mute_v1';
/** Повторяющееся событие считается текущим столько после начала, потом отсчёт — до следующего. */
const GEO_REPEAT_HOLD_MS = 60 * 60 * 1000;
const GEO_REPEATS = ['daily', 'weekdays', 'weekly', 'monthly'];
const GEO_REPEAT_OPTIONS = [
    { label: 'Нет', value: null },
    { label: 'День', value: 'daily' },
    { label: 'Будни', value: 'weekdays' },
    { label: 'Неделя', value: 'weekly' },
    { label: 'Месяц', value: 'monthly' },
];
const GEO_REMIND_OPTIONS = [
    { label: 'Нет', min: null },
    { label: '15 мин', min: 15 },
    { label: '1 час', min: 60 },
    { label: 'За день', min: 1440 },
];

ZaliMixin(ZaliInterface, class {

    // ---- Ключ «для себя» -----------------------------------------------------------------

    async geoSelfKey() {
        const geo = this.geoInit();
        const state = this.loadAccountState?.();
        if (!state?.dek) return null;
        if (geo.selfKey?.dek === state.dek) return geo.selfKey.key;
        const raw = await this.hkdfBytes(this.bytesFromB64u(state.dek), GEO_SELF_INFO, 32);
        const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        geo.selfKey = { dek: state.dek, key };
        return key;
    }

    geoMarkScope(circleId) {
        return circleId || 'me';
    }

    async geoEncryptSelf(circleId, payload) {
        const key = await this.geoSelfKey();
        if (!key) return '';
        const me = this.myName();
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const plain = new TextEncoder().encode(JSON.stringify(payload));
        const ct = new Uint8Array(await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: this.geoAad('mark', this.geoMarkScope(circleId), me, me) }, key, plain
        ));
        const out = new Uint8Array(13 + ct.length);
        out[0] = 1;
        out.set(iv, 1);
        out.set(ct, 13);
        return this.b64uFromBytes(out);
    }

    async geoDecryptSelf(circleId, blob) {
        const key = await this.geoSelfKey();
        if (!key) return null;
        let bytes;
        try { bytes = this.bytesFromB64u(blob); } catch (e) { return null; }
        if (bytes.length < 29 || bytes[0] !== 1) return null;
        const me = this.myName();
        try {
            const plain = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: bytes.slice(1, 13), additionalData: this.geoAad('mark', this.geoMarkScope(circleId), me, me) },
                key, bytes.slice(13)
            );
            return JSON.parse(new TextDecoder().decode(plain));
        } catch (e) {
            return null;
        }
    }

    // ---- Приём ---------------------------------------------------------------------------

    /** Метки из GET /api/geo/state → geo.marks (только те, что удалось расшифровать). */
    async geoAcceptMarks(list) {
        const geo = this.geoInit();
        const me = String(this.myName() || '').toLowerCase();
        const next = new Map();
        let failed = 0;
        await Promise.all((list || []).map(async (item) => {
            const mine = String(item.author || '').toLowerCase() === me;
            const value = mine
                ? await this.geoDecryptSelf(item.circleId, item.blob)
                : await this.geoDecrypt(item.author, 'mark', this.geoMarkScope(item.circleId), item.blob);
            if (!value || !Number.isFinite(value.lat) || !Number.isFinite(value.lon)) {
                failed += 1;
                return;
            }
            next.set(item.id, {
                id: item.id,
                circleId: item.circleId || null,
                author: item.author,
                mine,
                createdAt: Number(item.createdAt) || 0,
                title: String(value.title || '').slice(0, GEO_MARK_TITLE_MAX) || 'Метка',
                lat: value.lat,
                lon: value.lon,
                eventAt: Number.isFinite(value.eventAt) ? value.eventAt : null,
                remindMin: Number.isFinite(value.remindMin) ? value.remindMin : null,
                repeat: Number.isFinite(value.eventAt) && GEO_REPEATS.includes(value.repeat) ? value.repeat : null,
            });
        }));
        geo.marks = next;
        geo.marksFailed = failed;
        if (failed) this.trace?.(`geo: не расшифровал меток: ${failed}`);
        if (geo.selectedMark && !next.has(geo.selectedMark)) geo.selectedMark = '';
        this.geoScheduleReminders();
    }

    geoMarks() {
        return [...(this.geo?.marks?.values() || [])];
    }

    /** Порядок в панели: ближайшие события, потом прошедшие, потом метки без времени (новые сверху). */
    geoSortedMarks() {
        const now = Date.now();
        const at = new Map(this.geoMarks().map(m => [m.id, this.geoEventAt(m, now)]));
        return this.geoMarks().sort((a, b) => {
            const ta = at.get(a.id);
            const tb = at.get(b.id);
            const ra = ta === null ? 2 : (ta >= now ? 0 : 1);
            const rb = tb === null ? 2 : (tb >= now ? 0 : 1);
            if (ra !== rb) return ra - rb;
            if (ra === 0) return ta - tb;
            if (ra === 1) return tb - ta;
            return b.createdAt - a.createdAt;
        });
    }

    // ---- Создание и правка -----------------------------------------------------------------

    geoMarkPayload({ title, lat, lon, eventAt, remindMin, repeat }) {
        return {
            v: 1,
            title: String(title || '').trim().slice(0, GEO_MARK_TITLE_MAX),
            lat: Math.round(lat * 1e6) / 1e6,
            lon: Math.round(lon * 1e6) / 1e6,
            eventAt: eventAt ? Number(eventAt) : null,
            remindMin: eventAt && Number.isFinite(remindMin) ? remindMin : null,
            repeat: eventAt && GEO_REPEATS.includes(repeat) ? repeat : null,
        };
    }

    /** Шифротексты метки: мне (ключ «для себя») и каждому действующему участнику круга. */
    async geoMarkBlobs(circleId, payload) {
        const me = this.myName();
        const own = await this.geoEncryptSelf(circleId, payload);
        if (!own) throw new Error('На этом устройстве нет ключа аккаунта — метку не зашифровать. Войдите заново.');
        const blobs = { [me]: own };
        const skipped = [];
        if (circleId) {
            const circle = this.geoCircle(circleId);
            const lower = String(me).toLowerCase();
            for (const m of circle?.members || []) {
                if (m.status !== 'active' || String(m.username).toLowerCase() === lower) continue;
                const blob = await this.geoEncrypt(m.username, 'mark', circleId, payload);
                if (blob) blobs[m.username] = blob;
                else skipped.push(m.username);
            }
        }
        return { blobs, skipped };
    }

    geoMarkExpiry(payload) {
        // Повторяющаяся метка живёт, пока её не удалят.
        return payload.eventAt && !payload.repeat ? payload.eventAt + GEO_MARK_GRACE_MS : null;
    }

    async geoCreateMark({ circleId = null, ...fields }) {
        const payload = this.geoMarkPayload(fields);
        if (!payload.title) throw new Error('Назовите метку.');
        const { blobs, skipped } = await this.geoMarkBlobs(circleId, payload);
        const res = await this.geoApi('/api/geo/marks', {
            method: 'POST',
            body: { circleId, blobs, expiresAt: this.geoMarkExpiry(payload) },
        });
        await this.geoRefresh();
        return { id: res?.id || '', skipped };
    }

    async geoUpdateMark(id, fields) {
        const mark = this.geo?.marks?.get(id);
        if (!mark) throw new Error('Метка не найдена.');
        const payload = this.geoMarkPayload({ ...mark, ...fields });
        if (!payload.title) throw new Error('Назовите метку.');
        const { blobs, skipped } = await this.geoMarkBlobs(mark.circleId, payload);
        await this.geoApi(`/api/geo/marks/${encodeURIComponent(id)}`, {
            method: 'PUT',
            body: { circleId: mark.circleId, blobs, expiresAt: this.geoMarkExpiry(payload) },
        });
        // Время события сменилось — напоминания по новому времени должны прозвучать снова.
        if (payload.eventAt !== mark.eventAt || payload.repeat !== mark.repeat) this.geoForgetReminded(id);
        await this.geoRefresh();
        return { skipped };
    }

    async geoDeleteMark(id) {
        await this.geoApi(`/api/geo/marks/${encodeURIComponent(id)}`, { method: 'DELETE' });
        this.geoForgetReminded(id);
        await this.geoRefresh();
    }

    /**
     * В круг вошёл новый участник — мои общие метки ещё не зашифрованы для него
     * (`marksMissingRecipients`). Пере-зашифровать полным словарём. Если ключа к нему нет,
     * не повторять ту же попытку чаще раза в 10 минут: PUT вызывает geo_changed, тот —
     * перечитывание, и без этой отметки получился бы круг запросов.
     */
    async geoRepairMarks(missing) {
        const geo = this.geoInit();
        if (!geo.repairTried) geo.repairTried = new Map();
        for (const item of missing || []) {
            const mark = geo.marks?.get(item.markId);
            if (!mark?.mine || !mark.circleId) continue;
            const sig = `${item.markId}|${[...(item.recipients || [])].sort().join(',')}`;
            if (Date.now() - (geo.repairTried.get(sig) || 0) < 10 * 60 * 1000) continue;
            geo.repairTried.set(sig, Date.now());
            try {
                const payload = this.geoMarkPayload(mark);
                const { blobs } = await this.geoMarkBlobs(mark.circleId, payload);
                const covers = (item.recipients || []).some(u => blobs[u]);
                if (!covers) continue;
                await this.geoApi(`/api/geo/marks/${encodeURIComponent(mark.id)}`, {
                    method: 'PUT',
                    interactive: false,
                    body: { circleId: mark.circleId, blobs, expiresAt: this.geoMarkExpiry(payload) },
                });
            } catch (e) {
                this.trace?.(`geo: не пере-зашифровал метку ${item.markId}: ${e?.message || e}`);
            }
        }
    }

    // ---- Время ---------------------------------------------------------------------------

    /** k-е начало повторяющегося события от `base` (k ≥ 0), в местном времени. */
    geoRepeatStep(base, repeat, k) {
        const d = new Date(base);
        if (repeat === 'monthly') {
            // 31-е в коротком месяце — последний день месяца, а не 1-е следующего.
            const day = d.getDate();
            d.setDate(1);
            d.setMonth(d.getMonth() + k);
            const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
            d.setDate(Math.min(day, last));
        } else {
            d.setDate(d.getDate() + k * (repeat === 'weekly' ? 7 : 1));
        }
        return d.getTime();
    }

    /** Первое начало повторяющегося события не раньше `t`. */
    geoRepeatNext(base, repeat, t) {
        if (t <= base && repeat !== 'weekdays') return base;
        const dayMs = 86400000;
        let k;
        if (repeat === 'monthly') {
            const a = new Date(base);
            const b = new Date(t);
            k = (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth() - 1;
        } else {
            k = Math.floor((t - base) / (repeat === 'weekly' ? 7 * dayMs : dayMs)) - 1;
        }
        k = Math.max(0, k);
        for (let i = 0; i < 400; i++, k++) {
            const at = this.geoRepeatStep(base, repeat, k);
            if (at < t) continue;
            if (repeat === 'weekdays') {
                const wd = new Date(at).getDay();
                if (wd === 0 || wd === 6) continue;
            }
            return at;
        }
        return null;
    }

    /** Текущее начало события метки: для повторяющейся — ближайшее незакончившееся, иначе eventAt. */
    geoEventAt(mark, now = Date.now()) {
        if (!mark?.eventAt) return null;
        if (!mark.repeat) return mark.eventAt;
        return this.geoRepeatNext(mark.eventAt, mark.repeat, now - GEO_REPEAT_HOLD_MS) ?? mark.eventAt;
    }

    /** «каждый день в 19:00», «по средам в 19:00», «каждый месяц 5-го в 19:00». */
    geoRepeatLabel(mark) {
        const d = new Date(mark.eventAt);
        const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        switch (mark.repeat) {
            case 'daily': return `каждый день в ${time}`;
            case 'weekdays': return `по будням в ${time}`;
            case 'weekly': return `${['по воскресеньям', 'по понедельникам', 'по вторникам', 'по средам', 'по четвергам', 'по пятницам', 'по субботам'][d.getDay()]} в ${time}`;
            case 'monthly': return `каждый месяц ${d.getDate()}-го в ${time}`;
            default: return '';
        }
    }

    /** «2 ч 15 мин», «3 д 4 ч», «меньше минуты». */
    geoSpan(ms, { up = false } = {}) {
        // До события — вверх (14:59 осталось → «15 мин», как на карте минуту назад), после — вниз.
        const raw = Math.abs(ms) / 60000;
        const totalMin = up && raw >= 1 ? Math.ceil(raw) : Math.floor(raw);
        if (totalMin < 1) return 'меньше минуты';
        if (totalMin < 60) return `${totalMin} мин`;
        const h = Math.floor(totalMin / 60);
        const m = totalMin % 60;
        if (h < 24) return m ? `${h} ч ${m} мин` : `${h} ч`;
        const d = Math.floor(h / 24);
        const hh = h % 24;
        return hh ? `${d} д ${hh} ч` : `${d} д`;
    }

    /** Подпись отсчёта на карте и в списке: «через 1 ч 20 мин» / «идёт 15 мин» / null. */
    geoCountdown(mark, now = Date.now()) {
        const at = this.geoEventAt(mark, now);
        if (!at) return null;
        const diff = at - now;
        if (diff > 0) return { text: `через ${this.geoSpan(diff, { up: true })}`, soon: diff <= 60 * 60 * 1000, past: false };
        return { text: `началось ${this.geoSpan(diff)} назад`, soon: false, past: true };
    }

    geoEventLabel(eventAt) {
        const d = new Date(Number(eventAt));
        const now = new Date();
        const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        const tomorrow = new Date(now);
        tomorrow.setDate(now.getDate() + 1);
        if (d.toDateString() === now.toDateString()) return `сегодня в ${time}`;
        if (d.toDateString() === tomorrow.toDateString()) return `завтра в ${time}`;
        return `${d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}, ${time}`;
    }

    /** Подсказка под выбором повтора: «Каждый день в 19:00, ближайшее — завтра в 19:00». */
    geoRepeatHint(repeat, at) {
        const mark = { eventAt: at, repeat };
        const next = this.geoEventAt(mark);
        return `${this.geoRepeatLabel(mark).replace(/^./, c => c.toUpperCase())}, ближайшее — ${this.geoEventLabel(next)}.`;
    }

    geoDistanceLabel(meters) {
        if (meters < 1000) return `${Math.round(meters / 10) * 10} м`;
        const km = meters / 1000;
        return `${km < 10 ? km.toFixed(1).replace('.', ',') : Math.round(km)} км`;
    }

    // ---- Напоминания ---------------------------------------------------------------------

    geoLoadSet(key) {
        try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')); } catch (e) { return new Set(); }
    }

    geoSaveSet(key, set) {
        try { localStorage.setItem(key, JSON.stringify([...set].slice(-400))); } catch (e) {}
    }

    geoMarkMuted(id) {
        return this.geoLoadSet(GEO_MARK_MUTE_KEY).has(id);
    }

    geoToggleMarkMute(id) {
        const set = this.geoLoadSet(GEO_MARK_MUTE_KEY);
        if (set.has(id)) set.delete(id); else set.add(id);
        this.geoSaveSet(GEO_MARK_MUTE_KEY, set);
        this.geoScheduleReminders();
        this.renderGeoView?.();
    }

    geoForgetReminded(id) {
        const set = this.geoLoadSet(GEO_REMINDED_KEY);
        for (const k of [...set]) if (k.startsWith(`${id}|`)) set.delete(k);
        this.geoSaveSet(GEO_REMINDED_KEY, set);
    }

    /** Все напоминания меток: `pre` — за remindMin до начала, `start` — в момент начала. */
    geoReminderPlan() {
        const out = [];
        const muted = this.geoLoadSet(GEO_MARK_MUTE_KEY);
        for (const mark of this.geoMarks()) {
            if (!mark.eventAt || mark.remindMin === null || muted.has(mark.id)) continue;
            // У повторяющейся — текущее начало и следующее: «за день» до завтрашнего
            // должно прозвучать, пока сегодняшнее ещё идёт.
            const now = Date.now();
            const starts = [this.geoEventAt(mark, now)];
            if (mark.repeat) {
                const next = this.geoRepeatNext(mark.eventAt, mark.repeat, starts[0] + 1);
                if (next) starts.push(next);
            }
            for (const start of starts) {
                out.push({ mark, start, kind: 'pre', at: start - mark.remindMin * 60000, until: start });
                out.push({ mark, start, kind: 'start', at: start, until: start + GEO_REMIND_LATE_MS });
            }
        }
        return out;
    }

    geoScheduleReminders() {
        clearTimeout(this._geoRemindTimer);
        if (!this.geo) return;
        const done = this.geoLoadSet(GEO_REMINDED_KEY);
        const now = Date.now();
        let next = Infinity;
        const due = [];
        for (const r of this.geoReminderPlan()) {
            const key = `${r.mark.id}|${r.start}|${r.kind}`;
            if (done.has(key) || now >= r.until) continue;
            if (r.at <= now && now - r.at <= GEO_REMIND_LATE_MS) due.push({ ...r, key });
            else if (r.at > now) next = Math.min(next, r.at);
        }
        if (due.length) void this.geoFireReminders(due);
        if (next !== Infinity) {
            this._geoRemindTimer = setTimeout(() => this.geoScheduleReminders(), Math.min(next - now + 250, 2147483000));
        }
    }

    /** Своя точка для напоминания: свежая из слежки или разовый запрос, если доступ уже дан. */
    async geoFreshPosition() {
        const geo = this.geoInit();
        if (geo.myPos && Date.now() - geo.myPos.at < 5 * 60 * 1000) return geo.myPos;
        // В оболочке позицию даёт она; разового запроса у моста нет — берём последнюю известную.
        if (!this.geoSupported() || this.geoNativeAvailable()) return geo.myPos;
        try {
            const perm = await navigator.permissions?.query?.({ name: 'geolocation' });
            if (perm && perm.state !== 'granted') return geo.myPos;
        } catch (e) { /* нет Permissions API — спросим как есть */ }
        return new Promise((resolve) => {
            try {
                navigator.geolocation.getCurrentPosition((pos) => {
                    this.geoOnPosition(pos);
                    resolve(geo.myPos);
                }, () => resolve(geo.myPos), { enableHighAccuracy: true, maximumAge: 60000, timeout: 10000 });
            } catch (e) {
                resolve(geo.myPos);
            }
        });
    }

    async geoFireReminders(due) {
        const done = this.geoLoadSet(GEO_REMINDED_KEY);
        for (const r of due) done.add(r.key);
        this.geoSaveSet(GEO_REMINDED_KEY, done);
        const pos = await this.geoFreshPosition();
        for (const r of due) {
            const { mark } = r;
            const dist = pos ? (window.ZaliGeoCore?.distance(pos, mark) ?? window.ZaliGeoMap?.distance(pos, mark) ?? null) : null;
            const there = dist !== null && dist <= GEO_MARK_ARRIVE_M;
            let title;
            let text;
            if (r.kind === 'pre') {
                const left = r.start - Date.now();
                title = `«${mark.title}» ${left > 0 ? `через ${this.geoSpan(left, { up: true })}` : 'скоро'}`;
                text = dist === null ? `Начало ${this.geoEventLabel(r.start)}.`
                    : (there ? 'Вы уже на месте.' : `Вы в ${this.geoDistanceLabel(dist)} от места — пора выходить.`);
            } else {
                // В момент начала — только если человек не на месте (или где он, неизвестно, но
                // напоминание «за N минут» он мог пропустить).
                if (there) continue;
                title = `«${mark.title}» начинается`;
                text = dist === null ? 'Место отмечено на карте.' : `А вы в ${this.geoDistanceLabel(dist)} от места.`;
            }
            this.geoPresentReminder(mark, title, text);
        }
    }

    geoPresentReminder(mark, title, text) {
        this.trace?.(`geo: напоминание ${mark.id}`);
        this.playMessageChime?.();
        this.showToast?.({ title, text, timeoutMs: 12000 });
        // Браузер/PWA в фоне — системное уведомление. Нативные оболочки получат своё на этапе 5
        // (SHOW_NOTIFICATION у них открывает переписку отправителя).
        if (this.hasNativeBridge?.() || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        if (this.isAppAttended?.()) return;
        const options = { body: text, icon: './icon-192.png', badge: './icon-192.png', tag: `zali:geo:${mark.id}`, data: { kind: 'geo', markId: mark.id } };
        try {
            if (navigator.serviceWorker?.ready) {
                navigator.serviceWorker.ready.then(reg => reg.showNotification(title, options)).catch(() => {});
            } else {
                new Notification(title, options);
            }
        } catch (e) { /* без системного уведомления — тост уже показан */ }
    }

    // ---- Окно метки ------------------------------------------------------------------------

    /** `datetime-local` ↔ мс в местном времени. */
    geoLocalInputValue(ms) {
        const d = new Date(ms);
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    openGeoMarkDialog({ markId = '', lat = null, lon = null } = {}) {
        this.closeGeoCircleDialog?.();
        const mark = markId ? this.geo?.marks?.get(markId) : null;
        const host = document.querySelector('.main') || document.body;
        const circles = this.geoCircles().filter(c => c.myStatus === 'active');
        const defaultAt = (() => {
            const d = new Date(Date.now() + 2 * 60 * 60 * 1000);
            d.setMinutes(0, 0, 0);
            return d.getTime();
        })();
        const state = {
            circleId: mark ? mark.circleId : (this.geo?.markCircleDefault ?? null),
            withEvent: mark ? !!mark.eventAt : false,
            remindMin: mark ? mark.remindMin : 15,
            repeat: mark ? mark.repeat : null,
        };
        if (state.circleId && !circles.some(c => c.id === state.circleId)) state.circleId = null;
        const where = mark
            ? `<p class="gm-dialog-where">${this.esc(mark.circleId ? `Видна кругу «${this.geoCircleTitle(this.geoCircle(mark.circleId))}»` : 'Видна только вам')}</p>`
            : `<label class="coin-transfer-field">
                    <span>Кто видит</span>
                    <select data-geo-field="circle">
                        <option value="">Только я</option>
                        ${circles.map(c => `<option value="${this.esc(c.id)}"${state.circleId === c.id ? ' selected' : ''}>${this.esc(c.kind === 'personal' ? `Я и ${this.geoCircleTitle(c)}` : `Круг «${this.geoCircleTitle(c)}»`)}</option>`).join('')}
                    </select>
               </label>`;
        const overlay = document.createElement('div');
        overlay.className = 'coin-transfer-modal gm-dialog';
        overlay.innerHTML = `
            <div class="coin-transfer-box" role="dialog" aria-modal="true" aria-labelledby="geoMarkTitle">
                <div class="coin-transfer-head">
                    <h2 id="geoMarkTitle">${mark ? 'Метка' : 'Новая метка'}</h2>
                    <button class="avatar-crop-close" type="button" data-geo-dialog="close" aria-label="Закрыть">×</button>
                </div>
                <label class="coin-transfer-field">
                    <span>Название</span>
                    <input type="text" maxlength="${this.esc(String(GEO_MARK_TITLE_MAX))}" placeholder="Например, Встреча у фонтана" data-geo-field="title" autocomplete="off" value="${this.esc(mark?.title || '')}">
                </label>
                ${where}
                <label class="gm-check">
                    <input type="checkbox" data-geo-field="event"${state.withEvent ? ' checked' : ''}>
                    <span>Событие ко времени — отсчёт на карте</span>
                </label>
                <div class="gm-event" data-geo-event${state.withEvent ? '' : ' hidden'}>
                    <label class="coin-transfer-field">
                        <span>Начало</span>
                        <input type="datetime-local" data-geo-field="at" value="${this.esc(this.geoLocalInputValue(mark?.eventAt || defaultAt))}">
                    </label>
                    <div class="gm-remind">
                        <span class="gm-remind-label">Повторять</span>
                        <div class="tr-seg gm-remind-seg gm-repeat-seg" role="radiogroup" aria-label="Повторять">
                            ${GEO_REPEAT_OPTIONS.map(o => {
                                const on = (state.repeat ?? null) === o.value;
                                return `<button type="button" role="radio" class="${on ? 'is-active' : ''}" aria-checked="${on ? 'true' : 'false'}" data-geo-repeat="${this.esc(String(o.value))}">${this.esc(o.label)}</button>`;
                            }).join('')}
                        </div>
                    </div>
                    <div class="gm-remind">
                        <span class="gm-remind-label">Напомнить</span>
                        <div class="tr-seg gm-remind-seg" role="radiogroup" aria-label="Напомнить">
                            ${GEO_REMIND_OPTIONS.map(o => {
                                const on = (state.remindMin ?? null) === o.min;
                                return `<button type="button" role="radio" class="${on ? 'is-active' : ''}" aria-checked="${on ? 'true' : 'false'}" data-geo-remind="${this.esc(String(o.min))}">${this.esc(o.label)}</button>`;
                            }).join('')}
                        </div>
                    </div>
                    <p class="gm-dialog-hint" data-geo-repeat-hint${state.repeat ? '' : ' hidden'}>${this.esc(state.repeat ? this.geoRepeatHint(state.repeat, mark?.eventAt || defaultAt) : '')}</p>
                    <p class="gm-dialog-hint">Напоминание приходит каждому, кто видит метку, пока приложение открыто. Если к началу вы дальше 200 м от места — придёт ещё одно.</p>
                </div>
                <p class="coin-transfer-status" data-geo-error role="status" hidden></p>
                <div class="coin-transfer-actions">
                    <button class="btn-flat" type="button" data-geo-dialog="close">Отмена</button>
                    <button class="auth-btn primary" type="button" data-geo-dialog="submit">${mark ? 'Сохранить' : 'Поставить'}</button>
                </div>
            </div>`;
        host.appendChild(overlay);
        const titleInput = overlay.querySelector('[data-geo-field="title"]');
        const eventBox = overlay.querySelector('[data-geo-event]');
        const atInput = overlay.querySelector('[data-geo-field="at"]');
        const errorEl = overlay.querySelector('[data-geo-error]');
        const submit = overlay.querySelector('[data-geo-dialog="submit"]');
        const showError = (text) => { errorEl.textContent = text || ''; errorEl.hidden = !text; };
        const repeatHint = overlay.querySelector('[data-geo-repeat-hint]');
        const syncRepeatHint = () => {
            const at = new Date(atInput.value).getTime();
            const text = state.repeat && Number.isFinite(at) ? this.geoRepeatHint(state.repeat, at) : '';
            repeatHint.textContent = text;
            repeatHint.hidden = !text;
        };
        const sync = () => {
            submit.disabled = !String(titleInput.value || '').trim() || (state.withEvent && !atInput.value);
        };
        overlay.addEventListener('input', sync);
        overlay.addEventListener('change', (e) => {
            if (e.target.matches('[data-geo-field="event"]')) {
                state.withEvent = e.target.checked;
                eventBox.hidden = !state.withEvent;
            } else if (e.target.matches('[data-geo-field="at"]')) {
                syncRepeatHint();
            } else if (e.target.matches('[data-geo-field="circle"]')) {
                state.circleId = e.target.value || null;
            }
            sync();
        });
        overlay.addEventListener('click', async (e) => {
            const repeatBtn = e.target.closest('[data-geo-repeat]');
            if (repeatBtn) {
                const raw = repeatBtn.getAttribute('data-geo-repeat');
                state.repeat = raw === 'null' ? null : raw;
                overlay.querySelectorAll('[data-geo-repeat]').forEach((b) => {
                    const on = b === repeatBtn;
                    b.classList.toggle('is-active', on);
                    b.setAttribute('aria-checked', String(on));
                });
                syncRepeatHint();
                return;
            }
            const remind = e.target.closest('[data-geo-remind]');
            if (remind) {
                const raw = remind.getAttribute('data-geo-remind');
                state.remindMin = raw === 'null' ? null : Number(raw);
                overlay.querySelectorAll('[data-geo-remind]').forEach((b) => {
                    const on = b === remind;
                    b.classList.toggle('is-active', on);
                    b.setAttribute('aria-checked', String(on));
                });
                return;
            }
            if (e.target === overlay || e.target.closest('[data-geo-dialog="close"]')) {
                this.closeGeoCircleDialog();
                return;
            }
            if (!e.target.closest('[data-geo-dialog="submit"]') || submit.disabled) return;
            showError('');
            const eventAt = state.withEvent ? new Date(atInput.value).getTime() : null;
            // Повторяющемуся событию первое начало в прошлом не мешает: отсчёт идёт до следующего.
            if (state.withEvent && (!Number.isFinite(eventAt) || (eventAt <= Date.now() && !state.repeat))) {
                showError('Время события уже прошло — выберите будущее.');
                return;
            }
            submit.disabled = true;
            try {
                const fields = { title: titleInput.value, eventAt, remindMin: state.remindMin, repeat: state.withEvent ? state.repeat : null };
                let res;
                if (mark) {
                    res = await this.geoUpdateMark(mark.id, fields);
                } else {
                    res = await this.geoCreateMark({ circleId: state.circleId, ...fields, lat, lon });
                    this.geoInit().markCircleDefault = state.circleId;
                    this.geoInit().selectedMark = res.id;
                    this.renderGeoView?.();
                }
                this.closeGeoCircleDialog();
                if (res?.skipped?.length) {
                    this.showToast?.({ title: 'Карта', text: `Метку не увидят: ${res.skipped.join(', ')} — нет ключа переписки. Она дойдёт, когда ключ появится.` });
                }
            } catch (err) {
                showError(String(err?.message || err));
                submit.disabled = false;
            }
        });
        overlay.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                this.closeGeoCircleDialog();
            } else if (e.key === 'Enter' && e.target === titleInput && !submit.disabled) {
                e.preventDefault();
                submit.click();
            }
        });
        this._geoDialog = overlay;
        sync();
        if (!this.isMobileLayout?.()) titleInput.focus();
    }

    // ---- Отрисовка: маркеры, панель, постановка ---------------------------------------------

    geoMarkGlyph() {
        return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 21V4h10l-2 4 2 4H6"/></svg>';
    }

    /** Маркеры меток (из renderGeoMarkers). Отсчёт до события виден всегда, название — у выбранной. */
    renderGeoMarkMarkers(map, wanted) {
        const geo = this.geo;
        const now = Date.now();
        for (const mark of this.geoMarks()) {
            const id = `m:${mark.id}`;
            wanted.add(id);
            const el = this.geoMarkerEl(id, () => {
                const node = document.createElement('div');
                node.className = 'gm-mark';
                node.setAttribute('data-geo-mark', mark.id);
                node.setAttribute('role', 'button');
                node.tabIndex = 0;
                return node;
            });
            const cd = this.geoCountdown(mark, now);
            el.classList.toggle('is-mine', mark.mine);
            el.classList.toggle('is-selected', geo.selectedMark === mark.id);
            el.classList.toggle('is-soon', !!cd?.soon);
            el.classList.toggle('is-past', !!cd?.past);
            el.classList.toggle('has-count', !!cd);
            const html = `
                <span class="gm-flag">${this.geoMarkGlyph()}</span>
                <span class="gm-mark-label"><strong>${this.esc(mark.title)}</strong>${cd ? `<span class="gm-count">${this.esc(cd.text)}</span>` : ''}</span>`;
            this.setHTMLIfChanged ? this.setHTMLIfChanged(el, html) : (el.innerHTML = html);
            el.setAttribute('aria-label', cd ? `${mark.title}, ${cd.text}` : mark.title);
            map.setMarker(id, mark.lat, mark.lon, el);
        }
    }

    /** Раздел «Метки» панели. */
    geoMarksSectionHTML() {
        const geo = this.geo;
        const marks = this.geoSortedMarks();
        const now = Date.now();
        const muted = this.geoLoadSet(GEO_MARK_MUTE_KEY);
        const me = this.myName();
        const rows = marks.map((mark) => {
            const open = geo.selectedMark === mark.id;
            const cd = this.geoCountdown(mark, now);
            const circle = mark.circleId ? this.geoCircle(mark.circleId) : null;
            const whose = mark.circleId ? `${mark.mine ? 'вы' : mark.author} · ${this.geoCircleTitle(circle)}` : 'только вы';
            const when = mark.eventAt
                ? `${mark.repeat ? this.geoRepeatLabel(mark) : this.geoEventLabel(mark.eventAt)} · ${cd.text}` : whose;
            const canDelete = mark.mine || (circle && circle.owner === me);
            const isMuted = muted.has(mark.id);
            const remind = mark.eventAt && mark.remindMin !== null
                ? (isMuted ? 'вам не напомним' : `напомним за ${this.geoSpan(mark.remindMin * 60000)}`) : '';
            const details = open ? `
                <div class="gm-mark-info">${this.esc([mark.eventAt ? whose : '', remind].filter(Boolean).join(' · ') || whose)}</div>
                <div class="gm-circle-actions">
                    ${mark.mine ? '<button class="btn-flat gm-btn" type="button" data-geo-act="mark-edit">Изменить</button>' : ''}
                    ${mark.eventAt && mark.remindMin !== null ? `<button class="btn-flat gm-btn" type="button" data-geo-act="mark-mute">${isMuted ? 'Напоминать мне' : 'Не напоминать мне'}</button>` : ''}
                    ${canDelete ? '<button class="btn-flat gm-btn is-danger" type="button" data-geo-act="mark-delete">Удалить</button>' : ''}
                </div>` : '';
            return `
                <div class="gm-circle gm-mark-row${open ? ' is-open' : ''}${cd?.soon ? ' is-soon' : ''}" data-geo-mark-row="${this.esc(mark.id)}">
                    <div class="gm-row">
                        <button class="gm-row-main" type="button" data-geo-act="mark-toggle" aria-expanded="${this.esc(String(open))}">
                            <span class="gm-row-ico gm-mark-ico${mark.mine ? ' is-mine' : ''}">${this.geoMarkGlyph()}</span>
                            <span class="gm-row-text"><strong>${this.esc(mark.title)}</strong><span>${this.esc(when)}</span></span>
                        </button>
                    </div>
                    ${details}
                </div>`;
        }).join('');
        const failed = geo.marksFailed ? `<p class="gm-note">Ещё ${geo.marksFailed} не открылись: нет ключа от автора.</p>` : '';
        const empty = !marks.length
            ? '<p class="gm-note">Место встречи, дом, событие со временем — метку видите вы или весь круг, с отсчётом до начала.</p>' : '';
        return `
            <div class="gm-section gm-marks">
                <div class="gm-section-head"><h3>Метки</h3><button class="gm-link" type="button" data-geo-act="add-mark">Поставить</button></div>
                ${rows}${empty}${failed}
            </div>`;
    }

    geoSelectMark(id, { center = false } = {}) {
        const geo = this.geoInit();
        geo.selectedMark = geo.selectedMark === id && !center ? '' : (id || '');
        const mark = geo.marks?.get(geo.selectedMark);
        if (mark && center) geo.map?.fitPoints([mark], { padding: this.geoMapInsets(), maxZoom: 16 });
        if (mark && this.isMobileLayout?.()) {
            const panel = document.getElementById('geoPanel');
            if (panel && !panel.classList.contains('is-open')) this.geoToggleSheet();
        }
        this.renderGeoView();
        if (mark) {
            const row = document.querySelector(`[data-geo-mark-row="${CSS.escape(mark.id)}"]`);
            row?.scrollIntoView?.({ block: 'nearest' });
        }
    }

    /** Режим постановки: перекрестие в центре карты, внизу «Отмена / Поставить здесь». */
    geoStartPlacing() {
        const geo = this.geoInit();
        if (!geo.map) return;
        geo.placing = true;
        geo.selectedMark = '';
        document.querySelector('#viewMap .gm-view')?.classList.add('is-placing');
        const bar = document.getElementById('geoPlaceBar');
        if (bar) bar.hidden = false;
        if (this.isMobileLayout?.()) document.getElementById('geoPanel')?.classList.remove('is-open');
        this.renderGeoView();
    }

    geoStopPlacing() {
        const geo = this.geo;
        if (!geo?.placing) return false;
        geo.placing = false;
        document.querySelector('#viewMap .gm-view')?.classList.remove('is-placing');
        const bar = document.getElementById('geoPlaceBar');
        if (bar) bar.hidden = true;
        return true;
    }

    /** Подмагничивание: ближайшая видимая точка (метка или «я») в радиусе `radiusPx` от центра карты. */
    geoMagnetTarget(map, center, radiusPx = 28) {
        if (!map?.latLonToPoint || !center) return null;
        const c = map.latLonToPoint(center.lat, center.lon);
        const pts = [...this.geoMarks(), ...(this.geo?.myPos ? [{ ...this.geo.myPos }] : [])];
        let best = null;
        let bestD = radiusPx;
        for (const p of pts) {
            if (!Number.isFinite(p?.lat) || !Number.isFinite(p?.lon)) continue;
            const q = map.latLonToPoint(p.lat, p.lon);
            const d = Math.hypot(q.x - c.x, q.y - c.y);
            if (d <= bestD) { bestD = d; best = p; }
        }
        return best ? { lat: best.lat, lon: best.lon } : null;
    }

    /** Подмагничивание человека: если точка рядом с меткой в радиусе GEO_MAGNET_M, показываем её на метке. */
    geoMagnetPoint(lat, lon, radiusM = GEO_MAGNET_M) {
        const dist = window.ZaliGeoMap?.distance;
        if (!dist) return { lat, lon };
        const here = { lat, lon };
        let best = null;
        let bestD = radiusM;
        for (const m of this.geoMarks()) {
            if (!Number.isFinite(m?.lat) || !Number.isFinite(m?.lon)) continue;
            const d = dist(here, m);
            if (d <= bestD) { bestD = d; best = m; }
        }
        return best ? { lat: best.lat, lon: best.lon } : here;
    }

    geoPlaceHere() {
        const geo = this.geo;
        const c = geo?.map?.getView?.() || geo?.map?.center;
        this.geoStopPlacing();
        if (!c) return;
        const snap = this.geoMagnetTarget(geo.map, c);
        this.openGeoMarkDialog(snap ? { lat: snap.lat, lon: snap.lon } : { lat: c.lat, lon: c.lon });
    }

    /** Отсчёт на карте и в списке идёт сам, пока экран открыт и есть события. */
    geoSyncTicker() {
        const need = this.geoViewActive?.() && this.geoMarks().some(m => m.eventAt);
        if (need && !this._geoTicker) {
            this._geoTicker = setInterval(() => {
                if (!this.geoViewActive?.()) { clearInterval(this._geoTicker); this._geoTicker = null; return; }
                this.renderGeoView();
            }, 15000);
        } else if (!need && this._geoTicker) {
            clearInterval(this._geoTicker);
            this._geoTicker = null;
        }
    }

    /** Действия меток из onGeoViewClick; true — обработано. */
    onGeoMarkAction(act, btn) {
        const id = btn.closest('[data-geo-mark-row]')?.getAttribute('data-geo-mark-row') || '';
        switch (act) {
            case 'add-mark': this.geoStartPlacing(); return true;
            case 'place-cancel': this.geoStopPlacing(); return true;
            case 'place-ok': this.geoPlaceHere(); return true;
            case 'mark-toggle': this.geoSelectMark(id, { center: this.geo?.selectedMark !== id }); return true;
            case 'mark-edit': this.openGeoMarkDialog({ markId: id }); return true;
            case 'mark-mute': this.geoToggleMarkMute(id); return true;
            case 'mark-delete': void this.geoConfirmDeleteMark(id); return true;
            default: return false;
        }
    }

    async geoConfirmDeleteMark(id) {
        const mark = this.geo?.marks?.get(id);
        if (!mark) return;
        const ok = await this.confirmAction({
            title: `Удалить метку «${mark.title}»?`,
            message: mark.circleId ? 'Она пропадёт с карты у всех участников круга.' : 'Она пропадёт со всех ваших устройств.',
            confirmLabel: 'Удалить',
        });
        if (!ok) return;
        try { await this.geoDeleteMark(id); } catch (e) { this.geoToast(e); }
    }
});
