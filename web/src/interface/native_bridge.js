// --- ZaliInterface: Мост к нативной оболочке: доступность, IPC, разрешения, трассировка. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
// Окно переписки (LOAD_OLDER_HISTORY / REFRESH_HISTORY): старт, пределы и пороги «успевает».
const HISTORY_WINDOW_START = 40;
const HISTORY_WINDOW_MIN = 10;
const HISTORY_WINDOW_MAX = 120;
const HISTORY_FAST_MS = 200;
const HISTORY_SLOW_MS = 600;
// Окно догрузки после обрыва сокета (и на старте) — потолок, который принимают все три
// оболочки (10…200). Догрузка отдаёт N САМЫХ НОВЫХ строк: если за сон/обрыв в переписку
// пришло больше адаптивного окна (оно сжимается до 10), середина выпадала до перезагрузки
// страницы — ни в ленте, ни уведомлением. Дорого это не стоит: шелл отдаёт только новое
// (дельта historyPage), остальные строки — метаданные из ответа сервера.
const HISTORY_CATCHUP_LIMIT = 200;

ZaliMixin(ZaliInterface, class {

    nativeBridge() {
        return window.__ZALI_NATIVE || null;
    }

    hasNativeBridge() {
        return !!this.nativeBridge()?.available;
    }

    nativeSupports(capability) {
        return !!this.nativeBridge()?.supports?.[capability];
    }

    // Native shells (macOS WKWebView, Windows WebView2) either silently swallow
    // target="_blank" navigation or try to load it inside the app's own webview
    // — there is no separate "browser" for it to land in. Routes the click
    // through the native bridge instead, which hands it to the OS's configured
    // default browser (NSWorkspace.shared.open / ShellExecuteW). Returns false
    // (and does nothing) in plain-browser/PWA mode, where target="_blank"
    // already does the right thing on its own.
    openExternalLink(url) {
        const href = String(url || '').trim();
        if (!/^https?:\/\//i.test(href)) return false;
        if (!this.nativeSupports('openExternalUrl')) return false;
        return this.postNativeMessage({ type: NativeMessageTypes.OPEN_EXTERNAL_URL, url: href });
    }

    isStandalonePwa() {
        return window.matchMedia?.('(display-mode: standalone)')?.matches
            || window.navigator?.standalone === true;
    }

    isIosSafariBrowserTab() {
        if (this.hasNativeBridge() || this.isStandalonePwa()) return false;
        const ua = window.navigator?.userAgent || '';
        const isIos = /iphone|ipad|ipod/i.test(ua)
            || (ua.includes('Macintosh') && navigator.maxTouchPoints > 1);
        const isSafari = /safari/i.test(ua) && !/crios|fxios|edgios|opios/i.test(ua);
        return isIos && isSafari;
    }

    urlBase64ToUint8Array(base64) {
        const padding = '='.repeat((4 - (base64.length % 4)) % 4);
        const base64Safe = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
        const raw = atob(base64Safe);
        const output = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
        return output;
    }

    // Asks for OS notification permission. Deliberately separate from (and ahead of)
    // the Web Push subscription: showBrowserNotification() needs only this permission,
    // so gating it behind a configured VAPID keypair left a server without
    // VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY with no browser notifications whatsoever —
    // not even the local ones that work fine with no push service involved.
    async ensureNotificationPermission() {
        if (this.hasNativeBridge()) return false;
        if (typeof Notification === 'undefined') return false;
        try {
            if (Notification.permission === 'default') {
                await Notification.requestPermission();
            }
        } catch (e) {
            this.trace(`ensureNotificationPermission failed: ${e?.message || e}`);
        }
        return Notification.permission === 'granted';
    }

    async subscribeWebPush() {
        if (this.hasNativeBridge()) return;
        if (!('serviceWorker' in navigator)) return;
        if (!this.S.session?.token) return;
        this.installWebPushClickRouting();
        const granted = await this.ensureNotificationPermission();
        if (!('PushManager' in window)) return;
        if (!granted) return;
        try {
            const keyRes = await fetch(this.apiUrl('/api/push/vapid-public-key'));
            if (!keyRes.ok) return;
            const { publicKey } = await keyRes.json();
            if (!publicKey) return;

            const registration = await navigator.serviceWorker.ready;
            let subscription = await registration.pushManager.getSubscription();
            if (!subscription) {
                subscription = await registration.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: this.urlBase64ToUint8Array(publicKey),
                });
            }
            // Устройство подписки — чтобы сервер не слал пуш туда, где сейчас смотрят в
            // приложение (server/src/push.rs::push_suppressed_for). Без него подписка живёт
            // по старому правилу «есть ли у пользователя хоть один сокет». currentDeviceId()
            // не бывает пустым: loadDeviceIdentity() сама заводит идентичность с deviceId.
            // ensureDeviceCryptoIdentity() здесь звать нельзя — параллельно с
            // bootstrapDeviceTrust она сгенерировала бы второй ключ устройства.
            await this.apiFetch('/api/push/subscribe', {
                method: 'POST',
                includeDeviceId: true,
                body: JSON.stringify({ ...subscription.toJSON(), deviceId: this.currentDeviceId() }),
            });
            this.trace('subscribeWebPush ok');
        } catch (e) {
            this.trace(`subscribeWebPush failed: ${e?.message || e}`);
        }
    }

    initA2hsBanner() {
        if (!this.isIosSafariBrowserTab()) return;
        if (localStorage.getItem('zali_a2hs_dismissed') === '1') return;
        const banner = document.getElementById('a2hsBanner');
        const text = document.getElementById('a2hsBannerText');
        const closeBtn = document.getElementById('a2hsBannerClose');
        if (!banner || !text || !closeBtn) return;
        text.innerHTML = 'Установите <b>ZaliMessenger</b> на экран «Домой»: нажмите <b>Поделиться</b>&nbsp;↑ внизу экрана, затем «На экран «Домой»».';
        banner.classList.add('visible');
        closeBtn.addEventListener('click', () => {
            banner.classList.remove('visible');
            localStorage.setItem('zali_a2hs_dismissed', '1');
        });
    }

    setKey(key) {
        if (this.bus?.send) {
            return this.bus.send('zali_styler:set_key', key);
        }
        return false;
    }

    isWindowsNativeAuth() {
        const transport = this.nativeBridge()?.transport;
        return transport === 'ipc' || transport === 'webview2';
    }

    hasNativeAvatarBridge() {
        // 'android' входит сюда наравне с остальными, и это не расширение
        // возможностей, а починка: Android объявляет avatarFetch и обрабатывает
        // UPLOAD_AVATAR_REQUEST / DELETE_AVATAR_REQUEST у себя в мосте — просто эта
        // проверка его не пускала, и обработчики никогда не вызывались. Загрузка
        // уходила в браузерный фолбэк с FormData, то есть мимо моста, из
        // `file://`-документа с `Origin: null`, который сервер отвергает по CORS.
        // Итог: поставить или снять аватар с телефона было нельзя вообще.
        const transport = this.nativeBridge()?.transport;
        return transport === 'ipc' || transport === 'webview2' || transport === 'webkit' || transport === 'android';
    }

    startEnergyAwareMaintenance() {
        if (!this.energyMaintenanceBound) {
            this.energyMaintenanceBound = true;
            const onVisibilityChange = () => {
                if (document.hidden) {
                    this._hiddenSince = Date.now();
                    this.stopVoiceMeterLoop();
                    // Счётчики обращений копятся в памяти и уходят на диск по
                    // таймеру (см. interface/cache.js). Уход в фон — последний
                    // момент, когда таймер ещё точно сработает: дальше его
                    // душит браузер, а на мобильных вкладку могут и выгрузить,
                    // и тогда кеш забудет, чем пользовались весь сеанс.
                    void this.flushCacheStats();
                    return;
                }
                // Окно снова перед пользователем: открытый чат мог накопить счётчик,
                // пока окно было в фоне (см. isAppAttended).
                this.clearAttendedConversationUnread();
                this.refreshVisibleAvatars();
                // Сокет жив, и чат перечитывали только что — возврат на вкладку ничего
                // нового не принесёт (два visibilitychange подряд при старте — обычное дело).
                this.syncActiveConversation({ force: !this.nativeSupports('sendMessage'), recentMs: this.S.wsOn ? 10000 : 0 });
                // Фоновые переписки догоняются только по сокету, а сокет в скрытой вкладке
                // душится, и сообщения, пришедшие за время фона, в них не попадают до клика.
                // Вернулись после минуты и больше — один проход по контактам и каналам
                // (runReconnectCatchUpSweep сам троттлит его на 20 с). Короткие отлучки — без него.
                // Только браузер: в оболочке WS живёт в нативном слое, пропущенное за обрыв
                // подтягивает реконнект (state_sync), а проход по всем переписям при каждом
                // возврате в окно — это полная догрузка сотни чатов без нужды.
                if (this._hiddenSince && Date.now() - this._hiddenSince >= 60000 && !this.nativeSupports('sendMessage')) {
                    this.runReconnectCatchUpSweep?.();
                }
                this._hiddenSince = 0;
                if (this.voice.roomId || this.voice.localStream || this.voice.peerConnections.size > 0) {
                    this.ensureVoiceMeterLoop();
                }
                // Timers were throttled while hidden, so the browser socket's own ping
                // is overdue and a link that died meanwhile hasn't been noticed yet.
                // Probe now (with a short verdict) instead of waiting out the next tick
                // — not only in a call: in the PWA this socket also carries messages.
                this.kickBrowserVoiceSocket('visible');
            };
            document.addEventListener('visibilitychange', onVisibilityChange);
            window.addEventListener('focus', onVisibilityChange);
            // Сеть вернулась: не ждать бэкоффа реконнекта и тика сторожа.
            window.addEventListener('online', () => this.kickBrowserVoiceSocket('online'));
            // Debounced message-cache saves must land before the page goes away.
            window.addEventListener('pagehide', () => { this.flushLogStats(); this.flushTrace(); this.flushPendingMessageCacheSave(); void this.flushCacheStats(); });
            window.addEventListener('beforeunload', () => { this.flushLogStats(); this.flushTrace(); this.flushPendingMessageCacheSave(); void this.flushCacheStats(); });
            this.startMainThreadWatch();
            window.addEventListener('error', () => this.flushTrace());
        }

        this.scheduleAvatarRefreshPolling();
        this.scheduleConversationSyncPolling();
        this.installDiagnosticAutoReports();
    }

    scheduleAvatarRefreshPolling() {
        if (this.avatarRefreshTimer) {
            clearTimeout(this.avatarRefreshTimer);
            this.avatarRefreshTimer = null;
        }

        const delay = document.hidden ? 60 * 60 * 1000 : 15 * 60 * 1000;
        this.avatarRefreshTimer = setTimeout(() => {
            this.avatarRefreshTimer = null;
            if (!document.hidden) {
                this.refreshVisibleAvatars();
            }
            this.scheduleAvatarRefreshPolling();
        }, delay);
    }

    scheduleConversationSyncPolling() {
        if (this.messageSyncTimer) {
            clearTimeout(this.messageSyncTimer);
            this.messageSyncTimer = null;
        }

        const hasNativeWs = this.nativeSupports('sendMessage');
        // Опрос — страховка на случай, когда реального времени нет. Пока сокет
        // браузера жив (S.wsOn — у него свой сторож полуоткрытого соединения,
        // voice_transport.js), каждое сообщение и так приходит пушем, а всё
        // пропущенное за обрыв подтягивает догонялка в setConnectionStatus.
        // Раньше браузер всё равно раз в 15 с перекачивал историю открытого чата
        // и слал POST claim ключа — 8 запросов в минуту на ничего. Сокет упал —
        // setConnectionStatus перезапускает этот таймер, и опрос снова частый.
        const delay = document.hidden || hasNativeWs
            ? 5 * 60 * 1000
            : (this.S.wsOn ? 2 * 60 * 1000 : 15 * 1000);
        this.messageSyncTimer = setTimeout(() => {
            this.messageSyncTimer = null;
            this.syncActiveConversation({ force: !document.hidden && !hasNativeWs });
            this.scheduleConversationSyncPolling();
        }, delay);
    }

    postNativeMessage(payload) {
        const bridge = this.nativeBridge();
        if (!bridge || typeof bridge.postMessage !== 'function') return false;
        if (!this.validateNativePayload(payload)) return false;
        // Дельта истории: шелл помнит, что уже отдал этой загрузке страницы, и присылает
        // только новое и изменённое (loadHistory). Идентификатор загрузки — один на
        // страницу; смена аккаунта его меняет (resetHistoryPageSession).
        if (payload && (payload.type === NativeMessageTypes.REFRESH_HISTORY
            || payload.type === NativeMessageTypes.LOAD_SERVER_HISTORY
            || payload.type === NativeMessageTypes.LOAD_OLDER_HISTORY)) {
            // Размер окна — по тому, успевает ли прогрузка (historyWindowLimit): шелл отдаёт
            // `limit` самых новых строк. Отсчёт времени — от этого запроса до отрисовки.
            // `catchUp` — догрузка после обрыва: своё окно и без замера (её время — не время
            // открытия чата, и окно открытого чата по нему не меняется).
            const { catchUp, ...rest } = payload;
            const limit = catchUp ? HISTORY_CATCHUP_LIMIT : this.historyWindowLimit();
            // По нему ответ узнаётся как «полная страница» — признак дыры (noteHistoryGap).
            if (!this._historyLimitSent) this._historyLimitSent = new Map();
            this._historyLimitSent.set(this.historyRequestKey(payload), limit);
            if (catchUp) {
                return !!bridge.postMessage({ ...rest, limit, historyPage: this.historyPageSession() });
            }
            this.noteHistoryRequest(this.historyRequestKey(payload));
            // stream: оболочка отдаёт самые новые сообщения сразу, остальное — следом (сейчас
            // умеет Android; прочие оболочки поле игнорируют). Не для догрузки старее окна.
            const stream = payload.type !== NativeMessageTypes.LOAD_OLDER_HISTORY;
            return !!bridge.postMessage({ ...rest, limit, historyPage: this.historyPageSession(), ...(stream ? { stream: true } : {}) });
        }
        return !!bridge.postMessage(payload);
    }

    /** Ключ переписки для замера: `dm:<peer>` или `channel:<server>:<channel>`. */
    historyRequestKey(payload) {
        const serverId = String(payload?.serverId || '').trim();
        const channelId = String(payload?.channelId || '').trim();
        if (serverId && channelId) return `channel:${serverId}:${channelId}`;
        return `dm:${String(payload?.peer || '').trim()}`;
    }

    /**
     * Размер окна переписки под скорость прогрузки. Прогрузка «успевает», если от запроса до
     * отрисовки активного чата прошло меньше HISTORY_FAST_MS — окно растёт на шаг; если дольше
     * HISTORY_SLOW_MS — окно делится пополам. Между ними — держим. Замер ведётся только по
     * активному чату: фоновая догрузка после обрыва не должна сжимать окно открытого.
     */
    historyWindowLimit() {
        return this._historyWindowLimit || HISTORY_WINDOW_START;
    }

    noteHistoryRequest(key) {
        if (!this._historyRequestAt) this._historyRequestAt = new Map();
        this._historyRequestAt.set(key, performance.now());
    }

    /** История личной переписки запрошена у оболочки и ещё не пришла (не дольше 10 с). */
    isDmHistoryPending(peer) {
        const startedAt = this._historyRequestAt?.get(`dm:${String(peer || '').trim()}`);
        return startedAt != null && performance.now() - startedAt < 10000;
    }

    settleHistoryRequest(key) {
        const startedAt = this._historyRequestAt?.get(key);
        if (startedAt == null) return;
        this._historyRequestAt.delete(key);
        // Пока история была в пути, пустая лента показывала спокойную заглушку «загрузка»
        // (message_list.js). Пришло пустое — перерисовать, чтобы встало «Нет сообщений».
        if (key === `dm:${String(this.S.current || '')}` && !(this.getCurrentMessages?.() || []).length) {
            this.scheduleRenderMessages?.();
        }
        const active = this.S.navMode === 'servers'
            ? `channel:${String(this.S.activeServer || '')}:${String(this.S.activeChannel || '')}`
            : `dm:${String(this.S.current || '')}`;
        if (key !== active) return;
        this.adaptHistoryWindow(performance.now() - startedAt);
    }

    adaptHistoryWindow(ms) {
        const current = this.historyWindowLimit();
        let next = current;
        if (ms > HISTORY_SLOW_MS) next = Math.max(HISTORY_WINDOW_MIN, Math.floor(current / 2));
        else if (ms < HISTORY_FAST_MS) next = Math.min(HISTORY_WINDOW_MAX, current + 10);
        if (next === current) return;
        this._historyWindowLimit = next;
        this.trace(`historyWindow ${current}->${next} ms=${Math.round(ms)}`);
    }

    historyPageSession() {
        if (!this._historyPageSession) {
            this._historyPageSession = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        }
        return this._historyPageSession;
    }

    // Новая переписка на той же странице (смена аккаунта): шелл не должен считать уже
    // отданное этому аккаунту. Следующий запрос истории пойдёт с новым идентификатором.
    resetHistoryPageSession() {
        this._historyPageSession = '';
    }

    validateNativePayload(payload) {
        if (!payload || typeof payload !== 'object') {
            console.error('[bridge] Invalid native payload:', payload);
            return false;
        }

        const type = String(payload.type || '').trim();
        if (!type) {
            console.error('[bridge] Native payload missing type:', payload);
            return false;
        }

        if (!this.bridgeProtocol) {
            return true;
        }

        const schema = this.bridgeProtocol?.messages?.[type];
        if (!schema) {
            console.error('[bridge] Unknown native message type:', type);
            return false;
        }

        const fields = Array.isArray(schema.fields) ? schema.fields : [];
        if (fields.length > 0 && typeof console !== 'undefined' && console.warn) {
            // `optional` — поля, которые бывают не у каждой операции сообщения
            // (ADDON_REQUEST: у store.list нет addonId/path/meta).
            const optional = Array.isArray(schema.optional) ? schema.optional : [];
            const missing = fields.filter((field) => !(field in payload) && !optional.includes(field));
            if (missing.length > 0) {
                console.warn('[bridge] Missing fields for', type, ':', missing);
            }
        }

        return true;
    }

    // Трасса: одна строка = уровень, категория, текст. Категорию даёт первое слово
    // строки (имя функции/события) — сотни вызовов trace() не переписывались, — уровень
    // WARN — слова о сбое. Шеллы раскладывают по уровню (WARN/ERROR — ещё и в файл
    // ошибок: zali-errors.log на macOS, zali-win-errors.log на Windows), по категории
    // фильтрует `diag_reports.py show --cat`.
    //
    // Every console.log is mirrored to zali-debug.log through the native bridge on
    // the macOS/iOS shells, so each trace used to cost a synchronous IPC hop. The
    // hot paths (history batches, per-message decrypt, key resolution) emit these in
    // bursts, which showed up as stutter. Coalesce a frame's worth of traces into one
    // console call per level — same lines, same order, one hop.
    traceCategory(message) {
        const head = String(message).slice(0, 48);
        // Сводки и замеры несут свою категорию явно: `stats cache …`, `perf slow …`.
        const own = /^(?:stats|perf|codec) ?(\w*)/.exec(head);
        if (own) {
            if (head.startsWith('perf')) return 'perf';
            if (head.startsWith('codec')) return 'voice';
            if (['cache', 'keys', 'net', 'voice', 'msg', 'perf', 'app'].includes(own[1])) return own[1];
        }
        if (/^(voice|sfu|call|ice|rtc|screen|mic|camera|ring|media)/i.test(head)) return 'voice';
        if (/(key|envelope|vault|crypto|pq|decrypt|encrypt|identity|pin)/i.test(head.split(' ')[0])) return 'keys';
        if (/(update|release|install)/i.test(head.split(' ')[0])) return 'update';
        if (/^(apiFetch|ws|socket|reconnect|request|fetch|network|bridge|native|heartbeat|online|offline)/i.test(head)) return 'net';
        if (/(message|history|outbox|send|receive|chat|sync|attachment|upload|download|unread|read)/i.test(head.split(' ')[0])) return 'msg';
        return 'app';
    }

    traceLevel(message) {
        if (/^perf stall /.test(String(message))) return 'WARN';
        return /\b(fail(ed|ure|s)?|error|refused|reject(ed)?|giveUp|timeout|timed[ _-]?out|denied|mismatch|abort(ed)?|crash(ed)?)\b|=(fail|error)/i
            .test(String(message)) ? 'WARN' : 'INFO';
    }

    /**
     * Счётчик для минутной сводки: `countStat('cache.avatar_hit')`. Ключ — `<категория>.<имя>`;
     * раз в минуту (и при уходе со страницы) ненулевые счётчики уходят одной строкой на
     * категорию: `stats cache avatar_hit=41 avatar_miss=3 put=3 put_kb=212`. Так видно
     * промахи кеша, версии конвертов и сбои расшифровки, не засоряя журнал строкой на
     * каждое событие. Таймер — только пока есть что сбрасывать: без событий ничего не тикает.
     */
    countStat(key, n = 1) {
        const map = this._logStats || (this._logStats = new Map());
        map.set(key, (map.get(key) || 0) + n);
        this.scheduleLogStatsFlush();
    }

    /** Длительность в минутную сводку: `perf.<name>` → n, среднее и максимум. */
    noteDuration(name, ms) {
        const map = this._logDurations || (this._logDurations = new Map());
        const d = map.get(name) || { n: 0, sum: 0, max: 0 };
        d.n += 1;
        d.sum += ms;
        if (ms > d.max) d.max = ms;
        map.set(name, d);
        this.scheduleLogStatsFlush();
    }

    /**
     * Замер операции: в сводку — всегда, отдельной строкой — если дольше slowMs
     * (`perf slow render ms=180 rows=400`). Возвращает длительность.
     */
    perfMeasure(name, startedAt, { slowMs = 100, details = '' } = {}) {
        const ms = Math.round(this.nowMs() - startedAt);
        this.noteDuration(name, ms);
        if (ms >= slowMs) this.trace(`perf slow ${name} ms=${ms}${details ? ` ${details}` : ''}`);
        return ms;
    }

    scheduleLogStatsFlush() {
        if (this._logStatsTimer) return;
        this._logStatsTimer = setTimeout(() => {
            this._logStatsTimer = 0;
            this.flushLogStats();
        }, 60000);
    }

    flushLogStats() {
        if (this._logStatsTimer) {
            clearTimeout(this._logStatsTimer);
            this._logStatsTimer = 0;
        }
        const groups = new Map();
        for (const [key, value] of this._logStats || []) {
            const dot = key.indexOf('.');
            const cat = dot > 0 ? key.slice(0, dot) : 'app';
            if (!groups.has(cat)) groups.set(cat, []);
            groups.get(cat).push(`${dot > 0 ? key.slice(dot + 1) : key}=${Math.round(value)}`);
        }
        for (const [name, d] of this._logDurations || []) {
            if (!groups.has('perf')) groups.set('perf', []);
            groups.get('perf').push(`${name}=${d.n}x avg${Math.round(d.sum / d.n)}/max${Math.round(d.max)}ms`);
        }
        this._logStats = new Map();
        this._logDurations = new Map();
        // Кольцо отчёта режет строку (ZALI_DIAG_LINE_MAX) — длинную сводку делим на
        // строки до ~300 символов, а не теряем её хвост.
        for (const [cat, parts] of groups) {
            let line = '';
            for (const part of parts) {
                if (line && line.length + part.length > 300) {
                    this.trace(`stats ${cat} ${line}`);
                    line = '';
                }
                line = line ? `${line} ${part}` : part;
            }
            if (line) this.trace(`stats ${cat} ${line}`);
        }
    }

    /**
     * Зависания главного потока — то, что пользователь видит как «подлагивает».
     * Где есть PerformanceObserver('longtask') (Chromium, WebView2, Android) — по нему;
     * в WebKit его нет, там — по опозданию таймера раз в 2 с. Скрытая страница не в
     * счёт: таймеры там душит сама система. Каждое зависание — в сводку `perf`,
     * от 1 с — отдельной строкой WARN (не чаще раза в минуту).
     */
    startMainThreadWatch() {
        if (this._mainThreadWatch) return;
        const note = (ms, how) => {
            this.noteDuration(`stall_${how}`, ms);
            if (ms < 1000) return;
            const skipped = this.logEvery('perf:stall', 60000);
            if (skipped !== null) this.trace(`perf stall ms=${Math.round(ms)} via=${how} view=${this.S?.navMode || ''}${skipped ? ` (+${skipped} за минуту)` : ''}`);
        };
        try {
            if (typeof PerformanceObserver === 'function'
                && (PerformanceObserver.supportedEntryTypes || []).includes('longtask')) {
                const observer = new PerformanceObserver((list) => {
                    for (const entry of list.getEntries()) if (entry.duration >= 200) note(entry.duration, 'longtask');
                });
                observer.observe({ type: 'longtask' });
                this._mainThreadWatch = { observer };
                return;
            }
        } catch (e) { /* нет наблюдателя — следим таймером */ }
        if (typeof setInterval !== 'function') return;
        const STEP = 2000;
        let last = this.nowMs();
        const timer = setInterval(() => {
            const now = this.nowMs();
            const late = now - last - STEP;
            last = now;
            if (late >= 200 && !(typeof document !== 'undefined' && document.hidden)) note(late, 'timer');
        }, STEP);
        this._mainThreadWatch = { timer };
    }

    /**
     * Приглушение периодических строк (опрос, статистика звонка): `null` — промолчать,
     * число — писать, и это сколько таких же было пропущено с прошлой записи.
     */
    logEvery(key, windowMs) {
        const map = this._logEvery || (this._logEvery = new Map());
        const now = this.nowMs();
        const seen = map.get(key);
        if (seen && now - seen.at < windowMs) {
            seen.skipped += 1;
            return null;
        }
        if (map.size > 2000) map.clear();
        map.set(key, { at: now, skipped: 0 });
        return seen ? seen.skipped : 0;
    }

    trace(message) {
        const text = String(message);
        // Та же строка подряд (опрос, повтор сбоя) — не каждая: счётчик и одна сводка,
        // когда придёт другая строка. Раньше один протухший запрос раз в 2 с давал
        // сотни одинаковых строк и вытеснял из кольца отчёта всё остальное.
        const now = this.nowMs();
        const last = this._traceLast;
        if (last && last.text === text && now - last.at < 60000) {
            last.count += 1;
            return;
        }
        if (last?.count) this.emitTrace(`${last.text} (повтор ×${last.count})`);
        this._traceLast = { text, count: 0, at: now };
        this.emitTrace(text);
    }

    emitTrace(text) {
        const cat = this.traceCategory(text);
        const level = this.traceLevel(text);
        // Хвост трассы — в диагностический отчёт (diagnostic_reports.js). На
        // браузере и Android это единственное место, где он вообще хранится.
        // Метка — performance.now() в мс: без Date и строки времени на каждый
        // вызов (трасса идёт пачками на горячих путях). В отчёте к ней приложен
        // performance.timeOrigin (collectDiagnosticsSnapshot).
        this.pushDiagRing('_traceRing', `${Math.round(this.nowMs())} ${level === 'WARN' ? 'W ' : ''}${cat} ${text}`);
        this._traceBuffer = this._traceBuffer || [];
        this._traceBuffer.push({ level, line: `[ZALI][${cat}] ${text}` });
        if (this._traceBuffer.length >= 64) {
            this.flushTrace();
            return;
        }
        if (this._traceFlushScheduled) return;
        this._traceFlushScheduled = true;
        const schedule = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : (cb) => setTimeout(cb, 16);
        schedule(() => {
            this._traceFlushScheduled = false;
            this.flushTrace();
        });
    }

    flushTrace() {
        const buffer = this._traceBuffer;
        if (!buffer || buffer.length === 0) return;
        this._traceBuffer = [];
        // Подряд идущие строки одного уровня — одним вызовом: console.warn для WARN,
        // чтобы шелл (и DevTools) видел уровень, а не одну сплошную простыню log.
        let i = 0;
        while (i < buffer.length) {
            const level = buffer[i].level;
            const lines = [];
            while (i < buffer.length && buffer[i].level === level) {
                const { line } = buffer[i++];
                lines.push(line);
                this.mirrorLogToNative(level, line);
            }
            try {
                (level === 'WARN' ? console.warn : console.log)(lines.join('\n'));
            } catch (e) {}
        }
    }

    // Windows-шелл (WebView2) не видит console.* — в отличие от macOS, где консоль
    // перехватывает consoleHook. Туда строки трассы, журнала и ошибки JS уходят
    // сообщением моста WEB_LOG пачкой раз в кадр; шелл пишет их в zali-win.log, а
    // WARN/ERROR — ещё и в zali-win-errors.log (apps/windows/src/main.rs).
    mirrorLogToNative(level, line) {
        if (window.__ZALI_NATIVE_PLATFORM !== 'windows') return;
        const queue = this._nativeLogQueue || (this._nativeLogQueue = []);
        queue.push({ level, text: String(line).slice(0, 4000) });
        if (queue.length > 500) queue.splice(0, queue.length - 500);
        if (this._nativeLogTimer) return;
        this._nativeLogTimer = setTimeout(() => {
            this._nativeLogTimer = null;
            const lines = this._nativeLogQueue;
            this._nativeLogQueue = [];
            if (lines?.length) this.postNativeMessage({ type: 'WEB_LOG', lines });
        }, 250);
    }

    // Per-call correlation ID for apiFetch — logged locally and sent as the
    // X-Request-ID header, which the server echoes back and tags every one of
    // its own log lines for that request with. `grep request_id=<id>` across
    // both the browser console and the server log then shows one request's
    // entire lifecycle end to end, instead of guessing which server-side log
    // line matches which client-side action.
    newRequestId() {
        return (window.crypto && window.crypto.randomUUID)
            ? window.crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }

    nowMs() {
        return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    }

    async timeStage(label, fn) {
        const t0 = this.nowMs();
        try {
            return await fn();
        } finally {
            const ms = Math.round(this.nowMs() - t0);
            // Метки этапов бывают с псевдографикой дерева («  ├ devices.register») — в ключ
            // сводки только слово.
            this.noteDuration?.(`stage_${String(label).replace(/[^\w.()-]+/g, '_').replace(/^_+|_+$/g, '')}`, ms);
            this.addLogEntry({ type: ms > 1500 ? 'WARN' : 'INFO', msg: `⏱ ${label}: ${ms} мс`, ts: new Date().toLocaleTimeString() });
        }
    }

    myName() {
        return this.S.session?.username || '';
    }
});
