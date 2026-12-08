// --- ZaliInterface: HTTP-конвейер: заголовки, слоты параллелизма, apiFetch. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
// Как часто проверять срок сессии, пока приложение открыто (см. ensureSessionTokenFresh).
const ZALI_SESSION_TOKEN_CHECK_MS = 15 * 60 * 1000;
ZaliMixin(ZaliInterface, class {

    /**
     * Случайный id этой установки приложения (хранилище веб-вью/браузера, один на все
     * аккаунты устройства — в отличие от `currentDeviceId`, который у каждого аккаунта свой).
     * Сервер по нему узнаёт, что новый аккаунт заведён на устройстве, где уже входил
     * приостановленный (антифрод, server/src/antifraud.rs); хранит только HMAC от него.
     * Не секрет и не идентификатор человека: очистка данных или переустановка выдаёт новый.
     */
    installId() {
        if (this._installId) return this._installId;
        const storageKey = 'zali_install_id_v1';
        const valid = value => /^ins_[A-Za-z0-9_-]{16,64}$/.test(value);
        let id = '';
        try { id = String(localStorage.getItem(storageKey) || '').trim(); } catch (e) { /* хранилище недоступно */ }
        if (!valid(id)) {
            try { id = `ins_${this.randomBase64(24).replace(/[+/=]/g, '').slice(0, 28)}`; } catch (e) { id = ''; }
            if (!valid(id)) return '';
            try { localStorage.setItem(storageKey, id); } catch (e) { /* на этой странице id всё равно один */ }
        }
        this._installId = id;
        return id;
    }

    apiHeaders(extra = {}, { includeDeviceId = false } = {}) {
        const headers = { ...extra };
        const installId = this.installId();
        if (installId && !headers['X-Zali-Install-ID']) headers['X-Zali-Install-ID'] = installId;
        if (this.S.session?.token && !headers.Authorization) {
            headers.Authorization = `Bearer ${this.S.session.token}`;
        }
        const deviceId = includeDeviceId ? this.currentDeviceId() : '';
        if (deviceId) {
            headers['X-Zali-Device-ID'] = deviceId;
            // ID устройства публичен; одобрять, отзывать, перерегистрировать его и
            // читать его конверты сервер разрешает только знающему этот секрет.
            const secret = this.currentDeviceSecret?.();
            if (secret) headers['X-Zali-Device-Secret'] = secret;
        }
        return headers;
    }

    /**
     * Ответ нативного моста в оболочке, совместимой с `fetch`.
     *
     * **Почему у ответа два тела.** Мост — это JSON-канал, по нему ходят строки.
     * Пока бинарные ответы ехали тем же полем `body`, что и текстовые, они
     * необратимо портились: на macOS `String(data:encoding:.utf8)` возвращает nil
     * на первом же байте PNG, который не является валидным UTF-8, — тело
     * приезжало ПУСТЫМ; на Android `body.string()` подставляет replacement-символы
     * — тело приезжало битым. `res.blob()` при этом честно заворачивал строку в
     * Blob, и картинка не открывалась. Так на всех нативных оболочках молча не
     * работали иконки и баннеры серверов (`loadServerAsset`) — единственное место,
     * где через мост шёл настоящий бинарь, — а `res.arrayBuffer()` вообще
     * отсутствовал, из-за чего браузерный путь скачивания архива был на нативе
     * нерабочим в принципе.
     *
     * Теперь оболочка сама решает по Content-Type: текст едет в `body`, всё
     * остальное — в `bodyBase64`. Старое поле осталось на месте, поэтому свежий
     * веб на старой оболочке ведёт себя ровно как раньше.
     */
    nativeApiResponse(payload) {
        const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
        const status = Number(data.status || 0) || 0;
        const body = String(data.body || '');
        const bodyBase64 = typeof data.bodyBase64 === 'string' ? data.bodyBase64 : '';
        const headers = data.headers && typeof data.headers === 'object' ? data.headers : {};
        const contentType = String(headers['content-type'] || headers['Content-Type'] || 'application/octet-stream');

        // Декодируется один раз и лениво: у текстовых ответов (то есть почти у всех)
        // этот путь не исполняется вовсе.
        let bytes = null;
        const asBytes = () => {
            if (bytes) return bytes;
            if (bodyBase64) {
                try {
                    const binary = atob(bodyBase64);
                    const out = new Uint8Array(binary.length);
                    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
                    bytes = out;
                } catch (e) {
                    bytes = new Uint8Array(0);
                }
            } else {
                bytes = new TextEncoder().encode(body);
            }
            return bytes;
        };
        const asText = () => (bodyBase64 ? new TextDecoder().decode(asBytes()) : body);

        return {
            ok: !!data.ok || (status >= 200 && status < 300),
            status,
            headers,
            text: async () => asText(),
            json: async () => JSON.parse(asText() || 'null'),
            arrayBuffer: async () => {
                const view = asBytes();
                return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
            },
            blob: async () => new Blob([asBytes()], { type: contentType }),
        };
    }

    async nativeApiFetch(path, { method = 'GET', headers = {}, body = null, includeDeviceId = false, timeoutMs = API_REQUEST_TIMEOUT_MS } = {}) {
        // Native owns the per-attempt timeout AND the retry, because only it can force a
        // brand-new connection (a half-open HTTP/2 connection is otherwise reused and
        // stalls again). Give the JS bridge a generous abandon timeout so it does not
        // give up before native has finished its short retries.
        const payload = await this.requestNativeAction({
            type: NativeMessageTypes.API_REQUEST,
            method,
            path,
            headers,
            body: typeof body === 'string' ? body : '',
            includeDeviceId: !!includeDeviceId,
            timeoutMs,
        }, timeoutMs + 5000);
        return this.nativeApiResponse(payload);
    }

    async _acquireApiSlot(interactive = false) {
        const MAX = 5;
        if (!this._apiWaiters) this._apiWaiters = [];
        if (!this._apiWaitersHigh) this._apiWaitersHigh = [];
        if ((this._apiInFlight || 0) < MAX) {
            this._apiInFlight = (this._apiInFlight || 0) + 1;
            return;
        }
        // Interactive (user-clicked) requests jump ahead of queued background
        // maintenance calls (contacts/users/servers refresh, key republish, cloud
        // vault backup — all fired in bursts from postAuthSetup) instead of waiting
        // behind however many of those already queued first. Without this, clicking
        // "add contact" during that startup burst could sit queued long enough to
        // look like the click did nothing, when it was really just stuck in line.
        const queue = interactive ? this._apiWaitersHigh : this._apiWaiters;
        await new Promise(resolve => queue.push(resolve));
        // The slot was handed to us by _releaseApiSlot (count already reserved).
    }

    _releaseApiSlot() {
        const next = (this._apiWaitersHigh && this._apiWaitersHigh.length)
            ? this._apiWaitersHigh.shift()
            : (this._apiWaiters && this._apiWaiters.length) ? this._apiWaiters.shift() : null;
        if (next) {
            next(); // hand the in-flight slot straight to the next waiter
        } else {
            this._apiInFlight = Math.max(0, (this._apiInFlight || 0) - 1);
        }
    }

    // Global concurrency limit. On macOS every apiFetch goes through the native
    // URLSession pool (≈6 connections/host); a burst of background requests (cloud
    // vault tickets, key republish) would exhaust it and make the NEXT request stall
    // for the full 12s timeout. Capping in-flight requests keeps the pool healthy.
    async apiFetch(path, options = {}) {
        await this._acquireApiSlot(!!options.interactive);
        let res;
        let tokenUsed = '';
        try {
            tokenUsed = String(this.S.session?.token || options.headers?.Authorization || '').replace(/^Bearer\s+/i, '').trim();
            res = await this._apiFetchImpl(path, { ...options, deferUnauthorized: !!options.allowSessionInvalidation });
        } finally {
            this._releaseApiSlot();
        }
        // 401 на живой сессии: сначала пробуем продлить токен и повторить запрос, и
        // только если продлить нельзя — сбрасываем сессию (как и раньше).
        if (res?.status === 401 && options.allowSessionInvalidation && !options.sessionRetried) {
            const refreshed = await this.refreshSessionToken(tokenUsed);
            if (refreshed?.token) {
                const headers = options.headers?.Authorization
                    ? { ...options.headers, Authorization: `Bearer ${refreshed.token}` }
                    : options.headers;
                return this.apiFetch(path, { ...options, headers, sessionRetried: true });
            }
            this.handleUnauthorizedApiResponse(res, { Authorization: `Bearer ${tokenUsed}` }, { allowSessionInvalidation: true });
        }
        return res;
    }

    /**
     * Продлевает сессию по действующему или недавно истёкшему токену (`POST /api/auth/refresh`,
     * сервер держит grace-окно 30 дней и сверяет `token_version`). Успех — новый токен
     * применяется и сохраняется (тем же путём, что и вход). Параллельные вызовы с тем же
     * токеном делят один запрос. Возвращает `{ token, username, cloudVaultSyncEnabled }` или `null`.
     */
    async refreshSessionToken(usedToken) {
        const base = String(usedToken || '').replace(/^Bearer\s+/i, '').trim();
        if (!base) return null;
        if (this._sessionRefreshInFlight && this._sessionRefreshInFlight.from === base) {
            return this._sessionRefreshInFlight.promise;
        }
        this._sessionRefreshRefusedStatus = 0;
        const run = (async () => {
            try {
                const res = await this._apiFetchImpl(this.apiRoutes.auth.refresh, {
                    method: 'POST',
                    deferUnauthorized: true,
                    timeoutMs: 12000,
                    headers: { Authorization: `Bearer ${base}` },
                });
                if (!res.ok) {
                    // Сервер ответил отказом (401 — токен вне grace или сменён): сессия мертва.
                    // Сетевой сбой и 5xx сюда не попадают как отказ — их сессия не трогает.
                    this._sessionRefreshRefusedStatus = Number(res.status || 0);
                    this.trace(`sessionRefresh refused status=${res.status}`);
                    return null;
                }
                const data = await res.json();
                const token = String(data?.token || '').trim();
                if (!token) return null;
                // Пока продлевали, пользователь мог выйти или сменить аккаунт: тогда не трогаем сессию.
                const current = String(this.S.session?.token || '');
                if (current && current !== base) return null;
                const username = String(data?.username || this.S.session?.username || '').trim();
                this._sessionRefreshedFrom = { from: base, to: token };
                this.applySession({ username, token, guest: false }, { persist: true, syncNative: true });
                this.trace(`sessionRefresh ok username=${username}`);
                return {
                    token,
                    username,
                    cloudVaultSyncEnabled: data?.cloudVaultSyncEnabled,
                };
            } catch (e) {
                this.trace(`sessionRefresh failed error=${e?.message || e}`);
                return null;
            }
        })();
        this._sessionRefreshInFlight = { from: base, promise: run };
        try {
            return await run;
        } finally {
            if (this._sessionRefreshInFlight?.promise === run) this._sessionRefreshInFlight = null;
        }
    }

    /** Токен, который в этой сессии продлили взамен `token` (или он сам). */
    followRefreshedToken(token) {
        const base = String(token || '');
        const last = this._sessionRefreshedFrom;
        return last && last.from === base ? last.to : base;
    }

    /** Осталось меньше двух дней — продлеваем заранее, пока истечения не было. Токен декодируется
     *  только для подсказки о сроке; проверку делает сервер. */
    sessionTokenNeedsRefresh(token) {
        try {
            const part = String(token || '').split('.')[1];
            if (!part) return false;
            const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
            const exp = Number(JSON.parse(json).exp || 0);
            return exp > 0 && exp * 1000 - Date.now() < 2 * 24 * 60 * 60 * 1000;
        } catch (e) {
            return false;
        }
    }

    /**
     * Продление по расписанию. Токен живёт 7 дней, а продлевали его только на старте приложения
     * (restoreSession) и на 401 у обычных REST-запросов. Клиент, который работает без перезапуска
     * (Windows в трее, WebView), через неделю держал мёртвый токен: `/ws` и голосовой сокет
     * получали 401 и переподключались вечно, экрана входа не было (журнал сервера, 2026-12-05).
     * Здесь: проверка раз в ZALI_SESSION_TOKEN_CHECK_MS и принудительная — когда сокет оборван.
     * Сеть — только если срок близок (или `force`). Отказ сервера 401 — сессия недействительна,
     * человек уходит на экран входа; сетевой сбой и 5xx сессию не трогают.
     */
    startSessionTokenWatch() {
        if (this._sessionTokenWatchTimer) return;
        this._sessionTokenWatchTimer = setInterval(() => {
            void this.ensureSessionTokenFresh('timer');
        }, ZALI_SESSION_TOKEN_CHECK_MS);
    }

    async ensureSessionTokenFresh(reason = 'timer', { force = false } = {}) {
        const token = String(this.S.session?.token || '').replace(/^Bearer\s+/i, '').trim();
        if (!token || this.S.session?.guest || this.sessionBootstrapInProgress) return;
        if (!force && !this.sessionTokenNeedsRefresh(token)) return;
        // Принудительная проверка — не чаще раза в минуту: обрыв сокета длится минутами, а не секунду.
        const now = Date.now();
        if (force) {
            if (this._sessionForcedCheckAt && now - this._sessionForcedCheckAt < 60000) return;
            this._sessionForcedCheckAt = now;
        }
        const refreshed = await this.refreshSessionToken(token);
        if (refreshed) {
            this.trace(`sessionTokenFresh renewed reason=${reason}`);
            return;
        }
        if (this._sessionRefreshRefusedStatus === 401 && String(this.S.session?.token || '') === token) {
            this.trace(`sessionTokenFresh refused status=401 reason=${reason}: сессия недействительна`);
            this.handleUnauthorizedApiResponse({ status: 401 }, { Authorization: `Bearer ${token}` }, { allowSessionInvalidation: true });
        }
    }

    // Одна строка на запрос — по ответу, а не две (начало + ответ). Успешный быстрый
    // ответ — не чаще раза в минуту на метод+путь, со счётом пропущенных: опрос комнаты
    // (`/voice` раз в 5 с) и списков давал тысячи строк в час и вытеснял из кольца отчёта
    // всё полезное. Ошибки и медленные (> 1 с) — всегда, как в журнале доступа сервера.
    traceApiResponse(kind, method, path, requestId, res, startedAt) {
        const ms = Math.round(this.nowMs() - startedAt);
        const line = `apiFetch ${kind} method=${method} path=${path} request_id=${requestId} status=${res.status} ok=${res.ok} ms=${ms}`;
        if (!res.ok || ms >= 1000) {
            this.trace(line);
            return;
        }
        const skipped = this.logEvery(`api:${method} ${String(path).split('?')[0]}`, 60000);
        if (skipped === null) return;
        this.trace(skipped ? `${line} (+${skipped} таких за минуту)` : line);
    }

    async _apiFetchImpl(path, options = {}) {
        const method = String(options?.method || 'GET').toUpperCase();
        const requestId = this.newRequestId();
        const startedAt = this.nowMs();
        const {
            includeDeviceId = false,
            allowSessionInvalidation = false,
            deferUnauthorized = false,
            sessionRetried = false,
            timeoutMs = 0,
            interactive = false,
            headers: optionHeaders,
            ...fetchOptions
        } = options || {};
        const headers = this.apiHeaders(
            { 'X-Request-ID': requestId, ...(optionHeaders || {}) },
            { includeDeviceId: !!includeDeviceId },
        );
        if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
            headers['Content-Type'] = 'application/json';
        }
        if (this.nativeSupports('apiRequest') && !(options.body instanceof FormData)) {
            const res = await this.nativeApiFetch(path, {
                method,
                headers,
                body: options.body,
                includeDeviceId,
                timeoutMs: timeoutMs || API_REQUEST_TIMEOUT_MS,
            });
            this.traceApiResponse('native response', method, path, requestId, res, startedAt);
            if (!res.ok) this.noteFailedRequest({ method, path, status: res.status, requestId });
            if (!deferUnauthorized) this.handleUnauthorizedApiResponse(res, headers, { allowSessionInvalidation });
            return res;
        }
        // The native path has always bounded itself (nativeApiFetch above falls back to
        // API_REQUEST_TIMEOUT_MS); the browser path only had a timeout when a caller
        // remembered to ask for one, and almost none did. `fetch` has no timeout of its
        // own, so one stalled request sat in an apiFetch concurrency slot until the
        // browser gave up minutes later — including the deliberately-prioritised
        // envelope sync, which is the one call that can repair a wrong key.
        //
        // Bulk transfers get their own, much larger budget rather than the request
        // default: a multi-megabyte attachment legitimately outlives it, and cutting
        // those off would trade a rare stall for a routine failure. Uploads are
        // detected here by their multipart body; DOWNLOADS cannot be detected from the
        // request, so the handful of call sites that pull binary (message archives,
        // avatars, server assets) pass TRANSFER_REQUEST_TIMEOUT_MS explicitly.
        //
        // An explicit `timeoutMs` from the caller always wins; anything falsy means
        // "use the default for this kind of request", which is what every existing
        // call site was silently getting as "none at all".
        const isMultipartBody = typeof FormData !== 'undefined' && options.body instanceof FormData;
        const effectiveTimeoutMs = timeoutMs > 0
            ? timeoutMs
            : (isMultipartBody ? TRANSFER_REQUEST_TIMEOUT_MS : API_REQUEST_TIMEOUT_MS);
        let timeoutId = null;
        let abortController = null;
        let abortForwarder = null;
        const originalSignal = fetchOptions.signal;
        if (effectiveTimeoutMs > 0 && typeof AbortController !== 'undefined') {
            abortController = new AbortController();
            fetchOptions.signal = abortController.signal;
            timeoutId = setTimeout(() => abortController.abort(), effectiveTimeoutMs);
            if (originalSignal) {
                if (originalSignal.aborted) {
                    abortController.abort();
                } else {
                    abortForwarder = () => abortController.abort();
                    originalSignal.addEventListener('abort', abortForwarder, { once: true });
                }
            }
        }
        try {
            const res = await fetch(this.apiUrl(path), {
                ...fetchOptions,
                headers,
            });
            this.traceApiResponse('response', method, path, requestId, res, startedAt);
            if (!res.ok) this.noteFailedRequest({ method, path, status: res.status, requestId });
            if (!deferUnauthorized) this.handleUnauthorizedApiResponse(res, headers, { allowSessionInvalidation });
            return res;
        } catch (error) {
            this.trace(`apiFetch transport_error method=${method} path=${path} request_id=${requestId} err=${error?.message || error}`);
            this.noteFailedRequest({ method, path, requestId, error: error?.name === 'AbortError' ? 'timeout' : String(error?.message || error).slice(0, 80) });
            throw error;
        } finally {
            if (timeoutId) clearTimeout(timeoutId);
            if (originalSignal && abortForwarder) {
                originalSignal.removeEventListener('abort', abortForwarder);
            }
        }
    }

    handleUnauthorizedApiResponse(res, headers = {}, { allowSessionInvalidation = false } = {}) {
        const status = Number(res?.status || 0);
        if (status === 403) {
            this.trace('apiFetch forbidden status=403 keep_session=true');
            return;
        }
        if (status !== 401) return;
        if (!allowSessionInvalidation) {
            this.trace('apiFetch unauthorized status=401 keep_session=true');
            return;
        }
        const currentToken = String(this.S.session?.token || '').trim();
        const headerToken = String(headers?.Authorization || '').replace(/^Bearer\s+/i, '').trim();
        if (!currentToken || headerToken !== currentToken || this.sessionBootstrapInProgress) return;
        if (this.sessionInvalidationInProgress) return;
        this.sessionInvalidationInProgress = true;
        this.forgetRecentAccountEntry(this.S.session?.username, currentToken);
        this.clearStoredSession();
        this.S.auth.dismissed = false;
        this.S.auth.error = 'Сессия истекла. Войдите заново.';
        this.applySession({ username: '', token: null, guest: true }, {
            persist: false,
            syncNative: true,
            connectVoiceSocket: false,
        });
        this.addLogEntry({
            type: 'WARN',
            msg: 'Сессия истекла или токен стал недействительным. Выполните вход заново.',
            ts: new Date().toLocaleTimeString()
        });
        setTimeout(() => {
            this.sessionInvalidationInProgress = false;
        }, 1000);
    }
});
