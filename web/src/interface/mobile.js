// --- ZaliInterface: Мобильная раскладка, жесты навигации, переключение экранов. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    // Drives .sidebar's parked/unparked position as a plain inline style —
    // mirroring setMobileNavProgress()'s #viewChat/.mobile-dock handling —
    // always writing an explicit value, never clearing the inline style to
    // fall back on the CSS rule's own translateY(115%). That fallback was
    // tried first and measured unreliable: after clearing the inline
    // override, getComputedStyle kept reporting the identity matrix
    // indefinitely instead of transitioning to the cascade's parked value —
    // even a full second later, nothing had moved. Writing both states
    // explicitly (like #viewChat already does) sidesteps that fallback path
    // entirely; only the transition duration is still gated by class
    // (transition: none while becoming visible, so the reveal is instant;
    // the class removed, so the .12s park plays once the caller sets the
    // parked value).
    setMobileListParked(parked) {
        const sidebar = document.querySelector('.sidebar');
        if (!sidebar) return;
        sidebar.style.transform = parked ? 'translateY(115%)' : 'translateY(0)';
        sidebar.classList.toggle('is-parked', parked);
    }

    // Список уходит сразу, без анимации «вниз». Нужен при переходе на полный экран
    // (Хаб, ZaliCoin, Настройки): список лежит поверх .main (z-index 20), а обычная
    // парковка (scheduleMobileListPark) ждёт конца выезда экрана чата — которого при
    // таком переходе нет, — и через 340 мс список на глазах уезжал вниз с уже
    // открытого Хаба: «интерфейс предыдущего окна съезжает вниз».
    parkMobileListNow() {
        if (!this.isMobileLayout()) return;
        document.body?.classList.remove('mobile-list-visible');
        const sidebar = document.querySelector('.sidebar');
        if (!sidebar) return;
        sidebar.style.transition = 'none';
        this.setMobileListParked(true);
        clearTimeout(this._listParkRestoreTimer);
        const restore = () => {
            clearTimeout(this._listParkRestoreTimer);
            // Только если за это время список снова не показали с собственным правилом.
            if (sidebar.style.transition === 'none') sidebar.style.transition = '';
        };
        // После перехода, а не через два кадра: правка стиля на ходу будит главный поток, и движение теряет такт.
        this._listParkRestoreTimer = setTimeout(restore, 460);
    }

    setMobileSidebarOpen(open, { animate = true, parkNow = false } = {}) {
        const isOpen = !!open;
        document.body?.classList.toggle('mobile-sidebar-open', isOpen);
        // isOpen === list/picker screen visible (--mnav 0); closed === chat screen visible (--mnav 1)
        if (isOpen) {
            document.body?.classList.add('mobile-list-visible');
            this.setMobileListParked(false);
            // Уходим со страницы чата — клавиатура его поля ввода больше не нужна.
            // Без этого она оставалась над списком диалогов: фокус держало поле,
            // уехавшее за край экрана.
            const focused = document.activeElement;
            if (focused && focused.id === 'msgInput' && this.isMobileLayout()) focused.blur();
        }
        this.setMobileNavProgress(isOpen ? 0 : 1, { animate });
        if (!isOpen) {
            if (parkNow) this.parkMobileListNow();
            else this.scheduleMobileListPark();
        }
        const btn = document.getElementById('mobileMenuBtn');
        if (btn) btn.setAttribute('aria-expanded', String(isOpen));
        const backdrop = document.getElementById('mobileBackdrop');
        if (backdrop) backdrop.hidden = !isOpen;
        return isOpen;
    }

    // Parks the list back down (translateY, out of the way of the input
    // area) only once the chat has actually finished covering it — never
    // while any part of the list might still be visible on screen.
    scheduleMobileListPark() {
        const chatEl = document.getElementById('viewChat');
        if (!chatEl) return;
        let done = false;
        const attemptPark = () => {
            // A back-swipe may have started (and re-shown the list) after this
            // park was scheduled but before its 340ms fallback fired — at drag
            // activation progress is still ~1, so the progress check alone
            // would yank the list out from under the user's finger.
            if (document.body?.classList.contains('mobile-nav-dragging')) return;
            // The window may have grown to the desktop layout between scheduling
            // and firing; parking there would translate the always-visible
            // desktop sidebar off the bottom of the screen.
            if (!this.isMobileLayout()) return;
            if (this.currentMobileNavProgress() >= 0.98 && !document.body?.classList.contains('mobile-sidebar-open')) {
                document.body?.classList.remove('mobile-list-visible');
                // Class removal switches .sidebar back to its normal .12s
                // transition; writing the parked value now (not clearing to
                // fall back on it) animates the park — harmless either way
                // visually since the chat is already fully covering it.
                this.setMobileListParked(true);
            }
        };
        const finish = () => {
            if (done) return;
            done = true;
            chatEl.removeEventListener('transitionend', onEnd);
            attemptPark();
        };
        const onEnd = (e) => {
            if (e.target === chatEl && e.propertyName === 'transform') finish();
        };
        chatEl.addEventListener('transitionend', onEnd);
        // Fallback in case the transform didn't actually change (transitionend
        // never fires) or something else interrupts the transition. Longer than the slide itself:
        // it may start a few frames late, waiting for the feed to be drawn (setMobileNavProgress).
        setTimeout(finish, 620);
    }

    // Drives the mobile list<->chat push navigation. p=0 shows the fullscreen
    // chat/server picker, p=1 shows the chat. animate=false is used while a
    // touch drag is in progress so the transform tracks the finger with zero
    // transition lag.
    //
    // #viewChat/.mobile-dock's transform is written here directly as an
    // inline style (plain px/percent), NOT via a CSS custom property + calc()
    // — a `calc(var(--mnav))`-driven transform was observed to permanently
    // stick at its pre-change value after any transition:none phase ended,
    // regardless of how the re-enable was sequenced (classList timing,
    // forced reflow, rAF, setTimeout). A literal, non-var()-dependent inline
    // transform value does not have this problem.
    setMobileNavProgress(p, { animate = true } = {}) {
        const body = document.body;
        if (!body) return;
        const clamped = Math.max(0, Math.min(1, Number(p) || 0));
        const moved = clamped !== this._mobileNavProgress;
        // Отпущенный свайп: экран уже едет за пальцем, разгон с места его бы притормозил.
        const fromDrag = this._mobileNavProgress > 0 && this._mobileNavProgress < 1;
        this._mobileNavProgress = clamped;
        // Хаб и другие экраны тоже ставят 1 — там чат остаётся на полке.
        if (clamped > 0 && document.getElementById('viewChat')?.classList?.contains('active')) this.mobileUnshelveChat?.();
        // Лента, отложенная, пока чат был за краем (см. _renderMessagesNow), — до того,
        // как он покажется хоть на пиксель.
        // Уже нарисована под пальцем или заказана на ближайший кадр (въезд её дождётся) — второй раз не рисовать.
        if (clamped > 0 && this._messagesRenderDeferred && !this.chatFeedReady?.()
            && !(animate && this.messageRenderRaf && this.isMobileLayout())) this._renderMessagesNow?.();
        body.classList.toggle('mobile-nav-instant', !animate);
        // Доводка перехода (тап по диалогу, «назад», отпущенный свайп) двигает
        // #viewChat с обеими матовыми поверхностями внутри ровно так же, как
        // перетаскивание пальцем, но стекло снималось только на время
        // перетаскивания: все 320 мс анимации каждый кадр заново размывал полосу
        // во всю ширину. На время доводки — тот же режим, что и при жесте.
        if (animate && moved && this.isMobileLayout()) {
            // Капля размытия в движении на выезде чата (длительность — как у перехода
            // #viewChat в style.css, 320 мс).
            const chatView = document.getElementById('viewChat');
            if (chatView?.classList.contains('active')) this.motionBlurAnimate?.(chatView, { duration: 320, peak: 0.8 });
            body.classList.add('mobile-nav-animating');
            clearTimeout(this._mobileNavAnimTimer);
        }
        const vc = document.getElementById('viewChat');
        const place = () => {
            this._mobileNavPending = false;
            if (animate && moved) {
                this._mobileNavAnimTimer = setTimeout(() => body.classList.remove('mobile-nav-animating'), 400);
            }
            const easing = animate && fromDrag ? 'cubic-bezier(.22,.72,.24,1)' : '';
            for (const el of [vc, document.querySelector('.mobile-dock')]) if (el) el.style.transitionTimingFunction = easing;
            if (vc) vc.style.transform = `translateX(${((1 - clamped) * 100).toFixed(4)}%)`;
            this.applyMobileDockTransform(clamped);
        };
        const hold = this._mobileNavHold = (this._mobileNavHold || 0) + 1;
        // Лента открываемого чата ещё не нарисована (scheduleRenderMessages): сначала она, за краем экрана,
        // потом въезд. Вместе они попадали в один кадр, и GPU рисовал чат уже во время движения — 2–4 кадра
        // терялись в самом его начале (V2036, 2026-12-22).
        if (animate && moved && clamped === 1 && this.messageRenderRaf && this.isMobileLayout()) {
            // Кадр ленты и сразу следующий: дольше стоять нельзя, касание должно отвечать. Док ждёт вместе
            // с чатом (_mobileNavPending, syncMobileChrome) — иначе он уезжал первым, а чат его догонял.
            this._mobileNavPending = true;
            const go = () => { if (hold === this._mobileNavHold) place(); };
            requestAnimationFrame(() => requestAnimationFrame(go));
        } else place();
        this.notifyNativeMobileNav(clamped, animate);
    }

    // Док уезжает вниз только на экране чата (там под ним поле ввода). Хаб,
    // ZaliCoin и Настройки — полные экраны, между которыми переходят этим же
    // доком; нативная панель (iOS) оставляет себя видимой на них (см.
    // notifyNativeMobileNav), а веб-док прятался вместе с чатом и
    // оставлял Хаб без пути назад.
    applyMobileDockTransform(progress) {
        const dock = document.querySelector('.mobile-dock');
        if (!dock) return;
        const chatScreen = !!document.getElementById('viewChat')?.classList.contains('active');
        const value = chatScreen ? Math.max(0, Math.min(1, Number(progress) || 0)) : 0;
        // Уехать надо на собственную высоту ПЛЮС отступ от низа (CSS: bottom =
        // 10–12px + --m-safe-bottom) и тень. Раньше было 140 % высоты: в
        // Android-оболочке --m-safe-bottom = 48px (кнопочная навигация), и 140 %
        // от 57px не хватало — на экране чата из-под низа торчали ~35px дока
        // поверх системных кнопок, под полем ввода.
        const v = value.toFixed(4);
        dock.style.transform = value
            ? `translate(-50%, calc(${v} * (100% + var(--m-safe-bottom, 0px) + 28px)))`
            : 'translate(-50%, 0)';
    }

    // The iOS shell hides the web .mobile-dock and draws its own native bar
    // over the WebView, so that bar can't see the transform above — it has to be
    // told, or it keeps sitting on top of the chat's message input. `animate`
    // separates a finger-tracked drag (native must follow instantly, frame by
    // frame) from a committed transition (native runs its own ~240ms slide).
    // Re-reports the current position from the DOM. Needed wherever the position
    // itself didn't change but what it *means* for the native bar did:
    // setMobileNavProgress() only fires on an actual move, so a session that
    // lands straight on a screen (guest login opening the chat placeholder, a
    // restored conversation, the login overlay closing) would never report
    // anything and the bar would stay wherever it was — parked over the message
    // input, or floating over a chat. Derived from the DOM, not from
    // _mobileNavProgress, which is undefined until the first navigation.
    syncNativeMobileNav() {
        if (!this.nativeSupports('mobileNav')) return;
        // Never yank the bar out from under a finger mid-swipe.
        if (document.body?.classList.contains('mobile-nav-dragging')) return;
        const listVisible = !!document.body?.classList.contains('mobile-sidebar-open');
        this.notifyNativeMobileNav(listVisible ? 0 : this.currentMobileNavProgress(), true);
    }

    notifyNativeMobileNav(progress, animate) {
        if (!this.nativeSupports('mobileNav')) return;
        // Only the chat screen wants the bar gone. Settings/Хаб/ZaliCoin close
        // the mobile sidebar too — which drives progress to 1 — but they are
        // full screens the user navigates *between* with that very bar, so
        // report 0 for them regardless of the nav transform.
        // The login overlay covers whichever view is active underneath (normally
        // the chat one) — leave the bar alone there, as it was before.
        const authUp = !!document.getElementById('authOverlay')?.classList.contains('visible');
        const chatScreen = !authUp
            && !!document.getElementById('viewChat')?.classList.contains('active');
        const value = chatScreen ? (Number(progress) || 0) : 0;
        const flag = !!animate;
        // Какая секция активна сейчас. Нативная панель (iOS) рисуется поверх
        // вебвью и прячет веб-док, поэтому подсветку своей активной вкладки она
        // взять неоткуда не может: её собственный `selected` — это локальное
        // состояние, меняющееся только от тапа по ней самой. А в Хаб и Настройки
        // можно уйти и другим путём (сегмент-контрол внутри настроек), после чего
        // подсветка начинала врать. Считается ровно теми же условиями, что и
        // класс .active на кнопках веб-дока в syncMobileChrome().
        const section = this.activeMobileNavSection();
        // Drag frames arrive at display rate; only the visible steps are worth
        // a bridge hop.
        if (this._lastNativeNavProgress != null
            && Math.abs(value - this._lastNativeNavProgress) < 0.01
            && flag === this._lastNativeNavAnimate
            && section === this._lastNativeNavSection) return;
        this._lastNativeNavProgress = value;
        this._lastNativeNavAnimate = flag;
        this._lastNativeNavSection = section;
        this.postNativeMessage({
            type: NativeMessageTypes.MOBILE_NAV_PROGRESS,
            progress: value,
            animate: flag,
            section,
        });
    }

    /** 'chats' | 'servers' | 'zalicoin' | 'map' | 'hub' — источник истины для подсветки и веб-дока,
     * и нативной панели. Настройки в доке нет: они открываются из Хаба, поэтому подсвечивают Хаб. */
    activeMobileNavSection() {
        if (document.getElementById('viewSettings')?.classList.contains('active')) return 'hub';
        if (document.getElementById('viewZaliCoin')?.classList.contains('active')) return 'zalicoin';
        if (document.getElementById('viewMap')?.classList.contains('active')) return 'map';
        if (document.getElementById('viewHub')?.classList.contains('active')) return 'hub';
        return this.uiNavMode() === 'servers' ? 'servers' : 'chats';
    }

    /** Раздел кнопки веб-дока: 'chats' | 'servers' | 'zalicoin' | 'hub'. */
    mobileDockSectionOf(button) {
        return ({ mobileChatsBtn: 'chats', mobileServersBtn: 'servers', mobileZaliCoinBtn: 'zalicoin', mobileMapBtn: 'map', mobileHubBtn: 'hub' })[button?.id] || '';
    }

    /** Ставит капсулу под активную кнопку дока. Во время перетаскивания не трогает —
     *  там её ведёт setupMobileDockDrag. */
    syncMobileDockThumb() {
        // Нативная панель (iOS) рисует свою и прячет веб-док.
        if (this.nativeSupports('mobileNav')) return;
        // На десктопной раскладке док скрыт; переход в мобильную раскладку
        // пересинхронизирует капсулу (ResizeObserver дока в setupMobileDockDrag).
        if (!this.isMobileLayout()) return;
        const dock = document.getElementById('mobileDock');
        const thumb = dock?.querySelector('.mobile-dock-thumb');
        if (!dock || !thumb) return;
        const active = dock.querySelector('.mobile-dock-btn.active');
        // Раздел без кнопки в доке (Хаб при выключенном новом интерфейсе, а настройки
        // подсвечивают именно Хаб): капсула оставалась под прежним пунктом и врала,
        // что мы всё ещё в нём. Нет активной кнопки — капсулы нет.
        dock.classList.toggle('no-active', !active);
        if (!active) return;
        if (dock.classList.contains('is-dragging')) {
            // Жест идёт — капсулу ведёт он. Но класс мог пережить жест: pointerup/cancel
            // потерялся (свёрнули приложение, системный жест), и капсула навсегда
            // застывала там, где её бросили, — а раздел при этом переключался.
            if (dock.__dockDrag?.moved) return;
            dock.classList.remove('is-dragging');
            dock.querySelectorAll('.is-target').forEach((b) => b.classList.remove('is-target'));
            thumb.style.setProperty('--tg', '0px');
        }
        // Геометрия — только из кеша, который снимает ResizeObserver дока (после
        // раскладки, бесплатно). Прямое чтение offsetLeft/offsetWidth здесь идёт
        // сразу после перерисовки экрана (клик по вкладке) и заставляло браузер
        // синхронно пересчитать раскладку всей страницы: 26–48 мс на переключение при
        // CPU ×12 (замер 2026-11-15) — фриз на каждом касании, как только на Android
        // вместо нативной панели стал работать веб-док. Кеша ещё нет — первый же
        // замер наблюдателя поставит капсулу сам.
        const slot = dock.__dockGeom?.byEl.get(active);
        if (!slot) {
            // Кеш не знает активную кнопку (снят, пока она была скрыта или док не
            // был виден) — капсула иначе осталась бы под прежним пунктом. Один
            // внеочередной замер; защита от рекурсии — measure сам зовёт нас.
            if (dock.__measureDock && !dock.__measuring && dock.classList.contains('visible')) {
                dock.__measuring = true;
                try { dock.__measureDock(); } finally { dock.__measuring = false; }
            }
            return;
        }
        thumb.style.setProperty('--tw', `${slot.width}px`);
        thumb.style.setProperty('--tx', `${slot.left}px`);
    }

    /**
     * Перетаскивание по доку: палец или мышь двигают капсулу плавно, она немного
     * растёт, а при отпускании встаёт под ближайший пункт и переключает раздел.
     * Короткий тап (без движения дальше порога) остаётся обычным кликом кнопки.
     */
    setupMobileDockDrag() {
        // Веб-док скрыт нативной панелью — перетаскивать нечего, а слушатели resize
        // и чтение геометрии были бы чистой нагрузкой.
        if (this.nativeSupports('mobileNav')) return;
        const dock = document.getElementById('mobileDock');
        if (!dock || dock.__dockDragBound) return;
        dock.__dockDragBound = true;
        const thumb = dock.querySelector('.mobile-dock-thumb');
        const buttons = [...dock.querySelectorAll('.mobile-dock-btn')];
        if (!thumb || buttons.length < 2) return;
        const DRAG_SLOP = 6;
        // «Рост» капсулы под пальцем — px с каждой стороны (вмещается в поля дока).
        const GROW = '3px';
        let drag = null;

        // Тёмная копия подписей внутри капсулы: капсула лежит над кнопками и обрезает
        // копию, поэтому под ней текст и иконка тёмные, а вне капсулы остаются светлыми —
        // как фильтр. Копия обязана совпадать с рядом кнопок до пикселя, иначе подпись
        // удваивается: ряд встаёт в те же x/y/ширину (offsetLeft/offsetTop первой кнопки
        // уже включают padding и рамку дока), сдвиг — переменная --tx капсулы.
        const ink = document.createElement('div');
        ink.className = 'mobile-dock-ink';
        ink.setAttribute('aria-hidden', 'true');
        ink.innerHTML = buttons.map((b) => `<span class="mobile-dock-btn mobile-dock-ink-item">${b.innerHTML}</span>`).join('');
        thumb.appendChild(ink);
        const inkItems = [...ink.children];
        // Геометрия кнопок снимается в одном месте — в ResizeObserver: он срабатывает
        // после раскладки, и чтение offset* там ничего не пересчитывает. Всё остальное
        // (капсула на переключении, начало жеста, копия подписей) берёт её из кеша и
        // раскладку не трогает. Положение кнопок меняется только вместе с размером
        // (ширина дока, скрытый пункт — у остальных меняется ширина), поэтому наблюдать
        // размеры дока и кнопок достаточно.
        const measure = () => {
            const slots = buttons
                .filter((b) => b.offsetWidth > 0)
                .map((b) => ({ el: b, left: b.offsetLeft, width: b.offsetWidth, top: b.offsetTop, height: b.offsetHeight }));
            dock.__dockGeom = { slots, byEl: new Map(slots.map((slot) => [slot.el, slot])), thumbTop: thumb.offsetTop };
            syncInk();
            this.syncMobileDockThumb();
        };
        const syncInk = () => {
            const geom = dock.__dockGeom;
            if (!geom || !geom.slots.length) return;
            const first = geom.slots[0];
            const last = geom.slots[geom.slots.length - 1];
            buttons.forEach((b, i) => { inkItems[i].style.display = geom.byEl.has(b) ? '' : 'none'; });
            ink.style.setProperty('--ink-x', `${first.left}px`);
            ink.style.setProperty('--ink-y', `${first.top - geom.thumbTop}px`);
            ink.style.setProperty('--ink-w', `${last.left + last.width - first.left}px`);
            ink.style.setProperty('--ink-h', `${first.height}px`);
            ink.style.gap = getComputedStyle(dock).columnGap;
        };
        dock.__syncDockInk = syncInk;
        dock.__measureDock = measure;
        if (typeof ResizeObserver === 'function') {
            const observer = new ResizeObserver(measure);
            observer.observe(dock);
            buttons.forEach((b) => observer.observe(b));
        } else {
            measure();
            window.addEventListener('resize', measure);
        }

        // Только видимые пункты: у скрытого (Хаб при выключенном новом интерфейсе)
        // offsetLeft = 0, и граница «последнего» пункта уезжала к левому краю —
        // капсулу можно было вывести за док. Список — из кеша геометрии.
        const visibleSlots = () => dock.__dockGeom?.slots || [];
        const clampX = (x, slots) => Math.min(Math.max(x, slots[0].left), slots[slots.length - 1].left);
        const nearestSlot = (x, slots) => {
            const center = x + slots[0].width / 2;
            let best = slots[0];
            let bestDist = Infinity;
            for (const slot of slots) {
                const dist = Math.abs(slot.left + slot.width / 2 - center);
                if (dist < bestDist) { best = slot; bestDist = dist; }
            }
            return best;
        };
        // Непрерывный индекс раздела под капсулой: 0 — первый пункт, n−1 — последний.
        const progressOf = (x, slots) => {
            if (slots.length < 2) return 0;
            const step = (slots[slots.length - 1].left - slots[0].left) / (slots.length - 1);
            return step > 0 ? (x - slots[0].left) / step : 0;
        };

        dock.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            const pressed = e.target.closest('.mobile-dock-btn');
            if (!pressed) return;
            // Прежний жест не закончился (его pointerup потерялся) — закрыть его, иначе
            // капсула и лента остались бы на полпути.
            if (drag) finishDrag({ pointerId: drag.id }, true);
            const slots = visibleSlots();
            if (slots.length < 2) return;
            const activeEl = dock.querySelector('.mobile-dock-btn.active');
            const startTx = (slots.find((slot) => slot.el === activeEl) || slots[0]).left;
            drag = { id: e.pointerId, startX: e.clientX, startTx, moved: false, slots, x: startTx, pressed };
            dock.__dockDrag = drag;
            // Снимок старого экрана для въезда по касанию — пока палец лежит (mobile_pager.js).
            if (pressed !== activeEl) this.mobilePagerPrepareTap?.(this.mobileDockSectionOf(pressed));
        });
        // Нажатие на кнопку не должно забирать фокус и ставить каретку выделения:
        // каретка в документе пересчитывается каждым кадром (VisibleUnits ~3 мс на
        // кадр всей доводки), смена фокуса — лишний пересчёт стилей в обработчике click.
        // click от этого не отменяется.
        dock.addEventListener('mousedown', (e) => {
            if (e.target.closest('.mobile-dock-btn')) e.preventDefault();
        });

        dock.addEventListener('pointermove', (e) => {
            if (!drag || e.pointerId !== drag.id) return;
            const dx = e.clientX - drag.startX;
            if (!drag.moved) {
                if (Math.abs(dx) < DRAG_SLOP) return;
                drag.moved = true;
                try { dock.setPointerCapture(e.pointerId); } catch (err) { /* не критично */ }
                dock.classList.add('is-dragging');
                thumb.style.setProperty('--tg', GROW);
                // Разделы едут за капсулой (mobile_pager.js).
                this.mobilePagerStart?.(drag.slots.map((slot) => this.mobileDockSectionOf(slot.el)));
            }
            const x = clampX(drag.startTx + dx, drag.slots);
            drag.x = x;
            thumb.style.setProperty('--tx', `${x}px`);
            const target = nearestSlot(x, drag.slots).el;
            buttons.forEach((b) => b.classList.toggle('is-target', b === target));
            this.mobilePagerMove?.(progressOf(x, drag.slots));
        });

        const finishDrag = (e, cancelled) => {
            if (!drag || e.pointerId !== drag.id) return;
            const { moved, slots, x, pressed } = drag;
            drag = null;
            dock.__dockDrag = null;
            if (!moved) {
                // Касание: click придёт следом и заберёт снимок; если нет — он уберётся сам.
                if (cancelled) this.mobilePagerDropPrepared?.();
                else this.mobilePagerReleasePrepared?.();
                // iOS 26: у дока touch-action:none, и нативный click после касания не
                // приходит — раздел переключался только «перекатом» капсулы (репорт
                // 2026-11-27). Нажатие засчитываем сами по pointerup; пришедший следом
                // настоящий click гасится флагом ниже — сперва клик, потом флаг, иначе
                // перехватчик проглотил бы и наш.
                if (!cancelled && pressed && pressed.isConnected) {
                    dock.__suppressDockClick = false;
                    pressed.click();
                    dock.__suppressDockClick = true;
                    setTimeout(() => { dock.__suppressDockClick = false; }, 350);
                }
                return;
            }
            dock.classList.remove('is-dragging');
            thumb.style.setProperty('--tg', '0px');
            buttons.forEach((b) => b.classList.remove('is-target'));
            const current = dock.querySelector('.mobile-dock-btn.active');
            const target = cancelled ? current : nearestSlot(x, slots).el;
            // Лента разделов доезжает до выбранного; настоящий экран под ней
            // переключается кликом ниже, сразу.
            this.mobilePagerEnd?.(Math.max(0, slots.findIndex((slot) => slot.el === target)));
            if (target && target !== current) {
                // Кнопка сама вызовет переход и обновит подсветку через syncMobileDock().
                target.click();
            } else {
                this.syncMobileDockThumb();
            }
            // Браузер может отправить свой click после отпускания — он уже не нужен.
            dock.__suppressDockClick = true;
            setTimeout(() => { dock.__suppressDockClick = false; }, 350);
        };
        dock.addEventListener('pointerup', (e) => finishDrag(e, false));
        dock.addEventListener('pointercancel', (e) => finishDrag(e, true));
        // Захват указателя отобрали, а pointerup не пришёл (после обычного pointerup
        // drag уже null, и это событие ничего не делает).
        // Только потеря захвата САМОГО дока: у касания неявный захват на кнопке, а
        // setPointerCapture(dock) при первом движении забирает его — кнопка теряет захват,
        // событие всплывает (lostpointercapture всплывает) и без этой проверки отменяло бы
        // жест в самом начале.
        dock.addEventListener('lostpointercapture', (e) => {
            if (e.target === dock) finishDrag(e, true);
        });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && drag) finishDrag({ pointerId: drag.id }, true);
        });

        dock.addEventListener('click', (e) => {
            if (!dock.__suppressDockClick) return;
            dock.__suppressDockClick = false;
            e.stopPropagation();
            e.preventDefault();
        }, true);

    }

    /** Телефон: чат целиком за краем экрана — под списком или под другим экраном. */
    isMobileChatOffscreen() {
        if (!this.isMobileLayout?.()) return false;
        const vc = typeof document !== 'undefined' ? document.getElementById('viewChat') : null;
        if (!vc) return false;
        if (!vc.classList.contains('active')) return true;
        if (document.body?.classList.contains('mobile-nav-dragging')) return false;
        return this.currentMobileNavProgress() <= 0;
    }

    currentMobileNavProgress() {
        return typeof this._mobileNavProgress === 'number' ? this._mobileNavProgress : 1;
    }

    // Горизонтальные жесты на экране чата. Вертикаль принадлежит прокрутке ленты,
    // горизонталь — нам, и у неё два значения:
    //
    //  • вправо, откуда угодно — назад к списку: чат едет за пальцем и открывает
    //    список под собой (зеркало перехода в setMobileSidebarOpen). Раньше жест
    //    начинался только в полосе 28px у левого края — а именно её Android в
    //    жестовой навигации забирает под системное «назад», так что в оболочке
    //    он почти не срабатывал;
    //  • влево по сообщению — ответить на него: строка уезжает, справа
    //    проявляется значок, отпускание за порогом открывает плашку ответа.
    //
    // Слушатели пассивные. Прежний `touchmove` с `passive: false` на #viewChat
    // делал блокирующей каждую прокрутку ленты: браузер обязан дождаться
    // обработчика, прежде чем сдвинуть контент, и любой занятый кадр главного
    // потока (приём сообщения, перерисовка) превращался в рывок под пальцем.
    // Теперь вертикаль отдана компоновщику целиком (`touch-action: pan-y` на
    // ленте в style.css): жест, начатый горизонтально, браузер прокруткой не
    // считает вовсе, поэтому отменять его через preventDefault не нужно.
    setupMobileNavGestures() {
        const chatEl = document.getElementById('viewChat');
        if (!chatEl || chatEl.__mobileSwipeNavBound) return;
        chatEl.__mobileSwipeNavBound = true;

        const LOCK_SLOP = 10;       // сколько пальцу пройти до выбора направления
        const REPLY_TRIGGER = 54;   // после этого отпускание = «ответить»
        const REPLY_MAX = 78;       // дальше строка не едет
        // Всё, что само владеет горизонтальным движением или выделением текста.
        const OWN_GESTURE = 'input, textarea, select, [contenteditable="true"], pre, video[controls], '
            + '.voice-panel, .draft-attachments, .server-rail, [data-no-swipe]';
        let mode = null;            // null | 'pending' | 'back' | 'reply'
        let startX = 0;
        let startY = 0;
        let viewportWidth = 1;
        let velocity = 0;
        let lastT = 0;
        let lastDx = 0;
        let row = null;
        let armed = false;
        let hint = null;

        const replyHint = () => {
            if (hint) return hint;
            hint = document.createElement('div');
            hint.className = 'swipe-reply-hint';
            hint.setAttribute('aria-hidden', 'true');
            hint.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" '
                + 'stroke-linecap="round" stroke-linejoin="round"><path d="M10 8 5 13l5 5"/>'
                + '<path d="M5 13h9a5 5 0 0 1 5 5v1"/></svg>';
            chatEl.appendChild(hint);
            return hint;
        };

        const releaseRow = () => {
            if (row) {
                row.classList.remove('swipe-reply-drag');
                row.classList.add('swipe-reply-settle');
                row.style.transform = '';
                const settled = row;
                setTimeout(() => settled.classList.remove('swipe-reply-settle'), 220);
            }
            if (hint) {
                hint.classList.remove('visible', 'armed');
                hint.style.transform = '';
            }
            row = null;
            armed = false;
        };

        const reset = () => {
            mode = null;
            velocity = 0;
            lastT = 0;
            lastDx = 0;
        };

        chatEl.addEventListener('touchstart', (e) => {
            if (mode) { releaseRow(); reset(); }
            if (!this.isMobileLayout() || e.touches.length !== 1) return;
            if (this.currentMobileNavProgress() < 0.98) return;
            const touch = e.touches[0];
            const target = e.target;
            if (!touch || target?.closest?.(OWN_GESTURE)) return;
            mode = 'pending';
            startX = touch.clientX;
            startY = touch.clientY;
            viewportWidth = window.innerWidth || 1;
            const candidate = target?.closest?.('#msgs .msg[data-message-id]');
            row = candidate && !candidate.classList.contains('notice') ? candidate : null;
        }, { passive: true });

        chatEl.addEventListener('touchmove', (e) => {
            if (!mode) return;
            if (e.touches.length !== 1) { releaseRow(); reset(); return; }
            const touch = e.touches[0];
            const dx = touch.clientX - startX;
            const dy = touch.clientY - startY;

            if (mode === 'pending') {
                // Вертикальное намерение — это прокрутка, жест не наш.
                if (Math.abs(dy) >= LOCK_SLOP && Math.abs(dy) >= Math.abs(dx)) { row = null; reset(); return; }
                if (Math.abs(dx) < LOCK_SLOP || Math.abs(dx) < Math.abs(dy) * 1.3) return;
                if (dx > 0) {
                    mode = 'back';
                    row = null;
                    document.body?.classList.add('mobile-nav-dragging');
                    // Список должен стоять на месте (Y=0) к началу движения: чат
                    // съезжает с него вправо, а не список поднимается снизу.
                    document.body?.classList.add('mobile-list-visible');
                    this.setMobileListParked(false);
                } else if (row) {
                    mode = 'reply';
                    row.classList.remove('swipe-reply-settle');
                    row.classList.add('swipe-reply-drag');
                    const rect = row.getBoundingClientRect();
                    const host = chatEl.getBoundingClientRect();
                    const el = replyHint();
                    el.style.top = `${Math.round(rect.top - host.top + rect.height / 2)}px`;
                    el.classList.add('visible');
                } else {
                    reset();
                    return;
                }
                // Отсчёт пути — от точки выбора направления, без скачка на LOCK_SLOP.
                startX = touch.clientX;
                return;
            }

            if (mode === 'back') {
                const now = (e.timeStamp || Date.now());
                if (lastT && now > lastT) velocity = (dx - lastDx) / (now - lastT); // px/ms
                lastT = now;
                lastDx = dx;
                const progress = Math.max(0, Math.min(1, 1 - dx / viewportWidth));
                this.setMobileNavProgress(progress, { animate: false });
                return;
            }

            // reply: строка идёт за пальцем с нарастающим сопротивлением.
            const pull = Math.max(0, -dx);
            const offset = pull <= REPLY_TRIGGER
                ? pull
                : Math.min(REPLY_MAX, REPLY_TRIGGER + (pull - REPLY_TRIGGER) * 0.35);
            row.style.transform = `translate3d(${-offset.toFixed(1)}px, 0, 0)`;
            const nowArmed = pull >= REPLY_TRIGGER;
            if (hint) {
                const k = Math.min(1, pull / REPLY_TRIGGER);
                hint.style.transform = `translate3d(0, -50%, 0) scale(${(0.5 + k * 0.5).toFixed(3)})`;
                hint.style.opacity = k.toFixed(3);
                hint.classList.toggle('armed', nowArmed);
            }
            if (nowArmed && !armed && navigator.vibrate) {
                try { navigator.vibrate(8); } catch (err) { /* нет вибро */ }
            }
            armed = nowArmed;
        }, { passive: true });

        const finish = (cancelled) => {
            if (!mode) return;
            if (mode === 'back') {
                document.body?.classList.remove('mobile-nav-dragging');
                // Быстрый смах подтверждает переход и на коротком пути — как
                // системный «назад»; иначе решает положение (40% пути).
                const flicked = !cancelled && velocity > 0.45;
                const openList = !cancelled && (flicked || this.currentMobileNavProgress() < 0.6);
                this.setMobileSidebarOpen(openList, { animate: true });
            } else if (mode === 'reply') {
                const messageId = row?.getAttribute('data-message-id');
                const go = !cancelled && armed && messageId;
                if (hint) hint.style.opacity = '';
                releaseRow();
                if (go) this.startReplyToMessage(messageId);
            }
            row = null;
            reset();
        };

        chatEl.addEventListener('touchend', () => finish(false), { passive: true });
        chatEl.addEventListener('touchcancel', () => finish(true), { passive: true });
    }

    // Телефон без выбранного разговора открывается на списке диалогов. Раньше
    // вход (и запуск с пустой сессией) оставлял на экране чата заглушку
    // «Выберите собеседника» со стрелкой «назад» и выключенным полем ввода —
    // экран, на котором нечего делать, а список был в одном лишнем шаге.
    landMobileOnListIfEmpty() {
        if (!this.isMobileLayout()) return;
        const body = document.body;
        if (!body || body.classList.contains('mobile-sidebar-open')
            || body.classList.contains('mobile-nav-dragging')) return;
        if (!document.getElementById('viewChat')?.classList.contains('active')) return;
        const selected = this.S?.navMode === 'servers'
            ? !!this.currentServerChatKey()
            : !!String(this.S?.current || '').trim();
        if (selected) return;
        this.setMobileSidebarOpen(true, { animate: false });
        this.syncMobileChrome();
    }

    // True when sliding the chat screen back in would actually show something:
    // the chat view is the active one AND it has a conversation loaded. Without
    // this the forward-swipe would drag in an empty "Выберите чат" placeholder.
    hasOpenMobileConversation() {
        if (!document.getElementById('viewChat')?.classList.contains('active')) return false;
        if (this.S?.navMode === 'servers') return !!this.currentServerChatKey();
        return !!String(this.S?.current || '').trim();
    }

    // Interactive forward-swipe: dragging left anywhere on the list screen pulls
    // the last open chat back in from the right — the mirror of the back-swipe
    // above, and the reason dialog rows no longer own a horizontal gesture of
    // their own (swipe-to-delete was removed; the row's × button deletes).
    //
    // Bound on .sidebar rather than #viewChat because while the list is showing
    // it is the sidebar that's under the finger — #viewChat is parked off-screen
    // to the right at that point.
    setupMobileForwardNavGesture() {
        const sidebarEl = document.querySelector('.sidebar');
        if (!sidebarEl || sidebarEl.__mobileForwardSwipeBound) return;
        sidebarEl.__mobileForwardSwipeBound = true;

        // Ближе — это ещё касание строки (bindRowTap): сползший палец открывал бы последний чат вместо нажатого.
        const DRAG_ACTIVATE = ZaliInterface.TAP_DRIFT;
        let tracking = false;
        let dragging = false;
        let startX = 0;
        let startY = 0;
        let viewportWidth = 1;
        let velocity = 0;
        let lastT = 0;
        let lastDx = 0;

        const reset = () => {
            tracking = false;
            dragging = false;
            velocity = 0;
            lastT = 0;
            lastDx = 0;
        };

        sidebarEl.addEventListener('touchstart', (e) => {
            if (!this.isMobileLayout()) return;
            // Only from the settled list screen, and only when there is a chat
            // to come back to.
            if (this.currentMobileNavProgress() > 0.02) return;
            if (!this.hasOpenMobileConversation()) return;
            const touch = e.touches[0];
            if (!touch) return;
            // Anything that owns horizontal dragging itself (text fields, the
            // horizontally scrolling server rail) keeps its gesture.
            if (e.target?.closest?.('input, textarea, [contenteditable="true"], .server-rail, .mode-switch')) return;
            tracking = true;
            dragging = false;
            startX = touch.clientX;
            startY = touch.clientY;
            viewportWidth = window.innerWidth || 1;
        }, { passive: true });

        sidebarEl.addEventListener('touchmove', (e) => {
            if (!tracking) return;
            const touch = e.touches[0];
            if (!touch) return;
            const dx = touch.clientX - startX;
            const dy = touch.clientY - startY;
            if (!dragging) {
                // Vertical intent wins — never fight the dialog list's scroll.
                if (Math.abs(dy) > Math.abs(dx) + 4) { reset(); return; }
                if (dx > -DRAG_ACTIVATE || Math.abs(dx) < Math.abs(dy) * 1.3) return;
                dragging = true;
                document.body?.classList.add('mobile-nav-dragging');
                // The list must stay put at Y=0 for the whole drag — the chat
                // slides in over it, the list never moves.
                document.body?.classList.add('mobile-list-visible');
                this.setMobileListParked(false);
            }
            if (dragging) {
                const now = (e.timeStamp || Date.now());
                if (lastT && now > lastT) velocity = (dx - lastDx) / (now - lastT); // px/ms
                lastT = now;
                lastDx = dx;
                const progress = Math.max(0, Math.min(1, (-dx - DRAG_ACTIVATE) / viewportWidth));
                this.setMobileNavProgress(progress, { animate: false });
            }
        // Пассивный, как и жест чата: вертикаль списка диалогов — у компоновщика
        // (`touch-action: pan-y` на .contacts), и прокрутка списка больше не ждёт
        // этот обработчик на каждом движении пальца.
        }, { passive: true });

        const finish = () => {
            if (!tracking) return;
            document.body?.classList.remove('mobile-nav-dragging');
            if (dragging) {
                // Mirror of the back-swipe: a fast flick commits regardless of
                // distance, otherwise the 40%-travelled position decides.
                const flicked = velocity < -0.45;
                const openChat = flicked || this.currentMobileNavProgress() > 0.4;
                this.setMobileSidebarOpen(!openChat, { animate: true });
                // A drag that ended over a dialog row must not also count as a
                // tap on it (which would open that chat instead of the last one).
                this._suppressNextSidebarClick = true;
                setTimeout(() => { this._suppressNextSidebarClick = false; }, 400);
            }
            reset();
        };

        sidebarEl.addEventListener('touchend', finish, { passive: true });
        sidebarEl.addEventListener('touchcancel', finish, { passive: true });
        sidebarEl.addEventListener('click', (e) => {
            if (!this._suppressNextSidebarClick) return;
            this._suppressNextSidebarClick = false;
            e.preventDefault();
            e.stopPropagation();
        }, true);
    }

    /**
     * Фокус в поле только что открытого листа. На Android — когда лист почти доехал: клавиатура меняет высоту
     * страницы, и всё нарисованное рисуется заново прямо под едущим листом. На iOS — сразу: вне обработчика
     * касания Safari клавиатуру не покажет.
     */
    focusSheetField(field) {
        if (!field) return;
        // Клавиатура уже открыта (окно поверх набора) — ждать нечего.
        if (this._kbdOpen || !this.isMobileLayout?.() || !/Android/i.test(navigator.userAgent)) { field.focus(); return; }
        setTimeout(() => {
            if (!field.isConnected || !field.getClientRects().length) return;
            // Человек уже нажал другое поле этого листа — не отбирать фокус.
            const now = document.activeElement;
            if (now && now !== field && now.matches('input, textarea, select') && field.closest('.coin-transfer-box')?.contains(now)) return;
            field.focus({ preventScroll: true });
        }, 320);
    }

    // Экранная клавиатура: одна модель на все оболочки.
    //
    // Клавиатура приходит двумя разными способами, и раньше учитывался только
    // один, причём в двух правилах CSS (отступы ленты):
    //  • Android-оболочка и Chrome с `interactive-widget=resizes-content` сжимают
    //    сам вьюпорт раскладки — `innerHeight` уменьшается, приложение (100vh)
    //    садится над клавиатурой само, `--kbd-inset` остаётся 0;
    //    (оболочка — только на планшете; на телефоне она вьюпорт не трогает и сообщает высоту клавиатуры
    //    сама, `window.__zaliKeyboard`: сжатый вебвью ~0,2 с показывал пустую полосу вместо низа экрана);
    //  • iOS (Safari, WKWebView, PWA) вьюпорт раскладки не трогает: клавиатура
    //    ложится ПОВЕРХ страницы, уменьшается только `visualViewport`. Всё, что
    //    прижато к низу (поле ввода, нижние листы, список), оказывалось под ней,
    //    а Safari «спасал» поле, сдвигая страницу вверх вместе с шапкой.
    //
    // Поэтому наружу отдаются три вещи, и остальное делает CSS:
    //  • `--app-h` на <html> — высота видимой области. Пишется ТОЛЬКО когда
    //    клавиатура перекрывает раскладку (второй случай): `.app` сжимается до
    //    видимой части, и каждый экран, а не только чат, заканчивается над
    //    клавиатурой. В первом случае свойство не пишется вовсе: смена
    //    наследуемого свойства на <html> — пересчёт стилей всего документа, а
    //    Chrome на Android меняет высоту и на промежуточных шагах клавиатуры
    //    (наша оболочка — один раз, `imeAnimationTarget` в MainActivity.kt);
    //  • `--kbd-inset` — сколько раскладки закрыто клавиатурой (для
    //    `position: fixed`, которые от `.app` не зависят);
    //  • `body.kbd-open` — клавиатура на экране. По нему прячется док, снимается
    //    нижний безопасный отступ (под клавиатурой он — пустая полоса) и
    //    ужимаются поля.
    setupMobileKeyboardAvoidance() {
        if (this._mobileKeyboardBound) return;
        this._mobileKeyboardBound = true;
        const vv = window.visualViewport || null;
        const root = document.documentElement;
        // Клавиатура ниже этого не бывает; панель адреса браузера и полоса
        // подсказок — бывают, и они не должны переключать раскладку.
        const KEYBOARD_MIN = 120;
        let baselineWidth = 0;
        let baselineHeight = 0;
        let raf = 0;
        let lastInset = '';
        let lastAppH = '';
        let lastAppTop = '';
        let pinned = false;
        let idleGap = 0;
        let fullFor = 0;
        // Android-оболочка (MainActivity.kt): высота клавиатуры приходит от неё, вебвью не сжимается.
        // null — оболочка молчит (браузер, планшет): работает прежний разбор по вьюпорту.
        let nativeKbd = null;
        let overlayField = false;
        // Окна с собственным `--kbd-inset` в style.css (и список, который под клавиатурой не сжимается).
        const KEYBOARD_OVERLAYS = '.sidebar, .coin-transfer-modal, .rules-dialog, .voice-picker-overlay, '
            + '.avatar-crop-overlay, .server-overlay, .profile-overlay, .auth-overlay, .tr-overlay, .profile-side';
        // iOS (Safari, PWA с главного экрана, WKWebView): клавиатура лежит поверх страницы, и iOS
        // двигает документ к полю. Только там каркас прибивается к видимой области (см. apply).
        const iosLike = /iP(hone|ad|od)/.test(navigator.userAgent)
            || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

        const isTextEntry = (el) => {
            if (!el || el === document.body) return false;
            if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
            if (el.tagName !== 'INPUT') return false;
            return !/^(button|checkbox|radio|range|file|color|submit|reset|image|hidden)$/i.test(el.type || 'text');
        };

        const apply = () => {
            raf = 0;
            const body = document.body;
            if (!body) return;
            // Щипок масштабирует visualViewport — это не клавиатура.
            if (vv && Math.abs((vv.scale || 1) - 1) > 0.01) return;

            const layoutH = window.innerHeight || root.clientHeight || 0;
            const mobile = this.isMobileLayout();
            const native = nativeKbd !== null && mobile;
            const visibleH = native ? layoutH - nativeKbd : (vv ? vv.height : layoutH);
            // Без `- vv.offsetTop`: iOS на фокусе прокручивает документ к полю
            // (offsetTop > 0), и вычитание давало «клавиатуры нет» ровно пока
            // страница уехала вверх — шапка за краем, поле под клавиатурой
            // (запись экрана 2026-11-30). Верх мы всё равно возвращаем scrollTo ниже.
            const rawInset = native ? nativeKbd : (mobile && vv
                ? Math.max(0, Math.round(layoutH - vv.height))
                : 0);

            // Полная высота для этой ширины — наибольшая из виденных. Поворот
            // экрана меняет ширину и начинает отсчёт заново.
            const width = window.innerWidth || 0;
            if (width !== baselineWidth) {
                baselineWidth = width;
                baselineHeight = 0;
                idleGap = 0;
            }
            if (visibleH > baselineHeight) baselineHeight = visibleH;
            const covered = baselineHeight - visibleH;
            // Вторая опора: сжатие visualViewport относительно layout. Если страница
            // открылась уже с клавиатурой, «наибольшая виденная высота» сама мала и
            // `covered` врёт; `idleGap` (без клавиатуры, ≤ KEYBOARD_MIN) это не ломает.
            const shrunk = rawInset - idleGap;
            // Оболочка знает о клавиатуре точно — фокус не проверяем: поле может быть внутри аддона (iframe).
            const open = native ? nativeKbd > KEYBOARD_MIN
                : mobile && (covered > KEYBOARD_MIN || shrunk > KEYBOARD_MIN) && isTextEntry(document.activeElement);
            // Разница layout/visual viewport БЕЗ клавиатуры — не клавиатура. На iOS в
            // PWA с главного экрана `visualViewport.height` бывает короче `innerHeight`
            // на ~60 pt постоянно (баг-репорты 2026-11-27: поле ввода обрезано на этой
            // высоте, под ним и под доком полоса цвета темы). Раньше любая такая
            // разница считалась клавиатурой: `.app` ужимался до 791 pt навсегда, а
            // `--kbd-inset` поднимал список. Теперь вставка считается, только когда
            // клавиатура действительно открыта, и за вычетом этого «холостого» зазора.
            if (!native && !open && rawInset <= KEYBOARD_MIN) idleGap = rawInset;
            const inset = open ? Math.max(0, rawInset - idleGap) : 0;
            // Полная высота экрана — спрятанным вкладкам (style.css, `--m-full-h`): страница сжимается под
            // клавиатуру, а их раскладка остаётся прежней. Пишется один раз на наибольшую высоту: запись на
            // <html> — пересчёт стилей всего документа, а клавиатура проходит и промежуточные высоты.
            if (mobile && covered === 0 && baselineHeight !== fullFor && root.classList.contains('is-android-shell')) {
                const h = document.querySelector('.main')?.getBoundingClientRect().height || 0;
                if (h > 0) {
                    fullFor = baselineHeight;
                    root.style.setProperty('--m-full-h', `${h}px`);
                }
            }

            const insetValue = `${inset}px`;
            if (insetValue !== lastInset) {
                lastInset = insetValue;
                body.style.setProperty('--kbd-inset', insetValue);
            }
            // iOS, клавиатура открыта: каркас прибит к видимой области (`position: fixed`, top =
            // vv.offsetTop, высота = vv.height). Документ, который iOS двигает к полю, на раскладку
            // больше не влияет — поле ввода остаётся над клавиатурой, а экран перестаёт дрожать от
            // каждого такого сдвига (запись экрана 2026-12-04). Android и Chrome сжимают вьюпорт
            // сами, и их путь не меняется.
            const pin = open && iosLike && !!vv;
            // Оболочка Android: поле в окне или в списке поднимает само окно (`--kbd-inset`), а экран под ним
            // остаётся как есть — иначе он сжимался и рисовался заново при каждом открытии и закрытии.
            const field = document.activeElement;
            // Решает только само поле: окно закрылось, фокус вернулся на кнопку, а клавиатура ещё уезжает —
            // прежнее решение в силе.
            if (native && (isTextEntry(field) || field?.tagName === 'IFRAME')) overlayField = !!field.closest(KEYBOARD_OVERLAYS);
            const appH = ((inset > 0 && !(native && overlayField)) || pin) ? `${Math.round(visibleH)}px` : '';
            if (appH !== lastAppH) {
                lastAppH = appH;
                if (appH) root.style.setProperty('--app-h', appH);
                else root.style.removeProperty('--app-h');
            }
            const appTop = pin ? `${Math.round(vv.offsetTop)}px` : '';
            if (appTop !== lastAppTop) {
                lastAppTop = appTop;
                if (appTop) root.style.setProperty('--app-top', appTop);
                else root.style.removeProperty('--app-top');
            }
            if (pin !== pinned) {
                pinned = pin;
                body.classList.toggle('kbd-pinned', pin);
            }
            // iOS успевает сдвинуть страницу к полю до того, как приложение
            // сжалось: возвращаем её на место, иначе шапка остаётся за краем.
            // И без клавиатуры тоже: html/body — overflow:hidden, но iOS всё равно
            // оставляет документ прокрученным после фокуса, и полоса звонка с шапкой
            // уезжают под статус-бар (репорты 2026-11-27).
            // Возврат страницы наверх — только в момент открытия/закрытия клавиатуры, а не на
            // каждом событии. Во время набора iOS сама подводит страницу к каретке (vv.offsetTop
            // > 0), и прежний сброс на каждое событие вступал с ней в петлю: страница дёргалась,
            // поле ввода уезжало (запись экрана, 2026-12-04).
            const keyboardChanged = open !== !!this._kbdOpen;
            if (mobile && vv && (vv.offsetTop > 0 || window.scrollY > 0) && (keyboardChanged || !open)) {
                try { window.scrollTo(0, 0); } catch (e) { /* не критично */ }
            }

            if (keyboardChanged) {
                this._kbdOpen = open;
                body.classList.toggle('kbd-open', open);
                if (open) this.revealFocusedField();
                // Размер окна не меняется — то, что раньше делали обработчики resize.
                if (native) {
                    this.hideUserSuggest?.();
                    // В кадре, а не здесь: читает прокрутку, а стили только что изменены.
                    requestAnimationFrame(() => this.repinMessagesAfterViewportChange?.());
                }
            }
        };
        const schedule = () => {
            if (raf) return;
            raf = requestAnimationFrame(apply);
        };
        // Синхронно и до записи `--m-safe-bottom` (та же задача оболочки): сначала чтение размеров, потом все
        // записи — стили считаются один раз.
        window.__zaliKeyboard = (px) => {
            const value = Number.isFinite(px) && px >= 0 ? Math.round(px) : null;
            window.__zaliKeyboardInset = value;
            if (value === nativeKbd) return;
            nativeKbd = value;
            apply();
        };
        if (Number.isFinite(window.__zaliKeyboardInset)) nativeKbd = window.__zaliKeyboardInset;

        if (vv) {
            vv.addEventListener('resize', schedule);
            vv.addEventListener('scroll', schedule);
        }
        window.addEventListener('resize', schedule, { passive: true });
        // Фокус — половина условия: клавиатуру могли убрать жестом «назад», не
        // снимая фокус, а переход между полями на мгновение оставляет документ
        // без активного элемента — поэтому пересчёт в следующем кадре, а не сразу.
        document.addEventListener('focusin', schedule);
        document.addEventListener('focusout', schedule);
        // iOS на фокусе поля внизу прокручивает страницу вверх, а каркас в это же время
        // сжимается под клавиатуру — поле улетало под самый верх и через полсекунды
        // возвращалось. Куда прокручивать, iOS решает по положению поля в момент фокуса:
        // на этот момент уводим его выше экрана — прокручивать нечего.
        if (iosLike) {
            document.addEventListener('focusin', (event) => {
                const field = event.target;
                if (field?.id !== 'msgInput' || !this.isMobileLayout() || this._kbdOpen) return;
                field.style.transform = 'translateY(-2000px)';
                setTimeout(() => { field.style.transform = ''; }, 50);
            });
        }
        apply();
    }

    // Системное «назад» (кнопка или жест Android). Оболочка спрашивает веб, есть
    // ли что закрыть, и сворачивает приложение, только если ответ — нет. До этого
    // «назад» из открытого чата, меню сообщения или окна перевода сразу
    // выбрасывало из приложения: у оболочки не было ни одного обработчика.
    //
    // Порядок — от самого верхнего слоя вниз: окно или меню → вложенный экран →
    // чат → список. Возвращает true, если шаг был сделан.
    handleMobileBack() {
        const shown = (el) => !!el && !el.hidden && el.getClientRects().length > 0;

        // 1. Окна и меню. Сначала их собственные закрывающие методы, затем — для
        //    всего, что открыто как dialog/menu и здесь не перечислено, — Escape,
        //    который каждое такое окно уже обрабатывает.
        // Приветствие нового аккаунта (welcome_tour.js): «назад» — предыдущий шаг,
        // с первого — закрыть. Не через closers: шаг меняется, а окно остаётся.
        // Экран обновления (update_screen.js): обычный «назад» закрывает, как «Позже»/«Скрыть»;
        // критический закрыть нельзя — оболочка просто свернёт приложение, а не полистает
        // ленту под замком. Раньше Escape-фолбэк ниже гасился слоем, и шаги шли дальше.
        if (this.updateScreenOpen?.()) {
            if (!this.updateScreenDismissible?.()) return false;
            this.dismissUpdateScreen();
            return true;
        }
        if (shown(document.getElementById('welcomeTour')) && this.welcomeTourBack?.()) return true;
        // Видео из ленты на весь экран (кнопка в его панели): «назад» — выйти из него.
        const fullscreen = document.fullscreenElement || document.webkitFullscreenElement;
        if (fullscreen) {
            (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)?.catch?.(() => {});
            return true;
        }
        const closers = [
            // Видео звонка на весь экран (voice_ui.js openVoiceFocus) — поверх всего.
            ['#voiceFocus', () => this.closeVoiceFocus?.()],
            // Фото на весь экран (media_viewer.js).
            ['#mediaViewer', () => this.closeMediaViewer?.()],
            ['#mediaSheet', () => this.closeMediaSheet?.()],
            ['#gifPicker', () => this.closeGifPicker?.()],
            ['#reactionMenu, .reaction-menu', () => this.hideReactionMenu?.()],
            // Режим жалобы в ленте (moderation_report.js): «назад» его отменяет.
            ['.report-bar', () => this.closeReportMode?.()],
            ['.contact-context-menu, #contactContextMenu', () => this.closeContactContextMenu?.()],
            ['.server-rail-menu, #serverRailContextMenu', () => this.closeServerRailContextMenu?.()],
            ['#coinTransferModal', () => this.closeCoinTransferModal?.()],
            ['#treasuryModal', () => this.closeTreasuryModal?.()],
            ['#profileOverlay', () => this.closeProfile?.()],
            // Профиль человека (profile_side.js): на телефоне — лист на весь экран. Без этой
            // строки жест «назад» его не закрывал (багрепорт 2026-12-17: «закрыть просмотр
            // профиля нельзя», приложение открывалось сразу на профиле).
            ['#profileSide', () => this.closeProfileSide?.()],
            ['#serverOverlay', () => this.closeServerOverlay?.()],
        ];
        for (const [selector, close] of closers) {
            const el = document.querySelector(selector);
            if (!shown(el)) continue;
            try { close(); } catch (e) { /* закрываем как получится */ }
            if (!shown(el)) return true;
        }
        const layers = [...document.querySelectorAll('[role="dialog"], [role="menu"], [aria-modal="true"]')]
            .filter((el) => shown(el) && !el.closest('#authOverlay'));
        if (layers.length) {
            const top = layers[layers.length - 1];
            const escape = () => new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
            (top.contains(document.activeElement) ? document.activeElement : top).dispatchEvent(escape());
            if (shown(top)) document.dispatchEvent(escape());
            if (!shown(top)) return true;
        }

        if (!this.isMobileLayout()) return false;
        // Экран входа — выходить некуда, пусть оболочка сворачивает приложение.
        if (document.getElementById('authOverlay')?.classList.contains('visible')) return false;

        // 2. Плашка ответа или правки занимает поле ввода — «назад» её снимает.
        if ((this.S?.replyDraft || this.S?.editDraft) && this.currentMobileNavProgress() >= 0.5
            && document.getElementById('viewChat')?.classList.contains('active')) {
            this.cancelComposerContext?.();
            return true;
        }

        // 3. Вложенные экраны: настройки открываются из Хаба, вкладки Хаба — из обзора.
        //    Верхний слой Хаба (настройки, панель) уезжает вправо, как чат.
        const hubLayer = this.mobileHubTopLayer?.();
        if (hubLayer && this.mobileHubClose(hubLayer)) return true;
        if (document.getElementById('viewSettings')?.classList.contains('active')) {
            this.openHubView();
            return true;
        }
        const hub = document.getElementById('viewHub');
        if (hub?.classList.contains('active')) {
            const tab = hub.getAttribute('data-hub-current') || 'overview';
            if (tab !== 'overview' && typeof this.setHubTab === 'function') {
                // «Для разработчиков» вложена в «Аддоны» — назад на шаг, а не сразу в хаб.
                this.setHubTab(tab === 'signing' ? 'addons' : 'overview');
            } else {
                this.openChatView({ showList: true });
            }
            return true;
        }
        if (document.getElementById('viewZaliCoin')?.classList.contains('active')) {
            this.openChatView({ showList: true });
            return true;
        }
        if (document.getElementById('viewMap')?.classList.contains('active')) {
            // Сначала меню «Делиться» и окно круга, потом сам экран.
            if (this.geoCloseMenu?.() || this.closeGeoCircleDialog?.() || this.geoStopPlacing?.()) return true;
            if (this.geoSheetState && this.geoSheetState() !== 'closed') { this.geoSetSheet('closed'); return true; }
            this.openChatView({ showList: true });
            return true;
        }

        // 3½. Открытая лента выбора серверов на экране каналов — свернуть в шапку.
        if (document.body?.classList.contains('mobile-sidebar-open')
            && this.S.navMode === 'servers'
            && this.closeMobileServerPicker?.()) {
            return true;
        }

        // 4. Открытый чат → список диалогов.
        if (!document.body?.classList.contains('mobile-sidebar-open')
            && this.currentMobileNavProgress() >= 0.5) {
            // Ветка комментариев и обсуждение — шаг внутри канала: сначала назад в нём.
            if (this.stepBackInSpace?.()) return true;
            this.openChatView({ showList: true });
            return true;
        }
        return false;
    }

    isKeyboardOpen() {
        return !!this._kbdOpen;
    }

    // Поле, в которое печатают, должно быть на экране. Android-оболочка
    // подкручивает его сама, когда сжимает вебвью; iOS — нет: раскладку мы
    // сжали собственным `--app-h`, и поле внутри длинной прокрутки (настройки,
    // сервер, перевод) оставалось ниже видимой части. Поле ввода сообщения
    // закреплено над клавиатурой раскладкой, ему это не нужно.
    revealFocusedField() {
        const el = document.activeElement;
        if (!el || el.id === 'msgInput' || typeof el.getBoundingClientRect !== 'function') return;
        requestAnimationFrame(() => {
            if (document.activeElement !== el) return;
            // Не `scrollIntoView`: он прокручивает и предков с `overflow: hidden`
            // (сам `.app`, body), а вернуть их обратно пользователю нечем — экран
            // остаётся сдвинутым. Двигаем только ближайшую настоящую прокрутку.
            let scroller = el.parentElement;
            while (scroller && scroller !== document.body) {
                const overflowY = getComputedStyle(scroller).overflowY;
                if ((overflowY === 'auto' || overflowY === 'scroll')
                    && scroller.scrollHeight > scroller.clientHeight + 1) break;
                scroller = scroller.parentElement;
            }
            if (!scroller || scroller === document.body) return;
            const rect = el.getBoundingClientRect();
            const box = scroller.getBoundingClientRect();
            const visibleBottom = Math.min(box.bottom,
                (window.visualViewport ? window.visualViewport.height : window.innerHeight)
                    - (window.__zaliKeyboardInset || 0));
            const margin = 16;
            if (rect.bottom > visibleBottom - margin) {
                scroller.scrollTop += rect.bottom - (visibleBottom - margin);
            } else if (rect.top < box.top + margin) {
                scroller.scrollTop -= (box.top + margin) - rect.top;
            }
        });
    }

    // Mobile touch gestures, delegated on the persistent containers (#msgs /
    // #contacts, which holds channels too in servers mode) so they survive the innerHTML re-renders
    // those lists do.
    //
    //  • Long-press a message  → opens the existing reaction menu.
    //  • Long-press a contact  → opens the contact context menu (профиль,
    //    подписка, заявка в друзья, глушилка, громкость собеседника).
    //  • Long-press a channel  → глушилка канала.
    //
    // Всё это на десктопе висит на `contextmenu`, которого на тач-устройствах
    // просто нет: браузеры его либо не шлют, либо шлют непредсказуемо, а iOS
    // вместо него показывает собственное системное меню. Долгое нажатие для
    // сообщений было сделано ещё тогда, а для контактов и каналов — нет, и
    // комментарий выше про «#contacts» описывал намерение, а не код. То есть
    // всё меню контакта было с телефона недостижимо в принципе.
    //
    // Dialog rows deliberately have NO horizontal gesture of their own: a
    // left-swipe on the list screen belongs to the forward navigation gesture
    // (setupMobileForwardNavGesture → return to the last open chat). Deleting a
    // dialog is the row's own × button (.contact-remove), which the mobile
    // stylesheet used to hide in favour of swipe-to-reveal-Delete.
    setupMobileTouchGestures() {
        const msgsEl = document.getElementById('msgs');
        if (msgsEl) {
            this.bindMobileLongPress(msgsEl, '.msg[data-message-id]', (msgEl, x, y) => {
                const id = msgEl.getAttribute('data-message-id');
                if (id) this.showReactionMenu(msgEl, id, x, y);
            });
        }

        // One binding for both kinds of sidebar row: bindMobileLongPress binds a
        // container only once, and #contacts holds dialogs in ЛС and channels in
        // servers mode.
        const contactsEl = document.getElementById('contacts');
        if (contactsEl) {
            this.bindPressedState();
            this.bindPressPrerender(contactsEl);
            this.bindRowTap(contactsEl);
            this.bindMobileLongPress(contactsEl, '.contact, .sidebar-channel[data-channel-id]', (row, x, y) => {
                if (row.classList.contains('sidebar-channel')) {
                    if (row.getAttribute('data-channel-kind') === 'voice') return;
                    const sid = row.getAttribute('data-server-id');
                    const cid = row.getAttribute('data-channel-id');
                    if (sid && cid) this.toggleMuteChannel(sid, cid);
                    return;
                }
                if (row.dataset.spaceId) {
                    this.openServerRailContextMenu(row.dataset.spaceId, x, y);
                    return;
                }
                if (!row.dataset.name) return;
                this.openContactContextMenu(row.dataset.name, x, y);
            });
        }

        // Казна, настройки и участники сервера живут только в меню по аватарке
        // сервера (openServerRailContextMenu), а с 0.2b36 оно висело на одном
        // contextmenu. На тач-экране его нет — WKWebView и мобильный Safari по
        // долгому нажатию его не шлют, — и все три пункта были с телефона
        // недостижимы: шестерёнку из шапки убрали, другого входа не осталось.
        for (const rail of this.serverRailElements()) {
            this.bindMobileLongPress(rail, '.server-rail-item[data-server-id]', (item, x, y) => {
                this.hideServerRailTip();
                const serverId = item.getAttribute('data-server-id');
                if (serverId) this.openServerRailContextMenu(serverId, x, y);
            });
        }
    }

    /**
     * Нажатый вид кнопок, с которых начинается переход, — класс .is-pressed, а не :active. Браузер держит :active
     * ещё ~150 мс после касания и снимает его уже посреди движения: пересчёт стилей, новая анимация — и кадр
     * перехода выходит на такт позже (трасса 2026-12-22). Класс снимается сразу, вместе с началом движения.
     */
    bindPressedState() {
        if (this._pressedStateBound) return;
        this._pressedStateBound = true;
        let held = null;
        const release = () => { held?.classList.remove('is-pressed'); held = null; };
        document.addEventListener('pointerdown', (e) => {
            release();
            held = e.target?.closest?.('.mobile-dock-btn, .chat-back-btn, .settings-menu-item') || null;
            held?.classList.add('is-pressed');
        }, { capture: true, passive: true });
        document.addEventListener('pointerup', release, { capture: true, passive: true });
        document.addEventListener('pointercancel', release, { capture: true, passive: true });
        // Сам :active у <button> никуда не делся (он в стилях браузера) и гас посреди движения. Отменённый
        // touchend снимает его сразу; переключение при этом делаем сами: у дока — finishDrag по pointerup.
        const dock = document.getElementById('mobileDock');
        dock?.addEventListener('touchend', (e) => {
            // Флаг ставит finishDrag, когда переключил раздел сам; иначе нужен обычный click браузера.
            if (e.cancelable && dock.__suppressDockClick) e.preventDefault();
        });
        const back = document.getElementById('chatBackBtn');
        const TAP_SLOP = 10; // LOCK_SLOP жеста «назад» (setupMobileNavGestures)
        let tap = null;
        back?.addEventListener('touchstart', (e) => {
            const t = e.touches[0];
            tap = t && e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
        }, { passive: true });
        back?.addEventListener('touchmove', (e) => {
            const t = e.touches[0];
            // Жест «назад» может начаться и с кнопки, а она едет вместе с чатом и остаётся под пальцем: по
            // месту отпускания недотянутый свайп не отличить от касания — только по пройденному пути.
            if (tap && t && Math.hypot(t.clientX - tap.x, t.clientY - tap.y) >= TAP_SLOP) tap = null;
        }, { passive: true });
        back?.addEventListener('touchend', (e) => {
            const tapped = !!tap;
            tap = null;
            if (!e.cancelable || e.touches.length || !this.isMobileLayout()) return;
            e.preventDefault();
            if (!tapped) return;
            // Обычное касание кнопки забрало бы фокус у поля и убрало клавиатуру.
            const focused = document.activeElement;
            if (focused && focused !== document.body) focused.blur();
            back.click();
        });
    }

    /** Идёт переход между экранами: фоновой работе, которая меняет страницу, — подождать. */
    mobileInTransition() {
        return !!this._mPager?.active || !!document.body?.classList.contains('mobile-nav-animating');
    }

    /** Палец лёг на строку чата и не ведёт список — рисуем ленту заранее (prerenderChat). */
    bindPressPrerender(container) {
        if (!container || container.__pressPrerenderBound) return;
        container.__pressPrerenderBound = true;
        const SETTLE_MS = 24; // прокрутка успевает заявить о себе сдвигом
        const SLOP = 8;
        let stop = null;
        let x = 0;
        let y = 0;
        const cancel = () => { stop?.(); stop = null; };
        container.addEventListener('touchstart', (e) => {
            cancel();
            const row = e.target?.closest?.('.contact[data-name], .sidebar-channel[data-channel-id]');
            if (!row || e.touches.length !== 1 || !this.isMobileLayout()) return;
            x = e.touches[0].clientX;
            y = e.touches[0].clientY;
            stop = this.whilePressed(() => {
                stop = null;
                this.mobileUnshelveChat?.();
                this.prerenderChat({ peer: row.dataset.name || '', channelId: row.dataset.channelId || '' });
            }, SETTLE_MS);
        }, { passive: true });
        container.addEventListener('touchmove', (e) => {
            const t = e.touches[0];
            if (stop && t && (Math.abs(t.clientX - x) > SLOP || Math.abs(t.clientY - y) > SLOP)) cancel();
        }, { passive: true });
        container.addEventListener('touchend', cancel, { passive: true });
        container.addEventListener('touchcancel', cancel, { passive: true });
    }

    /**
     * Касание строки чата распознаём сами: щелчок браузера терялся, и чат открывался со второго раза.
     *
     * Chromium не присылает click, если палец сполз больше чем на 8 px (вбок список не едет, и строка просто
     * сжималась без ответа) и если касание пришлось на докатывающийся список — даже почти стоящий: 18 из 18
     * таких касаний пропали (V2036, 2026-12-22). Прокруткой по-прежнему считается сдвинувшийся список,
     * быстрое движение и остановка летящего списка; свайп к чату начинается там, где кончается TAP_DRIFT.
     */
    bindRowTap(container) {
        if (!container || container.__rowTapBound) return;
        container.__rowTapBound = true;
        const ROWS = '.contact[data-name], .contact[data-space-id], .sidebar-channel[data-channel-id]:not([data-channel-kind="voice"])';
        const MAX_MS = 800;
        const COAST_PX = 25; // столько за COAST_MS — список на глаз уже стоит
        const COAST_MS = 100;
        let trail = []; // последние положения прокрутки: [время, scrollTop]
        let tap = null;
        container.addEventListener('scroll', () => {
            const now = performance.now();
            trail = trail.filter(([at]) => now - at < COAST_MS);
            trail.push([now, container.scrollTop]);
        }, { passive: true });
        const move = (e) => {
            const t = e.touches[0];
            if (!tap || !t) return;
            tap.dx = Math.max(tap.dx, Math.abs(t.clientX - tap.x));
            tap.dy = Math.max(tap.dy, Math.abs(t.clientY - tap.y));
        };
        const end = (e) => {
            const was = tap;
            tap = null;
            if (!was || e.touches.length || !this.isMobileLayout()) return;
            const ms = performance.now() - was.at;
            if (ms > MAX_MS || (this._longPressAt || 0) >= was.at) return;
            if (was.dx >= ZaliInterface.TAP_DRIFT || was.dy > 12) return;
            if (was.dy > 8 && was.dy / ms > 0.25) return; // короткий бросок списка
            if (Math.abs(container.scrollTop - was.top) > (was.coast ? 12 : 4)) return;
            // Строку за это время могли перерисовать — нажата та же запись, а не тот же узел.
            const target = was.target.isConnected ? was.target
                : [...container.querySelectorAll(ROWS)].find((row) => this.rowTapKey(row) === was.key);
            if (!target) return;
            if (e.cancelable) e.preventDefault(); // свой click браузера был бы вторым
            const focused = document.activeElement;
            if (focused && focused !== document.body && focused.matches('input, textarea')) focused.blur();
            target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, detail: 1, clientX: was.x, clientY: was.y }));
        };
        container.addEventListener('touchstart', (e) => {
            tap = null;
            // Новое касание — новое намерение: щелчок после прошлого свайпа уже не придёт.
            this._suppressNextSidebarClick = false;
            const t = e.touches[0];
            const row = e.target?.closest?.(ROWS);
            if (!row || !t || e.touches.length !== 1 || !this.isMobileLayout() || e.target.closest('button, a, input')) return;
            const now = performance.now();
            const recent = trail.filter(([at]) => now - at < COAST_MS);
            const coast = recent.length ? Math.abs(container.scrollTop - recent[0][1]) : 0;
            if (coast > COAST_PX) return; // летящий список касание только останавливает
            tap = { target: e.target, key: this.rowTapKey(row), x: t.clientX, y: t.clientY, dx: 0, dy: 0, at: now, top: container.scrollTop, coast: recent.length > 0 };
            // На самом узле: у снятого со страницы touchend до контейнера не всплывает.
            e.target.addEventListener('touchend', end, { once: true });
        }, { passive: true });
        container.addEventListener('touchmove', move, { passive: true });
    }

    rowTapKey(row) {
        const d = row?.dataset || {};
        return d.channelId ? `c:${d.channelId}` : d.spaceId ? `s:${d.spaceId}` : `n:${d.name || ''}`;
    }

    /**
     * Долгое нажатие с делегированием на постоянном контейнере.
     *
     * @param {HTMLElement} container контейнер, переживающий перерисовки списка
     * @param {string} selector       что считать «строкой» внутри него
     * @param {(el: HTMLElement, x: number, y: number) => void} onLongPress
     */
    bindMobileLongPress(container, selector, onLongPress) {
        if (!container || container.__mobileLongPressBound) return;
        container.__mobileLongPressBound = true;

        const LONG_PRESS_MS = 420;
        const MOVE_CANCEL = 10;
        let timer = null;
        let startX = 0;
        let startY = 0;
        let held = null;
        let fired = false;

        const cancelPress = () => {
            if (timer) { clearTimeout(timer); timer = null; }
            if (held) { held.classList.remove('press-hold'); held = null; }
        };
        // Касание строки списка открывает чат: сжатой она остаётся, пока он въезжает поверх неё. Отпускание
        // кончалось посреди въезда, а последние 40 мс любой анимации Chromium будит главный поток каждый кадр.
        const endPress = () => {
            const row = timer && held?.matches('.contact, .sidebar-channel') && this.isMobileLayout() ? held : null;
            if (row) {
                held = null;
                const release = () => { if (held !== row) row.classList.remove('press-hold'); };
                this.afterMobileTransition(release);
                // Строка чат не открыла (голосовой канал, папка) — держать её сжатой незачем.
                setTimeout(() => { if (!this._mobileNavPending && !this.mobileInTransition()) release(); }, 120);
            }
            cancelPress();
        };

        container.addEventListener('touchstart', (e) => {
            if (!this.isMobileLayout()) return;
            const touch = e.touches[0];
            const target = e.target?.closest?.(selector);
            if (!touch || !target) return;
            fired = false;
            startX = touch.clientX;
            startY = touch.clientY;
            held = target;
            target.classList.add('press-hold');
            timer = setTimeout(() => {
                fired = true;
                this._longPressAt = performance.now();
                onLongPress(target, startX, startY);
                if (navigator.vibrate) { try { navigator.vibrate(12); } catch (err) { /* no haptics */ } }
                cancelPress();
            }, LONG_PRESS_MS);
        }, { passive: true });

        container.addEventListener('touchmove', (e) => {
            const touch = e.touches[0];
            if (!touch || !timer) return;
            if (Math.abs(touch.clientX - startX) > MOVE_CANCEL || Math.abs(touch.clientY - startY) > MOVE_CANCEL) cancelPress();
        }, { passive: true });

        container.addEventListener('touchend', endPress);
        container.addEventListener('touchcancel', cancelPress);

        // Долгое нажатие по строке диалога иначе доигрывалось обычным кликом: меню
        // открывалось и тут же уезжало вместе с переключением чата. Перехват в фазе
        // погружения, до делегированного обработчика в events.js.
        container.addEventListener('click', (e) => {
            if (!fired) return;
            fired = false;
            e.preventDefault();
            e.stopPropagation();
        }, true);
    }

    syncMobileChrome() {
        const isMobile = this.isMobileLayout();
        document.body?.classList.toggle('is-mobile-layout', isMobile);

        // The mobile push-nav drives .sidebar / #viewChat with inline transforms
        // (see setMobileListParked / setMobileNavProgress). Those are meaningless
        // on desktop and actively harmful — a parked translateY(115%) pushes the
        // always-visible desktop sidebar off-screen — so clear them on the way out.
        // Раскладка сменилась: панели хаба показываются цепочкой (телефон) или по одной.
        if (this._hubPaneMobile !== isMobile) {
            this._hubPaneMobile = isMobile;
            this.syncHubPaneVisibility?.();
            if (!isMobile) this.mobileHubPushReset?.();
        }
        if (!isMobile) {
            const sidebar = document.querySelector('.sidebar');
            if (sidebar) sidebar.style.transform = '';
            const viewChat = document.getElementById('viewChat');
            if (viewChat) viewChat.style.transform = '';
            this.mobileUnshelveChat?.();
            document.body?.classList.remove('mobile-list-visible', 'mobile-nav-instant', 'mobile-nav-dragging');
        }

        const dock = document.getElementById('mobileDock');
        if (dock) {
            dock.classList.toggle('visible', isMobile);
        }
        // Чат открыт любым путём — снять с полки: иначе «назад» увёз бы его рывком (mobileShelveChat).
        if (isMobile && this.mobilePagerOnChatScreen?.()) this.mobileUnshelveChat?.();

        if (isMobile) {
            this.syncNativeMobileNav();
            // Экран мог смениться без движения самой навигации (чат -> Хаб).
            // Чат ждёт свою ленту — док поедет вместе с ним.
            if (!document.body?.classList.contains('mobile-nav-dragging') && !this._mobileNavPending) {
                this.applyMobileDockTransform(this.currentMobileNavProgress());
            }
        }

        // Одна функция на обе панели — веб-док и нативную: разъехаться им теперь
        // негде, потому что подсветка считается в одном месте.
        const section = this.activeMobileNavSection();
        const chatsBtn = document.getElementById('mobileChatsBtn');
        const serversBtn = document.getElementById('mobileServersBtn');
        const zaliCoinBtn = document.getElementById('mobileZaliCoinBtn');
        const hubBtn = document.getElementById('mobileHubBtn');

        if (chatsBtn) chatsBtn.classList.toggle('active', section === 'chats');
        if (serversBtn) serversBtn.classList.toggle('active', section === 'servers');
        if (zaliCoinBtn) zaliCoinBtn.classList.toggle('active', section === 'zalicoin');
        document.getElementById('mobileMapBtn')?.classList.toggle('active', section === 'map');
        if (hubBtn) hubBtn.classList.toggle('active', section === 'hub');
        this.syncMobileDockThumb();

        const mobileMenuBtn = document.getElementById('mobileMenuBtn');
        if (mobileMenuBtn) {
            mobileMenuBtn.classList.toggle('active', !!document.body?.classList.contains('mobile-sidebar-open'));
        }

        const backdrop = document.getElementById('mobileBackdrop');
        if (backdrop) backdrop.hidden = !(isMobile && document.body?.classList.contains('mobile-sidebar-open'));

        // Снимок раздела для ленты под капсулой (mobile_pager.js) — в простое.
        if (isMobile) this.scheduleMobilePagerCapture?.();
    }

    closeMobileSidebar(options = {}) {
        this.setMobileSidebarOpen(false, options);
    }

    openMobileSidebar() {
        this.setMobileSidebarOpen(true);
    }

    toggleMobileSidebar(force = null) {
        const next = force == null ? !document.body?.classList.contains('mobile-sidebar-open') : !!force;
        return this.setMobileSidebarOpen(next);
    }

    // The sidebar (contact list, mode-switch, server/channel list) stays visible
    // and clickable across every top-level view — Hub, ZaliCoin, Settings — not
    // just the chat screen. Before this, picking a conversation from there while
    // one of those was open silently updated S.current/activeServer/activeChannel
    // and re-rendered #msgs behind the scenes, but #viewChat itself stayed
    // display:none: the click looked like it did nothing at all. Called by
    // switchChat/setActiveServer/setActiveChannel; guarded so re-selecting the
    // already-open conversation from the chat view itself doesn't replay
    // #viewChat's .24s enter animation on every call.
    ensureChatViewOpen() {
        if (document.getElementById('viewChat')?.classList.contains('active')) return;
        this.openChatView();
    }

    // showList=true lands on the mobile list/picker screen instead of the
    // chat screen — pass it when the caller is about to show the list right
    // after, so we settle on the final state in one step instead of closing
    // then reopening the sidebar (which used to flash the chat screen before
    // sliding back, because renderHubSegmentNav()'s layout reads in between
    // forced the browser to commit the intermediate transform).
    openChatView({ showList = false } = {}) {
        this.collapseAddonForNavigation?.();
        // Телефон: лист профиля лежит поверх чата и списка — открытие экрана его закрывает.
        this.closeProfileSideForNavigation?.({ onlyPhone: true });
        this.closeCoinOverlaysForNavigation?.();
        const cv = document.getElementById('viewChat');
        const hv = document.getElementById('viewHub');
        const sv = document.getElementById('viewSettings');
        const zv = document.getElementById('viewZaliCoin');
        this.mobileHubPushReset?.();
        if (sv) sv.classList.remove('active');
        if (hv) hv.classList.remove('active');
        if (zv) zv.classList.remove('active');
        this.hideMapViewForNavigation?.();
        if (cv) cv.classList.add('active');
        // Звонящий звонок — в шапке открытого чата или строкой сверху: зависит от экрана.
        this.syncRingingCallPlacement?.();
        this.setMobileSidebarOpen(showList);
        this.renderServerToolbar();
        this.renderHubSegmentNav();
        this.syncMobileChrome();
        // Whether the call strip shows depends on which tab is on screen.
        this.renderVoiceCallStrip();
        this.syncSidebarPanel?.();
    }

    openSettingsView() {
        this.collapseAddonForNavigation?.();
        this.closeProfileSideForNavigation?.();
        this.closeCoinOverlaysForNavigation?.();
        const cv = document.getElementById('viewChat');
        const hv = document.getElementById('viewHub');
        const sv = document.getElementById('viewSettings');
        const zv = document.getElementById('viewZaliCoin');
        this.collapseActiveCallView();
        // Из Хаба на телефоне настройки въезжают справа поверх него (mobile_push.js),
        // как чат поверх списка; из других мест открываются как раньше.
        const mobile = !!this.isMobileLayout?.();
        const alreadyPushed = !!sv?.classList.contains('active') && !!sv.classList.contains('is-push');
        // Открыли заново — с меню разделов (телефон); повторный вызов на открытом экране раздел не сбрасывает.
        if (!sv?.classList.contains('active')) this.resetSettingsPage?.();
        const fromHub = mobile && !!hv?.classList.contains('active');
        const push = mobile && (fromHub || alreadyPushed);
        if (!push) this.mobileHubPushReset?.();
        if (cv) cv.classList.remove('active');
        if (hv) hv.classList.remove('active');
        if (zv) zv.classList.remove('active');
        this.hideMapViewForNavigation?.();
        if (push && hv && sv) {
            hv.classList.add('is-under');
            sv.classList.add('is-push');
            if (fromHub) this.mobileHubMarkEnter(sv);
        }
        if (sv) sv.classList.add('active');
        // Звонящий звонок — в шапке открытого чата или строкой сверху: зависит от экрана.
        this.syncRingingCallPlacement?.();
        const tbChat = document.getElementById('tbChat');
        if (tbChat) tbChat.textContent = 'Настройки';
        this.applyNetworkConfigToInputs();
        this.renderUiV2Settings();
        this.renderAudioDeviceSettings();
        this.renderNotificationVolumeSettings();
        this.renderUpdateSettings();
        void this.renderAutostartSettings();
        this.renderDownloadSettings?.();
        void this.renderControlSettings();
        this.renderGameActivitySettings();
        this.renderGameFocusSettings();
        this.renderScreenPrivacySettings?.();
        this.renderRecentAccounts();
        this.renderVaultCloudSyncControls();
        this.refreshEmailSettings();
        this.refreshOAuthSettings?.();
        this.renderAccountKeySettings?.();
        void this.refreshAccountKeySettings?.();
        // Индекс сводок кеша поднимается лениво, первым обращением. Открытие
        // настроек — как раз такое обращение: без него карточка на свежем
        // запуске показала бы пустой кеш при полном диске. Рисуем сразу (чтобы
        // не мигало) и ещё раз, когда база ответит.
        this.renderCacheSettings();
        void this.ensureCacheReady().then(() => this.renderCacheSettings());
        // Полный экран: список убирается сразу, а не уезжает вниз поверх него.
        this.closeMobileSidebar({ parkNow: true });
        this.renderHubSegmentNav();
        this.syncMobileChrome();
        // Whether the call strip shows depends on which tab is on screen.
        this.renderVoiceCallStrip();
        this.syncSidebarPanel?.();
    }

    openHubView() {
        this.collapseAddonForNavigation?.();
        this.closeProfileSideForNavigation?.();
        this.closeCoinOverlaysForNavigation?.();
        const cv = document.getElementById('viewChat');
        const hv = document.getElementById('viewHub');
        const sv = document.getElementById('viewSettings');
        const zv = document.getElementById('viewZaliCoin');
        this.collapseActiveCallView();
        // Возврат из настроек, лежавших поверх: Хаб уже на экране, второй раз
        // view-enter его не проигрывает (иначе он мигнул бы прозрачностью).
        const wasUnder = !!hv?.classList.contains('is-under');
        this.mobileHubPushReset?.();
        if (cv) cv.classList.remove('active');
        if (sv) sv.classList.remove('active');
        if (zv) zv.classList.remove('active');
        this.hideMapViewForNavigation?.();
        if (hv) hv.classList.add('active');
        if (wasUnder && hv) hv.classList.add('view-noenter');
        // Звонящий звонок — в шапке открытого чата или строкой сверху: зависит от экрана.
        this.syncRingingCallPlacement?.();
        const tbChat = document.getElementById('tbChat');
        if (tbChat) tbChat.textContent = 'Хаб';
        // Полный экран: список убирается сразу, а не уезжает вниз поверх него.
        this.closeMobileSidebar({ parkNow: true });
        this.stopHubEditing();
        this.renderHub();
        this.afterMobileTransition(() => { if (this.isHubViewActive()) void this.refreshHubWidgets({ force: true }); });
        this.renderHubSegmentNav();
        this.syncMobileChrome();
        // Whether the call strip shows depends on which tab is on screen.
        this.renderVoiceCallStrip();
        this.syncSidebarPanel?.();
    }

    openZaliCoinView() {
        this.collapseAddonForNavigation?.();
        this.closeProfileSideForNavigation?.();
        this.closeCoinOverlaysForNavigation?.();
        const cv = document.getElementById('viewChat');
        const hv = document.getElementById('viewHub');
        const sv = document.getElementById('viewSettings');
        const zv = document.getElementById('viewZaliCoin');
        this.collapseActiveCallView();
        this.mobileHubPushReset?.();
        if (cv) cv.classList.remove('active');
        if (hv) hv.classList.remove('active');
        if (sv) sv.classList.remove('active');
        this.hideMapViewForNavigation?.();
        if (zv) zv.classList.add('active');
        // Звонящий звонок — в шапке открытого чата или строкой сверху: зависит от экрана.
        this.syncRingingCallPlacement?.();
        const tbChat = document.getElementById('tbChat');
        if (tbChat) tbChat.textContent = 'ZaliCoin';
        // Полный экран: список убирается сразу, а не уезжает вниз поверх него.
        this.closeMobileSidebar({ parkNow: true });
        this.renderHubSegmentNav();
        this.syncMobileChrome();
        // Whether the call strip shows depends on which tab is on screen.
        this.renderVoiceCallStrip();
        this.refreshZaliCoinView();
        this.syncSidebarPanel?.();
    }
});

// Сколько px палец может сползти вбок и всё ещё нажимать (bindRowTap); дальше — свайп к чату.
ZaliInterface.TAP_DRIFT = 16;
