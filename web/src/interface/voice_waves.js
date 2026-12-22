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
    voiceWaveHeight(wave, layer, theta, still = false) {
        const cfg = ZaliInterface.VOICE_WAVE;
        if (still) return wave.level * layer.height * 0.6;
        let sum = 0;
        for (let i = 0; i < cfg.HARMONICS.length; i++) {
            sum += wave.mix[i] * Math.cos(cfg.HARMONICS[i] * theta + wave.phases[i] * layer.drift + layer.shift * (i + 1));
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
            for (const [peer, tile] of nodes) {
                if (tile._voiceWave === undefined) tile._voiceWave = tile.querySelector('.voice-wave');
                const canvas = tile._voiceWave;
                // С камерой волны нет — громкость показывает рамка плитки (style.css).
                if (!canvas || tile.classList.contains('has-video')) continue;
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
                    this.drawVoiceWave(canvas, wave, this._voiceWaveStill);
                    alive = true;
                } else if (canvas._waveClean === false) {
                    this.drawVoiceWave(canvas, wave, this._voiceWaveStill);
                }
                if (wave.level === 0) wave.lastMs = 0;
            }
            for (const peer of waves.keys()) if (!nodes.has(peer)) waves.delete(peer);
            if (!alive) return;
        }
        this._voiceWaveRaf = requestAnimationFrame(next => this.voiceWaveFrame(next));
    }
});
