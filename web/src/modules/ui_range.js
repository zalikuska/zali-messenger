(function () {
    'use strict';

    /**
     * Ползунки «Фокуса» вместо системных `<input type=range>` (2026-12-14).
     *
     * Как `ui_select.js`: компонент надстраивается над настоящим input — он остаётся
     * источником правды (`value`, события `input`/`change`, `disabled`, клавиатура,
     * доступность) и лежит прозрачным поверх, а дорожку, заливку, ручку и подсказку
     * рисуют соседние span'ы. Остальной код ничего об этом не знает.
     *
     * Отклик:
     *  - заливка — сплошной акцент («моё значение»), ручка с хватом, без бликов;
     *  - подсказка со значением над ручкой, пока ползунок тащат или он в фокусе
     *    с клавиатуры (формат — `data-unit`, или подпись `<option label>` из `list`);
     *  - отметка значения по умолчанию (`data-default`): ручка к ней «прилипает»,
     *    на телефоне — короткий отклик вибрацией; двойной щелчок — вернуть по умолчанию;
     *  - точки шагов у ползунка с именованными остановками (`list`, потолок кеша);
     *  - значение, поставленное кодом или стрелками, доезжает за 160 мс, а под
     *    пальцем ручка идёт без задержки;
     *  - ручка под пальцем ходит свободно, а не по шагам: значение округляется до
     *    `step`, картинка — нет; отпустили — ручка доезжает на своё значение.
     *
     * Подхватываются `input.settings-range` и `input.peer-context-menu-range`
     * (MutationObserver на документе); `data-native` — не трогать.
     */

    const SELECTOR = 'input[type="range"].settings-range, input[type="range"].peer-context-menu-range';
    const SNAP = 0.025;       // доля хода, на которой ручка прилипает к значению по умолчанию
    const MAX_DOTS = 12;

    const states = new WeakMap();
    const proto = typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null;
    const valueDescriptor = proto && Object.getOwnPropertyDescriptor(proto, 'value');

    const num = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== '' ? Number(v) : d);

    function bounds(input) {
        const min = num(input.min, 0);
        const max = num(input.max, 100);
        return { min, max: max > min ? max : min + 1, step: num(input.step, 1) || 1 };
    }

    /** Положение 0…1 для значения. Чистая функция — проверяется тестами без DOM. */
    function position(value, min, max) {
        if (!(max > min)) return 0;
        return Math.max(0, Math.min(1, (num(value, min) - min) / (max - min)));
    }

    /**
     * Прилипание к значению по умолчанию: в пределах `SNAP` хода от него — оно само.
     * Чистая функция.
     */
    function snapped(value, def, min, max) {
        if (!Number.isFinite(def) || !(max > min)) return value;
        return Math.abs(value - def) <= (max - min) * SNAP ? def : value;
    }

    /** Подпись значения: `<option label>` из списка, иначе число + единица (минус — типографский). */
    function formatValue(input) {
        const value = valueDescriptor ? valueDescriptor.get.call(input) : input.value;
        const list = input.list;
        if (list) {
            for (const option of list.options || []) {
                if (option.value === String(value) && option.label) return option.label;
            }
        }
        const unit = input.dataset.unit || '';
        return `${String(value).replace('-', '−')}${unit}`;
    }

    function paint(input) {
        const state = states.get(input);
        if (!state) return;
        const { min, max, step } = bounds(input);
        const value = valueDescriptor ? valueDescriptor.get.call(input) : input.value;
        // Под пальцем ручку ведёт указатель (`follow`), а не округлённое значение.
        // Прилипшее к умолчанию — исключение: там картинка обязана щёлкнуть на отметку.
        if (state.pointer === null || state.lastSnap) {
            state.root.style.setProperty('--pn', String(position(value, min, max)));
        } else {
            state.root.style.setProperty('--pn', String(state.pointer));
        }
        const def = num(input.dataset.default, NaN);
        const hasDef = Number.isFinite(def) && def >= min && def <= max;
        state.mark.hidden = !hasDef;
        if (hasDef) state.root.style.setProperty('--pd', String(position(def, min, max)));
        state.root.classList.toggle('is-default', hasDef && Number(value) === def);
        state.root.classList.toggle('is-disabled', !!input.disabled);
        state.bubble.textContent = formatValue(input);
        const steps = Math.round((max - min) / step);
        const dotsKey = input.list && steps >= 2 && steps <= MAX_DOTS ? `${steps}` : '';
        if (state.dotsKey !== dotsKey) {
            state.dotsKey = dotsKey;
            state.dots.replaceChildren();
            if (dotsKey) {
                for (let i = 0; i <= steps; i += 1) {
                    const dot = document.createElement('i');
                    dot.style.setProperty('--pi', String(i / steps));
                    state.dots.append(dot);
                }
            }
        }
    }

    /** Доля хода под указателем — по центру ручки, как у нативной. Чистая функция. */
    function pointerPosition(x, left, width, thumb) {
        const travel = width - thumb;
        if (!(travel > 0)) return 0;
        return Math.max(0, Math.min(1, (x - left - thumb / 2) / travel));
    }

    function follow(input, event) {
        const state = states.get(input);
        if (!state || !Number.isFinite(event.clientX)) return;
        const rect = state.root.getBoundingClientRect();
        const thumb = parseFloat(getComputedStyle(state.root).getPropertyValue('--zr-w')) || 0;
        state.pointer = pointerPosition(event.clientX, rect.left, rect.width, thumb);
        paint(input);
    }

    function buzz() {
        try { navigator.vibrate?.(8); } catch (e) {}
    }

    function setValue(input, next) {
        if (valueDescriptor) valueDescriptor.set.call(input, String(next));
        else input.value = String(next);
    }

    function resetToDefault(input) {
        const def = num(input.dataset.default, NaN);
        if (!Number.isFinite(def) || input.disabled) return;
        if (Number(input.value) === def) return;
        setValue(input, def);
        paint(input);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        buzz();
    }

    function enhance(input) {
        if (!input || states.has(input) || input.hasAttribute('data-native') || !input.parentNode) return;
        const root = document.createElement('span');
        root.className = `zr${input.classList.contains('peer-context-menu-range') ? ' zr-compact' : ''}`;
        const track = document.createElement('span');
        track.className = 'zr-track';
        const fill = document.createElement('span');
        fill.className = 'zr-fill';
        const dots = document.createElement('span');
        dots.className = 'zr-dots';
        const mark = document.createElement('span');
        mark.className = 'zr-mark';
        track.append(fill, dots, mark);
        const thumb = document.createElement('span');
        thumb.className = 'zr-thumb';
        const bubble = document.createElement('span');
        bubble.className = 'zr-bubble';
        bubble.setAttribute('aria-hidden', 'true');
        thumb.append(bubble);
        for (const el of [track, thumb]) el.setAttribute('aria-hidden', 'true');

        input.parentNode.insertBefore(root, input);
        root.append(input, track, thumb);
        input.classList.add('zr-native');

        const state = { root, mark, dots, bubble, dotsKey: null, observer: null, lastSnap: false, pointer: null };
        states.set(input, state);

        if (valueDescriptor) {
            Object.defineProperty(input, 'value', {
                configurable: true,
                get() { return valueDescriptor.get.call(this); },
                set(next) { valueDescriptor.set.call(this, next); paint(this); },
            });
        }
        state.observer = new MutationObserver(() => paint(input));
        state.observer.observe(input, { attributes: true, attributeFilter: ['disabled', 'min', 'max', 'step', 'data-default', 'data-unit'] });

        // Пока держат — без переезда: ручка точно под пальцем, подсказка видна.
        const move = (event) => follow(input, event);
        const endDrag = () => {
            root.classList.remove('is-dragging');
            window.removeEventListener('pointermove', move, true);
            window.removeEventListener('pointerup', endDrag, true);
            window.removeEventListener('pointercancel', endDrag, true);
            state.pointer = null;
            state.lastSnap = false;
            paint(input);
        };
        input.addEventListener('pointerdown', (event) => {
            if (input.disabled || event.button > 0) return;
            root.classList.add('is-dragging');
            window.addEventListener('pointermove', move, true);
            window.addEventListener('pointerup', endDrag, true);
            window.addEventListener('pointercancel', endDrag, true);
        });
        input.addEventListener('dblclick', () => resetToDefault(input));
        paint(input);
    }

    function release(input) {
        const state = states.get(input);
        if (!state) return;
        state.observer?.disconnect();
        states.delete(input);
    }

    // В фазе захвата на документе — раньше обработчиков приложения: прилипшее значение
    // они уже читают из input.value.
    function onInput(event) {
        const input = event.target;
        const state = input && states.get(input);
        if (!state) return;
        const def = num(input.dataset.default, NaN);
        if (state.root.classList.contains('is-dragging') && Number.isFinite(def)) {
            const { min, max } = bounds(input);
            const raw = Number(valueDescriptor ? valueDescriptor.get.call(input) : input.value);
            const next = snapped(raw, def, min, max);
            const atDef = next === def;
            if (next !== raw) setValue(input, next);
            if (atDef && !state.lastSnap) buzz();
            state.lastSnap = atDef;
        }
        paint(input);
    }

    function scan(root) {
        if (!root || root.nodeType !== 1) return;
        if (root.matches?.(SELECTOR)) { enhance(root); return; }
        root.querySelectorAll?.(SELECTOR).forEach(enhance);
    }

    function sweepRemoved(root) {
        if (!root || root.nodeType !== 1) return;
        const list = root.matches?.(SELECTOR) ? [root] : Array.from(root.querySelectorAll?.(SELECTOR) || []);
        list.forEach((input) => { if (!input.isConnected) release(input); });
    }

    function start() {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
        document.addEventListener('input', onInput, true);
        scan(document.body);
        new MutationObserver((records) => {
            for (const record of records) {
                record.removedNodes.forEach(sweepRemoved);
                record.addedNodes.forEach(scan);
            }
        }).observe(document.body, { childList: true, subtree: true });
    }

    window.ZaliRange = Object.freeze({
        enhance,
        refresh: paint,
        // Для тестов (scripts/*_doctor): чистые функции без DOM.
        position,
        snapped,
        pointerPosition,
    });

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
        else start();
    }
})();
