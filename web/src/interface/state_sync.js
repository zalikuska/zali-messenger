// --- ZaliInterface: Приём состояния от нативного слоя: пользователи, история, статус связи. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
// Сколько обрыв сокета остаётся незаметным в подписи связи (см. paintConnectionNotice).
const ZALI_WS_NOTICE_GRACE_MS = 10000;
ZaliMixin(ZaliInterface, class {

    // Fills the attachment bytes back into a locally cached copy of a message you
    // sent yourself.
    //
    // Reconciling your own message (finalizePendingMessage) matches it by
    // clientId and stops — right for everything except the payload. After a
    // reload the local copy has the attachment's name, size and type but no
    // bytes: a browser tab never had anything to persist (a blob: URL dies with
    // the page), and a native shell can be running the payload-free cache. The
    // history row being reconciled against was just downloaded, unpacked and
    // re-blobbed — it IS the repair, and discarding it left your own photos as
    // name-only chips for good.
    //
    // Only ever fills a gap: a local copy that already has its bytes is left
    // alone, so this can never replace a payload with a different one.
    adoptAttachmentPayloads(store, { msgId = '', clientId = '', attachments = [] } = {}) {
        if (!Array.isArray(store) || !store.length) return false;
        if (!attachments.length || !attachments.some(att => att.dataUrl)) return false;
        const id = String(msgId || '').trim();
        const cid = String(clientId || '').trim();
        const index = store.findIndex(m => (id && String(m.id || '').trim() === id)
            || (cid && String(m.clientId || '').trim() === cid));
        if (index < 0) return false;
        const local = this.normalizeAttachments(store[index].attachments);
        if (!local.length || local.some(att => att.dataUrl)) return false;
        store[index] = { ...store[index], attachments };
        return true;
    }

    // Строка истории без байтов вложения не стирает байты, которые лента уже держит. Так
    // приходят записи, которые оболочка macOS берёт из своего кеша (cachedHistoryMessage):
    // байты там лежат отдельно (AttachmentStore), и страница досыпает их сама. Только
    // заполнение пустого и только для того же вложения: та же позиция и то же имя.
    keepAttachmentPayloads(incoming, previous) {
        if (!incoming.some(att => att && !att.dataUrl)) return incoming;
        const prev = this.normalizeAttachments(previous);
        if (!prev.some(att => att?.dataUrl)) return incoming;
        return incoming.map((att, index) => {
            const from = prev[index];
            if (!att || att.dataUrl || !from?.dataUrl || from.name !== att.name) return att;
            return { ...att, dataUrl: from.dataUrl };
        });
    }

    // Второе, что сверка обязана взять из входящей копии, — правку.
    //
    // finalizePendingMessage находит запись по clientId, а после загрузки истории
    // clientId есть у ЛЮБОГО сообщения, полученного тоже. Поэтому receiveMessage
    // уходил в ветку сверки и выходил, не глядя на содержимое: отредактированное
    // сообщение приезжало новым архивом, расшифровывалось и выбрасывалось. У
    // получателя в браузере/PWA и на iOS текст «до правки» оставался навсегда —
    // перезагрузка не помогала, старый текст жил в кэше сообщений.
    //
    // Берутся только текст и цитата (вложения правка сохраняет как есть), и никогда
    // — системная пилюля: заглушка «не удалось расшифровать» с устройства без ключа
    // не должна затирать уже читаемый текст.
    adoptEditedContent(store, { msgId = '', text = '', reply = '' } = {}) {
        if (!Array.isArray(store) || !store.length) return false;
        const id = String(msgId || '').trim();
        if (!id) return false;
        const incoming = this.sanitizeDecryptionErrorText(text);
        if (!String(incoming || '').trim() || this.detectSystemNotice(incoming)) return false;
        const index = store.findIndex(m => String(m.id || '').trim() === id);
        if (index < 0) return false;
        const prev = store[index];
        const nextReply = String(reply || '') || prev.reply || '';
        if (prev.text === incoming && (prev.reply || '') === nextReply) return false;
        // editRev — иначе правка той же длины не перерисовалась бы (messageStableSignature).
        store[index] = { ...prev, text: incoming, reply: nextReply, editRev: Number(prev.editRev || 0) + 1 };
        return true;
    }

    // Реакции из истории — правда сервера, в том числе пустая. Сервер присылает
    // `reactions`/`myReactions` в каждой записи (MessageResponse), а оболочки отдают их
    // массивом всегда, поэтому пустой массив значит «реакций больше нет». Раньше пустой
    // приход оставлял прежние: реакцию, снятую на другом устройстве, пока это было
    // офлайн, оно показывало вечно; у своих сообщений (ветка сверки по clientId) реакции
    // из истории не брались вовсе. Поле отсутствует — не трогаем (старая оболочка).
    adoptHistoryReactions(store, { msgId = '', reactions, myReactions } = {}) {
        if (!Array.isArray(store) || !store.length) return false;
        if (!Array.isArray(reactions)) return false;
        const id = String(msgId || '').trim();
        if (!id) return false;
        const index = store.findIndex(m => String(m.id || '').trim() === id);
        if (index < 0) return false;
        const prev = store[index];
        const nextReactions = this.normalizeReactions(reactions);
        const nextMine = Array.isArray(myReactions) ? this.normalizeMyReactions(myReactions) : this.normalizeMyReactions(prev.myReactions);
        if (JSON.stringify(nextReactions) === JSON.stringify(this.normalizeReactions(prev.reactions))
            && JSON.stringify(nextMine) === JSON.stringify(this.normalizeMyReactions(prev.myReactions))) return false;
        store[index] = { ...prev, reactions: nextReactions, myReactions: nextMine };
        return true;
    }

    /**
     * Единый маршрутизатор WS-событий, общий для браузера и нативных оболочек.
     *
     * Зачем он вообще: раньше каждый новый тип события с сервера приходилось
     * вписывать в четыре места — в ветку onmessage браузера и в аллоулисты
     * macOS/Windows/Android. Пропустить одно из них ничего не стоило, и ровно
     * так фичи «выходили на десктопе и молча минова́ли Android». Теперь оболочка
     * отдаёт нераспознанный кадр как есть (window.receiveRealtimeEvent), а
     * решает, что с ним делать, только этот метод.
     *
     * Неизвестный тип молча игнорируется — это и есть требуемое поведение для
     * старого клиента, которому прилетело событие из более новой версии сервера.
     *
     * @returns {boolean} true, если событие распознано и обработано.
     */
    dispatchRealtimeEvent(payload) {
        if (!payload || typeof payload !== 'object') return false;
        const type = String(payload.type || '').trim();
        if (!type) return false;

        // Выводимые ключи личных переписок (dm_keys.js, server/src/dm_kem.rs):
        // собеседник опубликовал шифротекст своего направления или сменил ключ аккаунта.
        if (type === 'dm_kem_available') {
            void this.handleDmKemAvailable(payload);
            return true;
        }
        if (type === 'account_key_changed') {
            void this.handleAccountKeyChanged(payload);
            return true;
        }

        // Событие хаба: оператор опубликовал или снял, участники прислали своё.
        if (type === 'hub_updated' || type === 'event_message' || type === 'event_state') {
            this.handleHubEventRealtime(payload);
            return true;
        }

        if (type === 'titlebar_announcement') {
            this.showTitlebarAnnouncement(payload);
            return true;
        }

        // Сервер опубликовал новую сборку (server/src/updates.rs::publish_version):
        // ярлык «Доступно обновление» в верхней строке появляется сразу.
        if (type === 'app_release') {
            this.handleAppReleaseRealtime(payload);
            return true;
        }

        // Модерация (server/src/moderation.rs): изменилось состояние аккаунта или
        // решение по вашей жалобе — раздел «Поддержка» и плашка над полем ввода.
        if (type === 'moderation_standing' || type === 'moderation_report_update') {
            this.handleModerationRealtime?.(payload);
            return true;
        }

        // Игровой статус: чужие (server/src/activity.rs) и свой, найденный оболочкой
        // (native_game_activity — оболочка отдаёт его тем же проходом, что кадры сервера).
        if (type === 'user_activity' || type === 'activity_snapshot' || type === 'native_game_activity') {
            this.handleGameActivityRealtime(payload);
            return true;
        }

        // «Печатает…» в личке (server/src/activity.rs::relay_typing).
        if (type === 'user_typing') {
            this.handleTypingRealtime(payload);
            return true;
        }

        // «Восстановить переписку» (server/src/history_recovery.rs): собеседник просит
        // ключи нашей переписки — или ответил на наш запрос.
        if (type === 'history_recovery_request') {
            this.handleHistoryRecoveryRequest(payload);
            return true;
        }
        if (type === 'history_recovery_update') {
            void this.handleHistoryRecoveryUpdate(payload);
            return true;
        }

        // «В сети» у собеседников (server/src/presence.rs).
        if (type === 'user_presence') {
            this.handlePresenceRealtime(payload);
            return true;
        }

        // На какие устройства уведомлять о сообщении (server/src/device_activity.rs).
        if (type === 'notify_route') {
            this.rememberNotifyRoute(payload);
            return true;
        }

        // Карта (server/src/geo.rs): точка участника круга, след, состав/шаринг/метки.
        if (type === 'geo_position' || type === 'geo_track' || type === 'geo_changed') {
            this.handleGeoRealtime?.(payload);
            return true;
        }

        // Отметки «прочитано» (server/src/read_marks.rs): другое устройство прочитало переписку.
        if (type === 'read_marks') {
            this.handleReadMarksRealtime?.(payload);
            return true;
        }

        // Галочки (server/src/badges.rs): оператор выдал или снял значок.
        if (type === 'badges_changed') {
            this.handleBadgesRealtime?.();
            return true;
        }

        // Облако настроек (server/src/settings_sync.rs): другое устройство изменило настройки.
        if (type === 'settings_sync') {
            this.handleSettingsSyncRealtime();
            return true;
        }

        // Режим «в игре» (server/src/focus.rs): политика уведомления, заметка
        // отправителю, «Всё равно оповестить», конец игровой сессии.
        if (['notify_policy', 'notify_now', 'focus_flush', 'delivery_note', 'delivery_note_done'].includes(type)) {
            this.handleFocusRealtime(payload);
            return true;
        }

        // Карточку ZaliCoin активировали или отменили (server/src/coins.rs).
        // Без дедупликации: у одной карточки много разных обновлений, а
        // applyCoinGiftState сам отбрасывает устаревшие.
        if (type === 'coin_gift_updated') {
            this.handleCoinGiftRealtime(payload);
            return true;
        }

        // Каналы сервера создали/удалили/переставили (server/src/realtime.rs,
        // broadcast_server_structure): перечитать список. Серия правок подряд
        // схлопывается в один запрос. Старый сервер события не шлёт — тогда
        // всё работает как раньше (список обновится при следующей загрузке).
        if (type === 'server_structure_changed') {
            clearTimeout(this._serverStructureTimer);
            this._serverStructureTimer = setTimeout(() => {
                void this.loadServers({ silent: true })
                    .then(() => this.refreshSpacePanels(String(payload.serverId || '')))
                    .catch(() => {});
            }, 250);
            return true;
        }

        // В голосовом канале сервера кто-то вошёл, вышел, перешёл или включил камеру
        // (server/src/realtime.rs, broadcast_server_voice_changed): перечитать «кто в канале».
        // Старый сервер события не шлёт — остаётся опрос раз в 5 с (ensureServerVoicePoll).
        if (type === 'server_voice_changed') {
            if (String(payload.serverId || '') === String(this.S.activeServer || '')) {
                this.scheduleServerVoiceRefresh?.(120);
            }
            return true;
        }

        // Казна сервера (server/src/treasury.rs): новый остаток и выплата вам с сервера.
        if (type === 'server_treasury_updated') {
            this.handleTreasuryRealtime(payload);
            return true;
        }
        if (type === 'coin_referral_paid') {
            this.handleReferralPaidRealtime(payload);
            return true;
        }
        if (type === 'coin_server_payout') {
            this.handleServerPayoutRealtime(payload);
            return true;
        }

        // Кто-то перевёл ZaliCoin аддону, закреплённому за вами (server/src/addons.rs).
        if (type === 'addon_coins') {
            this.handleAddonCoinsRealtime(payload);
            return true;
        }

        // Розыгрыш ZaliCoin изменился: кто-то записался, итог подведён, отмена.
        if (type === 'raffle_updated') {
            this.handleRaffleRealtime(payload);
            return true;
        }

        // Оператор решил заявку на официальную подпись аддона.
        if (type === 'addon_official') {
            this.handleAddonOfficialRealtime(payload);
            return true;
        }

        if (ZaliInterface.PROFILE_EVENT_TYPES.includes(type)) {
            // На нативе живут ДВА сокета (сообщения и голос), и сервер шлёт
            // событие в каждое соединение аккаунта. Голосовой сокет пропускает
            // только voice_*, так что дублей быть не должно — но реконнект с
            // повтором кадра стоил бы человеку двух одинаковых уведомлений,
            // поэтому проверка всё равно дешевле, чем разбирательство потом.
            if (this.isDuplicateRealtimeEvent(type, payload)) return true;
            // Профили выключены: событие наше (не «неизвестное»), но показывать его негде.
            if (!this.profilesEnabled()) return true;
            this.handleProfileEvent(payload);
            return true;
        }

        this.trace(`realtime event ignored type=${type}`);
        return false;
    }

    /**
     * Окно подавления повторов — 10 секунд по (тип + идентификатор события).
     * У части событий своего id нет (profile_follow), для них ключом служит
     * отправитель: два разных подписчика за одну секунду — случай, которого в
     * жизни не бывает, а вот один и тот же кадр дважды — бывает.
     */
    isDuplicateRealtimeEvent(type, payload) {
        const key = `${type}:${payload?.id || ''}:${payload?.from || ''}:${payload?.wall || ''}`;
        const now = this.nowMs();
        if (!this._realtimeEventSeen) this._realtimeEventSeen = new Map();
        const seen = this._realtimeEventSeen;
        const previous = seen.get(key);
        if (previous && now - previous < 10000) return true;
        seen.set(key, now);
        // Чистка тут же, по месту: без неё Map рос бы всю сессию.
        if (seen.size > 200) {
            for (const [oldKey, ts] of seen) {
                if (now - ts >= 10000) seen.delete(oldKey);
            }
        }
        return false;
    }

    /**
     * Показывает объявление сервера в титлбаре вместо бренда/имени чата —
     * см. server/src/realtime.rs::publish_announcement (POST /api/announcement,
     * тот же RELEASE_ADMIN_TOKEN, что и у /api/version) и dispatchRealtimeEvent
     * выше. Живёт только на этом устройстве и только пока открыта вкладка:
     * сервер не хранит состояние «показано/скрыто по крестику», рассылка
     * чисто разовая — новый коннект после неё объявления уже не увидит.
     */
    showTitlebarAnnouncement(payload) {
        const text = String(payload?.text || '').trim();
        if (!text) return;
        const titlebar = document.getElementById('titlebar');
        const textEl = document.getElementById('tbAnnounceText');
        if (!titlebar || !textEl) return;
        textEl.textContent = text;
        document.getElementById('tbAnnounce')?.removeAttribute('hidden');
        titlebar.classList.add('has-announcement');
    }

    /** Крестик у объявления — прячет его локально, .tb-chat/.tb-brand возвращаются. */
    hideTitlebarAnnouncement() {
        document.getElementById('titlebar')?.classList.remove('has-announcement');
        document.getElementById('tbAnnounce')?.setAttribute('hidden', '');
    }

    setUsers(users) {
        this.S.users = Array.isArray(users) ? users : [];
        this.S.users.forEach(contact => this.initChat(contact));
        const others = this.S.users.filter(contact => contact !== this.myName());
        this.trace(`setUsers count=${this.S.users.length} others=${others.join(',')}`);
        this.addLogEntry({ type: 'INFO', msg: `Загружен список пользователей: ${others.join(', ')}`, ts: new Date().toLocaleTimeString() });
        this.renderContactSuggestions();
    }

    setContacts(contacts) {
        const me = this.myName();
        const remoteContacts = Array.isArray(contacts) ? contacts.filter(Boolean) : [];
        const localContacts = this.localConversationContacts();
        this.S.contacts = Array.from(new Set([...remoteContacts, ...localContacts]))
            .filter(contact => contact !== me);
        this.saveStoredContacts(this.S.contacts);
        this.S.contacts.forEach(contact => this.initChat(contact));
        this.trace(`setContacts count=${this.S.contacts.length} me=${me} contacts=${this.S.contacts.join(',')}`);
        if (this.S.navMode !== 'servers') {
            this.startupChatRestoreAllowed();
            const storedCurrent = this.loadStoredCurrentContact();
            const currentValid = !!(this.S.current && this.S.contacts.includes(this.S.current));
            const storedValid = !!(storedCurrent && this.S.contacts.includes(storedCurrent));

            if (storedValid && (!currentValid || this.S.current !== storedCurrent)) {
                this.switchChat(storedCurrent);
            } else if (currentValid) {
                this.scheduleRenderMessages();
                this.renderContacts();
            } else if (this.S.contacts.length > 0) {
                // Раньше здесь открывался первый контакт по алфавиту. Теперь — ни одного:
                // последний чат вернулся бы выше (окно 5 минут), иначе — список чатов.
                this.S.current = null;
                this.renderServerToolbar();
                this.renderContacts();
                this.scheduleRenderMessages();
                this.updateSendButtonState?.();
            } else {
                this.S.current = null;
                this.saveStoredCurrentContact(null);
                const set = (id, v) => { const e = document.getElementById(id); if(e) e.textContent = v; };
                set('tbChat', 'Нет контактов');
                // Render the user's own avatar here (same as renderServerToolbar's empty
                // state) rather than hard-coding the fallback letter — otherwise this
                // clobbers the just-loaded avatar image and it flashes then disappears.
                const avaEl = document.getElementById('chatHdrAva');
                if (avaEl) {
                    this.clearServerAvatarPaint(avaEl);
                    avaEl.innerHTML = this.renderAvatarHTML(this.myName(), 'avatar-img', this.myName());
                }
                set('chatHdrName', 'Добавьте контакт');
                // Иначе в боковой колонке остаётся прежняя разметка (в т.ч. «Серверов пока нет»).
                this.renderContacts();
            }
            if (this.S.current) {
                this.ensureConversationCryptoKey({ peer: this.S.current, reason: 'setContacts' });
                // Без force: список контактов о новых сообщениях открытого чата ничего не
                // говорит. Чат, который ещё не читали, троттлинг не держит (отметки нет);
                // только что перечитанный switchChat'ом или догонялкой — держит.
                this.syncActiveConversation();
            }
        }
        this.renderContacts();
        this.scheduleRenderMessages();
        this.renderContactSuggestions();
    }

    setSession(session) {
        if (!session || typeof session !== 'object') return;
        this.applySession({
            username: session.username || '',
            token: session.token || null,
            guest: !!session.guest || !session.token,
        }, { persist: false, syncNative: false });
        this.loadContacts();
        this.loadUsers();
        this.loadServers({ silent: true });
        this.renderContactSuggestions();
        this.refreshAfterKey();
    }

    // Собеседник, к переписке с которым относится запись истории личных сообщений.
    historyMessagePeer(msg) {
        return msg.kind === 'call'
            ? String(msg.call?.peer || msg.receiver || msg.sender || '').trim()
            : (msg.sender === this.myName() ? msg.receiver : msg.sender);
    }

    // Следующий кусок разбора loadHistory.
    //
    // Кадр — чтобы разбор длинной истории не подвешивал прокрутку. Но в свёрнутом
    // окне, в трее и в фоновой вкладке кадров нет вовсе: продолжение ждало, пока окно
    // откроют, и уведомления о сообщениях из догрузки приходили пачкой при открытии —
    // или не приходили, если до того успевал прийти следующий вызов. Таймер-страховка
    // будит кусок и без кадра, а в скрытом документе кусок уже идёт без бюджета до
    // конца (см. `budgeted` в loadHistory), так что ждать приходится не больше одного
    // раза.
    scheduleHistorySlice(callback) {
        let ran = false;
        const run = () => {
            if (ran) return;
            ran = true;
            callback();
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
        setTimeout(run, 250);
    }

    // Одна строка истории упала. Шелл уже отметил её доставленной и в дельте её не пришлёт,
    // поэтому без вмешательства она пропадает до перезагрузки страницы. Остальную пачку
    // не теряем (этот catch — на строку). Сброс страницы — не чаще раза в минуту и однократно
    // на id строки: строка, которая падает всегда, не должна гонять полную пересылку на каждом refresh.
    historyRowFailed(err, msg, peer) {
        const id = String(msg?.id || '').trim();
        this.countStat?.('history.row_failed');
        this.trace(`loadHistory row failed id=${id} peer=${peer || ''} error=${err?.message || err}`);
        if (!id) return;
        if (!this._historyRowFailedIds) this._historyRowFailedIds = new Set();
        if (this._historyRowFailedIds.has(id)) return;
        if (this._historyRowFailedIds.size > 500) this._historyRowFailedIds.clear();
        this._historyRowFailedIds.add(id);
        const now = Date.now();
        if (this._historyRowResetAt && now - this._historyRowResetAt < 60000) return;
        this._historyRowResetAt = now;
        this.resetHistoryPageSession?.();
        if (peer) this.scheduleConversationRefresh?.({ peer, reason: 'historyRowFailed' });
    }

    loadHistory(messages) {
        const queue = Array.isArray(messages) ? messages.filter(msg => msg && typeof msg === 'object') : [];
        const seq = ++this.historyLoadSeq;
        const sidebarBefore = this.dmSidebarSignature();
        const activeMessagesBefore = this.activeMessagesSignature();
        const currentBefore = this.S.current;
        // Одна строка в начале и одна в конце (с длительностью); прежняя строка журнала
        // «Загрузка истории чата» дублировала эту и была второй по частоте в zali-debug.log.
        const historyStartedAt = this.nowMs();
        this.trace(`loadHistory count=${queue.length}`);
        const touchedPeers = new Set();
        // Для поиска дыры после долгого офлайна (noteHistoryGap): по собеседнику — сколько
        // строк пришло, было ли среди них уже известное и было ли что-то в переписке до них.
        const gapStats = new Map();
        // Snapshot taken once for the whole call (not re-checked per message): a
        // peer's first-ever loadHistory batch can span many messages across several
        // requestAnimationFrame slices, and re-checking _historyPrimedPeers per
        // message would treat everything after the first message of a brand new
        // peer as "already primed" and notify for the rest of that same initial load.
        // Вторая часть потоковой выдачи (Android): первая уже «прогрела» собеседника, но это та же
        // загрузка — её старые строки не «новые сообщения» и уведомлений не дают. Оболочка ставит
        // метку прямо перед вызовом; читаем и гасим её здесь же.
        const continuation = !!(typeof window !== 'undefined' && window.__zaliHistoryContinuation);
        if (continuation) window.__zaliHistoryContinuation = false;
        // «Неполная» часть: за ней придёт остальное той же загрузки — замер её длительности
        // (settleHistoryRequest, окно истории) закроет последняя часть, а не эта.
        const partialPart = !!(typeof window !== 'undefined' && window.__zaliHistoryPartial);
        if (partialPart) window.__zaliHistoryPartial = false;
        const peersPrimedBeforeThisCall = continuation ? new Set() : new Set(this._historyPrimedPeers);
        // Свежесть — по собеседнику, а не по вызову.
        //
        // Раньше любой следующий loadHistory объявлял устаревшим весь недоразобранный
        // предыдущий. Но нативные шеллы присылают историю по одной переписке на вызов,
        // а догрузка после обрыва WS шлёт их пачкой: вызов для второго контакта обрывал
        // разбор первого, и до его новых сообщений (они в конце — история идёт по
        // возрастанию времени) дело не доходило никогда. Ни уведомления, ни счётчика.
        // Устаревает только то, что более новый вызов принёс для ТОГО ЖЕ собеседника.
        if (!this._historyLoadSeqByPeer) this._historyLoadSeqByPeer = new Map();
        const ownPeers = new Set();
        for (const msg of queue) {
            const peer = this.historyMessagePeer(msg);
            if (peer) ownPeers.add(peer);
        }
        ownPeers.forEach(peer => this._historyLoadSeqByPeer.set(peer, seq));
        const ownsPeer = peer => this._historyLoadSeqByPeer.get(peer) === seq;
        const isStale = () => (ownPeers.size
            ? !Array.from(ownPeers).some(ownsPeer)
            : seq !== this.historyLoadSeq);
        const processBatch = (startIndex = 0) => {
            if (isStale()) {
                this.trace(`loadHistory stale seq=${seq} current=${this.historyLoadSeq}`);
                // Хвост, который старый вызов не разобрал, новый вызов по тем же собеседникам
                // не пришлёт: шелл отдаёт только изменённое (дельта, historyPage). Отдаём хвост
                // новому вызову — повтор записи по id безвреден. Каждый вызов разбирает хотя бы
                // одно сообщение синхронно, так что цепочка переотдач кончается.
                const tail = queue.slice(startIndex);
                if (tail.length) this.loadHistory(tail);
                return;
            }
            const startedAt = performance.now();
            // Бюджет кадра нужен, пока на разбор кто-то смотрит. В скрытом документе
            // (свёрнутое окно, трей, фоновая вкладка) подтормаживать нечему, а кадров,
            // которых ждёт продолжение, там нет вовсе, — разбор идёт до конца сразу.
            const budgeted = !(typeof document !== 'undefined' && document.hidden);
            let index = startIndex;
            for (; index < queue.length; index += 1) {
                if (budgeted && (index - startIndex) >= 120) break;
                if (budgeted && (performance.now() - startedAt) >= 8) break;
                const msg = queue[index];
                const peer = this.historyMessagePeer(msg);
                if (!peer) continue;
                // Этого собеседника уже принёс более новый вызов — разбирает он.
                if (!ownsPeer(peer)) continue;
                try {
                    touchedPeers.add(peer);
                    const peerAlreadyPrimed = peersPrimedBeforeThisCall.has(peer);
                    this._historyPrimedPeers.add(peer);
                    this.ensureContact(peer, msg.timestamp);
                    this.initChat(peer);
                    const arr = this.S.chats[peer];
                    const normalizedAttachments = this.normalizeAttachments(msg.attachments);
                    const normalizedReactions = this.normalizeReactions(msg.reactions);
                    const msgId = String(msg.id || '').trim();
                    let gap = gapStats.get(peer);
                    if (!gap) {
                        gap = {
                            delivered: 0,
                            overlapped: false,
                            hadBefore: arr.some(m => m && m.status !== 'sending'),
                            known: new Set(arr.map(m => String(m?.id || '').trim()).filter(Boolean)),
                        };
                        gapStats.set(peer, gap);
                    }
                    gap.delivered += 1;
                    if (msgId && gap.known.has(msgId)) gap.overlapped = true;
                    // Удалено, пока страница истории была в пути (deleted_sync.js).
                    if (msgId && this.isTombstonedMessage?.(msgId)) continue;
                    const clientId = String(msg.clientId || msg.client_id || '').trim();
                    if (clientId && this.finalizePendingMessage(clientId, msgId, { render: false, timestamp: msg.timestamp, peerHint: peer })) {
                        this.dropPendingOutbox(clientId);
                        this.adoptAttachmentPayloads(arr, { msgId, clientId, attachments: normalizedAttachments });
                        // clientId есть у любого своего сообщения после загрузки истории, так что
                        // эта ветка — не только «эхо отправки». Правка и реакции, сделанные на
                        // другом устройстве, пока это было офлайн, приходят только сюда — без
                        // них устройства расходились навсегда (кэш сообщений хранил старое).
                        this.adoptEditedContent(arr, { msgId, text: msg.text, reply: msg.reply });
                        this.adoptHistoryReactions(arr, { msgId, reactions: msg.reactions, myReactions: msg.myReactions });
                        this.markMessageSeen(msg);
                        continue;
                    }
                    const incoming = {
                        ...msg,
                        attachments: normalizedAttachments,
                        reactions: normalizedReactions,
                        myReactions: this.normalizeMyReactions(msg.myReactions),
                        text: this.sanitizeDecryptionErrorText(msg.text),
                    };
                    const incomingKey = this.messageRenderKey(incoming);
                    const existingIndex = msgId
                        ? arr.findIndex(m => String(m.id || '').trim() === msgId)
                        : arr.findIndex(m => this.messageRenderKey(m) === incomingKey);
                    if (existingIndex >= 0) {
                        const prev = arr[existingIndex];
                        arr[existingIndex] = {
                            ...prev,
                            ...msg,
                            id: msgId || msg.id || prev.id || '',
                            attachments: normalizedAttachments.length
                                ? this.keepAttachmentPayloads(normalizedAttachments, prev.attachments)
                                : this.normalizeAttachments(prev.attachments),
                            // Пустой массив из истории — «реакций нет» (см. adoptHistoryReactions).
                            reactions: Array.isArray(msg.reactions) ? normalizedReactions : this.normalizeReactions(prev.reactions),
                            myReactions: this.normalizeMyReactions(Array.isArray(msg.myReactions) ? msg.myReactions : prev.myReactions),
                            text: this.mergeHistoryText(msg.text, prev.text),
                            status: 'sent'
                        };
                    } else {
                        arr.push({
                            ...msg,
                            id: msgId || msg.id || '',
                            attachments: normalizedAttachments,
                            reactions: normalizedReactions,
                            myReactions: this.normalizeMyReactions(msg.myReactions),
                            text: this.sanitizeDecryptionErrorText(msg.text),
                            status: 'sent'
                        });
                        // Catch-up sweeps (reconnect, background contact refresh) land here
                        // too, not just the live WS push — this is the root fix for
                        // notifications that used to silently vanish whenever a message
                        // arrived while the socket was down. Skip the peer's very first
                        // sync this session (peerAlreadyPrimed=false) so opening a chat
                        // with existing history doesn't replay it as a notification flood.
                        if (peerAlreadyPrimed && msg.kind !== 'call' && !this.isDmChatAttended(peer)) {
                            this.notifyBackgroundMessage({
                                sender: msg.sender,
                                text: this.sanitizeDecryptionErrorText(msg.text),
                                attachmentCount: normalizedAttachments.length,
                                peer,
                                messageId: msgId,
                                timestamp: msg.timestamp,
                                catchUp: true,
                            });
                        }
                    }
                    this.markMessageSeen(msg);
                } catch (err) {
                    this.historyRowFailed(err, msg, peer);
                }
            }
            if (index < queue.length) {
                this.scheduleHistorySlice(() => processBatch(index));
                return;
            }
            touchedPeers.forEach(peer => {
                const arr = this.S.chats[peer];
                if (Array.isArray(arr)) {
                    // Записи о звонках из истории — в одну карточку, без
                    // дубля-текста «Вызов отклонён» (collapseCallRecordRows сортирует сам).
                    if (!this.collapseCallRecordRows(arr)) {
                        arr.sort((a, b) => this.compareMessagesByTime(a, b));
                    }
                }
                // Чат перед глазами: всё, что догрузилось, человек видит — это прочитано.
                if (this.isDmChatAttended(peer)) this.markConversationRead(false, peer);
            });
            gapStats.forEach((stats, peer) => this.noteHistoryGap?.({ id: `dm:${peer}`, fields: { peer } }, stats));
            // macOS: строки из кеша оболочки приходят без байтов вложений — досыпаем.
            this.scheduleNativeAttachmentRestore?.();
            // Отложенно и только тронутые чаты. Синхронный полный проход здесь шёл на
            // каждый вызов — а шелл при запуске присылает историю по вызову на переписку
            // (15–17 подряд): каждый пересобирал весь кеш, а macOS ещё и получал его целиком
            // с байтами вложений (десятки МБ строкой через мост). Перестановку ключей
            // normalizeDmChatStore сохраняет сам, полным проходом.
            this.normalizeDmChatStore();
            this.scheduleSaveStoredMessageCache(undefined, [...touchedPeers].map(peer => ['chats', peer]));
            if (this.S.navMode !== 'servers') {
                const storedCurrent = this.loadStoredCurrentContact();
                const preferredPeer = (() => {
                    // Только сохранённый чат (его уже сбросило startupChatRestoreAllowed, если
                    // прошло больше 5 минут). Раньше без него открывался чат с исходящим в
                    // очереди или самый свежий — человека «бросало» в чужую переписку.
                    if (this.startupChatRestoreAllowed() && storedCurrent && (this.S.chats[storedCurrent] || []).length) return storedCurrent;
                    return null;
                })();

                if (!this.S.current && preferredPeer && preferredPeer !== this.S.current) {
                    this.switchChat(preferredPeer);
                }
            }
            const sidebarAfter = this.dmSidebarSignature();
            const activeMessagesAfter = this.activeMessagesSignature();
            const currentChanged = currentBefore !== this.S.current;
            const sidebarChanged = sidebarBefore !== sidebarAfter;
            const activeMessagesChanged = activeMessagesBefore !== activeMessagesAfter || currentChanged;
            if (activeMessagesChanged) {
                this.scheduleRenderMessages();
            }
            if (sidebarChanged) {
                this.renderContacts();
            }
            this.scheduleFlushPendingOutbox(300);
            const historyMs = this.perfMeasure?.('history_dm', historyStartedAt, { slowMs: 1500, details: `count=${queue.length}` }) ?? 0;
            this.trace(`loadHistory done current=${this.S.current || 'none'} chats=${Object.keys(this.S.chats).length} ms=${historyMs}`);
            // Пустая дельта (ничего не изменилось) тоже ответ: замер — по открытому чату.
            const settled = touchedPeers.size ? [...touchedPeers].map(peer => `dm:${peer}`) : [`dm:${this.S.current || ''}`];
            if (!partialPart) settled.forEach(key => this.settleHistoryRequest(key));
        };
        processBatch(0);
    }

    // Флага загрузки больше нет: он стартовал как true, а Android его не сбрасывал — пустой чат на
    // телефоне навсегда оставался скелетоном. macOS и Windows зовут это после входа: перерисовать.
    setLoading() {
        this.scheduleRenderMessages();
    }

    // Нативная оболочка сообщает о сокете только переходами (`set_connection_status`), без
    // повтора и без опроса, а `loader.bus.send` до готовности страницы молча ничего не
    // делает. Переход «подключено», пришедший, пока страница грузилась (запуск свёрнутым в
    // трей, перезагрузка WebView), терялся навсегда: «Переподключение…» висело при живом
    // соединении, а точек «в сети» у контактов не было — `S.wsOn` решает и то и другое.
    // Любой кадр, дошедший от оболочки по её сокету, — доказательство, что сокет жив.
    noteNativeFrame() {
        if (this.S.wsOn === true) return;
        if (!this.hasNativeBridge?.() || !this.S.session?.token) return;
        this.trace?.(`native frame while wsOn=${String(this.S.wsOn)} — статус исправлен на «подключено»`);
        this.setConnectionStatus(true);
    }

    // Браузерный сокет (voice_transport.js) ведёт индикатор только там, где нет оболочки.
    // В Android-оболочке сообщения идут по её собственному сокету, а этот — запасной канал
    // сигналинга звонков в WebView: он рвётся при уходе в фон чаще и раньше, и его обрыв
    // гасил индикатор и точки у контактов при живом основном соединении.
    setBrowserSocketStatus(connected) {
        if (this.hasNativeBridge?.()) return;
        this.setConnectionStatus(connected);
    }

    // Заметная подпись о связи (полоса на телефоне `body.ws-offline`, кольцо на аватарке) не показывает
    // обрыв сразу. Сокет переподключается сам, и большинство обрывов секундные: смена сети,
    // сон, серия «receive failure» подряд (журнал macOS: четыре обрыва за 8 с, сокет поднялся).
    // Раньше каждый такой обрыв показывал «Переподключение…», хотя связь не терялась. Обрыв
    // показываем, только если сокет не поднялся за окно. Подключение — сразу. Таймер не
    // перезапускается серией обрывов: иначе частые флапы не показали бы настоящий обрыв вовсе.
    // S.wsOn здесь не задерживается: от него зависят отправка, присутствие и догонялка.
    paintConnectionNotice(connected) {
        if (connected) {
            if (this._wsNoticeTimer) clearTimeout(this._wsNoticeTimer);
            this._wsNoticeTimer = null;
            this.applyConnectionNotice(true);
            return;
        }
        if (this._wsNoticeOffline || this._wsNoticeTimer) return;
        this._wsNoticeTimer = setTimeout(() => {
            this._wsNoticeTimer = null;
            if (this.S.wsOn) return;
            this.applyConnectionNotice(false);
            // Сокет не поднимается дольше окна — возможно, токен мёртв (401 на /ws). Проверяем сессию
            // принудительно: продлить или, если сервер отказал, вернуть на экран входа.
            void this.ensureSessionTokenFresh('socket-down', { force: true });
        }, ZALI_WS_NOTICE_GRACE_MS);
    }

    applyConnectionNotice(connected) {
        this._wsNoticeOffline = !connected;
        // Body-level flag so the mobile shell can surface a slim reconnect strip.
        // Only marks "not connected" once a first status has arrived, so the strip
        // doesn't flash on boot. На десктопе обрыв виден кольцом на своей аватарке
        // (updateMeStatusDot), подробности — по клику на «ZaliMessenger» в заголовке.
        document.body?.classList.toggle('ws-offline', !connected);
    }

    // Нет живого сокета (обрыв, перезапуск приложения, ещё не подключились) — то, что
    // приходит по нему в реальном времени, устарело: кто в голосовых каналах, идущий звонок.
    // Это норма на пару секунд, но выглядело как ни в чём не бывало, — поэтому `net-stale`
    // на body приглушает эти элементы (CSS: «Нет связи»). Без сессии (гость, вход) сокета нет
    // по определению — приглушать нечего. Короткие обрывы CSS пропускает задержкой.
    syncNetStale() {
        const stale = !!this.S.session?.token && this.S.wsOn !== true;
        if (document.body && document.body.classList.contains('net-stale') !== stale) {
            document.body.classList.toggle('net-stale', stale);
        }
    }

    setConnectionStatus(connected) {
        const wasOn = !!this.S.wsOn;
        this.S.wsOn = !!connected;
        this.syncNetStale();
        this.paintConnectionNotice(!!connected);
        // Точка статуса на своей аватарке в сайдбаре (device_activity.js).
        this.updateMeStatusDot();
        this.refreshConnectionInfo?.();
        if (connected && !wasOn) void this.refreshMeDeviceActivity();
        // Точки «в сети» у собеседников (presence.js).
        if (connected !== wasOn) this.onPresenceConnectionChange(!!connected);
        // Частота страховочного опроса зависит от того, жив ли сокет
        // (scheduleConversationSyncPolling) — пересчитать при смене состояния.
        if (wasOn !== !!connected && this.messageSyncTimer) this.scheduleConversationSyncPolling();
        // Частые обрывы — повод для автоматического отчёта (diagnostic_reports.js).
        if (wasOn && !connected) this.noteRealtimeDrop();
        this.addLogEntry({ type: connected ? 'SUCCESS' : 'WARN', msg: connected ? 'WebSocket соединение установлено' : 'WebSocket соединение разорвано', ts: new Date().toLocaleTimeString() });
        if (connected) {
            // Connection (re)established — drain the outbox immediately instead of
            // waiting out each message's retry backoff (which grows up to 30s). This
            // was the cause of the long send delay after an account switch / blip.
            this.kickPendingOutboxNow('reconnect');
            // Релиз мог выйти, пока сокет был оборван, — событие `app_release` второй раз
            // не придёт (и после рестарта сервера тоже).
            this.checkForAppUpdateOnReconnect?.();
            // У нового соединения сервер не знает, во что мы играем (game_activity.js).
            this.onGameActivityConnected?.();
            // Don't wait out the keepalive tick to get back into the voice room: if
            // the blip outlasted the server's 12 s eviction window we are already out
            // of it, and every second here is a second of one-sided silence.
            if (!wasOn) this.sendVoiceRoomPresence();
            // The server only PUSHES messages in real time; anything that arrived
            // while we were offline is never re-sent. So on (re)connect we must pull
            // the active conversation to catch up — otherwise a message sent while the
            // recipient was disconnected is confirmed on the sender but never shows
            // here. Debounced so WS flapping collapses into a single refresh.
            if (!wasOn || !this._reconnectCaughtUp) {
                this._reconnectCaughtUp = true;
                if (this._reconnectRefreshTimer) clearTimeout(this._reconnectRefreshTimer);
                this._reconnectRefreshTimer = setTimeout(() => {
                    this._reconnectRefreshTimer = null;
                    void this.syncActiveConversation({ force: true, catchUp: true });
                    // Only the ACTIVE conversation was ever caught up above — a message
                    // sent to any OTHER contact while we were offline had nothing pulling
                    // it in: no WS push (we were offline when it fired) and no history
                    // refresh (only the open chat gets one). It sat on the server
                    // forever, invisible, until the user happened to click that exact
                    // contact — which also explains "contact doesn't appear when someone
                    // writes to you first" for a brand-new sender. Confirmed live
                    // 2026-07-04: a message server-confirmed as delivered to test1 never
                    // reached test3 across a reconnect because test3's client never had
                    // that DM open. Catch up every other known contact too, same as the
                    // active one; loadHistory() is peer-generic (ensureContact + merge
                    // into S.chats[peer]) so this is safe for any contact, not just the
                    // open one.
                    // Throttle the full-sweep catch-ups: each walks every contact and
                    // every channel of every server with sequential history refreshes.
                    // On a flaky link that flaps repeatedly, running the whole sweep on
                    // every reconnect saturates the connection pool ("чат не грузит").
                    // At most once per window is enough to catch up missed history.
                    //
                    // Same class of bug for server channels: deliver_server_message only
                    // pushes to currently connected viewers via WS — a channel message posted
                    // while this client was offline has nothing pulling it in afterwards.
                    //
                    // Обрыв внутри окна раньше просто пропускал полный проход — и всё, что
                    // пришло за ВТОРОЙ обрыв в другие переписки, лежало до следующего обрыва
                    // через 20+ с или до клика по контакту. Теперь проход откладывается на
                    // конец окна (один на окно), а не выбрасывается.
                    this.runReconnectCatchUpSweep();
                }, 500);
            }
        } else {
            this._reconnectCaughtUp = false;
        }
    }

    runReconnectCatchUpSweep() {
        const CATCH_UP_WINDOW_MS = 20000;
        const since = Date.now() - (this._lastReconnectCatchUpAt || 0);
        if (since >= CATCH_UP_WINDOW_MS) {
            if (this._deferredCatchUpTimer) clearTimeout(this._deferredCatchUpTimer);
            this._deferredCatchUpTimer = null;
            this._lastReconnectCatchUpAt = Date.now();
            void this.catchUpBackgroundContactsAfterReconnect();
            void this.catchUpBackgroundChannelsAfterReconnect();
            return;
        }
        if (this._deferredCatchUpTimer) return;
        this.trace(`reconnect catch-up deferred in=${CATCH_UP_WINDOW_MS - since}ms`);
        this._deferredCatchUpTimer = setTimeout(() => {
            this._deferredCatchUpTimer = null;
            // Сокет снова лёг — проход сделает следующее подключение.
            if (!this.S.wsOn || !this.S.session?.token) return;
            this.runReconnectCatchUpSweep();
        }, CATCH_UP_WINDOW_MS - since + 50);
    }

    async catchUpBackgroundContactsAfterReconnect() {
        if (!this.S.session?.token) return;
        // this.S.contacts may still be empty here: bootstrapSession's own loadContacts()
        // is an independent async call racing against this reconnect timer, and on a
        // fresh launch/reconnect right after login it hadn't necessarily resolved yet —
        // an empty list made this whole catch-up silently iterate zero peers. Refresh
        // it ourselves first so the contact list is authoritative regardless of timing.
        // Загрузку, начатую стартом меньше 15 с назад, переиспользуем (дожидаемся её),
        // а не повторяем: на старте это был второй GET /api/contacts через ~0,5 с.
        await this.loadContactsUnlessFresh(15000);
        const activePeer = String(this.S.current || '').trim();
        const peers = (this.S.contacts || []).filter(peer => peer && peer !== activePeer);
        for (const peer of peers) {
            try {
                const key = await this.resolveConversationCryptoKey({ peer, reason: 'reconnectCatchUp' });
                // Browser/PWA has no native shell to service REFRESH_HISTORY, so this
                // whole catch-up used to be gated off for it: after a WS drop, chats
                // other than the open one never re-synced, leaving their sidebar preview
                // and unread badge stuck on pre-disconnect state until you clicked in.
                if (this.nativeSupports('sendMessage')) {
                    this.postNativeMessage({ type: NativeMessageTypes.REFRESH_HISTORY, key, peer, catchUp: true });
                } else {
                    await this.loadBrowserDmHistory(peer, key);
                }
            } catch (e) {
                this.trace(`catchUpBackgroundContactsAfterReconnect failed peer=${peer} error=${e?.message || e}`);
            }
        }
    }

    async catchUpBackgroundChannelsAfterReconnect() {
        if (!this.S.session?.token) return;
        // Same staleness-on-launch race as loadContacts() above: refresh the server
        // list ourselves rather than trusting whatever bootstrapSession's independent
        // loadServers() call has resolved by now. Свежую (<15 с) загрузку — дождаться.
        await this.loadServersUnlessFresh(15000);
        const activeServer = String(this.S.activeServer || '').trim();
        const activeChannel = String(this.S.activeChannel || '').trim();
        for (const server of this.S.servers || []) {
            const sid = String(server?.id || '').trim();
            if (!sid) continue;
            for (const channel of server.channels || []) {
                const cid = String(channel?.id || '').trim();
                if (!cid || this.isVoiceChannel(channel)) continue;
                if (sid === activeServer && cid === activeChannel) continue;
                try {
                    await this.loadServerMessages(sid, cid, { silent: true, catchUp: true });
                } catch (e) {
                    this.trace(`catchUpBackgroundChannelsAfterReconnect failed server=${sid} channel=${cid} error=${e?.message || e}`);
                }
            }
        }
    }

    kickPendingOutboxNow(reason = 'manual') {
        const pending = this.loadPendingOutbox();
        if (!pending.length) return;
        const now = Date.now();
        let changed = false;
        for (const item of pending) {
            if (!item || typeof item !== 'object') continue;
            // Any in-flight request was tied to the old connection and is now dead;
            // clear it and the backoff so the item is sent right away. The server
            // deduplicates by client_id, so an accidental resend is harmless.
            if (item.inFlight || Number(item.nextRetryAt || 0) > now) {
                item.inFlight = false;
                item.nextRetryAt = 0;
                changed = true;
            }
        }
        if (changed) this.savePendingOutbox(pending);
        this.trace(`kickPendingOutboxNow reason=${reason} count=${pending.length}`);
        this.scheduleFlushPendingOutbox(50);
    }

    onSendSuccess(payload) {
        if (payload && typeof payload === 'object') {
            this.trace(`onSendSuccess clientId=${String(payload.clientId || '').trim()} messageId=${String(payload.messageId || '').trim()}`);
            this.finalizePendingMessage(payload.clientId, payload.messageId);
            this.dropPendingOutbox(payload.clientId);
        } else {
            this.trace(`onSendSuccess payload=${String(payload || '').trim()}`);
            this.markMessageStatus(payload, 'sent');
            this.dropPendingOutbox(payload);
        }
        this.addLogEntry({ type: 'SUCCESS', msg: 'Сообщение подтверждено сервером', ts: new Date().toLocaleTimeString() });
    }

    /**
     * Ход отправки архива на сервер (оболочка шлёт по мере выгрузки): кольцо на иконках файлов
     * пузыря и процент в подписи «Отправляется…». Меняем DOM напрямую — перерисовывать весь
     * список на каждый кусок незачем.
     */
    onSendProgress(payload) {
        const clientId = String(payload?.clientId || '').trim();
        const total = Number(payload?.total) || 0;
        const sent = Number(payload?.sent) || 0;
        if (!clientId || total <= 0) return;
        const ratio = Math.max(0, Math.min(1, sent / total));
        const found = this.findMessageById(clientId);
        if (!found?.msg || found.msg.status !== 'sending') return;
        found.msg.uploadProgress = ratio;
        const row = document.querySelector(`#msgs [data-message-id="${CSS.escape(clientId)}"]`);
        if (!row) return;
        this.setFileIconProgress(row, ratio);
        const label = row.querySelector('.msg-state.is-pending');
        if (label) label.firstChild && (label.firstChild.textContent = `Отправляется… ${Math.round(ratio * 100)}%`);
    }

    onSendError(payload) {
        const clientId = String(payload?.clientId || payload || '').trim();
        const statusCode = Number(payload?.statusCode || 0);
        const responseBody = String(payload?.responseBody || '').trim();
        const permanentError = statusCode >= 400 && statusCode < 500;
        this.trace(`onSendError clientId=${clientId} status=${statusCode || 'n/a'} body=${responseBody.slice(0, 120)}`);
        if (clientId) {
            if (permanentError) {
                this.markMessageStatus(clientId, 'error');
                this.dropPendingOutbox(clientId);
            } else {
                this.markMessageStatus(clientId, 'sending');
                this.updatePendingOutboxItem(clientId, {
                    inFlight: false,
                    nextRetryAt: Date.now() + 2000,
                });
                this.scheduleFlushPendingOutbox(2000);
            }
        } else if (!permanentError) {
            this.scheduleFlushPendingOutbox(2000);
        }
        const networkError = !statusCode || statusCode <= 0;
        this.addLogEntry({
            type: permanentError ? 'ERROR' : 'WARN',
            msg: permanentError
                ? 'Сообщение отклонено сервером без ретрая'
                : (networkError
                    ? 'Сбой сети при отправке, повтор автоматически'
                    : 'Сервер временно недоступен, повтор отправки'),
            ts: new Date().toLocaleTimeString()
        });
    }

    onReactionUpdated(payload) {
        if (!payload || typeof payload !== 'object') return;
        const messageId = String(payload.messageId || payload.message_id || '').trim();
        if (!messageId) return;

        const normalizedReactions = this.normalizeReactions(payload.reactions);
        const normalizedMyReactions = this.normalizeMyReactions(payload.myReactions || payload.my_reactions);
        let updated = false;

        const applyToList = (list) => {
            if (!Array.isArray(list)) return;
            for (const msg of list) {
                if (!msg || typeof msg !== 'object') continue;
                const sameId = String(msg.id || '').trim() === messageId;
                const sameClientId = String(msg.clientId || '').trim() === messageId;
                if (!sameId && !sameClientId) continue;
                msg.reactions = normalizedReactions;
                msg.myReactions = normalizedMyReactions;
                updated = true;
            }
        };

        for (const msgs of Object.values(this.S.chats || {})) {
            applyToList(msgs);
        }
        for (const msgs of Object.values(this.S.serverChats || {})) {
            applyToList(msgs);
        }

        if (updated) {
            this.scheduleSaveStoredMessageCache();
            const currentServerKey = this.currentServerChatKey();
            const currentPeer = String(this.S.current || '').trim();
            const payloadServerKey = String(payload.serverId || payload.server_id || '').trim() && String(payload.channelId || payload.channel_id || '').trim()
                ? `${String(payload.serverId || payload.server_id).trim()}:${String(payload.channelId || payload.channel_id).trim()}`
                : '';
            const shouldRender = payloadServerKey
                ? payloadServerKey === currentServerKey
                : currentPeer && (
                    currentPeer === String(payload.sender || '').trim() ||
                    currentPeer === String(payload.receiver || '').trim()
                );
            if (shouldRender) {
                this.scheduleRenderMessages();
            }
            return;
        }

        const serverId = String(payload.serverId || payload.server_id || '').trim();
        const channelId = String(payload.channelId || payload.channel_id || '').trim();
        const peer = String(payload.sender || payload.receiver || '').trim();
        if (serverId && channelId) {
            this.scheduleConversationRefresh({
                serverId,
                channelId,
                reason: 'reaction-miss',
                delayMs: 150,
            });
        } else if (peer) {
            this.scheduleConversationRefresh({
                peer,
                reason: 'reaction-miss',
                delayMs: 150,
            });
        }
    }

    // Whether the current user is allowed to delete `msg` — mirrors the
    // server's can_delete_message (server/src/messages.rs): always the
    // author, plus anyone with manage rights on the server a channel message
    // belongs to. The server is the actual authority (this only gates
    // whether the UI offers the button); a wrong "yes" here just means the
    // request 403s.
    canDeleteMessage(msg) {
        if (!msg) return false;
        if (String(msg.sender || '').trim() === this.myName()) return true;
        const serverId = String(msg.serverId || msg.server_id || '').trim();
        if (!serverId) return false;
        const server = (this.S.servers || []).find(s => s.id === serverId) || this.currentServer();
        return this.canManageServer(server);
    }

    // Removes a message from whichever bucket (DM or server chat) holds it and
    // re-renders only if that conversation is the one currently on screen.
    // Shared by the local "I just deleted this" path (deleteMessage) and the
    // message_deleted broadcast arriving for the peer/another device.
    removeMessageFromState(messageId) {
        const id = String(messageId || '').trim();
        if (!id) return false;
        // До поиска: кадр удаления мог обогнать страницу истории с этим сообщением
        // (deleted_sync.js) — тогда её разбор не должен вернуть его обратно.
        this.rememberTombstone?.(id);
        const found = this.findMessageById(id);
        if (!found) return false;
        const list = found.serverKey ? this.S.serverChats[found.serverKey] : this.S.chats[found.peer];
        if (!Array.isArray(list)) return false;
        list.splice(found.index, 1);
        if (this.S.spaceThread?.postId === String(found.msg.id || '')) this.S.spaceThread.post = null;
        this.scheduleSaveStoredMessageCache(undefined, found.serverKey ? [['serverChats', found.serverKey]] : [['chats', found.peer]]);
        this.hideReactionMenu();
        const shouldRender = found.serverKey
            ? found.serverKey === this.currentServerChatKey()
            : found.peer === this.S.current;
        if (shouldRender || this.spaceFeedShowsCommentsOf?.(found.serverKey)) {
            this.scheduleRenderMessages();
        }
        // Удалили последнее сообщение — превью и порядок строк в списке чатов меняются.
        if (found.serverKey) this.renderContacts();
        return true;
    }

    onMessageDeleted(payload) {
        if (!payload || typeof payload !== 'object') return;
        const messageId = String(payload.messageId || payload.message_id || '').trim();
        if (!messageId) return;
        this.removeMessageFromState(messageId);
    }
});
