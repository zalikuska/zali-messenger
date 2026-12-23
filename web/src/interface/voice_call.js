// --- ZaliInterface: Управление звонком и записи о звонках. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    async startDirectCall(peer, { video = false } = {}) {
        const target = String(peer || '').trim();
        if (!target) return;
        // Re-entrancy guard. startDirectCall awaits (playback unlock, getUserMedia),
        // so a double-click ran it twice before the first pass had any state to test
        // against — and makeDmCallRoomId stamps a *fresh* roomId each time, so the
        // server ended up with two ringing rooms for one pair. The callee auto-rejects
        // the second as busy, the caller's outgoingInvite by then points at that second
        // room, so the rejection wiped the caller's whole call state; the accept for the
        // first room then arrived with no callTrack, leaving a call that reports
        // "connected" while neither side ever sends an offer — a silent call.
        if (this.isVoiceCallSetupBusy('start-dm-call')) {
            this.voiceTrace('start-dm-call-ignored-busy-setup', { target }, 'WARN');
            return;
        }
        // Calling the person whose call is ringing over our current one means taking
        // that call. Placing a second one instead would leave it, decline theirs
        // (endCurrentVoiceSession) and ring them back — the same conversation, one
        // pointless «отклонён» and a second wait later.
        const ringing = this.voice.incomingInvite;
        if (ringing?.waiting && String(ringing.from || '').trim().toLowerCase() === target.toLowerCase()) {
            this.voiceDiag('start-dm-call-answers-ringing', { target, roomId: ringing.roomId, video: !!video });
            // Флаг камеры едет с собой: без него нажатие «Видеозвонок» молча отвечало
            // бы аудиозвонком, и кнопка выглядела бы сломанной.
            await this.acceptIncomingCall({ video });
            return;
        }
        const activeRoomId = String(this.voice.roomId || '').trim();
        if (activeRoomId && this.isInActiveCall()) {
            const activePeer = String(this.voice.targetUser || this.voice.inviter || '').trim();
            if (activePeer === target) {
                this.voiceTrace('start-dm-call-ignored-same-peer', {
                    target,
                    roomId: activeRoomId,
                    status: this.voice.status || '',
                }, 'WARN');
                this.renderVoicePanel();
                return;
            }
        }
        // Latched before the teardown below, not after it: ending the previous call
        // awaits, and a second click landing in that window would otherwise sail past
        // the guard and start a parallel setup.
        this.voice.callSetupInFlight = true;
        this.voice.callSetupStartedAt = Date.now();
        try {
            if (activeRoomId && this.isInActiveCall()) {
                this.addLogEntry({
                    type: 'INFO',
                    msg: `Завершаем текущий звонок перед звонком ${target}`,
                    ts: new Date().toLocaleTimeString(),
                });
                await this.endCurrentVoiceSession({ reason: 'start-other-call' });
            }
            const me = String(this.myName() || '').trim();
            const roomId = this.makeDmCallRoomId(target);
            if (!roomId) return;
            this.voiceTrace('start-dm-call', { target, me, roomId, video });
            this.voice.videoEnabled = !!video;
            // Not awaited on purpose — see refreshVoiceTurnCredentials: a rotating
            // TURN credential is an optimisation over the static one, never a
            // precondition, so it must not be able to delay or fail a call.
            void this.refreshVoiceTurnCredentials();
            // Deliberately not awaited: the synchronous part (creating the context and
            // calling resume()) is what has to happen inside the user gesture, and the
            // rest is best-effort. Awaiting it put a promise WebKit may never settle in
            // front of the invite — see unlockVoicePlayback.
            void this.unlockVoicePlayback();
            this.voice.callTrack = {
                roomId,
                peer: target,
                roomType: 'dm',
                direction: 'outgoing',
                startedAt: Date.now(),
                connectedAt: 0,
                endedAt: 0,
                outcome: 'calling',
                recorded: false,
            };
            this.voice.outgoingInvite = {
                roomId,
                target,
            };
            this.voice.roomId = roomId;
            this.voice.roomType = 'dm';
            this.voice.targetUser = target;
            this.voice.inviter = me;
            this.voice.participants = [me, target].filter(Boolean);
            this.voice.status = 'calling';
            this.voice.negotiationRetries = 0;
            this.voice.outgoingInviteAckedRoomId = '';
            this.sendOutgoingInvite(roomId, target);
            void this.watchOutgoingInvite(roomId, target);
            this.renderVoicePanel();
            try {
                await this.ensureVoiceLocalStream();
                await this.syncVoicePeers();
            } catch (error) {
                this.addLogEntry({
                    type: 'WARN',
                    msg: error?.message || 'Не удалось подготовить микрофон для звонка',
                    ts: new Date().toLocaleTimeString(),
                });
            }
        } finally {
            this.voice.callSetupInFlight = false;
            this.voice.callSetupStartedAt = 0;
        }
    }

    sendOutgoingInvite(roomId, target) {
        return this.sendVoiceEvent({
            type: 'voice_call_invite',
            roomId,
            roomType: 'dm',
            target,
        });
    }

    // Приглашение ждёт подтверждения сервера: `voice_call_outgoing` приходит звонящему сразу
    // после того, как сервер завёл комнату и позвонил адресату.
    isOutgoingInvitePending(roomId) {
        return String(this.voice.outgoingInvite?.roomId || '') === roomId
            && String(this.voice.status || '') === 'calling'
            && String(this.voice.outgoingInviteAckedRoomId || '') !== roomId;
    }

    // Приглашение — единственное, что заставляет звонить телефон собеседника, и ушло оно
    // по сокету, о смерти которого клиент мог не знать (ensureVoiceSocketAlive). Раньше
    // `sendVoiceEvent` звали вслепую: «отправлено» — и звонящий слушал гудки целую минуту
    // до «пропущенного», хотя сервер о звонке не слышал вовсе. Особенно часто так бывало
    // у пары Android — Android: сокет в WebView после фона мёртв у обоих.
    //
    // Нет подтверждения — проверяем сокет, при необходимости открываем заново и шлём ещё
    // раз; сервер повтор принимает (voice.rs: звонок, уже принятый, не сбрасывается).
    // Совсем не вышло — честно отменяем, а не звоним в пустоту.
    async watchOutgoingInvite(roomId, target) {
        if (this.nativeSupports('voice')) return;
        const windows = [3000, 5000, 8000];
        for (let attempt = 1; attempt <= windows.length; attempt += 1) {
            const settled = await this.waitVoiceCondition(() => !this.isOutgoingInvitePending(roomId), windows[attempt - 1]);
            if (settled) return;
            const readyState = this.voice.socket ? this.voice.socket.readyState : 'no-socket';
            this.voiceDiag('invite-unacked', { roomId, target, attempt, readyState }, 'WARN');
            const alive = await this.ensureVoiceSocketAlive({ reason: 'invite-unacked' });
            if (!this.isOutgoingInvitePending(roomId)) return;
            if (alive) this.sendOutgoingInvite(roomId, target);
        }
        if (await this.waitVoiceCondition(() => !this.isOutgoingInvitePending(roomId), 5000)) return;
        this.voiceDiag('invite-failed', { roomId, target }, 'ERROR');
        this.sendVoiceEvent({ type: 'voice_call_cancel', roomId, target });
        this.abandonVoiceRoom(roomId);
        this.recordVoiceCallHistory({ outcome: 'failed', endedAt: Date.now() });
        this.resetVoiceState({ preserveInvite: false });
        this.showToast?.({
            title: 'Не удалось дозвониться',
            text: 'Нет связи с сервером. Проверьте интернет и позвоните ещё раз.',
            tone: 'error',
        });
    }

    // Сокет открылся заново, а приглашение так и не подтверждено — отправить его сейчас, не
    // дожидаясь очередного окна watchOutgoingInvite.
    resendUnackedOutgoingInvite(reason = '') {
        const invite = this.voice.outgoingInvite;
        const roomId = String(invite?.roomId || '').trim();
        if (!roomId || !this.isOutgoingInvitePending(roomId)) return;
        this.voiceDiag('invite-resent', { roomId, target: invite.target || '', reason }, 'WARN');
        this.sendOutgoingInvite(roomId, String(invite.target || '').trim());
    }

    // The re-entrancy latch that guards call setup is released in a `finally`, so any
    // await inside setup that never settles disables calling entirely — «Позвонить»
    // and «Принять» just stop responding, with only a trace line to show for it, until
    // the app is restarted. A latch older than any plausible setup is treated as
    // abandoned rather than trusted: the worst case of being wrong is one redundant
    // setup, the worst case of trusting it is a client that can no longer call at all.
    isVoiceCallSetupBusy(reason = '') {
        if (!this.voice.callSetupInFlight) return false;
        const startedAt = Number(this.voice.callSetupStartedAt || 0);
        if (startedAt && Date.now() - startedAt > 30000) {
            this.voiceDiag('call-setup-latch-stale', {
                reason,
                ageMs: Date.now() - startedAt,
            }, 'WARN');
            this.voice.callSetupInFlight = false;
            this.voice.callSetupStartedAt = 0;
            return false;
        }
        return true;
    }

    // `video` — ответ с камерой: его просит startDirectCall, когда нажали
    // «Видеозвонок» тому, кто в этот момент звонит сам. Флаг ставится ПОСЛЕ выхода
    // из канала: resetVoiceState внутри leaveVoiceRoom сбрасывает videoEnabled, и
    // выставленный заранее он бы потерялся — звонок соединялся бы без камеры.
    async acceptIncomingCall({ video = false } = {}) {
        const invite = this.voice.incomingInvite;
        if (!invite?.roomId || !invite?.from) return;
        // Same re-entrancy hazard as startDirectCall: this awaits before it clears
        // incomingInvite, so a double-tap on «Принять» sent two voice_call_accept
        // events and restarted the local setup mid-flight.
        if (this.isVoiceCallSetupBusy('accept-incoming')) {
            this.voiceTrace('accept-incoming-ignored-busy-setup', { roomId: invite.roomId }, 'WARN');
            return;
        }
        this.voice.callSetupInFlight = true;
        this.voice.callSetupStartedAt = Date.now();
        try {
            if (invite.waiting) {
                // Answering a call that rang over another one (a DM call or a voice
                // channel) ends that one first — one account is in one room at a time,
                // on the server and here. The invite is detached BEFORE the teardown:
                // it belongs to the call being answered, and resetVoiceState would
                // otherwise either wipe it or turn it back into a ringing call.
                this.voice.incomingInvite = null;
                // Пока выходим из разговора, звонящий может успеть отменить вызов. Без
                // этой отметки отмена уже не находила приглашения (оно отцеплено), и ответ
                // уходил в удалённую комнату — клиент «подключался» до сторожевого таймера.
                this.voice.acceptingInvite = invite;
                this.voiceDiag('accept-waiting', { roomId: invite.roomId, from: invite.from, currentRoomId: this.voice.roomId || '', status: this.voice.status || '' });
                try {
                    // Своё «вызываю» отменяется, установленный звонок завершается.
                    await this.endCurrentVoiceSession({ reason: 'answer-waiting' });
                } finally {
                    if (this.voice.acceptingInvite === invite) this.voice.acceptingInvite = null;
                }
                if (invite.endedWhileAccepting) {
                    this.voiceDiag('accept-waiting-aborted', { roomId: invite.roomId, reason: invite.endedWhileAccepting });
                    this.recordVoiceCallHistory({ outcome: invite.endedWhileAccepting, endedAt: Date.now(), call: this.inviteCallTrack(invite) });
                    this.renderVoicePanel();
                    return;
                }
            }
            if (video) this.voice.videoEnabled = true;
            await this.performAcceptIncomingCall(invite);
        } finally {
            this.voice.callSetupInFlight = false;
            this.voice.callSetupStartedAt = 0;
        }
    }

    async performAcceptIncomingCall(invite) {
        const me = String(this.myName() || '').trim();
        this.voiceDiag('accept-incoming', { roomId: invite.roomId, from: invite.from, me });
        void this.refreshVoiceTurnCredentials();
        // Not awaited — see unlockVoicePlayback. Awaited here, a refused resume() left
        // the callee holding callSetupInFlight forever: the accept was never sent, and
        // «Принять» silently did nothing on every later call too.
        void this.unlockVoicePlayback();
        // Захват микрофона запускается ЗДЕСЬ, синхронно, пока мы ещё в обработчике тапа
        // по «Принять»: Safari (и каждый iOS-браузер, включая PWA с главного экрана)
        // отклоняет запрос разрешения, не привязанный к жесту. Ниже есть await
        // (переподключение сокета после возврата из фона — на iPhone это обычное дело),
        // и getUserMedia, вызванный уже после него, молча не получал микрофон: звонок
        // соединялся, а принявший не отправлял ни одного пакета (баг-репорт sabits
        // 2026-11-27: rx=STALLED inPackets=0 во всех трёх звонках). Промис общий
        // (ensureVoiceLocalStream дедуплицирует), ниже он только дожидается.
        const micStart = this.ensureVoiceLocalStream();
        micStart.catch(() => { /* обработано в try ниже */ });
        this.voice.roomId = String(invite.roomId || '').trim();
        this.voice.roomType = 'dm';
        this.voice.targetUser = String(invite.from || '').trim();
        this.voice.inviter = String(invite.from || '').trim();
        this.voice.participants = [me, String(invite.from || '').trim()].filter(Boolean);
        this.voice.status = 'connecting';
        this.voice.negotiationRetries = 0;
        this.voice.callTrack = {
            roomId: invite.roomId,
            peer: invite.from,
            roomType: 'dm',
            direction: 'incoming',
            startedAt: Date.now(),
            connectedAt: 0,
            endedAt: 0,
            outcome: 'connecting',
            recorded: false,
        };
        this.addLogEntry({
            type: 'INFO',
            msg: `Принимаем звонок ${this.voice.roomId} от ${invite.from}`,
            ts: new Date().toLocaleTimeString(),
        });
        this.renderVoicePanel();
        // Ответ из уведомления может прийти раньше, чем сокет вебвью переподключится: без
        // открытого сокета `sendVoiceEvent` молча отбрасывает «принять», и звонящий
        // продолжает слушать гудки, пока у принявшего уже «Подключение…».
        if (!this.nativeSupports('voice') && typeof WebSocket !== 'undefined'
            && !(this.voice.socket && this.voice.socket.readyState === WebSocket.OPEN)) {
            await this.ensureVoiceSocketAlive({ reason: 'accept' });
        }
        this.sendVoiceEvent({
            type: 'voice_call_accept',
            roomId: invite.roomId,
            inviter: invite.from,
        });
        this.renderVoicePanel();
        try {
            await micStart;
            await this.syncVoicePeers();
        } catch (error) {
            this.addLogEntry({
                type: 'WARN',
                msg: error?.message || 'Не удалось подготовить микрофон для ответа на звонок',
                ts: new Date().toLocaleTimeString(),
            });
        }
    }

    async rejectIncomingCall() {
        const invite = this.voice.incomingInvite;
        if (!invite?.roomId || !invite?.from) return;
        this.voiceTrace('reject-incoming', { roomId: invite.roomId, from: invite.from });
        this.sendVoiceEvent({
            type: 'voice_call_reject',
            roomId: invite.roomId,
            inviter: invite.from,
        });
        if (invite.waiting) {
            // Declining a call that rang over another one leaves you in that one:
            // resetVoiceState here would have hung it up too.
            this.dismissWaitingInvite({ outcome: 'rejected', reason: 'declined' });
            return;
        }
        this.recordVoiceCallHistory({ outcome: 'rejected', endedAt: Date.now() });
        this.resetVoiceState({ preserveInvite: false });
    }

    // A DM invite that rings while this client is already in a call — a DM one or a
    // voice channel (see the voice_call_invite branch of handleVoiceEvent). It is kept
    // beside that session instead of inside it, so none of roomId/status/callTrack
    // describe it.
    // Вызов, на который отвечаем прямо сейчас (acceptIncomingCall ещё выходит из
    // разговора), закончился на той стороне: запоминаем исход, ответ не отправится.
    markAcceptingInviteEnded(roomId, outcome) {
        const invite = this.voice.acceptingInvite;
        if (!invite || String(invite.roomId || '').trim() !== String(roomId || '').trim()) return false;
        invite.endedWhileAccepting = outcome || 'cancelled';
        return true;
    }

    hasWaitingInvite(roomId = '') {
        const invite = this.voice.incomingInvite;
        if (!invite?.waiting) return false;
        const id = String(roomId || '').trim();
        return !id || String(invite.roomId || '').trim() === id;
    }

    // Whether anything is ringing right now — the ringtone and the incoming-call UI
    // key off this, not off status alone: a call ringing over another one leaves
    // status at that one's 'connected'.
    hasRingingIncomingInvite() {
        const invite = this.voice.incomingInvite;
        if (!invite?.roomId || !invite?.from) return false;
        return !!invite.waiting || this.voice.status === 'incoming';
    }

    inviteCallTrack(invite) {
        return {
            roomId: invite.roomId,
            peer: invite.from,
            roomType: 'dm',
            direction: 'incoming',
            startedAt: Number(invite.receivedAt) || Date.now(),
            connectedAt: 0,
            endedAt: 0,
            outcome: 'incoming',
            recorded: false,
        };
    }

    // Stops a waiting call without touching the one being talked on. `outcome`
    // writes the call-history row this device owns (declined here, missed, caller
    // cancelled); an invite answered or declined on another device passes none.
    dismissWaitingInvite({ outcome = '', reason = '' } = {}) {
        const invite = this.voice.incomingInvite;
        if (!invite?.waiting) return false;
        this.voice.incomingInvite = null;
        this.voiceDiag('waiting-invite-dismissed', { roomId: invite.roomId, from: invite.from, reason, outcome });
        if (outcome) {
            this.recordVoiceCallHistory({ outcome, endedAt: Date.now(), call: this.inviteCallTrack(invite) });
        }
        this.renderVoicePanel();
        return true;
    }

    // The ordinary ringing state: this call is now THE voice session. Used for a
    // fresh invite on an idle client, and for one that was ringing over a call that
    // has since ended some other way — it should keep ringing, not vanish
    // while the caller still waits.
    ringInviteAsIncomingCall(invite) {
        const roomId = String(invite?.roomId || '').trim();
        const from = String(invite?.from || '').trim();
        if (!roomId || !from) return;
        this.voice.incomingInvite = { roomId, from, roomType: 'dm' };
        this.voice.inviter = from;
        this.voice.callTrack = this.inviteCallTrack({ roomId, from, receivedAt: invite.receivedAt });
        this.voice.outgoingInvite = null;
        this.voice.status = 'incoming';
        this.notifyIncomingCall({ roomId, from });
    }

    // Звонок, пока на приложение не смотрят, — системным уведомлением. Раньше о нём знали
    // только панель звонка и рингтон внутри окна: свёрнутое приложение и фоновая вкладка
    // звенели (если звук вообще разрешён), но ничего не показывали.
    //  - macOS/Windows: SHOW_NOTIFICATION с attention — уведомление ОС плюс прыгающая
    //    иконка в доке / мигающая кнопка на панели задач;
    //  - браузер/PWA: уведомление с «Принять»/«Отклонить» (тот же tag, что у пуша звонка
    //    из server/src/push.rs, — они склеиваются в одно);
    //  - Android: ничего — там звонит уведомление-звонок из FCM (IncomingCall.kt), а это
    //    дало бы второе, обычное.
    notifyIncomingCall({ roomId, from }) {
        if (!roomId || !from || this.isAppAttended()) return;
        if (this._notifiedCallRoom === roomId) return;
        this._notifiedCallRoom = roomId;
        if (this.nativeBridge?.()?.transport === 'android') return;
        if (this.hasNativeBridge()) {
            this.postNativeMessage({
                type: NativeMessageTypes.SHOW_NOTIFICATION,
                sender: from,
                text: 'Входящий звонок',
                attachmentCount: 0,
                serverId: null,
                channelId: null,
                messageId: `call:${roomId}`,
                attention: true,
            });
            return;
        }
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        if (!navigator.serviceWorker?.ready) return;
        navigator.serviceWorker.ready
            .then(registration => registration.showNotification('Входящий звонок', {
                body: from,
                icon: './icon-192.png',
                badge: './icon-192.png',
                tag: `zali:call:${roomId}`,
                renotify: true,
                requireInteraction: true,
                vibrate: [400, 200, 400, 200, 400],
                actions: [
                    { action: 'accept', title: 'Принять' },
                    { action: 'decline', title: 'Отклонить' },
                ],
                data: { kind: 'call', roomId, from, sender: from },
            }))
            .catch(e => this.trace(`notifyIncomingCall failed: ${e?.message || e}`));
    }

    // Звонок перестал звонить (ответили, отклонили, пропущен) — убрать его уведомление
    // вкладки. Пуш звонка закрывает сам service worker, получив call_end.
    closeIncomingCallNotification() {
        const roomId = this._notifiedCallRoom;
        if (!roomId) return;
        this._notifiedCallRoom = null;
        if (this.hasNativeBridge() || !navigator.serviceWorker?.ready) return;
        navigator.serviceWorker.ready
            .then(registration => registration.getNotifications?.({ tag: `zali:call:${roomId}` }))
            .then(list => (list || []).forEach(notification => notification.close()))
            .catch(() => {});
    }

    // Кнопка в уведомлении о звонке: Android (IncomingCall.kt → NativeBridge) или service
    // worker (web/service-worker.js). Приложение могло только что запуститься: звонок
    // приходит снимком комнаты после подключения сокета (send_voice_room_snapshot_to_user),
    // поэтому ждём его, а не отвечаем на пустое место.
    async handleCallNotificationAction({ action = '', roomId = '', from = '' } = {}) {
        const room = String(roomId || '').trim();
        const caller = String(from || '').trim();
        if (caller && caller !== this.myName()) this.switchChat?.(caller);
        if (action !== 'accept' && action !== 'decline') return;
        this.voiceDiag('notification-action', { action, roomId: room });
        // Телефон лежал в кармане: сокет вебвью мог умереть, а звонок в приложение приедет
        // только снимком комнаты после нового подключения. Не ждать тика сторожа (до 40 с).
        this.kickBrowserVoiceSocket?.('call-notification');
        // Звонок живёт на сервере 60 с, а холодный запуск вебвью + вход + сокет на медленном
        // телефоне не укладывались в прежние 20 с — «Принять» молча ничего не делало.
        const deadline = Date.now() + 45000;
        while (Date.now() < deadline) {
            const invite = this.voice.incomingInvite;
            if (invite?.roomId && (!room || invite.roomId === room) && this.hasRingingIncomingInvite()) {
                if (action === 'accept') await this.acceptIncomingCall();
                else await this.rejectIncomingCall();
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        this.voiceDiag('notification-action-no-invite', { action, roomId: room }, 'WARN');
    }

    // Одна точка, где дорожки микрофона реально включаются и выключаются. `remember` —
    // это выбор человека (переживает выход из канала, см. _voiceMutedPref); мьют, который
    // поставило выключение звука, выбором не считается и вместе со звуком возвращается.
    setVoiceMuted(nextMuted, { remember = true } = {}) {
        const stream = this.voice.localStream;
        if (!stream) return false;
        for (const track of stream.getAudioTracks()) this.fadeVoiceMicTrack(track, !nextMuted);
        this.voice.muted = nextMuted;
        // Выбор человека переживает выход из канала: войдя в следующий, он должен
        // остаться без микрофона, а не заговорить сам (resetVoiceState сбрасывает
        // voice.muted, а запоминает выбор именно этот флаг).
        if (remember) this._voiceMutedPref = nextMuted;
        return true;
    }

    // Плавный мьют/размут (2026-12-14). Нативный микрофон (Mac, Windows: `__zaliFade` ставит
    // native_media.js) не обрывается и не включается рывком: мьют — затухание за
    // VOICE_MUTE_FADE_MS (40 мс до 2026-12-23 слышались обрывом), и только потом дорожка
    // выключается; размут — дорожка включается с нулевым усилением и за VOICE_UNMUTE_FADE_MS
    // выходит на полную. Размут посреди
    // затухания продолжает с текущего уровня. У дорожки движка (браузер, Android) усиления
    // нет — там по-прежнему сразу.
    static get VOICE_MUTE_FADE_MS() { return 120; }
    static get VOICE_UNMUTE_FADE_MS() { return 80; }

    fadeVoiceMicTrack(track, on) {
        clearTimeout(track.__zaliMuteTimer);
        track.__zaliMuteTimer = 0;
        const fade = typeof track.__zaliFade === 'function' ? track.__zaliFade : null;
        if (!fade) {
            track.enabled = on;
            return;
        }
        if (on) {
            if (!track.enabled) fade(0, 0);
            track.enabled = true;
            fade(1, ZaliInterface.VOICE_UNMUTE_FADE_MS);
            return;
        }
        if (!track.enabled) return;
        fade(0, ZaliInterface.VOICE_MUTE_FADE_MS);
        // Запас на очередь кадров: дорожка выключается, когда затухание уже ушло. Потом усиление
        // возвращается к 1 — глушит уже `enabled`: клон дорожки («Послушать себя» в звонке
        // мьютит звонок) берёт те же кадры и иначе слышал бы тишину.
        track.__zaliMuteTimer = setTimeout(() => {
            track.__zaliMuteTimer = 0;
            if (!this.voice.muted || this.voiceMicTrack() !== track) return;
            track.enabled = false;
            fade(1, 0);
        }, ZaliInterface.VOICE_MUTE_FADE_MS + 40);
    }

    toggleVoiceMute() {
        // Человек сам решил за микрофон — выключение звука больше не вправе его вернуть.
        this._voiceMutedByDeafen = false;
        // Самопрослушивание держит микрофон заглушённым; нажатие «микрофон» — это
        // «хочу говорить»: слушать себя прекращаем, а мьют переворачивает ниже.
        if (this._selfListen) this.stopSelfListen({ restoreMute: false });
        // «Наушники» выключили — выключился и микрофон. Нажатие на микрофон тогда значит «хочу
        // говорить», а говорить, не слыша, нельзя: звук возвращается вместе с микрофоном (как в
        // Discord). Раньше оживал один микрофон, а звук оставался выключенным.
        const wasDeafened = !!this.voice.deafened;
        if (wasDeafened) {
            this.voice.deafened = false;
            this.applyVoiceDeafenState();
        }
        if (!this.setVoiceMuted(wasDeafened ? false : !this.voice.muted)) {
            if (wasDeafened) this.renderVoicePanel();
            return;
        }
        this.renderVoicePanel();
        // Размут не должен «получаться» только на экране: дорожка могла умереть (оболочка
        // закрыла нативный микрофон, устройство пропало) — тогда переоткрываем её сейчас,
        // а не ждём, пока человек перезайдёт в звонок.
        this.traceVoiceMicState('mute-toggle');
        if (!this.voice.muted && !this.voiceMicTrackAlive()) void this.recoverVoiceMic('unmute-dead-track');
    }

    voiceMicTrack() {
        return this.voice.localStream?.getAudioTracks?.()[0] || null;
    }

    voiceMicTrackAlive() {
        const track = this.voiceMicTrack();
        return !!track && track.readyState === 'live';
    }

    // Журнал для разбора «мьют/размьют не сработал»: что видит страница и что отправляет каждый пир.
    traceVoiceMicState(event) {
        try {
            const track = this.voiceMicTrack();
            const senders = [];
            for (const [peer, entry] of this.voice.peerConnections?.entries?.() || []) {
                const t = entry.audioSender?.track;
                senders.push(`${peer}:${t ? `${t.readyState}:${t.enabled ? 'on' : 'off'}${t === track ? '' : ':other'}` : 'none'}`);
            }
            this.voiceTrace(event, {
                muted: !!this.voice.muted,
                track: track ? `${track.readyState}:${track.enabled ? 'on' : 'off'}` : 'none',
                senders: senders.join(',').slice(0, 300),
            }, track && track.readyState === 'live' ? 'INFO' : 'WARN');
        } catch (e) { /* журнал не должен ломать мьют */ }
    }

    // Следим, чтобы микрофон звонка не умер молча: оболочка закрывает нативный поток
    // (пропало устройство по умолчанию, транспорт закрыт), и без нового захвата собеседники
    // слышат тишину, хотя кнопка «микрофон» послушно переключается.
    watchVoiceMicTrack(track) {
        if (!track || track.__zaliMicWatched) return;
        track.__zaliMicWatched = true;
        const epoch = this._voiceResetEpoch || 0;
        track.addEventListener('ended', () => {
            // Конец звонка тоже гасит дорожки (и шлёт им 'ended') — тогда эпоха уже выросла.
            if ((this._voiceResetEpoch || 0) !== epoch) return;
            if (this.voiceMicTrack() !== track || !this.voice.roomId) return;
            this.voiceDiag('mic-track-ended', { muted: !!this.voice.muted }, 'WARN');
            void this.recoverVoiceMic('track-ended');
        });
    }

    // Новый микрофон взамен мёртвого: тот же путь, что при смене устройства (оболочка → движок),
    // дорожка встаёт во все исходящие соединения, мьют сохраняется.
    async recoverVoiceMic(reason = '') {
        if (this._voiceMicRecovering || !this.voice.localStream || !this.voice.roomId) return false;
        if (this.voiceMicTrackAlive()) return true;
        this._voiceMicRecovering = true;
        const epoch = this._voiceResetEpoch || 0;
        try {
            let fresh = await this.tryNativeMicStream(this.audioPrefs?.micDeviceId || '');
            if (!fresh) fresh = await navigator.mediaDevices.getUserMedia({ audio: this.micAudioConstraints(), video: false });
            const track = fresh?.getAudioTracks?.()[0];
            const stream = this.voice.localStream;
            if (!track || !stream || (this._voiceResetEpoch || 0) !== epoch) {
                fresh?.getTracks?.().forEach(t => { try { t.stop(); } catch (e) {} });
                return false;
            }
            track.enabled = !this.voice.muted;
            for (const entry of this.voice.peerConnections.values()) {
                if (entry.audioSender) {
                    try { await entry.audioSender.replaceTrack(track); } catch (e) {}
                }
            }
            const old = this.voiceMicTrack();
            if (old) {
                stream.removeTrack(old);
                try { old.stop(); } catch (e) {}
            }
            stream.addTrack(track);
            this.watchVoiceMicTrack(track);
            this.ensureMeterEntry?.('local', stream);
            this.voiceDiag('mic-recovered', { reason, muted: !!this.voice.muted }, 'SUCCESS');
            this.renderVoicePanel();
            return true;
        } catch (error) {
            this.voiceDiag('mic-recover-failed', { reason, error: error?.message || String(error) }, 'ERROR');
            this.addLogEntry({ type: 'ERROR', msg: this.describeMicError?.(error) || 'Не удалось вернуть микрофон', ts: new Date().toLocaleTimeString() });
            return false;
        } finally {
            this._voiceMicRecovering = false;
        }
    }

    // "Deafen": silences everything coming FROM the call (remote mic + remote
    // camera audio track), independent of our own mic mute. Applied to every
    // live element immediately, and to each newly attached remote audio/video
    // element going forward (see attachRemoteAudioElement / mountVoiceVideoElements).
    //
    // Как в Discord: пока «наушники» выключены, микрофон тоже выключен (слушать
    // не можешь — отвечать нечем). Включаешь звук — микрофон возвращается, но только
    // если его выключили мы, а не человек до этого.
    toggleVoiceDeafen() {
        const deafen = !this.voice.deafened;
        this.voice.deafened = deafen;
        if (deafen) {
            if (!this.voice.muted && this.setVoiceMuted(true, { remember: false })) {
                this._voiceMutedByDeafen = true;
            }
        } else if (this._voiceMutedByDeafen) {
            this._voiceMutedByDeafen = false;
            if (this.voice.muted) this.setVoiceMuted(false, { remember: false });
        }
        this.applyVoiceDeafenState();
        this.renderVoicePanel();
    }

    // Remote <video> elements are always muted (see attachRemoteVoiceVideo) —
    // playback audio comes solely from the per-peer <audio> element created in
    // attachRemoteVoiceStream, so that's the only sink deafen needs to touch.
    applyVoiceDeafenState() {
        const deafened = !!this.voice.deafened;
        for (const audio of this.voice.remoteAudios.values()) {
            try {
                if (deafened) this.fadeOutMedia(audio);
                else { this.stopMediaFade(audio); audio.muted = false; }
            } catch (e) {}
        }
        // Усиленный путь (prefs.js, applyRemoteBoost) идёт мимо элемента — глушим и его.
        for (const peer of this.voice.remoteAudios.keys()) this.applyRemoteBoost(peer);
        // Звук чужих демонстраций играет из их <video>: «Звук» глушит и его.
        for (const peer of this.voice.remoteScreens.keys()) this.applyScreenVolume(peer);
    }

    // «Отменить» исходящий, пока собеседник не ответил: из шапки чата, из
    // полосы над вкладками и из панели — одно действие.
    cancelOutgoingVoiceCall() {
        const invite = this.voice.outgoingInvite;
        if (invite?.roomId && invite?.target) {
            this.sendVoiceEvent({
                type: 'voice_call_cancel',
                roomId: invite.roomId,
                target: invite.target,
            });
        }
        this.recordVoiceCallHistory({ outcome: 'cancelled', endedAt: Date.now() });
        this.resetVoiceState({ preserveInvite: false });
    }

    // Collapsed top bar <-> fullscreen grid. Purely a local UI toggle — it does
    // not touch tracks or connections, so it's safe to flip mid-call.
    toggleVoiceCallExpanded() {
        this.voice.expanded = !this.voice.expanded;
        this.renderVoicePanel();
    }

    // Called from every "the user navigated somewhere else" entry point
    // (switchChat, setActiveChannel, setActiveServer, and the Hub/ZaliCoin/
    // Settings tab openers) so the fullscreen call grid never keeps covering
    // the screen for a chat/channel/tab the user just left. The call itself
    // (and the collapsed bar) is untouched — only the expanded/collapsed flag.
    collapseActiveCallView() {
        if (!this.voice.expanded) return;
        this.voice.expanded = false;
        this.renderVoicePanel();
    }

    // Way back to the call from the strip. A channel call lives in its voice
    // channel, whose view IS the call interface. A DM call has no room view of
    // its own, so it opens the conversation with the fullscreen grid on top.
    openActiveVoiceCall() {
        const roomType = String(this.voice.roomType || '').trim();
        if (roomType === 'channel') {
            const sid = String(this.voice.serverId || '').trim();
            const cid = String(this.voice.channelId || '').trim();
            if (!sid || !cid) return;
            if (this.S.navMode !== 'servers' || this.S.activeServer !== sid) {
                this.setActiveServer(sid);
            }
            this.setActiveChannel(cid);
            this.ensureChatViewOpen();
            this.renderVoicePanel();
            return;
        }
        if (roomType === 'dm') {
            const peer = this.voiceDmCallPeer();
            if (peer) this.switchChat(peer);
            else this.ensureChatViewOpen();
            // After switchChat: it collapses the grid on the way in.
            this.voice.expanded = true;
            this.renderVoicePanel();
        }
    }

    formatCallClock(ms) {
        const total = Math.max(0, Math.round(Number(ms) || 0) / 1000) | 0;
        const mm = Math.floor(total / 60);
        const ss = String(total % 60).padStart(2, '0');
        return `${mm}:${ss}`;
    }

    // Ticks the bar/expanded-header timer text once a second without going
    // through renderVoicePanel — a full innerHTML rebuild every second would
    // tear down and remount the <video> elements mid-call for no reason.
    startVoiceCallBarTimer() {
        if (this.voice.barTimerInterval) return;
        const tick = () => {
            const since = Number(this.voice.activeSince || 0);
            if (!since) return;
            const label = this.formatCallClock(Date.now() - since);
            const expanded = document.getElementById('voiceCallExpandedTimer');
            if (expanded) expanded.textContent = label;
            // Компактный звонок рисуется сразу в двух местах (титлбар и полоса
            // на телефоне) — таймеры там помечены атрибутом, а не id.
            this.fillVoiceCallTimers?.();
        };
        tick();
        this.voice.barTimerInterval = setInterval(tick, 1000);
    }

    stopVoiceCallBarTimer() {
        if (this.voice.barTimerInterval) {
            clearInterval(this.voice.barTimerInterval);
            this.voice.barTimerInterval = 0;
        }
    }

    // Время карточки — всегда ISO-строка. Браузерный путь приёма отдаёт время
    // числом миллисекунд (WASM unpack × 1000), а String(1791571697000) не
    // разбирается датой: карточка показывала «Invalid Date» и сортировалась мимо.
    callRecordTimestamp(value, fallback = '') {
        const raw = typeof value === 'number' || /^\d+$/.test(String(value || '').trim())
            ? Number(value)
            : Date.parse(String(value || ''));
        if (Number.isFinite(raw) && raw > 0) return new Date(raw).toISOString();
        const alt = Date.parse(String(fallback || ''));
        return new Date(Number.isFinite(alt) ? alt : Date.now()).toISOString();
    }

    callRecordMessageId(roomId) {
        return `call-${String(roomId || '').trim()}`;
    }

    // Human-readable summary that also goes into `text`. Older clients (and any
    // client that does not understand the structured payload) show this instead of
    // an empty bubble, so the record degrades to a readable line rather than to
    // nothing.
    formatCallSummary(callInfo, direction) {
        const outcome = String(callInfo?.outcome || '').trim();
        const ms = Number(callInfo?.durationMs || 0);
        if (outcome === 'missed') return direction === 'outgoing' ? 'Вызов без ответа' : 'Пропущенный звонок';
        if (outcome === 'rejected') return direction === 'outgoing' ? 'Вызов отклонён' : 'Отклонённый звонок';
        // Written when the client gives up on a call it can no longer recover (every
        // link exhausted, or the room gone from the server). Without its own label it
        // rendered as an ordinary completed call whose duration counted the whole
        // dead stretch — "Исходящий звонок · 8:30" for eight minutes of silence.
        if (outcome === 'failed') {
            if (!ms) return 'Звонок прерван';
            const totalFailed = Math.round(ms / 1000);
            return `Звонок прерван · ${Math.floor(totalFailed / 60)}:${String(totalFailed % 60).padStart(2, '0')}`;
        }
        if (!ms) return direction === 'outgoing' ? 'Исходящий звонок' : 'Входящий звонок';
        const total = Math.round(ms / 1000);
        const mm = Math.floor(total / 60);
        const ss = String(total % 60).padStart(2, '0');
        const label = direction === 'outgoing' ? 'Исходящий звонок' : 'Входящий звонок';
        return `${label} · ${mm}:${ss}`;
    }

    sendCallRecordMessage(message) {
        const peer = String(message?.call?.peer || '').trim();
        if (!peer || !message?.call) return;
        let payload = '';
        try {
            payload = JSON.stringify(message.call);
        } catch (e) {
            return;
        }
        this.enqueuePendingOutbox({
            clientId: message.id,
            sender: this.myName(),
            receiver: peer,
            text: this.formatCallSummary(message.call, message.call.direction),
            call: payload,
            attachments: [],
            timestamp: message.timestamp,
        });
        this.flushPendingOutbox();
    }

    // Incoming counterpart. Direction is derived locally from who sent it rather
    // than trusted from the payload: the sender wrote 'outgoing' from its own point
    // of view, and for the receiver the very same call is incoming.
    parseCallRecordPayload(payload) {
        const raw = String(payload?.call || '').trim();
        if (!raw) return null;
        let parsed = null;
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            this.trace('parseCallRecordPayload invalid json');
            return null;
        }
        if (!parsed || typeof parsed !== 'object' || !String(parsed.roomId || '').trim()) return null;
        return parsed;
    }

    // Запись о звонке, отправленная браузерным клиентом до исправления
    // browserSendMessage: в архиве только текст-сводка (formatCallSummary), поля
    // call нет. Узнаётся по clientId «call-<roomId>» плюс тексту ровно одной из
    // сводок — обычное сообщение с таким clientId не бывает. Восстанавливаем то,
    // что из сводки следует: исход и длительность (с точностью до секунды).
    legacyCallRecordFromText(payload) {
        if (!payload || String(payload.call || '').trim()) return null;
        const clientId = String(payload.clientId || payload.client_id || '').trim();
        if (!clientId.startsWith('call-')) return null;
        const roomId = clientId.slice('call-'.length);
        const text = String(payload.text || '').trim();
        if (!roomId || !text) return null;
        const duration = (m, s) => (Number(m) * 60 + Number(s)) * 1000;
        let outcome = '';
        let durationMs = 0;
        let match = null;
        if ((match = text.match(/^(?:Исходящий|Входящий) звонок(?: · (\d+):(\d{2}))?$/))) {
            outcome = 'completed';
            if (match[1] != null) durationMs = duration(match[1], match[2]);
        } else if (text === 'Вызов без ответа' || text === 'Пропущенный звонок') {
            outcome = 'missed';
        } else if (text === 'Вызов отклонён' || text === 'Отклонённый звонок') {
            outcome = 'rejected';
        } else if ((match = text.match(/^Звонок прерван(?: · (\d+):(\d{2}))?$/))) {
            outcome = 'failed';
            if (match[1] != null) durationMs = duration(match[1], match[2]);
        } else {
            return null;
        }
        const endMs = Date.parse(this.callRecordTimestamp(payload.timestamp));
        return {
            roomId,
            outcome,
            durationMs,
            endedAt: new Date(endMs).toISOString(),
            startedAt: new Date(endMs - durationMs).toISOString(),
            connectedAt: durationMs ? new Date(endMs - durationMs).toISOString() : '',
        };
    }

    // Строки истории/кеша, которые на самом деле записи о звонке, а рисовались
    // обычным текстом («Вызов отклонён») рядом с карточкой того же звонка:
    // с полем call (JSON) без kind 'call' — сводятся в карточку; без поля call,
    // но с clientId карточки — удаляются как эхо. true — если что-то поменялось.
    collapseCallRecordRows(arr) {
        if (!Array.isArray(arr) || !arr.length) return false;
        const me = String(this.myName() || '').trim();
        let changed = false;
        for (let i = arr.length - 1; i >= 0; i -= 1) {
            const row = arr[i];
            if (!row || row.kind === 'call') continue;
            const info = (typeof row.call === 'string' && row.call)
                ? this.parseCallRecordPayload(row)
                : this.legacyCallRecordFromText(row);
            if (!info) continue;
            const id = this.callRecordMessageId(info.roomId);
            const sender = String(row.sender || '').trim();
            const receiver = String(row.receiver || '').trim();
            const peer = sender === me ? receiver : sender;
            const card = {
                id,
                clientId: id,
                kind: 'call',
                sender,
                receiver,
                text: '',
                attachments: [],
                timestamp: this.callRecordTimestamp(row.timestamp, info.endedAt),
                status: 'sent',
                call: { ...info, peer, direction: sender === me ? 'outgoing' : 'incoming' },
            };
            const existing = arr.findIndex((m, j) => j !== i && m
                && (String(m.id || '').trim() === id || String(m.clientId || '').trim() === id));
            arr.splice(i, 1);
            if (existing >= 0) {
                const at = existing > i ? existing - 1 : existing;
                arr[at] = { ...card, ...arr[at], call: { ...card.call, ...(arr[at].call || {}) } };
            } else {
                arr.push(card);
            }
            changed = true;
        }
        // Эхо собственной записи с сервера: история отдаёт её без поля call,
        // только текстом-сводкой, но с clientId = id карточки (call-<roomId>).
        // Отправленная запись не бывает «отправляется», поэтому обычная склейка
        // по clientId её не находит, и текст ложился рядом с карточкой.
        const cardIds = new Set();
        for (const m of arr) {
            if (!m || m.kind !== 'call') continue;
            const id = String(m.id || '').trim();
            // Карточки из кеша до исправления — без clientId: без него эхо не
            // склеится и при следующей загрузке истории.
            if (!m.clientId && id.startsWith('call-')) {
                m.clientId = id;
                changed = true;
            }
            cardIds.add(id);
            cardIds.add(String(m.clientId || '').trim());
        }
        for (let i = arr.length - 1; i >= 0; i -= 1) {
            const row = arr[i];
            if (!row || row.kind === 'call') continue;
            const clientId = String(row.clientId || row.client_id || '').trim();
            if (clientId.startsWith('call-') && cardIds.has(clientId)) {
                arr.splice(i, 1);
                changed = true;
            }
        }
        if (changed) arr.sort((a, b) => this.compareMessagesByTime(a, b));
        return changed;
    }

    applyCallRecordMessage(callInfo, payload) {
        const me = String(this.myName() || '').trim();
        const sender = String(payload?.sender || '').trim();
        const receiver = String(payload?.receiver || '').trim();
        const peer = sender === me ? receiver : sender;
        if (!peer) return;
        const direction = sender === me ? 'outgoing' : 'incoming';
        const id = this.callRecordMessageId(callInfo.roomId);
        const message = {
            id,
            clientId: id,
            kind: 'call',
            sender,
            receiver,
            text: '',
            attachments: [],
            timestamp: this.callRecordTimestamp(payload?.timestamp, callInfo.endedAt),
            call: { ...callInfo, peer, direction },
        };
        this.initChat(peer);
        const arr = this.S.chats[peer];
        const index = arr.findIndex(m => String(m.id || '').trim() === id
            || String(m.clientId || '').trim() === id);
        if (index >= 0) arr[index] = { ...arr[index], ...message };
        else arr.push(message);
        arr.sort((a, b) => this.compareMessagesByTime(a, b));
        // Карточки звонков идут в потоке истории по одной: полный проход по кешу на каждую
        // был ~35 мс (×6) за запись. Сохранение схлопывается в одно.
        this.scheduleSaveStoredMessageCache();
        this.trace(`applyCallRecordMessage peer=${peer} direction=${direction} roomId=${callInfo.roomId}`);
        this.renderContacts();
        if (this.S.navMode === 'dm' && this.S.current === peer) this.scheduleRenderMessages();
    }

    // `call` defaults to the live session's track; a call that rang over a voice
    // channel never became the session, so it passes its own (inviteCallTrack).
    recordVoiceCallHistory({ outcome = 'completed', endedAt = Date.now(), call = this.voice.callTrack } = {}) {
        if (!call || call.recorded || call.roomType === 'channel') return;
        const peer = String(call.peer || this.voice.targetUser || this.voice.inviter || '').trim();
        if (!peer) return;
        const direction = String(call.direction || '').trim() || 'outgoing';
        const startMs = Number(call.connectedAt || call.startedAt || endedAt) || endedAt;
        const endMs = Number(endedAt || Date.now()) || Date.now();
        const durationMs = Math.max(0, endMs - startMs);
        const message = {
            // Stable across both participants and all their devices: the room id
            // identifies one call, so the local row and the one that arrives over the
            // wire collapse into a single entry instead of duplicating.
            id: this.callRecordMessageId(call.roomId || `${peer}-${endMs}`),
            // clientId — тот же: запись уходит в outbox с ним, и эхо с сервера
            // (история отдаёт его текстом-сводкой без поля call) склеивается с
            // этой карточкой в finalizePendingMessage, а не ложится рядом текстом.
            clientId: this.callRecordMessageId(call.roomId || `${peer}-${endMs}`),
            kind: 'call',
            sender: direction === 'outgoing' ? this.myName() : peer,
            receiver: direction === 'outgoing' ? peer : this.myName(),
            text: '',
            attachments: [],
            timestamp: new Date(endMs).toISOString(),
            call: {
                roomId: call.roomId || '',
                peer,
                direction,
                outcome,
                startedAt: new Date(startMs).toISOString(),
                connectedAt: call.connectedAt ? new Date(call.connectedAt).toISOString() : '',
                endedAt: new Date(endMs).toISOString(),
                durationMs,
            },
        };
        const convo = peer;
        this.initChat(convo);
        const arr = this.S.chats[convo];
        // Dedupe on the room-derived id, not on a rendered-content key: the same call
        // can be written here locally AND arrive over the wire from the other side,
        // and those two differ in text and sender casing while being the same call.
        const existingIndex = arr.findIndex(m => String(m.id || '').trim() === message.id
            || String(m.clientId || '').trim() === message.id);
        if (existingIndex >= 0) {
            arr[existingIndex] = { ...arr[existingIndex], ...message };
        } else {
            arr.push(message);
            arr.sort((a, b) => this.compareMessagesByTime(a, b));
        }
        call.recorded = true;
        if (this.voice.callTrack === call) this.voice.callTrack = null;
        // Звонок, который клиент бросил, исчерпав все попытки восстановить связь, —
        // автоматический отчёт: голосовая диагностика этого звонка ещё в кольце.
        if (outcome === 'failed') {
            void this.sendDiagnosticReport('voice_failed', {
                call: { ...message.call, rebuilds: Number(this.voice.rebuilds || 0) },
            });
        }
        this.saveStoredMessageCache();
        // The caller owns the record and is the one that sends it, so exactly one
        // copy travels. The callee keeps its local row for instant feedback and lets
        // the incoming copy upsert onto the same id. Until this existed the record
        // was never sent anywhere at all: it lived only in this device's cache, so
        // neither the peer nor the account's own other devices ever saw it.
        if (direction === 'outgoing') {
            this.sendCallRecordMessage(message);
        }
        this.renderContacts();
        if (this.S.navMode === 'dm' && this.S.current === convo) {
            this.scheduleRenderMessages();
        }
    }
});
