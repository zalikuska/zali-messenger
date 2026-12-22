// --- ZaliInterface: Окно сообщений, рендер списка, переключение чата. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    getCurrentMessages() {
        if (this.S.navMode === 'servers') {
            const key = this.currentServerChatKey();
            const thread = this.activeSpaceThread?.();
            // Ветка: пост и все комментарии под ним, включая ответы на комментарии (spaces.js).
            // Обсуждение: посты и все сообщения канала комментариев в одной ленте.
            const list = thread ? this.spaceThreadMessages(thread)
                : this.activeSpaceDiscussion?.() ? this.spaceDiscussionMessages()
                : (this.S.serverChats[key] || []);
            return this.withoutBlockedMessages(list);
        }
        return this.withoutBlockedMessages(this.S.chats[this.S.current] || []);
    }

    // Fast negative answer to "is this peer present in the persisted cache?".
    //
    // ensureConversationLoaded runs inside the message-render frame, and its
    // loadStoredMessageCache() call JSON.parses the ENTIRE persisted store — every
    // conversation, not just this one — rebuilding the whole object graph. For an
    // account with real history that is a main-thread stall on every render of an
    // empty chat, and it almost always ends in "peer not found" anyway: the chat is
    // usually empty because it genuinely has no cached history.
    //
    // The raw text is scanned for the peer's own quoted JSON key first. A miss there
    // is conclusive (the key would have to appear verbatim if it were stored), and
    // a raw string scan is cheaper than a parse by orders of magnitude. A hit falls
    // through to the real parse, so nothing that used to be found stops being found.
    // Misses are additionally memoised against the exact raw string, so repeated
    // renders of the same empty chat cost nothing at all until the cache is rewritten.
    persistedCacheMightHavePeer(raw, peer) {
        if (!raw) return false;
        if (this._msgCacheMissRaw !== raw) {
            this._msgCacheMissRaw = raw;
            this._msgCacheMissPeers = new Set();
        }
        if (this._msgCacheMissPeers.has(peer)) return false;
        if (raw.indexOf(JSON.stringify(peer)) !== -1) return true;
        this._msgCacheMissPeers.add(peer);
        return false;
    }

    /**
     * Догрузка старее окна переписки. Шелл отдаёт вебу последние 40 сообщений (окно), остальное —
     * по LOAD_OLDER_HISTORY, когда человек листает к началу. Одна догрузка на переписку за раз;
     * пустой ответ означает «старее ничего нет» и больше не спрашиваем. Без оболочки (браузер) — нет.
     */
    olderHistoryTarget() {
        if (this.S.navMode === 'servers') {
            const serverId = String(this.S.activeServer || '').trim();
            const channelId = String(this.S.activeChannel || '').trim();
            if (!serverId || !channelId) return null;
            return { id: `channel:${serverId}:${channelId}`, fields: { serverId, channelId } };
        }
        const peer = String(this.S.current || '').trim();
        return peer ? { id: `dm:${peer}`, fields: { peer } } : null;
    }

    maybeLoadOlderHistory() {
        if (!this.nativeSupports('olderHistory')) return;
        const target = this.olderHistoryTarget();
        if (!target) return;
        this.requestOlderHistory(target);
    }

    /** Одна догрузка старее окна на переписку за раз; пустой ответ — «старее нет». */
    requestOlderHistory(target) {
        if (!this._olderHistory) this._olderHistory = new Map();
        const state = this._olderHistory.get(target.id) || { loading: false, exhausted: false };
        if (state.loading || state.exhausted) return false;
        state.loading = true;
        this._olderHistory.set(target.id, state);
        this.requestNativeAction({ type: NativeMessageTypes.LOAD_OLDER_HISTORY, ...target.fields }, 30 * 1000)
            .then(payload => {
                if ((Number(payload?.data?.count) || 0) === 0) {
                    state.exhausted = true;
                    this._historyGapFill?.delete(target.id);
                }
            })
            .catch(() => {
                this.trace(`loadOlderHistory failed key=${target.id}`);
                this._historyGapFill?.delete(target.id);
            })
            .finally(() => {
                state.loading = false;
            });
        return true;
    }

    /**
     * Дыра в середине переписки после долгого офлайна.
     *
     * Догрузка отдаёт N самых новых строк (после обрыва — 200). Если за сон в переписку пришло
     * больше, между тем, что было на устройстве, и этой страницей оставалась дыра. Её не видно:
     * над ней — старые сообщения из кэша, поэтому листание никогда не упирается в верх окна, и
     * догрузка старее (maybeLoadOlderHistory) не срабатывала. Снаружи — «у меня этих сообщений
     * нет, а на телефоне есть».
     *
     * Признак: страница полная (строк не меньше отправленного `limit`), ни одна строка не была
     * известна устройству, а до неё в переписке что-то было. Тогда просим страницу старее — и так,
     * пока не появится перекрытие, пустой ответ или не кончится запас страниц.
     * `stats` — {delivered, overlapped, hadBefore} по одной переписке из одного разбора истории.
     */
    noteHistoryGap(target, stats) {
        if (!target || !stats || !this.nativeSupports('olderHistory')) return;
        if (!this._historyGapFill) this._historyGapFill = new Map();
        const limit = Number(this._historyLimitSent?.get(target.id) || 0);
        const delivered = Number(stats.delivered || 0);
        if (!stats.hadBefore || !delivered || !limit) return;
        if (stats.overlapped || delivered < limit) {
            this._historyGapFill.delete(target.id);
            return;
        }
        const pages = Number(this._historyGapFill.get(target.id)?.pages || 0) + 1;
        if (pages > 10) {
            this.trace(`history gap fill gave up key=${target.id}`);
            this._historyGapFill.delete(target.id);
            return;
        }
        this._historyGapFill.set(target.id, { pages });
        this.trace(`history gap key=${target.id} delivered=${delivered} page=${pages}`);
        this.requestOlderHistory(target);
    }

    ensureConversationLoaded(peer = null) {
        const currentPeer = String(peer || this.S.current || '').trim();
        if (!currentPeer) return false;
        const currentMsgs = this.S.chats[currentPeer];
        if (Array.isArray(currentMsgs) && currentMsgs.length > 0) {
            return true;
        }

        let rawCache = null;
        try {
            rawCache = localStorage.getItem(this.messageCacheStorageKey());
        } catch (e) {
            rawCache = null;
        }
        // No persisted store at all still has to go through the loader below, which
        // falls back to the native-injected cache (window.__ZALI_MESSAGE_CACHE).
        if (rawCache && !this.persistedCacheMightHavePeer(rawCache, currentPeer)) {
            return false;
        }

        const cache = this.loadStoredMessageCache();
        const cachedMsgs = Array.isArray(cache?.chats?.[currentPeer]) ? cache.chats[currentPeer] : [];
        if (cachedMsgs.length === 0) return false;

        this.S.chats[currentPeer] = cachedMsgs.filter(msg => msg && typeof msg === 'object');
        this.trace(`ensureConversationLoaded peer=${currentPeer} restored=${this.S.chats[currentPeer].length}`);
        return true;
    }

    // Mirror of ensureConversationLoaded() for server channels. applySession()
    // already bulk-restores S.serverChats from the same persisted cache at login,
    // but it does that once, synchronously, from whatever the cache held at that
    // exact moment — it is not consulted again afterward. Anything that reaches
    // S.serverChats[key] empty at render time (a channel switch racing that
    // restore, a key that only later gets recognized once the server/channel list
    // itself finishes loading) fell straight through to the "Нет сообщений в
    // канале" empty state with nothing to catch it, then re-rendered a moment
    // later once loadServerMessages()'s network round-trip landed — the
    // empty-then-full flash ("промигивание") reported when opening a channel.
    ensureServerConversationLoaded(serverId = null, channelId = null) {
        const sid = String(serverId || this.S.activeServer || '').trim();
        const cid = String(channelId || this.S.activeChannel || '').trim();
        if (!sid || !cid) return false;
        const key = `${sid}:${cid}`;
        const currentMsgs = this.S.serverChats[key];
        if (Array.isArray(currentMsgs) && currentMsgs.length > 0) {
            return true;
        }

        let rawCache = null;
        try {
            rawCache = localStorage.getItem(this.messageCacheStorageKey());
        } catch (e) {
            rawCache = null;
        }
        if (rawCache && !this.persistedCacheMightHavePeer(rawCache, key)) {
            return false;
        }

        const cache = this.loadStoredMessageCache();
        const cachedMsgs = Array.isArray(cache?.serverChats?.[key]) ? cache.serverChats[key] : [];
        if (cachedMsgs.length === 0) return false;

        this.S.serverChats[key] = cachedMsgs.filter(msg => msg && typeof msg === 'object');
        this.trace(`ensureServerConversationLoaded key=${key} restored=${this.S.serverChats[key].length}`);
        return true;
    }

    // Отрисовка в ближайшем кадре — и страховочный таймер на случай, когда кадра
    // долго не будет. WebKit (macOS WKWebView) после нескольких секунд без
    // изменений на экране опускает частоту requestAnimationFrame до 2–3 Гц:
    // входящее сообщение в такой момент ждало отрисовки до 400 мс (замер
    // web/src/modules/perf_probe.js в живом приложении, 2026-10-22). Скрытую
    // вкладку таймер не будит — там rAF и так придёт при показе.
    scheduleRenderMessages() {
        if (this.messageRenderRaf) return;
        // Лента уже нарисована под пальцем (prerenderChat) — чат едет сразу, сверка после въезда.
        if (this.chatFeedReady()) {
            const ready = this._feedReady;
            if (!ready.recheck) {
                ready.recheck = true;
                this.afterMobileTransition(() => {
                    if (this._feedReady === ready) this._feedReady = null;
                    this.scheduleRenderMessages();
                });
            }
            return;
        }
        const run = () => {
            if (!this.messageRenderRaf) return;
            cancelAnimationFrame(this.messageRenderRaf);
            clearTimeout(this.messageRenderTimer);
            this.messageRenderRaf = 0;
            this.messageRenderTimer = 0;
            this._renderMessagesNow();
        };
        // −1 — «запланировано»: сам кадр заказывается вне контекста клика/клавиши (outsideInteraction),
        // иначе отправка сообщения перепроверяла бы отрисовку всего документа.
        this.messageRenderRaf = -1;
        this.outsideInteraction(() => {
            if (this.messageRenderRaf !== -1) return;
            this.messageRenderRaf = requestAnimationFrame(run);
            if (typeof document === 'undefined' || !document.hidden) {
                this.messageRenderTimer = setTimeout(run, 50);
            }
        });
    }

    /**
     * Телефон: лента чата, на строке которого лежит палец, — заранее, пока чат за краем экрана.
     *
     * Отрисовка ленты — 54 мс на V2036, и раньше она стояла между касанием и движением. Палец лежит
     * 60–120 мс, поэтому к отпусканию лента готова и чат едет с первого кадра. Открытия чата тут нет:
     * S.current подменяется на время одного синхронного вызова, прочитанное, шапка и ключи не трогаются.
     * Передумали — _messagesRenderDeferred заставит перерисовать ленту настоящего чата, как только он покажется.
     */
    prerenderChat({ peer = '', channelId = '' } = {}) {
        const S = this.S;
        if (document.hidden || this.messageRenderRaf || this._historyStreamDepth > 0 || !this.isMobileChatOffscreen?.()) return false;
        const servers = S.navMode === 'servers';
        if (servers ? (!channelId || this.inSpaceView?.()) : !peer) return false;
        if (servers) {
            const channel = (this.currentServer()?.channels || []).find(ch => ch.id === channelId);
            if (!channel || this.isVoiceChannel(channel)) return false;
        }
        const field = servers ? 'activeChannel' : 'current';
        const was = S[field];
        S[field] = servers ? channelId : peer;
        try {
            const msgs = this.getCurrentMessages();
            if (!msgs.length) return false; // пустой чат решает сам: история в пути или её нет
            const key = this.messageViewKey();
            if (this.lastRenderedConversationKey !== key || this._messagesRenderDeferred) {
                this._prerendering = true;
                this._renderMessagesNow();
            }
            this._feedReady = { key, count: msgs.length, last: msgs[msgs.length - 1], at: this.nowMs(), recheck: false };
            return true;
        } finally {
            this._prerendering = false;
            S[field] = was;
            this._messagesRenderDeferred = true;
        }
    }

    /** Открытый чат — тот, чья лента нарисована под пальцем, и с тех пор в нём ничего не прибавилось. */
    chatFeedReady() {
        const ready = this._feedReady;
        if (!ready || this.messageViewKey() !== ready.key || this.nowMs() - ready.at > 1500) return false;
        const msgs = this.getCurrentMessages();
        return msgs.length === ready.count && msgs[msgs.length - 1] === ready.last;
    }

    // Окно урезано (computeMessageWindow, открытие внизу): каждый кадр добавляет к нему
    // ещё WINDOW_GROW_STEP строк сверху, пока не догонит полное. Переписка сменилась — догон отменяется.
    scheduleWindowGrow(conversationKey) {
        if (this._windowGrowRaf) return;
        this._windowGrowRaf = requestAnimationFrame(() => {
            this._windowGrowRaf = 0;
            const now = this.messageViewKey();
            if (now !== conversationKey) {
                this._windowCap = 0;
                return;
            }
            this._windowCap = (Number(this._windowCap) || 0) + 12;
            this.scheduleRenderMessages();
        });
    }

    renderMessages() {
        this.scheduleRenderMessages();
    }

    // Поток истории (браузерный декриптор, _loadBrowserDmHistoryOnce): строки приходят по одной,
    // примерно раз в 50 мс. Перерисовка ленты и списка на каждую строку — ~17 раз в секунду на
    // 420 сообщениях, на слабом CPU (×6) главный поток занят третью времени. Пока поток идёт,
    // перерисовываем не чаще раза в STREAM_RENDER_MS; по окончании потока — одна полная перерисовка.
    scheduleStreamRender(visible = true) {
        if (visible) this._streamRenderVisible = true;
        if (this._streamRenderTimer) return;
        this._streamRenderTimer = setTimeout(() => {
            this._streamRenderTimer = 0;
            if (this._historyStreamDepth > 0) this.flushStreamRender(this._streamRenderVisible);
        }, 300);
    }

    // Лента перерисовывается, только если потоковая переписка видна: строки другой переписки
    // не должны перестраивать открытую ленту.
    flushStreamRender(visible = true) {
        if (this._streamRenderTimer) {
            clearTimeout(this._streamRenderTimer);
            this._streamRenderTimer = 0;
        }
        this._streamRenderVisible = false;
        if (!(this._historyStreamDepth > 0) && this._streamMeasurePending) {
            this._streamMeasurePending = false;
            this._lastRecordHeights?.();
        }
        if (visible) this.scheduleRenderMessages();
        this.scheduleStreamSidebarRender();
        // Окно, урезанное на время потока, догоняется по кадрам — и после последнего потока,
        // даже если конец потока не перерисовывал ленту (переписка не видна). Иначе окно оставалось
        // на 12 строках до смены переписки.
        if (!(this._historyStreamDepth > 0) && Number(this._windowCap)) {
            const key = this.S.navMode === 'servers' ? this.currentServerChatKey() : String(this.S.current || '').trim();
            this.scheduleWindowGrow(key);
        }
    }

    // Боковой список и шапка сервера пишутся ПОСЛЕ ленты, в том же кадре (rAF зарегистрирован позже
    // scheduleRenderMessages). Синхронная запись из таймера потока грязнила раскладку, и первое чтение
    // геометрии в начале ленты (scrollHeight, якорь) раскладывало её принудительно — ~120 раз за 40 с
    // потока на CPU ×6 (замер 2026-12-08). Здесь браузер раскладывает уже после последнего чтения.
    scheduleStreamSidebarRender() {
        if (this._streamSidebarRaf) return;
        // Телефон: экран едет — список перерисуется, когда он встанет.
        if (this.mobileInTransition?.()) {
            this._streamSidebarRaf = -1;
            this.whenMobileQuiet(() => {
                this._streamSidebarRaf = 0;
                this.scheduleStreamSidebarRender();
            }, { quiet: 0, limit: 1500 });
            return;
        }
        const run = () => {
            if (!this._streamSidebarRaf) return;
            cancelAnimationFrame(this._streamSidebarRaf);
            clearTimeout(this._streamSidebarTimer);
            this._streamSidebarRaf = 0;
            this._streamSidebarTimer = 0;
            this.renderServerInterface?.();
            this.renderContacts();
        };
        this._streamSidebarRaf = requestAnimationFrame(run);
        if (typeof document === 'undefined' || !document.hidden) {
            this._streamSidebarTimer = setTimeout(run, 50);
        }
    }

    // Замер отрисовки ленты: в сводку `stats perf render=…`, строкой — если дольше 50 мс
    // (кадр пропал минимум трижды) — с числом сообщений и видом переписки.
    _renderMessagesNow() {
        const t0 = this.nowMs();
        this._renderMessagesNowImpl();
        if (!this._messagesRenderDeferred) {
            this.perfMeasure?.('render', t0, { slowMs: 50, details: `msgs=${this.getCurrentMessages?.()?.length ?? 0} view=${this.S.navMode || ''}` });
        }
    }

    _renderMessagesNowImpl() {
        const box = document.getElementById('msgs');
        if (!box) return;
        // Телефон: чат, уехавший за край (открыт список, Хаб, ZaliCoin или Настройки),
        // не виден, а его лента перерисовывалась на каждое входящее сообщение и на
        // каждое переключение вкладки — 15–35 мс при CPU ×12 (замер 2026-11-15), рывок
        // прокрутки списка на каждом сообщении. Отрисуем в тот момент, когда чат начнёт
        // выезжать (setMobileNavProgress) — синхронно, до первого кадра перехода.
        if (!this._prerendering && this.isMobileChatOffscreen?.()) {
            this._messagesRenderDeferred = true;
            return;
        }
        this._messagesRenderDeferred = false;
        this.hideReactionMenu();
        const isServers = this.S.navMode === 'servers';
        // Вид ленты для стилей (имя над пузырём в личке спрятано). Пишется вместе с отрисовкой: спрятанная
        // за край лента не меняется от одного касания вкладки.
        // Группа и ветка комментариев живут во вкладке «Чаты», но людей в них много — имена нужны; у ленты
        // постов автор один, сам канал (spaces.js).
        const viewKind = !isServers ? 'dm' : (this.spacePostFeedServer?.() ? 'posts' : 'servers');
        if (box.dataset && box.dataset.view !== viewKind) box.dataset.view = viewKind;
        const conversationKey = this.messageViewKey();
        const previousConversationKey = this.lastRenderedConversationKey || '';
        const conversationChanged = previousConversationKey !== conversationKey;
        const previousScrollTop = box.scrollTop;
        const previousScrollHeight = box.scrollHeight;
        // Уходим из переписки — запомнить, где человек в ней остановился (DOM ещё прежний).
        if (conversationChanged && previousConversationKey && (this._prerendering || !this.isMobileChatOffscreen?.())) {
            this.saveScrollMemory(previousConversationKey, box, this._renderedNewestTs);
        }
        // Намерение «держаться низа» переживает пересчёт высот: первая отрисовка внизу строит заглушки
        // по средней высоте, замер настоящих делает ленту длиннее, и прежний `gap <= 56` принимал это
        // за чтение истории — снимал намерение, и закрепление в следующем кадре молча выходило.
        // Прыжок к сообщению за окном (mountMessageForJump) важнее: лента ещё стоит у низа, но уходит от него.
        const stickToBottom = !this._restoreHold?.jump && (this.isMessagesNearBottom(box) || (!conversationChanged && !!this._bottomIntent));
        // Capturing the anchor walks message nodes reading getBoundingClientRect() —
        // a forced layout per node. It is only ever consumed by the `preserveScroll`
        // branch below, so skip the work outright in the cases that branch can't run
        // (conversation switch, queued scroll, or we're pinned to the bottom).
        // Очередь «вниз» (switchChat на тот же чат, отправка) якорь не отменяет: человек, читающий историю,
        // вниз не уедет (см. shouldAutoScroll ниже), и без якоря пересборка окна сдвигала ленту.
        const scrollAnchor = (conversationChanged || this.pendingMessagesScroll === 'top' || stickToBottom)
            ? null
            : this.captureMessageScrollAnchor(box);
        const msgs = this.getCurrentMessages();
        const channel = this.currentChannel();
        const server = this.currentServer();
        // Плашка «возможно, мошенники» (scam_warning.js): до ранних выходов ниже —
        // она нужна и при пустой, и при восстановленной ленте (там просто скроется).
        this.renderScamWarning?.();

        if (!isServers && (!Array.isArray(msgs) || msgs.length === 0) && !this.S.loading) {
            const restored = this.ensureConversationLoaded(this.S.current);
            if (restored) {
                this.trace(`renderMessages rerender restored peer=${String(this.S.current || '').trim()}`);
                this.scheduleRenderMessages();
                return;
            }
        }

        // В ветке комментариев пустой список — это «комментариев пока нет», а не непрогруженная история:
        // восстановление из кеша тут возвращало «восстановлено» вечно, и лента не перерисовывалась вовсе.
        if (isServers && (!Array.isArray(msgs) || msgs.length === 0) && !this.S.loading && !this.activeSpaceThread?.() && !this.activeSpaceDiscussion?.()) {
            const restored = this.ensureServerConversationLoaded(this.S.activeServer, this.S.activeChannel);
            if (restored) {
                this.trace(`renderMessages rerender restored server key=${this.currentServerChatKey()}`);
                this.scheduleRenderMessages();
                return;
            }
        }

        if (isServers && channel && this.isVoiceChannel(channel)) {
            this._lastMessagesHTML = null;
            // The call UI lives in #voicePanel (renderVoicePanel(), called below) —
            // this used to ALSO render the identical renderVoiceRoomView() into the
            // message box, so a voice channel showed two full copies of the same
            // call card stacked on top of each other, together consuming the whole
            // screen and then some. Voice channels have no text chat of their own
            // (sendInputMessage() no-ops for them), so this box just says that
            // instead of duplicating the call view.
            this.setMessagesPlaceholder(box, '<div class="voice-empty voice-channel-no-chat">Голосовые каналы не поддерживают текстовые сообщения</div>');
            if (isServers && server) {
                this.ensureConversationCryptoKey({ serverId: server.id, channelId: channel?.id || null, reason: 'updateChatHeaderCryptoKey' });
                this.renderServerChatHeader(server, channel);
            }
            this.renderVoicePanel();
            return;
        }

        if (msgs.length === 0 && !this.S.loading) {
            this._lastMessagesHTML = null;
            this.lastRenderedConversationKey = conversationKey;
            if (isServers && channel && this.isServerHistoryPending(this.currentServerChatKey())) {
                // История ещё в пути — не обещать «Нет сообщений» (см.
                // markServerHistoryPending): спокойная пустая лента без анимации.
                this.setMessagesPlaceholder(box, '<div class="msgs-pending" aria-busy="true" aria-label="Загрузка сообщений"></div>');
                return;
            }
            // Личка: история уже запрошена у оболочки и в пути — не обещать «Нет сообщений» и не
            // показывать иллюстрацию пустого чата, которая через секунду сменится лентой
            // (на телефоне это читалось «призрачными сообщениями», особенно на Android, где
            // история идёт долго). Спокойная пустая лента; если ответ не придёт — по истечении
            // срока перерисуем и покажем обычное пустое состояние.
            if (!isServers && this.S.current && this.isDmHistoryPending?.(this.S.current)) {
                this.setMessagesPlaceholder(box, '<div class="msgs-pending" aria-busy="true" aria-label="Загрузка сообщений"></div>');
                clearTimeout(this._dmPendingRerender);
                this._dmPendingRerender = setTimeout(() => this.scheduleRenderMessages(), 10100);
                return;
            }
            if (isServers) {
                const hasServers = (this.S.servers || []).some(Boolean);
                this.setMessagesPlaceholder(box, !channel
                    ? `<div class="empty-state">
                    <div class="empty-ttl">${hasServers ? 'Выберите канал' : 'Серверов пока нет'}</div>
                    <div class="empty-sub">${hasServers ? 'Каналы сервера — в списке слева' : 'Создайте свой сервер или войдите по коду'}</div>
                    ${hasServers ? '' : this.emptyActionsHTML('servers')}
                </div>`
                    : `<div class="empty-state">
                    <div class="empty-ttl">${server?.space ? this.esc(this.spaceEmptyText(server)[0]) : 'Нет сообщений в канале'}</div>
                    <div class="empty-sub">${server?.space ? this.esc(this.spaceEmptyText(server)[1]) : `#${this.esc(channel.name)}`}</div>
                </div>`);
                return;
            }
            if (!this.S.current && (this.S.contacts || []).length > 0) {
                // Диалоги есть, просто ни один не открыт (старт после долгого перерыва).
                this.setMessagesPlaceholder(box, `<div class="empty-state">
                <div class="empty-ttl">Выберите чат</div>
                <div class="empty-sub">Откройте диалог из списка слева</div>
            </div>`);
                return;
            }
            if (!this.S.current) {
                this.setMessagesPlaceholder(box, `<div class="empty-state">
                <div class="empty-ttl">Пока нет диалогов</div>
                <div class="empty-sub">Найдите человека по логину и напишите ему</div>
                ${this.emptyActionsHTML('contacts')}
            </div>`);
                return;
            }
            // Иллюстрации из пузырей в пустой ленте нет: на телефоне она читалась «призрачными сообщениями».
            this.setMessagesPlaceholder(box, `<div class="empty-state">
                <div class="empty-ttl">Нет сообщений</div>
                <div class="empty-sub">Начните разговор</div>
            </div>`);
            return;
        }

        // Открытие переписки на месте, где её оставили (saveScrollMemory), а не внизу.
        const restore = conversationChanged ? this.pickScrollRestore(conversationKey, msgs) : null;
        const windowInfo = this.computeMessageWindow(msgs, box, {
            conversationChanged,
            stickToBottom: restore ? false : stickToBottom,
            conversationKey,
            anchorIndex: restore ? restore.index : this.restoreHoldIndex(msgs),
        });
        const renderedMsgs = windowInfo.useWindow ? msgs.slice(windowInfo.start, windowInfo.end) : msgs;
        // Одна строка массива = ровно один элемент верхнего уровня в #msgs (разделитель
        // дня, пузырь, распорка окна). На этом держится точечное обновление ниже:
        // пришло одно сообщение — меняется одна строка, а не весь список.
        const rows = [];
        if (windowInfo.useWindow && windowInfo.topSpacer > 0) {
            rows.push(`<div class="msg-window-spacer" aria-hidden="true" style="height:${Math.round(windowInfo.topSpacer)}px"></div>`);
        }
        const GROUP_WINDOW_MS = 5 * 60 * 1000;
        const toItem = (msg) => {
            const ts = msg.timestamp ? new Date(msg.timestamp).getTime() : 0;
            const dayKey = ts ? new Date(ts).toDateString() : '';
            return { msg, ts, dayKey, groupPos: 'single' };
        };
        // Края окна группируются так же, как в полной ленте: соседи за окном участвуют
        // в группировке (и тут же отбрасываются). Иначе первая строка окна всегда
        // начинала группу (подпись отправителя, другой отступ), последняя — заканчивала,
        // высоты строк в окне не совпадали с полной лентой, и после каждого сдвига окна
        // якорь писал scrollTop — а запись scrollTop обрывает инерцию трекпада и пальца.
        const winStart = windowInfo.useWindow ? windowInfo.start : 0;
        const winEnd = windowInfo.useWindow ? windowInfo.end : msgs.length;
        const prevCtx = winStart > 0 ? toItem(msgs[winStart - 1]) : null;
        const nextCtx = winEnd < msgs.length ? toItem(msgs[winEnd]) : null;
        const items = renderedMsgs.map(toItem);
        const groupItems = [...(prevCtx ? [prevCtx] : []), ...items, ...(nextCtx ? [nextCtx] : [])];

        // Пост в группу с комментариями не склеивается: его автор — канал, даже если это я.
        const groupSender = (msg) => (this.messageSpaceChannel?.(msg) ? ZaliInterface.SPACE_ANON_SENDER : String(msg?.sender || '').trim());
        let activeGroup = null;
        groupItems.forEach((item) => {
            const isGroupable = !this.detectSystemNotice(item.msg?.text) && !this.parseCoinCard(item.msg?.text) && !!item.ts && !!item.dayKey && !!String(item.msg?.sender || '').trim();
            const sameSender = !!(activeGroup && activeGroup.sender === groupSender(item.msg));
            const sameDay = !!(activeGroup && activeGroup.dayKey === item.dayKey);
            const withinWindow = !!(activeGroup && item.ts && activeGroup.lastTs && (item.ts - activeGroup.lastTs) <= GROUP_WINDOW_MS);
            // Реакции под сообщением разрывают группу: следующее сообщение начинает новую
            // (свой отправитель-аватар и отступ), а не прилипает к пузырю с плашкой реакции.
            const groupEndedByReactions = !!(activeGroup && this.normalizeReactions(activeGroup.items[activeGroup.items.length - 1].msg.reactions).length);

            if (isGroupable && sameSender && sameDay && withinWindow && !groupEndedByReactions) {
                item.groupPos = 'end';
                if (activeGroup.items.length === 1) {
                    activeGroup.items[0].groupPos = 'start';
                } else if (activeGroup.items.length > 1) {
                    activeGroup.items[activeGroup.items.length - 1].groupPos = 'mid';
                }
                activeGroup.items.push(item);
                activeGroup.lastTs = item.ts;
                return;
            }

            item.groupPos = 'single';
            if (isGroupable) {
                activeGroup = {
                    sender: groupSender(item.msg),
                    dayKey: item.dayKey,
                    lastTs: item.ts,
                    items: [item],
                };
            } else {
                activeGroup = null;
            }
        });

        // Разделитель дня над первой строкой окна (не первой в переписке) не рисуем: его
        // высота уже входит в верхнюю заглушку (он часть строки перед ней). Появится,
        // как только окно доедет до предыдущего сообщения.
        let lastDate = winStart > 0 && renderedMsgs.length ? this.fmtDate(renderedMsgs[0].timestamp) : null;
        const threadPostId = this.activeSpaceThread?.()?.postId || '';
                items.forEach((item, itemIndex) => {
            const msg = item.msg;
            if (threadPostId && itemIndex > 0 && String(items[itemIndex - 1].msg.id || '') === threadPostId) {
                // Пост от комментариев отделяет плашка; дата под ней — только если день другой.
                rows.push(this.spaceThreadSepHTML('Комментарии'));
            }
            const isOut = this.isOutgoingMessage(msg);
            const isCall = msg.kind === 'call';
            const coinCard = !isCall ? this.parseCoinCard(msg.text) : null;
            const noticeType = !isCall && !coinCard ? this.detectSystemNotice(msg.text) : null;
            const isNotice = !!noticeType;
            const isImageCaption = !isCall && !isNotice && this.messageIsImageCaption(msg);
            const dateStr = this.fmtDate(msg.timestamp);
            const mediaCard = !isCall && this.messageHasMedia(msg) ? 'media-card' : '';
            const gifOnly = !isCall && this.messageIsGifOnly(msg);
            // Одни стикеры — как в Telegram: прямо на фоне чата, время плашкой в углу.
            const stickerOnly = gifOnly && this.normalizeAttachments(msg.attachments).every(att => this.isStickerAttachment(att));
            const isSending = isOut && msg.status === 'sending';
            const isFailed = isOut && (msg.status === 'error' || !!msg.error);
            const messageId = String(msg.id || '').trim();
            const hoverTimeLabel = this.messageHoverTimeLabel(msg);
            const showInlineTime = item.groupPos === 'single' || item.groupPos === 'end';
            const inlineTimeLabel = this.messageInlineTimeLabel(msg);
            // Посты канала выходят от имени канала: у всех они «чужие» — одного цвета и с аватаркой канала,
            // а не лаймовые у того администратора, который их написал (spaces.js).
            const channelFeed = !!this.messageSpaceChannel?.(msg);
            const dir = (isOut && !channelFeed) ? 'out' : 'in';
            // «Все сообщения с одной стороны» (prefs.js, msgOneSide): свои встают в колонку
            // чужих, поэтому им тоже нужен аватар — иначе слева не оказывается «моего кружка».
            const oneSide = this.msgOneSide === true;
            const hasAvatarSlot = !isOut || oneSide || channelFeed;
            const showAvatar = hasAvatarSlot && (item.groupPos === 'single' || item.groupPos === 'end');
            if (dateStr && dateStr !== lastDate) {
                rows.push(`<div class="date-sep"><span>${this.esc(dateStr)}</span></div>`);
                lastDate = dateStr;
            }

            // System notices (a ZaliCoin transfer receipt, a decryption/download
            // placeholder) are generated by the app itself, not typed by either
            // party — render them as a centered pill instead of a left/right chat
            // bubble so they read as distinct from a human-written message with the
            // same wording. See detectSystemNotice() for the caveat on what this
            // does and doesn't guarantee.
            const showSender = this.shouldShowMessageSender(msg, {
                isOut,
                isCall,
                isNotice,
                groupPos: item.groupPos,
                isServers,
            });
            const senderLabelHtml = showSender ? this.renderMessageSenderLabel(msg) : '';

            // Карточка ZaliCoin (zalicoin.js) стоит в ряду обычного пузыря — слева
            // или справа, с аватаркой, — а не центрированной плашкой, как было у
            // уведомления о переводе: у карточки есть кнопка, и «системная» плашка
            // читалась бы как то, на что нажимать не нужно.
            if (coinCard) {
                let html = `<div class="msg ${dir} coin-card-msg group-${item.groupPos} ${isSending ? 'sending' : ''}"${messageId ? ` data-message-id="${this.esc(messageId)}"` : ''}>`;
                if (showAvatar) {
                    html += this.messageAvatarBlock(msg);
                } else if (hasAvatarSlot) {
                    html += `<div class="msg-ava msg-ava-spacer" aria-hidden="true"></div>`;
                }
                html += `<div class="bwrap coin-card-wrap">
                    ${senderLabelHtml}
                    ${this.renderCoinCard(coinCard, msg)}
                    ${this.renderMessageReactions(msg)}</div></div>`;
                rows.push(html);
                return;
            }

            if (isNotice) {
                if (noticeType === 'decrypt-error') {
                    // Queued, not awaited-and-fired here: see
                    // queueDecryptFailureReport() for why this must not happen
                    // inside the render frame.
                    this.queueDecryptFailureReport({
                        placeholderText: msg.text,
                        messageId: msg.id,
                        clientId: msg.clientId,
                        sender: msg.sender,
                        receiver: msg.receiver,
                        serverId: msg.serverId,
                        channelId: msg.channelId,
                        messageTimestamp: msg.timestamp,
                    });
                }
                rows.push(`<div class="msg notice notice-${noticeType}"${messageId ? ` data-message-id="${this.esc(messageId)}"` : ''}>
                    <div class="notice-stack">
                        ${senderLabelHtml}
                        <div class="notice-pill"${hoverTimeLabel ? ` title="${this.esc(hoverTimeLabel)}"` : ''}>
                            <span class="notice-icon" aria-hidden="true">${noticeType === 'transfer' ? '💸' : '🔐'}</span>
                            <span class="notice-text">${this.renderMessageText(msg.text)}</span>
                        </div>
                    </div>
                </div>`);
                return;
            }

            // Вложения с подписью (любые: фото, видео, аудио, файлы): плитки стоят сами
            // по себе, без пузыря, нижняя — с прямыми нижними углами, а подпись — под
            // ними отдельным пузырём той же ширины. Цитата ответа — в пузыре подписи:
            // раньше в этой ветке её не было вовсе, и ответ с фото терял цитату.
            if (isImageCaption) {
                const attachments = this.normalizeAttachments(msg.attachments);
                const mediaHtml = this.renderAttachmentsMarkup(attachments);
                let html = `<div class="msg ${dir} image-caption group-${item.groupPos} ${isSending ? 'sending' : ''}${isFailed ? ' failed' : ''} ${showInlineTime ? 'time-visible' : 'time-hidden'}"${messageId ? ` data-message-id="${this.esc(messageId)}"` : ''}>`;
                if (showAvatar) {
                    html += this.messageAvatarBlock(msg);
                } else if (hasAvatarSlot) {
                    html += `<div class="msg-ava msg-ava-spacer" aria-hidden="true"></div>`;
                }
                html += `<div class="bwrap image-caption-wrap">
                    ${senderLabelHtml}
                    <div class="image-caption-media">${mediaHtml}</div>
                    <div class="bubble image-caption-text msg-time-anchor"${hoverTimeLabel ? ` title="${this.esc(hoverTimeLabel)}"` : ''}>${this.renderReplyQuote(msg) || ''}${this.renderMessageText(msg.text, msg)}${inlineTimeLabel ? `<span class="msg-time" aria-hidden="true">${this.esc(inlineTimeLabel)}</span>` : ''}${this.spaceCommentsFooter?.(msg) || ''}</div>
                    ${this.renderMessageState(msg, isOut)}
                    ${this.renderMessageReactions(msg)}</div></div>`;
                rows.push(html);
                return;
            }

            // Звонок — обычное облачко (сторона, цвет, сгруппированные углы, время),
            // внутри только своя строка: иконка, заголовок, длительность.
            const bubbleClass = isCall ? 'bubble call-bubble msg-time-anchor' : (gifOnly ? 'media-only msg-time-anchor' : `bubble ${mediaCard} msg-time-anchor`);

            let html = `<div class="msg ${dir} ${isCall ? 'call-msg ' : ''}group-${item.groupPos} ${isSending ? 'sending' : ''}${isFailed ? ' failed' : ''} ${gifOnly ? 'gif-only' : ''}${stickerOnly ? ' sticker-only' : ''} ${showInlineTime ? 'time-visible' : 'time-hidden'}"${messageId ? ` data-message-id="${this.esc(messageId)}"` : ''}>`;
            if (showAvatar) {
                html += this.messageAvatarBlock(msg);
            } else if (hasAvatarSlot) {
                html += `<div class="msg-ava msg-ava-spacer" aria-hidden="true"></div>`;
            }
            html += `<div class="bwrap ${isCall ? 'call-wrap' : ''}">
                ${senderLabelHtml}
                ${`<div class="${bubbleClass}"${hoverTimeLabel ? ` title="${this.esc(hoverTimeLabel)}"` : ''}>${this.renderMessageBody(msg)}${inlineTimeLabel ? `<span class="msg-time" aria-hidden="true">${this.esc(inlineTimeLabel)}</span>` : ''}${this.spaceCommentsFooter?.(msg) || ''}</div>`}
                ${this.renderMessageState(msg, isOut)}
                ${!isCall ? this.renderMessageReactions(msg) : ''}</div></div>`;
            rows.push(html);
        });

        if (threadPostId && msgs.length === 1 && String(msgs[0].id || '') === threadPostId) rows.push(this.spaceThreadEmptyHTML());

        // Скелетон — только для пустой ленты. Нативные шеллы держат S.loading всё
        // время стартовой загрузки истории (setLoading), и раньше четыре серых
        // «пузыря» дорисовывались ПОД уже показанной из кеша перепиской — при
        // каждом открытии приложения последними в чате стояли пустые псевдосообщения.
        if (this.S.loading && msgs.length === 0) {
            rows.push(
                `<div class="sk sk-bubble sk-w2"></div>`,
                `<div class="sk sk-bubble sk-w3 sk-self"></div>`,
                `<div class="sk sk-bubble sk-w1"></div>`,
                `<div class="sk sk-bubble sk-w2 sk-self"></div>`,
            );
        }

        if (windowInfo.useWindow && windowInfo.bottomSpacer > 0) {
            rows.push(`<div class="msg-window-spacer" aria-hidden="true" style="height:${Math.round(windowInfo.bottomSpacer)}px"></div>`);
        }
        const html = rows.join('');

        // Redundant re-renders are common (an avatar finishing its fetch, an unrelated
        // state sync). Reassigning identical innerHTML would still destroy and rebuild
        // every bubble, restart the media hydration and re-run the height probe — and
        // on WebKit it also resets scrollTop mid-scroll. Compare first.
        const htmlChanged = this._lastMessagesHTML !== html || conversationChanged || box.childElementCount === 0;
        if (htmlChanged) {
            const rowState = this._messageRowState || (this._messageRowState = {});
            // Точка отсчёта для анимации новых сообщений (motion.js): строки после неё,
            // появившиеся этим проходом, — отправленное или только что пришедшее.
            const tailBefore = conversationChanged ? null : this.messageTailBeforeRender?.(box);
            const patched = !conversationChanged && this.patchListRows(box, rowState, rows);
            if (!patched) this.writeListRows(box, rowState, rows, html);
            if (patched && stickToBottom) this.animateArrivedMessages?.(box, tailBefore, { conversationChanged });
            this._lastMessagesHTML = html;
            this.hydrateGifMedia(box);
            this.watchMessageRows(box);

            // Настоящие высоты отрисованных строк — для окна виртуализации (см.
            // recordMessageRowHeights во viewport.js). Раскладка к этому моменту всё
            // равно посчитана (якорь прокрутки ниже читает геометрию), offsetTop строк
            // ничего не пересчитывает.
            const msgNodes = box.querySelectorAll(':scope > .msg');
            const recordHeights = () => {
                const tail = box.lastElementChild;
                const lastNode = msgNodes[msgNodes.length - 1];
                const endTop = tail && tail !== lastNode && tail.classList.contains('msg-window-spacer')
                    ? tail.offsetTop
                    : lastNode.offsetTop + lastNode.offsetHeight;
                // Последняя строка окна (не последняя в переписке) не измеряется: в полной
                // ленте её высота включает разделитель дня и отступ следующего сообщения,
                // которых в окне нет.
                const partial = windowInfo.useWindow && windowInfo.end < msgs.length;
                this.recordMessageRowHeights(conversationKey,
                    partial ? renderedMsgs.slice(0, -1) : renderedMsgs,
                    partial ? Array.prototype.slice.call(msgNodes, 0, -1) : msgNodes,
                    partial ? msgNodes[msgNodes.length - 1].offsetTop : endTop);
                const store = this.messageHeightStore(conversationKey);
                this.messageWindow.avgHeight = this.messageHeightAverage(store, Number(this.messageWindow?.avgHeight || 92));
            };
            if (msgNodes.length && msgNodes.length === renderedMsgs.length) {
                // Открытие переписки внизу: верхние строки окна на первом кадре не раскладываются
                // (content-visibility: hidden) и достраиваются по кадрам — раскладка 140 пузырей
                // одним куском была самым длинным кадром при смене чата (Chromium ×6: 17 мс на
                // раскладку против ~4). Высоты строк записываются, когда все они настоящие:
                // у отложенных offsetTop — это оценка, а не высота.
                const deferState = conversationChanged && !restore && this.pendingMessagesScroll !== 'top'
                    ? this.deferOffscreenMessageRows(box, msgNodes, windowInfo, conversationKey, renderedMsgs)
                    : null;
                // Во время потока истории замер высот откладываем: каждый замер — принудительная раскладка
                // всего окна (главный расход перерисовки на CPU ×6). Конец потока замеряет окно одним проходом
                // (flushStreamRender) — иначе высоты строк потока остались бы оценками, и геометрия ленты
                // (сумма заглушек) разошлась бы с обычной отрисовкой.
                this._lastRecordHeights = recordHeights;
                if (deferState) deferState.onDone = recordHeights;
                else recordHeights();
            }
        }
        this.messageWindow.conversationKey = conversationKey;
        this.messageWindow.start = windowInfo.useWindow ? windowInfo.start : 0;
        this.messageWindow.end = windowInfo.useWindow ? windowInfo.end : msgs.length;
        this.messageWindow.count = msgs.length;
        this.messageWindow.useWindow = !!windowInfo.useWindow;
        if (windowInfo.capped && !(this._historyStreamDepth > 0)) this.scheduleWindowGrow(conversationKey);

        const preserveScroll = !conversationChanged && this.pendingMessagesScroll !== 'top' && !stickToBottom;
        if (preserveScroll && previousScrollHeight > 0 && htmlChanged) {
            // Holding a position in history is the opposite of following the bottom.
            this._bottomIntent = false;
            // Пока листают — сдвиг забирает заглушка, scrollTop не трогаем (инерция).
            const anchorDelta = this.messageAnchorDelta(box, scrollAnchor);
            const absorbed = anchorDelta !== null && (Math.abs(anchorDelta) < 1
                || this.absorbMessageAnchorShift(box, anchorDelta, windowInfo, conversationKey));
            if (!absorbed) this.markProgrammaticScroll();
            const restored = absorbed || this.restoreMessageScrollAnchor(box, scrollAnchor);
            // Якоря нет (быстрый бросок обогнал окно, на экране была заглушка): окно и так
            // встало по накопленным высотам ровно под текущий scrollTop — грубая поправка
            // по разнице scrollHeight здесь только сдёрнула бы ленту и оборвала инерцию.
            const userScrolling = windowInfo.useWindow
                && ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - Number(this._msgUserScrollAt || 0) < 400);
            if (!restored && !userScrolling) {
                const scrollDelta = box.scrollHeight - previousScrollHeight;
                const nextScrollTop = Math.max(0, previousScrollTop + scrollDelta);
                if (Math.abs(box.scrollTop - nextScrollTop) >= 1) box.scrollTop = nextScrollTop;
            }
        }

        // Идёт удержание якоря после восстановления места (applyScrollRestore): отступ подтверждаем заново,
        // пока заглушки окна уточняются по измеренным высотам.
        if (!conversationChanged && this._restoreHold && htmlChanged && this.restoreHoldIndex(msgs) >= 0) {
            const hold = this._restoreHold;
            this.applyScrollRestore(box, { id: hold.id, off: hold.off });
            this._restoreHold = hold; // applyScrollRestore обновляет since: срок отсчитывается от первого восстановления
        }
        // Запомненное место важнее очереди «вниз» от switchChat/setActiveChannel; не нашлось строки —
        // обычное поведение (вниз).
        const restored = restore ? this.applyScrollRestore(box, restore) : false;
        if (restored) {
            this.pendingMessagesScroll = null;
        } else if (this.pendingMessagesScroll === 'top') {
            this.applyPendingMessagesScroll(box);
        } else if (this.pendingMessagesScroll === 'bottom') {
            const shouldAutoScroll = conversationChanged || stickToBottom || previousScrollHeight <= box.clientHeight;
            if (shouldAutoScroll) {
                this.applyPendingMessagesScroll(box);
            } else {
                this.pendingMessagesScroll = null;
            }
        } else if (!conversationChanged && stickToBottom && htmlChanged) {
            this.markProgrammaticScroll();
            box.scrollTop = box.scrollHeight;
            this.pinToBottomAfterLayout(box);
        } else if (conversationChanged) {
            // A conversation switch with no queued scroll used to leave the old
            // chat's scrollTop in place over freshly written content — the classic
            // "opened a chat somewhere in the middle of last week" jump. Opening at
            // the newest message is the only correct default here.
            this.markProgrammaticScroll();
            box.scrollTop = box.scrollHeight;
            this.pinToBottomAfterLayout(box);
        }

        if (isServers && server) this.renderServerChatHeader(server, channel);
        this.lastRenderedConversationKey = conversationKey;
        // Время самого нового сообщения показанной переписки — для saveScrollMemory при уходе из неё.
        this._renderedNewestTs = msgs.length ? this.messageTimestampValue(msgs[msgs.length - 1]?.timestamp) : 0;
    }

    // Пустое состояние #msgs (нет сообщений, нет диалогов, голосовой канал)
    // пишется только когда меняется. Каждая перерисовка пустого чата
    // перезаписывала тот же HTML, .empty-state создавался заново, и его fade-up
    // проигрывался на каждом кадре — экран «Нет сообщений» мигал при любой
    // перерисовке (смена чата, статус соединения, догрузка аватарки).
    setMessagesPlaceholder(box, html) {
        if (box.__zaliPlaceholderHTML === html
            && box.childElementCount === 1
            && box.firstElementChild === box.__zaliPlaceholderNode) return;
        box.innerHTML = html;
        box.__zaliPlaceholderHTML = html;
        box.__zaliPlaceholderNode = box.firstElementChild;
    }

    switchChat(name) {
        const peer = String(name || '').trim();
        if (!peer) return;
        this.trace(`switchChat peer=${peer}`);
        // A contact row in the sidebar is clickable from Hub/ZaliCoin/Settings too
        // (the sidebar never hides) — bring the chat screen back if one of those
        // was open, otherwise picking a conversation from there looked like a
        // no-op.
        this.ensureChatViewOpen();
        this.collapseActiveCallView();
        this.clearActiveServerSelection();
        // A reply quote and an edit both point at a message in the conversation
        // being left; carrying them over would send the reply into the wrong chat
        // (or, worse, apply the edit to a message the composer no longer shows).
        this.cancelComposerContext();
        // Повторное открытие уже открытого чата — не повод перекачивать историю.
        const reopened = this.S.current === peer && this.S.navMode !== 'servers';
        this.S.current = peer;
        // NB: lastRenderedConversationKey must NOT be pre-set to the new peer here.
        // _renderMessagesNow() derives `conversationChanged` from it, and that flag
        // drives (a) the virtual-window reset, (b) whether the pending
        // "scroll to bottom" is honoured and (c) whether the *previous* chat's
        // scroll anchor gets restored. Pre-setting it made every chat switch look
        // like an in-place update: the new conversation opened at whatever scroll
        // offset the old one had, i.e. the random jumps between chats.
        this.S.unread[peer] = 0;
        this.markConversationRead(false, peer);
        this.syncTaskbarBadge();
        this.initChat(peer);
        this.ensureConversationCryptoKey({ peer, reason: 'switchChat' });
        this.saveStoredCurrentContact(peer);
        this.requestMessagesScroll('bottom');
        const wasServers = this.S.navMode === 'servers';
        this.setNavMode('dm', { refresh: !wasServers });
        if (!this.chatFeedReady()) this.resetMessageWindow();

        const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
        set('tbChat',       this.contactDisplayName(peer));
        this.setChatHdrPeerName(this.contactDisplayName(peer), peer);
        this.updateChatHeaderCryptoKey({ peer });
        const chatHdrAva = document.getElementById('chatHdrAva');
        if (chatHdrAva) {
            this.clearServerAvatarPaint(chatHdrAva);
            this.setHTMLIfChanged(chatHdrAva, this.renderAvatarHTML(peer, 'avatar-img', peer));
        }
        const chatCallBtn = document.getElementById('chatCallBtn');
        if (chatCallBtn) chatCallBtn.hidden = !this.S.current;
        const chatVideoCallBtn = document.getElementById('chatVideoCallBtn');
        if (chatVideoCallBtn) chatVideoCallBtn.hidden = !this.S.current;

        if (wasServers) {
            this.renderServerInterface();
            this.renderContacts();
            this.scheduleRenderMessages();
            this.renderVoicePanel();
        } else {
            // Телефон: подсветка строки и счётчик — под уезжающим чатом их не видно, а перерисовка списка
            // стояла между касанием и первым кадром движения.
            this.afterMobileTransition(() => this.renderContacts());
            this.scheduleRenderMessages();
            // «Принять/Отклонить» рисуются только при открытом личном чате
            // (renderVoiceRoomView проверяет S.current). Если входящий пришёл,
            // когда чат ещё не был выбран (после перезагрузки, свежий вход),
            // карточка оставалась без кнопок, и ответить было нечем.
            if (this.voice?.status === 'incoming' || this.voice?.status === 'calling') this.renderVoicePanel();
        }
        this.updateSendButtonState();
        this.renderComposerFocusNote();
        // Другой чат — перечитать сразу; тот же — обычный троттлинг. При живом сокете
        // переписку, перечитанную пару секунд назад (A → B → A), не трогаем: всё новое
        // в ней пришло пушем.
        if (reopened) this.syncActiveConversation();
        else {
            const sync = () => {
                if (this.S.current === peer && this.S.navMode !== 'servers') this.syncActiveConversation({ force: true, recentMs: this.S.wsOn ? 5000 : 0 });
            };
            // Лента уже есть из кеша — догонка не должна разбирать историю посреди въезда чата.
            // Пустой чат ждать не может: ему нужно хоть что-то показать.
            if ((this.S.chats[peer] || []).length && this.afterMobileTransition) this.afterMobileTransition(sync);
            else sync();
        }
        this.closeMobileSidebar();
        this.syncMobileChrome();
    }
});
