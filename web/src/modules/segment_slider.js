(function () {
    'use strict';

    /**
     * Сегменты — «дорожка + ползунок» (2026-12-03). Один модуль на все сегментные
     * переключатели приложения:
     *   - при выборе ползунок не перескакивает, а переезжает к новому пункту;
     *   - выбранный пункт можно тащить мышью или пальцем: ползунок едет за указателем,
     *     меняет ширину между пунктами разной длины, а при отпускании встаёт на
     *     ближайший пункт и нажимает его.
     *
     * Сами контролы ничего об этом не знают: разметку по-прежнему пишут их рендеры
     * (часто целиком строкой HTML), выбор — их собственный класс/aria-атрибут.
     * Модуль ловит click/pointerdown в фазе захвата на document и на время перехода
     * кладёт в дорожку временный ползунок `.zseg-thumb` с видом выбранной кнопки
     * (фон, тень, радиус копируются из её вычисленного стиля), а с самой кнопки
     * снимает фон (`.zseg-ghost`). После анимации всё убирается — постоянного
     * состояния нет, и перерисовка дорожки ничего не ломает.
     *
     * У панели разделов (`#hubSegmentNav`) свой ползунок `.hub-segment-indicator`
     * и свой переезд (prefs.js: syncHubSegmentIndicator) — ей модуль добавляет
     * только перетаскивание, двигая её же индикатор.
     *
     * Новый сегментный контрол — одна строка в KINDS.
     */
    const KINDS = [
        { track: '.voice-picker-seg', item: '.voice-picker-seg-btn' },
        { track: '.sp-seg', item: '.sp-seg-btn' },
        { track: '.store-seg', item: '.store-seg-btn' },
        { track: '.rb-seg', item: '.rb-seg-btn' },
        { track: '.tr-seg', item: ':scope > button' },
        { track: '.appearance-seg', item: ':scope > button' },
        { track: '.gif-picker-tabs', item: '.gif-picker-tab' },
        { track: '#hubSegmentNav', item: '.hub-segment-btn', indicator: '.hub-segment-indicator' },
    ];
    const TRACKS = KINDS.map((k) => k.track).join(',');
    const SELECTED = '.is-selected, .is-active, .active, [aria-checked="true"], [aria-selected="true"], [aria-pressed="true"]';
    const DURATION = 280;
    const EASING = 'cubic-bezier(.22, 1, .36, 1)';
    const DRAG_SLOP = 5;
    // Сколько кадров ждать, пока обработчик клика сменит выбор (часть контролов
    // перерисовывается асинхронно: сохранение настройки, ответ сервера).
    const WATCH_FRAMES = 40;

    const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    function kindOf(track) {
        return KINDS.find((k) => track.matches(k.track)) || null;
    }

    function itemsOf(track, kind) {
        return [...track.querySelectorAll(kind.item)].filter((el) => !el.hidden && el.offsetWidth > 0);
    }

    function selectedOf(items) {
        return items.find((el) => el.matches(SELECTED)) || null;
    }

    // Прямоугольник относительно padding-box дорожки — в той же системе, что
    // `left/top` абсолютного ползунка.
    function relRect(el, track) {
        const r = el.getBoundingClientRect();
        const t = track.getBoundingClientRect();
        return {
            left: r.left - t.left - track.clientLeft,
            top: r.top - t.top - track.clientTop,
            width: r.width,
            height: r.height,
        };
    }

    function ensureHost(track) {
        track.classList.add('zseg-host');
        if (getComputedStyle(track).position === 'static') track.classList.add('zseg-host--rel');
    }

    function releaseHost(track) {
        if (track.querySelector(':scope > .zseg-thumb')) return;
        track.classList.remove('zseg-host', 'zseg-host--rel', 'zseg-dragging');
    }

    // Временный ползунок с видом выбранной кнопки.
    function makeThumb(track, from, rect) {
        const cs = getComputedStyle(from);
        const thumb = document.createElement('span');
        thumb.className = 'zseg-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        thumb.style.background = cs.background;
        thumb.style.backgroundColor = cs.backgroundColor;
        thumb.style.boxShadow = cs.boxShadow;
        thumb.style.borderRadius = cs.borderRadius;
        const corner = cs.getPropertyValue('corner-shape');
        if (corner) thumb.style.setProperty('corner-shape', corner);
        placeThumb(thumb, rect);
        ensureHost(track);
        track.prepend(thumb);
        return thumb;
    }

    function placeThumb(thumb, rect) {
        thumb.style.width = `${rect.width}px`;
        thumb.style.height = `${rect.height}px`;
        thumb.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
    }

    // Снять «призрак» без CSS-перехода: у кнопок `transition: background`, и фон
    // выбранной проявлялся бы заново уже после того, как ползунок исчез.
    function unghost(el) {
        el.style.transition = 'none';
        el.classList.remove('zseg-ghost');
        void getComputedStyle(el).backgroundColor;
        el.style.transition = '';
    }

    function dropThumb(track, thumb) {
        thumb?.getAnimations?.().forEach((a) => a.cancel());
        thumb?.remove();
        track.querySelectorAll('.zseg-ghost').forEach(unghost);
        releaseHost(track);
    }

    // Ползунок с текущего места (`fromRect`) едет под выбранную кнопку `target`.
    function glide(track, thumb, fromRect, target) {
        const to = relRect(target, track);
        track.querySelectorAll('.zseg-ghost').forEach((el) => { if (el !== target) unghost(el); });
        target.classList.add('zseg-ghost');
        placeThumb(thumb, to);
        const same = Math.abs(fromRect.left - to.left) < .5 && Math.abs(fromRect.top - to.top) < .5
            && Math.abs(fromRect.width - to.width) < .5;
        if (same || reducedMotion()) { dropThumb(track, thumb); return; }
        // Размер — в кадрах, только если он и правда меняется: с width/height весь переезд,
        // вместе с transform, считался в главном потоке, а кнопки почти всегда равной ширины.
        const resized = Math.abs(fromRect.width - to.width) >= .5 || Math.abs(fromRect.height - to.height) >= .5;
        const frame = (r) => ({
            transform: `translate3d(${r.left}px, ${r.top}px, 0)`,
            ...(resized ? { width: `${r.width}px`, height: `${r.height}px` } : {}),
        });
        const anim = thumb.animate([frame(fromRect), frame(to)], { duration: DURATION, easing: EASING });
        thumb.__zsegAnim = anim;
        anim.onfinish = () => { if (thumb.__zsegAnim === anim) dropThumb(track, thumb); };
    }

    // Текущее положение ползунка, который ещё едет (клик посреди переезда).
    function liveThumb(track) {
        const thumb = track.querySelector(':scope > .zseg-thumb');
        if (!thumb) return null;
        const rect = relRect(thumb, track);
        thumb.getAnimations?.().forEach((a) => a.cancel());
        return { thumb, rect };
    }

    /**
     * Ждёт, пока выбор в дорожке сменится, и тогда ведёт ползунок со старого места.
     * Дорожку могли перерисовать целиком — тогда она находится заново по номеру среди
     * дорожек того же вида.
     */
    function watchSelection({ track, kind, index, oldIdx, fromRect, thumb }) {
        let frames = 0;
        const resolve = () => {
            if (track.isConnected) return track;
            const fresh = document.querySelectorAll(kind.track)[index];
            return fresh && fresh.className === track.className ? fresh : null;
        };
        const check = () => {
            const current = resolve();
            if (!current) { thumb?.remove(); return true; }
            const items = itemsOf(current, kind);
            const sel = selectedOf(items);
            const idx = sel ? items.indexOf(sel) : -1;
            if (sel && idx !== oldIdx) {
                let t = thumb && thumb.parentNode === current ? thumb : null;
                if (!t) { thumb?.remove(); t = makeThumb(current, sel, fromRect); }
                glide(current, t, fromRect, sel);
                return true;
            }
            if (++frames > WATCH_FRAMES) {
                // Выбор не сменился (отказ, тот же пункт) — ползунок возвращается.
                if (thumb && thumb.parentNode === current && sel) glide(current, thumb, relRect(thumb, current), sel);
                else if (thumb) dropThumb(current, thumb);
                return true;
            }
            return false;
        };
        if (check()) return;
        const tick = () => { if (!check()) requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
    }

    function trackIndex(track, kind) {
        return [...document.querySelectorAll(kind.track)].indexOf(track);
    }

    // ── Клик: переезд ──────────────────────────────────────────────────────────
    let suppressClickUntil = 0;
    let programmatic = false;

    document.addEventListener('click', (e) => {
        if (suppressClickUntil && e.isTrusted && performance.now() < suppressClickUntil) {
            suppressClickUntil = 0;
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        if (programmatic) return;
        const track = e.target.closest?.(TRACKS);
        if (!track) return;
        const kind = kindOf(track);
        if (!kind || kind.indicator) return;
        const items = itemsOf(track, kind);
        const pressed = items.find((el) => el.contains(e.target));
        const sel = selectedOf(items);
        if (!pressed || !sel || pressed === sel || pressed.disabled) return;
        // Ползунок встаёт на место прежнего выбора сразу, в этом же событии: пока
        // обработчик контрола меняет выбор, у прежней кнопки фон гаснет переходом,
        // и без ползунка под ней мелькала бы пустая дорожка.
        const live = liveThumb(track);
        const fromRect = live ? live.rect : relRect(sel, track);
        const thumb = live ? live.thumb : makeThumb(track, sel, fromRect);
        placeThumb(thumb, fromRect);
        sel.classList.add('zseg-ghost');
        watchSelection({ track, kind, index: trackIndex(track, kind), oldIdx: items.indexOf(sel), fromRect, thumb });
    }, true);

    // ── Перетаскивание ─────────────────────────────────────────────────────────
    let drag = null;

    // Положение ползунка под указателем: центр следует за пальцем между центрами
    // крайних пунктов, ширина плавно переходит от пункта к пункту.
    function dragRect(slots, center) {
        const first = slots[0];
        const last = slots[slots.length - 1];
        const c = Math.min(Math.max(center, first.cx), last.cx);
        let i = 0;
        while (i < slots.length - 2 && c > slots[i + 1].cx) i++;
        const a = slots[i];
        const b = slots[i + 1] || a;
        const t = b.cx > a.cx ? (c - a.cx) / (b.cx - a.cx) : 0;
        const width = a.width + (b.width - a.width) * t;
        const height = a.height + (b.height - a.height) * t;
        const top = a.top + (b.top - a.top) * t;
        return { left: c - width / 2, top, width, height };
    }

    function nearest(slots, center) {
        let best = slots[0];
        for (const s of slots) if (Math.abs(s.cx - center) < Math.abs(best.cx - center)) best = s;
        return best;
    }

    function setIndicator(ind, rect, animated) {
        ind.style.transition = animated ? '' : 'none';
        ind.style.width = `${rect.width}px`;
        ind.style.transform = `translate3d(${rect.left}px, 0, 0)`;
    }

    document.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        const track = e.target.closest?.(TRACKS);
        if (!track) return;
        const kind = kindOf(track);
        if (!kind) return;
        const items = itemsOf(track, kind);
        const sel = selectedOf(items);
        // Тащится только выбранный пункт — как у системных сегментов; нажатие на
        // другой остаётся обычным кликом.
        if (!sel || !sel.contains(e.target) || items.length < 2) return;
        if (drag) endDrag(null, true);
        const slots = items.map((el) => {
            const r = relRect(el, track);
            return { el, ...r, cx: r.left + r.width / 2 };
        });
        const from = slots.find((s) => s.el === sel);
        drag = { id: e.pointerId, track, kind, sel, slots, startX: e.clientX, startCx: from.cx, moved: false, thumb: null, over: null };
    }, true);

    document.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.startX;
        if (!drag.moved) {
            if (Math.abs(dx) < DRAG_SLOP) return;
            drag.moved = true;
            const { track, kind, sel } = drag;
            try { track.setPointerCapture(e.pointerId); } catch (err) { /* не критично */ }
            if (!kind.indicator) {
                const live = liveThumb(track);
                live?.thumb.remove();
                drag.thumb = makeThumb(track, sel, relRect(sel, track));
                sel.classList.add('zseg-ghost');
            } else {
                ensureHost(track);
            }
            track.classList.add('zseg-dragging');
        }
        const rect = dragRect(drag.slots, drag.startCx + dx);
        if (drag.kind.indicator) {
            const ind = drag.track.querySelector(drag.kind.indicator);
            if (ind) setIndicator(ind, rect, false);
        } else {
            placeThumb(drag.thumb, rect);
        }
        const over = nearest(drag.slots, rect.left + rect.width / 2).el;
        // Подписи следуют за ползунком: пункт под ним получает цвет выбранного,
        // покинутый выбранный — обычный (иначе на панели разделов тёмный значок
        // оставался на тёмной дорожке, а светлый — на лаймовом ползунке).
        if (over !== drag.over) {
            drag.over?.classList.remove('zseg-over');
            if (over !== drag.sel) over.classList.add('zseg-over');
            drag.sel.classList.toggle('zseg-away', over !== drag.sel);
            drag.over = over;
        }
        e.preventDefault();
    }, { capture: true, passive: false });

    function endDrag(e, cancel) {
        const d = drag;
        drag = null;
        if (!d || !d.moved) return;
        const { track, kind, sel, slots } = d;
        d.over?.classList.remove('zseg-over');
        sel.classList.remove('zseg-away');
        track.classList.remove('zseg-dragging');
        // Отпускание после перетаскивания — не клик по кнопке под пальцем.
        suppressClickUntil = performance.now() + 500;
        const ind = kind.indicator ? track.querySelector(kind.indicator) : null;
        const current = ind ? relRect(ind, track) : relRect(d.thumb, track);
        const target = cancel ? slots.find((s) => s.el === sel) : nearest(slots, current.left + current.width / 2);
        if (ind) {
            releaseHost(track);
            if (target.el !== sel) {
                ind.style.transition = '';
                target.el.click();
            } else {
                setIndicator(ind, target, true);
            }
            return;
        }
        if (target.el === sel) {
            glide(track, d.thumb, current, sel);
            return;
        }
        const items = itemsOf(track, kind);
        const index = trackIndex(track, kind);
        programmatic = true;
        try { target.el.click(); } finally { programmatic = false; }
        watchSelection({ track, kind, index, oldIdx: items.indexOf(sel), fromRect: current, thumb: d.thumb });
    }

    document.addEventListener('pointerup', (e) => { if (drag && e.pointerId === drag.id) endDrag(e, false); }, true);
    document.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.id) endDrag(e, true); }, true);

    window.ZaliSegmentSlider = { KINDS };
})();
