// --- ZaliInterface: «Недавно играл» в профиле — список или шкала времени. ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Шкала: у каждой игры своя вертикальная полоса, закрашено время, когда человек был
// в игре. Цвет полосы — основной цвет обложки игры, без обложки — акцент. Время идёт сверху вниз в прошлое (сегодня — наверху, как в списке), слева
// подписи дней, у каждого дня одинаковая высота. Подробности сеанса — подсказкой:
// наведением, касанием или фокусом с клавиатуры.
//
// Законченные сеансы присылает сервер (`games[].sessions`, activity.rs); идущий сейчас
// достраивается из живого статуса. Старый сервер поля не знает — тогда переключателя нет.
ZaliMixin(ZaliInterface, class {

    /** Старше двух недель профиль ничего не показывает (то же окно — на сервере, activity.rs). */
    static get GAME_SCALE_DAYS() { return 14; }
    /** Меньше стольких дней шкала не показывает: из одной полоски день не прочитать. */
    static get GAME_SCALE_MIN_DAYS() { return 3; }
    /** Масштаб — высота дня, px; «+» и «−» ходят по ступеням, каждая вдвое крупнее. */
    static get GAME_SCALE_ZOOMS() { return [40, 80, 160, 320, 640]; }
    /** Исходный масштаб: час — почти 7 px, вечер за игрой вытягивается в капсулу. */
    static get GAME_SCALE_DAY_PX() { return 160; }
    /** Ширина полосы, px; она же — наименьшая высота: короткий сеанс рисуется кружком. */
    static get GAME_SCALE_DOT_PX() { return 25; }
    static get GAME_SCALE_DOT_PHONE_PX() { return 31; }
    /** Место слева под даты и время; в шапке над ним стоят «−», «+» и ножницы. */
    static get GAME_SCALE_AXIS_PX() { return 88; }
    static get GAME_SCALE_AXIS_PHONE_PX() { return 98; }
    /** Сколько последних игр стоят на шкале первыми; сервер держит им место в профиле. */
    static get GAME_SCALE_LATEST() { return 2; }
    /** Значок игры мельче этого уже не разобрать. */
    static get GAME_SCALE_TILE_MIN_PX() { return 18; }
    /** Сколько сеансов слитой полосы перечисляет подсказка. */
    static get GAME_SCALE_TIP_SESSIONS() { return 4; }
    /** Ближе друг к другу подписи часов не ставим. */
    static get GAME_SCALE_HOUR_GAP_PX() { return 60; }
    /** На сколько px мимо полосы можно навести. */
    static get GAME_SCALE_REACH_PX() { return 14; }
    static get GAMES_VIEW_KEY() { return 'zali_profile_games_view_v1'; }
    /** Ножницы вырезают перерывы длиннее стольких часов (решение владельца). */
    static get GAME_SCALE_CUT_HOURS() { return 4; }
    static get GAMES_CUT_KEY() { return 'zali_profile_games_cut_v1'; }
    static get GAMES_ZOOM_KEY() { return 'zali_profile_games_zoom_v1'; }

    // Выбор общий для всех профилей и переживает закрытие колонки.
    profileGamesView() {
        if (!this._profileGamesView) {
            let saved = '';
            try { saved = localStorage.getItem(ZaliInterface.GAMES_VIEW_KEY) || ''; } catch (e) { /* без хранилища */ }
            this._profileGamesView = saved === 'scale' ? 'scale' : 'list';
        }
        return this._profileGamesView;
    }

    setProfileGamesView(view) {
        this._profileGamesView = view === 'scale' ? 'scale' : 'list';
        try { localStorage.setItem(ZaliInterface.GAMES_VIEW_KEY, this._profileGamesView); } catch (e) { /* без хранилища */ }
        this.hideGameTip();
        const keyboard = !!document.activeElement?.matches?.('.ps-games-view:focus-visible');
        const before = this.gamesToolsShot();
        this.renderProfileSide();
        this.animateGamesTools(before);
        if (keyboard) document.querySelector('#profileSide [data-ps-action="games-view"]')?.focus({ preventScroll: true });
    }

    /** Кнопки карточки: где стоит каждая, px от правого верхнего угла её заголовка. */
    gamesToolsShot() {
        const head = document.querySelector('#profileSide .ps-games-head');
        if (!head) return null;
        const origin = head.getBoundingClientRect();
        const buttons = [...document.querySelectorAll('#profileSide .ps-games-view')].map(el => {
            const box = el.getBoundingClientRect();
            return { el, key: `${el.dataset.psAction}${el.dataset.psZoom || ''}`, right: origin.right - box.right, top: box.top - origin.top };
        });
        return { head, buttons };
    }

    /**
     * Смена вида: «−», «+» и ножницы вырастают на своих местах и так же уходят, кнопка вида
     * не сдвигается. Разметка уже новая — уходящие кнопки доигрывают копиями, которые не
     * нажимаются. Двигаются только transform и opacity.
     */
    animateGamesTools(before) {
        const after = this.gamesToolsShot();
        if (!before || !after || before.head === after.head || this.motionReduced()) return;
        if (typeof after.head.animate !== 'function') return;
        const small = { transform: 'scale(.4)', opacity: 0 };
        const shown = (el) => ({ transform: 'none', opacity: getComputedStyle(el).opacity });
        // Вырастают друг за другом, иначе три кнопки читаются одной вспышкой.
        let delay = 0;
        for (const { el, key } of after.buttons) {
            if (before.buttons.some(button => button.key === key)) continue;
            el.animate([small, shown(el)], { duration: 360, delay, easing: 'cubic-bezier(.2, 1.25, .35, 1)', fill: 'backwards' });
            delay += 45;
        }
        // Список проявляется, пока кнопки гаснут: иначе они лежали бы поверх названий игр.
        after.head.parentElement.querySelector('.ps-games')
            ?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: 'cubic-bezier(.4, 0, 1, 1)' });
        for (const { el, key, right, top } of before.buttons) {
            if (after.buttons.some(button => button.key === key)) continue;
            const ghost = el.cloneNode(true);
            ghost.classList.add('is-leaving');
            ghost.inert = true;
            ghost.setAttribute('aria-hidden', 'true');
            ghost.removeAttribute('data-ps-action');
            ghost.style.right = `${right}px`;
            ghost.style.top = `${top}px`;
            after.head.prepend(ghost);
            const leave = ghost.animate([shown(ghost), small], { duration: 180, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'forwards' });
            const drop = () => ghost.remove();
            leave.finished.then(drop, drop);
        }
    }

    profileGamesZoom() {
        if (!this._profileGamesZoom) {
            let saved = 0;
            try { saved = Number(localStorage.getItem(ZaliInterface.GAMES_ZOOM_KEY)); } catch (e) { /* без хранилища */ }
            this._profileGamesZoom = ZaliInterface.GAME_SCALE_ZOOMS.includes(saved) ? saved : ZaliInterface.GAME_SCALE_DAY_PX;
        }
        return this._profileGamesZoom;
    }

    /** Соседняя ступень масштаба: `step` 1 — крупнее, −1 — мельче; 0 — дальше некуда. */
    nextGamesZoom(step) {
        const zooms = ZaliInterface.GAME_SCALE_ZOOMS;
        return zooms[zooms.indexOf(this.profileGamesZoom()) + step] || 0;
    }

    zoomProfileGames(step) {
        const next = this.nextGamesZoom(step);
        if (!next) return;
        this.changeGameScale(`[data-ps-zoom="${step}"]`, () => {
            this._profileGamesZoom = next;
            try { localStorage.setItem(ZaliInterface.GAMES_ZOOM_KEY, String(next)); } catch (e) { /* без хранилища */ }
        }, { animate: true });
    }

    /** Вырезано ли со шкалы время, когда человек ни во что не играл. */
    profileGamesCut() {
        if (this._profileGamesCut === undefined) {
            let saved = '';
            try { saved = localStorage.getItem(ZaliInterface.GAMES_CUT_KEY) || ''; } catch (e) { /* без хранилища */ }
            this._profileGamesCut = saved === '1';
        }
        return this._profileGamesCut;
    }

    toggleProfileGamesCut() {
        const next = !this.profileGamesCut();
        this.changeGameScale('[data-ps-action="games-cut"]', () => {
            this._profileGamesCut = next;
            try { localStorage.setItem(ZaliInterface.GAMES_CUT_KEY, next ? '1' : '0'); } catch (e) { /* без хранилища */ }
        });
    }

    /** Меняет шкалу так, что момент под её шапкой остаётся на месте; `button` — нажатая кнопка. */
    changeGameScale(button, change, { animate = false } = {}) {
        const find = (selector) => document.querySelector(`#profileSide ${selector}`);
        const scrollTop = find('.ps-scroll')?.scrollTop || 0;
        // Сколько px дорожек уже ушло под шапку и какому моменту это соответствует.
        const past = Math.max(0, (find('.ps-gt-top')?.getBoundingClientRect().bottom || 0) - (find('.ps-gt-days')?.getBoundingClientRect().top || 0));
        const moment = past ? this._gameScaleAxis?.momentAt(past) : undefined;
        const keyboard = !!document.activeElement?.matches?.(`${button}:focus-visible`);
        const before = animate ? this.gameScaleShot() : null;
        change();
        this.hideGameTip();
        this.renderProfileSide();
        const scroller = find('.ps-scroll');
        if (scroller && moment !== undefined) scroller.scrollTop = scrollTop + this._gameScaleAxis.offsetOf(moment) - past;
        this.animateGameScale(before);
        if (keyboard) find(`${button}:not(:disabled)`)?.focus({ preventScroll: true });
    }

    profileGamesButtonHTML(action, sign, label, attributes = '') {
        return `<button class="ps-games-view" type="button" data-ps-action="${this.esc(action)}" title="${this.esc(label)}" aria-label="${this.esc(label)}"${attributes}>${this.zaliSign(sign)}</button>`;
    }

    /** Заголовок и кнопка вида: у списка и у шкалы они на одном месте. */
    profileGamesHeadHTML(view) {
        // На картинке кнопки — то, во что она переключит: полоски или строчки.
        const next = view === 'scale' ? 'list' : 'scale';
        return `<div class="ps-games-head"><h3 class="ps-title">Недавно играл</h3>${view ? this.profileGamesButtonHTML('games-view', next === 'scale' ? 'game-scale' : 'game-list', next === 'scale' ? 'Показать на шкале времени' : 'Показать списком', ` data-ps-view="${this.esc(next)}"`) : ''}</div>`;
    }

    /** Управление шкалой: масштаб и ножницы. */
    gameScaleToolsHTML() {
        const zoom = (step, sign, label) => this.profileGamesButtonHTML('games-zoom', sign, label, ` data-ps-zoom="${this.esc(String(step))}"${this.nextGamesZoom(step) ? '' : ' disabled'}`);
        const cut = this.profileGamesCut();
        return `<div class="ps-gt-tools">${zoom(-1, 'minus', 'Мельче')}${zoom(1, 'plus', 'Крупнее')}${this.profileGamesButtonHTML('games-cut', 'scissors', cut ? 'Вернуть время без игр' : 'Вырезать время без игр', ` aria-pressed="${cut ? 'true' : 'false'}"`)}</div>`;
    }

    /**
     * Размеры шкалы на `count` игр, px: место под подписи (`axis`), ширина полосы (`dot`) и
     * значка (`tile`). Много игр в узкой колонке — полосы тоньше, но короткий сеанс всё равно
     * круглый: высоту кружка берут отсюда. Значки такой ширины было бы не разобрать, поэтому
     * они встают в два ряда через один и остаются крупными (`staggered`).
     */
    gameScaleSizes(count) {
        const phone = !!this.isMobileLayout?.();
        const axis = phone ? ZaliInterface.GAME_SCALE_AXIS_PHONE_PX : ZaliInterface.GAME_SCALE_AXIS_PX;
        const widest = phone ? ZaliInterface.GAME_SCALE_DOT_PHONE_PX : ZaliInterface.GAME_SCALE_DOT_PX;
        // Поля колонки и карточки — по 16 px с каждой стороны, ещё 6 — полоса прокрутки.
        const width = (document.getElementById('profileSide')?.clientWidth || 280) - 70 - axis;
        const dot = Math.min(widest, Math.floor(width / count) - 2);
        if (dot >= ZaliInterface.GAME_SCALE_TILE_MIN_PX) return { axis, dot, tile: dot, staggered: false };
        // Крайний значок шире своей полосы на половину шага — это место отнимается у полос.
        const step = Math.max(9, Math.floor(width / (count + .5)));
        return { axis, dot: step - 2, tile: Math.min(24, step * 2 - 2), staggered: true };
    }

    // ------------------------------------------------------------
    // Данные
    // ------------------------------------------------------------

    /** Полночь дня, отстоящего от сегодняшнего на `back` дней (по местному времени). */
    gameScaleDayStart(back, now = Date.now()) {
        const date = new Date(now);
        date.setHours(0, 0, 0, 0);
        date.setDate(date.getDate() - back);
        return date.getTime();
    }

    /** Сеансы игры `[{from, to, live}]`; идущий сейчас поглощает свои записанные куски. */
    gameSessionsOf(game, activity, now = Date.now()) {
        const sessions = (Array.isArray(game?.sessions) ? game.sessions : [])
            .map(pair => ({ from: Number(pair?.[0]) || 0, to: Math.min(Number(pair?.[1]) || 0, now), live: false }))
            .filter(session => session.from > 0 && session.to > session.from);
        const since = Number(activity?.since) || 0;
        const same = String(activity?.name || '').toLowerCase() === String(game?.name || '').toLowerCase();
        if (!same || !since || since >= now) return sessions;
        const live = { from: since, to: now, live: true };
        const rest = sessions.filter(session => {
            if (session.to < since) return true;
            live.from = Math.min(live.from, session.from);
            return false;
        });
        return [...rest, live];
    }

    /**
     * Игры от последней к давней — порядок списка. Идущая сейчас — самая последняя, её сеанс
     * растёт уже здесь и входит в `seconds`.
     */
    profileGamesByRecency(games, activity, now = Date.now()) {
        const playing = String(activity?.name || '').toLowerCase();
        const length = (sessions) => sessions.reduce((sum, session) => sum + session.to - session.from, 0);
        return games.map(game => {
            const live = length(this.gameSessionsOf(game, activity, now)) - length(this.gameSessionsOf(game, null, now));
            const lastPlayed = playing && playing === String(game.name).toLowerCase() ? now : Number(game.lastPlayed) || 0;
            return { ...game, lastPlayed, seconds: (Number(game.seconds) || 0) + Math.max(0, live) / 1000 };
        }).sort((a, b) => b.lastPlayed - a.lastPlayed);
    }

    /** Порядок полос: `GAME_SCALE_LATEST` последних игр, дальше — по убыванию часов за две недели. */
    profileGamesForScale(games, activity, now = Date.now()) {
        const recent = this.profileGamesByRecency(games, activity, now);
        const latest = recent.splice(0, ZaliInterface.GAME_SCALE_LATEST);
        return [...latest, ...recent.sort((a, b) => b.seconds - a.seconds)];
    }

    /** Отступ момента от верха шкалы, px. День с переводом часов остаётся той же высоты. */
    gameScaleOffset(time, dayStarts, height = ZaliInterface.GAME_SCALE_DAY_PX) {
        for (let day = 0; day < dayStarts.length - 1; day += 1) {
            const [end, start] = [dayStarts[day], dayStarts[day + 1]];
            if (time >= start) return (day + (end - Math.min(time, end)) / (end - start)) * height;
        }
        return (dayStarts.length - 1) * height;
    }

    /**
     * Полосы одной игры сверху вниз: `{top, bottom, sessions, spans}`, px; `spans` — место каждого сеанса. Короткий сеанс — кружок
     * на своей середине, не вылезающий за дорожку. Фигуры, которые коснулись бы друг друга,
     * сливаются в одну капсулу; на крупном масштабе те же сеансы снова расходятся.
     */
    gameScaleBars(sessions, dayStarts, dayPx, dot) {
        const total = (dayStarts.length - 1) * dayPx;
        const bars = [];
        for (const session of [...sessions].sort((a, b) => b.to - a.to)) {
            const from = this.gameScaleOffset(session.to, dayStarts, dayPx);
            const to = this.gameScaleOffset(session.from, dayStarts, dayPx);
            const height = Math.max(dot, to - from);
            const top = Math.max(0, Math.min(total - height, (from + to - height) / 2));
            const last = bars[bars.length - 1];
            if (last && top <= last.bottom + 1) {
                last.top = Math.min(last.top, top);
                last.bottom = Math.max(last.bottom, top + height);
                last.sessions.push(session);
                last.spans.push([top, top + height]);
            } else {
                bars.push({ top, bottom: top + height, sessions: [session], spans: [[top, top + height]] });
            }
        }
        return bars;
    }

    /**
     * Ось без вырезания: дни одинаковой высоты. `days` — подписи дней (`{day, top}`), `times` —
     * часов, `offsetOf`/`momentAt` переводят момент (в днях от верха шкалы) в px и обратно.
     */
    gameScaleFullAxis(days, dayPx) {
        const list = Array.from({ length: days }, (_, day) => day);
        return {
            height: days * dayPx,
            days: list.map(day => ({ day, top: day * dayPx })),
            times: list.flatMap(day => this.gameScaleHours(day, dayPx)),
            offsetOf: (moment) => moment * dayPx,
            momentAt: (y) => y / dayPx,
        };
    }

    /** Подписи часов дня — так часто, как помещаются: полдень, каждые 6 или 3 часа. */
    gameScaleHours(day, dayPx) {
        const step = [3, 6, 12].find(hours => hours * dayPx / 24 >= ZaliInterface.GAME_SCALE_HOUR_GAP_PX) || 24;
        const hours = [];
        for (let hour = 24 - step; hour > 0; hour -= step) {
            hours.push({ key: `h${day}-${hour}`, y: (day + (24 - hour) / 24) * dayPx, text: `${String(hour).padStart(2, '0')}:00` });
        }
        return hours;
    }

    /**
     * Ось, с которой вырезано время без игр: куски, где играли хоть во что-то, стоят
     * вплотную, масштаб внутри них прежний. Перерыв до `GAME_SCALE_CUT_HOURS` остаётся.
     * У каждого куска подписаны конец (сверху) и начало (снизу) — на стыке видно, сколько
     * вырезано. `lanes` — сеансы игр; полосы (`bars`) уже стоят на новой оси.
     */
    gameScaleCutAxis(lanes, dayStarts, dayPx, dot) {
        const [DATE, TIME, PAD] = [20, 14, 4];
        const last = dayStarts.length - 2;
        const dayOf = (time) => Math.min(last, Math.max(0, dayStarts.findIndex(start => start < time) - 1));
        const pieces = [];
        for (const session of lanes.flat().sort((a, b) => b.to - a.to)) {
            const piece = pieces[pieces.length - 1];
            if (piece && piece.from - session.to <= ZaliInterface.GAME_SCALE_CUT_HOURS * 3600000) {
                piece.from = Math.min(piece.from, session.from);
                piece.live = piece.live || session.live;
            } else {
                pieces.push({ from: session.from, to: session.to, live: session.live });
            }
        }
        const bars = lanes.map(() => []);
        const days = [];
        const times = [];
        let at = 0;
        for (const piece of pieces) {
            const from = Math.max(piece.from, dayStarts[last + 1]);
            const own = lanes.map(sessions => this.gameScaleBars(sessions.filter(({ to }) => to <= piece.to && to > piece.from), dayStarts, dayPx, dot));
            piece.top = Math.min(...own.flat().map(bar => bar.top));
            piece.bottom = Math.max(...own.flat().map(bar => bar.bottom));
            const length = piece.bottom - piece.top;
            const spare = Math.max(PAD, (TIME * 2 + 2 - length) / 2);
            piece.start = at;
            piece.shift = at + spare - piece.top;
            let end = at + length + spare * 2;
            // Дата нужна у каждого дня, в который попал кусок; полночь внутри него отходит
            // от краёв настолько, чтобы даты не налезали друг на друга.
            const newest = dayOf(piece.to);
            const oldest = dayOf(from + 1);
            const fresh = days[days.length - 1]?.day !== newest;
            if (fresh) days.push({ day: newest, top: at });
            if (oldest > newest) {
                const push = Math.max(0, at + (fresh ? DATE : 0) - (newest + 1) * dayPx - piece.shift);
                piece.shift += push;
                end = Math.max(end + push, oldest * dayPx + piece.shift + DATE);
            }
            for (let day = newest + 1; day <= oldest; day += 1) days.push({ day, top: day * dayPx + piece.shift });
            times.push({ key: `to${pieces.indexOf(piece)}`, y: at + TIME / 2 + 1, text: piece.live ? 'идёт' : this.gameClock(piece.to), edge: true });
            for (let day = newest; day <= oldest; day += 1) {
                for (const { key, y, text } of this.gameScaleHours(day, dayPx)) {
                    const top = y + piece.shift;
                    if (top > at + TIME * 1.5 + 2 && top < end - TIME * 1.5 - 2) times.push({ key, y: top, text });
                }
            }
            times.push({ key: `from${pieces.indexOf(piece)}`, y: end - TIME / 2 - 1, text: this.gameClock(from), edge: true });
            own.forEach((list, lane) => bars[lane].push(...list.map(bar => ({
                ...bar,
                top: bar.top + piece.shift,
                bottom: bar.bottom + piece.shift,
                spans: bar.spans.map(span => span.map(y => y + piece.shift)),
            }))));
            piece.end = end;
            at = end;
        }
        return {
            height: at,
            days,
            times,
            bars,
            cuts: pieces.slice(1).map(piece => piece.start),
            // Вырезанный момент — верх следующего куска.
            offsetOf: (moment) => {
                const piece = pieces.find(item => moment * dayPx <= item.bottom);
                return piece ? Math.max(piece.start, moment * dayPx + piece.shift) : at;
            },
            momentAt: (y) => {
                const piece = pieces.find(item => y < item.end) || pieces[pieces.length - 1];
                return Math.min(piece.bottom, Math.max(piece.top, y - piece.shift)) / dayPx;
            },
        };
    }

    // ------------------------------------------------------------
    // Цвет игры — основной цвет её обложки
    // ------------------------------------------------------------

    /** Цвет обложки `#rrggbb`; '' — картинку не прочитать, полоса останется акцентной. */
    async gameArtColor(blob) {
        const size = 32;
        try {
            const bitmap = await createImageBitmap(blob);
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            context.drawImage(bitmap, 0, 0, size, size);
            bitmap.close?.();
            return this.mainColorOf(context.getImageData(0, 0, size, size).data);
        } catch (e) {
            return '';
        }
    }

    /**
     * Основной цвет пикселей RGBA: самый весомый тон (вес — насыщенность, поэтому фон
     * из серого и белого не перевешивает рисунок), у чёрно-белой картинки — серый.
     * Светлота сводится к середине: полоса должна читаться и на светлой, и на тёмной теме.
     */
    mainColorOf(data) {
        const BINS = 24;
        const bins = Array.from({ length: BINS }, () => [0, 0, 0, 0]);
        let opaque = 0;
        let vivid = 0;
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 128) continue;
            opaque += 1;
            const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
            const chroma = Math.max(r, g, b) - Math.min(r, g, b);
            if (chroma < 40) continue;
            vivid += 1;
            const bin = bins[Math.floor(this.rgbToHsl(r, g, b).h / 360 * BINS) % BINS];
            bin[0] += chroma;
            bin[1] += r * chroma;
            bin[2] += g * chroma;
            bin[3] += b * chroma;
        }
        if (!opaque) return '';
        if (vivid / opaque < .06) return '#85888f';
        // Тон на границе корзин делится надвое — считаем вместе с соседними.
        const around = (index) => [index - 1, index, index + 1].map(k => bins[(k + BINS) % BINS]);
        const weight = (index) => around(index).reduce((sum, bin) => sum + bin[0], 0) + bins[index][0];
        let best = 0;
        for (let index = 1; index < BINS; index += 1) if (weight(index) > weight(best)) best = index;
        const total = around(best).reduce((sum, bin) => sum.map((value, k) => value + bin[k]), [0, 0, 0, 0]);
        const { h, s, l } = this.rgbToHsl(total[1] / total[0], total[2] / total[0], total[3] / total[0]);
        const rgb = this.hslToRgb(h, Math.max(50, Math.min(90, s)), Math.max(50, Math.min(60, l)));
        return `#${[rgb.r, rgb.g, rgb.b].map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
    }

    // ------------------------------------------------------------
    // Подписи
    // ------------------------------------------------------------

    gameScaleDayLabel(back, start) {
        if (back === 0) return 'сегодня';
        if (back === 1) return 'вчера';
        return new Date(start).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace(/\.$/, '');
    }

    gameSessionLength(ms) {
        const minutes = Math.max(1, Math.round(ms / 60000));
        const hours = Math.floor(minutes / 60);
        const rest = minutes % 60;
        return [hours ? `${hours} ч` : '', rest ? `${rest} мин` : ''].filter(Boolean).join(' ');
    }

    gameClock(ms) {
        return new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    }

    /** «20 декабря, 19:40 – 23:10»; через полночь — с датой у обоих концов. */
    gameSessionWhen({ from, to, live }) {
        const day = (ms) => new Date(ms).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
        const time = (ms) => this.gameClock(ms);
        const end = live ? 'сейчас' : (day(from) === day(to) ? time(to) : `${day(to)}, ${time(to)}`);
        return `${day(from)}, ${time(from)} – ${end}`;
    }

    /** Подсказка полосы: один сеанс — как есть, у слитой — каждый строкой и сумма. */
    gameBarText(sessions) {
        const length = (list) => this.gameSessionLength(list.reduce((sum, session) => sum + session.to - session.from, 0));
        if (sessions.length === 1) return { when: this.gameSessionWhen(sessions[0]), length: length(sessions) };
        const shown = sessions.slice(0, ZaliInterface.GAME_SCALE_TIP_SESSIONS);
        const lines = shown.map(session => `${this.gameSessionWhen(session)} · ${length([session])}`);
        if (sessions.length > shown.length) lines.push(`и ещё ${sessions.length - shown.length}`);
        return { when: lines.join('\n'), length: `всего ${length(sessions)}` };
    }

    // ------------------------------------------------------------
    // Разметка
    // ------------------------------------------------------------

    /** Плитка игры: обложка с сервера, пока её нет — первая буква. */
    profileGameTileHTML(name) {
        this.requestGameArt(name);
        const art = this.gameArtMap().get(String(name).trim().toLowerCase());
        if (art?.state === 'ok') return `<span class="ps-tile ps-tile-art"><img src="${this.esc(art.url)}" alt="" draggable="false"></span>`;
        const letter = (Array.from(String(name).trim())[0] || '?').toUpperCase();
        return `<span class="ps-tile ps-tile-letter">${this.esc(letter)}</span>`;
    }

    // Карточка сначала раздвигается на всю высоту колонки и только потом листается — и
    // обратно в обратном порядке. Прокрутка при этом одна, родная (.ps-scroll): шапка
    // прилипает к верху колонки, нижний край карточки — к низу (position: sticky), дорожки
    // едут между ними. Своя прокрутка внутри карточки перехватывала бы колесо первой.
    renderGameScale(games, activity) {
        // До минуты: иначе идущий сеанс переписывал бы разметку при каждой перерисовке.
        const now = Math.floor(Date.now() / 60000) * 60000;
        const head = this.profileGamesHeadHTML('scale');
        const dayPx = this.profileGamesZoom();
        const limit = ZaliInterface.GAME_SCALE_DAYS;
        const oldestStart = this.gameScaleDayStart(limit - 1, now);
        const rows = this.profileGamesForScale(games, activity, now).map(game => ({
            name: String(game.name),
            seconds: game.seconds,
            sessions: this.gameSessionsOf(game, activity, now).filter(session => session.to > oldestStart),
        })).filter(row => row.sessions.length);
        if (!rows.length) {
            return `<section class="ps-card">${head}<p class="ps-hint">Время сеансов начали записывать недавно — полосы появятся после следующей игры.</p></section>`;
        }
        const { axis: axisPx, dot, tile, staggered } = this.gameScaleSizes(rows.length);
        // Пустой хвост не рисуем: шкала кончается днём самого раннего сеанса.
        const oldest = Math.min(...rows.flatMap(row => row.sessions.map(session => session.from)));
        let days = ZaliInterface.GAME_SCALE_MIN_DAYS;
        while (days < limit && this.gameScaleDayStart(days - 1, now) > oldest) days += 1;
        // Границы дней сверху вниз: завтрашняя полночь, сегодняшняя, вчерашняя…
        const dayStarts = Array.from({ length: days + 1 }, (_, index) => this.gameScaleDayStart(index - 1, now));

        const heads = rows.map(({ name, seconds }) => {
            const totalLabel = `${this.gameSessionLength(seconds * 1000)} за 2 недели`;
            return `<span class="ps-gt-game" tabindex="0" role="img" aria-label="${this.esc(`${name}: ${totalLabel}`)}" data-gt-title="${this.esc(name)}" data-gt-when="${this.esc(totalLabel)}">${this.profileGameTileHTML(name)}</span>`;
        }).join('');
        const sessionsOf = rows.map(row => row.sessions);
        const axis = this.profileGamesCut()
            ? this.gameScaleCutAxis(sessionsOf, dayStarts, dayPx, dot)
            : this.gameScaleFullAxis(days, dayPx);
        const bars = axis.bars || sessionsOf.map(sessions => this.gameScaleBars(sessions, dayStarts, dayPx, dot));
        this._gameScaleAxis = { ...axis, bars };
        const px = (value) => value.toFixed(1);
        const lanes = rows.map(({ name }, index) => {
            const marks = bars[index].map(bar => {
                const { when, length } = this.gameBarText(bar.sessions);
                return `<span class="ps-gt-bar" tabindex="0" role="img" aria-label="${this.esc(`${name}: ${when}, ${length}`)}" data-gt-title="${this.esc(name)}" data-gt-when="${this.esc(when)}" data-gt-length="${this.esc(length)}" style="top:${this.esc(px(bar.top))}px;height:${this.esc(px(bar.bottom - bar.top))}px"></span>`;
            }).join('');
            const color = this.profileSideCover(this.gameArtMap().get(name.trim().toLowerCase())?.color);
            return `<div class="ps-gt-lane"${color ? ` style="--gt-color:${this.esc(color)}"` : ''}>${marks}</div>`;
        }).join('');
        const labels = axis.days.map(({ day, top }, index) => {
            const end = axis.days[index + 1]?.top ?? axis.height;
            return `<div class="ps-gt-day" data-gt-key="${this.esc(`d${day}`)}" style="height:${this.esc(px(end - top))}px"><span class="ps-gt-date">${this.esc(this.gameScaleDayLabel(day, dayStarts[day + 1]))}</span></div>`;
        }).join('');
        const times = axis.times.map(({ key, y, text, edge }) => `<i data-gt-key="${this.esc(key)}" class="${edge ? 'is-edge' : ''}" style="top:${this.esc(px(y))}px">${this.esc(text)}</i>`).join('');
        // Место, где время вырезано, — пунктиром.
        const cuts = (axis.cuts || []).map((y, index) => `<i class="ps-gt-cut" data-gt-key="${this.esc(`c${index}`)}" style="top:${this.esc(px(y))}px"></i>`).join('');
        const sizes = { dot, tile, axis: axisPx, lanes: rows.length * (dot + 2) };
        const style = Object.entries(sizes).map(([name, value]) => `--gt-${name}:${value}px`).join(';');
        return `<section class="ps-gt${staggered ? ' is-staggered' : ''}" style="${this.esc(style)}">
            <div class="ps-gt-top"><div class="ps-gt-plate">${head}<div class="ps-gt-head">${this.gameScaleToolsHTML()}${heads}</div></div></div>
            <div class="ps-gt-body"><div class="ps-gt-days">${labels}</div><div class="ps-gt-times">${times}</div><div class="ps-gt-lanes">${lanes}</div>${cuts}</div>
            <div class="ps-gt-foot"><div class="ps-gt-plate"></div></div>
        </section>`;
    }

    // ------------------------------------------------------------
    // Подсказка
    // ------------------------------------------------------------
    // Один элемент на <body> с position: fixed: колонка профиля обрезает своё содержимое.

    bindGameScaleEvents(host) {
        const over = (event) => {
            const anchor = this.gameTipAnchorAt(event);
            if (anchor) this.showGameTip(anchor);
            else this.hideGameTip();
        };
        host.addEventListener('pointermove', (event) => { if (event.pointerType !== 'touch') over(event); });
        host.addEventListener('pointerleave', () => this.hideGameTip());
        // Пальцем — касанием, а не pointerdown: иначе подсказка мигала бы при прокрутке.
        host.addEventListener('click', over);
        host.addEventListener('focusin', (event) => {
            // Фокус от нажатия мышью подсказкой ведает наведение, здесь — только клавиатура.
            if (event.target.matches?.('[data-gt-title]:focus-visible')) this.showGameTip(event.target);
        });
        host.addEventListener('focusout', () => this.hideGameTip());
        host.addEventListener('scroll', () => this.hideGameTip(), { capture: true, passive: true });
        // Ширина колонки зависит от окна, а от неё — ширина полос.
        let frame = 0;
        window.addEventListener('resize', () => {
            if (frame) return;
            frame = requestAnimationFrame(() => {
                frame = 0;
                if (document.querySelector('#profileSide .ps-gt')) this.renderProfileSide();
            });
        }, { passive: true });
    }

    /** Что под указателем: значок игры, полоса сеанса или ближайшая полоса той же игры. */
    gameTipAnchorAt(event) {
        const lane = event.target.closest?.('.ps-gt-lane');
        if (!lane) return event.target.closest?.('[data-gt-title]') || null;
        let best = null;
        let distance = ZaliInterface.GAME_SCALE_REACH_PX;
        for (const bar of lane.querySelectorAll('[data-gt-title]')) {
            const rect = bar.getBoundingClientRect();
            const gap = Math.max(rect.top - event.clientY, event.clientY - rect.bottom, 0);
            if (gap <= distance) { best = bar; distance = gap; }
        }
        return best;
    }

    showGameTip(anchor) {
        if (this._gameTipAnchor === anchor) return;
        this.hideGameTip();
        let tip = document.getElementById('gameScaleTip');
        if (!tip) {
            tip = document.createElement('div');
            tip.id = 'gameScaleTip';
            tip.className = 'ps-gt-tip';
            tip.setAttribute('role', 'tooltip');
            document.body.appendChild(tip);
        }
        const line = (cls, attribute) => {
            const text = anchor.getAttribute(attribute);
            return text ? `<span class="${this.esc(cls)}">${this.esc(text)}</span>` : '';
        };
        tip.innerHTML = line('ps-gt-tip-title', 'data-gt-title') + line('ps-gt-tip-when', 'data-gt-when') + line('ps-gt-tip-length', 'data-gt-length');
        anchor.classList.add('is-hot');
        this._gameTipAnchor = anchor;
        const rect = anchor.getBoundingClientRect();
        const { offsetWidth: width, offsetHeight: height } = tip;
        const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.left + rect.width / 2 - width / 2));
        const top = rect.top - height - 8 >= 8 ? rect.top - height - 8 : Math.min(rect.bottom + 8, window.innerHeight - height - 8);
        tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
        tip.classList.add('visible');
    }

    hideGameTip() {
        if (!this._gameTipAnchor) return;
        this._gameTipAnchor.classList.remove('is-hot');
        this._gameTipAnchor = null;
        document.getElementById('gameScaleTip')?.classList.remove('visible');
    }

    /** После перерисовки колонки: элемента под подсказкой больше нет — убрать её. */
    syncGameTip() {
        if (this._gameTipAnchor && !this._gameTipAnchor.isConnected) this.hideGameTip();
    }
});
