// --- ZaliInterface: волны громкости вокруг человека в звонке. ---
// Часть класса ZaliInterface (см. web/src/interface.js, порядок — web/src/manifest.json).
//
// Замкнутый круг мягких волн за аватаром плитки (<canvas class="voice-wave">, voice_ui.js):
//   высота волн   — громкость голоса, как она слышна (voiceWaveLoudness);
//   форма волн    — тембр: у каждой полосы частот своя гармоника круга, гласные дают
//                   крупные пологие волны, шипящие — мелкую рябь;
//   скорость      — громкость плюс то, насколько быстро меняется сам звук (спектр).
// Анализатор читается в каждом кадре: замер счётчика (80 мс) для волны слишком редкий, он
// только будит цикл (applyVoiceSpeakingState → wakeVoiceWaves). Когда все замолчали и волны
// улеглись, цикл останавливается — в тишине звонок не рисует ничего.
//
// Настройка «Волна голоса вокруг плитки» (prefs.js, voiceWaveEdge): та же волна идёт снаружи
// по краю прямоугольника (<canvas class="voice-wave-edge">), в том числе у плиток с камерой.
// Только на компьютере — на телефоне вокруг человека нет карточки.
ZaliMixin(ZaliInterface, class {

    // Один объект на класс: его читают для каждой точки волны, сборка заново — мусор в кадре.
    static get VOICE_WAVE() {
        return ZaliInterface._voiceWaveConfig || (ZaliInterface._voiceWaveConfig = {
            // Холст шире аватара в BOX раз (style.css: .voice-wave inset), гребень — до REACH его ширины.
            BOX: 1.34,
            REACH: 0.15,
            POINTS: 96,
            // Не чаще ~100 кадров/с: на 120/144 Гц хватает каждого второго кадра.
            MIN_FRAME_MS: 9.5,
            // Полосы голоса, Гц: основной тон, гласные, согласные, шипящие.
            BANDS: [[90, 280], [280, 650], [650, 1400], [1400, 3000], [3000, 7000]],
            // Слоёв три, и гребни складываются: чаще этого круг читается как чешуя, а не волны.
            HARMONICS: [4, 5, 6, 8, 10],
            WEIGHTS: [0.9, 1, 0.75, 0.4, 0.25],
            // Соседние гармоники идут навстречу: круг переливается, а не вращается целиком.
            DRIFT: [1, -0.8, 1.25, -1.1, 1.5],
            // Полупрозрачные слои одной волны: у каждого своя высота, ход и сдвиг фаз. Где они
            // накладываются (у аватара), цвет набирает силу, гребни остаются прозрачными.
            LAYERS: [
                { height: 1, alpha: 0.42, drift: -0.7, shift: 2.1 },
                { height: 0.9, alpha: 0.5, drift: 0.85, shift: 4.4 },
                { height: 0.8, alpha: 0.6, drift: 1, shift: 0 },
            ],
            // Громкость речи, дБFS: от едва слышной до крика.
            QUIET_DB: -46,
            LOUD_DB: -10,
            // Волна по краю плитки, px: гребень (style.css: .voice-wave-edge inset и поля сетки),
            // зазор на плитке цвета самой волны, шаг точек, периметр, на который рассчитаны
            // HARMONICS (больше — волны длиннее и читаются как кривая рамка), потолок холста.
            EDGE_REACH: 15,
            EDGE_GAP: 3,
            EDGE_STEP: 5,
            EDGE_SPAN: 440,
            EDGE_MAX_PX: 1400,
        });
    }

    createVoiceWave() {
        const n = ZaliInterface.VOICE_WAVE.BANDS.length;
        return {
            attack: 0, level: 0, motion: 0, lastMs: 0,
            raw: new Float32Array(n), bands: new Float32Array(n).fill(0.5), mix: new Float32Array(n),
            // Случайный старт — иначе у всех говорящих волны были бы одинаковые.
            phases: Float64Array.from({ length: n }, () => Math.random() * Math.PI * 2),
        };
    }

    // Один шаг волны: level 0…1 и полосы 0…1 — что слышно сейчас, dt — секунды.
    stepVoiceWave(wave, level, bands, dt) {
        const cfg = ZaliInterface.VOICE_WAVE;
        const ease = tau => 1 - Math.exp(-dt / tau);
        const target = Math.max(0, Math.min(1, level));
        // Два сглаживания подряд: у подъёма нет излома, спад — мягкий, без дрожи в паузах.
        wave.attack += (target - wave.attack) * ease(target > wave.attack ? 0.07 : 0.26);
        wave.level += (wave.attack - wave.level) * ease(0.09);
        if (target === 0 && wave.level < 0.004) wave.level = wave.attack = 0;

        let peak = 0.001;
        let change = 0;
        for (let i = 0; i < bands.length; i++) {
            peak = Math.max(peak, bands[i]);
            change += Math.abs(bands[i] - wave.raw[i]);
            wave.raw[i] = bands[i];
        }
        for (let i = 0; i < bands.length; i++) {
            const share = target > 0 ? (bands[i] / peak) ** 2 : 0.5;
            wave.bands[i] += (share - wave.bands[i]) * ease(0.12);
        }
        // Доли гармоник в волне; в сумме 1.
        let total = 0;
        for (let i = 0; i < bands.length; i++) total += wave.mix[i] = cfg.WEIGHTS[i] * (0.15 + wave.bands[i]);
        for (let i = 0; i < bands.length; i++) wave.mix[i] /= total;
        // Изменение спектра в секунду; громкостью взвешено, чтобы шорох в паузе не гнал волну.
        const flux = dt > 0 ? Math.min(1, change / bands.length / dt / 2.5) * Math.min(1, target * 2) : 0;
        wave.motion += (flux - wave.motion) * ease(flux > wave.motion ? 0.08 : 0.3);
        const speed = 0.6 + wave.level * 1.8 + wave.motion * 4;
        for (let i = 0; i < wave.phases.length; i++) wave.phases[i] += cfg.DRIFT[i] * speed * dt;
        return wave;
    }

    // Высота слоя под углом theta, 0…1 (доля REACH). Гармоники целые — круг смыкается без
    // шва. `still` — reduced-motion: ровное кольцо, громкость видна только толщиной.
    voiceWaveHeight(wave, layer, theta, still = false, harmonics = ZaliInterface.VOICE_WAVE.HARMONICS) {
        const cfg = ZaliInterface.VOICE_WAVE;
        if (still) return wave.level * layer.height * 0.6;
        let sum = 0;
        for (let i = 0; i < harmonics.length; i++) {
            sum += wave.mix[i] * Math.cos(harmonics[i] * theta + wave.phases[i] * layer.drift + layer.shift * (i + 1));
        }
        // Гармоники редко сходятся в одну сторону — размах растянут, но мягко (tanh), без срезов.
        const crest = 0.5 + 0.5 * Math.tanh(1.4 * sum);
        return wave.level * layer.height * (0.08 + 0.92 * crest);
    }

    // Громкость 0…1 по абсолютной шкале, а не «над шумом» как у индикаторов: после шумодава
    // фон почти нулевой, и любая речь там упирается в максимум. Порог голоса тот же —
    // шорох в паузе волну не поднимает; тихий микрофон выравнен так же, как в звуке.
    voiceWaveLoudness(meter) {
        const cfg = ZaliInterface.VOICE_WAVE;
        const db = this.measureVoiceDb(meter);
        if (db === null) return this.computeAnalyserLevel(meter.analyser, meter.data);
        const voiced = Math.max(0, Math.min(1, (db - this.voiceGateDb(meter)) / 8));
        const heard = db + (this.audioPrefs?.autoLevelRemote === false ? 0 : meter.autoLevel?.appliedDb || 0);
        const loud = Math.max(0, Math.min(1, (heard - cfg.QUIET_DB) / (cfg.LOUD_DB - cfg.QUIET_DB)));
        return voiced * loud ** 1.4;
    }

    readVoiceWaveInput(meter, out) {
        const cfg = ZaliInterface.VOICE_WAVE;
        out.fill(0);
        const analyser = meter?.analyser;
        if (!analyser) return 0;
        const level = this.voiceWaveLoudness(meter);
        if (typeof analyser.getByteFrequencyData !== 'function') return level;
        const bins = analyser.frequencyBinCount;
        if (!meter.freqData || meter.freqData.length !== bins) meter.freqData = new Uint8Array(bins);
        analyser.getByteFrequencyData(meter.freqData);
        const hz = (analyser.context?.sampleRate || 48000) / 2 / bins;
        for (let b = 0; b < cfg.BANDS.length; b++) {
            const from = Math.max(1, Math.round(cfg.BANDS[b][0] / hz));
            const to = Math.min(bins - 1, Math.max(from, Math.round(cfg.BANDS[b][1] / hz)));
            let sum = 0;
            for (let i = from; i <= to; i++) sum += meter.freqData[i];
            out[b] = sum / (to - from + 1) / 255;
        }
        return level;
    }

    drawVoiceWave(canvas, wave, still) {
        const cfg = ZaliInterface.VOICE_WAVE;
        const ctx = canvas._waveCtx || (canvas._waveCtx = canvas.getContext('2d'));
        if (!ctx) return;
        const now = performance.now();
        // Размер и цвет акцента читаются дважды в секунду, а не в кадре: это раскладка и стили.
        if (!canvas._waveBox || now - canvas._waveBoxAt > 500) {
            canvas._waveBoxAt = now;
            const css = canvas.clientWidth;
            const px = Math.round(css * Math.min(2, window.devicePixelRatio || 1));
            if (canvas.width !== px || canvas.height !== px) canvas.width = canvas.height = px;
            canvas._waveBox = px;
            canvas._waveColor = getComputedStyle(canvas).color;
        }
        const size = canvas._waveBox;
        if (!size) return;
        ctx.clearRect(0, 0, size, size);
        canvas._waveClean = wave.level === 0;
        if (canvas._waveClean) return;
        const mid = size / 2;
        const avatar = size / cfg.BOX;
        // На пиксель под край аватара — между ним и волной нет щели.
        const inner = avatar / 2 - 1;
        const reach = avatar * cfg.REACH;
        const step = Math.PI * 2 / cfg.POINTS;
        ctx.fillStyle = canvas._waveColor;
        for (const layer of cfg.LAYERS) {
            ctx.globalAlpha = layer.alpha;
            ctx.beginPath();
            for (let i = 0; i < cfg.POINTS; i++) {
                const theta = i * step;
                const r = inner + 1 + reach * this.voiceWaveHeight(wave, layer, theta, still);
                const x = mid + Math.cos(theta) * r;
                const y = mid + Math.sin(theta) * r;
                if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
            }
            ctx.closePath();
            ctx.moveTo(mid + inner, mid);
            ctx.arc(mid, mid, inner, 0, Math.PI * 2);
            ctx.fill('evenodd');
        }
        ctx.globalAlpha = 1;
    }

    // Край плитки w×h со скруглением r: точки контура, нормали наружу и угол фазы (доля
    // периметра × 2π) — всё, что в кадре не меняется. Гармоник тем больше, чем длиннее край:
    // длина волны одна и та же и у маленькой плитки, и у большой. Они целые — шва нет.
    voiceWaveEdgePath(w, h, r) {
        const cfg = ZaliInterface.VOICE_WAVE;
        r = Math.max(0, Math.min(r, w / 2, h / 2));
        const arc = r * Math.PI / 2;
        const sides = [w - 2 * r, h - 2 * r, w - 2 * r, h - 2 * r];
        const total = 2 * (sides[0] + sides[1]) + 4 * arc;
        const starts = [[r, 0], [w, r], [w - r, h], [0, h - r]];
        const centers = [[w - r, r], [w - r, h - r], [r, h - r], [r, r]];
        const points = [];
        let passed = 0;
        const add = (x, y, nx, ny, s) => points.push(x, y, nx, ny, s / total * Math.PI * 2);
        for (let k = 0; k < 4; k++) {
            const a = (k - 1) * Math.PI / 2; // нормаль стороны: вверх, вправо, вниз, влево
            const nx = Math.round(Math.cos(a));
            const ny = Math.round(Math.sin(a));
            const n = Math.max(1, Math.ceil(sides[k] / cfg.EDGE_STEP));
            for (let i = 0; i < n; i++) {
                const d = sides[k] * i / n;
                add(starts[k][0] - ny * d, starts[k][1] + nx * d, nx, ny, passed + d);
            }
            passed += sides[k];
            const m = Math.max(1, Math.ceil(arc / 3));
            for (let i = 0; i < m; i++) {
                const t = a + Math.PI / 2 * i / m;
                add(centers[k][0] + Math.cos(t) * r, centers[k][1] + Math.sin(t) * r, Math.cos(t), Math.sin(t), passed + arc * i / m);
            }
            passed += arc;
        }
        const scale = Math.max(1, total / cfg.EDGE_SPAN);
        return { points: Float32Array.from(points), harmonics: cfg.HARMONICS.map(v => Math.round(v * scale)) };
    }

    drawVoiceWaveEdge(canvas, wave, still) {
        const cfg = ZaliInterface.VOICE_WAVE;
        const ctx = canvas._waveCtx || (canvas._waveCtx = canvas.getContext('2d'));
        if (!ctx) return;
        const now = performance.now();
        if (!canvas._waveEdge || now - canvas._waveBoxAt > 500) {
            canvas._waveBoxAt = now;
            const cw = canvas.clientWidth;
            const ch = canvas.clientHeight;
            if (!cw || !ch) return;
            const ratio = Math.min(2, window.devicePixelRatio || 1, Math.max(1, cfg.EDGE_MAX_PX / cw));
            const px = Math.round(cw * ratio);
            const py = Math.round(ch * ratio);
            if (canvas.width !== px || canvas.height !== py) { canvas.width = px; canvas.height = py; }
            const tile = canvas.parentElement;
            const radius = parseFloat(getComputedStyle(tile).borderTopLeftRadius) || 0;
            const key = `${cw}x${ch}/${radius}`;
            if (canvas._waveEdge?.key !== key) {
                canvas._waveEdge = { key, ...this.voiceWaveEdgePath(cw - 2 * cfg.EDGE_REACH, ch - 2 * cfg.EDGE_REACH, radius) };
            }
            canvas._waveEdge.ratio = ratio;
            canvas._waveColor = getComputedStyle(canvas).color;
            // --tile-wave ставит voice_tint.js, когда акцент на цвете плитки не виден.
            canvas._waveEdge.gap = tile.style.getPropertyValue('--tile-wave') ? cfg.EDGE_GAP : 0;
        }
        const { points, harmonics, ratio, gap } = canvas._waveEdge;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        canvas._waveClean = wave.level === 0;
        if (canvas._waveClean) return;
        ctx.setTransform(ratio, 0, 0, ratio, cfg.EDGE_REACH * ratio, cfg.EDGE_REACH * ratio);
        ctx.fillStyle = canvas._waveColor;
        // Без зазора волна заходит на пиксель под край плитки, чтобы между ними не было щели.
        const reach = cfg.EDGE_REACH - gap;
        const outline = height => {
            for (let i = 0; i < points.length; i += 5) {
                const d = height ? gap + height(points[i + 4]) : (gap || -1);
                const x = points[i] + points[i + 2] * d;
                const y = points[i + 1] + points[i + 3] * d;
                if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
            }
            ctx.closePath();
        };
        for (const layer of cfg.LAYERS) {
            ctx.globalAlpha = layer.alpha;
            ctx.beginPath();
            outline(theta => reach * this.voiceWaveHeight(wave, layer, theta, still, harmonics));
            outline(null);
            ctx.fill('evenodd');
        }
        ctx.globalAlpha = 1;
    }

    // Где волна: у аватара или по краю плитки. Зовётся при загрузке, смене настройки и
    // размера окна; сами плитки не пересобираются — у каждой в разметке есть оба холста.
    applyVoiceWaveShape() {
        const edge = this.voiceWaveEdge === true && !this.voicePhoneLayout();
        if (this._voiceWaveOnEdge === edge) return;
        this._voiceWaveOnEdge = edge;
        document.body?.toggleAttribute('data-voice-wave-edge', edge);
        for (const tile of this._voiceTileNodes?.values() || []) {
            tile._voiceWave = undefined;
            for (const canvas of tile.querySelectorAll('.voice-wave, .voice-wave-edge')) {
                if (canvas._waveCtx) canvas.width = canvas.width; // стирает последний кадр
                canvas._waveBox = 0;
                canvas._waveEdge = null;
            }
        }
        this.fitVoiceTiles?.();
    }

    // Будит цикл, если кому-то есть что рисовать. Зовётся счётчиком громкости (80 мс).
    wakeVoiceWaves(levels) {
        if (this._voiceWaveRaf || typeof requestAnimationFrame !== 'function') return;
        const nodes = this._voiceTileNodes;
        if (!nodes?.size || !Object.values(levels || {}).some(v => v > 4)) return;
        this._voiceWaveStill = !!this.motionReduced?.();
        this._voiceWaveRaf = requestAnimationFrame(now => this.voiceWaveFrame(now));
    }

    voiceWaveFrame(now) {
        this._voiceWaveRaf = 0;
        const waves = this._voiceWaves || (this._voiceWaves = new Map());
        const nodes = this._voiceTileNodes;
        if (!nodes?.size) {
            waves.clear();
            return;
        }
        const cfg = ZaliInterface.VOICE_WAVE;
        if (now - (this._voiceWaveAt || 0) >= cfg.MIN_FRAME_MS) {
            this._voiceWaveAt = now;
            const input = this._voiceWaveInput || (this._voiceWaveInput = new Float32Array(cfg.BANDS.length));
            let alive = false;
            const edge = this._voiceWaveOnEdge === true;
            const draw = edge ? this.drawVoiceWaveEdge : this.drawVoiceWave;
            for (const [peer, tile] of nodes) {
                if (tile._voiceWave === undefined) tile._voiceWave = tile.querySelector(edge ? '.voice-wave-edge' : '.voice-wave');
                const canvas = tile._voiceWave;
                // С камерой волны у аватара нет — громкость показывает рамка плитки (style.css).
                if (!canvas || (!edge && tile.classList.contains('has-video'))) continue;
                let wave = waves.get(peer);
                const level = this.readVoiceWaveInput(this._voiceWaveMeters?.get(peer), input);
                if (!wave) {
                    if (!level) continue;
                    waves.set(peer, wave = this.createVoiceWave());
                }
                if (level > 0 || wave.level > 0) {
                    // После паузы первый шаг — обычный кадр, а не всё время молчания.
                    const dt = wave.lastMs ? Math.min(0.05, (now - wave.lastMs) / 1000) : 0.016;
                    wave.lastMs = now;
                    this.stepVoiceWave(wave, level, input, dt);
                    draw.call(this, canvas, wave, this._voiceWaveStill);
                    alive = true;
                } else if (canvas._waveClean === false) {
                    draw.call(this, canvas, wave, this._voiceWaveStill);
                }
                if (wave.level === 0) wave.lastMs = 0;
            }
            for (const peer of waves.keys()) if (!nodes.has(peer)) waves.delete(peer);
            if (!alive) return;
        }
        this._voiceWaveRaf = requestAnimationFrame(next => this.voiceWaveFrame(next));
    }
});
