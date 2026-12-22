// --- ZaliInterface: Ответы, редактирование и удаление сообщений. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    // ---- Reply quotes -------------------------------------------------
    //
    // A quote is a *snapshot* taken at send time and carried inside the
    // encrypted archive (MessageContent.reply in core/src/net.rs), not a
    // pointer resolved at render time. That is what lets a reply still show
    // what it answered after the original is deleted, edited, or simply scrolled
    // out of the loaded history window.

    /** Longest quote excerpt carried in an archive. */
    static get REPLY_QUOTE_MAX_CHARS() { return 280; }

    /** Builds the payload stored in the archive for a reply to `msg`. */
    buildReplyQuote(msg) {
        if (!msg || typeof msg !== 'object') return null;
        const id = String(msg.id || msg.clientId || '').trim();
        const sender = String(msg.sender || '').trim();
        if (!id || !sender) return null;
        const attachments = this.normalizeAttachments(msg.attachments);
        const text = String(this.coinCardSummary(msg.text) || msg.text || '').trim().slice(0, ZaliInterface.REPLY_QUOTE_MAX_CHARS);
        // Цитата уходит внутрь архива комментария: у поста канала автор в ней — «@channel», а не логин.
        const anonSender = this.spacePackSender(msg.serverId, msg.channelId, sender);
        return { id, sender: anonSender, text, attachmentCount: attachments.length };
    }

    /**
     * Parses the archive's `reply` field. Accepts an already-parsed object too,
     * because the local echo of our own outgoing message never round-trips
     * through JSON.
     */
    normalizeReplyQuote(value) {
        if (!value) return null;
        let parsed = value;
        if (typeof value === 'string') {
            const raw = value.trim();
            if (!raw) return null;
            try {
                parsed = JSON.parse(raw);
            } catch (e) {
                // A malformed quote must not take the whole bubble down with it.
                this.trace('normalizeReplyQuote invalid json');
                return null;
            }
        }
        if (!parsed || typeof parsed !== 'object') return null;
        const sender = String(parsed.sender || '').trim();
        if (!sender) return null;
        return {
            id: String(parsed.id || '').trim(),
            sender,
            text: String(parsed.text || '').slice(0, ZaliInterface.REPLY_QUOTE_MAX_CHARS),
            attachmentCount: Number(parsed.attachmentCount || 0) || 0,
            // Комментарий канала: пост, под которым он стоит (spaces.js).
            ...(parsed.root ? { root: String(parsed.root).trim() } : {}),
        };
    }

    /** One-line preview of a quoted message, for both the bubble and the composer bar. */
    replyQuotePreview(quote) {
        const text = String(quote?.text || '').replace(/\s+/g, ' ').trim();
        if (text) return text;
        const count = Number(quote?.attachmentCount || 0) || 0;
        if (count > 0) return count === 1 ? 'Вложение' : `Вложения (${count})`;
        return 'Сообщение';
    }

    renderReplyQuote(msg) {
        const quote = this.normalizeReplyQuote(msg?.reply);
        if (!quote) return '';
        // Внутри ветки все комментарии отвечают на один пост — цитата в каждом пузыре лишняя.
        if (quote.id && quote.id === this.activeSpaceThread?.()?.postId) return '';
        // Цитату собирает отвечающий, и автора с текстом в ней можно выдумать
        // («Администрация: переведи…» над своим сообщением). Если оригинал есть
        // в истории — показываем его настоящего автора и текст (аудит 2026-11-19).
        const original = quote.id ? this.findMessageById(quote.id)?.msg : null;
        if (original) {
            const real = this.buildReplyQuote(original);
            if (real) {
                quote.sender = real.sender;
                quote.text = real.text;
                quote.attachmentCount = real.attachmentCount;
            }
        }
        // data-reply-target drives the click-to-scroll below; absent when the
        // original is not in this client's history at all.
        const target = quote.id ? ` data-reply-target="${this.esc(quote.id)}"` : '';
        return `<div class="msg-quote"${target} role="button" tabindex="0">
            <span class="msg-quote-author">${this.esc(this.messageSenderLabel(quote.sender))}</span>
            <span class="msg-quote-text">${this.esc(this.replyQuotePreview(quote))}</span>
        </div>`;
    }

    startReplyToMessage(messageId) {
        const found = this.findMessageById(messageId);
        if (!found) return;
        const quote = this.buildReplyQuote(found.msg);
        if (!quote) return;
        // Replying while editing would be ambiguous — the edit wins its own bar,
        // so starting a reply ends the edit.
        this.S.editDraft = null;
        this.S.replyDraft = quote;
        this.renderComposerContext();
        const input = document.getElementById('msgInput');
        if (input) input.focus();
    }

    /** Прокручивает к исходному сообщению цитаты и обводит его свечением. */
    scrollToMessage(messageId) {
        const id = String(messageId || '').trim();
        if (!id) return false;
        const box = document.getElementById('msgs');
        const find = () => box?.querySelector(`.msg[data-message-id="${CSS.escape(id)}"]`);
        // Уходим от низа по своей воле: иначе закрепление внизу стягивало ленту обратно.
        this._bottomIntent = false;
        const glow = () => this.glowMessage(find());
        if (find()) {
            this.glideToMessage(id, box, find, glow);
            return true;
        }
        if (!this.mountMessageForJump(id, box)) {
            this.addLogEntry({ type: 'INFO', msg: 'Исходное сообщение не загружено в этом чате', ts: new Date().toLocaleTimeString() });
            return false;
        }
        // Сотни строк не пролистать: новое место мягко въезжает сверху, свечение — следом.
        this._messageGlideStop?.();
        if (!this.prefersReducedMotion()) {
            box.animate?.([{ opacity: 0, transform: 'translateY(-24px)' }, { opacity: 1, transform: 'none' }], { duration: 320, easing: 'cubic-bezier(.2,.8,.2,1)' });
        }
        setTimeout(glow, 180);
        return true;
    }

    /**
     * Плавно подвозит сообщение к середине экрана. Не scrollIntoView({behavior:'smooth'}):
     * тот едет к месту, посчитанному в начале, а по дороге окно ленты перестраивается и
     * высоты строк уточняются — прокрутка останавливалась мимо. Здесь цель берётся с
     * живого узла каждый кадр. Палец, колесо или клавиша прерывают движение.
     */
    glideToMessage(id, box, find, done) {
        this._messageGlideStop?.();
        // Сколько ещё ехать; у края ленты середина недостижима — едем до края.
        const remaining = (node) => {
            const b = box.getBoundingClientRect();
            const r = node.getBoundingClientRect();
            const lead = Math.max(b.height * 0.12, (b.height - r.height) / 2);
            const top = box.scrollTop + (r.top - b.top) - lead;
            return Math.max(0, Math.min(top, box.scrollHeight - box.clientHeight)) - box.scrollTop;
        };
        const settle = (node) => {
            const off = node.getBoundingClientRect().top - box.getBoundingClientRect().top;
            this.applyScrollRestore(box, { id, off });
        };
        const total = remaining(find());
        if (this.prefersReducedMotion() || document.hidden || Math.abs(total) < 2) {
            this.markProgrammaticScroll();
            box.scrollTop += total;
            settle(find());
            done();
            return;
        }
        const duration = Math.max(280, Math.min(720, 240 + Math.abs(total) * 0.22));
        const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
        const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
        let raf = 0;
        const stop = () => {
            cancelAnimationFrame(raf);
            for (const type of inputs) window.removeEventListener(type, stop, true);
            this._messageGlideStop = null;
        };
        for (const type of inputs) window.addEventListener(type, stop, { capture: true, passive: true });
        this._messageGlideStop = stop;
        const startedAt = performance.now();
        let glowing = false;
        const step = () => {
            const node = find();
            if (!node) {
                // Окно ленты ушло от сообщения (или чат сменился) — ставим его вокруг цели.
                stop();
                if (this.mountMessageForJump(id, box)) done();
                return;
            }
            const t = Math.min(1, (performance.now() - startedAt) / duration);
            this.markProgrammaticScroll();
            box.scrollTop += remaining(node) - total * (1 - ease(t));
            // Свечение разгорается на торможении, а не после остановки.
            if (!glowing && t > 0.8) {
                glowing = true;
                done();
            }
            if (t < 1) raf = requestAnimationFrame(step);
            else { stop(); settle(node); }
        };
        raf = requestAnimationFrame(step);
    }

    // В длинной переписке в DOM стоит только окно вокруг экрана (computeMessageWindow), и
    // нажатие на цитату старого сообщения не делало ничего. Якорь восстановления места
    // (restoreHoldIndex) строит окно вокруг нужной строки и держит её на середине экрана.
    mountMessageForJump(id, box) {
        if (!box || !(this.getCurrentMessages() || []).some(msg => String(msg?.id || '') === id)) return false;
        const off = Math.round(box.clientHeight * 0.4);
        const since = typeof performance !== 'undefined' ? performance.now() : Date.now();
        // jump — отрисовка не прижимает ленту к низу, даже если до нажатия она там стояла.
        this._restoreHold = { id, off, since, until: since + 2500, jump: true };
        this.pendingMessagesScroll = null;
        this._renderMessagesNow();
        return this.applyScrollRestore(box, { id, off });
    }

    /**
     * Контур и ореол вокруг содержимого сообщения (`.msg-flash` в style.css). Рамка — общая
     * на всё содержимое (фото и подпись под ним — одно целое), без имени и реакций; размеры
     * через offset*, а не getBoundingClientRect: сжатие строки под пальцем их не искажает.
     */
    glowMessage(node) {
        const host = node?.querySelector('.bwrap, .notice-stack');
        if (!host) return;
        const parts = [...host.children].filter(el => el.offsetWidth && !el.matches('.msg-sender, .reaction-row, .msg-state'));
        if (!parts.length) return;
        // position: relative из .msg-flash нужен до замера: offset* считаются от этого узла.
        host.classList.remove('msg-flash');
        host.style.position = 'relative';
        const left = Math.min(...parts.map(el => el.offsetLeft));
        const top = Math.min(...parts.map(el => el.offsetTop));
        const right = Math.max(...parts.map(el => el.offsetLeft + el.offsetWidth));
        const bottom = Math.max(...parts.map(el => el.offsetTop + el.offsetHeight));
        const radius = (el, corner) => {
            const own = parseFloat(getComputedStyle(el)[corner]) || 0;
            const inner = own ? null : el.querySelector('.discord-media-shell, .file-message, .media');
            return (own || (inner && parseFloat(getComputedStyle(inner)[corner])) || 14) + ZaliInterface.MSG_GLOW_GAP;
        };
        const first = parts[0];
        const last = parts[parts.length - 1];
        const gap = ZaliInterface.MSG_GLOW_GAP;
        const vars = {
            '--glow-x': `${left - gap}px`,
            '--glow-y': `${top - gap}px`,
            '--glow-w': `${right - left + gap * 2}px`,
            '--glow-h': `${bottom - top + gap * 2}px`,
            '--glow-r': [radius(first, 'borderTopLeftRadius'), radius(first, 'borderTopRightRadius'),
                radius(last, 'borderBottomRightRadius'), radius(last, 'borderBottomLeftRadius')].map(r => `${r}px`).join(' '),
        };
        for (const [name, value] of Object.entries(vars)) host.style.setProperty(name, value);
        // Чтение offsetWidth фиксирует снятый класс: повторный клик проигрывает всё заново.
        void host.offsetWidth;
        host.classList.add('msg-flash');
        clearTimeout(host.__zaliFlashTimer);
        host.__zaliFlashTimer = setTimeout(() => {
            host.classList.remove('msg-flash');
            host.style.position = '';
            for (const name of Object.keys(vars)) host.style.removeProperty(name);
        }, ZaliInterface.MSG_GLOW_MS + 100);
    }

    /** Зазор контура от пузыря и длительность — та же, что у `msg-glow-*` в style.css. */
    static get MSG_GLOW_GAP() { return 3; }
    static get MSG_GLOW_MS() { return 3000; }

    // ---- Editing ------------------------------------------------------

    /**
     * Only the author edits, and only a message the server actually has.
     * Channel managers can *delete* other people's messages (canDeleteMessage),
     * but rewriting someone's words under their name is forgery — the server
     * refuses it too (PUT /api/message/:id checks the sender).
     */
    canEditMessage(msg) {
        if (!msg || msg.kind === 'call') return false;
        // Карточка ZaliCoin ссылается на операцию на сервере: правка текста не
        // меняет ни суммы, ни остатка, а только отрывает сообщение от операции.
        if (this.parseCoinCard(msg.text)) return false;
        if (String(msg.sender || '').trim() !== this.myName()) return false;
        const id = String(msg.id || '').trim();
        if (!id) return false;
        // Still in the outbox (id === clientId) — there is nothing on the server
        // to replace yet.
        return !msg.clientId || id !== String(msg.clientId).trim();
    }

    startEditMessage(messageId) {
        const found = this.findMessageById(messageId);
        if (!found || !this.canEditMessage(found.msg)) return;
        this.S.replyDraft = null;
        this.S.editDraft = {
            id: String(found.msg.id || '').trim(),
            originalText: String(found.msg.text || ''),
        };
        const input = document.getElementById('msgInput');
        if (input) {
            input.value = String(found.msg.text || '');
            this.resizeComposer();
            input.focus();
            // Caret to the end — the common intent is to append or fix a typo,
            // not to overwrite from the start.
            const end = input.value.length;
            try { input.setSelectionRange(end, end); } catch (e) {}
        }
        this.renderComposerContext();
        this.updateSendButtonState();
    }

    /**
     * Clears the reply bar after a send, but only if it still holds the quote
     * that send used — the user may have started replying to something else
     * while the send was in flight, and clearing that would lose their intent.
     */
    clearComposerReply(usedQuote) {
        if (!usedQuote) return;
        if (this.S.replyDraft && this.S.replyDraft.id !== usedQuote.id) return;
        this.S.replyDraft = null;
        this.renderComposerContext();
    }

    cancelComposerContext({ restoreInput = true } = {}) {
        const wasEditing = !!this.S.editDraft;
        this.S.replyDraft = null;
        this.S.editDraft = null;
        if (wasEditing && restoreInput) {
            const input = document.getElementById('msgInput');
            if (input) {
                input.value = '';
                this.resizeComposer();
            }
        }
        this.renderComposerContext();
        this.updateSendButtonState();
    }

    /** Renders the reply/edit bar sitting above the composer. */
    renderComposerContext() {
        const wrap = document.getElementById('composerContext');
        if (!wrap) return;
        const reply = this.S.replyDraft;
        const edit = this.S.editDraft;
        if (!reply && !edit) {
            wrap.hidden = true;
            wrap.innerHTML = '';
            return;
        }
        // В ветке комментариев ответ на пост подразумевается — плашка «Ответ …» только мешала (spaces.js).
        if (!edit && this.activeSpaceThread?.() && reply?.id === this.S.spaceThread.postId) {
            wrap.hidden = true;
            wrap.innerHTML = '';
            return;
        }
        const title = edit ? 'Редактирование' : `Ответ ${this.esc(this.messageSenderLabel(reply.sender))}`;
        const preview = edit
            ? this.replyQuotePreview({ text: edit.originalText })
            : this.replyQuotePreview(reply);
        wrap.hidden = false;
        wrap.innerHTML = `${this.uiIcon(edit ? 'pencil' : 'reply', 'composer-context-icon')}<div class="composer-context-body">
                <span class="composer-context-title">${title}</span>
                <span class="composer-context-text">${this.esc(preview)}</span>
            </div>
            <button class="composer-context-close" type="button" data-composer-context-cancel aria-label="Отменить">${this.uiIcon('close')}</button>`;
    }

    /**
     * Applies an edit to local state right away, so the bubble updates without
     * waiting for the server round-trip and the following history refresh.
     */
    applyLocalMessageEdit(messageId, text) {
        const found = this.findMessageById(messageId);
        if (!found) return false;
        const list = found.serverKey ? this.S.serverChats[found.serverKey] : this.S.chats[found.peer];
        if (!Array.isArray(list)) return false;
        list[found.index] = {
            ...list[found.index],
            text,
            // messageRenderKey collapses to `id:<id>` for a stored message and
            // messageStableSignature only samples the text *length*, so an edit
            // that keeps the length would otherwise never trigger a re-render.
            editRev: Number(list[found.index].editRev || 0) + 1,
            editedAt: new Date().toISOString(),
        };
        this.scheduleSaveStoredMessageCache(undefined, found.serverKey ? [['serverChats', found.serverKey]] : [['chats', found.peer]]);
        const shouldRender = found.serverKey
            ? (found.serverKey === this.currentServerChatKey() || !!this.spaceDiscussionShowsPosts?.(found.serverKey))
            : found.peer === this.S.current;
        if (shouldRender) this.scheduleRenderMessages();
        return true;
    }

    /**
     * Sends the edit. The archive is replaced wholesale server-side, so the
     * message's attachments have to be re-packed along with the new text —
     * omitting them here would silently strip them from the message.
     */
    async submitMessageEdit() {
        const draft = this.S.editDraft;
        if (!draft) return false;
        const input = document.getElementById('msgInput');
        const text = String((input && input.value) || '').trim();
        const found = this.findMessageById(draft.id);
        if (!found) {
            this.cancelComposerContext();
            return false;
        }
        const attachments = this.normalizeAttachments(found.msg.attachments);
        if (!text && attachments.length === 0) {
            this.addLogEntry({ type: 'WARN', msg: 'Пустое сообщение нельзя сохранить — удалите его', ts: new Date().toLocaleTimeString() });
            return false;
        }
        // Правка заменяет архив ЦЕЛИКОМ. Вложение без байтов (крупное на телефоне) оболочка
        // при переупаковке молча выбросила бы — файл пропал бы из сообщения навсегда.
        if (attachments.some(att => !att.dataUrl && Number(att.size) > 0)) {
            this.showToast?.({
                title: 'Сообщение нельзя изменить здесь',
                text: 'В нём есть файл, которого нет на этом устройстве. Измените сообщение на компьютере.',
                tone: 'warn',
            });
            this.addLogEntry({ type: 'WARN', msg: 'Правка отменена: вложение сообщения не загружено на устройство', ts: new Date().toLocaleTimeString() });
            return false;
        }
        if (text === String(found.msg.text || '')) {
            // Nothing changed — don't burn a chain version on a no-op edit.
            this.cancelComposerContext();
            return true;
        }

        const isServers = !!found.msg.serverId;
        const cryptoKey = await this.resolveConversationCryptoKey({
            peer: isServers ? null : (found.msg.sender === this.myName() ? found.msg.receiver : found.msg.sender),
            serverId: found.msg.serverId || null,
            channelId: found.msg.channelId || null,
            reason: 'submitMessageEdit',
        });
        const editPeer = isServers ? null : (found.msg.sender === this.myName() ? found.msg.receiver : found.msg.sender);
        const isDmEdit = !isServers && this.isDmScope(this.conversationScopeKey(editPeer));
        if (!cryptoKey) {
            const reason = isDmEdit ? this.dmKeyBlockFor(editPeer) : '';
            if (isDmEdit) {
                this.showToast?.({ title: 'Сообщение не изменено', text: this.dmKeyBlockText(reason, editPeer), tone: 'warning' });
            }
            this.addLogEntry({ type: 'ERROR', msg: 'Для редактирования нужен E2E-ключ', ts: new Date().toLocaleTimeString() });
            return false;
        }

        // Правка личной переписки шифруется выведенным ключом — так и помечается.
        const keyVersion = isDmEdit ? ZaliInterface.DM_DERIVED_KEY_VERSION : (Number(found.msg.keyVersion || 2) || 2);
        // The quote and the call record ride along unchanged: an edit changes the
        // text, not what the message was a reply to.
        const replyPayload = found.msg.reply
            ? (typeof found.msg.reply === 'string' ? found.msg.reply : JSON.stringify(found.msg.reply))
            : '';

        const previousText = String(found.msg.text || '');
        // Optimistic, then rolled back on failure — an edit that silently did
        // nothing is worse than one that visibly reverts.
        this.applyLocalMessageEdit(draft.id, text);
        this.cancelComposerContext();

        try {
            if (this.nativeSupports('editMessage')) {
                await this.requestNativeAction({
                    type: NativeMessageTypes.EDIT_MESSAGE,
                    messageId: draft.id,
                    text,
                    key: cryptoKey,
                    keyVersion,
                    // Автор кладётся в архив и именно оттуда потом читается при
                    // отрисовке. Оболочка не обязана знать его в том же регистре, в
                    // каком его показывает UI: Android, например, хранит последнего
                    // вошедшего в нижнем регистре, и правка переименовала бы автора.
                    // SEND_MESSAGE передаёт `sender` ровно по этой же причине.
                    sender: this.spacePackSender(found.msg.serverId, found.msg.channelId, this.myName()),
                    reply: replyPayload,
                    attachments: this.withVideoPosterEntries(attachments).map(att => ({
                        name: att.name,
                        mimeType: att.mimeType,
                        kind: att.kind,
                        size: att.size,
                        dataUrl: att.dataUrl,
                    })),
                }, 30000);
            } else {
                const ok = await this.browserEditMessage({
                    messageId: draft.id,
                    text,
                    key: cryptoKey,
                    keyVersion,
                    reply: replyPayload,
                    attachments: this.withVideoPosterEntries(attachments),
                });
                if (!ok) throw new Error('Не удалось отправить изменения');
            }
            this.addLogEntry({ type: 'SUCCESS', msg: 'Сообщение изменено', ts: new Date().toLocaleTimeString() });
            return true;
        } catch (e) {
            this.applyLocalMessageEdit(draft.id, previousText);
            this.addLogEntry({ type: 'ERROR', msg: `Не удалось изменить сообщение: ${e?.message || e}`, ts: new Date().toLocaleTimeString() });
            return false;
        }
    }

    /**
     * Reaction to someone else's edit (or our own from another device). The event
     * carries no plaintext, so the only thing to do is re-fetch and re-decrypt
     * that conversation — exactly the path a newly received message takes.
     */
    onMessageEdited(payload) {
        if (!payload || typeof payload !== 'object') return;
        const messageId = String(payload.messageId || payload.message_id || '').trim();
        if (!messageId) return;
        const found = this.findMessageById(messageId);
        if (!found) return;
        this.trace(`onMessageEdited id=${messageId} peer=${found.serverKey || found.peer}`);
        // Браузерный аналог forgetDecryptedMessage у нативных оболочек. Под этим id
        // теперь другой архив, а handleIncomingBrowserMessage пропускает id, уже
        // расшифрованные на этой странице, — без сброса синхронизация ниже честно
        // перечитывала историю и оставляла текст «до правки» до перезагрузки.
        this._decodedBrowserMessageIds?.delete(messageId);
        // Bumped so the render signature changes even if the new text happens to
        // be the same length as the old one.
        const list = found.serverKey ? this.S.serverChats[found.serverKey] : this.S.chats[found.peer];
        if (Array.isArray(list)) {
            list[found.index] = {
                ...list[found.index],
                editRev: Number(list[found.index].editRev || 0) + 1,
            };
        }
        // Браузер перечитывает именно это сообщение, а не историю. Догонка лички
        // просит только строки не старше последней виденной (`since`, отбор по
        // времени СОЗДАНИЯ), и правленое старое сообщение в неё не попадало:
        // собеседник видел текст «до правки» до перезагрузки — и в открытом чате,
        // и в том, который откроет позже. Событие несёт всё, что нужно для
        // распаковки (server/src/messages.rs, broadcast_message_edited_event);
        // новое имя архива не даёт взять текст из сохранённого кеша.
        if (!this.hasNativeBridge()) {
            const msg = list?.[found.index] || found.msg;
            const filename = String(payload.filename || '').trim();
            const sender = String(payload.sender || msg.sender || msg.from || '').trim();
            const receiver = String(payload.receiver || msg.receiver || '').trim();
            if (filename && sender && receiver) {
                void this.handleIncomingBrowserMessage({
                    id: messageId,
                    clientId: msg.clientId || '',
                    sender,
                    receiver,
                    filename,
                    keyVersion: payload.keyVersion ?? payload.key_version ?? msg.keyVersion,
                    server_id: payload.serverId || payload.server_id || null,
                    channel_id: payload.channelId || payload.channel_id || null,
                    timestamp: msg.timestamp,
                    reactions: msg.reactions || [],
                    myReactions: msg.myReactions || [],
                });
                return;
            }
        }
        // syncActiveConversation only ever refreshes whatever is on screen, so
        // there is nothing to do for an edit in a conversation the user is not
        // looking at — it is re-fetched when they open it.
        const isVisible = found.serverKey
            ? (found.serverKey === this.currentServerChatKey() || !!this.spaceDiscussionShowsPosts?.(found.serverKey))
            : found.peer === this.S.current;
        if (isVisible) {
            void this.syncActiveConversation({ force: true });
        }
    }

    async deleteMessage(messageId) {
        const id = String(messageId || '').trim();
        if (!id) return;
        const found = this.findMessageById(id);
        if (!found || !this.canDeleteMessage(found.msg)) return;
        const confirmed = await this.confirmAction({
            title: 'Удалить сообщение?',
            message: 'Сообщение будет удалено.',
            confirmLabel: 'Удалить сообщение',
        });
        if (!confirmed) return;

        const hasRealServerId = !!found.msg.id && (!found.msg.clientId || String(found.msg.id) !== String(found.msg.clientId));
        if (!hasRealServerId) {
            // Never made it past the outbox (still pending/failed to upload) —
            // nothing exists server-side to delete, just drop it locally — and out
            // of the outbox too, иначе очередь отправит «удалённое» сообщение позже.
            this.dropPendingOutbox(found.msg.clientId || id);
            this.removeMessageFromState(id);
            return;
        }

        try {
            const res = await this.apiFetch(this.apiRoutes.messages.remove(found.msg.id), { method: 'DELETE' });
            if (!res.ok && res.status !== 204) {
                throw new Error(await res.text() || 'Не удалось удалить сообщение');
            }
            this.removeMessageFromState(id);
        } catch (e) {
            this.addLogEntry({ type: 'ERROR', msg: `Не удалось удалить сообщение: ${e.message || e}`, ts: new Date().toLocaleTimeString() });
        }
    }
});
