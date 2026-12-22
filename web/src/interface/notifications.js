// --- ZaliInterface: Мьюты, звуки, уведомления, бейдж непрочитанного. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    handleAvatarUpdated({ username, deleted = false } = {}) {
        const name = String(username || '').trim();
        if (!name) return;

        if (deleted) {
            this.saveStoredAvatar(name, null);
            // saveStoredAvatar() правит только память — в отличие от
            // clearStoredAvatar() она не трогает диск. Без этой строки снятая
            // аватарка оставалась в постоянном кеше, и следующий запуск
            // поднимал её обратно прогревом: renderAvatarHTML находил значение,
            // ensureAvatarLoaded() не вызывался, и удалённая картинка висела
            // бы бессрочно — перепроверять её было бы просто некому.
            void this.cacheDelete('avatar', this.avatarCacheKey(name));
        } else {
            this.clearStoredAvatar(name);
            this.ensureAvatarLoaded(name, { force: true });
        }

        this.scheduleAvatarRefresh();
    }

    // Single source of truth for "is this conversation currently on screen". The
    // notification-suppression, render, and unread-clear paths must all agree on this;
    // spelling it out inline at each site is how they drifted apart before.
    isServerChatVisible(key) {
        return this.S.navMode === 'servers' && (this.currentServerChatKey() === key || !!this.spaceDiscussionShowsPosts?.(key));
    }

    isDmChatVisible(peer) {
        if (!peer || peer !== this.S.current) return false;
        if (this.S.navMode === 'servers') return false;
        // The Hub and Settings screens are full-view overlays, not a navMode — so a DM
        // that is "selected" is still completely off-screen while either is open. Only
        // the servers view was excluded here, which meant an incoming message for the
        // selected peer produced no notification AND no unread increment for as long as
        // the user sat on the Hub. Same class of bug as the servers-view fix above it.
        if (document.getElementById('viewHub')?.classList.contains('active')) return false;
        if (document.getElementById('viewSettings')?.classList.contains('active')) return false;
        return true;
    }

    // «Пользователь сейчас смотрит в приложение», а не только «чат выбран».
    //
    // isDmChatVisible/isServerChatVisible отвечают на вопрос вёрстки — какая
    // переписка нарисована в окне, — и для отрисовки и сброса счётчика это верный
    // вопрос. Для уведомления нет: свёрнутое окно, окно в трее и окно под другим
    // приложением продолжают «показывать» выбранный чат. Самый частый сценарий
    // мессенджера — переписывались, ушли в другое приложение, собеседник ответил —
    // давал ровно ноль: ни уведомления, ни звука, ни счётчика непрочитанного.
    //
    // Правило одно: приложение не в фокусе — уведомление и звук, даже если нужный
    // чат открыт.
    //
    // Нативный шелл сообщает фокус сам (`window.__zaliNativeAppFocus`, см.
    // onNativeAppFocusChange): документ внутри WKWebView не всегда узнаёт, что
    // приложение ушло на задний план, а Android WebView без onPause остаётся
    // «видимым» и в фоне. Без сигнала шелла — видимость документа и hasFocus().
    //
    // hasFocus() не спрашиваем только на сенсорном устройстве: на телефоне
    // приложение на экране и есть приложение в руках, а фокус вида у WebView
    // зависит от того, куда последним ушло касание. Раньше здесь стояла мобильная
    // РАСКЛАДКА — и узкое окно на компьютере считалось «смотрят» при любом фокусе.
    isAppAttended() {
        if (typeof document === 'undefined') return true;
        if (document.visibilityState === 'hidden') return false;
        const nativeFocus = typeof window !== 'undefined' ? window.__zaliNativeAppFocus : undefined;
        if (typeof nativeFocus === 'boolean') return nativeFocus;
        if (this.isHandheldDevice()) return true;
        return typeof document.hasFocus !== 'function' || document.hasFocus();
    }

    /** Телефон свёрнут или экран погас: опросы и отрисовка только жгут батарею. Одного
     *  `document.hidden` мало — вебвью без onPause «видим» всегда, а процесс в фоне живёт,
     *  пока человек делится геопозицией или идёт звонок. */
    isPhoneInBackground() {
        return this.isHandheldDevice() && !this.isAppAttended();
    }

    isHandheldDevice() {
        if (this.nativeBridge?.()?.transport === 'android') return true;
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
        return window.matchMedia('(pointer: coarse)').matches && !window.matchMedia('(any-pointer: fine)').matches;
    }

    // Шелл сменил window.__zaliNativeAppFocus: вернувшись, снять счётчик открытого
    // чата; сервер узнаёт о смене из client_presence (браузер) или от самого шелла.
    onNativeAppFocusChange() {
        this.clearAttendedConversationUnread();
        this.noteMeActivity?.(); // точка статуса на своей аватарке (device_activity.js)
        // Вернулись из системных настроек или окна «выбрать ещё» — доступ к фото мог
        // измениться (media_sheet.js).
        if (this.isAppAttended()) this.refreshMediaSheet?.();
        // Пока телефон был в фоне, опросы стояли и карта не рисовалась — догоняем.
        if (this.isAppAttended() && this.isHandheldDevice()) {
            this.renderGeoView?.();
            void this.refreshPresence?.();
            void this.refreshMeDeviceActivity?.();
        }
        this.reportClientPresence?.();
        // Вернулись в приложение — сокет сигналинга звонков в вебвью мог умереть, пока оно
        // было в фоне. `visibilitychange` на Android не приходит (WebView без onPause
        // «видим» всегда), так что без этого мёртвый сокет находил только сторож через
        // 25–40 с, а звонок, пришедший в это окно, терялся: сервер не шлёт пуш на
        // устройство, которое смотрит в приложение (push.rs::push_suppressed_for).
        if (this.isAppAttended()) this.kickBrowserVoiceSocket?.('native-focus');
        // Телефон: открыли приложение по пушу — сообщение, о котором он сказал, могло не прийти
        // по сокету (мёртвый путь, бэкофф). Не ждём реконнекта (проба сокета + 500 мс на
        // догрузку — секунды, пока уведомление уже в руках): открытый чат обновляем сразу по
        // HTTP. Не чаще раза в 3 с — шторка уведомлений и системные диалоги дёргают фокус.
        if (this.isAppAttended() && this.nativeBridge?.()?.transport === 'android') {
            const now = Date.now();
            if (now - (this._focusSyncAt || 0) > 3000) {
                this._focusSyncAt = now;
                void this.syncActiveConversation({ force: true });
            }
        }
        // Открытый чат перед глазами глушит уведомления на всех устройствах
        // (device_activity.js) — ушедшее с экрана окно обязано снять это сразу.
        this.reportConversationView?.();
        // Рингтон звонка на Android зависит от фокуса (renderVoicePanel): в фоне звонит
        // уведомление-звонок, на экране — само приложение.
        if (this.hasRingingIncomingInvite?.()) this.renderVoicePanel?.();
    }

    // Входящее не требует уведомления, только если его чат на экране И пользователь
    // на экран смотрит. Отрисовку этим не гейтить — она обязана идти и в фоне.
    //
    // Телефон: выбранный чат остаётся «текущим» и тогда, когда на экране СПИСОК чатов, а сам чат
    // целиком за краем (isMobileChatOffscreen). Для вёрстки он «виден» (isDmChatVisible), но
    // человек его не читает: раньше сообщение в последний открытый чат не давало ни счётчика, ни
    // уведомления, сдвигало отметку «прочитано» и сообщало серверу `client_view` — а тот глушил пуши
    // о нём на всех устройствах. Со стороны списка всё выглядело как «все сообщения уже прочитаны».
    isConversationOnScreen() {
        return !this.isMobileChatOffscreen?.();
    }

    isServerChatAttended(key) {
        return this.isServerChatVisible(key) && this.isAppAttended() && this.isConversationOnScreen();
    }

    isDmChatAttended(peer) {
        return this.isDmChatVisible(peer) && this.isAppAttended() && this.isConversationOnScreen();
    }

    // Пара к isAppAttended. Сообщение, пришедшее в открытый чат, пока окно было в
    // фоне, копит счётчик (notifyBackgroundMessage). Когда пользователь вернулся,
    // этот чат снова у него перед глазами — счётчик снимается так же, как его
    // снимают switchChat / setActiveChannel / setNavMode при выборе чата.
    clearAttendedConversationUnread() {
        if (!this.isAppAttended() || !this.isConversationOnScreen()) return;
        if (this.S.navMode === 'servers') {
            const attendedKey = this.currentServerChatKey();
            if (attendedKey && this.isServerChatVisible(attendedKey)) this.markConversationRead(true, attendedKey);
        } else if (this.S.current && this.isDmChatVisible(this.S.current)) {
            this.markConversationRead(false, this.S.current);
        }
        let changed = false;
        if (this.S.navMode === 'servers') {
            const key = this.currentServerChatKey();
            if (key && this.isServerChatVisible(key) && Number(this.S.channelUnread?.[key] || 0) > 0) {
                changed = this.clearChannelUnread(key);
            }
        } else {
            const peer = this.S.current;
            if (peer && this.isDmChatVisible(peer) && Number(this.S.unread?.[peer] || 0) > 0) {
                this.S.unread[peer] = 0;
                changed = true;
            }
        }
        if (!changed) return;
        this.syncTaskbarBadge();
        this.renderContacts();
        if (this.S.navMode === 'servers') this.renderServerInterface();
    }

    isPeerMuted(peer) {
        return !!(this.S.mutedChats || {})[String(peer || '').trim()];
    }

    isChannelMuted(serverId, channelId) {
        const sid = String(serverId || '').trim();
        const cid = String(channelId || '').trim();
        if (!sid || !cid) return false;
        return !!(this.S.mutedChats || {})[`${sid}:${cid}`];
    }

    toggleMutePeer(peer) {
        const key = String(peer || '').trim();
        if (!key) return;
        this.S.mutedChats = this.S.mutedChats || {};
        if (this.S.mutedChats[key]) {
            delete this.S.mutedChats[key];
        } else {
            this.S.mutedChats[key] = true;
        }
        this.saveStoredMutedChats();
        this.renderContacts();
    }

    isPeerPinned(peer) {
        return !!this.pinnedChats()[String(peer || '').trim()];
    }

    // Закреплённый диалог всегда стоит над остальными (renderContacts);
    // последний закреплённый — первым, как в привычных мессенджерах.
    togglePinPeer(peer) {
        const key = String(peer || '').trim();
        if (!key) return;
        const pinned = this.pinnedChats();
        if (pinned[key]) delete pinned[key];
        // Строго больше любого прежнего: два закрепления в одну миллисекунду
        // (или со сбитыми часами) не должны давать ничью в порядке.
        else pinned[key] = Math.max(Date.now(), ...Object.values(pinned).map(v => v + 1));
        this.saveStoredPinnedChats();
        this.renderContacts();
    }

    ensureContactRelationCache() {
        if (!this._contactRelationCache) this._contactRelationCache = new Map();
        return this._contactRelationCache;
    }

    // Единая точка правды о «подписан/друг» для контакта — читают и пишут её
    // контекстное меню, и профиль (refreshProfile), и прямые действия из меню
    // (followUserDirect и т.д.). Без неё каждое открытие меню начинало с нуля
    // и всегда показывало нейтральную подпись до ответа сети, даже для
    // контакта, чей профиль только что смотрели.
    getCachedContactRelation(name) {
        const key = String(name || '').trim().toLowerCase();
        if (!key) return null;
        return this.ensureContactRelationCache().get(key) || null;
    }

    rememberContactRelation(name, data) {
        const key = String(name || '').trim().toLowerCase();
        if (!key) return;
        this.ensureContactRelationCache().set(key, {
            isFollowing: !!data?.isFollowing,
            isFriend: !!data?.isFriend,
            friendRequest: data?.friendRequest || null,
        });
    }

    contactFollowLabel(relation) {
        return relation?.isFollowing ? 'Не отслеживать' : 'Отслеживать';
    }

    contactFollowIcon(relation) {
        return relation?.isFollowing ? 'eye-off' : 'eye';
    }

    contactFriendLabel(relation) {
        if (relation?.isFriend) return 'Вы друзья';
        if (relation?.friendRequest?.direction === 'outgoing') return 'Заявка отправлена';
        if (relation?.friendRequest?.direction === 'incoming') return 'Принять заявку в друзья';
        return 'Попроситься в друзья';
    }

    // Пишет relation в уже открытое меню, но трогает DOM только там, где
    // значение реально другое — иначе повторное совпадение с кешем само
    // стало бы лишней перерисовкой и тем же перемигом, который чинится.
    applyContactRelationToMenu(menu, relation) {
        if (!menu) return;
        const followLabel = menu.querySelector('#contactFollowLabel');
        const wantFollowLabel = this.contactFollowLabel(relation);
        if (followLabel && followLabel.textContent !== wantFollowLabel) followLabel.textContent = wantFollowLabel;
        const followBtn = menu.querySelector('[data-action="follow"]');
        const wantIcon = this.contactFollowIcon(relation);
        if (followBtn && followBtn.dataset.icon !== wantIcon) {
            const followIcon = followBtn.querySelector('.ui-icon');
            if (followIcon) followIcon.outerHTML = this.uiIcon(wantIcon);
            followBtn.dataset.icon = wantIcon;
        }
        const friendLabel = menu.querySelector('#contactFriendLabel');
        const wantFriendLabel = this.contactFriendLabel(relation);
        if (friendLabel && friendLabel.textContent !== wantFriendLabel) friendLabel.textContent = wantFriendLabel;
        menu.dataset.following = relation?.isFollowing ? '1' : '0';
        menu.dataset.friend = relation?.isFriend ? '1' : '0';
        if (relation?.friendRequest?.direction === 'incoming' && relation.friendRequest.id) {
            menu.querySelector('[data-action="friend"]')?.setAttribute('data-request-id', relation.friendRequest.id);
        }
    }

    closeContactContextMenu() {
        const existing = document.getElementById('contactContextMenu');
        if (existing) existing.remove();
        if (this._contactContextMenuOutsideHandler) {
            document.removeEventListener('click', this._contactContextMenuOutsideHandler);
            document.removeEventListener('contextmenu', this._contactContextMenuOutsideHandler);
            this._contactContextMenuOutsideHandler = null;
        }
        if (this._contactContextMenuKeyHandler) {
            document.removeEventListener('keydown', this._contactContextMenuKeyHandler, true);
            this._contactContextMenuKeyHandler = null;
        }
    }

    // ПКМ по чужой демонстрации экрана: громкость ЕЁ звука (отдельно от голоса
    // этого человека) и быстрое выключение. Меню и закрытие — те же, что у
    // контекстного меню контакта (один #contactContextMenu на экране).
    openScreenContextMenu(peer, x, y) {
        this.closeContactContextMenu();
        const name = String(peer || '').trim();
        if (!name) return;
        const hasAudio = this.remoteScreenHasAudio(name);
        const percent = this.getScreenVolumePercent(name);
        const muted = !!this.voice.screenMuted?.has(name);
        const menu = document.createElement('div');
        menu.id = 'contactContextMenu';
        menu.className = 'peer-context-menu';
        menu.setAttribute('role', 'menu');
        menu.tabIndex = -1;
        menu.innerHTML = hasAudio ? `
            <div class="peer-context-menu-volume-head" style="padding:8px 12px 0"><span>Экран: ${this.esc(name)}</span></div>
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="mute">
                ${this.voiceIcon(muted ? 'headphones' : 'headphones-off')}<span>${muted ? 'Включить звук экрана' : 'Выключить звук экрана'}</span>
            </button>
            <div class="peer-context-menu-volume">
                <div class="peer-context-menu-volume-head"><span>Громкость</span><strong id="screenVolumeValue">${percent}%</strong></div>
                <input type="range" min="0" max="100" step="5" value="${percent}" id="screenVolumeRange" data-unit="%" data-default="100"
                       class="peer-context-menu-range" aria-label="Громкость звука демонстрации">
            </div>
        ` : `
            <div class="peer-context-menu-volume-head" style="padding:8px 12px 0"><span>Экран: ${this.esc(name)}</span></div>
            <div class="peer-context-menu-item" role="note" style="opacity:.7;cursor:default">${this.voiceIcon('headphones-off')}<span>Без звука: собеседник не передаёт звук экрана</span></div>
        `;
        document.body.appendChild(menu);
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        const pad = 8;
        const flipX = x + width + pad > window.innerWidth && x - width > pad;
        const flipY = y + height + pad > zaliUsableViewportHeight() && y - height > pad;
        menu.style.left = `${Math.max(pad, Math.min(flipX ? x - width : x, window.innerWidth - width - pad))}px`;
        menu.style.top = `${Math.max(pad, Math.min(flipY ? y - height : y, zaliUsableViewportHeight() - height - pad))}px`;
        menu.style.setProperty('--menu-origin', `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`);

        menu.querySelector('[data-action="mute"]')?.addEventListener('click', () => {
            if (!this.voice.screenMuted) this.voice.screenMuted = new Set();
            if (this.voice.screenMuted.has(name)) this.voice.screenMuted.delete(name);
            else this.voice.screenMuted.add(name);
            this.applyScreenVolume(name);
            this.closeContactContextMenu();
        });
        const range = menu.querySelector('#screenVolumeRange');
        const label = menu.querySelector('#screenVolumeValue');
        range?.addEventListener('input', () => {
            const value = Number(range.value) || 0;
            if (label) label.textContent = `${value}%`;
            this.setScreenVolumePercent(name, value);
        });

        const keyHandler = (evt) => {
            if (!menu.isConnected) return;
            if (evt.key === 'Escape') { evt.preventDefault(); this.closeContactContextMenu(); }
        };
        this._contactContextMenuKeyHandler = keyHandler;
        document.addEventListener('keydown', keyHandler, true);
        menu.focus({ preventScroll: true });
        const outsideHandler = (evt) => {
            if (menu.contains(evt.target)) return;
            this.closeContactContextMenu();
        };
        this._contactContextMenuOutsideHandler = outsideHandler;
        setTimeout(() => {
            // Меню успели закрыть в тот же тик — подписываться уже не на что, иначе
            // обработчик повиснет и будет закрывать каждое следующее меню.
            if (this._contactContextMenuOutsideHandler !== outsideHandler) return;
            document.addEventListener('click', outsideHandler);
            document.addEventListener('contextmenu', outsideHandler);
        }, 0);
    }

    // Нажатие (и ПКМ) на голосовой канал или подканал в левой колонке: ползунок громкости
    // ИМЕННО этой зоны (zone '' — основной канал, иначе имя подканала) и, если мы не в ней,
    // «Перейти». Только локально (prefs.js, zoneVolumes). Меню и закрытие — те же, что у остальных
    // контекстных меню (один #contactContextMenu на экране).
    openVoiceZoneContextMenu(zone, title, x, y) {
        this.closeContactContextMenu();
        const z = String(zone || '');
        const pct = this.zoneSliderPercent(z);
        const mine = String(this.voice?.subChannel || '');
        const inRoom = String(this.voice?.roomType || '') === 'channel' && this.voice?.status !== 'idle';
        const canJoin = inRoom && z !== mine;
        const menu = document.createElement('div');
        menu.id = 'contactContextMenu';
        menu.className = 'peer-context-menu';
        menu.setAttribute('role', 'menu');
        menu.tabIndex = -1;
        menu.innerHTML = `
            <div class="peer-context-menu-volume">
                <div class="peer-context-menu-volume-head"><span>${this.esc(title)}: снаружи</span><strong id="zoneValue">${pct}%</strong></div>
                <input type="range" min="0" max="100" step="5" value="${Number(pct)}" id="zoneRange" data-unit="%" data-default="${Number(z === '' ? 30 : 0)}"
                       class="peer-context-menu-range" aria-label="Громкость «${this.esc(title)}» для тех, кто снаружи">
            </div>
            ${canJoin ? `<button type="button" class="peer-context-menu-item" role="menuitem" data-zone-join>${z ? 'Перейти в подканал' : 'Перейти в основной канал'}</button>` : ''}`;
        document.body.appendChild(menu);
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        const pad = 8;
        const flipX = x + width + pad > window.innerWidth && x - width > pad;
        const flipY = y + height + pad > zaliUsableViewportHeight() && y - height > pad;
        menu.style.left = `${Math.max(pad, Math.min(flipX ? x - width : x, window.innerWidth - width - pad))}px`;
        menu.style.top = `${Math.max(pad, Math.min(flipY ? y - height : y, zaliUsableViewportHeight() - height - pad))}px`;
        menu.style.setProperty('--menu-origin', `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`);
        const range = menu.querySelector('#zoneRange');
        const label = menu.querySelector('#zoneValue');
        range?.addEventListener('input', () => {
            this.setZoneVolumePercent(z, range.value);
            if (label) label.textContent = `${this.zoneSliderPercent(z)}%`;
        });
        menu.querySelector('[data-zone-join]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            this.setVoiceSubChannel(z);
        });
        const keyHandler = (evt) => {
            if (!menu.isConnected) return;
            if (evt.key === 'Escape') { evt.preventDefault(); this.closeContactContextMenu(); }
        };
        this._contactContextMenuKeyHandler = keyHandler;
        document.addEventListener('keydown', keyHandler, true);
        menu.focus({ preventScroll: true });
        const outsideHandler = (evt) => {
            if (menu.contains(evt.target)) return;
            this.closeContactContextMenu();
        };
        this._contactContextMenuOutsideHandler = outsideHandler;
        setTimeout(() => {
            if (this._contactContextMenuOutsideHandler !== outsideHandler) return;
            document.addEventListener('click', outsideHandler);
            document.addEventListener('contextmenu', outsideHandler);
        }, 0);
    }

    // Right-click on a contact — notification mute (existing behavior) plus
    // per-contact call volume, applied live to that peer's WebAudio gain node
    // (see ensureRemotePlaybackNode/applyPeerVolume) when they're in a call,
    // and persisted for future calls either way.
    // fromVoice — меню открыто по человеку в звонке/списке голосового канала: он
    // не обязательно контакт, поэтому «Удалить из контактов» и громкость для себя не нужны.
    openContactContextMenu(peer, x, y, { fromVoice = false } = {}) {
        this.closeContactContextMenu();
        const name = String(peer || '').trim();
        if (!name) return;
        const muted = !!(this.S.mutedChats || {})[name];
        const pinned = this.isPeerPinned(name);
        const percent = this.getPeerVolumePercent(name);
        const isSelf = name === this.myName();
        // Известное по кешу отношение (уже видели этот профиль/меню/действие
        // над ним в этой сессии) идёт в разметку сразу — так контакт, с
        // которым уже взаимодействовали, не мигает нейтральной подписью,
        // пока не придёт сеть. Для контакта, увиденного впервые, relation
        // пуст, и подписи остаются прежними нейтральными.
        const relation = this.getCachedContactRelation(name);
        const menu = document.createElement('div');
        menu.id = 'contactContextMenu';
        menu.className = 'peer-context-menu';
        menu.setAttribute('role', 'menu');
        menu.tabIndex = -1;
        // Личный чат с человеком: из звонка/списка голосового канала до него иначе
        // не добраться (строки там не открывают диалог). Себе писать нечего.
        // Свою строку в звонке спрашивают, чтобы управлять собой: микрофон, звук, профиль. Раньше
        // тут не было ни одного пункта — открывалась пустая рамка.
        const inCall = !!this.voice?.roomId;
        const selfCallItems = (isSelf && fromVoice) ? `${inCall ? `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="self-mute">
                ${this.voiceIcon(this.voice.muted ? 'mic-off' : 'mic')}<span>${this.voice.muted ? 'Включить микрофон' : 'Выключить микрофон'}</span>
            </button>
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="self-deafen">
                ${this.voiceIcon(this.voice.deafened ? 'headphones' : 'headphones-off')}<span>${this.voice.deafened ? 'Включить звук' : 'Выключить звук'}</span>
            </button>` : ''}
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="self-profile">
                ${this.uiIcon('user')}<span>Мой профиль</span>
            </button>` : '';
        const chatItem = isSelf ? '' : `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="open-chat">
                ${this.uiIcon('chat')}<span>Открыть чат</span>
            </button>`;
        // Без профилей первая группа меню (профиль, подписка, дружба) пропадает
        // целиком вместе со своим разделителем.
        const profileItems = !this.profilesEnabled() ? '' : `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="profile">
                ${this.uiIcon('user')}<span>Открыть профиль</span>
            </button>
            ${isSelf ? '' : `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="follow">
                ${this.uiIcon(this.contactFollowIcon(relation))}<span id="contactFollowLabel">${this.contactFollowLabel(relation)}</span>
            </button>
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="friend">
                ${this.uiIcon('user-plus')}<span id="contactFriendLabel">${this.contactFriendLabel(relation)}</span>
            </button>`}
            <div class="peer-context-menu-sep" aria-hidden="true"></div>`;
        // Закрепление — только для диалогов из списка: не для себя и не для
        // случайного человека из голосового канала.
        const pinItem = (isSelf || fromVoice) ? '' : `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="pin">
                ${this.uiIcon(pinned ? 'pin-off' : 'pin')}<span>${pinned ? 'Открепить' : 'Закрепить'}</span>
            </button>`;
        // Ключи переписки потеряны (сброс пароля, новое устройство) — попросить их у
        // собеседника; запрос дождётся, пока он появится в сети (history_recovery.js).
        const recovery = this.historyRecoveryStatus?.(name);
        const recoveryItem = (isSelf || fromVoice || !this.S.session?.token || this.S.session?.guest) ? '' : `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="recover-history">
                ${this.uiIcon('history')}<span>${recovery?.status === 'pending' ? 'Восстановление: ждём собеседника' : 'Восстановить переписку'}</span>
            </button>`;
        // Заглушать уведомления от самого себя нечего — пункта у своей строки нет.
        const muteItem = isSelf ? '' : `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="mute">
                ${this.uiIcon(muted ? 'bell' : 'bell-off')}<span>${muted ? 'Включить уведомления' : 'Заглушить уведомления'}</span>
            </button>`;
        const blocked = this.isUserBlocked(name);
        const localItems = isSelf ? '' : `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="nickname">
                ${this.uiIcon('user')}<span>${this.localNickname(name) ? 'Изменить имя для себя' : 'Имя только для меня'}</span>
            </button>
            <button type="button" class="peer-context-menu-item${blocked ? '' : ' is-danger'}" role="menuitem" data-action="block">
                ${this.uiIcon(blocked ? 'user-plus' : 'bell-off')}<span>${blocked ? 'Разблокировать' : 'Заблокировать'}</span>
            </button>`;
        menu.innerHTML = `${selfCallItems}${chatItem}${profileItems}${pinItem}${recoveryItem}${muteItem}${localItems}
            ${(fromVoice && isSelf) ? '' : `<div class="peer-context-menu-volume">
                <div class="peer-context-menu-volume-head"><span>Громкость</span><strong id="contactVolumeValue">${percent}%</strong></div>
                <input type="range" min="0" max="200" step="5" value="${percent}" id="contactVolumeRange" data-unit="%" data-default="100"
                       class="peer-context-menu-range" aria-label="Громкость собеседника">
            </div>`}
            ${(isSelf || fromVoice) ? '' : `
            <div class="peer-context-menu-sep" aria-hidden="true"></div>
            <button type="button" class="peer-context-menu-item is-danger" role="menuitem" data-action="remove">
                ${this.uiIcon('trash')}<span>Удалить из контактов</span>
            </button>`}
        `;
        if (!isSelf && this.profilesEnabled()) this.applyContactRelationToMenu(menu, relation);
        document.body.appendChild(menu);

        // Меню разворачивается ОТ курсора, а не на ближайший свободный край:
        // раньше оно только зажималось в окно, поэтому у нижней или правой
        // границы накрывало собой ту самую строку, по которой щёлкнули.
        // offsetWidth/Height, а не getBoundingClientRect(): меню в этот момент
        // на первом кадре анимации появления, то есть под scale(.965), и
        // прямоугольник вернул бы размер на 3,5 % меньше настоящего — ровно
        // столько меню потом и вылезало бы за край экрана.
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        const pad = 8;
        const flipX = x + width + pad > window.innerWidth && x - width > pad;
        const flipY = y + height + pad > zaliUsableViewportHeight() && y - height > pad;
        const left = Math.max(pad, Math.min(flipX ? x - width : x, window.innerWidth - width - pad));
        const top = Math.max(pad, Math.min(flipY ? y - height : y, zaliUsableViewportHeight() - height - pad));
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        menu.style.setProperty('--menu-origin', `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`);

        menu.querySelector('[data-action="self-mute"]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            this.toggleVoiceMute();
        });
        menu.querySelector('[data-action="self-deafen"]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            this.toggleVoiceDeafen();
        });
        menu.querySelector('[data-action="self-profile"]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            void this.openProfile(name);
        });
        menu.querySelector('[data-action="open-chat"]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            this.switchChat(name);
        });
        menu.querySelector('[data-action="profile"]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            void this.openProfile(name);
        });
        menu.querySelector('[data-action="follow"]')?.addEventListener('click', () => {
            const following = menu.dataset.following === '1';
            this.closeContactContextMenu();
            void this.followUserDirect(name, following);
        });
        menu.querySelector('[data-action="friend"]')?.addEventListener('click', () => {
            // Уже друзья — вести в профиль: удалять из друзей одним нажатием
            // в контекстном меню слишком легко промахнуться.
            if (menu.dataset.friend === '1') {
                this.closeContactContextMenu();
                void this.openProfile(name);
                return;
            }
            this.closeContactContextMenu();
            void this.requestFriendship(name);
        });
        menu.querySelector('[data-action="pin"]')?.addEventListener('click', () => {
            this.togglePinPeer(name);
            this.closeContactContextMenu();
        });
        menu.querySelector('[data-action="mute"]')?.addEventListener('click', () => {
            this.toggleMutePeer(name);
            this.closeContactContextMenu();
        });
        menu.querySelector('[data-action="nickname"]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            this.promptLocalNickname(name);
        });
        menu.querySelector('[data-action="block"]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            void this.toggleBlockUser(name);
        });
        menu.querySelector('[data-action="recover-history"]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            void this.requestHistoryRecovery(name);
        });
        // Тот же removeContact(), что и у крестика в строке: в оформлении
        // «Фокус» крестик скрыт, и удаление живёт только здесь — рядом с
        // остальными действиями над контактом, а не на каждой строке списка.
        menu.querySelector('[data-action="remove"]')?.addEventListener('click', () => {
            this.closeContactContextMenu();
            void this.removeContact(name);
        });
        const range = menu.querySelector('#contactVolumeRange');
        const label = menu.querySelector('#contactVolumeValue');
        range?.addEventListener('input', () => {
            // 0 — валидное значение (полная тишина): `|| 100` отправляло ползунок с нуля на 100 %.
            const parsed = Number(range.value);
            const value = Number.isFinite(parsed) ? parsed : 100;
            if (label) label.textContent = `${value}%`;
            this.setPeerVolumePercent(name, value);
        });

        if (!isSelf) void this.decorateContactContextMenu(menu, name);

        // Меню, которое нельзя закрыть с клавиатуры, приходится закрывать
        // мышью «куда-нибудь мимо» — а мимо здесь означает по контакту или
        // по сообщению, то есть случайное действие. Escape закрывает,
        // стрелки ходят по пунктам.
        const items = () => Array.from(menu.querySelectorAll('.peer-context-menu-item'));
        const keyHandler = (evt) => {
            if (!menu.isConnected) return;
            if (evt.key === 'Escape') {
                evt.preventDefault();
                this.closeContactContextMenu();
                return;
            }
            if (evt.key !== 'ArrowDown' && evt.key !== 'ArrowUp') return;
            const list = items();
            if (!list.length) return;
            evt.preventDefault();
            const current = list.indexOf(document.activeElement);
            const step = evt.key === 'ArrowDown' ? 1 : -1;
            const next = current < 0
                ? (step > 0 ? 0 : list.length - 1)
                : (current + step + list.length) % list.length;
            list[next].focus();
        };
        this._contactContextMenuKeyHandler = keyHandler;
        document.addEventListener('keydown', keyHandler, true);
        // Фокус на самом меню, а не на первом пункте: подсвеченный пункт
        // сразу после ПКМ читается как уже выбранное действие.
        menu.focus({ preventScroll: true });

        const outsideHandler = (evt) => {
            if (menu.contains(evt.target)) return;
            this.closeContactContextMenu();
        };
        this._contactContextMenuOutsideHandler = outsideHandler;
        // Deferred a tick so the contextmenu event that opened this menu
        // doesn't immediately bubble into the same listener and close it.
        setTimeout(() => {
            document.addEventListener('click', outsideHandler);
            document.addEventListener('contextmenu', outsideHandler);
        }, 0);
    }

    /**
     * Дотягивает в открытое контекстное меню реальное состояние отношений.
     * Отдельным запросом и после показа меню: тянуть профиль ДО открытия
     * значило бы задержку между нажатием ПКМ и появлением меню на всю дорогу
     * до сервера. Если меню успели закрыть — ответ просто выбрасывается.
     */
    async decorateContactContextMenu(menu, name) {
        // Без профилей в меню нечего дотягивать — и незачем ходить за профилем в сеть.
        if (!this.profilesEnabled()) return;
        // Диск — прежде сети: он отвечает за миллисекунды и почти всегда уже
        // содержит то же самое, что вернёт сервер, поэтому обычно это и есть
        // тот единственный кадр, где подписи меняются, а сетевой ответ ниже
        // просто молча подтверждает их (см. сравнение внутри
        // applyContactRelationToMenu — трогает DOM только при реальной
        // разнице).
        try {
            const diskCached = await this.loadCachedProfile(name);
            if (diskCached && menu.isConnected) {
                this.rememberContactRelation(name, diskCached);
                this.applyContactRelationToMenu(menu, this.getCachedContactRelation(name));
            }
        } catch (e) {}
        try {
            const res = await this.apiFetch(this.apiRoutes.profiles.byUsername(name), { interactive: true });
            if (!res.ok) return;
            if (!menu.isConnected) return;
            const data = await res.json();
            this.rememberContactRelation(name, data);
            void this.cachePut('profile', String(name).trim().toLowerCase(), JSON.stringify(data), { contentType: 'application/json' });
            this.applyContactRelationToMenu(menu, this.getCachedContactRelation(name));
        } catch (e) {
            // Подписи останутся тем, что уже показано, — кешем или нейтралью.
        }
    }

    toggleMuteChannel(serverId, channelId) {
        const sid = String(serverId || '').trim();
        const cid = String(channelId || '').trim();
        if (!sid || !cid) return;
        const key = `${sid}:${cid}`;
        this.S.mutedChats = this.S.mutedChats || {};
        if (this.S.mutedChats[key]) {
            delete this.S.mutedChats[key];
        } else {
            this.S.mutedChats[key] = true;
        }
        this.saveStoredMutedChats();
        this.renderServerInterface();
        this.renderContacts();
    }

    // Registers a one-time listener on the very first user gesture (click/key/touch)
    // to create+resume a persistent AudioContext. Browsers require AudioContext to be
    // resumed from within a user-gesture call stack at least once per page load —
    // it doesn't have to be the same gesture that later triggers a sound, so doing
    // this once up front means playMessageChime/startRingtone can fire later from an
    // async WS event (no gesture of their own) and still be audible.
    //
    // Звуки делятся на два семейства (выбор — в настройках, см. interface/sounds.js):
    // готовые буферы из modules/sound_synth.js и «Классика» — живой синтез ниже в этом
    // файле (playBellVoice и два его потребителя). Контекст и разблокировка — общие.
    installSoundUnlock() {
        const unlock = () => {
            if (this.sound.unlocked) return;
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return;
            try {
                this.sound.ctx = this.sound.ctx || this.createSoundContext(AudioCtx);
                this.sound.ctx.resume?.().catch(() => {});
                this.sound.unlocked = true;
                this.scheduleSoundPrewarm?.();
            } catch (e) {}
            document.removeEventListener('click', unlock, true);
            document.removeEventListener('keydown', unlock, true);
            document.removeEventListener('touchstart', unlock, true);
        };
        document.addEventListener('click', unlock, true);
        document.addEventListener('keydown', unlock, true);
        document.addEventListener('touchstart', unlock, true);
    }

    // Контекст звуков живёт до перезапуска, а его частота без параметра — частота устройства
    // вывода в момент создания. Bluetooth-гарнитура в телефонном режиме дала бы 16 кГц навсегда:
    // уведомления и звук приложения в демонстрации остались бы глухими и после звонка.
    createSoundContext(AudioCtx) {
        try { return new AudioCtx({ sampleRate: 48000 }); } catch (e) { return new AudioCtx(); }
    }

    ensureSoundContext() {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        if (!this.sound.ctx || this.sound.ctx.state === 'closed') {
            this.sound.ctx = this.createSoundContext(AudioCtx);
            this.sound.bus = null;
        }
        if (this.sound.ctx.state === 'suspended') {
            this.sound.ctx.resume?.().catch(() => {});
        }
        return this.sound.ctx;
    }

    // Shared output bus: master gain → compressor → destination. The compressor
    // is what makes these sounds actually loud — summed partials peak well past
    // 0 dBFS otherwise, and simply lowering per-voice gain to avoid that (what
    // the first version did) is exactly why they came out quiet and thin. Here
    // the peaks get tamed instead, so average level can sit much higher.
    soundBus(ctx) {
        if (this.sound.bus && this.sound.bus.ctx === ctx) return this.sound.bus.input;
        const master = ctx.createGain();
        // 0.9 — заданный вручную запас громкости до отсечки в компрессоре
        // (см. комментарий класса ниже); пользовательская громкость
        // уведомлений (settings, applyNotificationVolume) — множитель поверх
        // него, а не замена, иначе 100% на слайдере звучал бы громче, чем
        // рассчитан этот граф.
        master.gain.value = 0.9 * this.notificationVolumeFactor();
        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.setValueAtTime(-18, ctx.currentTime);
        compressor.knee.setValueAtTime(20, ctx.currentTime);
        compressor.ratio.setValueAtTime(6, ctx.currentTime);
        compressor.attack.setValueAtTime(0.003, ctx.currentTime);
        compressor.release.setValueAtTime(0.25, ctx.currentTime);
        master.connect(compressor);
        compressor.connect(ctx.destination);
        // «Классика» — только уведомления и рингтон: в демонстрацию экрана, приглушённо
        // (interface/share_audio.js).
        this.teeShareSound?.(ctx, compressor);
        this.sound.bus = { ctx, input: master, master };
        return master;
    }

    // One struck-bell/marimba note built additively: a set of partials above the
    // fundamental, each with its own level and its own (shorter) decay, under a
    // lowpass that closes as the note rings out. That per-partial decay is what
    // reads as a real struck instrument — the highs die away first, leaving the
    // fundamental humming. Envelopes are exponential (not linear) because
    // amplitude decay is perceived logarithmically; a linear fade sounds like a
    // synthetic bleep cut short, which was the other half of the "плохие звуки".
    playBellVoice(ctx, { frequency, startTime, duration, gain = 0.3, partials, brightness = 7 }) {
        const bus = this.soundBus(ctx);
        const voice = ctx.createGain();
        voice.gain.value = gain;
        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.Q.value = 0.7;
        filter.frequency.setValueAtTime(Math.min(frequency * brightness, 14000), startTime);
        filter.frequency.exponentialRampToValueAtTime(
            Math.max(frequency * 1.6, 300),
            startTime + duration
        );
        voice.connect(filter);
        filter.connect(bus);

        const voicePartials = partials || [
            { ratio: 1, gain: 1, decay: 1 },
            { ratio: 2, gain: 0.42, decay: 0.62 },
            { ratio: 3, gain: 0.2, decay: 0.42 },
            { ratio: 4.16, gain: 0.11, decay: 0.28 },
            { ratio: 5.43, gain: 0.05, decay: 0.19 },
        ];
        for (const partial of voicePartials) {
            const osc = ctx.createOscillator();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(frequency * partial.ratio, startTime);
            const env = ctx.createGain();
            const partialDuration = Math.max(duration * partial.decay, 0.05);
            // exponentialRampToValueAtTime can't touch zero, hence the epsilons.
            env.gain.setValueAtTime(0.0001, startTime);
            env.gain.exponentialRampToValueAtTime(partial.gain, startTime + 0.006);
            env.gain.exponentialRampToValueAtTime(0.0001, startTime + partialDuration);
            osc.connect(env);
            env.connect(voice);
            osc.start(startTime);
            osc.stop(startTime + partialDuration + 0.05);
        }
    }

    // «Классика», новое сообщение: a warm two-note rise (B5 → E6, a perfect fourth).
    // Rising intervals read as "new/arrived"; falling ones read as dismissal or error.
    // Synthesized (no audio asset) so it ships to every platform — macOS,
    // Windows, Android, browser — through bundle_web.py with nothing to bundle.
    // Какой звук играть, решает playMessageChime() в interface/sounds.js.
    playClassicMessageChime() {
        const ctx = this.ensureSoundContext();
        if (!ctx) return;
        const now = ctx.currentTime + 0.02;
        this.playBellVoice(ctx, { frequency: 987.77, startTime: now, duration: 0.55, gain: 0.38 });
        this.playBellVoice(ctx, { frequency: 1318.51, startTime: now + 0.11, duration: 0.9, gain: 0.34 });
    }

    // «Классика», рингтон. Запуск и остановку ведут startRingtone()/stopRingtone()
    // в interface/sounds.js; здесь — сама фраза и её повтор по таймеру.
    //
    // Musical phrase (an E-major arpeggio played twice) rather than the usual
    // two-tone warble: it stays recognizable at low volume and doesn't turn
    // grating on the tenth repeat, while the silence between phrases is what
    // actually makes a ringtone read as urgent.
    playClassicRingPhrase() {
        const ctx = this.ensureSoundContext();
        if (!ctx) return false;
        const now = ctx.currentTime + 0.02;
        const notes = [659.25, 987.77, 1318.51, 987.77]; // E5 B5 E6 B5
        for (const passOffset of [0, 0.78]) {
            notes.forEach((frequency, index) => {
                this.playBellVoice(ctx, {
                    frequency,
                    startTime: now + passOffset + index * 0.15,
                    duration: 0.7,
                    gain: 0.4,
                    brightness: 8,
                });
            });
        }
        return true;
    }

    // → false, если Web Audio недоступен (звонить нечем, флаг ringing не ставится).
    startClassicRingtone() {
        if (!this.playClassicRingPhrase()) return false;
        // Phrase runs ~1.8 s; a 3 s period leaves the ~1.2 s gap that makes it
        // sound like a phone ringing rather than a continuous alarm.
        this.sound.ringTimer = setInterval(() => {
            if (this.sound.ringing) this.playClassicRingPhrase();
        }, 3000);
        return true;
    }

    // ---- Отметка «прочитано до» (на устройстве) ----
    // Сервер не знает, что человек прочитал, а счётчик непрочитанного живёт в памяти сессии. Чтобы
    // прочитанное не считалось новым, когда догрузка принесла его снова (кэш обрезан, сообщений нет
    // в списке), по каждой переписке хранится время самого нового увиденного сообщения. Время — серверное
    // из самих сообщений, а не часы устройства. Чтение на ДРУГОМ устройстве попадает сюда через сервер
    // (read_marks_sync.js).
    readMarkKey({ isChannel = false, peer = '', key = '' } = {}) {
        return isChannel ? String(key || '').trim() : `dm:${String(peer || '').trim().toLowerCase()}`;
    }

    readMarksStorageKey() {
        return `zali_read_marks_v1:${String(this.myName() || '').trim().toLowerCase()}`;
    }

    loadReadMarks() {
        const storageKey = this.readMarksStorageKey();
        if (this._readMarks && this._readMarksOwner === storageKey) return this._readMarks;
        let marks = {};
        try {
            const raw = JSON.parse(localStorage.getItem(storageKey) || 'null');
            if (raw && typeof raw === 'object') marks = raw;
        } catch (e) { marks = {}; }
        this._readMarks = marks;
        this._readMarksOwner = storageKey;
        return marks;
    }

    readMarkFor(key) {
        return Number(this.loadReadMarks()[key] || 0);
    }

    advanceReadMark(key, timestampMs) {
        const value = Number(timestampMs) || 0;
        if (!key || value <= 0) return;
        const marks = this.loadReadMarks();
        if (value <= Number(marks[key] || 0)) return;
        marks[key] = value;
        // На другие устройства аккаунта (read_marks_sync.js); чужое, применённое отсюда же, не эхом.
        this.queueReadMarkPush?.(key, value);
        if (this._readMarksSaveTimer) return;
        this._readMarksSaveTimer = setTimeout(() => {
            this._readMarksSaveTimer = null;
            try { localStorage.setItem(this.readMarksStorageKey(), JSON.stringify(this._readMarks || {})); } catch (e) { /* только до перезагрузки */ }
        }, 500);
    }

    // Переписка на экране и её видят: всё, что в ней есть сейчас, прочитано. Ключ — `dm:<собеседник>`
    // или `<сервер>:<канал>` (как у client_view).
    markConversationRead(isChannel, keyOrPeer) {
        const key = String(keyOrPeer || '').trim();
        if (!key) return;
        // Комментарии всех постов лежат в одном канале: прочитана только открытая ветка (spaces.js).
        if (isChannel && this.spaceByCommentKey?.(key)) {
            this.markSpaceThreadRead(key);
            return;
        }
        const list = isChannel ? this.S.serverChats?.[key] : this.S.chats?.[key];
        if (!Array.isArray(list)) return;
        // Часы устройства врут: не считаем своё неотправленное эхо (время локальное) и «будущее».
        const limit = Date.now() + 60 * 1000;
        let newest = 0;
        for (let i = list.length - 1; i >= Math.max(0, list.length - 24); i -= 1) {
            const msg = list[i];
            if (!msg || msg.status === 'sending' || msg.status === 'error') continue;
            const at = this.messageTimestampValue(msg.timestamp);
            if (at > 0 && at <= limit && at > newest) newest = at;
        }
        this.advanceReadMark(this.readMarkKey({ isChannel, peer: key, key }), newest);
    }

    // Single choke point for "a message arrived in a chat the user isn't currently
    // looking at". Both the live WS push path AND the reconnect / background
    // history-catch-up paths (loadHistory, mergeServerChatMessages) route through
    // here — those catch-up paths used to update S.chats/S.serverChats silently with
    // no notification and no unread badge, which was the root cause of notifications
    // being rare and arriving with a huge delay: most messages land via catch-up
    // after a WS drop, not via the live push that used to be the only notify trigger.
    notifyBackgroundMessage({ sender, text, attachmentCount = 0, serverId = null, channelId = null, peer = null, messageId = '', timestamp = null, catchUp = false, postId = '' }) {
        const from = String(sender || '').trim();
        // Без учёта регистра: логин в сообщении и в сессии пишут по-разному (Android хранит
        // последнего вошедшего в нижнем регистре), и своё сообщение считалось чужим.
        if (!from || from.toLowerCase() === String(this.myName() || '').trim().toLowerCase()) return;
        // Заблокированный: ни счётчика, ни тоста, ни звука.
        if (this.isUserBlocked(from)) return;
        // Карточка ZaliCoin — в уведомлении по-человечески, без служебного id.
        text = this.coinCardSummary(text) || text;
        const isChannel = !!(serverId && channelId);
        const muteKey = isChannel ? `${serverId}:${channelId}` : String(peer || '').trim();
        if (!muteKey) return;
        // Догрузка истории (реконнект, фоновое обновление) приносит и то, что человек уже прочитал
        // на этом устройстве, но чего нет в кэше: счёт и уведомление — только по сообщениям новее
        // отметки «прочитано». Живая доставка (WS) — по определению новое, её не фильтруем.
        // Отметка — по времени сервера: живая доставка его теперь несёт (оболочки берут из кадра).
        // Раньше там стояло время, когда сообщение дошло до страницы, — опоздавшее сообщение
        // уводило отметку вперёд, она уходила на другие устройства (read_marks_sync.js), и там
        // догрузка молча прятала всё, что было отправлено раньше этого момента.
        if (catchUp) {
            const sentAt = this.messageTimestampValue(timestamp);
            if (sentAt > 0 && sentAt <= this.readMarkFor(this.readMarkKey({ isChannel, peer: muteKey, key: muteKey }))) return;
            // Комментарий: ветки читаются по отдельности, у каждого поста своя отметка.
            if (postId && sentAt > 0 && sentAt <= this.readMarkFor(`${muteKey}#${postId}`)) return;
        }
        if (isChannel) {
            this.S.channelUnread = this.S.channelUnread || {};
            this.S.channelUnread[muteKey] = (this.S.channelUnread[muteKey] || 0) + 1;
        } else {
            this.S.unread[muteKey] = (this.S.unread[muteKey] || 0) + 1;
        }
        this.syncTaskbarBadge();
        if ((this.S.mutedChats || {})[muteKey]) return;
        // Человек сейчас за другим своим устройством (server/src/device_activity.rs):
        // уведомление звенит там, здесь — только счётчик.
        if (!this.notifyRouteAllows?.(messageId)) {
            this.trace?.(`notify: routed to another device message=${messageId}`);
            return;
        }
        // Режим «в игре» получателя (game_focus.js): сервер прислал политику до самого
        // сообщения. Счётчик непрочитанного уже вырос — меняется только шум.
        let silent = false;
        if (!isChannel) {
            const policy = this.takeFocusPolicy?.(messageId);
            const note = { sender: from, text, attachmentCount, messageId: String(messageId || '') };
            if (policy?.mode === 'defer') {
                this.deferFocusNotification(note);
                return;
            }
            if (policy) this.rememberFocusMessage?.(note);
            silent = policy?.mode === 'silent';
        }
        this.presentMessageNotification({
            sender: from, text, attachmentCount, serverId, channelId, messageId, silent,
        });
    }

    // Показ уведомления о сообщении: сигнал, нативное и браузерное. Вынесено, чтобы
    // тем же путём шли и отложенные (flush), и «Всё равно оповестить» (force).
    presentMessageNotification({ sender, text, attachmentCount = 0, serverId = null, channelId = null, messageId = '', silent = false, force = false }) {
        const from = String(sender || '').trim();
        if (!from) return;
        // Native OS notifications (UNUserNotificationCenter / toast / Android
        // channel) already carry their own default sound when granted — but that
        // depends on OS-level permission the user may never have granted, and the
        // browser/PWA client (no native bridge at all) gets no sound whatsoever
        // from postNativeMessage below. This chime is unconditional so a message
        // is always audible while its chat isn't the one on screen, independent
        // of native notification permission state, including when the window is
        // minimized or not frontmost (see playMessageChime, interface/sounds.js).
        if (!silent) this.playMessageChime();
        // Одно уведомление на переписку: новое сообщение заменяет предыдущее, а счётчик —
        // сколько непрочитанного накопилось в этой переписке (S.unread — единственный источник).
        const isChannelMessage = !!(serverId && channelId);
        const conversation = isChannelMessage ? `${serverId}:${channelId}` : `dm:${from}`;
        const unreadNow = isChannelMessage ? (this.S.channelUnread || {})[conversation] : (this.S.unread || {})[from];
        const count = Math.max(1, Number(unreadNow) || 0);
        // Группа или канал: заголовок — название, автор — в тексте (spaces.js). Оболочки
        // показывают `title`, если он есть, иначе собирают заголовок по-своему.
        const space = isChannelMessage ? this.spaceNotification(serverId, channelId, from, text, attachmentCount) : null;
        const title = space?.title || '';
        if (space) {
            text = space.text;
            attachmentCount = 0;
        }
        this.postNativeMessage({
            type: NativeMessageTypes.SHOW_NOTIFICATION,
            sender: from,
            title,
            text,
            attachmentCount,
            serverId: serverId || null,
            channelId: channelId || null,
            conversation,
            count,
            // Android выводит из него id уведомления: живая доставка и FCM-пуш об одном
            // сообщении дают одно уведомление, а не два (MessageNotifier.kt).
            messageId: String(messageId || ''),
            // Режим «в игре»: показать, но без звука. Во время показа экрана звук системного
            // уведомления (macOS: процесс usernoted, не наш) ушёл бы зрителям в стрим.
            silent: !!silent || !!this.voice?.screenSharing,
            // «Всё равно оповестить»: заменить уже стоящее (тихое) уведомление и
            // зазвучать — Android иначе считает повтор тем же сообщением.
            force: !!force,
        });
        this.showBrowserNotification({
            sender: from,
            text,
            attachmentCount,
            serverId,
            channelId,
            messageId,
            silent,
            force,
            count,
            title,
        });
    }

    // Mirror of the native shells' notification_body (apps/windows/src/native/transport.rs,
    // and the same precedence on macOS): message text wins, then an attachment count,
    // then a generic fallback.
    notificationBodyFor(text, attachmentCount = 0) {
        const trimmed = String(text || '').trim();
        if (trimmed) return Array.from(trimmed).slice(0, 180).join('');
        if (attachmentCount === 1) return 'Вложение';
        if (attachmentCount > 1) return `Вложения: ${attachmentCount}`;
        return 'Новое сообщение';
    }

    // Browser/PWA only. postNativeMessage(SHOW_NOTIFICATION) above returns false
    // immediately when there is no native bridge, so a live tab shows its own
    // notification here — with the message text, which a Web Push can never carry.
    //
    // Only fires while the user isn't looking at the app (isAppAttended): with the app
    // in front of them the in-app unread badges already cover it. A window that is
    // visible but sits behind another app used to count as "looking" here too.
    //
    // The server pushes such a tab as well (server/src/push.rs): it cannot tell whether
    // a background tab's JS still runs. Both notifications share the conversation tag
    // and carry messageId, and whichever lands second stays quiet — here by skipping,
    // in service-worker.js by re-showing silently. Tagged per conversation with
    // renotify, so a long-backgrounded tab alerts on each message without piling up
    // one entry per message in the OS notification centre.
    showBrowserNotification({ sender, text, attachmentCount = 0, serverId = null, channelId = null, messageId = '', silent = false, force = false, count = 1, title: spaceTitle = '' }) {
        if (this.hasNativeBridge()) return;
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        if (this.isAppAttended()) return;

        const from = String(sender || '').trim();
        if (!from) return;
        const isChannel = !!(serverId && channelId);
        const title = spaceTitle || (isChannel ? `${from} в канале` : from);
        const preview = this.notificationBodyFor(text, attachmentCount);
        const options = {
            body: count > 1 ? `Новых сообщений: ${count} · ${preview}` : preview,
            icon: './icon-192.png',
            badge: './icon-192.png',
            tag: isChannel ? `zali:${serverId}:${channelId}` : `zali:dm:${from}`,
            // silent + renotify в одном вызове браузер отвергает (TypeError).
            renotify: !silent,
            silent: !!silent,
            data: {
                sender: from,
                serverId: serverId || null,
                channelId: channelId || null,
                messageId: String(messageId || ''),
            },
        };

        try {
            // registration.showNotification() rather than `new Notification()`: the
            // latter throws on Android Chrome, where only the service-worker form is
            // allowed, and it is also what the installed PWA needs.
            if (navigator.serviceWorker?.ready) {
                navigator.serviceWorker.ready
                    .then(async registration => {
                        const id = options.data.messageId;
                        // force — «Всё равно оповестить»: тихое уведомление об этом же
                        // сообщении уже стоит, и именно его надо повторить со звуком.
                        if (!force && id && typeof registration.getNotifications === 'function') {
                            const existing = await registration.getNotifications({ tag: options.tag });
                            if (existing.some(notification => notification.data?.messageId === id)) return;
                        }
                        return registration.showNotification(title, options);
                    })
                    .catch(e => this.trace(`showBrowserNotification failed: ${e?.message || e}`));
            } else {
                new Notification(title, options);
            }
        } catch (e) {
            this.trace(`showBrowserNotification failed: ${e?.message || e}`);
        }
    }

    // Total unread count across DMs and server channels — feeds the Windows
    // taskbar overlay badge (see syncTaskbarBadge). Mirrors the per-surface sums
    // already used by renderHub()/renderServers() for their own badges.
    computeTotalUnreadCount() {
        const dmTotal = Object.values(this.S.unread || {}).reduce((sum, value) => sum + Number(value || 0), 0);
        const channelTotal = Object.values(this.S.channelUnread || {}).reduce((sum, value) => sum + Number(value || 0), 0);
        return dmTotal + channelTotal;
    }

    syncTaskbarBadge() {
        // Every unread increment/reset already routes through here (see
        // notifyBackgroundMessage, switchChat, setActiveChannel, setNavMode) —
        // the segment nav badges piggyback on that same choke point instead of
        // needing their own call site at every one of those spots. Must run
        // unconditionally, before the native-only branch below: a browser/PWA
        // session has no taskbar at all but still has the segment nav.
        this.syncHubSegmentBadges();
        // Режим «в игре» (game_focus.js): прочитанное в чате снимает отложенное
        // уведомление о нём — через сводку сообщать о прочитанном незачем.
        this.syncFocusHeldWithUnread?.();
        const count = this.computeTotalUnreadCount();
        // Кружок на значке приложения: единственное, что видно поверх игры, когда
        // тост и сигнал придержаны. Windows — оверлей на панели задач, macOS — Dock,
        // установленный PWA — Badging API; на Android значок рисует лаунчер по
        // уведомлению (тихий канал, game_focus.js → syncQuietBadges).
        if (this.nativeSupports('taskbarBadge')) {
            this.postNativeMessage({ type: NativeMessageTypes.SET_UNREAD_BADGE, count });
        } else if (!this.hasNativeBridge()) {
            this.syncPwaAppBadge(count);
        }
    }

    // Badging API: работает у установленного PWA (Chrome/Edge, Safari 17+); во
    // вкладке вызов безвреден. Только при изменении — вызов идёт на каждый
    // инкремент счётчика.
    syncPwaAppBadge(count) {
        if (typeof navigator === 'undefined') return;
        if (this._pwaBadgeCount === count) return;
        if (typeof navigator.setAppBadge !== 'function') return;
        this._pwaBadgeCount = count;
        try {
            const result = count > 0
                ? navigator.setAppBadge(count)
                : (navigator.clearAppBadge ? navigator.clearAppBadge() : navigator.setAppBadge(0));
            result?.catch?.(() => {});
        } catch (e) {}
    }

    // The set of statuses that mean "a call is live and must not be clobbered". Both the
    // incoming-invite busy-guard and the foreign-room-state guard key off this exact set;
    // inlining it twice risks one copy going stale and silently re-opening the
    // active-call-clobber bug.
    // Rooms this client deliberately walked away from (invite glare). Events for
    // them are already in flight when we leave, and applying those would restore
    // state for a call that no longer exists. Bounded: a handful per session.
    abandonVoiceRoom(roomId) {
        const id = String(roomId || '').trim();
        if (!id) return;
        if (!this._abandonedVoiceRooms) this._abandonedVoiceRooms = new Set();
        this._abandonedVoiceRooms.add(id);
        if (this._abandonedVoiceRooms.size > 32) {
            this._abandonedVoiceRooms.delete(this._abandonedVoiceRooms.values().next().value);
        }
    }

    isAbandonedVoiceRoom(roomId) {
        const id = String(roomId || '').trim();
        return !!id && !!this._abandonedVoiceRooms?.has(id);
    }

    isInActiveCall(status = this.voice?.status) {
        return ['connected', 'connecting', 'calling', 'incoming'].includes(String(status || ''));
    }
});
