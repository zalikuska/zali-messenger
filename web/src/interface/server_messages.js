// --- ZaliInterface: Загрузка сообщений серверов/каналов, синхронизация активного разговора. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    isOutgoingMessage(msg) {
        return String(msg?.sender || '').trim() === this.myName();
    }

    mergeServerChatMessages(key, incomingMessages, { replay = false } = {}) {
        const existing = Array.isArray(this.S.serverChats[key]) ? this.S.serverChats[key] : [];
        const merged = [];
        const mergedByKey = new Map();

        const makeIdentity = (msg) => {
            const normalized = {
                ...msg,
                id: String(msg?.id || '').trim(),
                clientId: String(msg?.clientId || '').trim(),
                serverId: msg?.serverId || msg?.server_id || null,
                channelId: msg?.channelId || msg?.channel_id || null,
            };
            const attachmentKey = this.normalizeAttachments(normalized.attachments)
                .map(att => `${att.name}:${att.kind}:${att.size}:${att.mimeType}`)
                .join('|');
            const identity = normalized.id || normalized.clientId || [
                normalized.sender || '',
                normalized.receiver || '',
                normalized.timestamp || '',
                normalized.text || '',
                attachmentKey,
            ].join('::');
            return { normalized, identity };
        };

        // Which identities were already known BEFORE this merge, so an incoming
        // message under a brand new identity can be told apart from a status/metadata
        // update to something we already had. Filled during the `existing` pass below
        // rather than by a separate map(): makeIdentity spreads the message object and
        // normalises its attachments, so precomputing the set ran that over the whole
        // channel history a second time — on every single incoming WS message.
        const existingIdentities = new Set();
        const newlyInserted = [];

        const upsert = (msg, { fromIncoming = false } = {}) => {
            const { normalized, identity } = makeIdentity(msg);
            const prev = mergedByKey.get(identity);
            const next = prev
                ? {
                    ...prev,
                    ...normalized,
                    // Заглушка расшифровки не затирает читаемый текст (mergeHistoryText).
                    text: this.mergeHistoryText(normalized.text, prev.text),
                    attachments: this.normalizeAttachments(normalized.attachments ?? prev.attachments),
                    reactions: this.normalizeReactions(normalized.reactions ?? prev.reactions),
                    myReactions: this.normalizeMyReactions(normalized.myReactions ?? prev.myReactions),
                }
                : {
                    ...normalized,
                    attachments: this.normalizeAttachments(normalized.attachments),
                    reactions: this.normalizeReactions(normalized.reactions),
                    myReactions: this.normalizeMyReactions(normalized.myReactions),
                };
            mergedByKey.set(identity, next);
            if (!prev) merged.push(identity);
            if (fromIncoming) {
                if (!existingIdentities.has(identity)) newlyInserted.push(next);
            } else {
                // The `existing` pass runs to completion before any incoming message
                // is upserted, so the set is fully populated by the time it is read.
                existingIdentities.add(identity);
            }
        };

        existing.forEach(msg => upsert(msg));
        (Array.isArray(incomingMessages) ? incomingMessages : []).forEach(msg => upsert(msg, { fromIncoming: true }));

        const next = merged
            .map(identity => mergedByKey.get(identity))
            .sort((a, b) => this.compareMessagesByTime(a, b));
        this.S.serverChats[key] = next;
        this.saveStoredServerChats();

        // First time this channel is ever merged in this session (initial history
        // load / first open), just prime the baseline silently — otherwise opening a
        // channel with months of history would replay it all as notifications. Only
        // merges AFTER that baseline (reconnect catch-up, background refreshes)
        // notify for genuinely new messages, same rule as loadHistory() for DMs.
        const alreadyPrimed = this._historyPrimedChannels.has(key);
        // Канал перед глазами: всё, что в нём теперь есть, прочитано (иначе отметка отстала бы
        // от сообщений, пришедших, пока он был открыт).
        if (this.isServerChatAttended(key)) {
            this.markConversationRead(true, key);
            this.markSpaceThreadRead(key);
        }
        if (!alreadyPrimed) {
            this._historyPrimedChannels.add(key);
        } else if (newlyInserted.length && !replay && !this._spaceFillKeys?.has(key)) {
            const attended = this.isServerChatAttended(key);
            const commented = this.spaceByCommentKey(key);
            newlyInserted.forEach(msg => {
                if (attended && this.isServerMessageAttended(key, msg)) return;
                // Комментарии канала — только ответ на мой комментарий (см. spaceCommentSilenced).
                if (this.spaceCommentSilenced(msg.serverId, msg.channelId, msg.reply)) return;
                this.notifyBackgroundMessage({
                    sender: msg.sender,
                    text: msg.text,
                    attachmentCount: this.normalizeAttachments(msg.attachments).length,
                    serverId: msg.serverId,
                    channelId: msg.channelId,
                    messageId: msg.id,
                    timestamp: msg.timestamp,
                    catchUp: true,
                    postId: commented ? this.spaceCommentPostId(commented, msg) : '',
                });
            });
            if (!attended || commented) {
                this.renderServerInterface();
                this.renderContacts();
            }
        }
        // Счётчик комментариев под постами и строка группы в списке чатов берутся из этой истории.
        if (newlyInserted.length) {
            if (this.spaceFeedShowsCommentsOf(key)) this.scheduleRenderMessages();
            if (!alreadyPrimed && this.uiNavMode() !== 'servers' && this.spaceServers().some(s => key.startsWith(`${s.id}:`))) this.renderContacts();
        }
        return next;
    }

    ensureServerSelection() {
        this.ensureServersState();
        const servers = Array.isArray(this.S.servers) ? this.S.servers : [];
        if (servers.length === 0) {
            this.S.activeServer = null;
            this.S.activeChannel = null;
            this.S.activeConversationType = 'dm';
            return;
        }

        const storedServer = this.loadStoredActiveServer();
        if (storedServer && servers.some(s => s.id === storedServer)) {
            this.S.activeServer = storedServer;
        } else if (!this.S.activeServer || !servers.some(s => s.id === this.S.activeServer)) {
            // По умолчанию — настоящий сервер: группы и каналы живут во вкладке «Чаты» (spaces.js).
            this.S.activeServer = servers.find(s => !s.space)?.id || null;
        }
        if (!this.S.activeServer) {
            this.S.activeChannel = null;
            return;
        }

        const server = this.currentServer();
        const storedChannel = this.loadStoredActiveChannel();
        if (server) {
            if (storedChannel && (server.channels || []).some(ch => ch.id === storedChannel)) {
                this.S.activeChannel = storedChannel;
            } else if (!this.S.activeChannel || !(server.channels || []).some(ch => ch.id === this.S.activeChannel)) {
                this.S.activeChannel = server.channels?.[0]?.id || null;
            }
            // Канал комментариев без выбранного поста — не место для старта: открываем ленту постов (spaces.js).
            if (server.space?.kind === 'channel' && this.S.activeChannel === server.space.commentChannelId && !this.S.spaceThread && !this.S.spaceDiscussion) {
                this.S.activeChannel = server.space.postChannelId || this.S.activeChannel;
            }
        }
    }

    // См. loadContacts: та же отметка для догонялки (loadServersUnlessFresh).
    loadServers(options = {}) {
        const load = { startedAt: Date.now() };
        // Неудача «свежей» не считается: приложение, запущенное без связи, после подключения
        // дожидалось той же сорвавшейся загрузки и оставалось без серверов, групп и каналов.
        load.promise = this._loadServersNow(options).then((ok) => { if (!ok) load.startedAt = 0; });
        this._serversLoad = load;
        return load.promise;
    }

    loadServersUnlessFresh(maxAgeMs) {
        const last = this._serversLoad;
        if (last && Date.now() - last.startedAt < maxAgeMs) return last.promise;
        return this.loadServers({ silent: true });
    }

    /** true — список получен с сервера. */
    async _loadServersNow({ silent = false } = {}) {
        try {
            if (!this.S.session?.token) {
                this.S.servers = [];
                this.ensureServerSelection();
                this.renderContacts();
                this.renderServerInterface();
                this.scheduleRenderMessages();
                return false;
            }
            const res = await this.apiFetch(this.apiRoutes.servers.list);
            if (!res.ok) {
                // Сервер ответил ошибкой — это не «серверов нет»: прежний список остаётся, иначе
                // группы и каналы пропадали из чатов до следующей удачной загрузки.
                this.ensureServerSelection();
                this.renderContacts();
                this.renderServerInterface();
                this.scheduleRenderMessages();
                return false;
            }
            const data = await res.json();
            const openSpace = this.inSpaceView() ? this.currentServer() : null;
            this.S.servers = this.normalizeServers(Array.isArray(data?.servers) ? data.servers : []);
            this.purgeForeignServerHistory();
            this.dropLostServers();
            if (openSpace && !this.S.servers.some(s => s.id === openSpace.id)) this.leaveLostSpace(openSpace);
            this.ensureServerSelection();
            this.renderContacts();
            this.renderServerInterface();
            this.scheduleRenderMessages();
            if (this.S.activeServer && this.S.activeChannel) {
                this.loadServerMessages(this.S.activeServer, this.S.activeChannel, { silent: true });
            }
            return true;
        } catch (e) {
            if (!silent) {
                this.addLogEntry({ type: 'WARN', msg: 'Не удалось загрузить серверы', ts: new Date().toLocaleTimeString() });
            }
            this.ensureServerSelection();
            this.renderContacts();
            this.renderServerInterface();
            this.scheduleRenderMessages();
            if (this.S.activeServer && this.S.activeChannel) {
                this.loadServerMessages(this.S.activeServer, this.S.activeChannel, { silent: true });
            }
            return false;
        }
    }

    // История канала, которого ещё нет ни в памяти, ни в кеше на диске, едет по
    // сети (браузер) или через нативный мост. Пока она в пути, лента пуста — и
    // раньше это рисовалось как «Нет сообщений в канале», которое через долю
    // секунды сменялось сообщениями: при каждом первом заходе в канал экран
    // «перемигивал». Теперь до ответа (или до таймаута, если ответа нет) лента
    // просто пуста, а «Нет сообщений» показывается, только когда это правда.
    static get SERVER_HISTORY_PENDING_MAX_MS() { return 4000; }

    markServerHistoryPending(key) {
        this._serverHistoryPending = this._serverHistoryPending || new Map();
        clearTimeout(this._serverHistoryPending.get(key));
        const timer = setTimeout(() => this.clearServerHistoryPending(key), ZaliInterface.SERVER_HISTORY_PENDING_MAX_MS);
        this._serverHistoryPending.set(key, timer);
    }

    clearServerHistoryPending(key) {
        const pending = this._serverHistoryPending;
        if (!pending || !pending.has(key)) return;
        clearTimeout(pending.get(key));
        pending.delete(key);
        if (this.currentServerChatKey() === key) this.scheduleRenderMessages();
    }

    isServerHistoryPending(key) {
        return !!this._serverHistoryPending?.has(key);
    }

    async loadServerMessages(serverId, channelId, { silent = false, catchUp = false } = {}) {
        const sid = String(serverId || '').trim();
        const cid = String(channelId || '').trim();
        if (!sid || !cid) return;
        this.trace(`loadServerMessages start server=${sid} channel=${cid} nativeHistory=${this.nativeSupports('serverHistory')}`);
        if (!this.S.session?.token) {
            this.scheduleRenderMessages();
            return;
        }
        const key = `${sid}:${cid}`;
        if (!Array.isArray(this.S.serverChats[key])) {
            this.S.serverChats[key] = [];
        }
        const channel = (this.currentServer()?.channels || []).find(item => item.id === cid) || null;
        if (this.isVoiceChannel(channel)) {
            this.scheduleRenderMessages();
            return;
        }
        if (this.S.serverChats[key].length === 0) this.markServerHistoryPending(key);
        this.scheduleRenderMessages();

        if (this.nativeSupports('serverHistory')) {
            const conversationKey = this.ensureConversationCryptoKey({
                serverId: sid,
                channelId: cid,
                reason: 'loadServerMessages',
            });
            this.postNativeMessage({
                type: NativeMessageTypes.LOAD_SERVER_HISTORY,
                serverId: sid,
                channelId: cid,
                key: conversationKey,
                catchUp,
            });
            return;
        }

        // No native shell to decrypt channel history for us — each row here is just
        // server-known metadata (id/sender/receiver/filename/timestamp), same as a DM
        // history row. Route it through the same WASM download+unpack path used for
        // live-received messages instead of showing "encrypted, needs native bridge".
        if (!(await this.wasmAvailable())) {
            this.clearServerHistoryPending(key);
            if (!silent) {
                this.addLogEntry({ type: 'WARN', msg: 'WASM недоступен: сообщения канала не будут расшифрованы', ts: new Date().toLocaleTimeString() });
            }
            return;
        }
        // See loadBrowserDmHistory: cleared before the walk, re-marked by any row this
        // pass still cannot open.
        this.clearBrowserDecryptGap({ serverId: sid, channelId: cid });
        // Первая загрузка канала за сессию — воспроизведение, а не новые сообщения: без уведомлений.
        const primed = this._channelHistoryPrimed || (this._channelHistoryPrimed = new Set());
        const replayKey = `ch:${key}`;
        const firstLoad = !primed.has(key);
        primed.add(key);
        try {
            const limit = 200;
            let offset = 0;
            let mergedCount = 0;
            // См. loadBrowserDmHistory: архивы в ответе — только при первой
            // загрузке канала за сессию, зато для всех её страниц.
            const inlineScope = `channel:${sid}:${cid}`;
            const inlineArchives = this.takeHistoryInlineArchives(inlineScope);
            let firstPageLoaded = false;
            while (true) {
                let res;
                try {
                    res = await this.apiFetch(this.apiRoutes.servers.channelMessages(sid, cid, limit, offset, { inlineArchives }));
                } finally {
                    if (!firstPageLoaded && !res?.ok) this.releaseHistoryInlineArchives(inlineScope, inlineArchives);
                }
                if (res.ok) firstPageLoaded = true;
                if (!res.ok) {
                    const text = await res.text().catch(() => '');
                    this.trace(`loadServerMessages failed server=${sid} channel=${cid} status=${res.status} offset=${offset} body=${text.slice(0, 300)}`);
                    if (!silent) {
                        this.addLogEntry({ type: 'WARN', msg: `Не удалось загрузить сообщения канала ${cid}`, ts: new Date().toLocaleTimeString() });
                    }
                    return;
                }
                const messages = await res.json();
                const batch = Array.isArray(messages) ? messages : [];
                this.trace(`loadServerMessages success server=${sid} channel=${cid} offset=${offset} count=${batch.length}`);
                // Строки канала — тот же поток, что история лички: перерисовка один раз на пачку (streamRenderDone).
                this._historyStreamDepth = (this._historyStreamDepth || 0) + 1;
                if (firstLoad) (this._historyReplayKeys || (this._historyReplayKeys = new Set())).add(replayKey);
                try {
                    for (const msg of batch) {
                        await this.handleIncomingBrowserMessage(msg);
                    }
                } finally {
                    this._historyReplayKeys?.delete(replayKey);
                    this._historyStreamDepth = Math.max(0, (this._historyStreamDepth || 1) - 1);
                    if (!this._historyStreamDepth) this.flushStreamRender(this._streamRenderVisible);
                }
                if (inlineArchives) this.releaseHistoryInlineIfUndecoded(inlineScope, inlineArchives, batch);
                mergedCount += batch.length;
                if (batch.length < limit) break;
                offset += limit;
            }
            this.trace(`loadServerMessages merged server=${sid} channel=${cid} count=${mergedCount}`);
        } catch (e) {
            if (!silent) {
                this.addLogEntry({ type: 'ERROR', msg: `Ошибка загрузки канала ${cid}: ${e?.message || e}`, ts: new Date().toLocaleTimeString() });
            }
        } finally {
            this.clearServerHistoryPending(key);
        }
    }

    loadServerHistory(payload) {
        if (!payload || typeof payload !== 'object') return;
        const serverId = String(payload.serverId || payload.server_id || '').trim();
        const channelId = String(payload.channelId || payload.channel_id || '').trim();
        const messages = Array.isArray(payload.messages) ? payload.messages : [];
        const partialPart = payload.partial === true;
        if (!serverId || !channelId) return;
        const queue = messages.filter(msg => msg && typeof msg === 'object');
        const historyStartedAt = this.nowMs();
        this.trace(`loadServerHistory start server=${serverId} channel=${channelId} count=${queue.length}`);
        const key = `${serverId}:${channelId}`;
        // Потоковая выдача (Android): первая часть первой загрузки уже «прогрела» канал, и старые
        // строки второй части сошли бы за новые — с уведомлением на каждую. Помним, что догружается.
        const replays = this._channelReplayKeys || (this._channelReplayKeys = new Set());
        if (partialPart && !this._historyPrimedChannels.has(key)) replays.add(key);
        const replay = !partialPart && replays.delete(key);
        const reconciled = [];
        // Поиск дыры после долгого офлайна — см. noteHistoryGap (message_list.js).
        const gapStore = Array.isArray(this.S.serverChats[key]) ? this.S.serverChats[key] : [];
        const knownIds = new Set(gapStore.map(m => String(m?.id || '').trim()).filter(Boolean));
        const gap = { delivered: 0, overlapped: false, hadBefore: gapStore.some(m => m && m.status !== 'sending') };
        const processBatch = (startIndex = 0) => {
            const startedAt = performance.now();
            // Как в loadHistory: бюджет кадра — только пока на разбор смотрят. Скрытому окну
            // (свёрнуто, трей, фоновая вкладка) requestAnimationFrame не дают вовсе, и
            // продолжение через голый rAF стояло до возврата к окну: догрузка канала после
            // обрыва не давала ни сообщений, ни уведомления, пока человек не открывал окно.
            const budgeted = !(typeof document !== 'undefined' && document.hidden);
            let index = startIndex;
            for (; index < queue.length; index += 1) {
                if (budgeted && (index - startIndex) >= 120) break;
                if (budgeted && (performance.now() - startedAt) >= 8) break;
                const raw = queue[index];
                const msg = {
                    ...raw,
                    serverId: raw.serverId || raw.server_id || serverId,
                    channelId: raw.channelId || raw.channel_id || channelId,
                };
                const normalizedAttachments = this.normalizeAttachments(msg.attachments);
                const normalizedReactions = this.normalizeReactions(msg.reactions);
                const msgId = String(msg.id || '').trim();
                gap.delivered += 1;
                if (msgId && knownIds.has(msgId)) gap.overlapped = true;
                // Удалено, пока страница истории была в пути (deleted_sync.js).
                if (msgId && this.isTombstonedMessage?.(msgId)) continue;
                const clientId = String(msg.clientId || msg.client_id || '').trim();
                if (clientId && this.finalizePendingMessage(clientId, msg.id, { render: false, timestamp: msg.timestamp })) {
                    this.dropPendingOutbox(clientId);
                    // Правка и реакции с другого устройства — см. то же место в loadHistory.
                    // Своё сообщение лежит в хранилище канала, а не в `reconciled`.
                    const liveStore = this.S.serverChats[key];
                    this.adoptEditedContent(liveStore, { msgId, text: msg.text, reply: msg.reply });
                    this.adoptHistoryReactions(liveStore, { msgId, reactions: msg.reactions, myReactions: msg.myReactions });
                    continue;
                }
                const incomingKey = this.messageRenderKey(msg);
                const existingIndex = msgId
                    ? reconciled.findIndex(m => String(m.id || '').trim() === msgId)
                    : reconciled.findIndex(m => this.messageRenderKey(m) === incomingKey);
                if (existingIndex >= 0) {
                    const prev = reconciled[existingIndex];
                    reconciled[existingIndex] = {
                        ...prev,
                        ...msg,
                        id: msgId || msg.id || prev.id || '',
                        attachments: normalizedAttachments.length ? this.keepAttachmentPayloads(normalizedAttachments, prev.attachments) : this.normalizeAttachments(prev.attachments),
                        reactions: Array.isArray(msg.reactions) ? normalizedReactions : this.normalizeReactions(prev.reactions),
                        myReactions: this.normalizeMyReactions(Array.isArray(msg.myReactions) ? msg.myReactions : prev.myReactions),
                        text: this.mergeHistoryText(msg.text, prev.text),
                        status: 'sent',
                        serverId: msg.serverId || msg.server_id || serverId,
                        channelId: msg.channelId || msg.channel_id || channelId,
                    };
                } else {
                    reconciled.push({
                        ...msg,
                        id: msgId || msg.id || '',
                        attachments: normalizedAttachments,
                        reactions: normalizedReactions,
                        myReactions: this.normalizeMyReactions(msg.myReactions),
                        text: this.sanitizeDecryptionErrorText(msg.text),
                        status: 'sent',
                    });
                }
            }
            if (index < queue.length) {
                this.scheduleHistorySlice(() => processBatch(index));
                return;
            }
            this.mergeServerChatMessages(key, reconciled, { replay });
            this.clearServerHistoryPending(key);
            // macOS: строки из кеша оболочки — без байтов вложений (AttachmentStore).
            this.scheduleNativeAttachmentRestore?.();
            if (this.currentServerChatKey() === key) {
                this.scheduleRenderMessages();
            }
            this.scheduleFlushPendingOutbox(300);
            const historyMs = this.perfMeasure?.('history_server', historyStartedAt, { slowMs: 1500, details: `count=${queue.length}` }) ?? 0;
            if (!partialPart) this.settleHistoryRequest(`channel:${serverId}:${channelId}`);
            this.noteHistoryGap?.({ id: `channel:${serverId}:${channelId}`, fields: { serverId, channelId } }, gap);
            this.trace(`loadServerHistory done server=${serverId} channel=${channelId} merged=${reconciled.length} ms=${historyMs}`);
        };
        processBatch(0);
    }

    // `skipEnvelopes` — повод не в конвертах (выведен ключ личной переписки,
    // dm_keys.js): тянуть и вскрывать весь набор конвертов заново незачем.
    async refreshAfterKey({ skipEnvelopes = false } = {}) {
        if (this._refreshAfterKeyInFlight) {
            this._refreshAfterKeyQueued = true;
            if (!skipEnvelopes) this._refreshAfterKeyQueuedEnvelopes = true;
            return;
        }
        this._refreshAfterKeyInFlight = true;
        try {
            await this._refreshAfterKeyImpl({ skipEnvelopes });
        } finally {
            this._refreshAfterKeyInFlight = false;
            if (this._refreshAfterKeyQueued) {
                const queuedEnvelopes = !!this._refreshAfterKeyQueuedEnvelopes;
                this._refreshAfterKeyQueued = false;
                this._refreshAfterKeyQueuedEnvelopes = false;
                void this.refreshAfterKey({ skipEnvelopes: !queuedEnvelopes });
            }
        }
    }

    async _refreshAfterKeyImpl({ skipEnvelopes = false } = {}) {
        if (!this.S.session?.token) {
            this.scheduleFlushPendingOutbox(300);
            return;
        }
        // Pull newly published key envelopes (e.g. after a key_envelope_available
        // WS notification) so a stale self-generated key can be replaced before we
        // resolve and re-decrypt the active conversation. triggerRefresh=false
        // avoids re-entering this method.
        if (!skipEnvelopes) {
            await this.syncIncomingKeyEnvelopes({ reason: 'refreshAfterKey', triggerRefresh: false, force: true });
        }
        // Открытую переписку ниже перечитывает её собственный путь; остальные — с пропуском.
        const activeScope = this.S.navMode === 'servers' && this.S.activeServer && this.S.activeChannel
            ? this.conversationScopeKey(null, this.S.activeServer, this.S.activeChannel)
            : this.conversationScopeKey(this.S.current);
        this.refreshBrowserDecryptGapsAfterKey(activeScope);
        if (this.S.navMode === 'servers') {
            this.ensureServerSelection();
        } else if (!this.S.current) {
            const storedCurrent = this.loadStoredCurrentContact();
            if (storedCurrent) {
                this.S.current = storedCurrent;
                this.ensureContact(storedCurrent);
                this.initChat(storedCurrent);
            }
        }

        if (this.S.navMode === 'servers' && this.S.activeServer && this.S.activeChannel) {
            const key = await this.resolveConversationCryptoKey({
                serverId: this.S.activeServer,
                channelId: this.S.activeChannel,
                reason: 'refreshAfterKey'
            });
            if (this.keyChangeCanRevealMore({ serverId: this.S.activeServer, channelId: this.S.activeChannel })) {
                this.loadServerMessages(this.S.activeServer, this.S.activeChannel, { silent: true });
            }
            this.scheduleFlushPendingOutbox(300);
            return;
        }

        if (this.S.current) {
            const key = await this.resolveConversationCryptoKey({ peer: this.S.current, reason: 'refreshAfterKey' });
            if (this.keyChangeCanRevealMore({ peer: this.S.current })) {
                if (this.nativeSupports('sendMessage')) {
                    this.postNativeMessage({ type: NativeMessageTypes.REFRESH_HISTORY, key, peer: this.S.current });
                } else {
                    void this.loadBrowserDmHistory(this.S.current, key);
                }
            }
        }
        this.scheduleFlushPendingOutbox(300);
    }

    keyChangeCanRevealMore({ peer = null, serverId = null, channelId = null } = {}) {
        const store = (serverId && channelId)
            ? this.S.serverChats[`${serverId}:${channelId}`]
            : this.S.chats[String(peer || '').trim()];
        if (!Array.isArray(store) || !store.length) return true;
        const scope = this.conversationScopeKey(peer, serverId, channelId);
        if (scope && this._browserDecryptGaps?.has(scope)) return true;
        return store.some(msg => this.detectSystemNotice(msg?.text) === 'decrypt-error');
    }

    // A message the browser client could not open, recorded against its conversation.
    // Unlike the native shells it renders no placeholder for these — the message is
    // simply absent — so without this the conversation would look complete and a key
    // arriving later would never trigger the reload that fetches it.
    markBrowserDecryptGap({ peer = null, serverId = null, channelId = null } = {}) {
        const scope = this.conversationScopeKey(peer, serverId, channelId);
        if (!scope) return;
        if (!this._browserDecryptGaps) this._browserDecryptGaps = new Map();
        const target = { peer: serverId ? null : peer, serverId, channelId };
        // Фингерпринт набора ключей на момент пометки. Перечитывать переписку стоит только
        // тогда, когда он изменился (приход ключа), а не на каждый refreshAfterKey.
        const fingerprint = this.browserDecryptCandidates(target).join('|');
        this._browserDecryptGaps.set(scope, { target, fingerprint });
    }

    // Пропуски браузера есть не только у открытой переписки. Раньше ключ, пришедший для
    // другого чата, его не перечитывал: сообщение оставалось невидимым до клика по чату.
    // Перечитываем те переписки, у которых набор ключей с момента пометки изменился.
    refreshBrowserDecryptGapsAfterKey(activeScope = '') {
        const gaps = this._browserDecryptGaps;
        if (!gaps || !gaps.size) return;
        for (const [scope, gap] of Array.from(gaps.entries())) {
            if (scope === activeScope) continue;
            const { target } = gap;
            const now = this.browserDecryptCandidates(target).join('|');
            if (now === gap.fingerprint) continue;
            // Отпечаток обновляем до загрузки: если сообщение и теперь не откроется, пометка
            // встанет заново с тем же набором, и повторной перезагрузки не будет.
            gap.fingerprint = now;
            if (target.serverId && target.channelId) {
                void this.loadServerMessages(target.serverId, target.channelId, { silent: true });
            } else if (target.peer) {
                void this.resolveConversationCryptoKey({ peer: target.peer, reason: 'gapAfterKey' })
                    .then(key => this.loadBrowserDmHistory(target.peer, key))
                    .catch(() => {});
            }
        }
    }

    /// Called at the START of a browser history load: the load itself re-marks
    /// anything it still cannot open, so whatever survives is a live gap.
    clearBrowserDecryptGap({ peer = null, serverId = null, channelId = null } = {}) {
        const scope = this.conversationScopeKey(peer, serverId, channelId);
        if (scope) this._browserDecryptGaps?.delete(scope);
    }


    // `force` снимает обычный троттлинг (30 с канал / 60 с личка). `recentMs` — окно,
    // внутри которого и форсированный вызов пропускается: эту переписку только что
    // перечитали (или перечитывают сейчас — отметка ставится в начале). Без него при
    // старте одна и та же история качалась 6–7 раз подряд: switchChat, setContacts,
    // два visibilitychange, догонялка, setContacts из догонялки контактов. Окно дают
    // только вызовы-«на всякий случай»; синхронизации после правки сообщения и после
    // переподключения сокета (catchUp) его не дают — они знают, что данные изменились.
    async syncActiveConversation({ force = false, catchUp = false, recentMs = 0 } = {}) {
        if (!this.S.session?.token) return;
        if (!force && document.hidden) return;
        if (this.S.navMode === 'servers') {
            const serverId = this.S.activeServer;
            const channelId = this.S.activeChannel;
            if (serverId && channelId) {
                const syncKey = `server:${serverId}:${channelId}`;
                const now = Date.now();
                const lastSyncAt = this.conversationSyncAt.get(syncKey) || 0;
                if (!force && (now - lastSyncAt) < 30000) return;
                if (recentMs > 0 && (now - lastSyncAt) < recentMs) return;
                this.conversationSyncAt.set(syncKey, now);
                this.trace(`syncActiveConversation server=${serverId} channel=${channelId}`);
                await this.resolveConversationCryptoKey({
                    serverId,
                    channelId,
                    reason: 'syncActiveConversation',
                });
                this.loadServerMessages(serverId, channelId, { silent: true, catchUp });
            }
            return;
        }

        const peer = String(this.S.current || '').trim();
        if (!peer) return;
        const syncKey = `dm:${peer}`;
        const now = Date.now();
        const lastSyncAt = this.conversationSyncAt.get(syncKey) || 0;
        if (!force && (now - lastSyncAt) < 60000) return;
        if (recentMs > 0 && (now - lastSyncAt) < recentMs) return;
        this.conversationSyncAt.set(syncKey, now);
        this.trace(`syncActiveConversation peer=${peer} force=${force}`);
        const key = await this.resolveConversationCryptoKey({ peer, reason: 'syncActiveConversation' });
        if (this.nativeSupports('sendMessage')) {
            this.postNativeMessage({ type: NativeMessageTypes.REFRESH_HISTORY, key, peer, catchUp });
        } else {
            void this.loadBrowserDmHistory(peer, key);
        }
    }

    async syncConversationFromNative(payload = {}) {
        if (!this.S.session?.token) return;
        const serverId = String(payload?.serverId || '').trim();
        const channelId = String(payload?.channelId || '').trim();
        const peer = String(payload?.peer || '').trim();
        if (serverId && channelId) {
            await this.resolveConversationCryptoKey({ serverId, channelId, reason: 'syncConversationFromNative' });
            this.loadServerMessages(serverId, channelId, { silent: true });
            return;
        }
        if (peer) {
            const key = await this.resolveConversationCryptoKey({ peer, reason: 'syncConversationFromNative' });
            if (this.nativeSupports('sendMessage')) {
                this.postNativeMessage({ type: NativeMessageTypes.REFRESH_HISTORY, key, peer });
            }
            return;
        }
        this.syncActiveConversation({ force: !!payload?.force });
    }

    scheduleConversationRefresh({ peer = null, serverId = null, channelId = null, reason = 'message', delayMs = 250 } = {}) {
        if (!this.S.session?.token) return;
        const sid = String(serverId || '').trim();
        const cid = String(channelId || '').trim();
        const dmPeer = String(peer || '').trim();
        const key = sid && cid
            ? `server:${sid}:${cid}`
            : dmPeer
                ? `dm:${dmPeer}`
                : '';
        if (!key) return;

        if (this.conversationRefreshTimers.has(key)) {
            clearTimeout(this.conversationRefreshTimers.get(key));
        }

        this.conversationRefreshTimers.set(key, setTimeout(() => {
            this.conversationRefreshTimers.delete(key);
            if (sid && cid) {
                this.trace(`scheduleConversationRefresh fire reason=${reason} server=${sid} channel=${cid}`);
                this.resolveConversationCryptoKey({
                    serverId: sid,
                    channelId: cid,
                    reason: `refresh:${reason}`,
                });
                this.loadServerMessages(sid, cid, { silent: true });
                return;
            }

            if (!dmPeer) return;
            this.trace(`scheduleConversationRefresh fire reason=${reason} peer=${dmPeer}`);
            this.resolveConversationCryptoKey({ peer: dmPeer, reason: `refresh:${reason}` }).then((keyValue) => {
                if (this.nativeSupports('sendMessage')) {
                    this.postNativeMessage({ type: NativeMessageTypes.REFRESH_HISTORY, key: keyValue, peer: dmPeer });
                }
            });
        }, Math.max(100, Number(delayMs) || 250)));
    }

    renderServerInterface() {
        this.ensureServersState();
        this.ensureServerSelection();
        this.renderServerToolbar();
        this.updateSendButtonState();
    }

    renderServerToolbar() {
        const chatHdr = document.getElementById('chatHdr');
        const chatHdrAva = document.getElementById('chatHdrAva');
        const chatHdrName = document.getElementById('chatHdrName');
        const chatHdrSub = document.getElementById('chatHdrSub');
        const chatCallBtn = document.getElementById('chatCallBtn');
        const chatVideoCallBtn = document.getElementById('chatVideoCallBtn');
        const tbChat = document.getElementById('tbChat');
        const server = this.currentServer();
        const channel = this.currentChannel();
        const isServers = this.S.navMode === 'servers';

        if (chatHdr) chatHdr.classList.toggle('server-mode', this.uiNavMode() === 'servers');
        // Servers are the rail of avatars; it hides itself outside servers mode.
        this.renderServerRails();
        if (chatCallBtn) {
            chatCallBtn.hidden = isServers || !this.S.current;
        }
        if (chatVideoCallBtn) {
            chatVideoCallBtn.hidden = isServers || !this.S.current;
        }
        // Казна, настройки и участники раньше жили только в меню по аватарке
        // сервера (ПКМ / долгое нажатие) — теперь у них есть и видимая кнопка.
        const serverMenuBtn = document.getElementById('serverMenuBtn');
        if (serverMenuBtn) serverMenuBtn.hidden = !(isServers && server);
        if (serverMenuBtn && server) {
            const label = server.space ? (server.space.kind === 'channel' ? 'Меню канала' : 'Меню группы') : 'Управление сервером: казна, настройки, участники';
            serverMenuBtn.title = label.split(':')[0];
            serverMenuBtn.setAttribute('aria-label', label);
        }
        this.syncSpaceDiscussionButton?.();
        // Точка «в сети» на аватарке шапки — только у лички (presence.js).
        this.updateChatHeaderPresence?.();
        if (!isServers) {
            if (chatHdrAva) {
                this.clearServerAvatarPaint(chatHdrAva);
                const who = this.S.current || this.myName();
                this.setHTMLIfChanged(chatHdrAva, this.renderAvatarHTML(who, 'avatar-img', who));
            }
            if (chatHdrName) this.setChatHdrPeerName(this.S.current ? this.contactDisplayName(this.S.current) : 'Выберите чат', this.S.current);
            if (tbChat) tbChat.textContent = (this.S.current ? this.contactDisplayName(this.S.current) : '') || (this.S.contacts.length ? 'Выберите чат' : 'Нет контактов');
            if (chatHdrSub) {
                chatHdrSub.innerHTML = '';
                if (this.S.current) {
                    this.updateChatHeaderCryptoKey({ peer: this.S.current });
                } else {
                    chatHdrSub.textContent = '';
                }
            }
            return;
        }
        if (!server) {
            // The sidebar shows the «выберите сервер» / «серверов нет» state. Шапка
            // не должна оставаться от прошлого собеседника: раньше здесь висели
            // «bob / Диалог с bob» и активное поле ввода.
            const hasServers = (this.S.servers || []).some(Boolean);
            if (chatHdrAva) {
                this.clearServerAvatarPaint(chatHdrAva);
                this.setHTMLIfChanged(chatHdrAva, this.renderAvatarHTML(this.myName(), 'avatar-img', this.myName()));
            }
            if (chatHdrName) chatHdrName.textContent = hasServers ? 'Выберите сервер' : 'Серверов пока нет';
            if (chatHdrSub) chatHdrSub.textContent = '';
            if (tbChat) tbChat.textContent = 'Сервера';
            this.renderContacts();
            this.updateSendButtonState();
            return;
        }

        this.renderServerChatHeader(server, channel);
        if (tbChat) {
            tbChat.textContent = server.space
                ? `${server.name}${this.activeSpaceThread?.() ? ' / Комментарии' : this.activeSpaceDiscussion?.() ? ' / Обсуждение' : ''}`
                : channel
                ? `${server.name} / ${this.channelKindLabel(channel.kind)}: ${channel.name}`
                : server.name;
        }

        // This server's channels are the sidebar list now (renderServers). Every
        // toolbar sync is also where unread and mute changes land, so keep the list
        // in step from here; commitListHTML makes an unchanged list a string compare.
        this.renderContacts();
    }

    // Шапка канала: аватарка сервера, название, счётчик, подпись. ОДНА функция
    // на renderServerToolbar и _renderMessagesNow: у каждого был свой шаблон
    // (разные отступы, у голосового канала — другой счётчик), поэтому при смене
    // канала шапка переписывалась дважды за кадр, а в голосовом канале мигала
    // «N участников» ↔ «Голосовой канал» на каждой перерисовке ленты.
    renderServerChatHeader(server, channel) {
        if (!server) return;
        this.syncSpaceDiscussionButton?.();
        this.paintServerAvatar(document.getElementById('chatHdrAva'), server);
        const chatHdrName = document.getElementById('chatHdrName');
        if (chatHdrName) {
            const isVoice = !!channel && this.isVoiceChannel(channel);
            const members = Number(server.memberCount || 0);
            const isSpace = !!server.space;
            const countText = isVoice
                ? 'Голосовой канал'
                : (members > 0 ? `${members} ${this.ruPlural(members, 'участник', 'участника', 'участников')}` : '');
            const thread = isSpace ? this.activeSpaceThread?.() : null;
            const discussion = isSpace ? this.activeSpaceDiscussion?.() : null;
            const title = thread
                ? `<span>${this.esc(this.spaceThreadTitle())}</span>`
                : discussion
                ? '<span>Обсуждение</span>'
                : isSpace
                ? `<span class="chat-hdr-channel-icon space-hdr-glyph" aria-hidden="true">${this.uiIcon(server.space.kind === 'channel' ? 'megaphone' : 'users')}</span><span>${this.esc(server.name)}</span>`
                : channel
                ? `${this.channelKindIcon(channel.kind, 'chat-hdr-channel-icon')}<span>${this.esc(channel.name)}</span>`
                : `${this.esc(server.name)}${this.badgeHTML('server', server.id)}`;
            this.setHTMLIfChanged(chatHdrName, `<span class="chat-hdr-title">${title}</span>${countText && !isSpace ? `<span class="chat-hdr-count">${this.esc(countText)}</span>` : ''}`);
        }
        const chatHdrSub = document.getElementById('chatHdrSub');
        if (chatHdrSub) {
            const sub = server.space
                ? (server.space.commentChannelId && channel?.id === server.space.commentChannelId ? 'Комментарии' : this.spaceHeaderSub(server))
                : (channel
                    ? `${server.name}${channel.topic ? ` · ${channel.topic}` : ''}`
                    : (server.description || 'Сервер'));
            if (server.space && (this.activeSpaceThread?.() || this.activeSpaceDiscussion?.())) {
                const html = '<button type="button" class="space-thread-back" data-space-thread-close>← К постам</button>';
                if (chatHdrSub.__badgeHtml !== html) chatHdrSub.innerHTML = html;
                chatHdrSub.__badgeHtml = html;
                return;
            }
            // С галочкой сервера строка — разметка (название + значок), иначе обычный текст.
            const subBadge = channel && !server.space ? this.badgeHTML('server', server.id) : '';
            if (subBadge) {
                // Один <span>: .chat-hdr-sub — flex-колонка, и голая галочка встала бы отдельной строкой.
                const html = `<span>${this.esc(server.name)}${subBadge}${channel.topic ? ` · ${this.esc(channel.topic)}` : ''}</span>`;
                if (chatHdrSub.__badgeHtml !== html || !chatHdrSub.childElementCount) chatHdrSub.innerHTML = html;
                chatHdrSub.__badgeHtml = html;
            } else {
                chatHdrSub.__badgeHtml = '';
                if (chatHdrSub.textContent !== sub || chatHdrSub.childElementCount) chatHdrSub.textContent = sub;
            }
        }
    }

    setActiveChannel(channelId, { persist = true } = {}) {
        const next = String(channelId || '').trim();
        const server = this.currentServer();
        if (!server || !next) return;
        const channel = (server.channels || []).find(ch => ch.id === next) || null;
        if (!channel) return;
        if (this.S.navMode === 'servers' && this.S.activeChannel === next) {
            // Nothing changes in state, but this may still be a click from
            // Hub/ZaliCoin/Settings asking to see the already-selected channel —
            // see ensureChatViewOpen().
            this.ensureChatViewOpen();
            // На телефоне строка канала стоит на экране-списке поверх чата, а
            // #viewChat при этом уже «active» — ensureChatViewOpen() ничего не
            // делал, и тап по выбранному каналу (после смены сервера это его
            // первый канал) оставлял человека на списке. Все вызовы сюда —
            // «открой этот канал»: клик по строке, звонок, пуш.
            if (this.isMobileLayout?.()) {
                this.closeMobileSidebar();
                this.syncMobileChrome();
            }
            return;
        }
        // Same reasoning as switchChat: the channel list in the sidebar stays
        // clickable outside the chat screen.
        this.ensureChatViewOpen();
        this.collapseActiveCallView();
        // Switching channels no longer leaves a channel call: the call keeps
        // running and follows the user as the strip at the top of the window
        // (renderVoiceCallStrip). Leaving is an explicit «Покинуть».
        this.cancelComposerContext();
        if (next !== server.space?.commentChannelId) {
            this.S.spaceThread = null;
            this.S.spaceDiscussion = null;
        }
        this.S.activeChannel = next;
        // Selecting the channel makes it visible again — clear whatever unread
        // counter it accrued while it wasn't the active one, mirroring switchChat's
        // S.unread[peer] = 0 for DMs.
        this.markConversationRead(true, `${server.id}:${next}`);
        this.clearChannelUnread(`${server.id}:${next}`);
        this.syncTaskbarBadge();
        if (persist) this.saveStoredActiveChannel(next);
        this.saveStoredNavMode('servers');
        this.renderServerToolbar();
        this.requestMessagesScroll('bottom');
        this.scheduleRenderMessages();
        this.updateSendButtonState();
        // The sidebar highlights the selected channel.
        this.renderContacts();
        if (this.isVoiceChannel(channel)) {
            // Selecting a voice channel only opens its panel (with a "Присоединиться"
            // button) — it must NOT auto-connect the call. Auto-joining on click also
            // left the panel stuck rendering the connected-call state after switching
            // to any other channel, since nothing ever re-rendered it away from there.
            // Leaves the phone's list screen like a text channel does: the channel
            // rows are in the sidebar now, and tapping one must open it.
            this.closeMobileSidebar();
            this.syncMobileChrome();
            this.renderVoicePanel();
            return;
        }
        this.requestMessagesScroll('bottom');
        this.loadServerMessages(server.id, next, { silent: true });
        this.closeMobileSidebar();
        this.syncMobileChrome();
        this.renderVoicePanel();
    }

    setNavMode(mode, { persist = true, refresh = true } = {}) {
        const next = mode === 'servers' ? 'servers' : 'dm';
        // Из открытой группы или канала на вкладку «Сервера»: выбор уходит на настоящий сервер.
        const leavingSpace = next === 'servers' && this.inSpaceView();
        if (leavingSpace) this.clearActiveServerSelection({ persist });
        this.S.activeConversationType = next;
        if (next === 'servers') {
            this.ensureServersState();
            this.ensureServerSelection();
        } else {
            this.clearActiveServerSelection({ persist });
        }
        if (this.S.navMode === next && !leavingSpace) {
            this.updateNavModeButtons();
            if (next === 'dm') {
                this.renderServerInterface();
                this.updateSendButtonState();
            }
            return;
        }
        this.S.navMode = next;
        // Вход на экран серверов — всегда в шапку выбранного сервера; лента
        // выбора открывается по «↶» (mobile_server_bar.js).
        if (next === 'servers') this.S.mobileServerBar = 'header';
        if (persist) {
            this.saveStoredNavMode(next);
        }
        // Returning to the DM view makes the selected chat visible again — clear the
        // unread counter it may have accrued while the servers view was covering it.
        if (next === 'dm' && this.S.current) {
            this.S.unread[this.S.current] = 0;
            this.markConversationRead(false, this.S.current);
        }
        // Mirror for the servers view: the already-selected channel becomes visible
        // again, so clear whatever it accrued while the DM view was covering it.
        if (next === 'servers' && this.S.activeServer && this.S.activeChannel) {
            this.markConversationRead(true, `${this.S.activeServer}:${this.S.activeChannel}`);
            this.clearChannelUnread(`${this.S.activeServer}:${this.S.activeChannel}`);
        }
        this.syncTaskbarBadge();
        this.updateNavModeButtons();
        if (!refresh) return;
        this.resetMessageWindow();
        this.renderServerInterface();
        this.renderContacts();
        this.requestMessagesScroll('bottom');
        this.scheduleRenderMessages();
        this.renderVoicePanel();
        if (next === 'servers' && this.S.activeServer && this.S.activeChannel) {
            this.requestMessagesScroll('bottom');
            // На телефоне лента канала стоит за краем: запрос к оболочке и сверка ключей (10–20 мс) — после въезда
            // списка, а не перед его первым кадром. Открыли канал раньше — он загрузится сам.
            const { activeServer: sid, activeChannel: cid } = this.S;
            const load = () => {
                if (this.S.navMode !== 'servers' || this.S.activeServer !== sid || this.S.activeChannel !== cid) return;
                this.loadServerMessages(sid, cid, { silent: true });
            };
            if (this.isMobileChatOffscreen?.() && this.afterMobileTransition) this.afterMobileTransition(load);
            else load();
        }
        this.syncMobileChrome();
    }
});
