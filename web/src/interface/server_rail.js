// --- ZaliInterface: Лента серверов — аватарки с подсказкой и инерционной прокруткой. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Лента живёт в двух местах:
// в шапке чата (десктоп, там, где раньше были пилюли каналов) и наверху сайдбара
// (телефон: у экрана-списка нет шапки чата, а выбирать сервер надо именно там).
// Каналы активного сервера при этом — список в левой колонке (renderServers).
ZaliMixin(ZaliInterface, class {

    serverRailElements() {
        return ['serverRail', 'serverRailSidebar']
            .map(id => document.getElementById(id))
            .filter(Boolean);
    }

    serverRailHTML() {
        this.ensureServersState();
        // Группы и каналы живут в списке чатов (spaces.js), в ленте серверов их нет.
        const servers = (this.S.servers || []).filter(server => server && !server.space);
        const items = servers.map(server => {
            const active = server.id === this.S.activeServer ? ' active' : '';
            // Same aggregate the old server list showed, minus voice channels: they
            // never accrue unread (see renderServerToolbar history), so counting them
            // only ever added stale zeros.
            const unread = (server.channels || []).reduce((sum, ch) => (
                this.normalizeChannelKind(ch.kind) === 'voice'
                    ? sum
                    : sum + Number(this.S.channelUnread?.[`${server.id}:${ch.id}`] || 0)
            ), 0);
            const badge = unread > 0 ? `<span class="server-rail-badge">${unread > 99 ? '99+' : unread}</span>` : '';
            return `<button class="server-rail-item${active}" type="button" data-server-id="${this.esc(server.id)}" data-rail-tip="${this.esc(server.name || 'Сервер')}" aria-label="${this.esc(server.name || 'Сервер')}">${this.renderServerAvatarHTML(server, 'server-rail-avatar')}${this.badgeHTML('server', server.id, { corner: true })}${badge}</button>`;
        }).join('');
        const action = (cls, glyph, label) => `<button class="server-rail-item server-rail-action ${cls}" type="button" data-rail-tip="${this.esc(label)}" aria-label="${this.esc(label)}"><span class="server-avatar server-rail-avatar">${glyph}</span></button>`;
        return items
            + (servers.length ? '<span class="server-rail-sep" aria-hidden="true"></span>' : '')
            + action('server-create', '+', 'Создать сервер')
            + action('server-join', '↗', 'Войти по коду')
            + action('server-public', '☰', 'Публичные серверы');
    }

    // Called from renderServerToolbar (the choke point for server/channel/unread
    // changes) and renderServers. commitListHTML makes the common case a string
    // compare, and the track element itself is never replaced — so the scroll
    // offset, which lives in its transform, survives every re-render.
    //
    // Outside servers mode the rail is only hidden, its items stay. Clearing them
    // made every «Чаты ↔ Сервера» tap rebuild all avatars and read scrollWidth right
    // after — a forced layout inside the tap handler, ~27% of the tap's JS (measured
    // 2026-11-18). Measuring after a show waits for the frame: wheel, pointerdown,
    // revealActive and the mobile server bar all measure for themselves first.
    renderServerRails() {
        const isServers = this.uiNavMode() === 'servers';
        const html = isServers ? this.serverRailHTML() : null;
        for (const rail of this.serverRailElements()) {
            const wasHidden = rail.hidden;
            rail.hidden = !isServers;
            const track = rail.querySelector('.server-rail-track');
            if (!track) continue;
            this.setupServerRail(rail);
            if (!isServers) continue;
            const changed = this.commitListHTML(track, `server-rail:${rail.id}`, html);
            const state = rail.__rail;
            if (!state) continue;
            if (changed) state.measure();
            else if (wasHidden && !state.measurePending) {
                state.measurePending = true;
                requestAnimationFrame(() => { state.measurePending = false; state.measure(); });
            }
            const activeKey = String(this.S.activeServer || '');
            if (isServers && state.lastActive !== activeKey) {
                state.lastActive = activeKey;
                requestAnimationFrame(() => state.revealActive());
            }
        }
    }

    bindServerRailEvents() {
        for (const rail of this.serverRailElements()) {
            if (rail.__railEventsBound) continue;
            rail.__railEventsBound = true;
            rail.addEventListener('click', (e) => {
                const item = e.target.closest('.server-rail-item');
                if (!item) return;
                this.hideServerRailTip();
                if (item.classList.contains('server-create')) { this.openServerModal('create'); return; }
                if (item.classList.contains('server-join')) { this.openJoinCodeModal(); return; }
                if (item.classList.contains('server-public')) { this.openPublicServersModal(); return; }
                const serverId = item.getAttribute('data-server-id');
                if (!serverId) return;
                this.closeChatPanelModals();
                // На телефоне лента — выбор сервера на экране каналов: выбранный
                // сервер «сворачивает» ленту в свою шапку (mobile_server_bar.js),
                // а не уводит в чат.
                if (rail.id === 'serverRailSidebar' && this.isMobileLayout()) {
                    this.outsideInteraction(() => this.selectServerFromMobileBar(serverId));
                    return;
                }
                this.outsideInteraction(() => this.setActiveServer(serverId, { keepMobileList: rail.id === 'serverRailSidebar' }));
            });
            // Настройки сервера и список участников переехали сюда с
            // одиночной кнопки-шестерёнки в шапке (та стояла посреди верхней
            // полосы и терялась там). ПКМ по аватарке сервера — то же место,
            // где пользователь уже ищет действия над сервером.
            rail.addEventListener('contextmenu', (e) => {
                const item = e.target.closest('.server-rail-item[data-server-id]');
                if (!item) return;
                e.preventDefault();
                this.hideServerRailTip();
                const serverId = item.getAttribute('data-server-id');
                if (serverId) this.openServerRailContextMenu(serverId, e.clientX, e.clientY);
            });
        }
    }

    /**
     * «Пригласить»: создаёт приглашение на 7 дней и показывает ссылку с кодом.
     * Право проверяет сервер (can_invite); клиент лишь не предлагает кнопку тем,
     * у кого его нет.
     */
    async inviteToServer(serverId) {
        const server = (this.S.servers || []).find(s => s.id === serverId);
        if (!server) return;
        // Публичная группа или канал уже имеет постоянную ссылку `…/c/@адрес` / `…/g/адрес`:
        // отдаём её, а не одноразовое приглашение `…/server/<код>` на 7 дней.
        const publicLink = server.space?.handle ? String(server.joinLink || '') : '';
        if (publicLink && !/\/server\//.test(publicLink)) {
            const copyPublic = await this.confirmAction({
                title: `Ссылка на «${String(server.name || 'канал')}»`,
                message: publicLink,
                confirmLabel: 'Скопировать ссылку',
                cancelLabel: 'Закрыть',
                danger: false,
            });
            if (!copyPublic) return;
            try {
                await navigator.clipboard.writeText(publicLink);
                this.addLogEntry({ type: 'SUCCESS', msg: 'Ссылка скопирована', ts: new Date().toLocaleTimeString() });
            } catch (e) {
                this.addLogEntry({ type: 'WARN', msg: 'Не удалось скопировать ссылку', ts: new Date().toLocaleTimeString() });
            }
            return;
        }
        let invite = null;
        try {
            const res = await this.apiFetch(this.apiRoutes.servers.invites(serverId), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ max_uses: 0, expires_hours: 168 }),
            });
            if (!res.ok) throw new Error(res.status === 403 ? (server.space ? 'У вас нет права приглашать сюда' : 'У вас нет права приглашать на этот сервер') : (await res.text() || 'Не удалось создать приглашение'));
            invite = await res.json();
        } catch (err) {
            await this.confirmAction({
                title: 'Приглашение не создано',
                message: String(err?.message || 'Не удалось создать приглашение'),
                confirmLabel: 'Понятно',
                cancelLabel: 'Закрыть',
                danger: false,
            });
            return;
        }
        const url = String(invite?.url || '');
        const copy = await this.confirmAction({
            title: `Приглашение на «${String(server.name || 'сервер')}»`,
            message: `${url}\nКод: ${String(invite?.code || '')} · действует 7 дней`,
            confirmLabel: 'Скопировать ссылку',
            cancelLabel: 'Закрыть',
            danger: false,
        });
        if (!copy || !url) return;
        try {
            await navigator.clipboard.writeText(url);
            this.addLogEntry({ type: 'SUCCESS', msg: 'Ссылка-приглашение скопирована', ts: new Date().toLocaleTimeString() });
        } catch (e) {
            this.addLogEntry({ type: 'WARN', msg: 'Не удалось скопировать приглашение', ts: new Date().toLocaleTimeString() });
        }
    }

    closeServerRailContextMenu() {
        const existing = document.getElementById('serverRailContextMenu');
        if (existing) existing.remove();
        if (this._serverRailContextMenuOutsideHandler) {
            document.removeEventListener('click', this._serverRailContextMenuOutsideHandler);
            document.removeEventListener('contextmenu', this._serverRailContextMenuOutsideHandler);
            this._serverRailContextMenuOutsideHandler = null;
        }
        if (this._serverRailContextMenuKeyHandler) {
            document.removeEventListener('keydown', this._serverRailContextMenuKeyHandler, true);
            this._serverRailContextMenuKeyHandler = null;
        }
    }

    // «Казна» — всем участникам (пополнить может любой, распоряжаться — по праву,
    // это решает сервер). Настройки и участники — только владельцу/админу, ровно
    // та же граница, что раньше решала, виден ли #serverSettingsBtn вообще.
    openServerRailContextMenu(serverId, x, y) {
        this.closeServerRailContextMenu();
        const sid = String(serverId || '').trim();
        if (!sid) return;
        const server = (this.S.servers || []).find(s => s.id === sid);
        if (!server) return;
        const canManage = this.canManageServer(server);
        const isOwner = this.normalizeMemberRole(server.myRole || server.my_role || '') === 'owner';
        // Группа и канал — не сервер: без казны, свои названия пунктов (spaces.js).
        const space = server.space || null;
        const isChannel = space?.kind === 'channel';
        const settingsLabel = space ? (isChannel ? 'Управление каналом' : 'Управление группой') : 'Настройки сервера';
        const membersLabel = isChannel ? 'Администраторы' : 'Список участников';
        const leaveLabel = isChannel ? 'Покинуть канал' : (space ? 'Покинуть группу' : 'Покинуть сервер');

        const menu = document.createElement('div');
        menu.id = 'serverRailContextMenu';
        menu.className = 'peer-context-menu';
        menu.setAttribute('role', 'menu');
        menu.tabIndex = -1;
        const spacePinned = !!space && this.isPeerPinned(this.spacePinKey(sid));
        const spaceMuted = !!space && this.isSpaceMuted(server);
        menu.innerHTML = `
            ${space ? `<button type="button" class="peer-context-menu-item" role="menuitem" data-action="pin">
                ${this.uiIcon(spacePinned ? 'pin-off' : 'pin')}<span>${spacePinned ? 'Открепить' : 'Закрепить'}</span>
            </button>
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="mute">
                ${this.uiIcon(spaceMuted ? 'bell' : 'bell-off')}<span>${spaceMuted ? 'Включить уведомления' : 'Заглушить уведомления'}</span>
            </button>` : ''}
            ${space ? (isChannel && !isOwner ? `<button type="button" class="peer-context-menu-item" role="menuitem" data-action="donate">
                ${this.uiIcon('coin')}<span>Поддержать канал</span>
            </button>` : '') : `<button type="button" class="peer-context-menu-item" role="menuitem" data-action="treasury">
                ${this.uiIcon('coin')}<span>Казна</span>
            </button>`}
            ${server.canInvite || canManage ? `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="invite">
                ${this.uiIcon('user-plus')}<span>Пригласить</span>
            </button>` : ''}
            ${canManage ? `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="settings">
                ${this.uiIcon('gear')}<span>${this.esc(settingsLabel)}</span>
            </button>
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="members">
                ${this.uiIcon('user')}<span>${this.esc(membersLabel)}</span>
            </button>` : ''}
            ${!isOwner ? `
            <button type="button" class="peer-context-menu-item is-danger" role="menuitem" data-action="leave">
                ${this.uiIcon('close')}<span>${this.esc(leaveLabel)}</span>
            </button>` : ''}
        `;
        document.body.appendChild(menu);

        // Тот же разворот от курсора с зажимом в окно, что у контекстного
        // меню контакта (openContactContextMenu) — offsetWidth/Height, а не
        // getBoundingClientRect(), по той же причине: первый кадр ещё под
        // анимацией появления (scale(.965)).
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

        menu.querySelector('[data-action="pin"]')?.addEventListener('click', () => {
            this.closeServerRailContextMenu();
            this.togglePinPeer(this.spacePinKey(sid));
        });
        menu.querySelector('[data-action="mute"]')?.addEventListener('click', () => {
            this.closeServerRailContextMenu();
            this.toggleMuteSpace(sid);
        });
        menu.querySelector('[data-action="treasury"]')?.addEventListener('click', () => {
            this.closeServerRailContextMenu();
            this.openTreasuryModal(sid);
        });
        menu.querySelector('[data-action="donate"]')?.addEventListener('click', () => {
            this.closeServerRailContextMenu();
            this.openTreasuryModal(sid);
        });
        menu.querySelector('[data-action="invite"]')?.addEventListener('click', () => {
            this.closeServerRailContextMenu();
            this.inviteToServer(sid);
        });
        menu.querySelector('[data-action="settings"]')?.addEventListener('click', () => {
            this.closeServerRailContextMenu();
            this.openServerModal('edit', sid, 'overview');
        });
        menu.querySelector('[data-action="members"]')?.addEventListener('click', () => {
            this.closeServerRailContextMenu();
            this.openServerModal('edit', sid, 'members');
        });
        menu.querySelector('[data-action="leave"]')?.addEventListener('click', async () => {
            this.closeServerRailContextMenu();
            const confirmed = await this.confirmAction({
                title: space ? (isChannel ? 'Покинуть канал?' : 'Покинуть группу?') : 'Покинуть сервер?',
                message: `Вы выйдете из ${space ? (isChannel ? 'канала' : 'группы') : 'сервера'} «${server.name}». Чтобы вернуться, понадобится ${space && server.joinLink ? 'ссылка или ' : ''}новое приглашение.`,
                confirmLabel: leaveLabel,
            });
            if (!confirmed) return;
            try {
                await this.leaveServerMembership(server);
            } catch (err) {
                this.showToast?.({ title: leaveLabel, text: err?.message || 'Не удалось выйти', tone: 'error' });
                this.addLogEntry({ type: 'WARN', msg: err?.message || 'Не удалось покинуть сервер', ts: new Date().toLocaleTimeString() });
            }
        });

        const items = () => Array.from(menu.querySelectorAll('.peer-context-menu-item'));
        const keyHandler = (evt) => {
            if (!menu.isConnected) return;
            if (evt.key === 'Escape') {
                evt.preventDefault();
                this.closeServerRailContextMenu();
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
        this._serverRailContextMenuKeyHandler = keyHandler;
        document.addEventListener('keydown', keyHandler, true);
        menu.focus({ preventScroll: true });

        const outsideHandler = (evt) => {
            if (menu.contains(evt.target)) return;
            this.closeServerRailContextMenu();
        };
        this._serverRailContextMenuOutsideHandler = outsideHandler;
        // Тик отложен по той же причине, что у openContactContextMenu: иначе
        // тот же contextmenu, что открыл меню, сразу же его и закрывает.
        setTimeout(() => {
            document.addEventListener('click', outsideHandler);
            document.addEventListener('contextmenu', outsideHandler);
        }, 0);
    }

    // --- tooltip -------------------------------------------------------------
    // One element on <body>, positioned fixed: the rail clips its own overflow
    // (that is how it scrolls), so a tooltip inside it would be cut off.

    serverRailTipElement() {
        let tip = document.getElementById('serverRailTip');
        if (!tip) {
            tip = document.createElement('div');
            tip.id = 'serverRailTip';
            tip.className = 'server-rail-tip';
            tip.setAttribute('role', 'tooltip');
            document.body.appendChild(tip);
        }
        return tip;
    }

    showServerRailTip(item) {
        const label = item?.getAttribute('data-rail-tip');
        if (!label) return;
        const tip = this.serverRailTipElement();
        tip.textContent = label;
        const rect = item.getBoundingClientRect();
        const width = tip.offsetWidth;
        const half = width / 2;
        const center = Math.max(half + 8, Math.min(window.innerWidth - half - 8, rect.left + rect.width / 2));
        tip.style.left = `${Math.round(center)}px`;
        tip.style.top = `${Math.round(rect.bottom + 8)}px`;
        tip.classList.add('visible');
    }

    hideServerRailTip() {
        document.getElementById('serverRailTip')?.classList.remove('visible');
    }

    // --- physics -------------------------------------------------------------
    // The rail does not use native overflow scrolling: native scroll has no
    // overshoot on desktop and no mouse dragging at all. Position lives in the
    // track's transform; a rAF loop coasts it with friction and springs it back
    // when it has flown past an edge.

    setupServerRail(rail) {
        if (!rail || rail.__rail) return;
        const track = rail.querySelector('.server-rail-track');
        if (!track) return;
        const reduceMotion = !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

        // The wheel coasts a little and barely flies past the edge; a mouse or
        // finger fling carries noticeably further and stretches further.
        const WHEEL = { friction: 0.86, overshoot: 26 };
        const DRAG = { friction: 0.94, overshoot: 70 };
        const SPRING = 0.16;
        const EDGE_DAMPING = 0.62;
        const DRAG_THRESHOLD = 4;
        const MAX_VELOCITY = 70;

        const st = {
            x: 0,
            v: 0,
            max: 0,
            raf: 0,
            glide: null,
            lastTs: 0,
            mode: WHEEL,
            target: null,
            lastActive: null,
            press: null,
            dragging: false,
            suppressClick: false,
        };

        const apply = () => {
            track.style.transform = `translate3d(${(-st.x).toFixed(2)}px, 0, 0)`;
            rail.classList.toggle('can-scroll-left', st.x > 1);
            rail.classList.toggle('can-scroll-right', st.x < st.max - 1);
        };

        st.measure = () => {
            st.max = Math.max(0, track.scrollWidth - rail.clientWidth);
            rail.classList.toggle('is-scrollable', st.max > 0);
            if (!st.raf && !st.glide && !st.dragging) {
                st.x = Math.max(0, Math.min(st.max, st.x));
            }
            apply();
        };

        // Остановить ленту там, где она сейчас: и пружину (rAF), и точный твин (glideTo).
        // Твин идёт в композиторе, и st.x на это время уже равен цели, — текущее место
        // считается по той же кривой.
        const halt = () => {
            if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; st.lastTs = 0; }
            const glide = st.glide;
            if (!glide) return;
            st.glide = null;
            const t = Math.max(0, Math.min(1, Number(glide.anim.currentTime || 0) / glide.duration));
            st.x = glide.from + (glide.target - glide.from) * (1 - Math.pow(1 - t, 3));
            glide.anim.cancel();
        };

        // Past an edge the finger pulls with diminishing effect, so the track can
        // be stretched but never dragged away.
        const rubber = (value, limit) => {
            if (value >= 0 && value <= st.max) return value;
            const over = value < 0 ? -value : value - st.max;
            const eased = limit * (1 - 1 / (over / limit * 0.55 + 1));
            return value < 0 ? -eased : st.max + eased;
        };

        const step = (ts) => {
            const dt = st.lastTs ? Math.min(48, ts - st.lastTs) : 16.67;
            st.lastTs = ts;
            const k = dt / 16.67;

            if (st.target !== null) {
                const diff = st.target - st.x;
                st.x += diff * Math.min(1, 0.2 * k);
                if (Math.abs(diff) < 0.5) {
                    st.x = st.target;
                    st.target = null;
                }
            } else {
                const past = st.x < 0 ? st.x : (st.x > st.max ? st.x - st.max : 0);
                if (past !== 0) {
                    st.v *= Math.pow(EDGE_DAMPING, k);
                    st.v -= past * SPRING * k;
                } else {
                    st.v *= Math.pow(st.mode.friction, k);
                }
                const before = st.x;
                st.x += st.v * k;
                // Hard cap on how far the momentum may carry past an edge.
                const limit = st.mode.overshoot;
                if (st.x < -limit) { st.x = -limit; st.v = Math.max(0, st.v); }
                if (st.x > st.max + limit) { st.x = st.max + limit; st.v = Math.min(0, st.v); }
                // Coming back from past an edge, stop AT the edge. The spring's return
                // velocity otherwise carried on under ordinary friction and parked the
                // rail tens of pixels inside, as if it had bounced off the wall.
                if (before > st.max && st.x <= st.max) { st.x = st.max; st.v = 0; }
                if (before < 0 && st.x >= 0) { st.x = 0; st.v = 0; }
                const nowPast = st.x < 0 ? st.x : (st.x > st.max ? st.x - st.max : 0);
                if (Math.abs(st.v) < 0.05 && Math.abs(nowPast) < 0.5) {
                    st.x = Math.max(0, Math.min(st.max, st.x));
                    st.v = 0;
                }
            }
            apply();
            // Keep running while the rail is past an edge even at zero velocity: the
            // overshoot cap zeroes it right at the peak, and stopping there left the
            // rail stuck beyond its end with no spring to bring it back.
            const pastEdge = st.x < 0 || st.x > st.max;
            if (st.target !== null || st.v !== 0 || pastEdge) {
                st.raf = requestAnimationFrame(step);
            } else {
                st.raf = 0;
                st.lastTs = 0;
            }
        };

        const run = () => {
            if (reduceMotion) {
                st.x = Math.max(0, Math.min(st.max, st.target ?? (st.x + st.v * 8)));
                st.v = 0;
                st.target = null;
                apply();
                return;
            }
            if (st.glide) halt();
            if (!st.raf) {
                st.lastTs = 0;
                st.raf = requestAnimationFrame(step);
            }
        };

        st.clamp = (value) => Math.max(0, Math.min(st.max, value));

        // Общий переход «шапка сервера ↔ лента» на телефоне (mobile_server_bar.js)
        // ставит ленту так, чтобы аватарка сервера оказалась ровно там, где была в
        // шапке, — в том числе за краем ленты — и затем ведёт её за точное время.
        // Своим твином, а не пружиной step(): у пружины время возврата не
        // ограничено, а переход вместе с заменой каналов длится ровно 500 мс.
        // Касание ленты (pointerdown) его прерывает — halt().
        st.placeAt = (value) => {
            halt();
            st.v = 0;
            st.target = null;
            st.x = value;
            apply();
        };

        st.glideTo = (target, durationMs, done) => {
            halt();
            st.v = 0;
            st.target = null;
            const from = st.x;
            if (reduceMotion || !(durationMs > 0) || Math.abs(target - from) < 0.5 || typeof track.animate !== 'function') {
                st.x = target;
                apply();
                done?.();
                return;
            }
            // Web Animation, а не rAF: в эти же 500 мс главный поток перерисовывает каналы
            // нового сервера, и твин по кадрам вставал вместе с ним. (1/3,1)-(2/3,1) — это
            // ровно 1-(1-t)³, по ней же halt() находит место прерванной ленты.
            const at = (x) => ({ transform: `translate3d(${(-x).toFixed(2)}px, 0, 0)` });
            const anim = track.animate([at(from), at(target)],
                { duration: durationMs, easing: 'cubic-bezier(.33333, 1, .66667, 1)' });
            const glide = { anim, from, target, duration: durationMs };
            st.glide = glide;
            st.x = target;
            apply();
            anim.onfinish = () => {
                if (st.glide !== glide) return;
                st.glide = null;
                done?.();
            };
        };

        st.revealActive = () => {
            st.measure();
            const item = track.querySelector('.server-rail-item.active');
            if (!item || st.max <= 0 || st.dragging) return;
            const pad = 16;
            const left = item.offsetLeft;
            const right = left + item.offsetWidth;
            const view = rail.clientWidth;
            let target = null;
            if (left - pad < st.x) target = left - pad;
            else if (right + pad > st.x + view) target = right + pad - view;
            if (target === null) return;
            st.v = 0;
            st.target = Math.max(0, Math.min(st.max, target));
            run();
        };

        rail.addEventListener('wheel', (e) => {
            st.measure();
            if (st.max <= 0) return;
            const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? rail.clientWidth : 1);
            const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit;
            if (!delta) return;
            e.preventDefault();
            this.hideServerRailTip();
            st.target = null;
            st.mode = WHEEL;
            st.v = Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, st.v + delta * 0.16));
            run();
        }, { passive: false });

        rail.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            // Measured while a coast is still running, so a rail caught past its
            // edge is not first snapped back (measure only clamps a resting rail).
            st.measure();
            // Grabbing a coasting rail stops it where it is, like a real one — and
            // it has to stop HERE, not once the drag threshold is crossed: the
            // offset and pointer origin are fixed at this moment, and a drag
            // measured from a later origin loses every pixel travelled before it.
            halt();
            apply();
            st.v = 0;
            st.target = null;
            st.press = {
                id: e.pointerId,
                startX: e.clientX,
                startOffset: st.x,
                samples: [{ t: e.timeStamp, x: e.clientX }],
            };
        });

        rail.addEventListener('pointermove', (e) => {
            if (e.pointerType === 'mouse' && !st.press) {
                const item = e.target.closest?.('.server-rail-item');
                if (item && !st.dragging) this.showServerRailTip(item);
            }
            const press = st.press;
            if (!press || press.id !== e.pointerId) return;
            const dx = e.clientX - press.startX;
            if (!st.dragging) {
                if (Math.abs(dx) < DRAG_THRESHOLD || st.max <= 0) return;
                // Origin and offset stay where pointerdown put them (the coast was
                // stopped there too): the pixels travelled before the threshold
                // belong to the drag, and resetting here dropped them.
                st.dragging = true;
                rail.classList.add('dragging');
                this.hideServerRailTip();
                try { rail.setPointerCapture(e.pointerId); } catch (_) {}
            }
            st.x = rubber(press.startOffset - (e.clientX - press.startX), DRAG.overshoot);
            apply();
            press.samples.push({ t: e.timeStamp, x: e.clientX });
            while (press.samples.length > 2 && e.timeStamp - press.samples[0].t > 90) press.samples.shift();
        });

        const release = (e, fling) => {
            const press = st.press;
            if (!press || press.id !== e.pointerId) return;
            st.press = null;
            if (!st.dragging) return;
            st.dragging = false;
            rail.classList.remove('dragging');
            try { rail.releasePointerCapture(e.pointerId); } catch (_) {}
            // The pointerup of a drag is followed by a click on whatever avatar the
            // pointer ended on; that click is not a choice.
            st.suppressClick = true;
            setTimeout(() => { st.suppressClick = false; }, 0);
            const first = press.samples[0];
            const last = press.samples[press.samples.length - 1];
            const dt = Math.max(1, last.t - first.t);
            const pxPerFrame = fling && e.timeStamp - last.t < 80 ? -((last.x - first.x) / dt) * 16.67 : 0;
            st.mode = DRAG;
            st.v = Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, pxPerFrame));
            run();
        };
        rail.addEventListener('pointerup', (e) => release(e, true));
        rail.addEventListener('pointercancel', (e) => release(e, false));
        rail.addEventListener('click', (e) => {
            if (!st.suppressClick) return;
            e.preventDefault();
            e.stopPropagation();
        }, true);

        rail.addEventListener('pointerleave', (e) => {
            if (e.pointerType === 'mouse') this.hideServerRailTip();
        });
        rail.addEventListener('focusin', (e) => {
            const item = e.target.closest?.('.server-rail-item');
            // Подсказка по фокусу — только с клавиатуры (см. modules/focus_modality.js).
            const keyboard = window.ZaliFocusModality ? window.ZaliFocusModality.isKeyboard() : true;
            if (item && keyboard && e.target.matches?.(':focus-visible')) this.showServerRailTip(item);
        });
        rail.addEventListener('focusout', () => this.hideServerRailTip());

        if (typeof ResizeObserver === 'function') {
            new ResizeObserver(() => st.measure()).observe(rail);
        }
        rail.__rail = st;
        st.measure();
    }
});
