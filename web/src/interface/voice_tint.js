// --- ZaliInterface: Цвет плитки участника звонка по ободку его аватара. ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Берётся крайнее кольцо пикселей той части картинки, что видна в круге. Самый
// частый цвет кольца идёт в заливку плитки, если им покрыто не меньше SHARE
// ободка и он не сильно отличается от среднего всего остального. Иначе (20%
// чёрного против 80% разных розовых) — средний цвет всего ободка.
const ZALI_VOICE_TINT = {
    SIZE: 128,       // сторона холста, на котором читается ободок
    RING: 2,         // толщина кольца в пикселях этого холста
    SHARE: 0.2,      // порог доли самого частого цвета
    FAR: 0.25,       // дальше этого (расстояние в OKLab) цвет «сильно отличается»
    SHADE: 0.1,      // ближе этого — оттенки одного цвета
    SEEDS: 12,       // столько самых полных корзин проверяются на звание частого
    WAVE_CONTRAST: 1.6, // ниже этого лаймовая волна на плитке не видна
};

ZaliMixin(ZaliInterface, class {

    voiceTintLab(r, g, b) {
        const lin = v => {
            const c = v / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        };
        const R = lin(r), G = lin(g), B = lin(b);
        const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
        const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
        const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
        return [
            0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
        ];
    }

    /** data — RGBA квадрата size×size. Возвращает [r, g, b] или null (ободок прозрачный). */
    voiceRimColor(data, size) {
        const cfg = ZALI_VOICE_TINT;
        const mid = size / 2;
        const pixels = [];
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const d = Math.hypot(x + 0.5 - mid, y + 0.5 - mid);
                if (d > mid || d < mid - cfg.RING) continue;
                const i = (y * size + x) * 4;
                if (data[i + 3] < 128) continue;
                const rgb = [data[i], data[i + 1], data[i + 2]];
                pixels.push({ rgb, lab: this.voiceTintLab(...rgb) });
            }
        }
        if (!pixels.length) return null;

        const mean = list => [0, 1, 2].map(c => Math.round(list.reduce((sum, p) => sum + p.rgb[c], 0) / list.length));
        const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

        const bins = new Map();
        for (const p of pixels) {
            const key = ((p.rgb[0] >> 4) << 8) | ((p.rgb[1] >> 4) << 4) | (p.rgb[2] >> 4);
            const bin = bins.get(key);
            if (bin) bin.push(p); else bins.set(key, [p]);
        }
        // Корзина режет соседние оттенки по своей границе (шум JPEG), поэтому
        // «один цвет» — это всё, что лежит рядом со средним корзины.
        let popular = [];
        for (const seed of [...bins.values()].sort((a, b) => b.length - a.length).slice(0, cfg.SEEDS)) {
            const center = this.voiceTintLab(...mean(seed));
            const near = pixels.filter(p => distance(p.lab, center) <= cfg.SHADE);
            if (near.length > popular.length) popular = near;
        }

        if (popular.length >= pixels.length * cfg.SHARE) {
            const color = mean(popular);
            const taken = new Set(popular);
            const rest = pixels.filter(p => !taken.has(p));
            if (!rest.length || distance(this.voiceTintLab(...color), this.voiceTintLab(...mean(rest))) <= cfg.FAR) {
                return color;
            }
        }
        return mean(pixels);
    }

    /** Цвет по адресу картинки: undefined — ещё считается, null — взять неоткуда. */
    voiceAvatarTint(url) {
        const cache = this._voiceTintCache || (this._voiceTintCache = new Map());
        if (cache.has(url)) return cache.get(url);
        cache.set(url, undefined);
        const image = new Image();
        image.onload = () => {
            let color = null;
            try {
                const size = ZALI_VOICE_TINT.SIZE;
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = size;
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                // Тот же центральный квадрат, что показывает object-fit: cover.
                const side = Math.min(image.naturalWidth, image.naturalHeight);
                ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2,
                    side, side, 0, 0, size, size);
                color = this.voiceRimColor(ctx.getImageData(0, 0, size, size).data, size);
            } catch (e) {
                this.trace?.(`voiceAvatarTint err=${e?.message || e}`);
            }
            cache.set(url, color);
            this.applyVoiceTileTints();
        };
        image.onerror = () => cache.set(url, null);
        image.src = url;
        return undefined;
    }

    // Красит уже стоящие плитки. Стиль пишется в живой DOM, а не в разметку:
    // patchVoiceHtml чужие классы и стили не трогает, зато может отдать ту же
    // плитку другому человеку — поэтому цвет без аватара снимается.
    //
    // По настройке «Цветные плитки в звонке» (prefs.js, voiceTint) и только на компьютере:
    // на телефоне карточки вокруг человека нет, и цветная подложка её возвращала бы
    // (просьба 2026-12-23).
    applyVoiceTileTints() {
        if (!this._voiceTileNodes?.size) return;
        const plain = this.voiceTintOff();
        for (const tile of this._voiceTileNodes.values()) {
            if (!tile.classList.contains('voice-tile')) continue;
            if (plain) {
                this.paintVoiceTile(tile, null);
                continue;
            }
            const name = tile.dataset.name || '';
            const key = this.avatarCacheKey(name);
            if (!this.avatarCache.has(key)) this.ensureAvatarLoaded(name);
            const url = this.avatarCache.get(key);
            const color = url ? this.voiceAvatarTint(url) : null;
            this.paintVoiceTile(tile, color || null);
        }
    }

    voiceTintOff() {
        return this.voiceTint !== true || this.voicePhoneLayout();
    }

    /** Телефон, в том числе повёрнутый набок (он шире мобильной раскладки). */
    voicePhoneLayout() {
        return !!this.isMobileLayout?.() || !!window.matchMedia?.('(pointer: coarse) and (max-height: 500px)').matches;
    }

    paintVoiceTile(tile, color) {
        const value = color ? `rgb(${color.join(', ')})` : '';
        if ((tile._voiceTint || '') === value) return;
        tile._voiceTint = value;
        tile.classList.toggle('tinted', !!value);
        tile.style.background = value;
        if (!value) {
            tile.style.removeProperty('--tile-ink');
            tile.style.removeProperty('--tile-wave');
            return;
        }
        const ink = this.serverAvatarInk(value);
        tile.style.setProperty('--tile-ink', ink);
        const luminance = rgb => {
            const [L] = this.voiceTintLab(...rgb);
            return L ** 3; // для серого OKLab L³ — это относительная яркость
        };
        const accent = this.parseCssRgb(`rgb(${getComputedStyle(tile).getPropertyValue('--accent-rgb')})`);
        const [hi, lo] = accent ? [luminance(accent), luminance(color)].sort((a, b) => b - a) : [1, 0];
        if ((hi + 0.05) / (lo + 0.05) < ZALI_VOICE_TINT.WAVE_CONTRAST) tile.style.setProperty('--tile-wave', ink);
        else tile.style.removeProperty('--tile-wave');
    }
});
