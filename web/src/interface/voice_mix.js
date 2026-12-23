// --- ZaliInterface: сведение голосов собеседников на выходе. ---
// Часть класса ZaliInterface (см. web/src/interface.js, порядок — web/src/manifest.json).
//
// Жалоба 2026-12-22: «голоса смешиваются в кашу, должны отличаться от остальных звуков».
// Что мешало разобрать речь на приёме и чем это снято:
//   тембр  — гул ниже голоса и «бубнение» около 300 Гц закрывают согласные: срез снизу и мягкий
//            вырез; глухому микрофону (Bluetooth, телефон в кармане) возвращается верх —
//            ровно столько, сколько ему не хватает (updateVoiceTone), яркий голос не трогаем;
//   шина   — каждый голос ограничен своим лимитером, но складывались они уже на выходе, и двое
//            говорящих разом упирались в потолок и хрипели: один лимитер на сумму;
//   экран  — звук демонстрации играл наравне с речью: пока говорят, он тише (updateScreenDuck).
// Граф голоса целиком — applyRemoteBoost (prefs.js). Звук ДРУГИХ приложений не трогаем никогда.
ZaliMixin(ZaliInterface, class {

    static get VOICE_TONE() {
        return ZaliInterface._voiceToneConfig || (ZaliInterface._voiceToneConfig = {
            LOW_CUT_HZ: 85,
            MUD_HZ: 300,
            MUD_DB: -2.5,
            // Разборчивость согласных — 2–5 кГц.
            CLARITY_HZ: 3200,
            CLARITY_MAX_DB: 5,
            // Доля энергии речи выше 2 кГц, дБ: у чистого микрофона не ниже этого.
            BRIGHT_TARGET_DB: -15,
        });
    }

    isAndroidDevice() {
        return /Android/i.test(navigator.userAgent || '');
    }

    isPhoneDevice() {
        return !!(navigator.userAgentData?.mobile) || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    }

    // Общая громкость голосов после компрессора. +3 дБ — чтобы выравнивание никого не убавило:
    // раньше тихие микрофоны звучали громче громких (applyRemoteBoost), теперь все на −21 LUFS.
    // Телефон — +10 дБ («звук на телефоне мега тихий», 2026-12-23): это −14 LUFS, как музыка и
    // видео рядом, а запаса громкости у маленького динамика нет. Выше нельзя: с +12 дБ растут
    // искажения (−44,6 дБ против −53,8), пики держат оба лимитера.
    static get VOICE_BOOST() { return 10 ** (3 / 20); }
    static get VOICE_PHONE_BOOST() { return 10 ** (10 / 20); }

    voiceDeviceBoost() {
        return this.isPhoneDevice() ? ZaliInterface.VOICE_PHONE_BOOST : ZaliInterface.VOICE_BOOST;
    }

    // Общий выход всех голосов: лимитер на сумму. Один на контекст.
    voiceMixBus(ctx) {
        const known = this._voiceMixBus;
        if (known?.ctx === ctx) return known.input;
        try { known?.output.disconnect(); } catch (e) {}
        const input = ctx.createGain();
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -2;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.001;
        limiter.release.value = 0.1;
        // Собственная «компенсация» узла (та же формула, что в applyRemoteBoost) снимается ПОСЛЕ
        // него: тихое идёт на единице, пики — не выше −1,9 дБFS.
        const output = ctx.createGain();
        output.gain.value = (10 ** ((-2 + 2 / 20) / 20)) ** 0.6;
        input.connect(limiter);
        limiter.connect(output);
        output.connect(ctx.destination);
        this._voiceMixBus = { ctx, input, output };
        return input;
    }

    // Тембр одного голоса: [срез снизу, вырез «бубнения», согласные]. Нет фильтров — null.
    createVoiceTone(ctx) {
        if (typeof ctx.createBiquadFilter !== 'function') return null;
        const T = ZaliInterface.VOICE_TONE;
        const filter = (type, hz, q, db = 0) => {
            const node = ctx.createBiquadFilter();
            node.type = type;
            node.frequency.value = hz;
            node.Q.value = q;
            node.gain.value = db;
            return node;
        };
        const low = filter('highpass', T.LOW_CUT_HZ, 0.707);
        const mud = filter('peaking', T.MUD_HZ, 0.9, T.MUD_DB);
        const clarity = filter('peaking', T.CLARITY_HZ, 0.8, 0);
        low.connect(mud);
        mud.connect(clarity);
        return { low, mud, clarity, input: low, output: clarity };
    }

    // Сколько верха не хватает этому микрофону. `meter.floatData` только что прочитан
    // (updateRemoteAutoLevel), `voiced` — в окне голос, а не шум. Решение медленное: средняя
    // яркость за десятки секунд речи, а не отдельный звук «с» или «у».
    updateVoiceTone(peer, meter, voiced) {
        const data = meter?.floatData;
        if (!voiced || !data) return;
        const st = meter.tone || (meter.tone = { all: 0, high: 0, frames: 0, appliedDb: 0 });
        if (!st.k) {
            // Срез 2 кГц второго порядка (RBJ), Q 0,707.
            const w = 2 * Math.PI * 2000 / (meter.analyser?.context?.sampleRate || 48000);
            const alpha = Math.sin(w) / 1.414;
            const cos = Math.cos(w);
            const a0 = 1 + alpha;
            st.k = [(1 + cos) / 2 / a0, -(1 + cos) / a0, -2 * cos / a0, (1 - alpha) / a0];
        }
        const [b0, b1, a1, a2] = st.k;
        let x1 = data[0], x2 = data[0], y1 = 0, y2 = 0, all = 0, high = 0;
        for (let i = 0; i < data.length; i++) {
            const x = data[i];
            const y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
            x2 = x1; x1 = x; y2 = y1; y1 = y;
            // Начало окна — разгон фильтра.
            if (i >= 48) { all += x * x; high += y * y; }
        }
        st.frames += 1;
        const speed = st.frames < 60 ? 1 / st.frames : 1 / 250;
        st.all += speed * (all - st.all);
        st.high += speed * (high - st.high);
        // Раньше ~5 с речи тембр ещё не известен.
        if (st.frames < 60 || !(st.all > 0)) return;
        const T = ZaliInterface.VOICE_TONE;
        const missing = T.BRIGHT_TARGET_DB - 10 * Math.log10(Math.max(st.high / st.all, 1e-6));
        const next = Math.max(0, Math.min(T.CLARITY_MAX_DB, missing));
        if (Math.abs(next - st.appliedDb) < 0.5) return;
        st.appliedDb = next;
        this.applyVoiceTone(peer);
    }

    applyVoiceTone(peer) {
        const node = this.voice?.remoteBoost?.get(peer);
        const tone = node?.tone;
        if (!tone) return;
        const db = this.voice.meterRemote?.get(peer)?.tone?.appliedDb || 0;
        if (node.clarityDb === db) return;
        node.clarityDb = db;
        tone.clarity.gain.setTargetAtTime(db, node.ctx.currentTime, 0.5);
        this.voiceTrace?.('remote-tone', { peer, clarityDb: Math.round(db * 10) / 10 }, 'INFO');
    }

    // ── Демонстрация тише, пока говорят ───────────────────────────────────
    // −8 дБ: игру и фильм по-прежнему слышно, но голос над ними. Вниз быстро (первый слог уже
    // должен быть разборчив), обратно — после паузы в речи и плавно, иначе звук «качает».
    static get SCREEN_DUCK() {
        return ZaliInterface._screenDuckConfig || (ZaliInterface._screenDuckConfig = {
            FACTOR: 0.4,
            HOLD_MS: 700,
            DOWN_MS: 60,
            UP_MS: 450,
            // Громкость <video> меняется ступенью на границе буфера: шаг заметно больше
            // полудецибела слышен треском, причём ровно на первом слоге говорящего.
            STEP_MS: 10,
            MAX_STEP: 10 ** (-0.5 / 20),
            // Уровень речи (computeVoiceLevel, 0…1), с которого человек «говорит».
            LEVEL: 0.08,
        });
    }

    screenDuckEnabled() {
        return this.audioPrefs?.duckScreen !== false;
    }

    setScreenDuckEnabled(enabled) {
        if (!this.audioPrefs) return;
        this.audioPrefs.duckScreen = !!enabled;
        this.saveAudioPrefs();
        if (!enabled) this.resetScreenDuck();
    }

    screenDuckFactor() {
        return this.voice?.screenDuck?.gain ?? 1;
    }

    // `level` — самый громкий из СЛЫШИМЫХ собеседников сейчас (updateVoiceMeters, раз в 80 мс).
    updateScreenDuck(level) {
        if (!this.screenDuckEnabled()) return;
        const D = ZaliInterface.SCREEN_DUCK;
        const duck = this.voice.screenDuck || (this.voice.screenDuck = { gain: 1, until: 0, at: 0 });
        const now = performance.now();
        if (level >= D.LEVEL) duck.until = now + D.HOLD_MS;
        const target = now < duck.until ? D.FACTOR : 1;
        if (this._screenDuckTimer || Math.abs(duck.gain - target) < 0.005) return;
        if (![...(this.voice.remoteScreens?.keys() || [])].some(peer => this.remoteScreenHasAudio(peer))) return;
        duck.at = now;
        this._screenDuckTimer = setInterval(() => this.stepScreenDuck(), D.STEP_MS);
    }

    stepScreenDuck() {
        const duck = this.voice?.screenDuck;
        // Звонок кончился: `voice` уже другой.
        if (!duck) { this.stopScreenDuckTimer(); return; }
        const D = ZaliInterface.SCREEN_DUCK;
        const now = performance.now();
        const target = now < duck.until ? D.FACTOR : 1;
        const dt = Math.min(1000, now - duck.at);
        duck.at = now;
        const next = duck.gain + (target - duck.gain) * (1 - Math.exp(-dt / (target < duck.gain ? D.DOWN_MS : D.UP_MS)));
        duck.gain = Math.min(duck.gain / D.MAX_STEP, Math.max(duck.gain * D.MAX_STEP, next));
        if (Math.abs(duck.gain - target) < 0.005) {
            duck.gain = target;
            // Внизу стоим до конца фразы, наверху — до следующей: updateScreenDuck заведёт снова.
            this.stopScreenDuckTimer();
        }
        for (const peer of this.voice.remoteScreens?.keys() || []) this.applyScreenVolume(peer);
    }

    stopScreenDuckTimer() {
        clearInterval(this._screenDuckTimer);
        this._screenDuckTimer = 0;
    }

    // Счётчики уровня остановились (окно скрыто, звонок кончился) — звук экрана на полную.
    resetScreenDuck() {
        this.stopScreenDuckTimer();
        const duck = this.voice?.screenDuck;
        if (!duck) return;
        this.voice.screenDuck = null;
        if (duck.gain === 1) return;
        for (const peer of this.voice.remoteScreens?.keys() || []) this.applyScreenVolume(peer);
    }
});
