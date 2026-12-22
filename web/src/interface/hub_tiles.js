// --- ZaliInterface: плитки хаба. ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Встроенные разделы с живыми данными и то, что оператор меняет с сервера без
// выпуска клиента: событие (большая плитка), подписи и картинки разделов,
// добавочные малые плитки (GET /api/hub — server/src/hub.rs, публикует
// scripts/hub_tiles.py). Раскладка и размеры — style.css («ХАБ: плитки-виджеты»).
// Из ответа сервера в разметку не идёт ни один чужой адрес: картинка — имя файла
// своего сервера или встроенный значок, действие — раздел приложения или аддон.

const ZALI_HUB_CACHE_KEY = 'zali_hub_remote_v1';
const ZALI_HUB_LAYOUT_KEY = 'zali_hub_layout_v1';
/** Размеры плитки в ячейках (ширина, высота): малая, широкая, высокая, большая. */
const ZALI_HUB_SIZES = { s: [1, 1], w: [2, 1], t: [1, 2], b: [2, 2] };
/** Анимации правки: переезд и смена размера, появление, уход. */
const ZALI_HUB_MOVE = { duration: 300, easing: 'cubic-bezier(.2,.9,.25,1)' };
const ZALI_HUB_ENTER = { duration: 320, easing: 'cubic-bezier(.2,1.25,.35,1)', fill: 'backwards' };
const ZALI_HUB_EXIT = { duration: 200, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' };
/** Кадры встречного масштаба: растягивающаяся плитка и её содержимое должны идти ровно в ногу. */
const ZALI_HUB_RESIZE_STEPS = 24;
/** ZALI_HUB_MOVE.easing числом: доля пути по доле времени. */
const zaliHubMoveEase = (() => {
    const [x1, y1, x2, y2] = [0.2, 0.9, 0.25, 1];
    const axis = (a, b, s) => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
    return (t) => {
        if (t <= 0 || t >= 1) return Math.max(0, Math.min(1, t));
        let lo = 0;
        let hi = 1;
        for (let i = 0; i < 24; i += 1) {
            const mid = (lo + hi) / 2;
            if (axis(x1, x2, mid) < t) lo = mid; else hi = mid;
        }
        return axis(y1, y2, (lo + hi) / 2);
    };
})();
/** Пока человек ничего не менял: порядок и размеры разделов по числу колонок. */
const ZALI_HUB_DEFAULTS = {
    2: [['settings', 's'], ['support', 't'], ['bug', 's'], ['coins', 's'], ['addons', 's']],
    3: [['settings', 's'], ['support', 't'], ['coins', 's'], ['bug', 's'], ['addons', 's']],
    4: [['support', 't'], ['addons', 'w'], ['settings', 't'], ['coins', 's'], ['bug', 's']],
};
const ZALI_HUB_REFRESH_MS = 60000;
const ZALI_HUB_MEDIA_RE = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/;
const ZALI_HUB_ICONS = ['settings', 'addons', 'coins', 'support', 'bug', 'gift', 'star', 'bell', 'megaphone', 'heart', 'rocket'];
const ZALI_HUB_TARGETS = {
    settings: { segment: 'settings' },
    zalicoin: { segment: 'zalicoin' },
    support: { action: 'support' },
    addons: { action: 'addons' },
    bug: { action: 'bug-report' },
};

ZaliMixin(ZaliInterface, class {

    // Сверху — полоса «Доступно обновление», под ней событие (пока оно есть) и
    // одна сетка всех плиток: разделы, плитки с сервера, аддоны и то, что добавил
    // сам человек. Где какая стоит, считает hubPack(); что видно внутри — размер.
    renderHub() {
        const grid = document.getElementById('hubGrid');
        // Пока плитку тащат или тянут за уголок, перерисовка выдернула бы её из-под пальца.
        if (!grid || this._hubDrag?.moved || this._hubResize?.moved) return;
        const status = this.S.updateStatus || {};
        let update = '';
        if (status.available) {
            const detail = status.readyToInstall
                ? 'Загружено — установите и перезапустите приложение.'
                : (status.downloading
                    ? `Загрузка… ${Math.round((status.progress || 0) * 100)}%`
                    : 'Доступна новая версия приложения.');
            const cta = status.readyToInstall ? 'Установить и перезапустить' : 'Скачать';
            update = `
            <button class="hub-update" type="button" data-hub-action="update">
                <span class="hub-update-dot" aria-hidden="true"></span>
                <span class="hub-update-text">
                    <strong>Доступно обновление v${this.esc(status.version)}</strong>
                    <span>${this.esc(detail)}</span>
                </span>
                <span class="hub-update-cta">${this.esc(cta)}</span>
            </button>`;
        }
        const editing = !!this._hubEditing;
        const cols = this.hubColumns(grid);
        this._hubCols = cols;
        const catalog = this.hubCatalog();
        const items = this.hubItems(cols, catalog);
        const rects = this.hubPack(items, cols);
        const event = this.hubEventTile();
        const eventRow = event ? `<div class="hub-bento hub-bento--event" style="--hb-cols:${this.esc(cols)}">${this.hubTileHTML(event)}</div>` : '';
        const tiles = items.map(([id], i) => this.hubTileHTML(catalog.get(id), { editing, rect: rects[i], mirrored: this.hubMirrored(rects[i], cols) })).join('');
        const bento = items.length
            ? `<div class="hub-bento hub-bento--main${editing ? ' is-editing' : ''}" style="--hb-cols:${this.esc(cols)}"${editing ? ' data-no-swipe' : ''}>${tiles}</div>`
            : '<p class="hub-empty">Плиток на панели не осталось.</p>';
        this.patchHubGrid(grid, `${update}${this.hubToolsHTML(editing)}${eventRow}${bento}${editing ? this.hubGalleryHTML(items, catalog) : ''}`, editing);
        this.applyHubBackgrounds(grid, catalog);
        this.scheduleHubClock(items);
    }

    /**
     * Меняется обычно одна подпись (баланс, «Нарушений нет», минута на часах). Замена всей разметки пересоздавала
     * слои каждой плитки, и на въезде Хаба все они рисовались заново (2026-12-22) — поэтому переносится только
     * разница. Другой набор плиток и правка (у неё своя анимация по старым узлам) — целиком, как раньше.
     */
    patchHubGrid(grid, html, editing) {
        const prev = this._htmlSigCache?.get(grid);
        const whole = editing || this._hubDrawnEditing;
        this._hubDrawnEditing = editing;
        // Слои плиток нужны правке и выходу из неё; потом снять — въезду Хаба они мешают (style.css: .is-lifted).
        if (editing) grid.classList?.add('is-lifted');
        else if (whole) this.whenMobileQuiet?.(() => { if (!this._hubDrawnEditing) grid.classList?.remove('is-lifted'); }, { quiet: 1200, limit: 60000 });
        if (!whole && prev && prev !== html && grid.childElementCount > 0) {
            const parse = (markup) => {
                const box = document.createElement('template');
                box.innerHTML = markup;
                return box.content;
            };
            const was = parse(prev);
            const now = parse(html);
            const ids = (root) => [...(root?.querySelectorAll?.('.hub-tile') || [])].map((el) => el.getAttribute('data-hub-id')).join();
            const same = was?.childNodes?.length === now?.childNodes?.length && was?.childNodes?.length === grid.childNodes?.length
                && ids(was) === ids(now) && ids(was) === ids(grid);
            if (same && was.childNodes.length) {
                this.morphListChildren(grid, [...was.childNodes], [...now.childNodes], [...grid.childNodes]);
                this._htmlSigCache.set(grid, html);
                return;
            }
        }
        this.setHTMLIfChanged(grid, html);
    }

    /**
     * Пришли данные для плиток. Открытый Хаб обновляется сразу; спрятанный на телефоне — в тишине, чтобы при
     * открытии рисовать было нечего.
     */
    hubDataChanged() {
        if (this.isHubViewActive()) { this.renderHub(); return; }
        if (this._hubStale || !this.mobilePagerLive?.() || !this.mobilePagerState().screensWarm) return;
        this._hubStale = true;
        this.whenMobileQuiet(() => {
            this._hubStale = false;
            if (!this.isHubViewActive()) this.renderHub();
        });
    }

    hubColumns(grid = document.getElementById('hubGrid')) {
        const width = this.hubGridWidth(grid);
        // Хаб занимает всю ширину панели: на широком окне прибавляются колонки, а не растут плитки.
        return width >= 1180 ? 6 : (width >= 960 ? 5 : (width >= 760 ? 4 : (width >= 480 ? 3 : 2)));
    }

    /**
     * Ширина сетки — из ResizeObserver: чтение clientWidth на входе в Хаб заставляло браузер посчитать раскладку
     * посреди перехода, а сразу за ней — ещё одну, уже с новой разметкой. Скрытая сетка (0) меряется сама.
     */
    hubGridWidth(grid) {
        if (!grid) return 0;
        if (typeof ResizeObserver === 'function' && this._hubGridObserved !== grid) {
            this._hubGridObserver?.disconnect();
            this._hubGridObserved = grid;
            grid.__hubWidth = 0;
            this._hubGridObserver = new ResizeObserver(() => { grid.__hubWidth = grid.clientWidth; });
            this._hubGridObserver.observe(grid);
        }
        return grid.__hubWidth || grid.clientWidth || 0;
    }

    hubToolsHTML(editing) {
        if (!editing) {
            return '<div class="hub-tools"><button class="hub-tool" type="button" data-hub-edit="start">Изменить</button></div>';
        }
        return `<div class="hub-tools">
                <span class="hub-tools-note">Тяните плитки, размер — за уголок</span>
                <button class="hub-tool" type="button" data-hub-edit="reset">Сбросить</button>
                <button class="hub-tool is-primary" type="button" data-hub-edit="done">Готово</button>
            </div>`;
    }

    /** Всё, чего сейчас нет на панели: убранное и необязательные виджеты. */
    hubGalleryHTML(items, catalog) {
        const shown = new Set(items.map(([id]) => id));
        const chips = [...catalog.values()].filter(tile => !shown.has(tile.id)).map(tile => `
            <button class="hub-add" type="button" data-hub-add="${this.esc(tile.id)}">
                <span class="hub-add-art" aria-hidden="true">${tile.iconHtml || `<span class="hub-tile-art" data-icon="${this.esc(tile.icon || 'star')}"></span>`}</span>
                <span>${this.esc(tile.gallery || tile.title)}</span>
            </button>`).join('');
        return `<section class="hub-gallery" aria-label="Добавить виджет">
                <h3>Добавить виджет</h3>
                ${chips ? `<div class="hub-gallery-list">${chips}</div>` : '<p class="hub-empty">Все виджеты уже на панели.</p>'}
            </section>`;
    }

    /** id → плитка: всё, что вообще можно поставить на панель. */
    hubCatalog() {
        const catalog = new Map();
        const sections = this.hubSectionTiles().map(tile => ({ ...tile, id: tile.key }));
        for (const tile of [...sections, ...this.hubExtraTiles(), ...this.hubAddonTiles(), ...this.hubOptionalTiles()]) {
            catalog.set(tile.id, tile);
        }
        return catalog;
    }

    hubAddonTiles() {
        // Пакет события ставится сам и живёт на плитке события, своей не заводит.
        const list = this.addonsAvailable?.() && !this._addonsError ? (this._addonsList || []).filter(meta => !meta.eventPack) : [];
        return list.map((meta) => {
            const running = !!this.addonInstances().has(meta.id);
            return {
                id: `a:${meta.id}`,
                key: 'addon',
                title: meta.manifest.name,
                note: meta.manifest.description || 'Мини-приложение',
                live: running ? 'Работает' : '',
                running,
                busy: !!this._addonLaunching?.has(meta.id),
                iconHtml: this.addonIconHtml(meta),
                bgUrl: meta.backgroundDataUrl ? this.addonBackgroundUrl(meta) : '',
                target: { addon: meta.id },
            };
        });
    }

    /** Виджеты, которых нет на панели, пока человек сам их не добавит. */
    hubOptionalTiles() {
        const me = this.S.session?.token ? this.myName() : '';
        const now = new Date();
        const unread = (this.hubSegmentUnreadCount?.('dm') || 0) + (this.hubSegmentUnreadCount?.('servers') || 0);
        const tiles = [{
            id: 'clock',
            key: 'clock',
            optional: true,
            title: 'Часы',
            icon: 'clock',
            value: now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }),
            live: now.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' }),
        }];
        if (!me) return tiles;
        tiles.push({
            id: 'chats',
            key: 'chats',
            optional: true,
            title: 'Чаты',
            icon: 'chats',
            value: unread ? String(unread) : '',
            live: unread ? this.ruPlural(unread, 'непрочитанное', 'непрочитанных', 'непрочитанных') : 'Всё прочитано',
            note: 'Личные сообщения и серверы',
            target: { segment: 'dm' },
        }, {
            id: 'profile',
            key: 'profile',
            optional: true,
            title: me,
            gallery: 'Мой профиль',
            note: 'Профиль и настройки',
            iconHtml: `<span class="hub-tile-avatar">${this.renderAvatarHTML(me, 'avatar-img', me)}</span>`,
            target: ZALI_HUB_TARGETS.settings,
        });
        return tiles;
    }

    /** Часы на панели переводятся сами, пока хаб на виду. */
    scheduleHubClock(items) {
        clearTimeout(this._hubClockTimer);
        this._hubClockTimer = 0;
        if (!items.some(([id]) => id === 'clock') || !this.isHubViewActive()) return;
        this._hubClockTimer = setTimeout(() => this.renderHub(), 60000 - (Date.now() % 60000) + 50);
    }

    // ---- Раскладка ----

    hubLayoutOwner() {
        return this.S.session?.token ? this.myName() : '';
    }

    readHubLayouts() {
        try {
            const all = JSON.parse(localStorage.getItem(ZALI_HUB_LAYOUT_KEY) || '{}');
            return all && typeof all === 'object' ? all : {};
        } catch (e) {
            return {};
        }
    }

    /** Своя раскладка этого аккаунта на этом устройстве или null. */
    hubSavedLayout() {
        const saved = this.readHubLayouts()[this.hubLayoutOwner()];
        if (!Array.isArray(saved?.items)) return null;
        return {
            items: saved.items.filter(item => Array.isArray(item) && typeof item[0] === 'string' && ZALI_HUB_SIZES[item[1]]),
            removed: Array.isArray(saved.removed) ? saved.removed.filter(id => typeof id === 'string') : [],
        };
    }

    writeHubLayout(layout) {
        try {
            const all = this.readHubLayouts();
            if (layout) all[this.hubLayoutOwner()] = layout;
            else delete all[this.hubLayoutOwner()];
            localStorage.setItem(ZALI_HUB_LAYOUT_KEY, JSON.stringify(all));
        } catch (e) {
            this.trace(`writeHubLayout error=${e}`);
        }
    }

    /** [[id, размер]] по порядку. Новые плитки (свежий аддон) встают в конец. */
    hubItems(cols, catalog = this.hubCatalog()) {
        const layout = (this._hubEditing && this._hubDraft) || this.hubSavedLayout();
        const base = layout ? layout.items : (ZALI_HUB_DEFAULTS[cols] || ZALI_HUB_DEFAULTS[4]);
        const removed = new Set(layout?.removed || []);
        const items = base.filter(([id]) => catalog.has(id)).map(([id, size]) => [id, size]);
        const have = new Set(items.map(([id]) => id));
        for (const tile of catalog.values()) {
            if (!tile.optional && !have.has(tile.id) && !removed.has(tile.id)) items.push([tile.id, 's']);
        }
        return items;
    }

    /**
     * Раскладка без дыр и без урезания размеров: [{r, c, w, h}] в порядке items.
     * Если по порядку человека получается «вертушка» (пустую клетку не может
     * закрыть ни один сосед), одна плитка переставляется ближайшим возможным
     * ходом; до уменьшения размера доходит, только когда не помогло и это.
     */
    hubPack(items, cols) {
        const first = this.hubTryPack(items, cols);
        if (!first.holes) return first.rects;
        for (let step = 1; step < items.length; step += 1) {
            for (let from = items.length - 1; from >= 0; from -= 1) {
                for (const to of [from + step, from - step]) {
                    if (to < 0 || to >= items.length) continue;
                    const order = items.map((_, i) => i);
                    order.splice(to, 0, order.splice(from, 1)[0]);
                    const tried = this.hubTryPack(order.map(i => items[i]), cols);
                    if (tried.holes) continue;
                    const rects = [];
                    order.forEach((original, i) => { rects[original] = tried.rects[i]; });
                    return rects;
                }
            }
        }
        const big = items.reduce((best, [, size], i) => (size !== 's' ? i : best), -1);
        if (big < 0) return first.rects;
        return this.hubPack(items.map((item, i) => (i === big ? [item[0], 's'] : item)), cols);
    }

    /**
     * Ставит плитки по порядку в первое свободное место, затем закрывает дыры:
     * соседняя плитка растягивается на пустую полосу. Итог — ровный прямоугольник
     * (docs/UI_GUIDELINES.md); holes — сколько клеток закрыть не удалось.
     */
    hubTryPack(items, cols) {
        const cells = [];
        const at = (r, c) => cells[r]?.[c];
        const free = (r, c, w, h) => {
            if (r < 0 || c < 0 || c + w > cols) return false;
            for (let y = r; y < r + h; y += 1) {
                for (let x = c; x < c + w; x += 1) if (at(y, x) !== undefined) return false;
            }
            return true;
        };
        const mark = (i, r, c, w, h) => {
            for (let y = r; y < r + h; y += 1) {
                if (!cells[y]) cells[y] = [];
                for (let x = c; x < c + w; x += 1) cells[y][x] = i;
            }
        };
        const rects = items.map(([, size], i) => {
            const [width, h] = ZALI_HUB_SIZES[size] || ZALI_HUB_SIZES.s;
            const w = Math.min(width, cols);
            for (let r = 0; ; r += 1) {
                for (let c = 0; c + w <= cols; c += 1) {
                    if (!free(r, c, w, h)) continue;
                    mark(i, r, c, w, h);
                    return { r, c, w, h };
                }
            }
        });
        // Растянуть соседа на пустую клетку можно, только если вся новая полоса пуста.
        const fill = (r, c) => {
            const sides = [
                [at(r, c - 1), a => a.c + a.w === c && free(a.r, c, 1, a.h) && { r: a.r, c, w: 1, h: a.h }],
                [at(r - 1, c), a => a.r + a.h === r && free(r, a.c, a.w, 1) && { r, c: a.c, w: a.w, h: 1 }],
                [at(r, c + 1), a => a.c === c + 1 && free(a.r, c, 1, a.h) && { r: a.r, c, w: 1, h: a.h }],
                [at(r + 1, c), a => a.r === r + 1 && free(r, a.c, a.w, 1) && { r, c: a.c, w: a.w, h: 1 }],
            ];
            for (const [i, strip] of sides) {
                const a = i === undefined ? null : rects[i];
                const add = a && strip(a);
                if (!add) continue;
                mark(i, add.r, add.c, add.w, add.h);
                const right = Math.max(a.c + a.w, add.c + add.w);
                const bottom = Math.max(a.r + a.h, add.r + add.h);
                a.r = Math.min(a.r, add.r);
                a.c = Math.min(a.c, add.c);
                a.w = right - a.c;
                a.h = bottom - a.r;
                return true;
            }
            return false;
        };
        let holes = 0;
        for (let changed = true; changed;) {
            changed = false;
            holes = 0;
            for (let r = 0; r < cells.length; r += 1) {
                for (let c = 0; c < cols; c += 1) {
                    if (at(r, c) !== undefined) continue;
                    if (fill(r, c)) changed = true;
                    else holes += 1;
                }
            }
        }
        return { rects, holes };
    }

    // ---- Анимации правки ----

    /** Перерисовка с движением: запомнить, где что стояло, изменить, доехать. */
    hubTransition(change, skip = '') {
        const before = this.hubCanAnimate() ? this.hubSnapshot() : null;
        change();
        if (before) this.hubAnimate(before, skip);
    }

    hubCanAnimate() {
        return !document.hidden && !this.motionReduced?.() && typeof document.getElementById('hubGrid')?.animate === 'function';
    }

    /** Положения плиток (от края сетки), значков (от своей плитки) и кнопок галереи (от галереи). */
    hubSnapshot() {
        const grid = document.getElementById('hubGrid');
        if (!grid) return null;
        const rel = (el, base) => {
            const r = el.getBoundingClientRect();
            return { left: r.left - base.left, top: r.top - base.top, width: r.width, height: r.height };
        };
        const origin = grid.getBoundingClientRect();
        const tiles = new Map();
        for (const el of grid.querySelectorAll('.hub-tile[data-hub-id]')) {
            const art = el.querySelector('.hub-tile-art, .hub-tile-pic, .hub-addon-icon, .hub-tile-avatar');
            const text = el.querySelector('.hub-tile-text');
            const base = el.getBoundingClientRect();
            tiles.set(el.getAttribute('data-hub-id'), {
                el, box: rel(el, origin), art, text,
                artBox: art ? rel(art, base) : null,
                textBox: text ? rel(text, base) : null,
            });
        }
        const gallery = grid.querySelector('.hub-gallery');
        const chips = new Map();
        if (gallery) {
            const base = gallery.getBoundingClientRect();
            for (const el of gallery.querySelectorAll('[data-hub-add]')) chips.set(el.getAttribute('data-hub-add'), { el, box: rel(el, base) });
        }
        return { tiles, chips, gallery: gallery ? { el: gallery, box: rel(gallery, origin) } : null };
    }

    hubAnimate(before, skip = '') {
        const grid = document.getElementById('hubGrid');
        if (!grid) return;
        // Незавершённое движение снимаем: «откуда» уже замерено вместе с ним.
        for (const el of grid.querySelectorAll('.hub-tile[data-hub-id], .hub-tile[data-hub-id] *, .hub-gallery, [data-hub-add]')) {
            el.getAnimations?.().forEach(animation => animation.cancel());
        }
        const after = this.hubSnapshot();
        const bento = grid.querySelector('.hub-bento--main') || grid;
        const host = bento.getBoundingClientRect();
        const origin = grid.getBoundingClientRect();
        const modeChanged = !!before.gallery !== !!after.gallery;
        const moved = (a, b) => Math.abs(a.left - b.left) > 0.5 || Math.abs(a.top - b.top) > 0.5;
        const resized = (a, b) => Math.abs(a.width - b.width) > 0.5 || Math.abs(a.height - b.height) > 0.5;

        for (const [id, now] of after.tiles) {
            if (id === skip) continue;
            const old = before.tiles.get(id);
            if (!old) {
                now.el.animate([{ transform: 'scale(.4)', opacity: 0 }, { transform: 'none', opacity: 1 }], ZALI_HUB_ENTER);
                continue;
            }
            const stretched = resized(old.box, now.box);
            if (stretched) this.hubStretch(now, old);
            else if (moved(old.box, now.box)) {
                now.el.animate([{ transform: `translate(${old.box.left - now.box.left}px, ${old.box.top - now.box.top}px)` }, { transform: 'translate(0px, 0px)' }], ZALI_HUB_MOVE);
            }
            // Вход и выход из правки меняют компоновку внутри плитки, смена размера — тоже:
            // значок и подпись переезжают, а не прыгают.
            if ((modeChanged || stretched) && old.artBox && now.art) this.hubGlideArt(now.art, old.artBox, now.artBox);
            if (stretched && old.textBox?.width && now.textBox?.width) {
                const dx = (old.textBox.left + old.textBox.width / 2) - (now.textBox.left + now.textBox.width / 2);
                const dy = old.textBox.top - now.textBox.top;
                now.text.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0px, 0px)' }], ZALI_HUB_MOVE);
            }
        }
        for (const [id, old] of before.tiles) {
            if (after.tiles.has(id)) continue;
            // Убранная плитка сжимается там, где стояла, пока соседи занимают место.
            this.hubGhost(old.el, { ...old.box, left: old.box.left + origin.left - host.left, top: old.box.top + origin.top - host.top }, bento);
        }

        if (after.gallery && before.gallery) {
            const dy = before.gallery.box.top - after.gallery.box.top;
            if (Math.abs(dy) > 0.5) after.gallery.el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0px)' }], ZALI_HUB_MOVE);
            for (const [id, now] of after.chips) {
                const old = before.chips.get(id);
                if (!old) now.el.animate([{ transform: 'scale(.5)', opacity: 0 }, { transform: 'none', opacity: 1 }], ZALI_HUB_ENTER);
                else if (moved(old.box, now.box)) {
                    now.el.animate([{ transform: `translate(${old.box.left - now.box.left}px, ${old.box.top - now.box.top}px)` }, { transform: 'translate(0px, 0px)' }], ZALI_HUB_MOVE);
                }
            }
            for (const [id, old] of before.chips) {
                if (after.chips.has(id)) continue;
                const box = before.gallery.box;
                this.hubGhost(old.el, { ...old.box, left: old.box.left + box.left, top: old.box.top + box.top }, grid);
            }
        } else if (after.gallery) {
            after.gallery.el.animate([{ transform: 'translateY(18px)', opacity: 0 }, { transform: 'none', opacity: 1 }], ZALI_HUB_ENTER);
        } else if (before.gallery) {
            this.hubGhost(before.gallery.el, before.gallery.box, grid);
        }

        if (!modeChanged) return;
        const appear = [{ opacity: 0, transform: 'scale(.5)' }, { opacity: 1, transform: 'none' }];
        grid.querySelectorAll('.hub-edit-remove, .hub-edit-grip, .hub-edit-resize').forEach(el => el.animate(appear, ZALI_HUB_ENTER));
        grid.querySelectorAll('.hub-tools, .hub-tile[data-hub-id] :is(.hub-tile-text, .hub-tile-value)')
            .forEach(el => el.animate([{ opacity: 0 }, { opacity: getComputedStyle(el).opacity }], ZALI_HUB_MOVE));
    }

    /**
     * Смена размера плитки без раскладки: место в сетке она занимает сразу, а едет transform
     * с масштабом от старого размера. Содержимое идёт встречным масштабом и остаётся
     * неискажённым — плитка для него только окно. Ширина и высота в ключевых кадрах
     * пересчитывали раскладку плитки (это контейнер запросов) и перерисовывали маску значка
     * на каждом кадре. Встречный масштаб — обратная величина, кривой его не задать, поэтому
     * обе анимации идут по одним и тем же посчитанным точкам.
     */
    hubStretch(now, old) {
        const sx = old.box.width / now.box.width;
        const sy = old.box.height / now.box.height;
        const dx = old.box.left - now.box.left;
        const dy = old.box.top - now.box.top;
        const shell = [];
        const inner = [];
        for (let i = 0; i <= ZALI_HUB_RESIZE_STEPS; i += 1) {
            const left = 1 - zaliHubMoveEase(i / ZALI_HUB_RESIZE_STEPS);
            const kx = 1 + (sx - 1) * left;
            const ky = 1 + (sy - 1) * left;
            shell.push({ transform: `translate(${dx * left}px, ${dy * left}px) scale(${kx}, ${ky})` });
            inner.push(`scale(${1 / kx}, ${1 / ky})`);
        }
        const timing = { duration: ZALI_HUB_MOVE.duration, easing: 'linear' };
        // Точка отсчёта — стилем, а не в кадрах: transform-origin в кадрах снял бы анимацию
        // с композитора.
        const play = (el, frames, origin) => {
            const anim = el.animate(frames, timing);
            el.style.transformOrigin = origin;
            el.__hubStretch = anim;
            const release = () => {
                if (el.__hubStretch !== anim) return;
                el.__hubStretch = null;
                el.style.transformOrigin = '';
            };
            anim.onfinish = release;
            anim.oncancel = release;
        };
        play(now.el, shell, '0 0');
        for (const child of now.el.children) {
            // Кнопки правки держатся за свой угол плитки, содержимое — за левый верхний.
            const origin = child.classList.contains('hub-tile-in') ? '0 0'
                : `${child.offsetLeft > now.box.width / 2 ? '100%' : '0'} ${child.offsetTop > now.box.height / 2 ? '100%' : '0'}`;
            play(child, inner.map(transform => ({ transform })), origin);
        }
    }

    /** Значок едет из старого места в новое масштабом: он вписан в свою рамку, поэтому масштаб один. */
    hubGlideArt(art, from, to) {
        const side = (box) => Math.min(box.width, box.height);
        if (!side(from) || !side(to)) return;
        const dx = (from.left + from.width / 2) - (to.left + to.width / 2);
        const dy = (from.top + from.height / 2) - (to.top + to.height / 2);
        const own = getComputedStyle(art).transform;
        const rest = own === 'none' ? '' : ` ${own}`;
        // Собственный сдвиг значка (translate(-50%, -50%) у картинок аддонов) остаётся последним:
        // масштаб — вокруг его настоящей середины, а не вокруг рамки до сдвига.
        const m = own === 'none' ? { e: 0, f: 0 } : new DOMMatrix(own);
        const k = side(from) / side(to);
        const frame = (x, y, s) => ({ transform: `translate(${x + m.e}px, ${y + m.f}px) scale(${s}) translate(${-m.e}px, ${-m.f}px)${rest}` });
        art.animate([frame(dx, dy, k), frame(0, 0, 1)], ZALI_HUB_MOVE);
    }

    /** Копия ушедшего элемента доигрывает исчезновение поверх новой разметки. */
    hubGhost(el, box, host) {
        for (const name of ['data-hub-id', 'data-hub-add', 'tabindex']) el.removeAttribute(name);
        el.classList.add('hub-ghost');
        el.setAttribute('aria-hidden', 'true');
        el.inert = true;
        el.getAnimations?.().forEach(animation => animation.cancel());
        Object.assign(el.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`, transform: '' });
        host.appendChild(el);
        const gone = el.animate([{ transform: 'none', opacity: 1 }, { transform: 'scale(.4)', opacity: 0 }], ZALI_HUB_EXIT);
        const drop = () => el.remove();
        gone.onfinish = drop;
        setTimeout(drop, ZALI_HUB_EXIT.duration + 200); // в скрытом окне onfinish не приходит
    }

    // ---- Правка панели ----

    startHubEditing() {
        const catalog = this.hubCatalog();
        this._hubDraft = {
            items: this.hubItems(this.hubColumns(), catalog),
            removed: this.hubSavedLayout()?.removed || [],
        };
        this._hubEditing = true;
        this.hubTransition(() => this.renderHub());
    }

    stopHubEditing() {
        this._hubEditing = false;
        this._hubDraft = null;
        this._hubDrag = null;
        this._hubResize = null;
    }

    /** Изменения сохраняются сразу: «Готово» только закрывает правку. */
    saveHubDraft() {
        const draft = this._hubDraft;
        if (!draft) return;
        const catalog = this.hubCatalog();
        // Аддон, которого сейчас не видно (не догрузился), своё место не теряет.
        const away = (this.hubSavedLayout()?.items || []).filter(([id]) => !catalog.has(id) && !draft.removed.includes(id));
        this.writeHubLayout({ items: [...draft.items, ...away], removed: draft.removed });
    }

    /** Свести черновик с тем, что на экране (новые плитки, отсеянные id). */
    syncHubDraft() {
        if (this._hubDraft) this._hubDraft.items = this.hubItems(this.hubColumns());
    }

    editHubItem(id, change) {
        if (!this._hubEditing || !this._hubDraft) return;
        this.syncHubDraft();
        change(this._hubDraft, this._hubDraft.items.findIndex(item => item[0] === id));
        this.saveHubDraft();
        this.hubTransition(() => this.renderHub());
    }

    moveHubItem(id, targetId) {
        this.syncHubDraft();
        const items = this._hubDraft?.items;
        if (!items) return;
        const from = items.findIndex(item => item[0] === id);
        const to = items.findIndex(item => item[0] === targetId);
        if (from < 0 || to < 0 || from === to) return;
        const [item] = items.splice(from, 1);
        items.splice(to, 0, item);
    }

    /** Переставить уже нарисованные плитки, не пересоздавая их (во время переноса). */
    placeHubTiles() {
        const bento = document.querySelector('#hubGrid .hub-bento--main');
        if (!bento) return;
        const items = this.hubItems(this._hubCols);
        const rects = this.hubPack(items, this._hubCols);
        const byId = new Map([...bento.children].map(el => [el.getAttribute('data-hub-id'), el]));
        items.forEach(([id], i) => {
            const el = byId.get(id);
            if (!el) return;
            el.style.gridColumn = `${rects[i].c + 1} / span ${rects[i].w}`;
            el.style.gridRow = `${rects[i].r + 1} / span ${rects[i].h}`;
            if (el !== this._hubResize?.tile) el.classList.toggle('is-mirrored', this.hubMirrored(rects[i], this._hubCols));
        });
    }

    /** Плитка у правого края: тянуть вправо некуда, уголок слева снизу. */
    hubMirrored(rect, cols) {
        return rect.c > 0 && rect.c + rect.w === cols;
    }

    bindHubEditing() {
        const grid = document.getElementById('hubGrid');
        if (!grid) return;
        grid.addEventListener('click', (e) => this.onHubTileClick(e));
        grid.addEventListener('pointerdown', (e) => this.onHubDragStart(e));
        grid.addEventListener('pointermove', (e) => this.onHubDragMove(e));
        grid.addEventListener('pointerup', (e) => this.onHubDragEnd(e));
        grid.addEventListener('pointercancel', (e) => this.onHubDragEnd(e));
        grid.addEventListener('keydown', (e) => this.onHubEditKey(e));
        if (typeof ResizeObserver === 'function') {
            // Другое число колонок (поворот, ширина окна, хаб открылся) — раскладка заново.
            new ResizeObserver(() => {
                grid.__hubWidth = grid.clientWidth; // наблюдатели срабатывают по очереди — брать свежую
                if (this._hubCols && grid.clientWidth && this.hubColumns(grid) !== this._hubCols) this.renderHub();
            }).observe(grid);
        }
    }

    onHubDragStart(e) {
        if (!this._hubEditing || this._hubDrag || this._hubResize || e.button !== 0) return;
        const tile = e.target.closest('.hub-tile[data-hub-id]');
        if (!tile || e.target.closest('button')) return;
        if (e.target.closest('[data-hub-resize]')) {
            this.startHubResize(e, tile);
            return;
        }
        // Пальцем — только за ручку: остальная площадь прокручивает страницу.
        if (e.pointerType === 'touch' && !e.target.closest('.hub-edit-grip')) return;
        const rect = tile.getBoundingClientRect();
        this._hubDrag = {
            pointer: e.pointerId,
            id: tile.getAttribute('data-hub-id'),
            tile,
            x: e.clientX,
            y: e.clientY,
            grabX: e.clientX - rect.left,
            grabY: e.clientY - rect.top,
            moved: false,
            over: '',
            at: 0,
        };
        e.preventDefault();
    }

    onHubDragMove(e) {
        if (this._hubResize) {
            this.onHubResizeMove(e);
            return;
        }
        const drag = this._hubDrag;
        if (!drag || e.pointerId !== drag.pointer) return;
        if (!drag.moved) {
            if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
            drag.moved = true;
            drag.tile.classList.add('is-dragging');
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* указатель уже отпущен */ }
        }
        e.preventDefault();
        this.hubAutoScroll(e);
        // Пауза между перестановками: сетка успевает переехать, плитки не мечутся.
        if (Date.now() - drag.at > 180) this.hubDragTo(drag, e);
        const bento = drag.tile.parentElement;
        const box = bento.getBoundingClientRect();
        drag.tile.style.transform = `translate(${e.clientX - box.left - drag.grabX - drag.tile.offsetLeft}px, ${e.clientY - box.top - drag.grabY - drag.tile.offsetTop}px)`;
    }

    /** Указатель над чужой плиткой (не по самому краю) — перетаскиваемая встаёт на её место. */
    hubDragTo(drag, e) {
        const bento = drag.tile.parentElement;
        const box = bento.getBoundingClientRect();
        const px = e.clientX - box.left;
        const py = e.clientY - box.top;
        const hit = [...bento.children].find(other => other !== drag.tile && other.hasAttribute('data-hub-id')
            && px > other.offsetLeft + other.offsetWidth * 0.15 && px < other.offsetLeft + other.offsetWidth * 0.85
            && py > other.offsetTop + other.offsetHeight * 0.15 && py < other.offsetTop + other.offsetHeight * 0.85);
        const over = hit?.getAttribute('data-hub-id') || '';
        if (over && over !== drag.over) {
            this.moveHubItem(drag.id, over);
            this.hubTransition(() => this.placeHubTiles(), drag.id);
            drag.at = Date.now();
        }
        drag.over = over;
    }

    onHubDragEnd(e) {
        if (this._hubResize) {
            this.onHubResizeEnd(e);
            return;
        }
        const drag = this._hubDrag;
        if (!drag || e.pointerId !== drag.pointer) return;
        this._hubDrag = null;
        if (!drag.moved) return;
        // Быстрый бросок мог уложиться в паузу между перестановками.
        if (e.type === 'pointerup') this.hubDragTo(drag, e);
        // Брошенная плитка доезжает на место оттуда, где её отпустили.
        this.hubTransition(() => {
            drag.tile.classList.remove('is-dragging');
            drag.tile.style.transform = '';
            this.saveHubDraft();
            this.renderHub();
        });
    }

    /** Тащат у края экрана — страница сама подвигается. */
    hubAutoScroll(e, dy = 0) {
        const view = document.querySelector('#viewHub .hub-view');
        const edge = view?.getBoundingClientRect();
        if (!edge) return;
        if (e.clientY < edge.top + 60 && dy <= 0) view.scrollTop -= 12;
        else if (e.clientY > edge.bottom - 110 && dy >= 0) view.scrollTop += 12;
    }

    // ---- Размер за уголок ----

    /** Где плитка стоит сейчас: угол, который остаётся на месте при смене размера. */
    hubAnchor(items, id, cols) {
        const rect = this.hubPack(items, cols)[items.findIndex(item => item[0] === id)];
        const mirror = this.hubMirrored(rect, cols);
        return { r: rect.r, edge: mirror ? rect.c + rect.w : rect.c, mirror, wide: rect.w > 1, tall: rect.h > 1 };
    }

    /**
     * Новый размер на прежнем месте: пробуем плитку на всех позициях в порядке и
     * берём ту, где она остаётся ближе всего к своему углу, двигаясь по очереди
     * как можно меньше.
     */
    hubResizedItems(base, id, size, cols, anchor) {
        const from = base.findIndex(item => item[0] === id);
        if (from < 0) return base;
        const rest = base.filter((_, i) => i !== from);
        let best = null;
        for (let i = 0; i <= rest.length; i += 1) {
            const items = [...rest.slice(0, i), [id, size], ...rest.slice(i)];
            const rect = this.hubPack(items, cols)[i];
            const miss = Math.abs(rect.r - anchor.r) * cols + Math.abs((anchor.mirror ? rect.c + rect.w : rect.c) - anchor.edge);
            const score = miss * 100 + Math.abs(i - from);
            if (!best || score < best.score) best = { items, score };
        }
        return best.items;
    }

    startHubResize(e, tile) {
        this.syncHubDraft();
        const bento = tile.parentElement;
        const box = bento.getBoundingClientRect();
        const gap = parseFloat(getComputedStyle(bento).columnGap) || 0;
        const id = tile.getAttribute('data-hub-id');
        const base = this._hubDraft.items.map(item => [...item]);
        const anchor = this.hubAnchor(base, id, this._hubCols);
        this._hubResize = {
            pointer: e.pointerId,
            id,
            tile,
            base,
            anchor,
            x: e.clientX - box.left,
            y: e.clientY - box.top,
            width: tile.offsetWidth,
            height: tile.offsetHeight,
            gap,
            cell: (bento.clientWidth - gap * (this._hubCols - 1)) / this._hubCols,
            wide: anchor.wide,
            tall: anchor.tall,
            moved: false,
        };
        try { document.getElementById('hubGrid').setPointerCapture(e.pointerId); } catch (err) { /* указатель уже отпущен */ }
        e.preventDefault();
    }

    /**
     * Плитка не тянется за пальцем: у неё есть только готовые размеры, и пройдя
     * порог, она целиком перетекает в следующий (соседи расступаются вместе с ней).
     */
    onHubResizeMove(e) {
        const drag = this._hubResize;
        if (e.pointerId !== drag.pointer) return;
        e.preventDefault();
        const box = drag.tile.parentElement.getBoundingClientRect();
        const dx = (e.clientX - box.left - drag.x) * (drag.anchor.mirror ? -1 : 1);
        const dy = e.clientY - box.top - drag.y;
        if (!drag.moved) {
            if (Math.hypot(dx, dy) < 6) return;
            drag.moved = true;
            drag.tile.classList.add('is-resizing');
        }
        this.hubAutoScroll(e, dy);
        const { wide, tall } = this.hubShapeFor(drag.width + dx, drag.height + dy, drag);
        if (wide === drag.wide && tall === drag.tall) return;
        drag.wide = wide;
        drag.tall = tall;
        // Вернулись к исходной форме — возвращается и исходный порядок.
        this._hubDraft.items = wide === drag.anchor.wide && tall === drag.anchor.tall
            ? drag.base.map(item => [...item])
            : this.hubResizedItems(drag.base, drag.id, this.hubSizeName(wide, tall), this._hubCols, drag.anchor);
        this.hubTransition(() => this.placeHubTiles());
    }

    /**
     * Какая форма ближе к тому, куда увели угол: каждая сторона переключается,
     * когда угол прошёл примерно полъячейки. Сжаться чуть труднее, чем удержаться
     * растянутой, чтобы на границе плитка не дрожала.
     */
    hubShapeFor(width, height, { cell, gap, wide, tall }) {
        const edge = on => cell + (cell + gap) * (on ? 0.4 : 0.5);
        return { wide: width > edge(wide), tall: height > edge(tall) };
    }

    hubSizeName(wide, tall) {
        return wide ? (tall ? 'b' : 'w') : (tall ? 't' : 's');
    }

    onHubResizeEnd(e) {
        const drag = this._hubResize;
        if (e.pointerId !== drag.pointer) return;
        this._hubResize = null;
        drag.tile.classList.remove('is-resizing');
        if (!drag.moved) return;
        this.saveHubDraft();
        this.hubTransition(() => {
            this.placeHubTiles();
            this.renderHub();
        });
    }

    /** С клавиатуры: стрелки двигают плитку, Shift+стрелки меняют размер, Delete убирает. */
    onHubEditKey(e) {
        if (!this._hubEditing || !e.target.matches?.('.hub-tile[data-hub-id]')) return;
        const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
        const id = e.target.getAttribute('data-hub-id');
        if (!step && e.key !== 'Delete') return;
        e.preventDefault();
        if (e.key === 'Delete') {
            this.removeHubItem(id);
            return;
        }
        this.editHubItem(id, (draft, i) => {
            if (i < 0) return;
            if (e.shiftKey) {
                const anchor = this.hubAnchor(draft.items, id, this._hubCols);
                // Вправо/влево — ширина, вниз/вверх — высота.
                const wide = e.key === 'ArrowRight' || (e.key !== 'ArrowLeft' && anchor.wide);
                const tall = e.key === 'ArrowDown' || (e.key !== 'ArrowUp' && anchor.tall);
                draft.items = this.hubResizedItems(draft.items, id, this.hubSizeName(wide, tall), this._hubCols, anchor);
                return;
            }
            const j = i + step;
            if (j < 0 || j >= draft.items.length) return;
            [draft.items[i], draft.items[j]] = [draft.items[j], draft.items[i]];
        });
        [...document.querySelectorAll('#hubGrid .hub-tile[data-hub-id]')]
            .find(el => el.getAttribute('data-hub-id') === id)?.focus();
    }

    removeHubItem(id) {
        const optional = this.hubCatalog().get(id)?.optional;
        this.editHubItem(id, (draft, i) => {
            if (i >= 0) draft.items.splice(i, 1);
            if (!optional && !draft.removed.includes(id)) draft.removed.push(id);
        });
    }

    onHubEditClick(event) {
        const tool = event.target.closest('[data-hub-edit]');
        if (tool) {
            const what = tool.getAttribute('data-hub-edit');
            if (what === 'start') {
                this.outsideInteraction(() => this.startHubEditing());
                return true;
            }
            if (what === 'reset') {
                this.writeHubLayout(null);
                this._hubDraft = null;
                this.hubTransition(() => {
                    const catalog = this.hubCatalog();
                    this._hubDraft = { items: this.hubItems(this.hubColumns(), catalog), removed: [] };
                    this.renderHub();
                });
                return true;
            }
            this.outsideInteraction(() => this.hubTransition(() => {
                this.stopHubEditing();
                this.renderHub();
            }));
            return true;
        }
        if (!this._hubEditing) return false;
        const id = event.target.closest('[data-hub-id]')?.getAttribute('data-hub-id');
        const add = event.target.closest('[data-hub-add]')?.getAttribute('data-hub-add');
        if (add) {
            this.editHubItem(add, (draft, i) => {
                draft.removed = draft.removed.filter(item => item !== add);
                if (i < 0) draft.items.push([add, 's']);
            });
        } else if (id && event.target.closest('[data-hub-remove]')) {
            this.removeHubItem(id);
        }
        // В режиме правки плитки никуда не ведут.
        return true;
    }

    /**
     * Разделы хаба вместе с живыми данными: `value` — крупная цифра, `live` —
     * строка состояния. Чего не знаем (гость, ответ ещё не пришёл, данные другого
     * аккаунта) — того на плитке нет. Подпись и картинку может заменить сервер.
     */
    hubSectionTiles() {
        const me = this.S.session?.token ? this.myName() : '';
        const ownsBalance = !!me && this.S.zaliCoinBalanceOwner === me;
        const held = ownsBalance ? Number(this.S.zaliCoinHeld) || 0 : 0;
        const standing = this.hubAccountStanding();
        const addons = this.addonsAvailable?.() ? (this._addonsList || []).length : 0;
        const overrides = this.hubRemote().overrides;
        return [
            { key: 'settings', title: 'Настройки', note: 'Профиль, тема, ключи и журнал событий', target: ZALI_HUB_TARGETS.settings },
            {
                key: 'support',
                title: 'Поддержка',
                live: standing.text,
                warn: standing.warn,
                note: 'Состояние аккаунта, нарушения и жалобы',
                target: ZALI_HUB_TARGETS.support,
            },
            { key: 'bug', title: 'Сообщить об ошибке', note: 'Опишите проблему и приложите скриншоты', target: ZALI_HUB_TARGETS.bug },
            {
                key: 'coins',
                title: 'ZaliCoin',
                value: ownsBalance ? this.hubCoinValue(this.S.zaliCoinBalance) : '',
                live: held > 0 ? `На удержании ${this.formatCoinAmount(held)}` : '',
                note: 'Баланс, переводы и карточки',
                target: ZALI_HUB_TARGETS.zalicoin,
            },
            {
                key: 'addons',
                title: 'Аддоны',
                live: addons ? `Установлено: ${addons}` : '',
                note: 'Мини-приложения, установка и подпись',
                target: ZALI_HUB_TARGETS.addons,
            },
        ].map((tile) => {
            const own = overrides[tile.key] || {};
            return {
                ...tile,
                title: own.title || tile.title,
                note: own.note || tile.note,
                icon: own.icon || tile.key,
                background: own.background || '',
            };
        });
    }

    /** Малая плитка узкая: миллионы пишутся коротко. */
    hubCoinValue(balance) {
        const n = Number(balance) || 0;
        if (n < 1000000) return `${this.formatCoinAmount(n)} ZC`;
        return `${(Math.floor(n / 100000) / 10).toLocaleString('ru-RU')} млн ZC`;
    }

    hubAccountStanding() {
        const st = this.supportState?.();
        const s = st?.standing;
        if (!s || !this.S.session?.token || st.owner !== this.myName()) return { text: '', warn: false };
        const level = String(s.level || 'ok');
        if (level === 'ok') return { text: 'Нарушений нет', warn: false };
        if (level === 'warnings') {
            const n = Number(s.counted) || 0;
            return { text: `${n} ${this.ruPlural(n, 'нарушение', 'нарушения', 'нарушений')}`, warn: true };
        }
        return { text: level === 'restricted' ? 'Действуют ограничения' : 'Аккаунт приостановлен', warn: true };
    }

    hubEventTile() {
        const event = this.hubRemote().event;
        if (!event || !(Date.parse(event.until) > Date.now())) return null;
        return {
            key: 'event',
            title: event.title,
            note: event.note,
            live: (event.pack && this.hubPackStatusText?.(event)) || this.hubWhenText(event.from),
            warn: !!event.pack && this._hubPack?.status === 'failed',
            icon: event.icon || 'star',
            background: event.background,
            // Пакет события главнее ссылки: нажали — открылось само событие.
            target: event.pack ? { action: 'event' } : this.hubRemoteTarget(event.action),
        };
    }

    hubExtraTiles() {
        return this.hubRemote().tiles
            .filter(tile => !tile.until || Date.parse(tile.until) > Date.now())
            .map(tile => ({
                id: `x:${tile.id}`,
                key: 'extra',
                title: tile.title,
                note: tile.note,
                icon: tile.icon || 'star',
                background: tile.background,
                target: this.hubRemoteTarget(tile.action),
            }));
    }

    hubRemoteTarget(action) {
        if (action?.addon) return { addon: action.addon };
        return ZALI_HUB_TARGETS[action?.section] || null;
    }

    /** «20 декабря, 18:00 · через 3 дня» — пересчитывается при каждой отрисовке. */
    hubWhenText(from) {
        const start = Date.parse(from || '');
        if (!Number.isFinite(start)) return '';
        const left = start - Date.now();
        if (left <= 0) return 'Идёт сейчас';
        const minutes = Math.ceil(left / 60000);
        const hours = Math.round(minutes / 60);
        const days = Math.round(hours / 24);
        let soon;
        if (minutes < 60) soon = `через ${minutes} мин`;
        else if (hours < 48) soon = `через ${hours} ч`;
        else soon = `через ${days} ${this.ruPlural(days, 'день', 'дня', 'дней')}`;
        return `${this.supportFormatDate(from, { time: true })} · ${soon}`;
    }

    /**
     * Плитка без действия — не кнопка: что выглядит нажимаемым, то нажимается.
     * В режиме правки любая плитка — блок с кнопками «убрать» и «размер».
     */
    hubTileHTML(tile, { editing = false, rect = null, mirrored = false } = {}) {
        const target = tile.target;
        const attr = editing ? ''
            : (target?.segment ? `data-hub-segment="${this.esc(target.segment)}"`
                : (target?.action ? `data-hub-action="${this.esc(target.action)}"`
                    : (target?.addon ? `data-addon-open="${this.esc(target.addon)}"` : '')));
        const tag = attr ? 'button' : 'div';
        const hint = editing && tile.id ? 'Стрелки — переставить, Shift и стрелки — размер, Delete — убрать' : '';
        const label = [tile.title, tile.value, tile.live, tile.note, hint].filter(Boolean).join('. ');
        const picture = tile.iconHtml || (ZALI_HUB_MEDIA_RE.test(tile.icon || '')
            ? `<img class="hub-tile-pic" src="${this.esc(this.hubMediaUrl(tile.icon))}" alt="">`
            : `<span class="hub-tile-art" data-icon="${this.esc(tile.icon || tile.key || 'star')}" aria-hidden="true"></span>`);
        const hasBg = !!tile.bgUrl || ZALI_HUB_MEDIA_RE.test(tile.background || '');
        const classes = ['hub-tile', `hub-tile--${tile.key}`, hasBg ? 'has-bg' : '', tile.value ? 'has-value' : '', editing && mirrored ? 'is-mirrored' : ''].filter(Boolean).join(' ');
        const place = rect ? ` style="grid-column:${this.esc(rect.c + 1)} / span ${this.esc(rect.w)};grid-row:${this.esc(rect.r + 1)} / span ${this.esc(rect.h)}"` : '';
        const id = tile.id ? ` data-hub-id="${this.esc(tile.id)}"` : '';
        const busy = tile.busy && !editing ? ' disabled aria-busy="true"' : '';
        const behaviour = attr ? ` type="button" ${attr}` : ` role="group"${editing && tile.id ? ' tabindex="0"' : ''}`;
        const controls = editing && tile.id ? `
                <button class="hub-edit-remove" type="button" data-hub-remove aria-label="Убрать «${this.esc(tile.title)}»"></button>
                <span class="hub-edit-grip" aria-hidden="true"></span>
                <span class="hub-edit-resize" data-hub-resize title="Потяните, чтобы изменить размер" aria-hidden="true"></span>` : '';
        return `
            <${tag} class="${this.esc(classes)}"${id}${behaviour} title="${this.esc(tile.title)}" aria-label="${this.esc(label)}"${busy}${place}>
                <span class="hub-tile-in">
                    ${picture}
                    ${tile.running ? '<span class="hub-tile-running" aria-hidden="true"></span>' : ''}
                    ${tile.value ? `<span class="hub-tile-value">${this.esc(tile.value)}</span>` : ''}
                    <span class="hub-tile-text">
                        <strong>${this.esc(tile.title)}</strong>
                        ${tile.live ? `<em${tile.warn ? ' class="is-warn"' : ''}>${this.esc(tile.live)}</em>` : ''}
                        ${tile.note ? `<span>${this.esc(tile.note)}</span>` : ''}
                    </span>
                </span>${controls}
            </${tag}>`;
    }

    hubMediaUrl(name) {
        return this.apiUrl(`/hub-media/${name}`);
    }

    /** Обложки ставятся после разметки: адрес картинки не идёт в HTML строкой. */
    applyHubBackgrounds(root, catalog) {
        const event = this.hubEventTile();
        for (const el of root.querySelectorAll('.hub-tile.has-bg')) {
            const tile = el.classList.contains('hub-tile--event') ? event : catalog.get(el.getAttribute('data-hub-id'));
            const url = tile?.bgUrl || (ZALI_HUB_MEDIA_RE.test(tile?.background || '') ? this.hubMediaUrl(tile.background) : '');
            if (url) el.style.setProperty('--tile-bg', `url("${url}")`);
        }
    }

    onHubTileClick(event) {
        if (this.onHubEditClick(event)) return;
        const addon = event.target.closest('[data-addon-open]');
        if (addon) {
            if (addon.disabled) return;
            const id = addon.getAttribute('data-addon-open') || '';
            // Плитка с сервера может звать аддон, которого тут нет, — тогда в магазин.
            if ((this._addonsList || []).some(item => item.id === id)) void this.openAddonFromHub(id);
            else this.setHubTab('addons');
            return;
        }
        const actionCard = event.target.closest('[data-hub-action]');
        if (actionCard) {
            const action = actionCard.getAttribute('data-hub-action');
            if (action === 'update') this.handleHubUpdateAction();
            else if (action === 'event') void this.openHubEvent();
            else if (action === 'addons') this.setHubTab('addons');
            else if (action === 'support') this.setHubTab('support');
            else if (action === 'bug-report') this.openBugReportDialog();
            return;
        }
        const card = event.target.closest('[data-hub-segment]');
        if (card) this.selectHubSegment(card.getAttribute('data-hub-segment'));
    }

    isHubViewActive() {
        return !!document.getElementById('viewHub')?.classList.contains('active');
    }

    /** Открытый хаб перечитывает настройку с сервера и баланс, затем перерисовывается. */
    async refreshHubWidgets({ force = false } = {}) {
        const jobs = [this.loadHubRemote({ force })];
        if (this.S.session?.token) {
            this.ensureZaliCoinAutoRefresh();
            jobs.push(this.loadZaliCoinBalance());
        }
        await Promise.all(jobs);
        this.renderHub();
    }

    /** Последний удачный ответ живёт в localStorage: плитки не мигают при запуске. */
    hubRemote() {
        const source = this.apiUrl('/api/hub');
        if (this._hubRemote?.source !== source) {
            let data = null;
            try {
                const saved = JSON.parse(localStorage.getItem(ZALI_HUB_CACHE_KEY) || 'null');
                if (saved?.source === source) data = saved.data;
            } catch (e) { /* без хранилища — только встроенные плитки */ }
            this._hubRemote = { source, data: this.sanitizeHubRemote(data) };
        }
        return this._hubRemote.data;
    }

    async loadHubRemote({ force = false } = {}) {
        if (!force && Date.now() - (this._hubRemoteAt || 0) < ZALI_HUB_REFRESH_MS) return;
        this._hubRemoteAt = Date.now();
        const source = this.apiUrl('/api/hub');
        try {
            // Старый сервер ответит 404 — остаются встроенные плитки.
            const res = await this.apiFetch(this.apiRoutes.hub.tiles);
            if (!res.ok) return;
            const data = this.sanitizeHubRemote(await res.json());
            this._hubRemote = { source, data };
            localStorage.setItem(ZALI_HUB_CACHE_KEY, JSON.stringify({ source, data }));
            // Ответ свежий (не из кэша): можно скачивать пакет и удалять снятый.
            this._hubRemoteFresh = source;
            void this.syncHubPack?.();
        } catch (e) {
            this.trace(`loadHubRemote error=${e}`);
        }
    }

    /** Сервер уже проверил поля; здесь — та же граница на стороне клиента. */
    sanitizeHubRemote(raw) {
        const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
        const media = (value) => (ZALI_HUB_MEDIA_RE.test(String(value || '')) ? String(value) : '');
        const icon = (value) => (ZALI_HUB_ICONS.includes(value) ? value : media(value));
        const action = (value) => {
            if (value && Object.prototype.hasOwnProperty.call(ZALI_HUB_TARGETS, value.section)) return { section: value.section };
            const addon = String(value?.addon || '');
            return /^[A-Za-z0-9._-]{1,64}$/.test(addon) ? { addon } : null;
        };
        const content = (value) => ({
            title: text(value?.title, 60),
            note: text(value?.note, 160),
            icon: icon(value?.icon),
            background: media(value?.background),
        });
        const overrides = {};
        for (const key of ['coins', 'settings', 'support', 'bug', 'addons']) {
            if (raw?.overrides?.[key]) overrides[key] = content(raw.overrides[key]);
        }
        const tiles = (Array.isArray(raw?.tiles) ? raw.tiles : [])
            .slice(0, 12)
            .map(item => ({ ...content(item), id: text(item?.id, 32), action: action(item?.action), until: text(item?.until, 40) }))
            .filter(item => item.title && /^[a-z0-9-]+$/.test(item.id));
        const pack = (value) => (/^[0-9a-f]{64}$/.test(value?.digest) && /^[a-z0-9][a-z0-9._-]{2,63}$/.test(value?.id)
            && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/.test(value?.version)
            ? { digest: value.digest, id: value.id, version: value.version, size: Number(value.size) || 0 }
            : null);
        const event = raw?.event
            ? { ...content(raw.event), action: action(raw.event.action), pack: pack(raw.event.pack), from: text(raw.event.from, 40), until: text(raw.event.until, 40) }
            : null;
        return { event: event?.title && event.until ? event : null, overrides, tiles };
    }
});
