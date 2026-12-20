// --- ZaliInterface: Web Push браузера/PWA — присутствие для сервера, отписка, переход из уведомления. ---
// Подписка (subscribeWebPush) и разрешение на уведомления живут в native_bridge.js.
ZaliMixin(ZaliInterface, class {

    // Сервер шлёт Web Push в подписку устройства, только если на нём сейчас не смотрят в
    // приложение (server/src/push.rs::push_suppressed_for). Узнать это ему не от кого,
    // кроме самой вкладки. Раньше правило было «ни одного живого сокета»: открытое
    // приложение на Mac или замороженная фоновая вкладка на телефоне глушили пуш на все
    // устройства пользователя.
    //
    // `attended` можно передать явно — pagehide сообщает «ухожу» до того, как сокет
    // закроется, иначе пуш о сообщении, пришедшем в эти секунды, был бы подавлен.
    reportClientPresence({ force = false, attended = null } = {}) {
        if (this.hasNativeBridge()) return;
        this.installClientPresenceReporting();
        const socket = this.voice?.socket;
        if (!socket || typeof WebSocket === 'undefined' || socket.readyState !== WebSocket.OPEN) return;
        const nextAttended = attended === null ? this.isAppAttended() : !!attended;
        const deviceId = String(this.currentDeviceId?.() || '');
        const key = `${nextAttended}:${deviceId}`;
        if (!force && this._lastReportedClientPresence === key) return;
        try {
            socket.send(JSON.stringify({ type: 'client_presence', attended: nextAttended, deviceId }));
            this._lastReportedClientPresence = key;
        } catch (e) {}
    }

    installClientPresenceReporting() {
        if (this._clientPresenceReportingInstalled) return;
        if (typeof window === 'undefined' || typeof document === 'undefined') return;
        this._clientPresenceReportingInstalled = true;
        const report = () => this.reportClientPresence();
        document.addEventListener('visibilitychange', report);
        window.addEventListener('focus', report);
        // На blur document.hasFocus() уже false — фокус ушёл до вызова обработчика.
        window.addEventListener('blur', report);
        window.addEventListener('pagehide', () => this.reportClientPresence({ force: true, attended: false }));
    }

    // Выход из аккаунта обязан снять подписку этого браузера: иначе пуши о переписке
    // ушедшего пользователя продолжали бы приходить тому, кто войдёт следующим. Заголовки
    // берутся синхронно, до первого await, — logout() сразу после этого стирает токен.
    async unsubscribeWebPush() {
        if (this.hasNativeBridge()) return;
        if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
        const headers = this.apiHeaders({ 'Content-Type': 'application/json' });
        if (!headers.Authorization) return;
        const url = this.apiUrl('/api/push/unsubscribe');
        try {
            const registration = await navigator.serviceWorker.getRegistration();
            const subscription = await registration?.pushManager?.getSubscription();
            if (!subscription) return;
            await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({ endpoint: subscription.endpoint }),
            }).catch(() => {});
            await subscription.unsubscribe().catch(() => {});
            this.trace('unsubscribeWebPush ok');
        } catch (e) {
            this.trace(`unsubscribeWebPush failed: ${e?.message || e}`);
        }
    }

    // Нативный Android получает пуши через FCM (server/src/fcm.rs), токен на сервере
    // привязан к устройству — и после выхода телефон продолжал бы получать пуши ушедшего
    // аккаунта. Заголовки берутся синхронно, до первого await: logout() следом стирает
    // токен, а apiFetch собирает свои заголовки уже после ожидания слота.
    async unregisterNativePushDevice() {
        if (!this.nativeSupports('pushDevice')) return;
        const headers = this.apiHeaders({}, { includeDeviceId: true });
        if (!headers.Authorization) return;
        try {
            await this.apiFetch('/api/push/device/unregister', { method: 'POST', headers, includeDeviceId: true });
        } catch (e) {
            this.trace(`unregisterNativePushDevice failed: ${e?.message || e}`);
        }
    }

    async consumeCallActionFromUrl(call = {}) {
        const target = { roomId: String(call?.roomId || ''), from: String(call?.from || '') };
        const nonce = String(call?.nonce || '');
        let trusted = false;
        if (/^[0-9a-f]{32}$/.test(nonce) && typeof caches !== 'undefined') {
            try {
                const cache = await caches.open('zali-call-nonce');
                const key = `/__zali_call_nonce/${nonce}`;
                const hit = await cache.match(key);
                if (hit) {
                    const issuedAt = Number(await hit.text()) || 0;
                    await cache.delete(key);
                    trusted = Date.now() - issuedAt < 60000;
                }
            } catch (e) {
                trusted = false;
            }
        }
        const action = trusted && call?.action === 'accept' ? 'accept' : 'open';
        return this.handleCallNotificationAction({ ...target, action });
    }

    // Клик по уведомлению (web/service-worker.js, notificationclick): открытой вкладке
    // приходит postMessage, новая открывается с ?open=… в адресе.
    installWebPushClickRouting() {
        if (this.hasNativeBridge() || this._webPushClickRoutingInstalled) return;
        this._webPushClickRoutingInstalled = true;
        try {
            navigator.serviceWorker?.addEventListener?.('message', (event) => {
                const data = event?.data;
                if (data && data.type === 'zali:open-conversation') {
                    void this.openConversationFromNotification(data);
                } else if (data && data.type === 'zali:call-action') {
                    void this.handleCallNotificationAction(data);
                }
            });
        } catch (e) {}
        this.shareApiBaseWithServiceWorker();
        try {
            const params = new URLSearchParams(window.location.search);
            const rawOpen = params.get('open');
            const rawCall = params.get('call');
            if (!rawOpen && !rawCall) return;
            params.delete('open');
            params.delete('call');
            const query = params.toString();
            window.history?.replaceState?.(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash || ''}`);
            // «Принять» из уведомления, когда вкладки не было (web/service-worker.js).
            // Адрес может прислать кто угодно, поэтому «принять»/«отклонить» из него —
            // только с одноразовым nonce, выданным нашим service worker; иначе просто
            // открываем чат звонящего (аудит 2026-11-18).
            if (rawCall) void this.consumeCallActionFromUrl(JSON.parse(rawCall));
            else void this.openConversationFromNotification(JSON.parse(rawOpen));
        } catch (e) {
            this.trace(`installWebPushClickRouting: bad open target: ${e?.message || e}`);
        }
    }

    // «Отклонить» в уведомлении о звонке при закрытой вкладке service worker отправляет
    // сам (POST /api/voice/call/decline), а адрес API знает только страница: он в её
    // настройках сети. Сообщаем его при каждом запуске — SW хранит у себя.
    shareApiBaseWithServiceWorker() {
        try {
            const apiBaseUrl = String(this.getApiBaseUrl?.() || '').trim();
            if (!apiBaseUrl || !navigator.serviceWorker?.ready) return;
            navigator.serviceWorker.ready
                .then(registration => registration.active?.postMessage({ type: 'zali:sw-config', apiBaseUrl }))
                .catch(() => {});
        } catch (e) {}
    }

    async openConversationFromNotification(target = {}) {
        if (!this.S.session?.token) return;
        const sender = String(target?.sender || '').trim();
        const serverId = String(target?.serverId || '').trim();
        const channelId = String(target?.channelId || '').trim();
        if (serverId && channelId) {
            // На холодном старте список серверов приходит позже сессии — ждём его, но
            // недолго: уведомление могло указывать на сервер, из которого уже вышли.
            for (let attempt = 0; attempt < 20; attempt += 1) {
                const server = (this.S.servers || []).find(item => item?.id === serverId);
                if (server && (server.channels || []).some(channel => channel?.id === channelId)) {
                    if (server.space?.kind === 'channel' && channelId === server.space.commentChannelId) {
                        this.openSpaceCommentFromNotification(server, String(target?.messageId || '').trim());
                        return;
                    }
                    this.setActiveServer(serverId);
                    this.setActiveChannel(channelId);
                    return;
                }
                await new Promise(resolve => setTimeout(resolve, 500));
            }
            return;
        }
        if (sender && sender !== this.myName()) this.switchChat(sender);
    }
});
