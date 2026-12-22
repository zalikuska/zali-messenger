// --- ZaliInterface: движение шкалы «Недавно играл» при смене масштаба. ---
// Часть класса ZaliInterface (см. web/src/interface.js), дополняет profile_games.js.
//
// Перерисовка заменяет разметку целиком, поэтому анимируется уже новая: каждый элемент
// начинает с места, где был виден его прежний двойник, и приезжает на своё. Прокрутка к этому
// моменту уже новая — всё меряется от окна, и момент под шапкой не дёргается. Повторное
// нажатие посреди движения продолжает с того, что сейчас на экране.
ZaliMixin(ZaliInterface, class {

    static get GAME_SCALE_MOTION() { return { duration: 380, easing: 'cubic-bezier(.25, .8, .25, 1)' }; }

    /** Что сейчас на экране: подписи по ключам и полосы каждой игры, y — от верха окна. */
    gameScaleShot() {
        const body = document.querySelector('#profileSide .ps-gt-body');
        const axis = this._gameScaleAxis;
        if (!body || !axis?.bars || typeof body.animate !== 'function') return null;
        const box = body.getBoundingClientRect();
        const labels = new Map();
        for (const el of body.querySelectorAll('[data-gt-key]')) {
            const date = el.querySelector('.ps-gt-date');
            labels.set(el.dataset.gtKey, {
                el,
                top: el.getBoundingClientRect().top,
                date: date ? date.getBoundingClientRect().top : null,
                opacity: Number(getComputedStyle(el).opacity),
            });
        }
        const moving = this._gameScaleMotion?.body === body ? this._gameScaleMotion.lanes : null;
        const lanes = [...body.querySelectorAll('.ps-gt-lane')].map((lane, index) => {
            const shapes = moving?.[index] || axis.bars[index].map((bar, k) => ({ ...bar, el: lane.children[k] }));
            return { lane, origin: lane.getBoundingClientRect().top, ...this.gameLaneShot(shapes.map(shape => ({ ...shape, box: shape.el.getBoundingClientRect() }))) };
        });
        return { body, axis, top: box.top, bottom: box.bottom, labels, lanes };
    }

    /**
     * Полосы игры по сеансам: `spans` — где на экране каждый сеанс, `starts` — с каких
     * сеансов начинаются отдельные фигуры. Фигура посреди движения растянута — сеансы в ней тоже.
     */
    gameLaneShot(shapes) {
        const spans = [];
        const starts = new Set();
        for (const { top, bottom, box, spans: own } of shapes) {
            starts.add(spans.length);
            const scale = box.height / (bottom - top);
            for (const [from, to] of own) spans.push([box.top + (from - top) * scale, box.top + (to - top) * scale]);
        }
        return { shapes, spans, starts };
    }

    /**
     * Куски, которые движутся порознь: фигура, слитая только в одном из масштабов, делится
     * так, как она разделена в другом. `from`/`to` — `[top, bottom]` до и после. Там, где куски
     * ещё слиты, каждый заходит под следующий на его кружок — вместе они выглядят одной капсулой.
     */
    gameLanePieces(before, after, dot) {
        const total = after.spans.length;
        if (before.spans.length !== total) return [];
        const starts = [...new Set([...before.starts, ...after.starts])].sort((a, b) => a - b);
        const place = ({ spans, starts: own }, index) => {
            const next = starts[index + 1] ?? total;
            const part = spans.slice(starts[index], next);
            const top = Math.min(...part.map(span => span[0]));
            const bottom = Math.max(...part.map(span => span[1]));
            return [top, next < total && !own.has(next) ? Math.max(bottom, spans[next][0] + dot) : bottom];
        };
        return starts.map((first, index) => ({ first, end: starts[index + 1] ?? total, from: place(before, index), to: place(after, index) }));
    }

    animateGameScale(before) {
        if (!before || document.hidden || this.motionReduced()) return;
        const after = this.gameScaleShot();
        if (!after || after.body === before.body || after.lanes.length !== before.lanes.length) return;
        const timing = ZaliInterface.GAME_SCALE_MOTION;
        const view = after.body.closest('.ps-scroll').getBoundingClientRect();
        const unseen = (from, to) => (from[1] < view.top && to[1] < view.top) || (from[0] > view.bottom && to[0] > view.bottom);
        const dot = parseFloat(after.body.parentElement.style.getPropertyValue('--gt-dot'));
        const running = [];
        const ghosts = [];
        const play = (el, frames, options = {}) => running.push(el.animate(frames, { ...timing, ...options }));
        const shift = (y) => `translateY(${y}px)`;

        // Нижний край карточки едет вместе с дорожками, если он вообще виден.
        if (!unseen([before.bottom, before.bottom], [after.bottom, after.bottom])) {
            play(after.body, [{ height: `${Math.max(0, before.bottom - after.top)}px` }, { height: `${after.bottom - after.top}px` }]);
        }

        const lanes = after.lanes.map(({ lane, origin, ...target }, index) => {
            const pieces = this.gameLanePieces(before.lanes[index], target, dot);
            let first = 0;
            return target.shapes.flatMap(shape => {
                const end = first + shape.spans.length;
                const own = pieces.filter(piece => piece.first >= first && piece.end <= end);
                first = end;
                if (!own.length || own.every(({ from, to }) => unseen(from, to))) return [shape];
                const move = (el, { from, to }) => play(el, [
                    { transform: shift(from[0] - to[0]), height: `${from[1] - from[0]}px` },
                    { transform: shift(0), height: `${to[1] - to[0]}px` },
                ]);
                if (own.length === 1) {
                    move(shape.el, own[0]);
                    return [shape];
                }
                // Слитую полосу до конца движения изображают её куски.
                play(shape.el, [{ opacity: 0 }, { opacity: 0 }]);
                return own.map(piece => {
                    const el = document.createElement('span');
                    el.className = 'ps-gt-bar';
                    el.setAttribute('aria-hidden', 'true');
                    const [top, bottom] = piece.to.map(y => y - origin);
                    el.style.top = `${top}px`;
                    el.style.height = `${bottom - top}px`;
                    lane.append(el);
                    ghosts.push(el);
                    move(el, piece);
                    const at = piece.first - (end - shape.spans.length);
                    return { el, top, bottom, spans: shape.spans.slice(at, at + piece.end - piece.first) };
                });
            });
        });

        // Подпись, которой в другом масштабе нет, едет к своему моменту и по дороге гаснет.
        const fadeIn = { delay: timing.duration * .35, duration: timing.duration * .65, easing: 'ease-out', fill: 'backwards' };
        const fadeOut = { duration: timing.duration * .4, easing: 'ease-out', fill: 'forwards' };
        const axisY = (el) => parseFloat(el.style.top) || 0;
        for (const [key, { el, top, date, opacity }] of after.labels) {
            const old = before.labels.get(key);
            const from = old ? old.top : top - axisY(el) + before.top - after.top + before.axis.offsetOf(after.axis.momentAt(axisY(el)));
            // Дата прилипает под шапкой, а линия её дня — нет: у даты свой путь.
            if (date !== null) play(el.querySelector('.ps-gt-date'), [{ transform: shift(old ? old.date - date - (from - top) : 0) }, { transform: shift(0) }]);
            if (date === null && unseen([from, from], [top, top])) continue;
            play(el, [{ transform: shift(from - top) }, { transform: shift(0) }]);
            if (!old) play(el, [{ opacity: 0 }, { opacity }], fadeIn);
            else if (old.opacity !== opacity) play(el, [{ opacity: old.opacity }, { opacity }]);
        }
        const leaving = [...before.labels].filter(([key, { date }]) => !after.labels.has(key) && date === null).map(([, { el, top, opacity }]) => {
            const ghost = el.cloneNode(true);
            ghost.setAttribute('aria-hidden', 'true');
            ghost.style.top = `${after.axis.offsetOf(before.axis.momentAt(axisY(el)))}px`;
            (ghost.matches('.ps-gt-cut') ? after.body : after.body.querySelector('.ps-gt-times')).append(ghost);
            ghosts.push(ghost);
            return { ghost, top, opacity };
        });
        // Сначала все вставлены, потом измерены: иначе раскладка считалась бы на каждую.
        for (const { shiftY, ghost, opacity } of leaving.map(item => ({ ...item, shiftY: item.top - item.ghost.getBoundingClientRect().top }))) {
            play(ghost, [{ transform: shift(shiftY) }, { transform: shift(0) }]);
            play(ghost, [{ opacity }, { opacity: 0 }], fadeOut);
        }

        const motion = { body: after.body, lanes };
        this._gameScaleMotion = motion;
        Promise.allSettled(running.map(animation => animation.finished)).then(() => {
            ghosts.forEach(el => el.remove());
            if (this._gameScaleMotion === motion) this._gameScaleMotion = null;
        });
    }
});
