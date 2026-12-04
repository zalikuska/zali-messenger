// --- ZaliInterface: «Печатает…» в личке (server/src/activity.rs::relay_typing). ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Отправка: пока в поле ввода лички есть текст, раз в TYPING_REPORT_MS уходит
// `client_typing {to, typing:true}`; опустело поле или сообщение ушло — `typing:false`.
// Приём: сервер присылает `user_typing {from, typing}`; в шапке лички вместо «в сети»
// горит «печатает…», пока идут кадры, и гаснет само через TYPING_EXPIRE_MS — если
// «перестал» потерялось (закрыли вкладку, пропал сокет). Приход сообщения от этого
// человека гасит статус сразу (receiveMessage → clearRemoteTyping).
//
// Только личка: у каналов серверов получателей десятки, а у лички — один.
// Старый сервер тип `client_typing` не знает и молча игнорирует — облачка просто нет.
ZaliMixin(ZaliInterface, class {
    // ------------------------------------------------------------
    // Свой набор → собеседнику
    // ------------------------------------------------------------

    /** Вызывается из обработчика `input` поля сообщения. */
    reportTypingInput() {
        const inp = document.getElementById('msgInput');
        if (!inp || this.S.navMode === 'servers' || this.S.editDraft) return;
        const peer = String(this.S.current || '').trim();
        if (!peer || !this.S.session?.token) return;
        if (!String(inp.value || '').trim()) {
            this.stopTypingReport();
            return;
        }
        const now = Date.now();
        if (this._typingSentTo === peer && now - Number(this._typingSentAt || 0) < ZaliInterface.TYPING_REPORT_MS) return;
        // Сменили собеседника посреди набора — прежнему сказать, что мы ушли.
        if (this._typingSentTo && this._typingSentTo !== peer) this.stopTypingReport();
        if (!this.sendClientActivityFrame?.({ type: 'client_typing', to: peer, typing: true })) return;
        this._typingSentTo = peer;
        this._typingSentAt = now;
    }

    /** Поле опустело, сообщение отправлено, чат сменился. */
    stopTypingReport() {
        const peer = this._typingSentTo;
        this._typingSentTo = '';
        this._typingSentAt = 0;
        if (!peer) return;
        this.sendClientActivityFrame?.({ type: 'client_typing', to: peer, typing: false });
    }

    // ------------------------------------------------------------
    // Сервер → облачко
    // ------------------------------------------------------------

    typingMap() {
        if (!this._remoteTyping || typeof this._remoteTyping !== 'object') this._remoteTyping = {};
        return this._remoteTyping;
    }

    handleTypingRealtime(payload) {
        const from = String(payload?.from || '').trim();
        if (!from || from === (this.myName?.() || '')) return;
        const map = this.typingMap();
        if (payload.typing === false) delete map[from];
        else map[from] = Date.now() + ZaliInterface.TYPING_EXPIRE_MS;
        this.syncTypingCloud();
    }

    clearRemoteTyping(from) {
        const name = String(from || '').trim();
        if (!name || !this._remoteTyping || !(name in this._remoteTyping)) return;
        delete this._remoteTyping[name];
        this.syncTypingCloud();
    }

    /** Кто из собеседников сейчас печатает в открытой личке. */
    isPeerTyping() {
        if (this.S.navMode === 'servers') return false;
        const peer = String(this.S.current || '').trim();
        const until = peer ? this.typingMap()[peer] : 0;
        return !!until && until > Date.now();
    }

    /** Строка под именем в шапке лички, пока собеседник печатает: вместо «в сети». */
    typingHeaderHTML(peer) {
        if (!peer || !this.isPeerTyping()) return '';
        return '<span class="chat-hdr-presence is-typing">печатает<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span></span>';
    }

    syncTypingCloud() {
        const map = this.typingMap();
        const now = Date.now();
        for (const name of Object.keys(map)) if (map[name] <= now) delete map[name];
        // Печатает ли собеседник, показываем в строке под именем в шапке (вместо «в сети»).
        // Шапку перерисовываем только при смене состояния, а не на каждом тике таймера.
        const show = this.isPeerTyping();
        if (show !== !!this._typingHeaderShown) {
            this._typingHeaderShown = show;
            if (this.S.navMode !== 'servers' && this.S.current) {
                this.updateChatHeaderCryptoKey({ peer: this.S.current });
            }
        }
        // Таймер нужен, только пока кто-то печатает: гасит статус по сроку и
        // подхватывает смену чата (switchChat его не вызывает).
        if (Object.keys(map).length) {
            if (!this._typingTimer) this._typingTimer = setInterval(() => this.syncTypingCloud(), 500);
        } else if (this._typingTimer) {
            clearInterval(this._typingTimer);
            this._typingTimer = null;
        }
    }
});

ZaliInterface.TYPING_REPORT_MS = 3000;
ZaliInterface.TYPING_EXPIRE_MS = 6000;
