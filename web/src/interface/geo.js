// --- ZaliInterface: «Карта» — данные, шифрование, своя геопозиция. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Сервер — server/src/geo.rs,
// экран — geo_view.js, движок карты — modules/geo_map.js.
//
// Сервер не знает, кто где: каждая точка шифруется на устройстве отдельно для каждого
// получателя. Ключ — тот же выводимый ключ личной переписки «я → он» (dm_keys.js), но не
// он сам: из него HKDF выводит отдельный ключ AES-GCM с меткой `zali-geo-v1`, чтобы
// шифротекст точки нельзя было выдать за сообщение и наоборот. Дополнительные данные
// AES-GCM (`zali-geo-v1|<вид>|<круг>|<от>|<кому>`) привязывают шифротекст к кругу и паре:
// сервер не может переложить точку из одного круга в другой или отдать её не тому.
//
// Шифротекст: base64url(1 байт версии | 12 байт IV | AES-GCM). Внутри точки — JSON
// `{ lat, lon, acc, at }` (at — время замера на устройстве, мс).
//
// Своя позиция: пока открыт экран карты или я делюсь хоть в одном круге. В нативной
// оболочке с возможностью `nativeGeo` точки даёт она (GEO_WATCH → window.receiveNativeGeo):
// CoreLocation на macOS, Windows.Devices.Geolocation на Windows, LocationManager на Android —
// там же, пока я делюсь, сервис переднего плана `location` держит передачу при погасшем
// экране (`background`). Иначе — navigator.geolocation.watchPosition.
// Отправка — не чаще GEO_SEND_MIN_MS и только если сдвинулся на GEO_SEND_MIN_METERS или
// прошло GEO_SEND_HEARTBEAT_MS: иначе «последняя точка» устаревала бы у стоящего на месте.

const GEO_INFO = 'zali-geo-v1';
const GEO_BLOB_VERSION = 1;
const GEO_SEND_MIN_MS = 5000;
const GEO_SEND_MIN_METERS = 15;
const GEO_SEND_HEARTBEAT_MS = 60000;
// Телефон в фоне: каждая отправка будит радиомодуль, поэтому реже и с порогом не меньше
// погрешности замера (дрожание сетевой точки — не движение).
const GEO_SEND_BG_MIN_MS = 25000;
const GEO_SEND_BG_MIN_METERS = 30;
/** Сколько ждать повторного запроса входящих ключей у одного отправителя. */
const GEO_KEY_REFRESH_MS = 60000;
const GEO_TILE_CACHE = 320;

ZaliMixin(ZaliInterface, class {

    geoInit() {
        if (this.geo) return this.geo;
        this.geo = {
            state: null,          // ответ GET /api/geo/state
            loading: null,
            people: new Map(),    // `${circle}|${user}` → { lat, lon, acc, at, recv }
            plainCache: new Map(),// шифротекст → расшифровка (повторная отрисовка без крипты)
            aesKeys: new Map(),   // ключ ЛС → CryptoKey
            keyRefreshAt: new Map(),
            myPos: null,          // { lat, lon, acc, at }
            watchId: null,
            geoError: '',
            lastSent: null,       // { lat, lon, at }
            sending: false,
            peerErrors: new Map(),// имя → причина, почему ему не зашифровать
            tiles: new Map(),     // `${z}/${x}/${y}` → blob:-адрес (LRU)
            tileFlights: new Map(),
            marks: new Map(),     // id → расшифрованная метка (geo_marks.js)
        };
        // Тяжёлая математика карты — Rust/WASM (modules/geo_core.js); поднять заранее.
        void window.ZaliGeoCore?.ready();
        // Точки от оболочки (GEO_WATCH): { type: 'position', lat, lon, acc, at } | { type: 'error', code }.
        window.receiveNativeGeo = (payload) => this.geoOnNativeGeo(payload);
        return this.geo;
    }

    // ---- Сервер ------------------------------------------------------------------------

    async geoApi(path, { method = 'GET', body = null, interactive = true } = {}) {
        const res = await this.apiFetch(path, {
            method,
            interactive,
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined,
        });
        let data = null;
        try { data = await res.json(); } catch (e) {}
        if (!res?.ok) {
            const error = new Error(data?.error || `HTTP ${res?.status}`);
            error.status = res?.status;
            throw error;
        }
        return data;
    }

    /** Перечитать состояние карты (круги, участники, последние точки мне). */
    async geoRefresh({ quiet = false } = {}) {
        const geo = this.geoInit();
        if (!this.S?.session?.token) return null;
        if (geo.loading) { geo.reloadAgain = true; return geo.loading; }
        geo.loading = (async () => {
            try {
                const state = await this.geoApi('/api/geo/state', { interactive: !quiet });
                geo.state = state;
                // Точки тех, кто перестал делиться, — вон с карты сразу.
                const live = new Set((state.positions || []).map(p => `${p.circleId}|${p.from}|${p.device || ''}`));
                for (const key of [...geo.people.keys()]) if (!live.has(key)) geo.people.delete(key);
                await Promise.all((state.positions || []).map(p => this.geoAcceptPosition(p)));
                await this.geoAcceptMarks(state.marks);
                await this.geoAcceptTracks(state.tracks);
                this.geoTrailSync();
                if ((state.marksMissingRecipients || []).length) void this.geoRepairMarks(state.marksMissingRecipients);
                this.geoSyncWatch();
                this.renderGeoView?.();
                this.renderGeoDockBadge?.();
                return state;
            } catch (e) {
                this.trace?.(`geo refresh failed: ${e?.message || e}`);
                return null;
            } finally {
                geo.loading = null;
                if (geo.reloadAgain) {
                    geo.reloadAgain = false;
                    void this.geoRefresh({ quiet: true });
                }
            }
        })();
        return geo.loading;
    }

    /** Вход и каждый реконнект (из onGameActivityConnected). */
    geoOnConnected() {
        void this.geoRefresh({ quiet: true });
    }

    /** WS-события `geo_*` (state_sync.js). */
    handleGeoRealtime(payload) {
        const type = payload?.type;
        if (type === 'geo_position') {
            void this.geoAcceptPosition(payload).then((ok) => {
                if (ok) this.renderGeoView?.({ peopleOnly: true });
            });
            return;
        }
        if (type === 'geo_changed' || type === 'geo_track') {
            clearTimeout(this._geoChangedTimer);
            // Пачка событий (уборка, вход в круг) — одно перечитывание.
            this._geoChangedTimer = setTimeout(() => void this.geoRefresh({ quiet: true }), 250);
        }
    }

    // ---- Шифрование --------------------------------------------------------------------

    geoAad(kind, circleId, from, to) {
        return new TextEncoder().encode(`${GEO_INFO}|${kind}|${circleId}|${String(from).toLowerCase()}|${String(to).toLowerCase()}`);
    }

    async geoAesKey(dmKey) {
        const geo = this.geoInit();
        const cached = geo.aesKeys.get(dmKey);
        if (cached) return cached;
        const raw = await this.hkdfBytes(this.bytesFromB64u(dmKey), GEO_INFO, 32);
        const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        geo.aesKeys.set(dmKey, key);
        return key;
    }

    /** Ключ «я → peer»; пустая строка — зашифровать нельзя (причина в geo.peerErrors). */
    async geoSendKeyFor(peer) {
        const geo = this.geoInit();
        try {
            const { key, error } = await this.resolveDerivedDmKey(peer, { reason: 'geo' });
            if (key) {
                geo.peerErrors.delete(String(peer).toLowerCase());
                return key;
            }
            geo.peerErrors.set(String(peer).toLowerCase(), error || 'no-key');
        } catch (e) {
            geo.peerErrors.set(String(peer).toLowerCase(), 'network');
        }
        return '';
    }

    async geoEncrypt(peer, kind, circleId, payload) {
        const dmKey = await this.geoSendKeyFor(peer);
        if (!dmKey) return '';
        const key = await this.geoAesKey(dmKey);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const plain = new TextEncoder().encode(JSON.stringify(payload));
        const ct = new Uint8Array(await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: this.geoAad(kind, circleId, this.myName(), peer) }, key, plain
        ));
        const out = new Uint8Array(1 + iv.length + ct.length);
        out[0] = GEO_BLOB_VERSION;
        out.set(iv, 1);
        out.set(ct, 1 + iv.length);
        return this.b64uFromBytes(out);
    }

    /** Расшифровать то, что `sender` положил мне; null — не вышло. */
    async geoDecrypt(sender, kind, circleId, blob) {
        const geo = this.geoInit();
        const cacheKey = `${kind}|${circleId}|${sender}|${blob}`;
        if (geo.plainCache.has(cacheKey)) return geo.plainCache.get(cacheKey);
        let bytes;
        try { bytes = this.bytesFromB64u(blob); } catch (e) { return null; }
        if (bytes.length < 1 + 12 + 16 || bytes[0] !== GEO_BLOB_VERSION) return null;
        const iv = bytes.slice(1, 13);
        const ct = bytes.slice(13);
        const aad = this.geoAad(kind, circleId, sender, this.myName());
        const attempt = async () => {
            const scope = this.conversationScopeKey(sender);
            for (const dmKey of this.derivedDmKeysFrom(scope, sender)) {
                try {
                    const key = await this.geoAesKey(dmKey);
                    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ct);
                    return JSON.parse(new TextDecoder().decode(plain));
                } catch (e) { /* следующий ключ */ }
            }
            return null;
        };
        let value = await attempt();
        if (!value) {
            // Ключа от него ещё нет (первая точка, новая версия ключа аккаунта) — спросить сервер.
            const who = String(sender).toLowerCase();
            const last = geo.keyRefreshAt.get(who) || 0;
            if (Date.now() - last > GEO_KEY_REFRESH_MS) {
                geo.keyRefreshAt.set(who, Date.now());
                try { await this.refreshIncomingDmKeys(sender, { reason: 'geo', force: true }); } catch (e) {}
                value = await attempt();
            }
        }
        if (value) {
            if (geo.plainCache.size > 2000) geo.plainCache.clear();
            geo.plainCache.set(cacheKey, value);
        }
        return value;
    }

    /** Точка от сервера (из состояния или WS) → geo.people. */
    async geoAcceptPosition(item) {
        const geo = this.geoInit();
        const value = await this.geoDecrypt(item.from, 'pos', item.circleId, item.blob);
        // Ключ — круг|человек|устройство: телефон и ноутбук одного человека — разные точки.
        const key = `${item.circleId}|${item.from}|${item.device || ''}`;
        if (!value || !Number.isFinite(value.lat) || !Number.isFinite(value.lon)) {
            this.trace?.(`geo: не расшифровал точку ${key}`);
            return false;
        }
        const prev = geo.people.get(key);
        if (prev && Number(prev.at) > Number(value.at)) return false;
        geo.people.set(key, {
            lat: value.lat,
            lon: value.lon,
            acc: Number(value.acc) || 0,
            at: Number(value.at) || Number(item.at) || Date.now(),
            recv: Number(item.at) || Date.now(),
            device: String(item.device || ''),
            kind: ['phone', 'laptop', 'pc'].includes(value.kind) ? value.kind : '',
        });
        return true;
    }

    /** Свой id устройства для точек (ключ на сервере). Отдельный от installId: его видят
     *  участники круга, а installId — только сервер. */
    geoDeviceId() {
        if (this._geoDeviceId) return this._geoDeviceId;
        const storageKey = 'zali_geo_device_v1';
        let id = '';
        try { id = String(localStorage.getItem(storageKey) || ''); } catch (e) {}
        if (!/^[A-Za-z0-9_-]{8,40}$/.test(id)) {
            try { id = this.randomBase64(18).replace(/[+/=]/g, '').slice(0, 20); } catch (e) { id = ''; }
            try { if (id) localStorage.setItem(storageKey, id); } catch (e) {}
        }
        this._geoDeviceId = id;
        return id;
    }

    /** Что за устройство — для значка в углу маркера: телефон, ноутбук или компьютер. */
    geoDeviceKind() {
        const platform = window.__ZALI_NATIVE_PLATFORM || '';
        if (platform === 'android' || platform === 'ios') return 'phone';
        if (platform === 'macos') return 'laptop';
        if (platform === 'windows') return 'pc';
        const ua = navigator.userAgent || '';
        if (/Android|iPhone|iPad|Mobile/i.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua))) return 'phone';
        return /Macintosh/.test(ua) ? 'laptop' : 'pc';
    }

    // ---- Круги и шаринг ----------------------------------------------------------------

    geoCircles() {
        return this.geo?.state?.circles || [];
    }

    geoCircle(id) {
        return this.geoCircles().find(c => c.id === id) || null;
    }

    geoMyShare(circle) {
        const me = String(this.myName() || '').toLowerCase();
        return (circle?.members || []).find(m => String(m.username).toLowerCase() === me)?.share || null;
    }

    /** Круги, где я действующий участник и сейчас делюсь. */
    geoSharingCircles() {
        const now = Date.now();
        return this.geoCircles().filter((c) => {
            if (c.myStatus !== 'active') return false;
            const share = this.geoMyShare(c);
            return !!share && (share.until === null || share.until === undefined || share.until > now);
        });
    }

    /** Название круга для людей: у личного — собеседник. */
    geoCircleTitle(circle) {
        if (!circle) return '';
        if (circle.kind === 'personal') {
            const me = String(this.myName() || '').toLowerCase();
            const other = (circle.members || []).find(m => String(m.username).toLowerCase() !== me);
            return other?.username || 'Личный круг';
        }
        return circle.name || 'Круг';
    }

    async geoCreateCircle({ kind, name = '', members = [] }) {
        const res = await this.geoApi('/api/geo/circles', { method: 'POST', body: { kind, name, members } });
        await this.geoRefresh();
        return res;
    }

    async geoAccept(circleId) {
        await this.geoApi(`/api/geo/circles/${encodeURIComponent(circleId)}/accept`, { method: 'POST' });
        await this.geoRefresh();
    }

    async geoLeave(circleId) {
        await this.geoApi(`/api/geo/circles/${encodeURIComponent(circleId)}/leave`, { method: 'POST' });
        for (const key of [...this.geo.people.keys()]) if (key.startsWith(`${circleId}|`)) this.geo.people.delete(key);
        await this.geoRefresh();
    }

    async geoDeleteCircle(circleId) {
        await this.geoApi(`/api/geo/circles/${encodeURIComponent(circleId)}`, { method: 'DELETE' });
        await this.geoRefresh();
    }

    async geoInvite(circleId, usernames) {
        const res = await this.geoApi(`/api/geo/circles/${encodeURIComponent(circleId)}/members`, {
            method: 'POST', body: { usernames },
        });
        await this.geoRefresh();
        return res;
    }

    async geoKick(circleId, username) {
        await this.geoApi(`/api/geo/circles/${encodeURIComponent(circleId)}/members/${encodeURIComponent(username)}`, { method: 'DELETE' });
        await this.geoRefresh();
    }

    /** Начать делиться в круге: `durationMs` — срок, `null` — пока не выключу. */
    async geoStartShare(circleId, durationMs) {
        const until = durationMs ? Date.now() + durationMs : null;
        const circle = this.geoCircle(circleId);
        const trail = !!this.geoMyShare(circle)?.trail;
        await this.geoApi(`/api/geo/circles/${encodeURIComponent(circleId)}/share`, { method: 'PUT', body: { until, trail } });
        await this.geoRefresh();
        // Первая точка — сразу, не ждать движения.
        this.geoInit().lastSent = null;
        void this.geoMaybeSend({ force: true });
    }

    async geoStopShare(circleId) {
        await this.geoApi(`/api/geo/circles/${encodeURIComponent(circleId)}/share`, { method: 'DELETE' });
        await this.geoRefresh();
    }

    // ---- Своя позиция ------------------------------------------------------------------

    /** Позицию даёт оболочка (её разрешения, её фон), а не WebView. */
    geoNativeAvailable() {
        return !!this.hasNativeBridge?.() && !!this.nativeSupports?.('nativeGeo');
    }

    geoSupported() {
        return this.geoNativeAvailable() || (typeof navigator !== 'undefined' && !!navigator.geolocation);
    }

    geoOnNativeGeo(payload) {
        if (!this.geo || !payload) return;
        if (payload.type === 'position' && Number.isFinite(payload.lat) && Number.isFinite(payload.lon)) {
            this.geoOnPosition({
                coords: { latitude: payload.lat, longitude: payload.lon, accuracy: Number(payload.acc) || 0 },
                timestamp: Number(payload.at) || Date.now(),
            });
        } else if (payload.type === 'error') {
            this.geoOnPositionError({ code: payload.code === 'denied' ? 1 : (payload.code === 'timeout' ? 3 : 2), message: String(payload.message || '') });
        }
    }

    /** Сказать оболочке, нужна ли позиция и нужна ли она за экраном (только если что-то изменилось). */
    geoSyncNativeWatch(active, background, prompt = true) {
        const geo = this.geoInit();
        const key = `${active ? 1 : 0}|${background ? 1 : 0}|${prompt ? 1 : 0}`;
        if (geo.nativeWatchKey === key) return;
        geo.nativeWatchKey = key;
        this.postNativeMessage({ type: NativeMessageTypes.GEO_WATCH, active: !!active, background: !!background, prompt: !!prompt });
    }

    /** Следить за позицией, пока она кому-то нужна: открыт экран карты или я делюсь. */
    geoSyncWatch() {
        const geo = this.geoInit();
        // Системный запрос разрешения — только из вкладки «Карта» (2026-12-19). Включённый
        // шаринг при уже выданном разрешении работает сразу; невыданное ждёт вкладки
        // (оболочкам — `prompt: false`, браузеру — проверка Permissions API).
        const viewActive = !!this.geoViewActive?.();
        const sharing = this.geoSharingCircles().length > 0;
        const need = !!this.S?.session?.token && (viewActive || sharing);
        if (this.geoNativeAvailable()) {
            this.geoSyncNativeWatch(need, need && sharing, viewActive);
        } else if (need && !viewActive && geo.webGeoGranted !== true) {
            // Браузер: без вкладки слежка только при уже выданном разрешении — иначе
            // watchPosition показал бы запрос. Ответ асинхронный, затем повтор.
            if (geo.webGeoGranted === undefined && navigator.permissions?.query) {
                geo.webGeoGranted = null;
                navigator.permissions.query({ name: 'geolocation' })
                    .then((st) => { geo.webGeoGranted = st.state === 'granted'; if (geo.webGeoGranted) this.geoSyncWatch(); })
                    .catch(() => { geo.webGeoGranted = false; });
            }
        } else if (need && geo.watchId === null && this.geoSupported()) {
            try {
                geo.watchId = navigator.geolocation.watchPosition(
                    (pos) => this.geoOnPosition(pos),
                    (err) => this.geoOnPositionError(err),
                    { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 }
                );
            } catch (e) {
                geo.watchId = null;
                geo.geoError = 'unavailable';
            }
        } else if (!need && geo.watchId !== null) {
            try { navigator.geolocation.clearWatch(geo.watchId); } catch (e) {}
            geo.watchId = null;
        }
        if (!this.geoSupported()) geo.geoError = 'unavailable';
        // Хвост срока: истёк — перечитать (сервер уже не отдаст точку, кнопка должна погаснуть).
        clearTimeout(this._geoExpiryTimer);
        const untils = this.geoSharingCircles().map(c => this.geoMyShare(c)?.until).filter(Boolean);
        if (untils.length) {
            const next = Math.min(...untils) - Date.now() + 500;
            this._geoExpiryTimer = setTimeout(() => void this.geoRefresh({ quiet: true }), Math.max(1000, Math.min(next, 2147483000)));
        }
    }

    geoOnPosition(pos) {
        const geo = this.geoInit();
        const c = pos?.coords;
        if (!c) return;
        geo.geoError = '';
        geo.myPos = { lat: c.latitude, lon: c.longitude, acc: Math.round(c.accuracy || 0), at: pos.timestamp || Date.now() };
        this.geoTrailRecord(geo.myPos);
        this.renderGeoView?.({ peopleOnly: true });
        void this.geoMaybeSend();
    }

    geoOnPositionError(err) {
        const geo = this.geoInit();
        geo.geoError = err?.code === 1 ? 'denied' : (err?.code === 3 ? 'timeout' : 'unavailable');
        this.trace?.(`geo: позиция недоступна code=${err?.code} ${err?.message || ''}`);
        this.renderGeoView?.();
    }

    /** Отправить свою точку во все круги, где делюсь (с порогами по времени и расстоянию). */
    async geoMaybeSend({ force = false } = {}) {
        const geo = this.geoInit();
        const pos = geo.myPos;
        const circles = this.geoSharingCircles();
        if (!pos || !circles.length || geo.sending) return;
        const last = geo.lastSent;
        const now = Date.now();
        if (!force && last) {
            const since = now - last.at;
            const away = !!this.isPhoneInBackground?.();
            if (since < (away ? GEO_SEND_BG_MIN_MS : GEO_SEND_MIN_MS)) return;
            const moved = window.ZaliGeoMap ? window.ZaliGeoMap.distance(last, pos) : Infinity;
            const threshold = away
                ? Math.max(GEO_SEND_BG_MIN_METERS, Math.min(pos.acc || 0, 100))
                : GEO_SEND_MIN_METERS;
            if (moved < threshold && since < GEO_SEND_HEARTBEAT_MS) return;
        }
        geo.sending = true;
        try {
            const me = String(this.myName() || '').toLowerCase();
            const payload = { lat: pos.lat, lon: pos.lon, acc: pos.acc, at: pos.at, kind: this.geoDeviceKind() };
            const items = [];
            for (const circle of circles) {
                const blobs = {};
                for (const m of circle.members || []) {
                    if (m.status !== 'active' || String(m.username).toLowerCase() === me) continue;
                    const blob = await this.geoEncrypt(m.username, 'pos', circle.id, payload);
                    if (blob) blobs[m.username] = blob;
                }
                if (Object.keys(blobs).length) items.push({ circleId: circle.id, blobs });
            }
            if (!items.length) return;
            const res = await this.geoApi('/api/geo/positions', { method: 'POST', body: { items, device: this.geoDeviceId() }, interactive: false });
            geo.lastSent = { lat: pos.lat, lon: pos.lon, at: now };
            // Шаринг погас на сервере (срок, вышли из круга) — обновить кнопки.
            if ((res?.rejected || []).length) void this.geoRefresh({ quiet: true });
        } catch (e) {
            this.trace?.(`geo: отправка точки: ${e?.message || e}`);
        } finally {
            geo.sending = false;
        }
    }

    // ---- Тайлы ---------------------------------------------------------------------------

    /**
     * Векторная подложка: MapLibre из ленивой группы бандла и способ, которым он берёт тайлы.
     *
     * Основной путь — MapLibre сам качает тайлы прямым HTTP из своего фонового потока
     * (`transformRequest` добавляет токен): разбор и запрос — вне главного потока, мимо общей
     * очереди apiFetch (5 запросов на всё приложение — тайлы ждали бы друг друга и задерживали
     * сообщения) и мимо моста оболочки (там каждый тайл ехал строкой base64 через
     * evaluateJavaScript и раскодировался циклом на главном потоке — фризы при приближении).
     * Маршруты подложки отвечают с CORS `*` (server/src/geo.rs: basemap_router), поэтому
     * так работает и со страницы оболочки.
     *
     * Если прямой запрос не прошёл (сеть оболочки его не пускает, старый сервер без CORS) —
     * запасной путь: протокол `zali-geo://` через apiFetch. Бросает, если сервер векторной
     * подложки не отдаёт вовсе: тогда карта остаётся растровой.
     */
    async geoVectorLoad() {
        const geo = this.geoInit();
        if (!geo.vectorReady) {
            geo.vectorReady = (async () => {
                geo.vectorDirect = await this.geoVectorProbeDirect();
                if (!geo.vectorDirect) {
                    // Заодно проверка, что сервер умеет векторную подложку (старый ответит 404).
                    const probe = await this.apiFetch('/api/geo/sprite/ofm.json', { interactive: false });
                    if (!probe?.ok) throw new Error(`сервер не отдаёт векторную подложку (${probe?.status})`);
                }
                // Разбор движка — одна задача на сотни миллисекунд: не под пальцем и не посреди перехода.
                await new Promise((resolve) => this.whenMobileQuiet(resolve, { limit: 4000 }));
                await window.ZaliLazy.load('maplibre');
                if (!window.maplibregl || !window.ZaliGeoStyles) throw new Error('MapLibre не загрузился');
                if (!geo.vectorDirect) {
                    window.maplibregl.addProtocol('zali-geo', async (params, abort) => {
                        const path = String(params.url).slice('zali-geo://'.length).split('/')
                            .map(part => encodeURIComponent(decodeURIComponent(part))).join('/');
                        const res = await this.apiFetch(`/api/geo/${path}`, { interactive: false, signal: abort?.signal });
                        if (!res?.ok) throw new Error(`HTTP ${res?.status}`);
                        if (params.type === 'json') return { data: await res.json() };
                        return { data: await res.arrayBuffer() };
                    });
                }
                this.trace?.(`geo: векторная подложка, ${geo.vectorDirect ? 'прямые запросы' : 'через apiFetch'}`);
            })();
            geo.vectorReady.catch(() => { geo.vectorReady = null; });
        }
        return geo.vectorReady;
    }

    /** Кто уже пользовался картой — движок разобрать заранее, в тишине. Остальным он не нужен: память. */
    geoWarmEngine() {
        let used = false;
        try { used = !!localStorage.getItem('zali_geo_view_v1'); } catch (e) {}
        if (!used || !window.ZaliLazy) return;
        this.whenMobileQuiet(() => { window.ZaliLazy.load('maplibre').catch(() => {}); }, { quiet: 2500, limit: Infinity });
    }

    geoVectorBase() {
        return this.apiUrl('/api/geo/');
    }

    geoVectorAuth() {
        const token = String(this.S.session?.token || '').trim();
        return token ? { Authorization: `Bearer ${token}` } : {};
    }

    /** Прямой запрос к подложке проходит (CORS, сеть оболочки, сервер с векторной подложкой)? */
    async geoVectorProbeDirect() {
        const base = this.geoVectorBase();
        if (!/^https?:\/\//i.test(base) || typeof fetch !== 'function') return false;
        try {
            const res = await fetch(`${base}sprite/ofm.json`, { headers: this.geoVectorAuth(), credentials: 'omit', cache: 'no-store' });
            return res.ok;
        } catch (e) {
            this.trace?.(`geo: прямой запрос к подложке не прошёл: ${e?.message || e}`);
            return false;
        }
    }

    /** Стиль с адресами под выбранный путь: прямые https-адреса или `zali-geo://`. */
    geoVectorStyleFor(style) {
        if (!style || !this.geo?.vectorDirect) return style;
        const base = this.geoVectorBase();
        return JSON.parse(JSON.stringify(style).split('zali-geo://').join(base));
    }

    /** Токен — к каждому запросу MapLibre на наш сервер (читается заново: сессия продлевается). */
    geoVectorTransformRequest(url) {
        if (!this.geo?.vectorDirect || !String(url).startsWith(this.geoVectorBase())) return { url };
        return { url, headers: this.geoVectorAuth(), credentials: 'omit' };
    }

    /** Тайл уже в памяти — его адрес сразу, без промиса (движок ставит такие тайлы мимо очереди). */
    geoPeekTile(z, x, y) {
        const geo = this.geo;
        const key = `${z}/${x}/${y}${this.geoTileSuffix()}`;
        const hit = geo?.tiles.get(key);
        if (!hit) return null;
        geo.tiles.delete(key);
        geo.tiles.set(key, hit);
        return hit;
    }

    /**
     * Плотный экран — тайлы `@2x` (512×512 в том же квадрате 256 CSS px): обычный тайл там
     * растянут вдвое и мылит подписи. Сервер без плотной подложки отвечает 404 — тогда до
     * перезапуска обычные.
     */
    geoTileSuffix() {
        if (this.geo?.denseTiles === false) return '';
        return (window.devicePixelRatio || 1) >= 1.5 ? '@2x' : '';
    }

    /** blob:-адрес тайла (через API с авторизацией, с LRU в памяти). */
    async geoLoadTile(z, x, y) {
        const geo = this.geoInit();
        const suffix = this.geoTileSuffix();
        const key = `${z}/${x}/${y}${suffix}`;
        const hit = geo.tiles.get(key);
        if (hit) {
            geo.tiles.delete(key);
            geo.tiles.set(key, hit);
            return hit;
        }
        if (geo.tileFlights.has(key)) return geo.tileFlights.get(key);
        const flight = (async () => {
            try {
                const res = await this.apiFetch(`/api/geo/tiles/${key}.png`, { interactive: false });
                // 404 — плотной подложки нет, 400 — сервер старше `@2x` и не понял адрес.
                if (suffix && (res?.status === 404 || res?.status === 400)) {
                    geo.denseTiles = false;
                    geo.tileFlights.delete(key);
                    return this.geoLoadTile(z, x, y);
                }
                if (!res?.ok) return null;
                const url = URL.createObjectURL(await res.blob());
                geo.tiles.set(key, url);
                while (geo.tiles.size > GEO_TILE_CACHE) {
                    const [oldKey, oldUrl] = geo.tiles.entries().next().value;
                    geo.tiles.delete(oldKey);
                    try { URL.revokeObjectURL(oldUrl); } catch (e) {}
                }
                return url;
            } catch (e) {
                return null;
            } finally {
                geo.tileFlights.delete(key);
            }
        })();
        geo.tileFlights.set(key, flight);
        return flight;
    }

    /** Выход из аккаунта: ничего чужого в памяти и никакой слежки за позицией. */
    geoReset() {
        const geo = this.geo;
        if (!geo) return;
        geo.themeObserver?.disconnect();
        if (geo.watchId !== null) {
            try { navigator.geolocation.clearWatch(geo.watchId); } catch (e) {}
        }
        if (geo.nativeWatchKey && geo.nativeWatchKey !== '0|0') {
            this.postNativeMessage({ type: NativeMessageTypes.GEO_WATCH, active: false, background: false });
        }
        for (const url of geo.tiles.values()) { try { URL.revokeObjectURL(url); } catch (e) {} }
        clearTimeout(this._geoExpiryTimer);
        clearTimeout(this._geoRemindTimer);
        clearInterval(this._geoTicker);
        this._geoTicker = null;
        this.geo = null;
    }
});
