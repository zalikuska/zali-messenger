// --- ZaliInterface: Отправка сообщений и приём в браузерном режиме. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    async sendInputMessage(options = {}) {
        // `systemText` — сообщение, которое приложение отправляет от имени
        // пользователя (карточка ZaliCoin). Композер при этом не участвует вовсе:
        // ни набранный черновик, ни прикреплённые файлы, ни открытая цитата не
        // должны уехать вместе с карточкой или пропасть после неё.
        const systemText = typeof options?.systemText === 'string' ? options.systemText.trim() : '';
        const isSystemPost = !!systemText;
        // `attachments` — готовые вложения, которые уходят своим сообщением мимо
        // композера: стикер .tgs отправляется сразу, как в Telegram (handleFiles),
        // и так же не трогает набранный текст, черновые вложения и цитату.
        const directAttachments = Array.isArray(options?.attachments) && options.attachments.length
            ? options.attachments
            : null;
        const isDirectPost = isSystemPost || !!directAttachments;
        // В канале «как в Telegram» подписчик не пишет посты (spaces.js).
        if (this.S.navMode === 'servers' && !this.canPostToChannel(this.currentServer(), this.currentChannel())) return;
        // Editing takes over the composer, so the send control saves instead of
        // sending a new message.
        if (this.S.editDraft && !isDirectPost) {
            await this.submitMessageEdit();
            return;
        }
        const inp = document.getElementById('msgInput');
        const textValue = isSystemPost ? systemText : (directAttachments ? '' : ((inp && inp.value) || ''));
        const text = textValue.trim();
        const attachments = directAttachments
            ? this.normalizeAttachments(directAttachments)
            : (isSystemPost ? [] : this.normalizeAttachments(this.S.draftAttachments));
        if (!text && attachments.length === 0) return;
        if (!isDirectPost) this.stopTypingReport?.();
        // Вложение без байтов (крупное, приехавшее на телефон только описанием) оболочка при
        // упаковке молча пропустила бы — сообщение ушло бы без файла. Не отправляем, ничего не
        // стирая: человек видит причину и может убрать вложение сам.
        const unsendable = attachments.filter(att => !att.dataUrl && !att.stageId && Number(att.size) > 0);
        if (unsendable.length) {
            this.showToast?.({
                title: 'Вложение не загружено',
                text: `${unsendable[0].name || 'Файл'}: на этом устройстве его содержимого нет, отправить его нельзя.`,
                tone: 'error',
            });
            return;
        }

        // Snapshotted before the first await: the user can dismiss the reply bar
        // (or start another reply) while the key resolution below is in flight.
        // В ветке комментариев всё уходит ответом на пост: стикер, GIF и карточка отправлялись без
        // цитаты и не попадали ни в одну ветку — комментарий терялся для всех (spaces.js).
        const replyQuote = this.spaceThreadReplyQuote?.(isDirectPost ? null : this.S.replyDraft)
            || (isDirectPost ? null : this.S.replyDraft);
        const replyPayload = replyQuote ? JSON.stringify(replyQuote) : '';

        // Карточка перевода ZaliCoin приходит со своим clientId: сервер привязал к нему
        // перевод, и квитанция подтверждает только сообщение ровно с этим id.
        const presetClientId = isSystemPost ? String(options?.clientId || '').trim() : '';
        const clientId = presetClientId || ((window.crypto && window.crypto.randomUUID) ? window.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
        const payloadAttachments = this.withVideoPosterEntries(attachments.map(att => ({ ...att })));
        const ts = new Date().toISOString();
        const activeMode = this.currentConversationMode();
        const isServers = activeMode === 'servers';
        const server = isServers ? this.currentServer() : null;
        const channel = isServers ? this.currentChannel() : null;
        const conversationKey = isServers ? this.currentServerChatKey() : this.S.current;
        if (isServers && (!server || !channel)) return;
        if (isServers && this.isVoiceChannel(channel)) return;
        if (!isServers && !this.S.current) return;
        this.trace(`sendInputMessage context mode=${activeMode} navMode=${this.S.navMode} activeType=${String(this.S.activeConversationType || 'nil')} current=${String(this.S.current || 'nil')} activeServer=${String(this.S.activeServer || 'nil')} activeChannel=${String(this.S.activeChannel || 'nil')} rendered=${String(this.lastRenderedConversationKey || 'nil')} serverKey=${String(this.currentServerChatKey() || 'nil')}`);
        // Fast path, and the whole point of it: when this device already holds the
        // conversation key — the overwhelmingly common case — nothing between
        // pressing Enter and the message appearing is allowed to await. The old
        // code awaited resolveConversationCryptoKey() unconditionally, and since
        // the composer is only cleared after that point, the typed text sat in the
        // input box for a network round trip and Enter read as not having worked.
        //
        // resolveConversationCryptoKey() returns this exact value on its own fast
        // path; it is still called, unawaited, for the side effects that path has
        // (key display, background reconciliation with the server registry).
        const sendScope = this.conversationScopeKey(
            isServers ? null : this.S.current,
            isServers ? server.id : null,
            isServers ? channel.id : null,
        );
        const storedConversationKey = sendScope ? this.getStoredConversationKey(sendScope) : '';
        const cryptoKey = storedConversationKey || await this.resolveConversationCryptoKey({
            peer: isServers ? null : this.S.current,
            serverId: isServers ? server.id : null,
            channelId: isServers ? channel.id : null,
            reason: 'sendInputMessage'
        });
        if (storedConversationKey) {
            void this.resolveConversationCryptoKey({
                peer: isServers ? null : this.S.current,
                serverId: isServers ? server.id : null,
                channelId: isServers ? channel.id : null,
                reason: 'sendInputMessage:background'
            });
        }
        // Личная переписка — только выведенным ключом (dm_keys.js). Не вышло — сказать
        // почему и оставить текст в поле: старых ключей и конвертов здесь больше нет.
        const isDmSend = !isServers && this.isDmScope(sendScope);
        if (isDmSend && !cryptoKey) {
            const peer = this.S.current;
            let reason = this.dmKeyBlockFor(peer);
            if (reason === 'peer-legacy') {
                // Справочник кэшируется на 5 минут — собеседник мог уже обновиться.
                const retry = await this.resolveDerivedDmKey(peer, { reason: 'sendInputMessage:fresh', fresh: true });
                if (retry.key) return this.sendInputMessage(...arguments);
                reason = retry.error || reason;
            }
            const text = this.dmKeyBlockText(reason, peer);
            this.trace(`sendInputMessage blocked clientId=${clientId} peer=${peer} reason=${reason || 'unknown'}`);
            this.addLogEntry({ type: 'WARN', msg: `Не отправлено: ${text}`, ts: new Date().toLocaleTimeString() });
            this.showToast?.({ title: 'Сообщение не отправлено', text, tone: 'warning' });
            return;
        }
        const keyVersion = isDmSend ? ZaliInterface.DM_DERIVED_KEY_VERSION : 2;
        this.trace(`sendInputMessage start clientId=${clientId} mode=${activeMode} sender=${this.myName()} receiver=${isServers ? channel.id : this.S.current} server=${isServers ? server.id : 'dm'} channel=${isServers ? channel.id : 'dm'} attachments=${payloadAttachments.length} textBytes=${text.length} keySet=${!!cryptoKey} tokenSet=${!!this.S.session?.token}`);

        const outgoingMessage = {
            id: clientId,
            sender: this.myName(),
            receiver: isServers ? channel.id : this.S.current,
            text,
            attachments: payloadAttachments,
            timestamp: ts,
            status: 'sending',
            clientId,
            serverId: isServers ? server.id : null,
            channelId: isServers ? channel.id : null,
            keyVersion,
            // Same JSON string the archive carries, so the optimistic bubble and
            // the one rebuilt from history render identically.
            reply: replyPayload,
        };

        if (!this.S.session?.token) {
            this.trace(`sendInputMessage missingToken clientId=${clientId}`);
            this.addLogEntry({ type: 'ERROR', msg: 'Для отправки сообщения нужно войти в аккаунт', ts: new Date().toLocaleTimeString() });
            return;
        }

        // Recover the E2E key from the cloud vault BEFORE giving up. A fresh device
        // (or one whose in-memory key was cleared) can still have a recoverable vault
        // snapshot. This used to live after an early `if (!cryptoKey) return`, which
        // made it dead code — sends failed with "нужен E2E-ключ" even when recovery
        // would have succeeded.
        if (!cryptoKey && !isDmSend) {
            const recoveredVaultPassphrase = await this.loadVaultUnlockSecret(this.S.session?.token);
            if (recoveredVaultPassphrase) {
                this.S.auth.vaultPassphrase = recoveredVaultPassphrase;
                await this.restoreCloudVaultSnapshot({ reason: 'sendInputMessage' });
                await this.syncCloudVaultPackage({ passphrase: recoveredVaultPassphrase, reason: 'sendInputMessage' });
            }
        }
        // Только ключ, разрешённый для ЭТОЙ переписки. Прежний запасной путь
        // `|| loadStoredCryptoKey()` мог вернуть ключ другой, ранее открытой переписки
        // (или ключ, вписанный когда-то вручную в настройках — поле убрано).
        const effectiveCryptoKey = cryptoKey;
        if (!effectiveCryptoKey) {
            this.trace(`sendInputMessage missingKey clientId=${clientId}`);
            this.addLogEntry({ type: 'ERROR', msg: 'Для отправки сообщения нужен E2E-ключ', ts: new Date().toLocaleTimeString() });
            return;
        }

        // Конверт собеседнику больше не нужен: свой ключ направления он вычисляет сам
        // из шифротекста ML-KEM, опубликованного при выводе ключа (dm_keys.js).

        const bridgeAvailable = this.nativeSupports('sendMessage');
        if (!bridgeAvailable) {
            this.trace(`sendInputMessage noNativeBridge clientId=${clientId}`);
            if (isServers) {
                if (!this.S.serverChats[conversationKey]) this.S.serverChats[conversationKey] = [];
                this.S.serverChats[conversationKey].push(outgoingMessage);
            } else {
                this.unhideContact(this.S.current);
                this.ensureContact(this.S.current);
                this.initChat(this.S.current);
                this.S.chats[this.S.current].push(outgoingMessage);
            }
            this.scheduleSaveStoredMessageCache(undefined, isServers ? [['serverChats', conversationKey]] : [['chats', this.S.current]]);
            this.scheduleRenderMessages();
            this.renderContacts();
            this.renderServerInterface();
            if (!isDirectPost) this.resetComposerAfterSend(inp, replyQuote);

            // No native shell (macOS/Windows) around this WebView — we're running as a
            // plain browser tab. Pack the .zali archive ourselves via the WASM build of
            // core/ (see web/src/modules/wasm_bridge.js) and upload it straight to the
            // server over fetch, instead of just stranding the message locally.
            const sent = await this.browserSendMessage({
                text,
                key: effectiveCryptoKey,
                keyVersion,
                sender: this.spacePackSender(isServers ? server.id : '', isServers ? channel.id : '', this.myName()),
                receiver: isServers ? channel.id : this.S.current,
                serverId: isServers ? server.id : '',
                channelId: isServers ? channel.id : '',
                clientId,
                attachments: payloadAttachments,
                reply: replyPayload,
            }).catch(error => {
                this.trace(`sendInputMessage browserSendMessage error clientId=${clientId} error=${error?.message || error}`);
                return false;
            });
            // Сервер отказал насовсем — пузырь уже помечен «не отправлено», в очередь не ставим.
            if (sent === 'rejected') return;
            if (sent) {
                this.trace(`sendInputMessage browserSendMessage ok clientId=${clientId}`);
                this.addLogEntry({ type: 'SUCCESS', msg: 'Отправлено из браузера (WASM)', ts: new Date().toLocaleTimeString() });
            } else {
                // Queue it for retry instead of stranding it. This branch used to just
                // log and return, so a browser send that failed (offline, server hiccup)
                // was never attempted again — the bubble stayed on "sending" forever and
                // the message was silently lost on the next reload. flushPendingOutbox()
                // now handles browser sends too, so the same backoff/attempt-cap applies.
                this.cachePendingOutboxAttachments(clientId, payloadAttachments);
                this.enqueuePendingOutbox({
                    ...outgoingMessage,
                    key: effectiveCryptoKey,
                    keyVersion,
                    attemptCount: 1,
                    lastAttemptAt: Date.now(),
                    nextRetryAt: Date.now() + 2000,
                    inFlight: false,
                });
                this.scheduleFlushPendingOutbox(2000);
                this.addLogEntry({ type: 'WARN', msg: 'Не удалось отправить сообщение из браузера, оставлено в очереди повтора', ts: new Date().toLocaleTimeString() });
            }
            return;
        }

        if (isServers) {
            if (!this.S.serverChats[conversationKey]) this.S.serverChats[conversationKey] = [];
            this.S.serverChats[conversationKey].push(outgoingMessage);
        } else {
            this.unhideContact(this.S.current);
            this.ensureContact(this.S.current);
            this.initChat(this.S.current);
            this.S.chats[this.S.current].push(outgoingMessage);
        }
        this.scheduleSaveStoredMessageCache(undefined, isServers ? [['serverChats', conversationKey]] : [['chats', this.S.current]]);

        this.scheduleRenderMessages();
        this.renderContacts();
        this.renderServerInterface();

        if (!isDirectPost) this.resetComposerAfterSend(inp, replyQuote);

        this.cachePendingOutboxAttachments(clientId, payloadAttachments);
        this.enqueuePendingOutbox({
            ...outgoingMessage,
            key: effectiveCryptoKey,
            keyVersion,
            attemptCount: 1,
            lastAttemptAt: Date.now(),
            nextRetryAt: Date.now() + 20000,
            inFlight: true,
        });
        this.scheduleSendWatchdog(outgoingMessage, effectiveCryptoKey);
        this.trace(`sendInputMessage queued clientId=${clientId}`);

        const sentToNative = this.postNativeMessage({
            type: NativeMessageTypes.SEND_MESSAGE,
            text: text,
            reply: replyPayload,
            // Комментарий канала: кому ответили (логин) — оболочка кладёт его в поле notify_user загрузки.
            notifyUser: isServers ? this.spaceCommentReplyTarget(server.id, channel.id, replyPayload) : '',
            recipient: isServers ? channel.id : this.S.current,
            serverId: isServers ? server.id : '',
            channelId: isServers ? channel.id : '',
            sender: this.spacePackSender(isServers ? server.id : '', isServers ? channel.id : '', this.myName()),
            key: effectiveCryptoKey,
            keyVersion,
            clientId,
            attachments: payloadAttachments.map(att => ({
                name: att.name,
                mimeType: att.mimeType,
                kind: att.kind,
                size: att.size,
                dataUrl: att.dataUrl,
                stageId: att.stageId || '',
            }))
        });
        if (!sentToNative) {
            this.trace(`sendInputMessage native bridge rejected clientId=${clientId}`);
            this.updatePendingOutboxItem(clientId, {
                inFlight: false,
                nextRetryAt: Date.now() + 1000,
            });
            this.addLogEntry({ type: 'WARN', msg: 'Native bridge не принял сообщение, оставлено в очереди повтора', ts: new Date().toLocaleTimeString() });
            this.scheduleFlushPendingOutbox(1000);
        }
    }

    /** Композер после отправки его содержимого: пустое поле, без вложений и цитаты. */
    resetComposerAfterSend(inp, replyQuote) {
        if (inp) {
            inp.value = '';
            this.resizeComposer();
        }
        this.clearDraftAttachments();
        this.clearComposerReply(replyQuote);
        this.armSpaceThreadReply?.();
        this.followSpaceThreadEnd?.();
        this.updateSendButtonState();
        inp && inp.focus();
    }

    // --- Browser-only (no native shell) send/receive path, backed by the WASM build
    // of core/ (web/src/modules/wasm_bridge.js packs/unpacks the .zali archive format
    // entirely in-browser — same wire format as the native macOS/Windows clients use).

    async wasmAvailable() {
        return !!(window.ZaliWasm && await window.ZaliWasm.isAvailable());
    }

    async dataUrlToBytes(dataUrl) {
        const res = await fetch(dataUrl);
        const buf = await res.arrayBuffer();
        return new Uint8Array(buf);
    }

    // Байты для упаковки и сам Blob — из одного fetch. Blob потом уходит в IndexedDB как
    // есть: у blob:-ссылки его данные уже лежат в хранилище браузера, и вторая копия
    // вложения в куче JS (new Blob([bytes])) не нужна.
    async dataUrlToBlobAndBytes(dataUrl) {
        const res = await fetch(dataUrl);
        const blob = await res.blob();
        return { blob, bytes: new Uint8Array(await blob.arrayBuffer()) };
    }

    async browserSendMessage({ text, key, keyVersion, sender, receiver, serverId, channelId, clientId, attachments, reply, call }) {
        if (!key || !receiver) return false;
        if (!(await this.wasmAvailable())) return false;

        const wasmAttachments = [];
        // Позиция каждого упакованного вложения в msg.attachments: вложение без dataUrl
        // пропускается, и индекс в архиве может разойтись с индексом в ленте, а ключ
        // IndexedDB (attachmentStorageKey) строится по индексу в ленте.
        const wasmSourceIndex = [];
        const wasmSourceBlob = [];
        for (const [sourceIndex, att] of (attachments || []).entries()) {
            if (!att?.dataUrl) continue;
            try {
                const { blob, bytes } = await this.dataUrlToBlobAndBytes(att.dataUrl);
                wasmSourceIndex.push(sourceIndex);
                wasmSourceBlob.push(blob);
                wasmAttachments.push({
                    name: att.name || 'attachment',
                    archivePath: `attachments/${att.name || 'attachment'}`,
                    mimeType: att.mimeType || 'application/octet-stream',
                    kind: att.kind || 'file',
                    bytes,
                });
            } catch (e) {
                this.trace(`browserSendMessage attachment decode failed name=${att?.name} error=${e?.message || e}`);
            }
        }

        // `call` — запись о звонке (JSON, sendCallRecordMessage). Раньше здесь стояла
        // пустая строка: браузер отправлял запись только текстом-сводкой, и у
        // собеседника она навсегда оставалась голым текстом без карточки звонка.
        const archiveBytes = await window.ZaliWasm.packMessage(sender, text, key, keyVersion, wasmAttachments, call || '', reply || '');
        if (!archiveBytes || !archiveBytes.length) return false;

        const formData = new FormData();
        formData.append('sender', sender || '');
        formData.append('receiver', receiver);
        if (serverId) formData.append('server_id', serverId);
        if (channelId) formData.append('channel_id', channelId);
        // Комментарий канала: кому ответили (автор цитаты). Пусто — пуша в комментариях нет никому.
        if (channelId) formData.append('notify_user', this.spaceCommentReplyTarget(serverId, channelId, reply));
        if (clientId) formData.append('client_id', clientId);
        formData.append('key_version', String(keyVersion || ''));
        formData.append('file', new Blob([archiveBytes], { type: 'application/octet-stream' }), 'message.zali');

        const res = await this.apiFetch(this.apiRoutes.messages.upload, {
            method: 'POST',
            body: formData,
        });
        // 413 — тело больше MAX_UPLOAD_BYTES сервера (server/src/messages.rs): причину
        // показываем человеку, а не оставляем немым «не отправилось».
        // Outbox повторяет неудачную отправку каждые ~2 с — тост один раз на сообщение.
        if (!this._uploadTooLargeWarned) this._uploadTooLargeWarned = new Set();
        if (res.status === 413 && !this._uploadTooLargeWarned.has(clientId || '')) {
            this._uploadTooLargeWarned.add(clientId || '');
            this.showToast?.({
                title: 'Вложения слишком большие',
                text: 'Сервер не принимает вложения такого размера. Уменьшите файлы или отправьте их отдельными сообщениями.',
                tone: 'error',
            });
        }
        if (!res.ok) {
            // Отказ, который повтор не вылечит (413 — велико, 403 — нет прав, 404 — нет
            // получателя/канала): сразу «не отправлено», как у нативных оболочек
            // (onSendError). Раньше браузер повторял его до 50 раз каждые ~2 с.
            const status = Number(res.status || 0);
            if (status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429) {
                const responseBody = await res.text().catch(() => '');
                this.onSendError({ clientId, statusCode: status, responseBody });
                return 'rejected';
            }
            return false;
        }
        let body = null;
        try { body = await res.json(); } catch (e) { /* ответ без JSON (дубль без client_id) */ }
        const messageId = String(body?.id || '').trim();
        // Подтверждение — по ответу сервера, как у нативных оболочек (onSendSuccess). Раньше
        // браузер ждал своё эхо по сокету: пока сокет лежал, пузырь висел «Отправляется…»,
        // а очередь отправляла сообщение повторно.
        if (clientId) this.onSendSuccess({ clientId, messageId });
        // Свои вложения тоже уходят в IndexedDB: после перезагрузки restoreBrowserAttachmentBytes
        // ищет их по id сервера, позиции и имени — тем же ключом, что и входящие (см. handleIncomingBrowserMessage).
        if (!this.hasNativeBridge() && window.ZaliAttachmentStore && wasmAttachments.length) {
            try {
                const serverId = messageId;
                if (serverId) {
                    wasmAttachments.forEach((att, index) => {
                        const source = wasmSourceBlob[index];
                        if (!source?.size) return;
                        // slice с типом — без копирования данных, только другая метка MIME.
                        const blob = source.type === att.mimeType ? source : source.slice(0, source.size, att.mimeType);
                        void window.ZaliAttachmentStore.put(this.attachmentStorageKey({ id: serverId }, { name: att.name }, wasmSourceIndex[index]), blob);
                    });
                }
            } catch (e) { /* ответ без JSON — байты просто подгрузятся из истории */ }
        }
        return true;
    }

    /**
     * Browser/PWA counterpart of the native EDIT_MESSAGE bridge: re-packs the
     * whole message (text + attachments + quote) into a fresh `.zali` via WASM
     * and PUTs it over the existing one.
     */
    async browserEditMessage({ messageId, text, key, keyVersion, attachments, reply }) {
        const id = String(messageId || '').trim();
        if (!id || !key) return false;
        if (!(await this.wasmAvailable())) {
            this.addLogEntry({ type: 'ERROR', msg: 'Редактирование недоступно: WASM-модуль не загружен', ts: new Date().toLocaleTimeString() });
            return false;
        }

        const wasmAttachments = [];
        for (const att of (attachments || [])) {
            if (!att?.dataUrl) continue;
            try {
                const bytes = await this.dataUrlToBytes(att.dataUrl);
                wasmAttachments.push({
                    name: att.name || 'attachment',
                    archivePath: att.archivePath || `attachments/${att.name || 'attachment'}`,
                    mimeType: att.mimeType || 'application/octet-stream',
                    kind: att.kind || 'file',
                    bytes,
                });
            } catch (e) {
                // Losing an attachment to a decode error would silently strip it
                // from the message, since the edit replaces the archive wholesale.
                this.trace(`browserEditMessage attachment decode failed name=${att?.name} error=${e?.message || e}`);
                throw new Error(`Не удалось перечитать вложение «${att?.name || ''}»`);
            }
        }

        const editing = this.findMessageById(id)?.msg;
        const archiveBytes = await window.ZaliWasm.packMessage(
            this.spacePackSender(editing?.serverId, editing?.channelId, this.myName()), text, key, keyVersion, wasmAttachments, '', reply || ''
        );
        if (!archiveBytes || !archiveBytes.length) return false;

        const formData = new FormData();
        formData.append('key_version', String(keyVersion || 2));
        formData.append('file', new Blob([archiveBytes], { type: 'application/octet-stream' }), 'message.zali');

        const res = await this.apiFetch(this.apiRoutes.messages.edit(id), {
            method: 'PUT',
            body: formData,
        });
        if (!res.ok) {
            throw new Error(await res.text().catch(() => '') || `HTTP ${res.status}`);
        }
        return true;
    }

    // Handles a raw `Message` row pushed over the WS connection (no `type` field —
    // see server/src/realtime.rs deliver_to_user/deliver_server_message). Downloads
    // the .zali archive and decrypts it in-browser via WASM, then feeds the result
    // into the same receiveMessage() path the native shells use.
    // base64 из поля `inlineArchive` кадра доставки → байты архива. Сервер кладёт
    // туда только то, что меньше 32 КиБ, поэтому синхронный проход здесь дешевле
    // асинхронного fetch('data:…'). Битую строку не чиним: возвращаем null, и
    // вызывающий скачивает архив обычным путём.
    decodeInlineArchive(value) {
        const raw = String(value || '').trim();
        if (!raw) return null;
        try {
            const binary = atob(raw);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
            return bytes.length ? bytes : null;
        } catch (e) {
            this.trace('decodeInlineArchive failed');
            return null;
        }
    }

    // Browser counterpart of the native placeholder rows («🔑 Получение ключа…» /
    // «🔒 зашифровано другим ключом»). Without it a message this device cannot open simply
    // vanished from the chat, while the Mac or Windows client showed it — the same history
    // rendered differently per device. Never written over a message already in the chat:
    // a placeholder must not replace text that was read before.
    showBrowserUndecryptablePlaceholder(payload, { peer = null, serverId = null, channelId = null } = {}, text) {
        const id = String(payload?.id || '').trim();
        const timestamp = this.normalizeMessageTimestamp(payload?.timestamp);
        if (!id || !timestamp) return;
        const store = serverId && channelId
            ? this.S.serverChats[`${serverId}:${channelId}`]
            : this.S.chats[peer];
        if (Array.isArray(store) && store.some(m => String(m?.id || '').trim() === id)) return;
        this.bus.send('zali_interface:receive_message', {
            id,
            clientId: payload?.clientId || payload?.client_id || '',
            sender: payload?.sender,
            receiver: payload?.receiver,
            text,
            reply: '',
            call: '',
            timestamp,
            attachments: [],
            reactions: [],
            myReactions: [],
            serverId,
            channelId,
            // Заглушка — не сообщение: receiveMessage не уведомляет и не трогает счётчики.
            placeholder: true,
        });
    }

    browserMessageStore({ peer = null, serverId = null, channelId = null } = {}) {
        return serverId && channelId
            ? this.S.serverChats?.[`${serverId}:${channelId}`]
            : this.S.chats?.[peer];
    }

    // Строка истории совпадает с уже расшифрованным сообщением кеша — см.
    // handleIncomingBrowserMessage. true — строка обработана без распаковки.
    async adoptCachedBrowserMessage(payload, scope) {
        const id = String(payload?.id || '').trim();
        const archive = String(payload?.filename || '').trim();
        if (!id || !archive) return false;
        const store = this.browserMessageStore(scope);
        if (!Array.isArray(store)) return false;
        const msg = store.find(m => String(m?.id || '').trim() === id);
        if (!msg || msg.placeholder || msg.archive !== archive) return false;
        if (!(await this.adoptStoredAttachmentBytes(msg))) return false;
        const changed = this.adoptHistoryReactions(store, {
            msgId: id,
            reactions: payload?.reactions,
            myReactions: payload?.myReactions || payload?.my_reactions,
        });
        if (changed) {
            const { serverId, channelId, peer } = scope;
            this.scheduleSaveStoredMessageCache(undefined, (serverId && channelId)
                ? [['serverChats', `${serverId}:${channelId}`]]
                : [['chats', peer]]);
            if (serverId && channelId) this.renderServerInterface();
            else this.scheduleRenderMessages();
        }
        this.countStat?.('cache.history_row_hit');
        return true;
    }

    // Все вложения сообщения кеша доступны без архива: ссылка уже есть или байты лежат
    // в IndexedDB. Без этого PWA на каждом запуске качала и распаковывала все архивы с
    // вложениями (сотни МБ), и iOS убивала страницу. Чего-то нет (вытеснено) — false,
    // строка скачивается как раньше.
    async adoptStoredAttachmentBytes(msg) {
        const attachments = msg?.attachments || [];
        const gen = this._browserAttachmentGen || 0;
        for (let index = 0; index < attachments.length; index++) {
            const att = attachments[index];
            if (!att || att.dataUrl || att.data_url) continue;
            const key = this.attachmentStorageKey(msg, att, index);
            const blob = key ? await window.ZaliAttachmentStore?.get(key) : null;
            if (!blob || (this._browserAttachmentGen || 0) !== gen) return false;
            // restoreBrowserAttachmentBytes() мог успеть, пока мы читали.
            if (att.dataUrl) continue;
            const url = URL.createObjectURL(blob);
            if (!this._browserAttachmentUrls) this._browserAttachmentUrls = new Set();
            this._browserAttachmentUrls.add(url);
            att.dataUrl = url;
            this.scheduleRenderMessages();
        }
        return true;
    }

    // Запомнить на сообщении, из какого архива оно расшифровано (переживает
    // перезагрузку вместе с кешем сообщений).
    markBrowserMessageArchive(payload, scope) {
        const id = String(payload?.id || '').trim();
        const archive = String(payload?.filename || '').trim();
        if (!id || !archive) return;
        const store = this.browserMessageStore(scope);
        const msg = Array.isArray(store) ? store.find(m => String(m?.id || '').trim() === id) : null;
        if (!msg) return;
        const next = msg.placeholder ? undefined : archive;
        if (msg.archive === next) return;
        if (next === undefined) delete msg.archive;
        else msg.archive = next;
        const { serverId, channelId, peer } = scope;
        this.scheduleSaveStoredMessageCache(undefined, (serverId && channelId)
            ? [['serverChats', `${serverId}:${channelId}`]]
            : [['chats', peer]]);
    }

    async handleIncomingBrowserMessage(payload, retry = 0) {
        const id = String(payload?.id || '').trim();
        const sender = String(payload?.sender || '').trim();
        const receiver = String(payload?.receiver || '').trim();
        if (!id || !sender || !receiver) return;

        // Already decoded in THIS page session — skip the whole round trip.
        //
        // loadBrowserDmHistory feeds every history row through here on every sync,
        // and a sync happens on each refreshAfterKey (one per key_envelope_available
        // push), each syncActiveConversation and each reconnect. Without this guard
        // every one of them re-downloaded the archive, re-ran the WASM unpack and
        // wrapped each attachment in a FRESH Blob + object URL — and nothing ever
        // revoked the previous one, so the browser pinned the entire conversation
        // again per sync. Measured by scripts/memory_doctor: 11 syncs of a 20-message
        // 5 MB conversation retained 55 MB and issued 220 downloads. A real session
        // logged 1097 refreshAfterKey calls.
        //
        // Session-scoped on purpose, rather than a lookup in the message cache: a
        // cached `blob:` URL is already dead after a page reload (see the comment in
        // saveStoredMessageCache), and re-fetching is exactly what repairs it. A
        // fresh Set per page load keeps that repair while killing the in-session churn.
        if (!this._decodedBrowserMessageIds) this._decodedBrowserMessageIds = new Set();
        if (this._decodedBrowserMessageIds.has(id)) return;

        const serverId = payload?.server_id || null;
        const channelId = payload?.channel_id || null;
        const peer = sender === this.myName() ? receiver : sender;

        // После перезагрузки страницы: сообщение уже лежит в сохранённом кеше и было
        // расшифровано из ЭТОГО ЖЕ архива (`archive` = имя файла строки; правка меняет
        // имя) — не скачивать и не расшифровывать заново, взять из строки только
        // реакции. Байты вложений берутся из IndexedDB.
        if (await this.adoptCachedBrowserMessage(payload, { peer, serverId, channelId })) {
            this._decodedBrowserMessageIds.add(id);
            return;
        }

        if (!(await this.wasmAvailable())) return;

        const msgKeyVersion = Number(payload?.keyVersion ?? payload?.key_version) || 0;
        const dmScope = serverId ? '' : this.conversationScopeKey(peer);
        const isDm = !!dmScope && this.isDmScope(dmScope);
        // Личная переписка: нужен ключ направления ОТПРАВИТЕЛЯ, а не свой ключ
        // отправки. Нет его — вывести (шифротекст мог прийти только что); ждать
        // чужих конвертов больше нечего.
        if (isDm && !this.derivedDmKeysFrom(dmScope, sender).length) {
            if (String(sender).toLowerCase() === String(this.myName() || '').toLowerCase()) {
                await this.resolveDerivedDmKey(peer, { reason: 'handleIncomingBrowserMessage' });
            } else {
                await this.refreshIncomingDmKeys(sender, { reason: 'handleIncomingBrowserMessage', force: true });
            }
        }
        let key = isDm
            ? (this.derivedDmKeysFrom(dmScope, sender)[0] || '')
            : this.ensureConversationCryptoKey({
                peer: serverId ? null : peer,
                serverId,
                channelId,
                reason: 'handleIncomingBrowserMessage',
            });
        // Старое сообщение под прежним случайным ключом: он среди кандидатов ниже.
        if (isDm && !key && msgKeyVersion !== ZaliInterface.DM_DERIVED_KEY_VERSION) {
            key = this.conversationKeyCandidates(this.loadStoredConversationKeys(), dmScope)[0] || '';
        }
        for (let attempt = 0; !key && !isDm && attempt < 5; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 400));
            key = await this.resolveConversationCryptoKey({
                peer: serverId ? null : peer,
                serverId,
                channelId,
                reason: 'handleIncomingBrowserMessage',
            });
        }
        if (!key) {
            this.trace(`handleIncomingBrowserMessage missingKey id=${id} peer=${peer}`);
            // Record it so a key arriving later still triggers the reload that fetches
            // this message, and show the same placeholder the native shells show.
            this.markBrowserDecryptGap({ peer: serverId ? null : peer, serverId, channelId });
            this.showBrowserUndecryptablePlaceholder(payload, { peer, serverId, channelId }, '🔑 Получение ключа…');
            return;
        }

        const candidates = this.browserDecryptCandidates({
            peer: serverId ? null : peer,
            serverId,
            channelId,
            activeKey: key,
            sender,
            keyVersion: msgKeyVersion,
        });
        if (this.browserUnpackKnownToFail(id, candidates)) {
            this.trace(`handleIncomingBrowserMessage skipped id=${id} reason=known_undecryptable_with_current_keys`);
            this.markBrowserDecryptGap({ peer: serverId ? null : peer, serverId, channelId });
            this.showBrowserUndecryptablePlaceholder(payload, { peer, serverId, channelId }, '🔒 Сообщение зашифровано другим ключом');
            return;
        }

        try {
            // Небольшой архив приезжает прямо в кадре доставки (server/src/messages.rs,
            // `inlineArchive`) — тогда скачивать нечего. Это целый круг до сервера на
            // каждое входящее сообщение, а на остывшем пуле ещё и TLS-рукопожатие.
            // Битую строку не лечим здесь: молча падаем на скачивание, как раньше.
            let archiveBytes = this.decodeInlineArchive(payload?.inlineArchive);
            if (!archiveBytes) {
                // A `.zali` archive carries the message's attachments, so this is a bulk
                // transfer, not an API round trip — the general request timeout would
                // abort a large but perfectly healthy download.
                let res = null;
                try {
                    res = await this.apiFetch(this.apiRoutes.messages.download(id), {
                        timeoutMs: TRANSFER_REQUEST_TIMEOUT_MS,
                    });
                } catch (e) {
                    // Сеть оборвалась (iOS приостановил страницу посреди загрузки) — не терять сообщение.
                    this.scheduleBrowserMessageRetry(payload, retry, { peer: serverId ? null : peer, serverId, channelId });
                    return;
                }
                if (!res.ok) {
                    // Повтор — только на сбои, которые могут пройти сами (5xx, 408, 429). Отказ
                    // 4xx (сообщение удалено, доступа нет) повтором не лечится: молча выходим.
                    if (res.status >= 500 || res.status === 408 || res.status === 429) {
                        this.scheduleBrowserMessageRetry(payload, retry, { peer: serverId ? null : peer, serverId, channelId });
                    } else {
                        this.trace(`handleIncomingBrowserMessage download refused id=${id} status=${res.status}`);
                    }
                    return;
                }
                archiveBytes = new Uint8Array(await res.arrayBuffer());
            }
            const unpacked = await this.unpackBrowserMessageWithCandidates(archiveBytes, candidates, id);
            const attachments = (unpacked.attachments || []).map((att, index) => {
                // `new Uint8Array(...)` is load-bearing: an older cached wasm build hands
                // `bytes` back as a plain JS Array of numbers, and `new Blob([array])`
                // stringifies it into "137,80,78,..." — a corrupt, ~3x larger file.
                const blob = att.bytes?.length
                    ? new Blob(
                        [att.bytes instanceof Uint8Array ? att.bytes : new Uint8Array(att.bytes)],
                        { type: att.mimeType || 'application/octet-stream' },
                    )
                    : null;
                // Байты — в IndexedDB, чтобы после запуска PWA не качать фото заново (см. attachment_store.js).
                // Ключ совпадает с restoreBrowserAttachmentBytes(): id сообщения, позиция, имя.
                if (blob && !this.hasNativeBridge() && window.ZaliAttachmentStore) {
                    void window.ZaliAttachmentStore.put(this.attachmentStorageKey({ id }, { name: att.name }, index), blob);
                }
                return {
                    name: att.name,
                    mimeType: att.mimeType,
                    kind: att.kind,
                    size: att.bytes?.length || 0,
                    dataUrl: blob ? URL.createObjectURL(blob) : '',
                    archivePath: att.archivePath,
                };
            });
            this.bus.send('zali_interface:receive_message', {
                id,
                // Both spellings on purpose: the live WS payload is a serialized
                // `Message` (snake_case `client_id`), while history rows from
                // GET /api/messages/:user are `MessageResponse`, which renames the
                // field to `clientId`. Reading only the snake_case one left every
                // history row without a clientId, so finalizePendingMessage() never
                // reconciled the locally-echoed copy — after a reload your own sent
                // message showed twice, one of them stuck on "sending" forever.
                clientId: payload?.clientId || payload?.client_id || '',
                // Автор — тот, кого сервер проставил из JWT. `sender` внутри архива
                // пишет сам отправитель и может назваться кем угодно (аудит 2026-11-19).
                sender: sender || unpacked.sender,
                receiver,
                text: unpacked.text,
                // Decrypted by the WASM core alongside the body; without this the
                // browser client would render replies as ordinary messages.
                reply: unpacked.reply || '',
                // Запись о звонке (JSON-строка, как у нативных шеллов) — без неё
                // история браузера показывала её голым текстом-сводкой
                // («Исходящий звонок · 3:09») вместо карточки звонка.
                call: unpacked.call || '',
                // Время сервера — то же, что у строк истории и у нативных оболочек. Время
                // из архива пишут часы отправителя: они врут, и одно и то же сообщение
                // в браузере и на Mac стояло в разных местах ленты. Архив — запасной путь.
                timestamp: this.normalizeMessageTimestamp(payload?.timestamp)
                    || this.normalizeMessageTimestamp(unpacked.timestamp),
                attachments,
                reactions: payload?.reactions || [],
                myReactions: payload?.myReactions || payload?.my_reactions || [],
                serverId,
                channelId,
            });
            this.markBrowserMessageArchive(payload, { peer, serverId, channelId });
            // Only after a delivery that actually succeeded: a message marked here
            // on a failed attempt would never be retried once its key arrives.
            this._decodedBrowserMessageIds.add(id);
            // Ids only (no payload), but a long-lived tab in a busy channel should
            // still not grow this without bound. Dropping the oldest entry costs at
            // most one redundant re-fetch of a message that far back in history.
            if (this._decodedBrowserMessageIds.size > 5000) {
                this._decodedBrowserMessageIds.delete(this._decodedBrowserMessageIds.values().next().value);
            }
        } catch (e) {
            this.trace(`handleIncomingBrowserMessage failed id=${id} error=${e?.message || e}`);
            this.markBrowserDecryptGap({ peer: serverId ? null : peer, serverId, channelId });
            // Unlike the native shells, this path fails silently otherwise — there
            // is no placeholder message for the render-time hook in
            // detectSystemNotice() to catch, so this is the only place a
            // browser-client decrypt/unpack failure ever gets reported at all.
            void this.reportDecryptFailure({
                reason: 'browser-unpack-failed',
                clientError: `${e?.name || 'Error'}: ${e?.message || e}`,
                messageId: id,
                clientId: payload?.clientId || payload?.client_id || '',
                sender,
                receiver,
                serverId,
                channelId,
                messageTimestamp: payload?.timestamp,
            });
        }
    }

    // Opens a downloaded archive with every key this device could plausibly have
    // encrypted it under, not just the scope's current active key.
    //
    // The native shells have always done this — macOS `renderHistoryRecord` and
    // Windows `candidate_message_keys` both try the scope key, then every other key
    // the account holds — and the whole `alt:` mechanism exists to keep a superseded
    // key usable for decryption after it has been demoted. The browser path ignored
    // all of it and passed one key to unpackMessage(), so in a browser tab or the
    // PWA every message written before a conversation converged was permanently
    // unreadable, with no placeholder and no retry: exactly the messages the
    // candidate pool was built to rescue.
    //
    // Ordering matters for cost, not correctness: each failed attempt is a full
    // PBKDF2-SHA256 210 000 derivation, so the key most likely to work goes first
    // and the account-wide sweep last.
    browserDecryptCandidates({ peer = null, serverId = null, channelId = null, activeKey = '', sender = '', keyVersion = 0 } = {}) {
        const scope = this.conversationScopeKey(peer, serverId, channelId);
        const stored = this.loadStoredConversationKeys();
        const candidates = [];
        const push = (value) => {
            const key = String(value || '').trim();
            if (key && !candidates.includes(key)) candidates.push(key);
        };
        // Выводимые ключи личной переписки (dm_keys.js): ключ направления отправителя
        // известен точно, поэтому сообщение с key_version 3 пробуется только ими —
        // без перебора старых ключей и чужих переписок.
        if (scope && this.isDmScope(scope)) {
            const derived = sender
                ? this.derivedDmKeysFrom(scope, sender)
                : [...this.derivedDmKeysFrom(scope, peer), ...this.derivedDmKeysFrom(scope, this.myName())];
            derived.forEach(push);
            if (Number(keyVersion) === ZaliInterface.DM_DERIVED_KEY_VERSION) return candidates;
        }
        push(activeKey);
        if (scope) this.conversationKeyCandidates(stored, scope).forEach(push);
        // Last resort, mirroring both native shells: a message whose scope→key
        // mapping is stale or missing may still open under a key filed elsewhere.
        // Sorted by scope name, not insertion order: macOS (`allConversationKeys.keys.sorted()`)
        // and Windows (cache.rs) walk the same map in sorted order, so under the cap of 12 every
        // platform tries the same keys. Insertion order made the browser's tail differ from theirs.
        Object.keys(stored).sort().forEach(name => push(stored[name]));

        // Bounded for the same reason the native shells bound theirs: every candidate
        // that does not fit costs two PBKDF2-SHA256 passes at 210 000 iterations, and
        // `alt:` keys accumulate for the life of a conversation. The scoped candidates
        // come first and are the ones that can realistically work; the account-wide
        // tail is a heuristic and does not deserve an unbounded budget.
        return candidates.slice(0, ZaliInterface.MAX_DECRYPT_CANDIDATES);
    }

    // Has this exact message already been tried against exactly this candidate list?
    //
    // Checked BEFORE the archive is fetched, not just before the sweep: a message
    // nothing can open is re-encountered on every history load, and re-downloading it
    // to re-derive the same failures is the larger half of the waste. The memo is
    // keyed on the candidate list itself, so the first new key changes it and the
    // retry — download included — happens immediately.
    browserUnpackKnownToFail(messageId, candidates) {
        const id = String(messageId || '').trim();
        if (!id || !this._failedBrowserUnpacks) return false;
        return this._failedBrowserUnpacks.get(id) === candidates.join('|');
    }

    rememberBrowserUnpackFailure(messageId, candidates) {
        const id = String(messageId || '').trim();
        if (!id) return;
        if (!this._failedBrowserUnpacks) this._failedBrowserUnpacks = new Map();
        this._failedBrowserUnpacks.set(id, candidates.join('|'));
        if (this._failedBrowserUnpacks.size > 4000) {
            this._failedBrowserUnpacks.delete(this._failedBrowserUnpacks.keys().next().value);
        }
    }

    async unpackBrowserMessageWithCandidates(archiveBytes, candidates, messageId = '') {
        let lastError = null;
        for (const [index, candidate] of candidates.entries()) {
            try {
                const unpacked = await window.ZaliWasm.unpackMessage(archiveBytes, candidate);
                if (messageId && this._failedBrowserUnpacks) {
                    this._failedBrowserUnpacks.delete(String(messageId).trim());
                }
                // Не первым ключом — переписка живёт на нескольких ключах (смена ключа,
                // разъехавшиеся устройства): каждая такая расшифровка стоит лишних попыток.
                this.countStat?.(index === 0 ? 'keys.msg_open' : 'keys.msg_open_fallback_key');
                return unpacked;
            } catch (e) {
                lastError = e;
            }
        }
        this.countStat?.(candidates.length ? 'keys.msg_open_fail' : 'keys.msg_open_fail_no_key');
        this.rememberBrowserUnpackFailure(messageId, candidates);
        throw lastError || new Error('Нет ключа для расшифровки сообщения');
    }

    // Архивы в ответе истории — один раз на разговор за сессию (см.
    // loadBrowserDmHistory). Неудачный запрос (HTTP-ошибка или сеть — например,
    // сервер ещё не поднялся при старте) отдаёт право обратно.
    takeHistoryInlineArchives(scope) {
        if (!this._historyInlineTaken) this._historyInlineTaken = new Set();
        if (this._historyInlineTaken.has(scope)) return false;
        this._historyInlineTaken.add(scope);
        return true;
    }

    releaseHistoryInlineArchives(scope, taken) {
        if (taken) this._historyInlineTaken?.delete(scope);
    }

    // Загрузка, после которой часть строк так и не расшифрована (ключ пришёл
    // позже), не должна «съедать» право: иначе ровно та загрузка, что их
    // откроет, пойдёт по одному GET /api/download/:id на строку.
    releaseHistoryInlineIfUndecoded(scope, taken, rows) {
        if (!taken || !Array.isArray(rows)) return;
        const decoded = this._decodedBrowserMessageIds;
        const missing = rows.some(row => {
            const id = String(row?.id || '').trim();
            return id && !(decoded && decoded.has(id));
        });
        if (missing) this.releaseHistoryInlineArchives(scope, taken);
    }

    // Fallback for loading DM history from a plain browser tab (no native shell to do
    // it via REFRESH_HISTORY). Downloads + decrypts each message metadata row returned
    // by GET /api/messages/:user and feeds it through receiveMessage(), same as above.
    // Параллельные загрузки истории одного чата (старт, переподключение,
    // догонялка контактов, refreshAfterKey) склеиваются: пока идёт одна, вторая
    // не стартует, а ставит один повтор после неё. Иначе каждая параллельная
    // качала все ещё не расшифрованные строки сама — по 3 GET /api/download на
    // строку после рестарта сервера, — и без права на архивы в ответе, которое
    // держала первая.
    async loadBrowserDmHistory(peer, key) {
        // Ключ здесь только «можно ли читать»: строки открывает handleIncomingBrowserMessage
        // своими кандидатами. У личной переписки без ключа отправки (собеседник не
        // обновился) история под старыми ключами всё равно читается.
        if (!key && this.isDmScope(this.conversationScopeKey(peer))) key = 'dm-derived';
        if (!peer || !key) return;
        const inflight = this._dmHistoryInflight || (this._dmHistoryInflight = new Map());
        const running = inflight.get(peer);
        if (running) {
            running.again = key;
            return running.promise;
        }
        const entry = { again: '', promise: null };
        inflight.set(peer, entry);
        entry.promise = (async () => {
            try {
                let nextKey = key;
                while (nextKey) {
                    entry.again = '';
                    await this._loadBrowserDmHistoryOnce(peer, nextKey);
                    nextKey = entry.again;
                }
            } finally {
                inflight.delete(peer);
            }
        })();
        return entry.promise;
    }

    async _loadBrowserDmHistoryOnce(peer, key) {
        if (!(await this.wasmAvailable())) return;
        // Дельта: после первой полной загрузки чата за сессию повторные (догонка после
        // переподключения, страховочный опрос, возврат на вкладку) просят только строки
        // не старше последней виденной (`since`). Всё более старое уже прошло через
        // handleIncomingBrowserMessage и в этой сессии отсекалось бы по id — но страницы
        // по 200 строк качались целиком. Пропуск расшифровки (ключ пришёл позже) требует
        // перечитать именно старые строки — тогда снова полная загрузка.
        if (!this._dmHistorySince) this._dmHistorySince = new Map();
        // Первая загрузка чата за сессию — это воспроизведение уже прочитанного, а не новые
        // сообщения: без уведомлений (как peerAlreadyPrimed в нативной догрузке, state_sync.js).
        const replayKey = `dm:${peer}`;
        const firstLoad = !this._dmHistorySince.has(peer);
        const gapScope = this.conversationScopeKey(peer);
        const since = this._browserDecryptGaps?.has(gapScope) ? '' : (this._dmHistorySince.get(peer) || '');
        // Cleared before the walk, not after: every row is fed through
        // handleIncomingBrowserMessage below, which re-marks the gap for anything it
        // still cannot open. A gap that survives this load is therefore a real one,
        // and a conversation that has been repaired stops asking for reloads.
        this.clearBrowserDecryptGap({ peer });
        try {
            // Первая загрузка чата за сессию просит архивы прямо в ответе
            // (`inlineArchives`, server/src/messages.rs) — иначе каждая строка
            // истории — отдельный GET /api/download/:id. Повторные синхронизации
            // их не просят: всё уже расшифрованное отсекает
            // _decodedBrowserMessageIds, и байты гонялись бы впустую.
            //
            // Постранично, как каналы: без limit сервер отдаёт 50 САМЫХ СТАРЫХ
            // строк, и всё, что новее, в браузер после перезагрузки не попадало.
            const inlineScope = `dm:${peer}`;
            const inlineArchives = this.takeHistoryInlineArchives(inlineScope);
            const PAGE = 200;
            let rows = [];
            let complete = false;
            const startedMono = performance.now();
            try {
                for (let offset = 0; ; offset += PAGE) {
                    const res = await this.apiFetch(this.apiRoutes.messages.direct(peer, { inlineArchives, limit: PAGE, offset, since }));
                    if (!res.ok) break;
                    const page = await res.json();
                    if (!Array.isArray(page)) break;
                    rows = rows.concat(page);
                    if (page.length < PAGE) { complete = true; break; }
                }
            } finally {
                if (!complete) this.releaseHistoryInlineArchives(inlineScope, inlineArchives);
            }
            if (!complete && !rows.length) return;
            if (complete) {
                // Отметка — самая поздняя строка ответа (или прежняя, если новых нет).
                // Сравнивать как время, не как строки: chrono пишет дробную часть
                // переменной длины, и «…:00.5Z» строкой меньше «…:00Z».
                const at = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : -Infinity; };
                let newest = rows.map(r => String(r?.timestamp || '')).reduce((a, b) => (at(b) > at(a) ? b : a), since);
                // Пустой чат: отметка — время сервера на старте загрузки минус 5 с запаса
                // (иначе он после первой загрузки догонялся бы всегда целиком). serverNowMs
                // кеширует опору на 10 минут — это не больше одного GET /api/time.
                if (!newest) {
                    const now = await this.serverNowMs().catch(() => NaN);
                    if (Number.isFinite(now)) newest = new Date(now - (performance.now() - startedMono) - 5000).toISOString();
                }
                if (newest) this._dmHistorySince.set(peer, newest);
            }
            // Bounded concurrency instead of one strictly serial pass. Each row is an
            // independent download plus a WASM unpack, and doing them one after another
            // made a history load take the sum of every round trip. Kept small on
            // purpose: the requests still share the five-slot apiFetch pool, and going
            // wider here would starve the envelope sync and the live message path
            // behind a history load rather than speed anything up.
            const HISTORY_CONCURRENCY = 4;
            let next = 0;
            const worker = async () => {
                while (next < rows.length) {
                    const row = rows[next++];
                    await this.handleIncomingBrowserMessage(row);
                }
            };
            // Пока строки идут потоком, ленту и список не перерисовываем на каждую (см. streamRenderDone).
            this._historyStreamDepth = (this._historyStreamDepth || 0) + 1;
            if (firstLoad) (this._historyReplayKeys || (this._historyReplayKeys = new Set())).add(replayKey);
            try {
                await Promise.all(
                    Array.from({ length: Math.min(HISTORY_CONCURRENCY, rows.length) }, worker)
                );
            } finally {
                this._historyReplayKeys?.delete(replayKey);
                this._historyStreamDepth = Math.max(0, (this._historyStreamDepth || 1) - 1);
                if (!this._historyStreamDepth) this.flushStreamRender(this._streamRenderVisible);
            }
            // Строки, которые не открылись (ключ ещё не пришёл), будут скачиваться
            // заново — пусть следующая загрузка снова попросит их архивы в ответе.
            this.releaseHistoryInlineIfUndecoded(inlineScope, inlineArchives, rows);
        } catch (e) {
            this.trace(`loadBrowserDmHistory failed peer=${peer} error=${e?.message || e}`);
        }
    }

    // Повтор неудачного скачивания архива: 3 попытки с паузой. Строка остаётся помеченной как
    // пробел (markBrowserDecryptGap), поэтому если повторы не помогли, следующая загрузка
    // переспросит её сама. Дедупликация по _decodedBrowserMessageIds делает повтор безопасным.
    scheduleBrowserMessageRetry(payload, retry, scope) {
        const id = String(payload?.id || '').trim();
        this.markBrowserDecryptGap(scope);
        if (retry >= 3) {
            this.trace(`handleIncomingBrowserMessage giveUp id=${id} retries=${retry}`);
            return;
        }
        const delayMs = [3000, 10000, 30000][retry];
        this.trace(`handleIncomingBrowserMessage retry id=${id} attempt=${retry + 1} in=${delayMs}ms`);
        // Таймер помнит аккаунт, для которого был запланирован: после выхода или смены
        // аккаунта повтор чужого сообщения не выполняем.
        if (!this._browserRetryTimers) this._browserRetryTimers = new Map();
        const owner = this.S.session?.username || '';
        const timer = setTimeout(() => {
            this._browserRetryTimers.delete(timer);
            if ((this.S.session?.username || '') !== owner) return;
            void this.handleIncomingBrowserMessage(payload, retry + 1);
        }, delayMs);
        this._browserRetryTimers.set(timer, owner);
    }

    // Отменяет отложенные повторы загрузки (выход из аккаунта).
    cancelBrowserMessageRetries() {
        for (const timer of this._browserRetryTimers?.keys() || []) clearTimeout(timer);
        this._browserRetryTimers?.clear();
    }

    _getKey() {
        try {
            return this.ensureConversationCryptoKey({
                peer: this.currentConversationMode() === 'servers' ? null : this.S.current,
                serverId: this.currentConversationMode() === 'servers' ? this.currentServer()?.id || null : null,
                channelId: this.currentConversationMode() === 'servers' ? this.currentChannel()?.id || null : null,
                reason: '_getKey'
            });
        } catch (e) {
            return '';
        }
    }

    updateSendButtonState() {
        const btn = document.getElementById('sendBtn');
        const inp = document.getElementById('msgInput');
        const hasText = !!(inp && inp.value.trim().length);
        const hasAttachments = this.S.draftAttachments.length > 0;
        const channel = this.currentChannel();
        const canSend = this.currentConversationMode() === 'servers'
            ? !!(this.currentServer() && channel && !this.isVoiceChannel(channel))
            : !!this.S.current;
        if (btn) btn.disabled = !(hasText || hasAttachments) || !canSend;
        // Без собеседника или канала писать некуда: поле и вложения отключены с
        // причиной в подсказке (в голосовом канале поле остаётся как было).
        // Режим берём из навигации, а не из currentConversationMode(): без выбранного
        // канала тот честно отвечает 'dm', и поле осталось бы живым для чужого диалога.
        const servers = this.S.navMode === 'servers';
        const noTarget = servers ? !(this.currentServer() && channel) : !this.S.current;
        // Канал «как в Telegram»: посты пишут только админы (spaces.js: canPostToChannel).
        const readOnly = servers && !noTarget && !this.canPostToChannel(this.currentServer(), channel);
        if (btn && readOnly) btn.disabled = true;
        if (inp) {
            inp.disabled = noTarget || readOnly;
            inp.placeholder = readOnly
                ? 'Писать в канале могут только админы'
                : (noTarget
                    ? (servers ? 'Выберите канал, чтобы написать' : 'Выберите собеседника, чтобы написать')
                    : (servers && this.composerSpacePlaceholder?.()) || 'Сообщение...');
        }
        for (const id of ['attachBtn', 'coinTransferBtn']) {
            const control = document.getElementById(id);
            if (control) control.disabled = noTarget || readOnly;
        }
        this.syncGifButton?.();
    }

    // --- Bus Command Handlers ---

    // Новое сообщение — на своё место по времени, а не в конец. Сюда идут не только живые
    // кадры: браузер и PWA прогоняют через receiveMessage и историю (loadBrowserDmHistory,
    // loadServerMessages), и пропущенное за обрыв старое сообщение, догруженное после
    // нового живого, вставало НИЖЕ него — лента и превью в списке чатов показывали старое
    // последним. Обычный случай (новое новее всех) — по-прежнему push без сдвигов.
    insertMessageByTime(msgs, message) {
        const at = this.messageTimestampValue(message.timestamp);
        let index = msgs.length;
        while (index > 0 && this.messageTimestampValue(msgs[index - 1]?.timestamp) > at) index -= 1;
        if (index === msgs.length) msgs.push(message);
        else msgs.splice(index, 0, message);
        return index;
    }

    receiveMessage(payload = {}) {
        // Call records are not chat text and DM-only, so they take their own path
        // instead of being threaded through both branches of the logic below.
        const callRecord = this.parseCallRecordPayload(payload) || this.legacyCallRecordFromText(payload);
        if (callRecord) {
            const clientId = String(payload?.clientId || payload?.client_id || '').trim();
            if (clientId) this.dropPendingOutbox(clientId);
            this.applyCallRecordMessage(callRecord, payload);
            return;
        }
        const {
            id,
            sender,
            receiver,
            text,
            timestamp,
            attachments,
            reactions,
            myReactions,
        } = payload || {};
        // Заглушка непрочитанного (showBrowserUndecryptablePlaceholder): строка, а не сообщение.
        const placeholder = payload?.placeholder === true;
        // Уже удалено (кадр удаления обогнал доставку) — не воскрешать (deleted_sync.js).
        if (this.isTombstonedMessage?.(id)) return;
        // Написал — значит, печатать перестал: облачко «Печатает…» гаснет сразу.
        this.clearRemoteTyping?.(sender);
        // Opaque quote string straight from the archive. This handler rebuilds the
        // stored message field by field (it does not spread the payload), so a
        // field left out here is silently lost on live delivery and only reappears
        // after the next history reload.
        const reply = String(payload?.reply || '');
        // Старые оболочки Android слали JSON null как строку "null" (org.json optString) —
        // личка уезжала бы в «канал null:null». Отбрасываем литералы здесь тоже, чтобы
        // сборка с исправленным вебом, но не обновлённой оболочкой, не ломала доставку.
        const cleanId = (value) => {
            const text = String(value ?? '').trim();
            return text && text !== 'null' && text !== 'undefined' ? text : null;
        };
        const serverId = cleanId(payload?.serverId) || cleanId(payload?.server_id);
        const channelId = cleanId(payload?.channelId) || cleanId(payload?.channel_id);
        const clientId = String(payload?.clientId || payload?.client_id || '').trim();
        // Время сервера (оболочки берут его из кадра доставки). Его может не быть —
        // старая оболочка, — тогда новое сообщение получает текущий момент, а уже
        // известное сохраняет своё: раньше КАЖДАЯ повторная доставка (догонялка,
        // уведомление из фона при открытии) переписывала время на «сейчас».
        const incomingTs = this.normalizeMessageTimestamp(timestamp);
        this.trace(`receiveMessage id=${String(id || '').trim()} clientId=${clientId || 'none'} sender=${String(sender || '').trim()} receiver=${String(receiver || '').trim()} server=${serverId || 'dm'} channel=${channelId || 'dm'} textBytes=${String(text || '').length} attachments=${Array.isArray(attachments) ? attachments.length : 0} reactions=${Array.isArray(reactions) ? reactions.length : 0}`);
        if (clientId) {
            const reconciled = this.finalizePendingMessage(clientId, id, { timestamp: incomingTs });
            if (reconciled) {
                const statusChanged = this._finalizeChanged !== false;
                this.dropPendingOutbox(clientId);
                // The one thing reconciliation must still take from the incoming
                // copy — see adoptAttachmentPayloads().
                const peer = String(sender || '').trim() === this.myName()
                    ? String(receiver || '').trim()
                    : String(sender || '').trim();
                const store = (serverId && channelId)
                    ? this.S.serverChats[`${serverId}:${channelId}`]
                    : this.S.chats[peer];
                const adopted = this.adoptAttachmentPayloads(store, {
                    msgId: id,
                    clientId,
                    attachments: this.normalizeAttachments(attachments),
                });
                // ...and an edit — see adoptEditedContent().
                const edited = this.adoptEditedContent(store, { msgId: id, text, reply });
                if (edited || adopted) {
                    this.scheduleSaveStoredMessageCache(undefined, (serverId && channelId)
                        ? [['serverChats', `${serverId}:${channelId}`]]
                        : [['chats', peer]]);
                }
                // Повторная доставка уже подтверждённого сообщения без правки и без
                // новых вложений ничего не меняет — ни ленту, ни список, ни журнал.
                if (!statusChanged && !adopted && !edited) return;
                if (serverId && channelId) {
                    this.renderServerInterface();
                } else {
                    this.scheduleRenderMessages();
                    this.renderContacts();
                }
                if (statusChanged) {
                    this.addLogEntry({ type: 'SUCCESS', msg: `Сообщение подтверждено сервером: ${sender}`, ts: new Date().toLocaleTimeString() });
                }
                return;
            }
        }
        if (serverId && channelId) {
            const key = `${serverId}:${channelId}`;
            const msgs = this.S.serverChats[key] || (this.S.serverChats[key] = []);
            const incomingAttachments = this.normalizeAttachments(attachments);
            const incomingReactions = this.normalizeReactions(reactions);
            const incomingText = this.sanitizeDecryptionErrorText(text);
            const messageId = String(id || '').trim();
            const attachmentKey = incomingAttachments.map(att => `${att.name}:${att.kind}:${att.size}`).join('|');
            const existingIndex = messageId
                ? msgs.findIndex(m => String(m.id || '').trim() === messageId)
                : msgs.findIndex(m =>
                    m.sender === sender &&
                    m.text === incomingText &&
                    this.normalizeAttachments(m.attachments).map(att => `${att.name}:${att.kind}:${att.size}`).join('|') === attachmentKey
                );
            if (existingIndex >= 0) {
                const prev = msgs[existingIndex];
                msgs[existingIndex] = {
                    ...prev,
                    id: messageId || prev.id || '',
                    clientId: clientId || prev.clientId || '',
                    sender: sender || prev.sender || '',
                    receiver: receiver || prev.receiver || '',
                    text: incomingText || prev.text || '',
                    attachments: incomingAttachments.length ? this.keepAttachmentPayloads(incomingAttachments, prev.attachments) : this.normalizeAttachments(prev.attachments),
                    reactions: incomingReactions.length ? incomingReactions : this.normalizeReactions(prev.reactions),
                    myReactions: this.normalizeMyReactions(myReactions?.length ? myReactions : prev.myReactions),
                    timestamp: incomingTs || prev.timestamp || new Date().toISOString(),
                    reply: reply || prev.reply || '',
                    serverId: serverId || prev.serverId || '',
                    channelId: channelId || prev.channelId || '',
                };
            } else {
                this.insertMessageByTime(msgs, {
                    id: messageId,
                    clientId,
                    sender,
                    receiver,
                    text: incomingText,
                    attachments: incomingAttachments,
                    reactions: incomingReactions,
                    myReactions: this.normalizeMyReactions(myReactions),
                    timestamp: incomingTs || new Date().toISOString(),
                    reply,
                    serverId,
                    channelId,
                });
                // "Visible" requires both the matching channel AND the servers view being
                // active — currentServerChatKey() keeps returning the selected channel
                // even while the user is looking at DMs, which used to swallow the
                // notification for messages arriving in that channel. The window itself
                // must also be in front of the user — see isAppAttended().
                if (placeholder) {
                    // Заглушка — без уведомления и без прочтения.
                } else if (this._historyReplayKeys?.has(`ch:${key}`)) {
                    // Первая загрузка истории канала в этой сессии — не уведомляем.
                } else if (!this.isServerMessageAttended(key, { reply })) {
                    const replay = this._historyStreamDepth > 0;
                    // Комментарии канала — только ответ на мой комментарий (точку покажет пост).
                    if (!this.spaceCommentSilenced(serverId, channelId, reply)) {
                        this.notifyBackgroundMessage({ sender, text: incomingText, attachmentCount: incomingAttachments.length, serverId, channelId, messageId, ...(replay ? { timestamp: incomingTs || timestamp, catchUp: true, postId: this.spaceCommentPostId(this.spaceByCommentKey(key), { reply }) } : {}) });
                    }
                } else {
                    this.markConversationRead(true, key);
                    this.markSpaceThreadRead(key);
                }
            }
            this.scheduleSaveStoredMessageCache(undefined, [['serverChats', key]]);
            // Only render the channel's message list when it is actually the visible view.
            // currentServerChatKey() still returns the selected channel while the user is
            // in the DM view, so rendering on that alone painted channel messages into the
            // DM pane (and wasted work). Mirror the notification-visibility check above.
            if (this._historyStreamDepth > 0) {
                this.scheduleStreamRender(this.isServerChatVisible(key));
                return;
            }
            if (this.isServerChatVisible(key)) {
                this.scheduleRenderMessages();
            } else {
                this.renderServerInterface();
                this.renderContacts();
                // Комментарий пришёл, пока открыта лента постов: под постом меняются счётчик и точка.
                if (this.spaceFeedShowsCommentsOf(key)) this.scheduleRenderMessages();
            }
            this.scheduleConversationRefresh({
                serverId,
                channelId,
                reason: 'receiveMessageServer',
            });
            this.addLogEntry({ type: 'SUCCESS', msg: `Получено в канале ${serverId}/${channelId}: ${sender}`, ts: new Date().toLocaleTimeString() });
            return;
        }

        const peer = sender === this.myName() ? receiver : sender;
        // Заблокированный пишет в пустоту: не контакт, не чат, не счётчик.
        if (sender !== this.myName() && this.isUserBlocked(sender)) return;
        this.ensureContact(peer, timestamp);
        this.initChat(peer);
        const msgs = this.S.chats[peer];
        const incomingAttachments = this.normalizeAttachments(attachments);
        const incomingReactions = this.normalizeReactions(reactions);
        const incomingText = this.sanitizeDecryptionErrorText(text);
        const messageId = String(id || '').trim();
        const attachmentKey = incomingAttachments.map(att => `${att.name}:${att.kind}:${att.size}`).join('|');
        const existingIndex = messageId
            ? msgs.findIndex(m => String(m.id || '').trim() === messageId)
            : msgs.findIndex(m =>
                m.sender === sender &&
                m.text === incomingText &&
                this.normalizeAttachments(m.attachments).map(att => `${att.name}:${att.kind}:${att.size}`).join('|') === attachmentKey
            );
        if (existingIndex >= 0) {
            const prev = msgs[existingIndex];
            msgs[existingIndex] = {
                ...prev,
                id: messageId || prev.id || '',
                clientId: clientId || prev.clientId || '',
                sender: sender || prev.sender || '',
                receiver: receiver || prev.receiver || '',
                text: incomingText || prev.text || '',
                attachments: incomingAttachments.length ? this.keepAttachmentPayloads(incomingAttachments, prev.attachments) : this.normalizeAttachments(prev.attachments),
                reactions: incomingReactions.length ? incomingReactions : this.normalizeReactions(prev.reactions),
                myReactions: this.normalizeMyReactions(myReactions?.length ? myReactions : prev.myReactions),
                timestamp: incomingTs || prev.timestamp || new Date().toISOString(),
                reply: reply || prev.reply || '',
            };
        } else {
            this.insertMessageByTime(msgs, {
                id: messageId,
                clientId,
                sender,
                receiver,
                text: incomingText,
                attachments: incomingAttachments,
                reactions: incomingReactions,
                myReactions: this.normalizeMyReactions(myReactions),
                timestamp: incomingTs || new Date().toISOString(),
                reply,
            });
            // A DM is only truly visible when its chat is selected AND the DM view is
            // active — while the user is in the servers view the selected DM peer is
            // off-screen, and this notification used to be swallowed for it. The window
            // itself must also be in front of the user — see isAppAttended().
            if (placeholder) {
                // Заглушка — без уведомления и без прочтения.
            } else if (this._historyReplayKeys?.has(`dm:${peer}`)) {
                // Первая загрузка истории чата в этой сессии — не уведомляем.
            } else if (!this.isDmChatAttended(peer)) {
                // Догрузка истории (не живая доставка): только то, что новее отметки «прочитано».
                const replay = this._historyStreamDepth > 0;
                this.notifyBackgroundMessage({ sender, text: incomingText, attachmentCount: incomingAttachments.length, peer, messageId, ...(replay ? { timestamp: incomingTs || timestamp, catchUp: true } : {}) });
            } else {
                this.markConversationRead(false, peer);
            }
        }
        this.scheduleSaveStoredMessageCache(undefined, [['chats', peer]]);
        // Раньше здесь, если ничего не открыто, открывался чат отправителя — при запуске
        // это был любой чат, чья история пришла первой. Входящее само чат не открывает.
        // Поток истории: строки приходят по одной, перерисовка — один раз на пачку (streamRenderDone).
        if (this._historyStreamDepth > 0) {
            this.scheduleStreamRender(this.isDmChatVisible(peer));
            return;
        }
        if (this.isDmChatVisible(peer)) {
            this.scheduleRenderMessages();
        }
        // The sidebar row (preview, time, order, unread badge) changes whether or
        // not the chat is open. Skipping it for the open chat left its row showing
        // the previous message until something unrelated repainted the list; the
        // repaint now touches only the rows that changed (commitListRows).
        // Unread/notification bookkeeping (own-echo filtering included) already
        // happened above via notifyBackgroundMessage.
        this.renderContacts();
        this.addLogEntry({ type: 'SUCCESS', msg: `Получено: ${sender} → ${receiver}`, ts: new Date().toLocaleTimeString() });
    }
});
