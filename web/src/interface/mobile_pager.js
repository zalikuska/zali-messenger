// --- ZaliInterface: разделы едут за капсулой нижней панели (телефон). ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Обычный путь (2026-12-22): Хаб, ZaliCoin, карта и список стоят в раскладке готовыми, и за капсулой едут
// они сами (mobilePagerStartLive); снимок нужен только второму режиму списка. Ниже — запасной путь, на
// снимках: «Держать экраны готовыми» выключено или открыты Настройки.
//
// Пока палец тащит капсулу веб-дока (setupMobileDockDrag в mobile.js), поверх интерфейса
// стоит лента снимков разделов «Чаты · Сервера · ZaliCoin · Хаб», и она едет за
// капсулой. На отпускании лента доезжает до выбранного раздела, настоящий экран под
// ней к этому моменту уже переключён (обычным кликом кнопки), и лента гаснет.
//
// Почему снимки, а не живые экраны: «Чаты» и «Сервера» — один и тот же .sidebar,
// перерисованный по режиму, а Хаб и ZaliCoin живут в .main под списком; держать
// четыре живых экрана рядом значило бы переписать раскладку телефона. Снимок —
// клон .app: текущий раздел снимается в начале жеста (свежий), остальные — когда
// пользователь в последний раз на них был (в простое после перехода). Раздел, на
// котором ещё не были, показывается пустой страницей с названием.
//
// Лента не линейна: позиция страниц = магнит(положение капсулы). У своего места
// лента «прилипает» (идёт вдвое медленнее пальца), в середине пути догоняет —
// разделы чуть-чуть стараются встать на место, не дёргаясь при этом скачком.
// Доводка ленты: чуть длиннее и мягче прежних 320 мс cubic-bezier(.2,.8,.2,1) —
// у той 90% пути проходилось за первую треть, и смена раздела читалась рывком.
const PAGER_SETTLE_MS = 340;
/** Столько тишины (ни касаний, ни прокрутки) нужно, чтобы строить снимок списка другого режима. */
const PAGER_QUIET_MS = 2500;
/** Доводка после пальца: стартует быстро, подхватывая его скорость. */
const PAGER_EASING = 'cubic-bezier(.22,.72,.24,1)';
/** Касание: экран стоит, поэтому сначала разгон — иначе первый кадр перепрыгивает 16% экрана. Та же у #viewChat. */
const PAGER_TAP_EASING = 'cubic-bezier(.35,.4,.2,1)';
/** Страховка, если onfinish не придёт. С запасом: прежние 420 мс обрывали анимацию, начавшуюся с задержкой. */
const PAGER_GUARD_MS = 900;

ZaliMixin(ZaliInterface, class {

    mobilePagerState() {
        return this._mPager || (this._mPager = { snaps: {}, active: null, captureTimer: null, changedAt: 0, watching: false });
    }

    // Следим за тем, менялся ли DOM экранов-списков с момента снимка. Снимок тяжёлый (клон
    // + getComputedStyle по дереву = принудительный пересчёт стилей, 25–40 мс на слабом
    // телефоне, и делался на КАЖДОЕ касание дока). Если с последнего снимка этого раздела
    // (он и так снимается в простое после перехода) ничего не менялось, повторно клонировать
    // нечего — берём его же. Наблюдаем только за тем, что попадает в снимок: .sidebar и
    // экраны .main кроме чата (чат на экранах-списках в снимке пустая оболочка, а именно в
    // нём сотни мутаций в секунду); док и сцена аддонов в снимок не входят вовсе.
    mobilePagerWatch() {
        const state = this.mobilePagerState();
        this.mobileParkedViewsInert();
        if (state.watching || typeof MutationObserver !== 'function') return;
        const app = document.querySelector('.app');
        if (!app) return;
        state.watching = true;
        const mark = () => { state.changedAt = Date.now(); };
        const observer = new MutationObserver((records) => {
            for (const r of records) {
                const t = r.target;
                const el = t && t.nodeType === 1 ? t : t?.parentElement;
                if (el?.closest?.('#mobileDock, #addonStage, #mobileBackdrop')) continue;
                mark();
                return;
            }
        });
        const deep = { childList: true, subtree: true, characterData: true, attributes: true };
        const targets = [app, ...app.querySelectorAll('.sidebar, .main > .view:not(#viewChat)')];
        observer.observe(app, { childList: true, attributes: true });
        for (const el of targets) if (el !== app) observer.observe(el, deep);
        // Состояние body/html (тема, режим «ЛС/сервера», открыт ли список) красит снимок.
        observer.observe(document.body, { attributes: true });
        observer.observe(document.documentElement, { attributes: true });
        state.observer = observer;
        // Последнее касание или прокрутка — для warmMobilePagerCache: тяжёлые снимки только в тишине.
        const touched = () => { state.inputAt = Date.now(); };
        touched();
        for (const type of ['pointerdown', 'touchmove', 'scroll']) {
            window.addEventListener(type, touched, { capture: true, passive: true });
        }
        // Прокрутка и размер окна в снимке зашиты (scrolls, раскладка).
        window.addEventListener('scroll', (e) => {
            // Прокрутка внутри самой ленты снимков (rAF после вставки) и наша же доводка
            // списка после перерисовки «на месте» — не изменение экрана.
            if (state.muteScrollUntil && Date.now() < state.muteScrollUntil) return;
            if (e.target?.closest?.('.m-pager')) return;
            mark();
        }, { capture: true, passive: true });
        window.addEventListener('resize', mark, { passive: true });
        mark();
    }

    // Постоянные экраны телефона. Хаб и ZaliCoin не гасятся display:none, а стоят в раскладке
    // сразу за правым краем (style.css, «Постоянные экраны»): их слои остаются растеризованными, и
    // открытие — чистая композиция. Раньше каждый тап по доку заново считал стили и раскладку
    // экрана и растеризовал его на GPU (30–60 мс одной задачей на Adreno 610, главный поток при
    // этом свободен: трасса 2026-12-19) — это и были зависания 33–80 мс в начале перехода.
    // Для таких экранов старый экран уезжает сам, как есть, а не клоном-снимком: клон — это
    // ещё один полноэкранный слой, который растеризуется на каждом тапе.
    mobilePagerLiveScreen(section) {
        if (section === 'hub') return document.getElementById('viewHub');
        if (section === 'zalicoin') return document.getElementById('viewZaliCoin');
        if (section === 'map') return document.getElementById('viewMap');
        if (section === 'chats' || section === 'servers') return document.querySelector('.sidebar');
        return null;
    }

    /** Оба раздела — отдельные постоянные экраны (чаты↔сервера делят один список, им нужен снимок). */
    mobilePagerLivePair(from, target) {
        if (!this.isMobileLayout?.() || !document.body?.classList.contains('is-mobile-layout')) return false;
        // «Готовые экраны» выключены (prefs.js) — неактивный экран гаснет сразу, уезжать должен его снимок.
        if (document.body.dataset?.warmScreens === 'off') return false;
        const a = this.mobilePagerLiveScreen(from);
        const b = this.mobilePagerLiveScreen(target);
        return !!a && !!b && a !== b;
    }

    // Припаркованный экран не должен читаться скринридером и держать фокус: он на месте, но за краем.
    // aria-hidden, а не inert: inert наследуется, и каждое открытие Хаба/ZaliCoin пересчитывало
    // стили всего экрана дважды — у уходящего и у приходящего — в первом кадре перехода.
    mobileParkedViewsInert() {
        const sync = () => {
            for (const id of ['viewHub', 'viewZaliCoin', 'viewMap']) {
                const v = document.getElementById(id);
                if (!v) continue;
                const parked = !v.classList.contains('active') && !v.classList.contains('is-under');
                if (parked && v.style.animation) v.style.animation = ''; // mobilePagerHoldEnter
                if (parked === (v.getAttribute('aria-hidden') === 'true')) continue;
                if (parked) {
                    v.setAttribute('aria-hidden', 'true');
                    if (v.contains(document.activeElement)) document.activeElement.blur?.();
                } else v.removeAttribute('aria-hidden');
            }
        };
        if (this._parkedInertObs) { sync(); return; }
        if (typeof MutationObserver !== 'function') return;
        this._parkedInertObs = new MutationObserver(sync);
        for (const id of ['viewHub', 'viewZaliCoin', 'viewMap']) {
            const v = document.getElementById(id);
            if (v) this._parkedInertObs.observe(v, { attributes: true, attributeFilter: ['class'] });
        }
        sync();
    }

    /** Снимок раздела из кеша, если с момента его снятия экраны не менялись; иначе null. */
    mobilePagerFreshSnap(section) {
        const state = this.mobilePagerState();
        if (!state.watching || !section) return null;
        // Записи наблюдателя доставляются микрозадачей; здесь же, в этой задаче, могли
        // быть правки после снимка — забрать их сейчас.
        const pending = state.observer?.takeRecords?.();
        if (pending && pending.length) state.changedAt = Date.now();
        const snap = state.snaps[section];
        if (!snap || !snap.node || snap.synthetic || snap.at <= state.changedAt) return null;
        if (document.body?.classList.contains('mobile-nav-dragging')) return null;
        return snap;
    }

    /** Свои же перерисовки снимка (режим списка «на месте и обратно») — не изменение экрана. */
    mobilePagerForgetOwnChanges() {
        const state = this.mobilePagerState();
        state.observer?.takeRecords?.();
        // scroll-событие от возврата прокрутки списка придёт в следующем кадре.
        state.muteScrollUntil = Date.now() + 120;
    }

    /** Магнит: i + t − K·sin(2πt)/2π. Наклон у места 1−K, в середине пути 1+K. */
    mobilePagerMagnet(p) {
        const K = 0.5;
        const i = Math.floor(p);
        const t = p - i;
        return i + t - (K * Math.sin(2 * Math.PI * t)) / (2 * Math.PI);
    }

    /** Экран чата (не список) — не раздел ленты: на нём панели нет. */
    mobilePagerOnChatScreen() {
        return !!document.getElementById('viewChat')?.classList.contains('active')
            && !document.body?.classList.contains('mobile-sidebar-open');
    }

    // Снимок текущего экрана: клон .app с «замороженной» видимостью. Часть правил
    // зависит от атрибутов body (режим ЛС/серверы, открыт ли список), а снимок
    // показывают уже в другом состоянии — поэтому display и положение верхних
    // контейнеров переносятся в клон инлайном с !important, как есть сейчас.
    mobilePagerCapture() {
        const app = document.querySelector('.app');
        if (!app) return null;
        const chatScreen = this.mobilePagerOnChatScreen();
        // Своя панель (#mobileDock), подложка и сцена аддонов лежат внутри .app, но в
        // снимке не нужны: панель настоящая и стоит поверх ленты, а её копии в каждом
        // снимке торчали бы лаймовыми капсулами по краям. Вместо них — пустые
        // оболочки (структура та же — по ней идёт заморозка ниже), скрытые.
        const DROP = new Set(['mobileDock', 'mobileBackdrop', 'addonStage']);
        const dropped = [];
        const cloneInto = (src) => {
            const copy = src.cloneNode(false);
            for (const child of src.children) {
                if (DROP.has(child.id)) {
                    const shell = child.cloneNode(false);
                    dropped.push(shell);
                    copy.appendChild(shell);
                } else if (child.classList.contains('main')) {
                    // Лента сообщений (сотни узлов) на экранах-списках уехала за край —
                    // её оболочка нужна для структуры, содержимое нет. Неактивные
                    // экраны скрыты — тоже только оболочки.
                    const main = child.cloneNode(false);
                    for (const view of child.children) {
                        const heavy = view.id === 'viewChat' && !chatScreen;
                        // Скрытые экраны И скрытые оверлеи/модалки (#serverOverlay, #treasuryModal…
                        // — не .view, но в .main и тоже display:none): раньше копировались
                        // целиком, ~370 лишних узлов из 495 на каждое касание (замер на V2036:
                        // снимок 38 мс → 27 мс при инвалидированных стилях, 495 → 121 узел).
                        const hidden = (view.classList.contains('view') && !view.classList.contains('active'))
                            || getComputedStyle(view).display === 'none';
                        main.appendChild(view.cloneNode(!(heavy || hidden)));
                    }
                    copy.appendChild(main);
                } else if (child.querySelector('.main, #mobileDock')) {
                    copy.appendChild(cloneInto(child));
                } else {
                    copy.appendChild(child.cloneNode(true));
                }
            }
            return copy;
        };
        const clone = cloneInto(app);
        // Экран посреди перехода снимается на своём месте: сдвиг даст страница ленты.
        const moving = new Set((this.mobilePagerState().active?.items || []).map((item) => item.el));
        const scrolls = [];
        const freeze = (orig, copy, depth) => {
            if (!orig || !copy || orig.nodeType !== 1 || copy.nodeType !== 1) return;
            const cs = getComputedStyle(orig);
            if (cs.display === 'none') {
                copy.style.setProperty('display', 'none', 'important');
                return;
            }
            copy.style.setProperty('display', cs.display, 'important');
            if (depth <= 2 && cs.transform && cs.transform !== 'none' && !moving.has(orig)) copy.style.setProperty('transform', cs.transform, 'important');
            if (orig.scrollTop > 0 || orig.scrollLeft > 0) scrolls.push([copy, orig.scrollTop, orig.scrollLeft]);
            if (depth >= 6 || orig.children.length !== copy.children.length) return;
            for (let i = 0; i < orig.children.length; i++) freeze(orig.children[i], copy.children[i], depth + 1);
        };
        freeze(app, clone, 0);
        for (const shell of dropped) shell.style.setProperty('display', 'none', 'important');
        // Живое внутри снимка не нужно и вредно: фреймы аддонов перезагрузились бы,
        // видео и аудио заиграли бы заново.
        clone.querySelectorAll('iframe, video, audio, canvas, object, embed').forEach((el) => el.remove());
        clone.setAttribute('aria-hidden', 'true');
        clone.setAttribute('inert', '');
        return { node: clone, scrolls, at: Date.now() };
    }

    // Снимок Хаба/ZaliCoin, где ещё не были: их экраны живут в DOM всегда, просто
    // скрыты — клон текущего экрана, в котором вместо списка и прочих экранов показан
    // нужный. «Чаты»/«Сервера» так не собрать: это один список, перерисованный по
    // режиму, а настоящее переключение режима обнуляет счётчики непрочитанного.
    mobilePagerSynthetic(section) {
        const viewId = ({ hub: 'viewHub', zalicoin: 'viewZaliCoin', map: 'viewMap' })[section];
        const orig = viewId && document.getElementById(viewId);
        if (!orig) return null;
        if (section === 'hub') { try { this.renderHub?.(); } catch (e) {} }
        // Знаки сущностей (монета, казна…) проставляются при первом открытии экрана;
        // без них в снимке ещё не открытого ZaliCoin пустые плитки.
        try { this.hydrateZaliSigns?.(orig); } catch (e) {}
        const base = this.mobilePagerCapture();
        if (base) base.synthetic = true;
        if (!base) return null;
        const root = base.node;
        const shell = root.querySelector(`#${viewId}`);
        if (!shell) return null;
        root.querySelector('.sidebar')?.style.setProperty('display', 'none', 'important');
        root.querySelectorAll('.main > .view').forEach((v) => {
            v.classList.remove('active');
            v.style.setProperty('display', 'none', 'important');
        });
        const full = orig.cloneNode(true);
        full.classList.add('active');
        full.style.removeProperty('display');
        full.querySelectorAll('iframe, video, audio, canvas, object, embed').forEach((el) => el.remove());
        shell.replaceWith(full);
        return { node: root, scrolls: [], at: Date.now(), synthetic: true };
    }

    /** Стоя на Хабе/ZaliCoin, список убран вниз, а виден экран .main — в снимке наоборот. */
    mobilePagerShowList(snap) {
        const sidebar = snap?.node?.querySelector('.sidebar');
        if (!sidebar) return null;
        sidebar.style.setProperty('display', 'flex', 'important');
        sidebar.style.setProperty('transform', 'none', 'important');
        snap.node.querySelectorAll('.main > .view').forEach((v) => v.style.setProperty('display', 'none', 'important'));
        return snap;
    }

    // Снимок режима списка, в котором с запуска ещё не были («Сервера», стоя на
    // «Чатах», или наоборот). Это тот же #contacts, перерисованный по режиму, поэтому
    // список рисуется в нужном режиме прямо на месте, снимается и тут же
    // перерисовывается обратно — в одной задаче, до кадра: на экране этого не видно.
    // Через setNavMode нельзя: он обнуляет счётчики непрочитанного (активный чат или
    // канал «становятся видны»), сохраняет режим и запускает загрузку истории. Здесь
    // только отрисовка: renderContacts/renderServers состояние не меняют, а то, что
    // меняет выбор сервера (ensureServerSelection), сохраняется и возвращается.
    mobilePagerCaptureListMode(section) {
        const want = section === 'servers' ? 'servers' : (section === 'chats' ? 'dm' : '');
        if (!want || this.S?.navMode === want || typeof this.renderContacts !== 'function') return null;
        const list = document.getElementById('contacts');
        const body = document.body;
        const saved = {
            navMode: this.S.navMode,
            activeServer: this.S.activeServer,
            activeChannel: this.S.activeChannel,
            conv: this.S.activeConversationType,
            bar: this.S.mobileServerBar,
            attr: body?.getAttribute('data-nav-mode'),
            scrollTop: list?.scrollTop || 0,
        };
        let snap = null;
        try {
            this.S.navMode = want;
            if (want === 'servers') {
                this.ensureServerSelection?.();
                this.S.mobileServerBar = 'header';
            }
            body?.setAttribute('data-nav-mode', want);
            this.renderContacts();
            snap = this.mobilePagerCapture();
        } catch (e) {
            snap = null;
        } finally {
            this.S.navMode = saved.navMode;
            this.S.activeServer = saved.activeServer;
            this.S.activeChannel = saved.activeChannel;
            this.S.activeConversationType = saved.conv;
            this.S.mobileServerBar = saved.bar;
            if (saved.attr == null) body?.removeAttribute('data-nav-mode');
            else body?.setAttribute('data-nav-mode', saved.attr);
            try { this.renderContacts(); } catch (e) {}
            if (list) list.scrollTop = saved.scrollTop;
            this.mobilePagerForgetOwnChanges();
        }
        if (!snap) return null;
        this.mobilePagerShowList(snap);
        snap.synthetic = true;
        // Прокрутку списка другого режима не знаем — снимок сверху.
        snap.scrolls = snap.scrolls.filter(([el]) => !el.closest?.('.sidebar'));
        return snap;
    }

    /** Снимок раздела, которого нет в кеше, — любым доступным способом. */
    mobilePagerBuild(section) {
        if (section === 'chats' || section === 'servers') return this.mobilePagerCaptureListMode(section);
        return this.mobilePagerSynthetic(section);
    }

    // Догоняет кеш в простое: по одному недостающему разделу за проход простоя, чтобы
    // уже первый жест показывал все разделы, а не названия.
    //
    // «Чаты»/«Сервера» снимаются перерисовкой списка туда и обратно — одна задача до 190 мс
    // (профиль V2036, 2026-12-21). Таймаут простоя запускал её и под пальцем: внезапный фриз
    // через пару секунд после запуска или касания. Поэтому такая работа ждёт настоящей тишины
    // (PAGER_QUIET_MS без касаний и прокрутки), а таймаут её не форсирует.
    warmMobilePagerCache() {
        const state = this.mobilePagerState();
        if (state.warming) return;
        const step = (deadline) => {
            state.warming = false;
            if (state.active || !this.isMobileLayout?.() || this.mobilePagerOnChatScreen()) return;
            const missing = this.mobilePagerSections().filter((s) => !state.snaps[s]
                && (!this.mobilePagerLive() || (this.mobilePagerIsList(s) && s !== this.mobilePagerListMode())));
            if (!missing.length) return;
            const quietFor = Date.now() - Number(state.inputAt || 0);
            if (quietFor < PAGER_QUIET_MS || deadline?.didTimeout) {
                state.warming = true;
                setTimeout(() => {
                    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(step);
                    else step(null);
                }, Math.max(500, PAGER_QUIET_MS - quietFor));
                return;
            }
            if (deadline && !deadline.didTimeout && deadline.timeRemaining() < 10) {
                state.warming = true;
                window.requestIdleCallback(step, { timeout: 4000 });
                return;
            }
            const snap = this.mobilePagerBuild(missing[0]);
            if (snap) {
                state.snaps[missing[0]] = snap;
                this.mobilePagerPrimeRaster(snap);
            } else state.unbuildable = (state.unbuildable || 0) + 1;
            if (missing.length > 1 && (state.unbuildable || 0) < 4) {
                state.warming = true;
                if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(step, { timeout: 4000 });
                else setTimeout(() => step(null), 200);
            }
        };
        state.warming = true;
        if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(step, { timeout: 4000 });
        else setTimeout(() => step(null), 200);
    }

    /**
     * Второй список ещё ни разу не рисовался: на первом касании GPU собирал шейдеры под него и декодировал его
     * картинки одной командой на 78–205 мс — пауза в самом начале въезда «Серверов» (V2036, 2026-12-22). Копия
     * один раз рисуется за правым краем в тишине. Жест, которому она понадобилась, просто забирает её узел себе.
     */
    mobilePagerPrimeRaster(snap) {
        const state = this.mobilePagerState();
        if (state.primed || state.active || !this.mobilePagerLive()) return;
        state.primed = true;
        const { overlay, track } = this.mobilePagerTapOverlay(snap);
        track.style.transform = 'translate3d(100%, 0, 0)';
        setTimeout(() => this.mobilePagerDropItem({ overlay }), 900);
    }

    /** Экраны телефона постоянные (prefs.js, «Держать экраны готовыми») — под капсулой едут они сами, не копии. */
    mobilePagerLive() {
        const body = document.body;
        return !!this.isMobileLayout?.() && !!body?.classList.contains('is-mobile-layout') && body.dataset?.warmScreens !== 'off';
    }

    mobilePagerIsList(section) { return section === 'chats' || section === 'servers'; }

    /** Какой из двух списков сейчас нарисован в .sidebar. */
    mobilePagerListMode() { return this.uiNavMode?.() === 'servers' ? 'servers' : 'chats'; }

    /**
     * Хаб, ZaliCoin и место под карту — в простое после входа, по одному. Раньше их разметка впервые появлялась в
     * обработчике касания: раскладка и весь растр экрана приходились на первые кадры движения, и каждая вкладка
     * фризила ровно один раз — при первом открытии (2026-12-22).
     */
    warmMobileScreens() {
        const state = this.mobilePagerState();
        if (state.screensWarm || !this.mobilePagerLive() || !this.S?.session?.token) return;
        state.screensWarm = true;
        const idle = (fn) => (typeof window.requestIdleCallback === 'function' ? window.requestIdleCallback(fn, { timeout: 1500 }) : setTimeout(fn, 60));
        const jobs = [
            () => { if (!this.isHubViewActive?.()) this.renderHub?.(); },
            () => { if (!this.isZaliCoinViewActive?.()) this.renderZaliCoinView?.(); },
            () => { document.getElementById('viewMap')?.classList.add('is-warm'); },
            () => this.geoWarmEngine?.(),
        ];
        const next = () => {
            try { jobs.shift()(); } catch (e) { /* экран соберётся при открытии */ }
            if (jobs.length) idle(() => this.whenMobileQuiet(next));
        };
        idle(() => this.whenMobileQuiet(next));
    }

    mobilePagerBlank(section) {
        const page = document.createElement('div');
        page.className = 'm-pager-blank';
        const title = document.createElement('span');
        title.textContent = ({ chats: 'Чаты', servers: 'Сервера', zalicoin: 'ZaliCoin', hub: 'Хаб' })[section] || '';
        page.appendChild(title);
        return page;
    }

    // Снимок раздела, на который только что пришли, — в простое, чтобы следующий жест
    // показал его соседом. Вызывается из syncMobileChrome() (дебаунс).
    scheduleMobilePagerCapture() {
        if (!this.isMobileLayout?.()) return;
        this.mobilePagerWatch();
        this.warmMobileScreens();
        const state = this.mobilePagerState();
        clearTimeout(state.captureTimer);
        state.captureTimer = setTimeout(() => {
            let tries = 0;
            const run = (deadline) => {
                if (state.active || !this.isMobileLayout?.() || this.mobilePagerOnChatScreen()) return;
                // Клон всего экрана — не дробится; ждём простоя, где на него хватит места.
                if (deadline && !deadline.didTimeout && deadline.timeRemaining() < 10 && tries++ < 6) {
                    window.requestIdleCallback(run, { timeout: 3000 });
                    return;
                }
                const section = this.activeMobileNavSection?.();
                if (!section) return;
                // Баланс и статусы могли смениться на другой вкладке — спрятанный Хаб догоняет сейчас, а не на въезде.
                if (section !== 'hub') this.hubDataChanged?.();
                // Постоянные экраны едут сами — снимок нужен только списку (чаты и сервера делят один узел).
                if (this.mobilePagerLive() && section !== 'chats' && section !== 'servers') {
                    this.warmMobilePagerCache();
                    return;
                }
                const snap = this.mobilePagerCapture();
                if (snap) state.snaps[section] = snap;
                this.warmMobilePagerCache();
            };
            if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 3000 });
            else run(null);
        }, 600);
    }

    /**
     * Чат стоит за правым краем и занимает ~20 МБ готовых кусков, а WebView держит нарисованным впрок не больше
     * 100 МБ (soft_memory_limit). Пять экранов, копия второго списка и чат туда не влезают: куски вытеснялись по
     * кругу, и каждый проход капсулы рисовал их заново (V2036: 169 кусков за 2,6 с, без чата и лишнего — 40).
     * Пока ездят вкладки, чат отодвинут дальше края; вернётся в тишине или как только палец ляжет на строку.
     */
    mobileShelveChat() {
        const chat = document.getElementById('viewChat');
        if (!chat || !this.mobilePagerLive() || this.mobilePagerOnChatScreen()) return;
        chat.dataset.shelved = '1';
        const state = this.mobilePagerState();
        if (state.shelfWatch) return;
        state.shelfWatch = true;
        this.whenMobileQuiet(() => {
            state.shelfWatch = false;
            // На другом экране чат не открыть касанием — пусть стоит, пока не вернутся к списку.
            if (this.mobilePagerIsList(this.activeMobileNavSection?.())) this.mobileUnshelveChat();
        }, { quiet: 1200, limit: Infinity });
    }

    mobileUnshelveChat() {
        const chat = document.getElementById('viewChat');
        if (chat?.dataset?.shelved) delete chat.dataset.shelved;
    }

    /** Начало жеста: sections — разделы в порядке панели. */
    mobilePagerStart(sections) {
        if (!this.isMobileLayout?.() || !Array.isArray(sections) || sections.length < 2) return;
        // Жест по панели начался с нажатия на кнопку — снимок касания больше не нужен.
        this.mobilePagerDropPrepared();
        if (this.mobilePagerOnChatScreen()) return;
        const state = this.mobilePagerState();
        this.mobilePagerTeardown(true);
        const current = this.activeMobileNavSection?.();
        const index = Math.max(0, sections.indexOf(current));
        // Настройки лежат поверх Хаба отдельным экраном — там по-прежнему снимок.
        if (this.mobilePagerLive() && !document.getElementById('viewSettings')?.classList.contains('active')
            && this.mobilePagerStartLive(sections, index)) return;
        const fresh = this.mobilePagerFreshSnap(current) || this.mobilePagerCapture();
        if (fresh && current) state.snaps[current] = fresh;

        const pages = sections.map((section) => {
            let snap = section === current ? fresh : state.snaps[section];
            // Список другого режима под пальцем не строим (до 190 мс) — покажем страницу с названием.
            if (!snap && section !== 'chats' && section !== 'servers') {
                snap = this.mobilePagerBuild(section);
                if (snap) state.snaps[section] = snap;
            }
            return snap?.node ? snap : { blank: section };
        });
        this.mobilePagerMount(pages, index, sections);
    }

    /**
     * Под капсулой едут сами экраны: они уже нарисованы, и кадр жеста — только их сдвиг. Лента из копий всех пяти
     * экранов на каждый жест рисовалась заново (~60 кусков растра на старте и ещё по 14 на каждый проход) — слабый
     * GPU телефона не успевал, и при быстром ведении падал FPS. Копия нужна одна: второй режим списка.
     * Место каждого — анимация на паузе по всему пути ленты: inline-transform экранов занят парковкой.
     */
    mobilePagerStartLive(sections, index) {
        const state = this.mobilePagerState();
        this.mobileShelveChat();
        const mode = this.mobilePagerListMode();
        const span = sections.length - 1;
        const active = { overlay: null, track: null, sections, index, p: index, applied: index, raf: 0, live: true, items: [], anims: [], shift: 0 };
        state.active = active;
        try {
            sections.forEach((section, i) => {
                let el = this.mobilePagerIsList(section) && section !== mode ? null : this.mobilePagerLiveScreen(section);
                let overlay = null;
                if (!el) {
                    const snap = state.snaps[section]?.node ? state.snaps[section] : { node: this.mobilePagerBlank(section), scrolls: [] };
                    const strip = this.mobilePagerTapOverlay(snap);
                    el = strip.track;
                    overlay = strip.overlay;
                }
                active.items.push({ section, el, overlay, pos: i - index });
                if (section === 'map') el.classList.add('is-warm');
                const hold = el.animate(this.mobilePagerPath(i, i - span), { duration: span * 1000, fill: 'both' });
                hold.pause();
                hold.currentTime = index * 1000;
                active.anims.push(hold);
            });
        } catch (e) {
            this.mobilePagerTeardown(true, active);
            return false;
        }
        return true;
    }

    /**
     * Отпустили: экраны доезжают до раздела index. Дальше это обычная лента касания — переключение раздела придёт
     * следом (released, mobileSwitchSection), а новое касание её продолжит (mobilePagerContinue).
     */
    mobilePagerRelease(index) {
        const state = this.mobilePagerState();
        const old = state.active;
        if (old.raf) { try { cancelAnimationFrame(old.raf); } catch (e) {} old.raf = 0; }
        const x = this.mobilePagerMagnet(old.p);
        const target = Math.max(0, Math.min(old.sections.length - 1, Number(index) || 0));
        const reduce = !!this.motionReduced?.();
        const current = this.activeMobileNavSection?.();
        const active = { ...old, live: false, tap: true, settling: true, released: old.sections[target], anims: [], shift: x - target };
        active.items = old.items.map((item, i) => ({ ...item, pos: i - x })).filter((item) => {
            // Прежний раздел ещё открыт: переключение придёт кадром позже, и без удержания он встал бы поверх всех.
            const seen = item.section === current || this.mobilePagerSeen(item.pos, active.shift);
            if (!seen) this.mobilePagerDropItem(item);
            return seen;
        });
        old.taken = true;
        state.active = active;
        this.mobilePagerRun(active, { duration: reduce ? 120 : PAGER_SETTLE_MS, easing: PAGER_EASING }, reduce);
        for (const hold of old.anims) { try { hold.cancel(); } catch (e) {} }
    }

    /**
     * Кадры хода экрана с места from на место to (в ширинах экрана). Дальше одной ширины экран не уезжает: его всё
     * равно не видно, а далёкие слои Chromium заранее не держит. Сам по себе предел почти ничего не дал: куски
     * вытеснял лимит WebView в 100 МБ (mobileShelveChat). Скорость внутри видимой части прежняя — точки стоят на своих долях пути.
     */
    mobilePagerPath(from, to) {
        const at = (x, offset) => ({ transform: `translate3d(${(Math.max(-1, Math.min(1, x)) * 100).toFixed(3)}%, 0, 0)`, offset });
        const frames = [at(from, 0)];
        const edges = to < from ? [1, -1] : [-1, 1];
        for (const edge of edges) {
            const offset = to === from ? 0 : (edge - from) / (to - from);
            if (offset > 0 && offset < 1) frames.push(at(edge, offset));
        }
        frames.push(at(to, 1));
        return frames;
    }

    /** Экран виден хоть в какой-то момент хода. */
    mobilePagerSeen(pos, shift) {
        return Math.min(pos, pos + shift) < 1 && Math.max(pos, pos + shift) > -1;
    }

    /** Пустить экраны ленты со своих мест на active.shift; доехали — лента убирается. */
    mobilePagerRun(active, timing, jump = false) {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            this.mobilePagerTeardown(false, active);
        };
        try {
            for (const item of active.items) {
                const to = item.pos + active.shift;
                active.anims.push(item.el.animate(this.mobilePagerPath(jump ? to : item.pos, to), timing));
            }
        } catch (e) { finish(); return; }
        const last = active.anims[active.anims.length - 1];
        if (!last) { finish(); return; }
        last.onfinish = finish;
        last.oncancel = finish;
        setTimeout(finish, PAGER_GUARD_MS);
    }

    /** Ставит ленту: pages — снимки ({node, scrolls}) или {blank: section}. */
    mobilePagerMount(pages, index, sections = null) {
        const state = this.mobilePagerState();
        this.mobilePagerTeardown(true);
        const overlay = document.createElement('div');
        overlay.className = 'm-pager';
        overlay.setAttribute('aria-hidden', 'true');
        const track = document.createElement('div');
        track.className = 'm-pager-track';
        const mounted = [];
        pages.forEach((snap, i) => {
            const page = document.createElement('div');
            page.className = 'm-pager-page';
            page.style.left = `${i * 100}%`;
            if (snap?.node) {
                page.appendChild(snap.node);
                mounted.push(snap);
            } else {
                page.appendChild(this.mobilePagerBlank(snap?.blank));
            }
            track.appendChild(page);
        });
        overlay.appendChild(track);
        track.style.transform = `translate3d(${-index * 100}%, 0, 0)`;
        document.body.appendChild(overlay);
        for (const snap of mounted) {
            for (const [el, top, left] of snap.scrolls) { el.scrollTop = top; el.scrollLeft = left; }
        }
        state.active = { overlay, track, sections: sections || pages.map(() => ''), index, p: index, applied: index, raf: 0 };
    }

    mobilePagerMove(p) {
        const active = this.mobilePagerState().active;
        if (!active || active.settling) return;
        active.p = Math.max(0, Math.min(active.sections.length - 1, Number(p) || 0));
        if (active.raf) return;
        const apply = () => {
            active.raf = 0;
            if (active.settling) return;
            const x = this.mobilePagerMagnet(active.p);
            active.applied = x;
            if (active.live) { for (const hold of active.anims) hold.currentTime = x * 1000; return; }
            active.track.style.transform = `translate3d(${(-x * 100).toFixed(3)}%, 0, 0)`;
        };
        try { active.raf = requestAnimationFrame(apply); } catch (e) { apply(); }
    }

    /** Отпускание: лента доезжает до раздела index и гаснет. retarget — доводка уже идёт, но цель сменили касанием. */
    mobilePagerEnd(index, { retarget = false } = {}) {
        const state = this.mobilePagerState();
        const active = state.active;
        if (!active || (active.settling && !retarget)) return;
        if (active.live) { this.mobilePagerRelease(index); return; }
        active.settling = true;
        const before = active.settle;
        if (before) {
            const t = before.anim ? this.mobilePagerProgress(before.anim) : 1;
            active.applied = before.fromX + (before.target - before.fromX) * t;
        }
        if (active.raf) { try { cancelAnimationFrame(active.raf); } catch (e) {} active.raf = 0; }
        const target = Math.max(0, Math.min(active.sections.length - 1, Number(index) || 0));
        // Доводка — Web Animations, а не CSS-переход. Переходу нужно начальное
        // положение в уже посчитанном стиле, и лента, поставленная в этой же задаче
        // (касание), получала его чтением getComputedStyle(track).transform — а
        // transform в процентах вычисляется только после раскладки, то есть это была
        // синхронная раскладка всей ленты снимков: 10–22 мс на касание при CPU ×12.
        // У анимации начало задано явно, и она идёт на компоновщике.
        const fromX = active.applied ?? this.mobilePagerMagnet(active.p);
        const from = `translate3d(${(-fromX * 100).toFixed(3)}%, 0, 0)`;
        const to = `translate3d(${-target * 100}%, 0, 0)`;
        active.track.style.transform = to;
        let done = false;
        const settle = active.settle = { fromX, target, anim: null, leaving: false };
        const finish = () => {
            if (done || active.settle !== settle) return; // прерванная доводка ленту не гасит
            done = true;
            settle.leaving = true;
            active.overlay.classList.add('is-leaving');
            setTimeout(() => this.mobilePagerTeardown(false, active), 140);
        };
        let reduce = false;
        try { reduce = !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches; } catch (e) {}
        let anim = null;
        if (!reduce && fromX !== target && typeof active.track.animate === 'function') {
            try {
                anim = active.track.animate([{ transform: from }, { transform: to }],
                    retarget ? this.mobilePagerRedirect(target - fromX, before?.target - before?.fromX, before?.anim ? this.mobilePagerProgress(before.anim) : 1)
                        : { duration: PAGER_SETTLE_MS, easing: PAGER_EASING });
                // Размытие — только когда лента реально едет больше чем на треть экрана.
                if (Math.abs(target - fromX) > 0.33) this.motionBlurAnimate?.(active.track, { duration: PAGER_SETTLE_MS, peak: 1 });
            } catch (e) { anim = null; }
        }
        settle.anim = anim;
        if (before?.anim) { try { before.anim.cancel(); } catch (e) {} }
        if (anim) {
            anim.onfinish = finish;
            anim.oncancel = finish;
            setTimeout(finish, PAGER_GUARD_MS);
        } else {
            finish();
        }
    }

    mobilePagerTeardown(immediate, which = null) {
        const state = this.mobilePagerState();
        const active = which || state.active;
        if (!active || active.taken) return; // экраны забрала следующая лента (mobilePagerTakeStrip)
        if (active.raf) { try { cancelAnimationFrame(active.raf); } catch (e) {} }
        // Касание: анимация настоящего экрана не должна пережить ленту.
        for (const anim of active.anims || []) { try { anim.cancel(); } catch (e) {} }
        // Снимки вынимаются из ленты целыми — они остаются в кеше для следующего жеста.
        active.overlay?.remove();
        active.track?.querySelectorAll('.m-pager-page').forEach((page) => { while (page.firstChild) page.removeChild(page.firstChild); });
        for (const item of active.items || []) this.mobilePagerDropItem(item);
        if (state.active === active) state.active = null;
        if (!immediate) this.scheduleMobilePagerCapture();
    }

    /** Разделы в порядке панели: видимые кнопки веб-дока (у нативной панели iOS — все четыре). */
    mobilePagerSections() {
        if (this.nativeSupports?.('mobileNav')) return ['chats', 'servers', 'zalicoin', 'hub'];
        // Видимые кнопки — из кеша геометрии дока (ResizeObserver в setupMobileDockDrag):
        // offsetWidth здесь, в начале переключения, был лишней синхронной раскладкой.
        const dock = document.getElementById('mobileDock');
        const slots = dock?.__dockGeom?.slots;
        const buttons = slots ? slots.map((slot) => slot.el)
            : [...document.querySelectorAll('#mobileDock > .mobile-dock-btn')].filter((b) => b.offsetWidth > 0);
        return buttons.map((b) => this.mobileDockSectionOf(b)).filter(Boolean);
    }

    // Переключение раздела касанием (кнопка веб-дока): раздел въезжает, а не
    // появляется скачком. Старый экран уезжает снимком (снят до переключения, когда
    // раскладка уже посчитана, — дёшево), а въезжает НАСТОЯЩИЙ новый экран: та же
    // Web Animation на его контейнере. Раньше и новый экран снимался клоном сразу
    // после переключения — это заставляло браузер синхронно посчитать стили и
    // раскладку нового экрана в обработчике касания, а потом ещё и клона (~500 узлов):
    // 40–58 мс из 60–95 мс фриза на касание при CPU ×12 (замер 2026-11-15). Теперь
    // новый экран считается один раз, в обычном кадре, вместе с единственным снимком.
    // Если идёт жест по панели (лента уже стоит) — только переключение: доводку
    // делает mobilePagerEnd.
    mobileSwitchSection(target, doSwitch) {
        const state = this.mobilePagerState();
        const sections = this.isMobileLayout?.() ? this.mobilePagerSections() : [];
        const from = this.activeMobileNavSection?.();
        // Второе касание, пока едет первое (~340 мс; соседние вкладки жмут именно так). Прежде лента
        // обрывалась, и экран перескакивал в конец: пропадало до двух третей движения. Теперь все
        // видимые экраны едут дальше со своих мест (mobilePagerContinue).
        const running = state.active;
        if (running?.tap) {
            if (from === target) { doSwitch(); return; } // уже едем сюда — не мешать
            // Отпустили капсулу: экраны уже доезжают сами. Другой режим списка — ниже: он тот же узел, что и прежний.
            const landing = running.released === target && !(this.mobilePagerIsList(target) && this.mobilePagerListMode() !== target);
            running.released = '';
            if (landing) {
                this.mobilePagerHoldEnter(target);
                doSwitch();
                if (this.mobilePagerOnChatScreen() || this.activeMobileNavSection?.() !== target) this.mobilePagerTeardown(true);
                return;
            }
            if (sections.includes(from) && sections.includes(target) && !this.mobilePagerOnChatScreen()) {
                this.mobilePagerDropPrepared();
                this.mobilePagerContinue(from, target, sections, doSwitch);
                return;
            }
            this.mobilePagerTeardown(true);
        } else if (running?.settle) {
            // Доводка после пальца: на ленте уже есть все разделы — просто меняем цель.
            const index = running.sections.indexOf(target);
            if (running.settle.leaving) this.mobilePagerTeardown(true);
            else if (index >= 0 && index !== running.settle.target) {
                doSwitch();
                this.mobilePagerEnd(index, { retarget: true });
                return;
            }
        }
        const animate = this.mobilePagerCanSlide(from, target, sections);
        if (animate) this.mobileShelveChat();
        // Снимок, подготовленный ещё на нажатии (mobilePagerPrepareTap), — только для
        // этого же перехода; иначе убрать, чтобы он не закрывал экран.
        let prepared = state.prepared;
        if (prepared && (!animate || prepared.from !== from || prepared.target !== target)) {
            this.mobilePagerDropPrepared();
            prepared = null;
        }
        if (!animate) { doSwitch(); return; }
        state.prepared = null;
        this.mobilePagerHoldEnter(target);
        if (this.mobilePagerLivePair(from, target)) {
            const old = this.mobilePagerLiveScreen(from);
            doSwitch();
            const incoming = this.mobilePagerLiveScreen(target);
            if (this.mobilePagerOnChatScreen() || this.activeMobileNavSection?.() !== target
                || !incoming || typeof incoming.animate !== 'function' || typeof old.animate !== 'function') return;
            this.mobilePagerForgetSnap(target);
            const ahead = sections.indexOf(target) > sections.indexOf(from);
            this.mobilePagerSlideLive(old, incoming, ahead);
            this.mobilePagerNoteItems(from, old, null, target, incoming, ahead);
            return;
        }
        const before = prepared ? prepared.before : (this.mobilePagerFreshSnap(from) || this.mobilePagerCapture());
        doSwitch();
        const real = this.mobilePagerRealScreen(target);
        if (this.mobilePagerOnChatScreen() || this.activeMobileNavSection?.() !== target || !before
            || !real || typeof real.animate !== 'function') {
            if (prepared) prepared.overlay.remove();
            return;
        }
        state.snaps[from] = before;
        // Снимок нового раздела устарел (его только что перерисовали) — свежий снимет
        // простой после перехода (scheduleMobilePagerCapture в teardown).
        this.mobilePagerForgetSnap(target);
        const forward = sections.indexOf(target) > sections.indexOf(from);
        this.mobilePagerSlideTap(before, real, forward, prepared);
        const strip = state.active;
        if (strip) this.mobilePagerNoteItems(from, strip.track, strip.overlay, target, real, forward);
    }

    /**
     * Въезжающий экран — без своего проявления (view-enter): два transform на одном узле Chromium видеочипу не
     * отдаёт (compositeFailed 64), и Хаб с ZaliCoin весь путь двигал главный поток. Нулевая длительность не
     * помогает — решение принимается раньше её конца. Снимает запрет парковка (mobileParkedViewsInert): снятый
     * с открытого экрана, он запустил бы проявление уже на месте.
     */
    mobilePagerHoldEnter(target) {
        const view = target === 'chats' || target === 'servers' ? null : this.mobilePagerLiveScreen(target);
        if (view) view.style.animation = 'none';
    }

    /** Что и куда едет в ленте касания: pos — место экрана в ширинах экрана на старте, shift — общий сдвиг. */
    mobilePagerNoteItems(from, oldEl, overlay, target, newEl, forward) {
        const active = this.mobilePagerState().active;
        if (!active?.tap) return;
        const dir = forward ? -1 : 1;
        active.shift = dir;
        active.items = [{ section: from, el: oldEl, overlay, pos: 0 }, { section: target, el: newEl, overlay: null, pos: -dir }];
    }

    /**
     * Ход после смены цели посреди движения: путь длиннее экрана едет дольше, иначе за кадр уходила бы треть
     * экрана. Движение ещё идёт в ту же сторону — кривая без разгона; разворот и почти вставшая лента — с места.
     */
    mobilePagerRedirect(shift, oldShift, progress) {
        return {
            duration: Math.round(PAGER_SETTLE_MS * Math.min(2, Math.max(0.75, Math.abs(shift)))),
            easing: shift * oldShift > 0 && progress < 0.8 ? PAGER_EASING : PAGER_TAP_EASING,
        };
    }

    /** Пройденная доля анимации с учётом кривой — из её часов, без чтения стилей и раскладки. */
    mobilePagerProgress(anim) {
        try {
            const p = anim.effect.getComputedTiming().progress;
            return p === null || p === undefined ? (anim.playState === 'finished' ? 1 : 0) : p;
        } catch (e) { return 1; }
    }

    mobilePagerDropItem(item) {
        if (!item?.overlay) return;
        item.overlay.remove();
        // Снимок вынимается целым — он остаётся в кеше (как в mobilePagerTeardown).
        item.overlay.querySelectorAll('.m-pager-page').forEach((page) => { while (page.firstChild) page.removeChild(page.firstChild); });
        item.overlay = null;
    }

    /**
     * Касание посреди перехода. Видимые экраны — одна лента: у каждого берётся место, где он сейчас, новый
     * встаёт с края (или уже едет в ней — тогда лента разворачивается к нему), и всё едет вместе. Ничего
     * не перескакивает и не исчезает, пока его видно.
     */
    mobilePagerContinue(from, target, sections, doSwitch) {
        const state = this.mobilePagerState();
        const old = state.active;
        const progress = old.anims[0] ? this.mobilePagerProgress(old.anims[0]) : 1;
        let items = (old.items || []).map((item) => ({ ...item, pos: item.pos + old.shift * progress }));
        // Цель уже на ленте — известно, кто не проедет через экран: их не снимать, это лишняя копия.
        const ahead = items.find((item) => item.section === target);
        if (ahead) {
            items = items.filter((item) => {
                const seen = item === ahead || this.mobilePagerSeen(item.pos, -ahead.pos);
                if (!seen) this.mobilePagerDropItem(item);
                return seen;
            });
        }
        const sidebar = this.mobilePagerLiveScreen('chats');
        const live = this.mobilePagerLivePair(from, target);
        const listTarget = target === 'chats' || target === 'servers';
        const freeze = (item, snap) => {
            if (!snap?.node) return false;
            const { overlay, track } = this.mobilePagerTapOverlay(snap);
            state.snaps[item.section] = snap;
            item.el = track;
            item.overlay = overlay;
            return true;
        };
        items = items.filter((item) => {
            if (item.overlay || item.section === target) return true;
            // Экран перерисуется или погаснет при переключении — дальше едет его снимок.
            if (item.section === from) return live || freeze(item, this.mobilePagerFreshSnap(from) || this.mobilePagerCapture());
            // Список чатов и серверов — один узел: прежний режим показывает снимок. Нет в кеше — снять сейчас,
            // список ещё прежний; без снимка на его месте ехала бы пустота.
            if (listTarget && item.el === sidebar) {
                return freeze(item, this.mobilePagerFreshSnap(item.section) || this.mobilePagerShowList(this.mobilePagerCapture()));
            }
            return true;
        });
        // Прежняя лента больше ничего не убирает: её экраны и анимации теперь наши.
        old.taken = true;
        state.active = null;
        const stopOld = () => { for (const anim of old.anims) { anim.onfinish = null; anim.oncancel = null; try { anim.cancel(); } catch (e) {} } };

        const again = items.find((item) => item.section === target);
        const real = this.mobilePagerLiveScreen(target);
        this.mobilePagerHoldEnter(target);
        doSwitch();
        const active = { overlay: null, track: null, sections: [], index: 0, p: 0, applied: 0, raf: 0, settling: true, anims: [], tap: true, items: [], shift: 0 };
        if (this.mobilePagerOnChatScreen() || this.activeMobileNavSection?.() !== target || !real || typeof real.animate !== 'function') {
            stopOld();
            active.items = items;
            this.mobilePagerTeardown(true, active);
            return;
        }
        const others = items.filter((item) => item !== again);
        const places = others.map((item) => item.pos);
        const forward = sections.indexOf(target) > sections.indexOf(from);
        const pos = again ? again.pos : forward ? Math.max(...places) + 1 : Math.min(...places) - 1;
        if (again) this.mobilePagerDropItem(again);
        const shift = -pos;
        // Уехавшее за край и не проезжающее экран на обратном пути — снять.
        active.items = others.filter((item) => {
            const seen = this.mobilePagerSeen(item.pos, shift);
            if (!seen) this.mobilePagerDropItem(item);
            return seen;
        });
        active.items.push({ section: target, el: real, overlay: null, pos });
        active.shift = shift;
        state.active = active;
        this.mobilePagerForgetSnap(target);
        const timing = this.mobilePagerRedirect(shift, old.shift, progress);
        this.mobilePagerRun(active, timing);
        stopOld();
    }

    /** Переход касанием анимируется: оба раздела в панели, не экран чата, лента не стоит. */
    mobilePagerCanSlide(from, target, sections) {
        let reduce = false;
        try { reduce = !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches; } catch (e) {}
        return !reduce && !this.mobilePagerState().active && !!from && from !== target
            && sections.includes(from) && sections.includes(target)
            && !this.mobilePagerOnChatScreen();
    }

    // Нажатие на кнопку панели (pointerdown): снимок старого экрана снимается и ставится
    // поверх него сразу, пока палец ещё лежит (~80–100 мс до click). Снимок совпадает с
    // экраном, поэтому его появление не видно, а клон успевает посчитать стили, раскладку
    // и растр в обычных кадрах. Без этого всё это шло одной задачей в обработчике click
    // вместе с переключением раздела — 45–50 мс + 12–18 мс растра первого кадра
    // (замер на телефоне 2026-11-16), переключение отставало от касания на ~100 мс.
    // Если click не придёт (палец увели, начался жест по панели) — снимок убирается.
    mobilePagerPrepareTap(target) {
        const state = this.mobilePagerState();
        this.mobilePagerDropPrepared();
        // Едет прежний переход — не трогать: нажатие обрывало его ещё до отпускания (mobilePagerContinue).
        if (state.active || !this.isMobileLayout?.()) return;
        const from = this.activeMobileNavSection?.();
        if (!this.mobilePagerCanSlide(from, target, this.mobilePagerSections())) return;
        if (this.mobilePagerLivePair(from, target)) return;
        this.mobilePagerWatch();
        const before = this.mobilePagerFreshSnap(from) || this.mobilePagerCapture();
        if (!before) return;
        const { overlay, track } = this.mobilePagerTapOverlay(before);
        state.prepared = { from, target, before, overlay, track, timer: 0 };
    }

    /** Отпускание без click: подготовленный снимок живёт ещё немного — click идёт следом. */
    mobilePagerReleasePrepared() {
        const prepared = this.mobilePagerState().prepared;
        if (!prepared) return;
        clearTimeout(prepared.timer);
        prepared.timer = setTimeout(() => {
            if (this.mobilePagerState().prepared === prepared) this.mobilePagerDropPrepared();
        }, 400);
    }

    mobilePagerDropPrepared() {
        const state = this.mobilePagerState();
        const prepared = state.prepared;
        if (!prepared) return;
        state.prepared = null;
        clearTimeout(prepared.timer);
        prepared.overlay.remove();
    }

    /** Лента касания: одна страница со снимком старого экрана, поверх интерфейса. */
    mobilePagerTapOverlay(before) {
        const overlay = document.createElement('div');
        overlay.className = 'm-pager is-tap';
        overlay.setAttribute('aria-hidden', 'true');
        const track = document.createElement('div');
        track.className = 'm-pager-track';
        const page = document.createElement('div');
        page.className = 'm-pager-page';
        page.style.left = '0%';
        page.appendChild(before.node);
        track.appendChild(page);
        overlay.appendChild(track);
        document.body.appendChild(overlay);
        // Прокрутка снимка — в кадре, а не здесь: запись scrollTop сразу после вставки
        // посчитала бы раскладку синхронно. rAF идёт до отрисовки кадра, так что снимок
        // ни разу не покажется непрокрученным.
        try {
            requestAnimationFrame(() => {
                for (const [el, top, left] of before.scrolls) { el.scrollTop = top; el.scrollLeft = left; }
            });
        } catch (e) { /* без rAF — снимок сверху */ }
        return { overlay, track };
    }

    /**
     * Работа, которая не нужна первому кадру нового экрана (движок карты, виджеты, догонка истории), —
     * после перехода, а не в обработчике касания и не посреди анимации. На компьютере — сразу.
     */
    afterMobileTransition(fn) {
        if (!this.isMobileLayout?.()) { fn(); return; }
        // Капсулу успели повести или едет следующий переход — ждать и его: тяжёлая работа попадала прямо под палец.
        const until = Date.now() + 4000;
        const run = () => {
            if (this.mobilePagerState().active && Date.now() < until) { setTimeout(run, 120); return; }
            fn();
        };
        // Запас — на задержку старта: последние кадры движения выходят позже, чем оно кончилось для страницы.
        setTimeout(run, PAGER_SETTLE_MS + 140);
    }

    /**
     * Раздел перерисован — его снимок устарел. Под капсулой копия нужна только второму списку, и там прежняя
     * лучше пустой страницы: быстрое ведение туда-обратно не ждёт простоя, в котором снимется свежая.
     */
    mobilePagerForgetSnap(section) {
        if (this.mobilePagerLive() && this.mobilePagerIsList(section)) return;
        delete this.mobilePagerState().snaps[section];
    }

    /**
     * Тяжёлый кусок, который нельзя раздробить (движок карты, готовые звуки), — когда экраны стоят и палец
     * не водит: quiet мс без касаний. limit — всё равно выполнить через столько. На компьютере — сразу.
     */
    whenMobileQuiet(fn, { quiet = 300, limit = 6000 } = {}) {
        const until = Date.now() + limit;
        const run = () => {
            const wait = quiet - (Date.now() - Number(this.mobilePagerState().inputAt || 0));
            if (this.isMobileLayout?.() && Date.now() < until && (wait > 0 || this.mobileInTransition?.())) {
                setTimeout(run, Math.max(60, wait));
                return;
            }
            fn();
        };
        run();
    }

    /** Контейнер настоящего экрана раздела, который въезжает при касании. */
    mobilePagerRealScreen(section) {
        if (section === 'chats' || section === 'servers') return document.querySelector('.sidebar');
        return document.getElementById(({ hub: 'viewHub', zalicoin: 'viewZaliCoin', map: 'viewMap' })[section] || '');
    }

    /** Касание между постоянными экранами: старый и новый уезжают/въезжают сами, без снимка. */
    mobilePagerSlideLive(oldEl, newEl, forward) {
        const state = this.mobilePagerState();
        this.mobilePagerTeardown(true);
        const dir = forward ? -1 : 1;
        const timing = { duration: PAGER_SETTLE_MS, easing: PAGER_TAP_EASING };
        const active = { overlay: null, track: null, sections: [], index: 0, p: 0, applied: 0, raf: 0, settling: true, anims: [], tap: true };
        state.active = active;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            this.mobilePagerTeardown(false, active);
        };
        try {
            active.anims.push(oldEl.animate([{ transform: 'translate3d(0, 0, 0)' }, { transform: `translate3d(${dir * 100}%, 0, 0)` }], timing));
            active.anims.push(newEl.animate([{ transform: `translate3d(${-dir * 100}%, 0, 0)` }, { transform: 'translate3d(0, 0, 0)' }], timing));
        } catch (e) { finish(); return; }
        active.anims[1].onfinish = finish;
        active.anims[1].oncancel = finish;
        setTimeout(finish, PAGER_GUARD_MS);
    }

    // Касание: одна страница со снимком старого экрана уезжает, настоящий новый экран
    // въезжает следом вплотную — вместе это та же лента. Подложка ленты прозрачная
    // (.m-pager.is-tap): справа/слева от снимка виден настоящий экран под ней.
    mobilePagerSlideTap(before, real, forward, prepared = null) {
        const state = this.mobilePagerState();
        this.mobilePagerTeardown(true);
        const { overlay, track } = prepared || this.mobilePagerTapOverlay(before);
        const dir = forward ? -1 : 1;
        const timing = { duration: PAGER_SETTLE_MS, easing: PAGER_TAP_EASING };
        const active = { overlay, track, sections: [], index: 0, p: 0, applied: 0, raf: 0, settling: true, anims: [], tap: true };
        state.active = active;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            for (const anim of active.anims) { try { anim.cancel(); } catch (e) {} }
            this.mobilePagerTeardown(false, active);
        };
        try {
            active.anims.push(track.animate([{ transform: 'translate3d(0, 0, 0)' }, { transform: `translate3d(${dir * 100}%, 0, 0)` }], timing));
            active.anims.push(real.animate([{ transform: `translate3d(${-dir * 100}%, 0, 0)` }, { transform: 'translate3d(0, 0, 0)' }], timing));
        } catch (e) { finish(); return; }
        // Размытия в движении (motionBlurAnimate) здесь нет и не должно быть: filter на
        // живом экране перерисовывается каждый кадр, и на телефоне вся доводка шла
        // ~30 fps (запись экрана 2026-11-16: медиана 32 мс между кадрами, без него — 17).
        active.anims[0].onfinish = finish;
        active.anims[0].oncancel = finish;
        setTimeout(finish, PAGER_GUARD_MS);
    }
});

