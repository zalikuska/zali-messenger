// --- ZaliInterface: Голосовые комнаты и транспорт сигналинга. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    voiceRoomKeyForDm(peer) {
        const me = String(this.myName() || '').trim();
        const other = String(peer || '').trim();
        const pair = [me, other].filter(Boolean).sort();
        return pair.length === 2 ? `voice:dm:${pair.join(':')}` : '';
    }

    makeDmCallRoomId(peer) {
        const base = this.voiceRoomKeyForDm(peer);
        if (!base) return '';
        const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        return `${base}:${stamp}`;
    }

    voiceRoomKeyForChannel(serverId, channelId) {
        const sid = String(serverId || '').trim();
        const cid = String(channelId || '').trim();
        return sid && cid ? `voice:channel:${sid}:${cid}` : '';
    }

    isVoiceChannel(channel = null) {
        return String(channel?.kind || '').trim().toLowerCase() === 'voice';
    }

    currentVoicePeer() {
        if (this.S.navMode === 'dm') {
            return String(this.S.current || '').trim();
        }
        return '';
    }

    shouldInitiateVoiceOffer(peer) {
        const me = String(this.myName() || '').trim();
        const other = String(peer || '').trim();
        if (!me || !other) return false;
        if (this.voice.roomType === 'dm') {
            if (this.voice.status !== 'connected') return false;
            const direction = String(this.voice.callTrack?.direction || '').trim();
            if (direction) return direction === 'outgoing';
            // callTrack is not guaranteed to still be here: recordVoiceCallHistory
            // nulls it, and a reset racing the accept drops it too. Keying the offerer
            // purely off it meant both sides could conclude "not me" and sit in a
            // connected call that nobody ever negotiates. voice.inviter is echoed to
            // both peers by the server (voice_call_accepted / voice_room_state), so it
            // still yields exactly one offerer; the name tie-break is the last resort.
            const inviter = String(this.voice.inviter || '').trim();
            if (inviter) return inviter === me;
            return this.compareVoicePeerNames(me, other) < 0;
        }
        return this.compareVoicePeerNames(me, other) < 0;
    }

    // The tie-break has to produce the SAME winner on both machines, and the two
    // machines are usually different engines. localeCompare cannot do that: with full
    // ICU 'apple' < 'Zebra' (letters first, case as a tiebreak), while an engine
    // without it falls back to code units, where 'Zebra' < 'apple' ('Z'=90 < 'a'=97).
    // Two peers disagreeing means both offer and both are impolite — each drops the
    // other's offer, no answer is ever sent, and the call is connected and silent.
    // Code-unit order is identical on every engine, which is the only property that
    // matters here; it is never shown to the user.
    compareVoicePeerNames(a, b) {
        const x = String(a || '');
        const y = String(b || '');
        if (x === y) return 0;
        return x < y ? -1 : 1;
    }

    // Deterministic per-pair role for resolving offer/offer glare. Polite means
    // "does not own the offer for this pair": on a collision this side rolls its own
    // offer back and answers the incoming one, while the offer owner keeps its offer
    // and waits to be answered.
    //
    // This MUST be the inverse of shouldInitiateVoiceOffer. Both used to return the
    // same `me.localeCompare(other) < 0`, which made the offer owner *polite*. When
    // both sides offered at once the result was that neither ever answered: the
    // impolite side dropped the incoming offer on the floor by design, and the
    // polite side — the one holding the offer the peer was waiting on — rolled it
    // back. Confirmed against the server's signal log for a dead call: two offers
    // one way, one the other, 30 ICE candidates, and zero answers in either
    // direction. ICE flows in that state, so the call looks connected while no
    // session is ever agreed and nobody hears anybody.
    isPoliteVoicePeer(peer) {
        const me = String(this.myName() || '').trim();
        const other = String(peer || '').trim();
        if (!me || !other) return false;
        if (this.voice.roomType === 'dm') {
            // Mirrors shouldInitiateVoiceOffer's ladder, negated at every rung.
            // Deliberately does NOT consult voice.status: that gates *when* to
            // offer, and folding it in here would make both sides polite during
            // setup, so a rollback could be attempted from a state that has no
            // local offer to roll back.
            const direction = String(this.voice.callTrack?.direction || '').trim();
            if (direction) return direction !== 'outgoing';
            const inviter = String(this.voice.inviter || '').trim();
            if (inviter) return inviter !== me;
            return this.compareVoicePeerNames(me, other) > 0;
        }
        return this.compareVoicePeerNames(me, other) > 0;
    }

    voiceEventPayload(payload = {}) {
        // vid lets the receiver dedupe: voice signaling on native shells travels
        // over a dedicated voice-only WebSocket (separate from the main message
        // socket, with its own reconnect/heartbeat cycle) — the server delivers
        // every voice_* event to ALL of a user's active connections, so as a
        // reliability fallback the main socket now also forwards voice_* events
        // instead of silently dropping them (see handleVoiceEvent's dedupe check).
        // Without vid, that redundant delivery would double-apply offers/answers.
        this.voice.eventSeq = (this.voice.eventSeq || 0) + 1;
        return {
            ...payload,
            type: payload.type || 'voice_signal',
            vid: `${this.myName() || 'me'}:${Date.now().toString(36)}:${this.voice.eventSeq}`,
            // Which device this is. The server keeps one device per account in a call
            // and answers it with `targetDevice`; without this an idle second device of
            // the same account could leave, re-offer or hang up a call it is not in.
            device: this.voiceDeviceId(),
            // Умею видео через SFU (voice_sfu.js). Сервер учитывает его в voice_join,
            // инвайте и принятии; комната уходит в SFU, только когда умеют все.
            sfu: this.voiceSfuSupported?.() || false,
            // Что декодируем аппаратно (voice_sfu.js) — по этим спискам отправители через
            // SFU выбирают общий для комнаты кодек. null, пока замер не готов.
            videoCodecs: this.voiceVideoDecodeCodecs?.() || undefined,
        };
    }

    // Latched for the lifetime of the page. The server compares it on every keepalive,
    // leave and signal, so it must not change mid-call — and currentDeviceId() can go
    // from '' to a real id when device registration finishes after login. The
    // registered device id is preferred because it survives a reload, which is what
    // lets a reloaded client pick its own call back up from the reconnect snapshot.
    voiceDeviceId() {
        if (this._voiceDeviceId) return this._voiceDeviceId;
        const registered = String(this.currentDeviceId?.() || '').trim();
        this._voiceDeviceId = registered
            || `tab_${this.randomBase64(12).replace(/[+/=]/g, '').slice(0, 16)}`;
        return this._voiceDeviceId;
    }

    sendVoiceEvent(payload = {}) {
        const event = this.voiceEventPayload(payload);
        this.voiceTrace('send-event', {
            type: event.type || '',
            roomId: event.roomId || '',
            roomType: event.roomType || '',
            to: event.to || '',
            signalType: event.signal?.type || '',
            participants: Array.isArray(this.voice.participants) ? this.voice.participants : [],
        });
        if (!this.nativeSupports('voice')) {
            if (this.voice.socket && this.voice.socket.readyState === WebSocket.OPEN) {
                try {
                    this.voice.socket.send(JSON.stringify(event));
                } catch (error) {
                    this.voiceDiag('send-event-failed', { type: event.type || '', to: event.to || '', error: error?.message || String(error) }, 'ERROR');
                    return false;
                }
                return true;
            }
            // Always-on: a signal that never left the client is the single most
            // common cause of a call that looks connected and carries nothing, and
            // the socket's readyState at that moment is what says whether it was a
            // reconnect in progress or a socket that was never opened at all.
            this.voiceDiag('send-event-no-socket', {
                type: event.type || '',
                to: event.to || '',
                signalType: event.signal?.type || '',
                readyState: this.voice.socket ? this.voice.socket.readyState : 'no-socket',
                roomId: this.voice.roomId || '',
            }, 'WARN');
            this.addLogEntry({
                type: 'WARN',
                msg: `Voice signal skipped in browser mode: ${event.type}`,
                ts: new Date().toLocaleTimeString(),
            });
            return false;
        }
        this.postNativeMessage({
            type: NativeMessageTypes.VOICE_EVENT,
            payload: event,
        });
        return true;
    }

    disconnectBrowserVoiceSocket() {
        this.voiceTrace('socket-disconnect', { generation: this.voiceSocketGeneration, hadSocket: !!this.voice.socket });
        this.voiceSocketGeneration += 1;
        this.voiceSocketReconnectDelayMs = 1000;
        if (this.voiceSocketPingTimer) {
            clearInterval(this.voiceSocketPingTimer);
            this.voiceSocketPingTimer = null;
        }
        if (this.voiceSocketReconnectTimer) {
            clearTimeout(this.voiceSocketReconnectTimer);
            this.voiceSocketReconnectTimer = null;
        }
        if (this.voiceSocketProbeTimer) {
            clearTimeout(this.voiceSocketProbeTimer);
            this.voiceSocketProbeTimer = null;
        }
        if (this.voice.socket) {
            try {
                this.voice.socket.onopen = null;
                this.voice.socket.onmessage = null;
                this.voice.socket.onclose = null;
                this.voice.socket.onerror = null;
                this.voice.socket.close();
            } catch (e) {}
        }
        this.voice.socket = null;
        this.voice.socketReady = false;
    }

    scheduleBrowserVoiceSocketReconnect(generation, reason = 'retry') {
        if (this.nativeSupports('voice')) return;
        const baseDelay = this.voiceSocketReconnectDelayMs || 1000;
        const jitter = Math.floor(Math.random() * 500);
        const delay = Math.min(baseDelay + jitter, 30000);
        this.voiceSocketReconnectDelayMs = Math.min(baseDelay * 2, 30000);
        this.voiceDiag('socket-reconnect-scheduled', { generation, reason, delay }, 'WARN');
        if (this.voiceSocketReconnectTimer) {
            clearTimeout(this.voiceSocketReconnectTimer);
            this.voiceSocketReconnectTimer = null;
        }
        this.voiceSocketReconnectTimer = setTimeout(() => {
            if (generation === this.voiceSocketGeneration) {
                this.connectBrowserVoiceSocket();
            }
        }, delay);
    }

    // Sends an immediate app-level ping so the half-open watchdog in the socket's
    // ping interval has fresh evidence to judge by. Safe to call at any time.
    //
    // With `deadlineMs` it also judges the answer itself instead of leaving that to
    // the next 25 s tick: no inbound frame by the deadline → the socket is dropped and
    // a new one opened straight away. Not via socket.close() + onclose: on a path that
    // died without a FIN the closing handshake cannot complete either, and onclose
    // can be a long time coming.
    probeVoiceSocketLiveness({ deadlineMs = 0, reason = '' } = {}) {
        if (this.nativeSupports('voice')) return;
        const socket = this.voice.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN) return;
        let pingAt = 0;
        try {
            pingAt = Date.now();
            this.voiceSocketLastPingAt = pingAt;
            socket.send(JSON.stringify({ type: 'ping' }));
        } catch (e) {}
        if (!(deadlineMs > 0) || !pingAt) return;
        const generation = this.voiceSocketGeneration;
        if (this.voiceSocketProbeTimer) clearTimeout(this.voiceSocketProbeTimer);
        this.voiceSocketProbeTimer = setTimeout(() => {
            this.voiceSocketProbeTimer = null;
            if (generation !== this.voiceSocketGeneration || this.voice.socket !== socket) return;
            if (socket.readyState !== WebSocket.OPEN) return;
            if ((this.voiceSocketLastInboundAt || 0) >= pingAt) return;
            this.voiceDiag('socket-probe-unanswered', { generation, reason, deadlineMs }, 'WARN');
            this.disconnectBrowserVoiceSocket();
            this.setBrowserSocketStatus(false);
            void this.connectBrowserVoiceSocket();
        }, deadlineMs);
    }

    // Ждёт, пока `predicate()` станет истиной. true — дождались, false — вышло время.
    waitVoiceCondition(predicate, timeoutMs, stepMs = 150) {
        return new Promise((resolve) => {
            const startedAt = Date.now();
            let ticks = 0;
            const tick = () => {
                let ok = false;
                try { ok = !!predicate(); } catch (e) {}
                if (ok) { resolve(true); return; }
                // Прошедшее время — большее из часов и числа тиков: у страницы в фоне
                // таймеры замедлены (часы честнее), а в прогоне без настоящих часов
                // (scripts/voice_doctor, виртуальное время) честнее тики.
                const elapsed = Math.max(Date.now() - startedAt, ticks * stepMs);
                if (elapsed >= timeoutMs) { resolve(false); return; }
                ticks += 1;
                setTimeout(tick, stepMs);
            };
            tick();
        });
    }

    // Гарантирует, что по браузерному сокету сейчас можно слать сигнал звонка: он
    // открыт И ответил на пинг (или только что открыт заново). Нужен перед тем, как
    // на него положится то, что нельзя потерять, — приглашение на звонок.
    //
    // Зачем. На Android и iOS это единственный канал сигналинга звонков, а он живёт
    // в WebView и после фона бывает «открыт», но мёртв (readyState === OPEN, пакеты
    // уходят в пустоту): `sendVoiceEvent` честно отвечает «отправлено», приглашение
    // не доходит, а звонящий слушает гудки до пропущенного. Проба тут — тот же пинг,
    // что у сторожа полуоткрытого соединения, только с коротким вердиктом.
    async ensureVoiceSocketAlive({ probeMs = 2500, connectMs = 8000, reason = '' } = {}) {
        if (this.nativeSupports('voice')) return true;
        if (typeof WebSocket === 'undefined') return true;
        const socket = this.voice.socket;
        if (socket && socket.readyState === WebSocket.OPEN) {
            const pingAt = Date.now();
            try {
                this.voiceSocketLastPingAt = pingAt;
                socket.send(JSON.stringify({ type: 'ping' }));
            } catch (e) {}
            const answered = () => (this.voiceSocketLastInboundAt || 0) >= pingAt;
            await this.waitVoiceCondition(
                () => answered() || this.voice.socket !== socket || socket.readyState !== WebSocket.OPEN,
                probeMs,
            );
            if (this.voice.socket === socket && socket.readyState === WebSocket.OPEN) {
                if (answered()) return true;
                this.voiceDiag('socket-revalidate-dead', { reason, probeMs }, 'WARN');
                // Не через close(): у пути, умершего без FIN, закрывающее рукопожатие
                // тоже не завершится, и onclose пришлось бы ждать долго.
                this.disconnectBrowserVoiceSocket();
                this.setBrowserSocketStatus(false);
            }
        }
        const current = this.voice.socket;
        if (!current || (current.readyState !== WebSocket.OPEN && current.readyState !== WebSocket.CONNECTING)) {
            // Реконнект ждёт бэкоффа (до 30 с) — подключаемся сейчас.
            if (this.voiceSocketReconnectTimer) {
                clearTimeout(this.voiceSocketReconnectTimer);
                this.voiceSocketReconnectTimer = null;
            }
            this.voiceSocketReconnectDelayMs = 1000;
            void this.connectBrowserVoiceSocket();
        }
        return this.waitVoiceCondition(
            () => !!this.voice.socket && this.voice.socket.readyState === WebSocket.OPEN,
            connectMs,
        );
    }

    // Сеть вернулась (`online`) или вкладка снова перед глазами. Без этого браузерный
    // сокет — единственный realtime-канал PWA и сигналинг звонков Android/iOS —
    // узнавал об обрыве только на тике сторожа (до 25 с + 15 с), а реконнект, уже
    // крутивший бэкофф, ждал до 30 с и в живой сети. Зеркало kickConnections в
    // нативных оболочках.
    kickBrowserVoiceSocket(reason = 'kick') {
        if (this.nativeSupports('voice')) return;
        if (typeof WebSocket === 'undefined' || !this.S?.session?.token) return;
        const socket = this.voice.socket;
        if (socket && socket.readyState === WebSocket.OPEN) {
            this.probeVoiceSocketLiveness({ deadlineMs: 5000, reason });
            return;
        }
        // Ждёт бэкоффа — подключиться сейчас. Без таймера сокета нет намеренно
        // (выход) или идёт получение ws-ticket: тогда не мешаем.
        if (!this.voiceSocketReconnectTimer) return;
        clearTimeout(this.voiceSocketReconnectTimer);
        this.voiceSocketReconnectTimer = null;
        this.voiceSocketReconnectDelayMs = 1000;
        this.voiceDiag('socket-kick-reconnect', { reason }, 'INFO');
        void this.connectBrowserVoiceSocket();
    }

    async fetchBrowserVoiceSocketTicket() {
        if (!this.S.session?.token) return '';
        const res = await this.apiFetch(this.apiRoutes.auth.wsTicket, { method: 'POST' });
        if (!res.ok) {
            throw new Error(await res.text().catch(() => 'Не удалось получить ws-ticket'));
        }
        const data = await res.json().catch(() => null);
        return String(data?.ticket || '').trim();
    }

    async connectBrowserVoiceSocket() {
        if (this.nativeSupports('voice')) return;
        if (typeof WebSocket === 'undefined') return;
        // Without a session there is no ws-ticket to get, so this could only ever
        // fail — and it failed on a backoff loop, writing a reconnect line into the
        // journal every few seconds for as long as the login screen was open. Login
        // calls this again (applySession), and so does saving a server address.
        if (!this.S?.session?.token) {
            this.voiceTrace('socket-connect-skipped-no-session', {});
            return;
        }
        if (this.voice.socket && (this.voice.socket.readyState === WebSocket.OPEN || this.voice.socket.readyState === WebSocket.CONNECTING)) {
            // Живой сокет к другому адресу — пересоздать. Без этого смена сервера
            // (setNetworkConfig зовёт сюда) молча оставляла старый сокет, в том
            // числе вечно подключающийся к недоступному хосту.
            let sameTarget = true;
            try {
                const current = new URL(this.voice.socket.url);
                const wanted = new URL(this.getWsBaseUrl());
                sameTarget = current.host === wanted.host && current.pathname === wanted.pathname
                    && current.protocol === wanted.protocol;
            } catch (e) {}
            if (sameTarget) return;
            this.voiceDiag('socket-target-changed', { from: this.voice.socket.url.replace(/ticket=[^&]+/, 'ticket=…'), to: this.getWsBaseUrl() }, 'WARN');
        }

        this.disconnectBrowserVoiceSocket();
        const generation = ++this.voiceSocketGeneration;
        let url;
        try {
            url = new URL(this.getWsBaseUrl());
        } catch (error) {
            this.addLogEntry({ type: 'ERROR', msg: `Неверный WS URL: ${error?.message || error}`, ts: new Date().toLocaleTimeString() });
            return;
        }

        let ticket = '';
        try {
            ticket = await this.fetchBrowserVoiceSocketTicket();
        } catch (error) {
            this.addLogEntry({ type: 'ERROR', msg: `Не удалось получить ws-ticket: ${error?.message || error}`, ts: new Date().toLocaleTimeString() });
            this.scheduleBrowserVoiceSocketReconnect(generation, 'ticket-fetch-error');
            return;
        }
        if (!ticket) {
            this.addLogEntry({ type: 'ERROR', msg: 'Не удалось получить ws-ticket для voice socket', ts: new Date().toLocaleTimeString() });
            this.scheduleBrowserVoiceSocketReconnect(generation, 'ticket-missing');
            return;
        }
        if (generation !== this.voiceSocketGeneration) {
            return;
        }
        url.searchParams.set('ticket', ticket);

        try {
            this.voiceTrace('socket-connect', { url: url.toString(), generation, auth: 'ws-ticket' });
            const socket = new WebSocket(url.toString());
            this.voice.socket = socket;
            this.voice.socketReady = false;
            // Дедлайн подключения. WebSocket к хосту, который молча глотает SYN,
            // висит в CONNECTING минутами (до таймаута TCP), а всё это время любой
            // сигнал звонка отбрасывается с readyState=0 и реконнект не планируется.
            // close() на CONNECTING вызывает onclose — тот и перепланирует попытку.
            const connectTimer = setTimeout(() => {
                if (generation !== this.voiceSocketGeneration) return;
                if (socket.readyState !== WebSocket.CONNECTING) return;
                this.voiceDiag('socket-connect-timeout', { generation, url: url.origin + url.pathname }, 'WARN');
                try { socket.close(); } catch (e) {}
            }, 10000);

            socket.onopen = () => {
                clearTimeout(connectTimer);
                if (generation !== this.voiceSocketGeneration) return;
                this.voice.socketReady = true;
                // Бэкофф сбрасываем не на открытии, а когда сокет прожил 15 с: путь, который
                // принимает апгрейд и тут же рвёт (мобильная сеть, провайдер), иначе гонял бы
                // реконнект с паузой в секунду бесконечно (сервер видел жизнь в доли секунды).
                if (this.voiceSocketStableTimer) clearTimeout(this.voiceSocketStableTimer);
                this.voiceSocketStableTimer = setTimeout(() => {
                    this.voiceSocketStableTimer = null;
                    if (generation === this.voiceSocketGeneration && this.voice.socket === socket) {
                        this.voiceSocketReconnectDelayMs = 1000;
                    }
                }, 15000);
                if (this.voiceSocketPingTimer) {
                    clearInterval(this.voiceSocketPingTimer);
                    this.voiceSocketPingTimer = null;
                }
                this.voiceSocketLastInboundAt = Date.now();
                this.voiceSocketLastPingAt = 0;
                this.voiceSocketPingTimer = setInterval(() => {
                    if (generation !== this.voiceSocketGeneration) return;
                    if (!this.voice.socket || this.voice.socket.readyState !== WebSocket.OPEN) return;
                    // Half-open detection. A network path that dies without a FIN
                    // (Wi-Fi drop, VPN re-key, NAT eviction) leaves readyState stuck
                    // at OPEN until TCP finally gives up — minutes during which the
                    // client believes it is in the call, sendVoiceEvent reports
                    // success, and nothing reconnects. The server answers our ping
                    // with a pong, so an unanswered ping is proof the link is gone.
                    // Keyed off ping-vs-reply rather than plain idle time, because a
                    // quiet call legitimately has no traffic for minutes and a
                    // background tab's timers are throttled.
                    const lastPing = this.voiceSocketLastPingAt || 0;
                    if (lastPing > (this.voiceSocketLastInboundAt || 0) && Date.now() - lastPing > 15000) {
                        this.voiceDiag('socket-ping-unanswered', {
                            generation,
                            silentMs: Date.now() - lastPing,
                        }, 'WARN');
                        try { this.voice.socket.close(); } catch (e) {}
                        return; // onclose schedules the reconnect
                    }
                    try {
                        this.voiceSocketLastPingAt = Date.now();
                        this.voice.socket.send(JSON.stringify({ type: 'ping' }));
                    } catch (e) {}
                }, 25000);
                this.voiceDiag('socket-open', { generation, url: url.toString() }, 'SUCCESS');
                this.addLogEntry({ type: 'SUCCESS', msg: 'Browser voice socket connected', ts: new Date().toLocaleTimeString() });
                // This socket doubles as the pure-browser client's only realtime connection
                // (messages + voice signaling both ride it — see onmessage below), so its
                // lifecycle IS the connection-status badge in that mode, same as native
                // shells driving it via SET_CONNECTION_STATUS over their own transport.
                this.setBrowserSocketStatus(true);
                // Серверу — смотрит ли пользователь в приложение: от этого зависит, уйдёт
                // ли Web Push на это устройство (web_push.js, reportClientPresence).
                this.reportClientPresence({ force: true });
                // И когда на этом устройстве последний раз что-то делали — маршрут
                // уведомлений по активности (device_activity.js).
                this.reportDeviceIdle({ force: true });
                this.reportConversationView({ force: true });
                // Приглашение, отправленное в уже мёртвый сокет, не получило подтверждения
                // (voice_call_outgoing) и никогда не дойдёт само: сервер о звонке не знает.
                // Новый сокет — самый ранний момент, когда его можно отправить заново.
                this.resendUnackedOutgoingInvite?.('socket-opened');
                // The browser-side counterpart of the native shells'
                // voice_transport_state:'up'. iOS and Android both declare
                // `voice: false` and therefore run on THIS socket, so without it
                // they were the platforms with no reconnect handling at all: the
                // server evicts a participant whose socket stayed shut, every signal
                // sent while it was down is gone, and the only thing that noticed was
                // the 8-second presence keepalive.
                if (String(this.voice.roomId || '').trim()) {
                    this.voiceDiag('socket-reopened-in-call', {
                        roomId: this.voice.roomId || '',
                        status: this.voice.status || '',
                        peers: this.voice.peerConnections.size,
                    }, 'WARN');
                    this.sendVoiceRoomPresence();
                    this.scheduleVoiceNegotiationRetry('voice-socket-reopened');
                }
            };

            socket.onmessage = (event) => {
                if (generation !== this.voiceSocketGeneration) return;
                // Liveness evidence for the half-open watchdog above. Counts ANY
                // inbound frame, including the server's {"type":"pong"} — which had
                // no branch below and was silently dropped, so nothing ever noticed
                // whether the server was still answering.
                this.voiceSocketLastInboundAt = Date.now();
                let payload = null;
                try {
                    payload = JSON.parse(event.data);
                } catch (e) {
                    return;
                }
                if (payload && typeof payload === 'object' && String(payload.type || '').startsWith('voice_')) {
                    this.handleVoiceEvent(payload);
                } else if (payload && typeof payload === 'object' && payload.type === 'reaction_updated') {
                    // Native shells receive this over their own bridge (see the
                    // `zali_interface:reaction_updated` bus command); the browser has no
                    // such bridge, so this WS is the only path for it here.
                    this.onReactionUpdated(payload);
                } else if (payload && typeof payload === 'object' && payload.type === 'message_deleted') {
                    // Same story as reaction_updated above: native shells get this over
                    // their own bridge, the browser only has this WS.
                    this.onMessageDeleted(payload);
                } else if (payload && typeof payload === 'object' && payload.type === 'message_edited') {
                    this.onMessageEdited(payload);
                } else if (payload && typeof payload === 'object' && payload.type === 'key_envelope_available') {
                    // Native shells receive this over their own bridge (REFRESH_AFTER_KEY);
                    // the browser has no such bridge — without this branch a browser-tab
                    // user with a conversation open never picks up a freshly published key
                    // until they navigate away and back.
                    this.refreshAfterKey();
                } else if (payload && typeof payload === 'object' && payload.type === 'device_approved') {
                    // Pushed when one of our peers approves a new device — republish our
                    // side of any DM/channel keys we've already shared with them instead of
                    // waiting for our own next login. Also pushed when a peer (or one of
                    // our own accounts) simply *registers* a device — approval is a manual
                    // step almost nobody performs, and a keyless device is what makes
                    // messages end up encrypted with a key nobody else has.
                    // Тот же пуш приходит при новой версии ключа аккаунта собеседника
                    // (server/src/account_keys.rs) — кэш его ключей больше не верен.
                    this.invalidateAccountKeysCache?.();
                    // И при ротации ключа аккаунта на другом своём устройстве: тогда
                    // локальная копия устарела, и без пароля новых конвертов не открыть.
                    // Без interactive: пуш не должен открывать окно пароля без действия
                    // человека — запрос пароля остаётся в настройках и в шапке чата.
                    void this.refreshOwnAccountState?.({ reason: 'device_approved_push', interactive: false });
                } else if (payload && typeof payload === 'object' && payload.type && this.dispatchRealtimeEvent(payload)) {
                    // Общий маршрутизатор (state_sync.js) — ТОТ ЖЕ, в который
                    // нативные оболочки отдают нераспознанные кадры. Ветка стоит
                    // до key_republish_request, но вреда нет: она возвращает false
                    // для всего, что разбирают ветки ниже, и цепочка идёт дальше.
                    // Так у браузера и у нативы одна и та же логика на новые типы.
                } else if (payload && typeof payload === 'object' && payload.type === 'key_republish_request') {
                    // A participant of a specific scope is telling us it holds the wrong
                    // key (or none). Republish just that scope straight away.
                    void this.handleKeyRepublishRequest(payload);
                } else if (payload && typeof payload === 'object' && !payload.type && payload.id && payload.sender && payload.receiver) {
                    // No `type` field = a raw `Message` row pushed by deliver_to_user/
                    // deliver_server_message (server/src/realtime.rs), not a voice/avatar
                    // event. Only reachable in pure-browser mode — native shells receive
                    // and decrypt these themselves over their own transport.
                    void this.handleIncomingBrowserMessage(payload);
                }
            };

            socket.onclose = () => {
                if (generation !== this.voiceSocketGeneration) return;
                this.voice.socketReady = false;
                this.voice.socket = null;
                if (this.voiceSocketStableTimer) {
                    clearTimeout(this.voiceSocketStableTimer);
                    this.voiceSocketStableTimer = null;
                }
                if (this.voiceSocketPingTimer) {
                    clearInterval(this.voiceSocketPingTimer);
                    this.voiceSocketPingTimer = null;
                }
                this.voiceDiag('socket-close', { generation, url: url.toString(), roomId: this.voice.roomId || '', status: this.voice.status || '' }, 'WARN');
                this.setBrowserSocketStatus(false);
                if (!this.nativeSupports('voice')) {
                    const baseDelay = this.voiceSocketReconnectDelayMs || 1000;
                    const jitter = Math.floor(Math.random() * 500);
                    const delay = Math.min(baseDelay + jitter, 30000);
                    this.voiceSocketReconnectDelayMs = Math.min(baseDelay * 2, 30000);
                    this.voiceSocketReconnectTimer = setTimeout(() => {
                        if (generation === this.voiceSocketGeneration) {
                            this.connectBrowserVoiceSocket();
                        }
                    }, delay);
                }
            };

            socket.onerror = () => {
                if (generation !== this.voiceSocketGeneration) return;
                this.voice.socketReady = false;
                this.voiceTrace('socket-error', { generation, url: url.toString() }, 'WARN');
            };
        } catch (error) {
            this.addLogEntry({ type: 'ERROR', msg: `Не удалось подключить browser voice socket: ${error?.message || error}`, ts: new Date().toLocaleTimeString() });
        }
    }

    voiceRoomSummary() {
        const roomLabel = this.voice.roomType === 'channel'
            ? (this.currentChannel() ? `#${this.currentChannel().name}` : 'Голосовой канал')
            : this.voice.roomType === 'dm'
                ? `Звонок с ${this.voice.targetUser || this.voice.inviter || ''}`.trim()
                : 'Голос';
        return roomLabel;
    }

    // keepMedia — переход из одного голосового канала в другой: микрофон, аудиоконтекст, мьют и
    // «наушники» остаются как есть, сбрасывается только комната (пиры, плитки, камера, экран).
    // Раньше каждый переход глушил захват и заводил его заново (на macOS это сотни миллисекунд
    // запуска аудиоустройства) плюс пересоздавал и «размораживал» аудиоконтекст — отсюда
    // «человек переходит между каналами с задержкой».
    resetVoiceState({ preserveInvite = false, keepMedia = false } = {}) {
        // Захват микрофона, начатый до этого сброса, по возвращении увидит другую
        // эпоху и остановит пришедший поток (captureVoiceLocalStream). При keepMedia поток
        // нужен и следующей комнате — эпоху не трогаем.
        if (!keepMedia) this._voiceResetEpoch = (this._voiceResetEpoch || 0) + 1;
        // Клон дорожки звонка для самопрослушивания не должен пережить сам звонок.
        if (!keepMedia && this._selfListen) this.stopSelfListen({ restoreMute: false });
        // Written BEFORE anything is torn down: the per-peer counters, the last
        // stats sample and the selected candidate pair all live on entries this
        // method is about to close, and they are exactly what a post-mortem needs.
        this.logVoiceCallSummary(preserveInvite ? 'reset-keep-invite' : 'reset');
        this.voiceDiag('reset-state', { preserveInvite, roomId: this.voice.roomId || '', roomType: this.voice.roomType || '', status: this.voice.status || '' });
        if (this.voice.negotiationRetryTimer) {
            clearTimeout(this.voice.negotiationRetryTimer);
            this.voice.negotiationRetryTimer = null;
        }
        this.voice.negotiationRetries = 0;
        this.voice.rebuilds = 0;
        this.voice.peerRosterKey = '';
        // Подканал — свойство комнаты: в новую (в том числе при горячем переходе) входим в основной.
        this.voice.subChannel = '';
        this._voiceSubSig = '';
        this.stopVoicePresenceKeepalive();
        this.stopVoiceLinkSupervisor();
        for (const entry of this.voice.peerConnections.values()) {
            if (entry.reconnectTimer) {
                clearTimeout(entry.reconnectTimer);
                entry.reconnectTimer = null;
            }
            if (entry.healthTimer) {
                clearTimeout(entry.healthTimer);
                entry.healthTimer = null;
            }
            if (entry.statsTimer) {
                clearInterval(entry.statsTimer);
                entry.statsTimer = null;
            }
            this.clearVoiceAnswerWatchdog(entry);
            try { entry.pc?.close(); } catch (e) {}
        }
        this.voice.peerConnections.clear();
        this.voice.signalChains?.clear();
        // Сессии SFU сервер снимает сам по voice_leave/обрыву; здесь — только свои соединения.
        this.teardownVoiceSfu?.({ announce: false });
        this.voice.videoTransport = 'mesh';
        this.releaseAllRemoteBoost?.();
        for (const audio of this.voice.remoteAudios.values()) {
            try {
                audio.pause?.();
                if (audio.srcObject) {
                    audio.srcObject = null;
                }
                audio.remove?.();
            } catch (e) {}
        }
        this.voice.remoteAudios.clear();
        this.releaseVoicePlaybackGestureHook();
        for (const video of this.voice.remoteVideos.values()) {
            try { video.pause?.(); video.srcObject = null; video.remove?.(); } catch (e) {}
        }
        this.voice.remoteVideos.clear();
        for (const video of this.voice.remoteScreens.values()) {
            try { video.pause?.(); video.srcObject = null; video.remove?.(); } catch (e) {}
        }
        this.voice.remoteScreens.clear();
        this.voice.screenWatch?.clear();
        this.voice.screenThumbs?.clear();
        this._screenPlaceholders?.clear();
        this.resetRemoteControl?.('call-end');
        this.resetSharedBrowser?.('call-end');
        this.voice.screenNativeStream = 0;
        this.voice.screenIsDisplay = false;
        this.voice.screenActivity = '';
        this.voice.screenFps = 0;
        // Слот издателя оболочки сервер снимает вместе с voice_sfu_leave.
        this.voice.screenViaNativeSfu = false;
        this.voice.screenShareChoice = null;
        this.detachLocalVideoPreview();
        this.detachLocalScreenPreview();
        this.voice.videoEnabled = false;
        this.voice.cameraOn = false;
        this.voice.screenSharing = false;
        // Плашка «скрытие выключено» живёт, только пока идёт трансляция (screen_privacy.js).
        this.syncScreenPrivacyWarning?.();
        // Видео, развёрнутое на весь экран (voice_ui.js openVoiceFocus), уже
        // остановлено — без этого оверлей с чёрным кадром переживал конец звонка.
        this._voiceFocus = null;
        this.syncVoiceFocusOverlay?.();
        if (keepMedia && this.voice.localStream) {
            // Микрофон остаётся; камера — нет (cameraOn уже сброшен), и её дорожку нужно не только
            // остановить, но и убрать из потока: иначе включение камеры в новой комнате найдёт
            // в нём мёртвую дорожку.
            for (const track of this.voice.localStream.getVideoTracks()) {
                try { track.stop(); } catch (e) {}
                try { this.voice.localStream.removeTrack(track); } catch (e) {}
            }
        } else {
            if (this.voice.localStream) {
                for (const track of this.voice.localStream.getTracks()) {
                    try { track.stop(); } catch (e) {}
                }
            }
            this.voice.localStream = null;
            // A capture still in flight when the session is torn down must not be
            // handed to the *next* call as its local stream.
            this.voice.localStreamInFlight = null;
            this.voice.micError = '';
        }
        if (this.voice.localScreenStream) {
            for (const track of this.voice.localScreenStream.getTracks()) {
                try { track.stop(); } catch (e) {}
            }
        }
        this.voice.localScreenStream = null;
        this.stopShareAppAudio?.('voice-reset');
        if (!keepMedia) {
            if (this.voice.audioContext) {
                try { this.voice.audioContext.close?.(); } catch (e) {}
            }
            this.voice.audioContext = null;
            this.voice.audioResumePending = false;
            this.voice.audioResumeNextAttemptAt = 0;
            this.voice.playbackUnlocked = false;
        }
        this.voice.meterUiRenderedOnce = false;
        this.voice.meterLevels = { local: 0, remote: 0 };
        // Анализатор своего микрофона привязан к аудиоконтексту и потоку, которые остаются.
        if (!keepMedia) this.voice.meterLocal = null;
        this.voice.meterRemote.clear();
        if (!keepMedia) this.stopVoiceMeterLoop();
        this.voice.traceLines = [];
        this.voice.roomId = '';
        this.voice.roomType = '';
        this.voice.serverId = '';
        this.voice.channelId = '';
        this.voice.targetUser = '';
        this.voice.inviter = '';
        this.voice.participants = [];
        this.voice.joinedAt = {};
        this.voice.firstSeen = new Map();
        this.voice.status = 'idle';
        if (!keepMedia) {
            this.voice.muted = false;
            this.voice.deafened = false;
            this._voiceMutedByDeafen = false;
        }
        this.voice.expanded = false;
        this.voice.activeSince = 0;
        this.stopVoiceCallBarTimer();
        this.voice.callTrack = null;
        // A call ringing over the channel being torn down is not part of that
        // channel. The paths that end the invite itself (answer, decline, cancel,
        // missed) detach it before they get here; anything still attached is a
        // channel that ended some other way — «Покинуть», the room vanishing, the
        // session moving — while the caller is still waiting, so it keeps ringing.
        const ringingOverChannel = this.voice.incomingInvite?.overChannel ? this.voice.incomingInvite : null;
        if (!preserveInvite) {
            this.voice.incomingInvite = null;
            this.voice.outgoingInvite = null;
        }
        if (ringingOverChannel) {
            this.ringInviteAsIncomingCall(ringingOverChannel);
        }
        this.renderVoicePanel();
        this.scheduleRenderMessages();
    }
});
