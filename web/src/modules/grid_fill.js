(function () {
    'use strict';

    /**
     * Сетка плиток собирается в ровный прямоугольник (docs/UI_GUIDELINES.md §2 п. 10,
     * 2026-12-14): если плиток не кратно числу колонок, последний ряд кончается «выемкой».
     * Здесь последняя плитка растягивается на оставшиеся колонки (`grid-column: span N`).
     *
     * Почему JS: у `repeat(auto-fill|auto-fit, …)` число колонок зависит от ширины, а у
     * части сеток число плиток — от данных (права ролей, каталог, магазин), так что
     * CSS-селектором вида `:last-child:nth-child(odd)` остаток не посчитать. Модуль
     * меряет уже разложенную сетку: колонки — из вычисленного `grid-template-columns`
     * (схлопнутые треки auto-fit — 0px — не считаются), занятое в последнем ряду — по
     * ширинам его плиток, так что плитки на весь ряд (`1 / -1`) и свои `span` учитываются.
     *
     * Свою пометку модуль ставит в `data-zf-span` и снимает её перед каждым замером —
     * перерисовка сетки рендером ничего не ломает. Пересчёт — на изменение размера
     * (ResizeObserver) и состава (MutationObserver), пачкой через setTimeout(0): rAF
     * в скрытой панели не крутится.
     *
     * Не для медиа и пикеров содержимого (стикеры, GIF, источники экрана, плитки звонка):
     * там растянутая последняя картинка хуже выемки. Новая сетка плиток — строка в GRIDS.
     */
    const GRIDS = [
        '.hub-grid',
        '.server-perm-grid',
        '.zc-legend',
        '.moderation-list',
        '.cache-summary-grid',
        '.settings-theme-grid',
        '.server-discover-list',
        '.voice-picker-cats',
        '.hub-store-grid',
        '.sound-options',
        '.media-sheet-grid',
        '#serverBasicsCard.sm-page',
        '.wt-options',
    ];
    const SELECTOR = GRIDS.join(',');

    const watched = new WeakSet();
    const pending = new Set();
    let timer = 0;
    let resizeObserver = null;
    let childObserver = null;

    /**
     * Сколько колонок добавить последней плитке. Чистая функция — проверяется тестами без
     * DOM: `cols` — число колонок, `used` — сколько колонок занято в последнем ряду.
     */
    function extraSpan(cols, used) {
        if (!(cols >= 2) || !(used >= 1) || used >= cols) return 0;
        return cols - used;
    }

    function trackCount(value) {
        return String(value || '').trim().split(/\s+/).filter((t) => t && t !== '0px').length;
    }

    function fill(grid) {
        if (!grid.isConnected) return;
        for (const el of grid.children) {
            if (el.dataset && el.dataset.zfSpan) {
                el.style.gridColumn = '';
                delete el.dataset.zfSpan;
            }
        }
        const cs = getComputedStyle(grid);
        if (cs.display !== 'grid' && cs.display !== 'inline-grid') return;
        const cols = trackCount(cs.gridTemplateColumns);
        if (cols < 2) return;
        const items = [...grid.children].filter((el) => {
            if (el.hidden) return false;
            const s = getComputedStyle(el);
            return s.display !== 'none' && s.position !== 'absolute' && s.position !== 'fixed';
        });
        if (items.length < 2) return;
        const gap = parseFloat(cs.columnGap) || 0;
        const tracks = String(cs.gridTemplateColumns).trim().split(/\s+/).map(parseFloat).filter((w) => w > 0);
        const colW = tracks.length ? tracks.reduce((a, b) => a + b, 0) / tracks.length : 0;
        if (!(colW > 0)) return;
        const last = items[items.length - 1];
        const lastTop = last.getBoundingClientRect().top;
        let used = 0;
        for (const el of items) {
            const r = el.getBoundingClientRect();
            if (Math.abs(r.top - lastTop) < 2) used += Math.max(1, Math.round((r.width + gap) / (colW + gap)));
        }
        const extra = extraSpan(cols, used);
        if (!extra) return;
        const own = Math.max(1, Math.round((last.getBoundingClientRect().width + gap) / (colW + gap)));
        last.style.gridColumn = `span ${own + extra}`;
        last.dataset.zfSpan = '1';
    }

    function schedule(grid) {
        pending.add(grid);
        if (timer) return;
        timer = setTimeout(() => {
            timer = 0;
            const list = [...pending];
            pending.clear();
            list.forEach(fill);
        }, 0);
    }

    function watch(grid) {
        if (watched.has(grid)) { schedule(grid); return; }
        watched.add(grid);
        resizeObserver?.observe(grid);
        childObserver?.observe(grid, { childList: true, attributes: true, subtree: false, attributeFilter: ['class', 'hidden'] });
        schedule(grid);
    }

    function scan(root) {
        if (!root || root.nodeType !== 1) return;
        if (root.matches?.(SELECTOR)) watch(root);
        root.querySelectorAll?.(SELECTOR).forEach(watch);
        // Плитку добавили/убрали в уже известной сетке.
        const parent = root.parentElement;
        if (parent && watched.has(parent)) schedule(parent);
    }

    function start() {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver((entries) => entries.forEach((e) => schedule(e.target)));
        }
        // Состав и видимость плиток самой сетки (hidden/class у детей — через subtree по атрибутам
        // дороже; детей с `hidden` перерисовка обычно заменяет целиком, а это childList).
        childObserver = new MutationObserver((records) => {
            for (const r of records) {
                const grid = watched.has(r.target) ? r.target : r.target.parentElement;
                if (grid && watched.has(grid)) schedule(grid);
            }
        });
        scan(document.body);
        new MutationObserver((records) => {
            for (const record of records) record.addedNodes.forEach(scan);
        }).observe(document.body, { childList: true, subtree: true });
    }

    window.ZaliGridFill = Object.freeze({
        refresh: (grid) => (grid ? schedule(grid) : document.querySelectorAll(SELECTOR).forEach(schedule)),
        // Для тестов (scripts/*_doctor): чистая функция без DOM.
        extraSpan,
        trackCount,
    });

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
        else start();
    }
})();
