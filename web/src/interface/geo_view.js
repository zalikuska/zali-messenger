// --- ZaliInterface: экран «Карта». ---
// Часть класса ZaliInterface (см. web/src/interface.js). Данные и шифрование — geo.js,
// движок карты — modules/geo_map.js, сервер — server/src/geo.rs.
//
// Экран — карта на всю область и поверх неё плавающая панель кругов (на телефоне —
// нижний лист): приглашения, мои круги, кто в них делится и до какого времени, кнопка
// «Делиться» со сроком. На карте — я (сплошной акцент: «моё») и люди, которые делятся со
// мной; одного человека из нескольких кругов рисуем один раз, по самой свежей точке.

const GEO_VIEW_KEY = 'zali_geo_view_v1';
/** Свёрнута ли панель кругов на компьютере (на телефоне это нижний лист — там своё). */
const GEO_PANEL_COLLAPSED_KEY = 'zali_geo_panel_collapsed_v1';
/** Точка старше этого рисуется приглушённой: человек делится, но устройство молчит. */
const GEO_STALE_MS = 5 * 60 * 1000;
/** Устройства человека «вместе», если точки ближе этого (или их погрешностей). */
const GEO_DEVICE_NEAR_M = 150;
/** Устройство, молчащее на столько дольше самого свежего, на карте не показывается. */
const GEO_DEVICE_STALE_MS = 2 * 60 * 60 * 1000;
const GEO_SHARE_OPTIONS = [
    { label: '15 минут', ms: 15 * 60 * 1000 },
    { label: '1 час', ms: 60 * 60 * 1000 },
    { label: '8 часов', ms: 8 * 60 * 60 * 1000 },
    { label: 'Пока не выключу', ms: null },
];

ZaliMixin(ZaliInterface, class {

    geoViewActive() {
        return !!document.getElementById('viewMap')?.classList.contains('active');
    }

    openMapView() {
        this.collapseAddonForNavigation?.();
        this.closeProfileSideForNavigation?.();
        this.closeCoinOverlaysForNavigation?.();
        for (const id of ['viewChat', 'viewHub', 'viewSettings', 'viewZaliCoin']) {
            document.getElementById(id)?.classList.remove('active');
        }
        this.collapseActiveCallView?.();
        this.mobileHubPushReset?.();
        // Открытая однажды карта дальше стоит за краем готовой, как Хаб и ZaliCoin (style.css: .is-warm).
        document.getElementById('viewMap')?.classList.add('active', 'is-warm');
        this.syncRingingCallPlacement?.();
        const tbChat = document.getElementById('tbChat');
        if (tbChat) tbChat.textContent = 'Карта';
        this.closeMobileSidebar?.({ parkNow: true });
        this.renderHubSegmentNav?.();
        this.syncMobileChrome?.();
        this.renderVoiceCallStrip?.();
        this.syncSidebarPanel?.();
        // Карта ещё не создана: MapLibre — мегабайт разбора и запуск WebGL, 300–500 мс главного
        // потока. В обработчике касания это съедало весь въезд экрана.
        const start = () => {
            if (!this.geoViewActive()) return;
            this.geoEnsureMap()?.schedule();
            this.renderGeoView();
            void this.geoRefresh();
            this.geoSyncWatch();
        };
        if (this.geo?.map) start();
        else this.afterMobileTransition(start);
    }

    /** Другой экран открывается — карта уходит (зовут openChatView/openHubView/… в mobile.js). */
    hideMapViewForNavigation() {
        const view = document.getElementById('viewMap');
        if (!view?.classList.contains('active')) return;
        view.classList.remove('active');
        this.geoPlacePanel();
        this.geoOnViewHidden();
    }

    /** Меню карты на компьютере — в левой колонке вместо списка диалогов (решение
     *  пользователя 2026-12-19), на телефоне — шторка поверх карты, как раньше. */
    geoPlacePanel() {
        const panel = document.getElementById('geoPanel');
        const sidebar = document.querySelector('.sidebar');
        const home = document.querySelector('#viewMap .gm-view');
        if (!panel || !sidebar || !home) return;
        const inSidebar = this.geoViewActive() && !this.isMobileLayout?.();
        if (inSidebar && panel.parentElement !== sidebar) {
            sidebar.insertBefore(panel, document.getElementById('sidebarSettings')?.nextSibling || null);
        } else if (!inSidebar && panel.parentElement !== home) {
            home.appendChild(panel);
        }
        panel.classList.toggle('is-in-sidebar', inSidebar);
        document.body.toggleAttribute('data-geo-sidebar', inSidebar);
    }

    /** Ушли с экрана карты — слежка за позицией остаётся только ради шаринга. */
    geoOnViewHidden() {
        this.geoCloseMenu();
        this.geoStopPlacing();
        if (this.geo) this.geoSyncWatch();
    }

    // ---- Карта -------------------------------------------------------------------------

    geoEnsureMap() {
        const geo = this.geoInit();
        const root = document.getElementById('geoMap');
        if (!root || !window.ZaliGeoMap) return null;
        if (geo.map && geo.map.root === root) {
            geo.map.measure();
            return geo.map;
        }
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem(GEO_VIEW_KEY) || 'null'); } catch (e) {}
        geo.hadSavedView = !!saved;
        geo.map = new window.ZaliGeoMap(root, {
            loadTile: (z, x, y) => this.geoLoadTile(z, x, y),
            peekTile: (z, x, y) => this.geoPeekTile(z, x, y),
            vector: window.ZaliLazy ? {
                load: () => this.geoVectorLoad(),
                style: () => this.geoVectorStyle(),
                transformRequest: (url) => this.geoVectorTransformRequest(url),
            } : null,
            onBasemap: (kind) => this.geoOnBasemap(kind),
            center: saved ? { lat: saved.lat, lon: saved.lon } : undefined,
            zoom: saved?.zoom,
            // Телефон: с карты ушли или экраны едут — её кадр (первый — больше 100 мс) отнял бы такты у движения.
            paused: () => {
                if (!this.isMobileLayout?.()) return '';
                if (!this.geoViewActive()) return 'hidden';
                return this.mobileInTransition?.() ? 'busy' : '';
            },
            onViewChange: (view) => {
                geo.userMoved = true;
                try { localStorage.setItem(GEO_VIEW_KEY, JSON.stringify(view)); } catch (e) {}
            },
            onMapClick: (at) => {
                // Постановка метки: тап по карте переносит перекрестие туда.
                if (geo.placing) { geo.map?.animateTo({ lat: at.lat, lon: at.lon, zoom: geo.map.zoom }, 220); return; }
                geo.selectedMark = '';
                this.geoSelectPerson(null);
            },
        });
        this.geoAttachTrailLayer(geo.map);
        this.bindGeoView();
        return geo.map;
    }

    /** Тема векторной подложки — та же светлота, что у интерфейса (`data-appearance`). */
    geoVectorStyle() {
        const light = document.documentElement.getAttribute('data-appearance') === 'light';
        const key = light ? 'light' : 'dark';
        // Стиль с подставленными адресами — один объект на тему: сравнение `next === last`
        // в наблюдателе темы держится на том, что объект тот же.
        const geo = this.geoInit();
        if (!geo.vectorStyles) geo.vectorStyles = {};
        if (!geo.vectorStyles[key] && window.ZaliGeoStyles?.[key]) {
            geo.vectorStyles[key] = this.geoVectorStyleFor(window.ZaliGeoStyles[key]);
        }
        return geo.vectorStyles[key] || null;
    }

    /** Подложка определилась: подпись прав и слежка за сменой темы. */
    geoOnBasemap(kind) {
        const geo = this.geo;
        document.querySelector('#viewMap [data-gm-vector-credit]')?.toggleAttribute('hidden', kind !== 'vector');
        if (kind !== 'vector' || geo?.themeObserver) return;
        let last = this.geoVectorStyle();
        geo.themeObserver = new MutationObserver(() => {
            const next = this.geoVectorStyle();
            if (next === last) return;
            last = next;
            geo.map?.setVectorStyle(next);
        });
        geo.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-appearance'] });
    }

    bindGeoView() {
        const view = document.getElementById('viewMap');
        if (!view || view.dataset.geoBound) return;
        view.dataset.geoBound = '1';
        // Панель на компьютере живёт в левой колонке (geoPlacePanel), вне #viewMap: свои
        // обработчики, а у экрана карты клики изнутри панели не считаются второй раз.
        const panel = document.getElementById('geoPanel');
        panel?.addEventListener('click', (e) => this.onGeoViewClick(e));
        if (panel) this.bindGeoSheetSwipe(panel);
        view.addEventListener('click', (e) => {
            if (panel && panel.contains(e.target)) return;
            this.onGeoViewClick(e);
        });
        view.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && (this.geo?.menu || this.geo?.placing)) {
                e.preventDefault();
                if (!this.geoCloseMenu()) this.geoStopPlacing();
            }
        });
    }

    onGeoViewClick(e) {
        const person = e.target.closest('[data-geo-person]');
        if (person) {
            this.geoSelectPerson(person.getAttribute('data-geo-person'));
            return;
        }
        const markEl = e.target.closest('[data-geo-mark]');
        if (markEl) {
            this.geoSelectMark(markEl.getAttribute('data-geo-mark'));
            return;
        }
        const btn = e.target.closest('[data-geo-act]');
        if (!btn) {
            if (this.geo?.menu && !e.target.closest('.gm-menu')) this.geoCloseMenu();
            return;
        }
        const act = btn.getAttribute('data-geo-act');
        const circleId = btn.closest('[data-geo-circle]')?.getAttribute('data-geo-circle') || '';
        const geo = this.geoInit();
        const run = (promise) => Promise.resolve(promise).catch((err) => this.geoToast(err));
        if (this.onGeoMarkAction(act, btn)) return;
        switch (act) {
            case 'zoom-in': geo.map?.zoomBy(1); break;
            case 'zoom-out': geo.map?.zoomBy(-1); break;
            case 'locate': this.geoLocateMe(); break;
            case 'new': this.openGeoCircleDialog(); break;
            case 'sheet-menu': this.outsideInteraction(() => this.geoSetSheet(this.geoSheetState() === 'closed' ? 'peek' : 'closed')); break;
            case 'sheet': if (Date.now() - (this._geoSheetSwiped || 0) > 400) this.outsideInteraction(() => this.geoToggleSheet()); break;
            case 'collapse': this.geoTogglePanelCollapsed(); break;
            case 'toggle':
                geo.expanded = geo.expanded === circleId ? '' : circleId;
                this.renderGeoView();
                this.geoFocusCircle(circleId);
                break;
            case 'share-menu': this.geoOpenShareMenu(btn, circleId); break;
            case 'share': {
                const raw = btn.getAttribute('data-geo-ms');
                this.geoCloseMenu();
                run(this.geoStartShare(circleId, raw === 'null' ? null : Number(raw)));
                break;
            }
            case 'stop': this.geoCloseMenu(); run(this.geoStopShare(circleId)); break;
            case 'trail': {
                const on = btn.getAttribute('data-geo-on') === '1';
                this.geoCloseMenu();
                run(this.geoSetTrail(circleId, on));
                break;
            }
            case 'accept': run(this.geoAccept(circleId)); break;
            case 'decline': run(this.geoLeave(circleId)); break;
            case 'leave': void this.geoConfirmLeave(circleId); break;
            case 'invite': this.openGeoCircleDialog({ inviteTo: circleId }); break;
            case 'kick': void this.geoConfirmKick(circleId, btn.getAttribute('data-geo-user')); break;
            case 'show-person': this.geoSelectPerson(btn.getAttribute('data-geo-user'), { center: true }); break;
            default: break;
        }
    }

    geoToast(err) {
        this.showToast?.({ title: 'Карта', text: String(err?.message || err || 'Не получилось'), tone: 'error' });
    }

    geoLocateMe() {
        const geo = this.geoInit();
        if (!this.geoSupported()) {
            this.showToast?.({ title: 'Карта', text: 'Это устройство не сообщает геопозицию.' });
            return;
        }
        if (geo.myPos) {
            geo.map?.fitPoints([geo.myPos], { padding: this.geoMapInsets() });
            return;
        }
        geo.locateWanted = true;
        this.geoSyncWatch();
        if (geo.geoError === 'denied') {
            this.showToast?.({ title: 'Карта', text: 'Доступ к геопозиции запрещён — разрешите его в настройках браузера или системы.' });
        }
    }

    /** Показать на карте всех из круга (и меня). */
    geoFocusCircle(circleId) {
        const geo = this.geoInit();
        if (!circleId || !geo.map) return;
        const pts = [];
        for (const [key, p] of geo.people) if (key.startsWith(`${circleId}|`)) pts.push(p);
        if (!pts.length) return;
        if (geo.myPos) pts.push(geo.myPos);
        geo.map.fitPoints(pts, { padding: this.geoMapInsets() });
    }

    /** Сколько карты закрывает панель кругов: на компьютере — слева, на телефоне — снизу. */
    geoMapInsets() {
        const map = document.getElementById('geoMap')?.getBoundingClientRect();
        const panel = document.getElementById('geoPanel')?.getBoundingClientRect();
        const base = { top: 72, right: 72, bottom: 72, left: 72 };
        if (!map || !panel || !panel.width || panel.classList.contains('is-in-sidebar')) return base;
        if (this.isMobileLayout?.()) return { ...base, bottom: Math.max(72, map.bottom - panel.top + 72) };
        return { ...base, left: Math.max(72, panel.right - map.left + 48) };
    }

    geoSelectPerson(username, { center = false } = {}) {
        const geo = this.geoInit();
        geo.selected = username || '';
        if (center && username) {
            const p = this.geoPersonPoint(username);
            if (p) geo.map?.fitPoints([p], { padding: this.geoMapInsets() });
        }
        this.renderGeoMarkers();
    }

    geoPanelCollapsed() {
        if (this._geoPanelCollapsed === undefined) {
            try { this._geoPanelCollapsed = localStorage.getItem(GEO_PANEL_COLLAPSED_KEY) === '1'; } catch (e) { this._geoPanelCollapsed = false; }
        }
        return this._geoPanelCollapsed;
    }

    /** Свернуть/развернуть панель кругов (компьютер): карта на весь экран, в углу — плашка «Карта». */
    geoTogglePanelCollapsed() {
        this._geoPanelCollapsed = !this.geoPanelCollapsed();
        try { localStorage.setItem(GEO_PANEL_COLLAPSED_KEY, this._geoPanelCollapsed ? '1' : '0'); } catch (e) {}
        this.renderGeoPanel();
        document.querySelector('#geoPanel [data-geo-act="collapse"]')?.focus({ preventScroll: true });
    }

    /** Телефон: лист меню карты — 'closed' (только заголовок), 'peek' (по умолчанию), 'open'.
     *  Тап по ручке: peek ⇄ open, из closed — в peek; свайп по ручке или заголовку — шаг
     *  вниз/вверх; «назад» — свернуть до заголовка (2026-12-19: лист нельзя было убрать). */
    geoSheetState() {
        const panel = document.getElementById('geoPanel');
        if (!panel) return 'peek';
        if (panel.classList.contains('is-open')) return 'open';
        return panel.classList.contains('is-closed') ? 'closed' : 'peek';
    }

    geoSetSheet(state) {
        const panel = document.getElementById('geoPanel');
        if (!panel) return;
        const prev = this.geoSheetState();
        const animate = prev !== state && prev !== 'closed'
            && this.isMobileLayout?.() && !panel.classList.contains('is-in-sidebar')
            && !document.hidden && !this.motionReduced?.() && typeof panel.animate === 'function';
        const from = animate ? panel.getBoundingClientRect().top : 0;
        this._geoSheetSettle?.();
        panel.classList.toggle('is-open', state === 'open');
        panel.classList.toggle('is-closed', state === 'closed');
        panel.querySelector('[data-geo-act="sheet"]')?.setAttribute('aria-expanded', String(state === 'open'));
        if (animate) this.geoAnimateSheet(panel, from, state);
    }

    /**
     * Лист прижат к низу, и содержимое в нём идёт сверху, поэтому рост высоты неотличим от
     * сдвига листа полной высоты: раскладка — один раз, едет transform в композиторе.
     * Переход max-height пересчитывал раскладку листа каждый кадр, пока под ним рисуется
     * карта. При сворачивании лист до конца движения держит полную высоту (.is-folding),
     * иначе снизу открылась бы дыра.
     */
    geoAnimateSheet(panel, from, state) {
        // Место листа без transform: у закрытого класс is-closed уже сдвинул его за край.
        const top = () => panel.offsetParent.getBoundingClientRect().top + panel.offsetTop;
        const closing = state === 'closed';
        const rest = closing ? 0 : top();
        if (!closing && Math.abs(rest - from) < 1) return;
        // Класс — до первого чтения места: он же снимает CSS-переход transform, спорящий с нашим.
        const folding = state !== 'open';
        if (folding) panel.classList.add('is-folding');
        const base = folding ? top() : rest;
        const to = closing ? '100%' : `${rest - base}px`;
        const anim = panel.animate(
            [{ transform: `translateY(${from - base}px)` }, { transform: `translateY(${to})` }],
            { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' },
        );
        const settle = () => {
            if (this._geoSheetSettle !== settle) return;
            this._geoSheetSettle = null;
            anim.cancel();
            panel.classList.remove('is-folding');
        };
        this._geoSheetSettle = settle;
        anim.onfinish = settle;
    }

    geoToggleSheet() {
        this.geoSetSheet(this.geoSheetState() === 'peek' ? 'open' : 'peek');
    }

    geoStepSheet(dir) {
        const order = ['closed', 'peek', 'open'];
        const i = order.indexOf(this.geoSheetState());
        this.geoSetSheet(order[Math.max(0, Math.min(2, i + dir))]);
    }

    bindGeoSheetSwipe(panel) {
        let start = null;
        panel.addEventListener('pointerdown', (e) => {
            if (!this.isMobileLayout?.() || panel.classList.contains('is-in-sidebar')) return;
            if (!e.target.closest('.gm-sheet-handle, .gm-head') || e.target.closest('.gm-head button')) return;
            start = { y: e.clientY, id: e.pointerId };
        });
        const end = (e) => {
            if (!start || e.pointerId !== start.id) return;
            const dy = e.clientY - start.y;
            start = null;
            if (Math.abs(dy) < 28) return;
            this._geoSheetSwiped = Date.now();
            this.geoStepSheet(dy > 0 ? -1 : 1);
        };
        panel.addEventListener('pointerup', end);
        panel.addEventListener('pointercancel', () => { start = null; });
    }

    // ---- Отрисовка -----------------------------------------------------------------------

    renderGeoView({ peopleOnly = false } = {}) {
        if (!this.geo) return;
        // Вкладка «Карта» остаётся открытой и в свёрнутом приложении — рисовать (и качать
        // тайлы) там незачем; на возврате рисует onNativeAppFocusChange.
        if (!this.geoViewActive() || this.isPhoneInBackground?.()) return;
        const geo = this.geo;
        // Первая своя точка и нет сохранённого вида — встать на неё.
        if (geo.myPos && geo.map && ((!geo.hadSavedView && !geo.userMoved && !geo.centeredOnce) || geo.locateWanted)) {
            geo.centeredOnce = true;
            geo.locateWanted = false;
            geo.map.fitPoints([geo.myPos], { padding: this.geoMapInsets(), animate: !!geo.userMoved });
        }
        this.geoPlacePanel();
        this.renderGeoMarkers();
        if (!peopleOnly) this.renderGeoPanel();
        this.geoSyncTicker();
    }

    /** Свежайшая точка человека по всем кругам и устройствам. */
    geoPersonPoint(username) {
        let best = null;
        for (const [key, p] of this.geo?.people || []) {
            if (key.split('|')[1] !== username) continue;
            if (!best || p.at > best.at) best = p;
        }
        return best;
    }

    /**
     * Где показать человека: одна точка, если все его устройства рядом (или устройство одно),
     * иначе — точка на каждое устройство со значком телефона/ноутбука/ПК (2026-12-19).
     * Устройство, молчащее на 2 ч дольше самого свежего, не показывается: оставленный дома
     * ноутбук не должен спорить с телефоном в кармане.
     */
    geoPersonPlaces(points) {
        const list = [...points].sort((a, b) => b.at - a.at);
        const fresh = list[0];
        const live = list.filter(p => fresh.at - p.at <= GEO_DEVICE_STALE_MS);
        const dist = window.ZaliGeoMap?.distance;
        const together = live.length < 2 || !dist
            || live.every(p => dist(fresh, p) <= Math.max(GEO_DEVICE_NEAR_M, (fresh.acc || 0) + (p.acc || 0)));
        return together ? [{ p: fresh, split: false }] : live.map(p => ({ p, split: true }));
    }

    geoDeviceBadge(kind) {
        const icons = {
            phone: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 17.5h2"/></svg>',
            laptop: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M3 19h18"/></svg>',
            pc: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M9 20h6M12 16v4"/></svg>',
        };
        return icons[kind] ? `<span class="gm-dev" data-kind="${this.esc(kind)}">${icons[kind]}</span>` : '';
    }

    renderGeoMarkers() {
        const geo = this.geo;
        const map = geo?.map;
        if (!map) return;
        const wanted = new Set();
        // человек → устройство → свежайшая точка по всем кругам
        const people = new Map();
        for (const [key, p] of geo.people) {
            const [, user = '', device = ''] = key.split('|');
            if (!people.has(user)) people.set(user, new Map());
            const devices = people.get(user);
            const prev = devices.get(device);
            if (!prev || p.at > prev.at) devices.set(device, p);
        }
        const now = Date.now();
        const places = [];
        for (const [user, devices] of people) {
            for (const place of this.geoPersonPlaces(devices.values())) places.push({ user, ...place });
        }
        for (const { user, p, split } of places) {
            const id = split ? `p:${user}:${p.device}` : `p:${user}`;
            const kindLabel = split ? ({ phone: 'телефон', laptop: 'ноутбук', pc: 'компьютер' })[p.kind] || 'устройство' : '';
            wanted.add(id);
            const el = this.geoMarkerEl(id, () => {
                const node = document.createElement('div');
                node.className = 'gm-person';
                node.setAttribute('data-geo-person', user);
                node.setAttribute('role', 'button');
                node.tabIndex = 0;
                return node;
            });
            el.classList.toggle('is-stale', now - p.at > GEO_STALE_MS);
            el.classList.toggle('is-selected', geo.selected === user);
            el.style.setProperty('--gm-acc', String(Math.min(p.acc || 0, 2000)));
            const html = `
                <span class="gm-acc" aria-hidden="true"></span>
                <span class="gm-pin">${this.renderAvatarHTML(user, 'gm-ava-img')}</span>${split ? this.geoDeviceBadge(p.kind || 'phone') : ''}
                <span class="gm-label"><strong>${this.esc(user)}</strong><span>${this.esc(kindLabel ? `${kindLabel} · ${this.geoAgo(p.at)}` : this.geoAgo(p.at))}</span></span>`;
            this.setHTMLIfChanged ? this.setHTMLIfChanged(el, html) : (el.innerHTML = html);
            el.setAttribute('aria-label', `${user}${kindLabel ? `, ${kindLabel}` : ''}, ${this.geoAgo(p.at)}`);
            const snapP = this.geoMagnetPoint(p.lat, p.lon);
            map.setMarker(id, snapP.lat, snapP.lon, el);
        }
        if (geo.myPos) {
            wanted.add('me');
            const el = this.geoMarkerEl('me', () => {
                const node = document.createElement('div');
                node.className = 'gm-person gm-me';
                node.setAttribute('aria-label', 'Вы');
                return node;
            });
            el.style.setProperty('--gm-acc', String(Math.min(geo.myPos.acc || 0, 2000)));
            const html = `<span class="gm-acc" aria-hidden="true"></span><span class="gm-dot" aria-hidden="true"></span>`;
            this.setHTMLIfChanged ? this.setHTMLIfChanged(el, html) : (el.innerHTML = html);
            const snapMe = this.geoMagnetPoint(geo.myPos.lat, geo.myPos.lon);
            map.setMarker('me', snapMe.lat, snapMe.lon, el);
        }
        this.renderGeoMarkMarkers(map, wanted);
        this.renderGeoDwellMarkers(map, wanted);
        // Холст следов перерисовывается только при смене данных (а не на каждом кадре движения).
        const trailSig = this.geoTrailSignature();
        if (trailSig !== geo.trailSig) {
            geo.trailSig = trailSig;
            map.invalidatePaths?.();
        }
        map.schedule();
        for (const id of map.markerIds()) if (!wanted.has(id)) map.removeMarker(id);
    }

    geoMarkerEl(id, make) {
        const geo = this.geo;
        if (!geo.markerEls) geo.markerEls = new Map();
        let el = geo.markerEls.get(id);
        if (!el) {
            el = make();
            geo.markerEls.set(id, el);
        }
        return el;
    }

    geoAgo(at) {
        const s = Math.max(0, Math.round((Date.now() - Number(at || 0)) / 1000));
        if (s < 45) return 'сейчас';
        const m = Math.round(s / 60);
        if (m < 60) return `${m} мин назад`;
        const h = Math.floor(m / 60);
        if (h < 24) return `${h} ч назад`;
        return new Date(Number(at)).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
    }

    geoUntilLabel(until) {
        if (until === null || until === undefined) return 'пока не выключит';
        const d = new Date(Number(until));
        const today = new Date();
        const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        if (d.toDateString() === today.toDateString()) return `до ${time}`;
        return `до ${d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })}, ${time}`;
    }

    geoStatusText() {
        const geo = this.geo;
        const sharing = this.geoSharingCircles();
        if (geo.geoError === 'denied') return { text: 'Доступ к геопозиции запрещён — разрешите его в настройках.', warn: true };
        if (geo.geoError === 'unavailable' && !geo.myPos) return { text: 'Это устройство не сообщает геопозицию.', warn: true };
        if (!sharing.length) return { text: 'Вы ни с кем не делитесь геопозицией.', warn: false };
        const names = sharing.map(c => this.geoCircleTitle(c));
        const list = names.length > 2 ? `${names.slice(0, 2).join(', ')} и ещё ${names.length - 2}` : names.join(' и ');
        // Где передача переживает свёрнутое приложение: Android — сервис переднего плана
        // (GeoLocation.kt), десктопные оболочки — пока приложение запущено (и в трее);
        // браузер — только пока вкладка открыта.
        const platform = window.__ZALI_NATIVE_PLATFORM || '';
        const where = !this.geoNativeAvailable() ? 'Пока вкладка открыта.'
            : (platform === 'android' ? 'Работает и в фоне — значок в шторке.' : 'Пока приложение запущено.');
        return { text: `Вы делитесь: ${list}. ${where}`, warn: false, on: true };
    }

    renderGeoPanel() {
        const panel = document.getElementById('geoPanel');
        const geo = this.geo;
        if (!panel || !geo) return;
        const me = String(this.myName() || '').toLowerCase();
        const circles = this.geoCircles();
        const invites = circles.filter(c => c.myStatus === 'invited');
        const mine = circles.filter(c => c.myStatus === 'active');
        const status = this.geoStatusText();
        const collapsed = this.geoPanelCollapsed() && !panel.classList.contains('is-in-sidebar');
        panel.classList.toggle('is-collapsed', collapsed);

        const inviteRows = invites.map((c) => `
            <div class="gm-row gm-invite" data-geo-circle="${this.esc(c.id)}">
                ${c.kind === 'personal'
                    ? `<span class="gm-row-ava">${this.renderAvatarHTML(c.invitedBy, 'gm-row-ava-img')}</span>`
                    : `<span class="gm-row-ico">${this.zaliSign?.('people') || ''}</span>`}
                <span class="gm-row-text">
                    <strong>${this.esc(c.kind === 'personal' ? c.invitedBy : this.geoCircleTitle(c))}</strong>
                    <span>${this.esc(c.kind === 'personal' ? 'зовёт обменяться геопозицией' : `${c.invitedBy} зовёт в круг`)}</span>
                </span>
                <span class="gm-row-actions">
                    <button class="btn-flat gm-btn" type="button" data-geo-act="decline">Отклонить</button>
                    <button class="auth-btn primary gm-btn" type="button" data-geo-act="accept">Принять</button>
                </span>
            </div>`).join('');

        const circleRows = mine.map((c) => {
            const others = (c.members || []).filter(m => String(m.username).toLowerCase() !== me);
            const activeOthers = others.filter(m => m.status === 'active');
            const sharingOthers = activeOthers.filter(m => m.share);
            const myShare = this.geoMyShare(c);
            const expanded = geo.expanded === c.id;
            const lead = c.kind === 'personal' && others[0]
                ? `<span class="gm-row-ava">${this.renderAvatarHTML(others[0].username, 'gm-row-ava-img')}</span>`
                : `<span class="gm-row-ico">${this.zaliSign?.('people') || ''}</span>`;
            let sub;
            if (c.kind === 'personal' && others[0]?.status === 'invited') sub = 'ждёт ответа на приглашение';
            else if (c.kind === 'personal') sub = !others[0]?.share ? 'не делится'
                : (others[0].share.until ? `делится ${this.geoUntilLabel(others[0].share.until)}` : 'делится, пока не выключит')
                    + (others[0].share.trail ? ' · виден след' : '');
            else sub = `${activeOthers.length + 1} в круге · делятся ${sharingOthers.length}`;
            const shareBtn = myShare
                ? `<button class="gm-share is-on" type="button" data-geo-act="share-menu" aria-haspopup="menu" aria-label="Вы делитесь — изменить">${this.esc(myShare.until ? this.geoUntilLabel(myShare.until) : 'Делюсь')}</button>`
                : `<button class="gm-share" type="button" data-geo-act="share-menu" aria-haspopup="menu">Делиться</button>`;
            // В личном круге собеседник уже в строке круга — в раскрытом виде только я.
            const listed = (c.members || []).filter(m => c.kind !== 'personal' || String(m.username).toLowerCase() === me);
            const members = expanded ? listed.map((m) => {
                const isMe = String(m.username).toLowerCase() === me;
                const point = !isMe && this.geoPersonPoint(m.username);
                let line;
                if (m.status === 'invited') line = 'приглашён';
                else if (isMe) line = m.share ? (m.share.until ? `делитесь ${this.geoUntilLabel(m.share.until)}` : 'делитесь, пока не выключите') : 'не делитесь';
                if (m.share?.trail) line += isMe ? ' · со следом' : ' · виден след';
                else if (m.share && point) line = `${this.geoAgo(point.at)} · ${this.geoUntilLabel(m.share.until)}`;
                else if (m.share) line = 'делится, точки ещё нет';
                else line = 'не делится';
                const keyError = !isMe && geo.peerErrors.get(String(m.username).toLowerCase());
                if (keyError && myShare) line += ' · не получит вашу точку: нет ключа';
                const kick = c.owner === this.myName() && !isMe && c.kind === 'group'
                    ? `<button class="gm-icon-btn" type="button" data-geo-act="kick" data-geo-user="${this.esc(m.username)}" aria-label="Убрать ${this.esc(m.username)}">×</button>` : '';
                const show = point
                    ? `<button class="gm-icon-btn" type="button" data-geo-act="show-person" data-geo-user="${this.esc(m.username)}" aria-label="Показать на карте">${this.geoPinIcon()}</button>` : '';
                return `
                    <div class="gm-member${isMe ? ' is-me' : ''}">
                        <span class="gm-member-ava">${this.renderAvatarHTML(m.username, 'gm-row-ava-img')}</span>
                        <span class="gm-row-text"><strong>${this.esc(isMe ? 'Вы' : m.username)}${m.role === 'owner' && c.kind === 'group' ? ' <em>владелец</em>' : ''}</strong><span>${this.esc(line)}</span></span>
                        <span class="gm-row-actions">${show}${kick}</span>
                    </div>`;
            }).join('') : '';
            const actions = expanded ? `
                <div class="gm-circle-actions">
                    ${c.kind === 'group' && c.owner === this.myName() ? '<button class="btn-flat gm-btn" type="button" data-geo-act="invite">Пригласить</button>' : ''}
                    <button class="btn-flat gm-btn is-danger" type="button" data-geo-act="leave">${c.kind === 'personal' ? 'Прекратить обмен' : (c.owner === this.myName() ? 'Выйти из круга' : 'Выйти')}</button>
                </div>` : '';
            return `
                <div class="gm-circle${expanded ? ' is-open' : ''}" data-geo-circle="${this.esc(c.id)}">
                    <div class="gm-row">
                        <button class="gm-row-main" type="button" data-geo-act="toggle" aria-expanded="${this.esc(String(expanded))}">
                            ${lead}
                            <span class="gm-row-text"><strong>${this.esc(this.geoCircleTitle(c))}</strong><span>${this.esc(sub)}</span></span>
                        </button>
                        ${shareBtn}
                    </div>
                    ${members}${actions}
                </div>`;
        }).join('');

        const empty = !invites.length && !mine.length
            ? `<div class="gm-empty">
                    <strong>Здесь будут люди, с которыми вы обменялись геопозицией</strong>
                    <span>Создайте круг — с одним человеком или с семьёй, друзьями. Точки шифруются на устройстве: сервер не знает, кто где.</span>
               </div>` : '';

        const html = `
            <button class="gm-sheet-handle" type="button" data-geo-act="sheet" aria-expanded="${this.esc(String(panel.classList.contains('is-open')))}" aria-label="Развернуть панель"><span></span></button>
            <div class="gm-head">
                <h2>Карта</h2>
                <button class="auth-btn primary gm-new" type="button" data-geo-act="new">Новый круг</button>
                <button class="gm-collapse" type="button" data-geo-act="collapse" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="${collapsed ? 'Развернуть панель' : 'Свернуть панель'}" title="${collapsed ? 'Развернуть' : 'Свернуть'}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg></button>
            </div>
            <p class="gm-status${status.warn ? ' is-warn' : ''}${status.on ? ' is-on' : ''}">${this.esc(status.text)}</p>
            <div class="gm-body">
                ${invites.length ? `<div class="gm-section"><h3>Приглашения</h3>${inviteRows}</div>` : ''}
                ${mine.length ? `<div class="gm-section">${invites.length ? '<h3>Круги</h3>' : ''}${circleRows}</div>` : ''}
                ${geo.state ? empty : ''}
                ${geo.state ? this.geoMarksSectionHTML() : ''}
            </div>`;
        this.setHTMLIfChanged ? this.setHTMLIfChanged(panel, html) : (panel.innerHTML = html);
        this.hydrateZaliSigns?.(panel);
    }

    geoPinIcon() {
        return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11Z"/><circle cx="12" cy="10" r="2.4"/></svg>';
    }

    // ---- Меню «Делиться» -----------------------------------------------------------------

    geoOpenShareMenu(anchor, circleId) {
        const geo = this.geoInit();
        if (geo.menu?.circleId === circleId) { this.geoCloseMenu(); return; }
        this.geoCloseMenu();
        const circle = this.geoCircle(circleId);
        if (!circle) return;
        const on = !!this.geoMyShare(circle);
        const menu = document.createElement('div');
        menu.className = 'gm-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('data-geo-circle', circleId);
        menu.innerHTML = `
            <div class="gm-menu-title">${on ? 'Делиться ещё' : 'Делиться геопозицией'}</div>
            ${GEO_SHARE_OPTIONS.map(o => `<button type="button" role="menuitem" data-geo-act="share" data-geo-ms="${this.esc(String(o.ms))}">${this.esc(o.label)}</button>`).join('')}
            ${on ? (this.geoMyShare(circle)?.trail
                ? '<button type="button" role="menuitem" data-geo-act="trail" data-geo-on="0">Скрыть след за сутки</button>'
                : '<button type="button" role="menuitem" data-geo-act="trail" data-geo-on="1">Показывать след за сутки</button>') : ''}
            ${on ? '<button type="button" role="menuitem" class="is-danger" data-geo-act="stop">Перестать делиться</button>' : ''}`;
        const view = document.getElementById('viewMap');
        view.appendChild(menu);
        const a = anchor.getBoundingClientRect();
        const v = view.getBoundingClientRect();
        const w = menu.offsetWidth;
        const h = menu.offsetHeight;
        let left = Math.min(a.right - v.left - w, v.width - w - 8);
        left = Math.max(8, left);
        let top = a.bottom - v.top + 6;
        if (top + h > v.height - 8) top = Math.max(8, a.top - v.top - h - 6);
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        geo.menu = { el: menu, circleId };
        menu.querySelector('button')?.focus({ preventScroll: true });
    }

    geoCloseMenu() {
        const geo = this.geo;
        if (!geo?.menu) return false;
        geo.menu.el.remove();
        geo.menu = null;
        return true;
    }

    async geoConfirmLeave(circleId) {
        const c = this.geoCircle(circleId);
        if (!c) return;
        const personal = c.kind === 'personal';
        const ok = await this.confirmAction({
            title: personal ? `Прекратить обмен с ${this.geoCircleTitle(c)}?` : `Выйти из круга «${this.geoCircleTitle(c)}»?`,
            message: personal
                ? 'Вы перестанете видеть друг друга на карте. Начать заново — новым приглашением.'
                : 'Вас уберут с карты участников, вы перестанете видеть их. Вернуться можно только по новому приглашению.',
            confirmLabel: personal ? 'Прекратить обмен' : 'Выйти из круга',
        });
        if (!ok) return;
        try { await this.geoLeave(circleId); } catch (e) { this.geoToast(e); }
    }

    async geoConfirmKick(circleId, username) {
        const ok = await this.confirmAction({
            title: `Убрать ${username} из круга?`,
            message: 'Его точка пропадёт с карты у всех, и он перестанет видеть участников.',
            confirmLabel: 'Убрать из круга',
        });
        if (!ok) return;
        try { await this.geoKick(circleId, username); } catch (e) { this.geoToast(e); }
    }

    // ---- Новый круг / приглашение ----------------------------------------------------------

    openGeoCircleDialog({ inviteTo = '' } = {}) {
        this.closeGeoCircleDialog();
        const host = document.querySelector('.main') || document.body;
        const invite = inviteTo ? this.geoCircle(inviteTo) : null;
        const overlay = document.createElement('div');
        overlay.className = 'coin-transfer-modal gm-dialog';
        overlay.innerHTML = `
            <div class="coin-transfer-box" role="dialog" aria-modal="true" aria-labelledby="geoDialogTitle">
                <div class="coin-transfer-head">
                    <h2 id="geoDialogTitle">${invite ? `Пригласить в «${this.esc(this.geoCircleTitle(invite))}»` : 'Новый круг'}</h2>
                    <button class="avatar-crop-close" type="button" data-geo-dialog="close" aria-label="Закрыть">×</button>
                </div>
                ${invite ? '' : `
                <div class="tr-seg gm-kind" role="radiogroup" aria-label="С кем">
                    <button type="button" role="radio" class="is-active" aria-checked="true" data-geo-kind="personal">С одним человеком</button>
                    <button type="button" role="radio" aria-checked="false" data-geo-kind="group">Группа</button>
                </div>
                <label class="coin-transfer-field gm-name-field" hidden>
                    <span>Название</span>
                    <input type="text" maxlength="64" placeholder="Например, Семья" data-geo-field="name" autocomplete="off">
                </label>`}
                <label class="coin-transfer-field">
                    <span data-geo-who-label>${invite ? 'Кого позвать' : 'С кем'}</span>
                    <input type="text" placeholder="Имя пользователя" data-geo-field="members" data-user-suggest autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
                </label>
                <p class="gm-dialog-hint" data-geo-hint>Человек появится на карте, только когда примет приглашение и сам решит делиться. Точки шифруются на устройстве — сервер не знает, кто где.</p>
                <p class="coin-transfer-status" data-geo-error role="status" hidden></p>
                <div class="coin-transfer-actions">
                    <button class="btn-flat" type="button" data-geo-dialog="close">Отмена</button>
                    <button class="auth-btn primary" type="button" data-geo-dialog="submit">${invite ? 'Пригласить' : 'Пригласить'}</button>
                </div>
            </div>`;
        host.appendChild(overlay);
        const state = { kind: invite ? 'invite' : 'personal' };
        const nameField = overlay.querySelector('.gm-name-field');
        const membersInput = overlay.querySelector('[data-geo-field="members"]');
        const whoLabel = overlay.querySelector('[data-geo-who-label]');
        const errorEl = overlay.querySelector('[data-geo-error]');
        const submit = overlay.querySelector('[data-geo-dialog="submit"]');
        const showError = (text) => { errorEl.textContent = text || ''; errorEl.hidden = !text; };
        const names = () => String(membersInput.value || '').split(/[\s,;]+/).map(s => s.trim().replace(/^@/, '')).filter(Boolean);
        const sync = () => {
            if (nameField) nameField.hidden = state.kind !== 'group';
            if (whoLabel && state.kind !== 'invite') whoLabel.textContent = state.kind === 'group' ? 'Кого позвать — через запятую' : 'С кем';
            const nameOk = state.kind !== 'group' || String(overlay.querySelector('[data-geo-field="name"]')?.value || '').trim();
            submit.disabled = !names().length || !nameOk;
            submit.textContent = state.kind === 'group' ? 'Создать круг' : 'Пригласить';
        };
        overlay.addEventListener('input', sync);
        overlay.addEventListener('click', async (e) => {
            const kindBtn = e.target.closest('[data-geo-kind]');
            if (kindBtn) {
                state.kind = kindBtn.getAttribute('data-geo-kind');
                overlay.querySelectorAll('[data-geo-kind]').forEach((b) => {
                    const on = b === kindBtn;
                    b.classList.toggle('is-active', on);
                    b.setAttribute('aria-checked', String(on));
                });
                sync();
                return;
            }
            if (e.target === overlay || e.target.closest('[data-geo-dialog="close"]')) {
                this.closeGeoCircleDialog();
                return;
            }
            if (!e.target.closest('[data-geo-dialog="submit"]') || submit.disabled) return;
            showError('');
            submit.disabled = true;
            try {
                const list = names();
                if (state.kind === 'invite') {
                    await this.geoInvite(inviteTo, list);
                } else {
                    const name = String(overlay.querySelector('[data-geo-field="name"]')?.value || '').trim();
                    if (state.kind === 'personal' && list.length !== 1) throw new Error('Для личного обмена — одно имя. Для нескольких человек выберите «Группа».');
                    const res = await this.geoCreateCircle({ kind: state.kind, name, members: list });
                    this.geoInit().expanded = res?.id || '';
                    this.renderGeoView();
                }
                this.closeGeoCircleDialog();
            } catch (err) {
                showError(String(err?.message || err));
                submit.disabled = false;
            }
        });
        overlay.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                this.closeGeoCircleDialog();
            } else if (e.key === 'Enter' && e.target.matches('input') && !submit.disabled) {
                // Enter в списке подсказок выбирает имя — его обрабатывает user_suggest раньше.
                if (!e.defaultPrevented) submit.click();
            }
        });
        this._geoDialog = overlay;
        sync();
        if (!this.isMobileLayout?.()) membersInput.focus();
    }

    closeGeoCircleDialog() {
        if (!this._geoDialog) return false;
        this._geoDialog.remove();
        this._geoDialog = null;
        return true;
    }

    /** Значок на кнопке дока: есть непринятые приглашения. */
    renderGeoDockBadge() {
        const count = this.geoCircles().filter(c => c.myStatus === 'invited').length;
        for (const btn of document.querySelectorAll('#mobileMapBtn, [data-hub-segment="map"]')) {
            btn.classList.toggle('has-geo-invite', count > 0);
        }
    }
});
