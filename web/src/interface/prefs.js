// --- ZaliInterface: Пользовательские настройки: тема, звук, устройства ввода/вывода, сегменты хаба. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    navModeStorageKey() {
        return 'zali_nav_mode_v1';
    }

    uiV2EnabledStorageKey() {
        return 'zali_ui_v2_enabled_v1';
    }

    uiV2SegmentsStorageKey() {
        return 'zali_ui_v2_segments_v1';
    }

    // ============================================================
    // DESIGN MODE — оформление интерфейса: focus | focus-glow.
    //
    // Источник правды — `zali_design_mode_v1`. Прежние «Классический» и «Плоский»
    // удалены 2026-11-15 (вместе с CSS плоского режима
    // `body[data-experimental-design="on"]`): сохранённые `classic`/`flat` и
    // старый ключ чекбокса `zali_experimental_design_v1` молча становятся «Фокусом»
    // через normalizeDesignMode(). Светлота (тёмная/светлая) — отдельная ось,
    // её ведёт styler.js, а не этот режим.
    // ============================================================

    designModeStorageKey() {
        return 'zali_design_mode_v1';
    }

    designModeCatalog() {
        // Порядок = порядок в настройках: «Фокус» (он же по умолчанию) и его
        // вариант со свечением.
        return [
            // «Фокус» — не очередная перекраска, а другая иерархия: акцент
            // остаётся только у «моего» (исходящие, мой аватар), «нового»
            // (непрочитанное) и главного действия (отправить), служебное
            // прячется до наведения или до проблемы. Слой CSS — в конце
            // web/style.css, раздел «DESIGN MODE: FOCUS».
            { id: 'focus', label: 'Фокус', note: 'По умолчанию', hint: 'Спокойные поверхности и ясная иерархия: акцент только там, где он что-то значит.' },
            // Тот же «Фокус» (вся иерархия и поверхности общие) плюс мягкое свечение:
            // ореол вокруг сплошных акцентов и рассеянный свет на фоне. Технически —
            // data-design-mode="focus" с добавкой data-design-glow="on", поэтому
            // каждое правило «Фокуса» работает и здесь без копий; слой свечения — в
            // конце web/style.css, раздел «DESIGN MODE: FOCUS GLOW».
            { id: 'focus-glow', label: 'Фокус со свечением', note: '', hint: 'Тот же «Фокус», но акценты светятся мягким ореолом, а фон — рассеянным светом.' },
        ];
    }

    // Оформление по умолчанию — «Фокус». Меняется только здесь: им пользуется всё,
    // что не нашло выбора пользователя (нет ключа, мусор в ключе, нет localStorage).
    // Тот, кто выбирал сам, остаётся на своём: выбор лежит в `zali_design_mode_v1`.
    defaultDesignMode() {
        return 'focus';
    }

    normalizeDesignMode(value) {
        const id = String(value || '').trim().toLowerCase();
        return this.designModeCatalog().some(m => m.id === id) ? id : this.defaultDesignMode();
    }

    loadDesignMode() {
        try {
            const stored = localStorage.getItem(this.designModeStorageKey());
            return stored ? this.normalizeDesignMode(stored) : this.defaultDesignMode();
        } catch (e) {
            return this.defaultDesignMode();
        }
    }

    saveDesignMode(mode) {
        this.designMode = this.normalizeDesignMode(mode);
        try {
            localStorage.setItem(this.designModeStorageKey(), this.designMode);
        } catch (e) {}
        this.applyDesignMode();
    }

    applyDesignMode() {
        this.designMode = this.normalizeDesignMode(this.designMode || this.loadDesignMode());
        const body = document.body;
        if (body) {
            // «Фокус со свечением» — это «Фокус» + флаг свечения, а не отдельная
            // ветка CSS: так не копируются сотни правил.
            const glow = this.designMode === 'focus-glow';
            body.setAttribute('data-design-mode', glow ? 'focus' : this.designMode);
            body.setAttribute('data-design-glow', glow ? 'on' : 'off');
        }
        // Высоту поля ввода resizeComposer() пишет инлайном по scrollHeight,
        // а отступы поля у режимов разные: при старте он отрабатывает раньше
        // applyDesignMode(), и без пересчёта поле оставалось на 3px ниже
        // своего содержимого — с полосой прокрутки внутри.
        this.resizeComposer?.();
        this.renderDesignModeSettings();
    }

    renderDesignModeSettings() {
        const host = document.getElementById('designModeOptions');
        if (!host) return;
        const active = this.normalizeDesignMode(this.designMode);
        const html = this.designModeCatalog().map(mode => `
            <button type="button" class="design-mode-option f-choice${mode.id === active ? ' active' : ''}" data-design-mode="${this.esc(mode.id)}" role="radio" aria-checked="${mode.id === active}">
                <span class="f-choice-mark" aria-hidden="true"></span>
                <span class="design-mode-preview design-mode-preview--${this.esc(mode.id)}" aria-hidden="true">
                    <span class="design-mode-preview-bar"></span>
                    <span class="design-mode-preview-row"></span>
                    <span class="design-mode-preview-row design-mode-preview-row--accent"></span>
                </span>
                <span class="design-mode-copy">
                    <strong>${this.esc(mode.label)}${mode.note ? ` <span class="f-choice-tag">${this.esc(mode.note.toLowerCase())}</span>` : ''}</strong>
                    <small>${this.esc(mode.hint)}</small>
                </span>
                <span class="design-mode-note">${this.esc(mode.note)}</span>
            </button>
        `).join('');
        if (host.innerHTML !== html) host.innerHTML = html;
    }

    // ============================================================
    // ИЛЛЮСТРАЦИИ — декоративные рисунки Хаба, ZaliCoin и пустых списков.
    // Дорогие в отрисовке (SVG-маска): на слабых телефонах переход Хаб ↔ ZaliCoin
    // давал до 80% рывков. Поэтому тумблер, а не безусловное скрытие; правила —
    // `body[data-decor-art="off"]` в web/style.css.
    // ============================================================

    decorArtStorageKey() {
        return 'zali_decor_art_v1';
    }

    // Без явного выбора: на Android-оболочке выключено (там это и тормозило),
    // везде остальное — включено.
    defaultDecorArt() {
        return this.nativeBridge?.()?.transport !== 'android';
    }

    loadDecorArt() {
        try {
            const raw = localStorage.getItem(this.decorArtStorageKey());
            if (raw === '1') return true;
            if (raw === '0') return false;
        } catch (e) { /* без хранилища — по умолчанию */ }
        return this.defaultDecorArt();
    }

    saveDecorArt(enabled) {
        this.decorArt = !!enabled;
        try {
            localStorage.setItem(this.decorArtStorageKey(), this.decorArt ? '1' : '0');
        } catch (e) {}
        this.applyDecorArt();
    }

    // Расстановка сообщений: свои справа (по умолчанию) или все вдоль левого края.
    // Правила — `body[data-msg-side="one"]` в web/style.css.
    msgOneSideStorageKey() {
        return 'zali_msg_one_side_v1';
    }

    loadMsgOneSide() {
        try {
            return localStorage.getItem(this.msgOneSideStorageKey()) === '1';
        } catch (e) { return false; }
    }

    saveMsgOneSide(enabled) {
        this.msgOneSide = !!enabled;
        try {
            localStorage.setItem(this.msgOneSideStorageKey(), this.msgOneSide ? '1' : '0');
        } catch (e) {}
        this.applyMsgOneSide();
        // Аватары у своих сообщений появляются/исчезают — нужна перерисовка ленты.
        this.renderMessages?.();
    }

    // Плитка участника звонка в цвет его аватара (voice_tint.js). По умолчанию выключено
    // (просьба 2026-12-23), на телефоне не действует — там у людей нет карточек.
    voiceTintStorageKey() {
        return 'zali_voice_tint_v1';
    }

    loadVoiceTint() {
        try {
            return localStorage.getItem(this.voiceTintStorageKey()) === '1';
        } catch (e) { return false; }
    }

    saveVoiceTint(enabled) {
        this.voiceTint = !!enabled;
        try {
            localStorage.setItem(this.voiceTintStorageKey(), this.voiceTint ? '1' : '0');
        } catch (e) {}
        this.applyVoiceTint();
    }

    applyVoiceTint() {
        if (typeof this.voiceTint !== 'boolean') this.voiceTint = this.loadVoiceTint();
        const toggle = document.getElementById('inputVoiceTint');
        if (toggle) toggle.checked = this.voiceTint;
        this.applyVoiceTileTints?.();
    }

    // Волна голоса — по краю плитки, а не вокруг аватара (voice_waves.js). По умолчанию выключено.
    voiceWaveEdgeStorageKey() {
        return 'zali_voice_wave_edge_v1';
    }

    loadVoiceWaveEdge() {
        try {
            return localStorage.getItem(this.voiceWaveEdgeStorageKey()) === '1';
        } catch (e) { return false; }
    }

    saveVoiceWaveEdge(enabled) {
        this.voiceWaveEdge = !!enabled;
        try {
            localStorage.setItem(this.voiceWaveEdgeStorageKey(), this.voiceWaveEdge ? '1' : '0');
        } catch (e) {}
        this.applyVoiceWaveEdge();
    }

    applyVoiceWaveEdge() {
        if (typeof this.voiceWaveEdge !== 'boolean') this.voiceWaveEdge = this.loadVoiceWaveEdge();
        const toggle = document.getElementById('inputVoiceWaveEdge');
        if (toggle) toggle.checked = this.voiceWaveEdge;
        this.applyVoiceWaveShape?.();
    }

    applyMsgOneSide() {
        if (typeof this.msgOneSide !== 'boolean') this.msgOneSide = this.loadMsgOneSide();
        document.body?.setAttribute('data-msg-side', this.msgOneSide ? 'one' : 'split');
        const toggle = document.getElementById('inputMsgOneSide');
        if (toggle) toggle.checked = this.msgOneSide;
    }

    // «Спокойный фон» всегда включён: фон почти чёрный и нейтральный в любой схеме
    // (CSS: body[data-calm-bg="on"]). «Подкраска фона» добавляет примесь акцента
    // схемы (CSS: body[data-calm-tint="on"]); выключена по умолчанию.
    // Хранится на устройстве, как «Иллюстрации».
    loadCalmTint() {
        try { return localStorage.getItem('zali_calm_bg_tint_v1') === '1'; } catch (e) { return false; }
    }

    saveCalmTint(enabled) {
        this.calmTint = !!enabled;
        try { localStorage.setItem('zali_calm_bg_tint_v1', this.calmTint ? '1' : '0'); } catch (e) { /* без хранилища */ }
        this.applyCalmBg();
    }

    applyCalmBg() {
        if (typeof this.calmTint !== 'boolean') this.calmTint = this.loadCalmTint();
        document.body?.setAttribute('data-calm-bg', 'on');
        document.body?.setAttribute('data-calm-tint', this.calmTint ? 'on' : 'off');
        const tintToggle = document.getElementById('inputCalmTint');
        if (tintToggle) tintToggle.checked = this.calmTint;
        // Подкраска меняет цвет холста — окно оболочки (фон под WebView) за ним.
        this.bus?.send?.('zali_styler:sync_native_appearance');
    }

    applyDecorArt() {
        if (typeof this.decorArt !== 'boolean') this.decorArt = this.loadDecorArt();
        document.body?.setAttribute('data-decor-art', this.decorArt ? 'on' : 'off');
        const toggle = document.getElementById('inputDecorArt');
        if (toggle) toggle.checked = this.decorArt;
    }

    // «Держать экраны готовыми» (телефон): Хаб, ZaliCoin и открытая однажды Карта стоят за краем
    // нарисованными, а не гаснут (style.css: data-warm-screens). Только это устройство: дело в его памяти.
    loadWarmScreens() {
        try { return localStorage.getItem('zali_warm_screens_v1') !== '0'; } catch (e) { return true; }
    }

    saveWarmScreens(enabled) {
        this.warmScreens = !!enabled;
        try { localStorage.setItem('zali_warm_screens_v1', this.warmScreens ? '1' : '0'); } catch (e) { /* без хранилища */ }
        this.applyWarmScreens();
    }

    applyWarmScreens() {
        if (typeof this.warmScreens !== 'boolean') this.warmScreens = this.loadWarmScreens();
        document.body?.setAttribute('data-warm-screens', this.warmScreens ? 'on' : 'off');
        const toggle = document.getElementById('inputWarmScreens');
        if (toggle) toggle.checked = this.warmScreens;
    }

    voiceTraceStorageKey() {
        return 'zali_voice_trace_enabled_v1';
    }

    loadVoiceTraceEnabled() {
        try {
            return localStorage.getItem(this.voiceTraceStorageKey()) === '1';
        } catch (e) {
            return false;
        }
    }

    saveVoiceTraceEnabled(enabled) {
        this.voiceTraceEnabled = !!enabled;
        try {
            localStorage.setItem(this.voiceTraceStorageKey(), this.voiceTraceEnabled ? '1' : '0');
        } catch (e) {}
        this.applyVoiceTraceEnabled();
    }

    applyVoiceTraceEnabled() {
        const toggle = document.getElementById('inputVoiceTrace');
        if (toggle) toggle.checked = !!this.voiceTraceEnabled;
        if (!this.voiceTraceEnabled && this.voice) {
            this.voice.traceLines = [];
        }
        if (typeof this.renderVoicePanel === 'function') {
            this.renderVoicePanel();
        }
    }

    // ============================================================
    // AUDIO DEVICE + VOLUME PREFERENCES — mic/speaker selection and playback
    // volume (master + per-contact). Device/volume choices persist across
    // sessions in localStorage; the actual WebAudio gain nodes they drive
    // live on this.voice and only exist while a call is active.
    // ============================================================

    audioPrefsStorageKey() {
        return 'zali_audio_prefs_v1';
    }

    loadAudioPrefs() {
        const fallback = { micDeviceId: '', bluetoothMic: false, speakerDeviceId: '', masterVolumePercent: 100, notificationVolumePercent: 100, peerVolumePercents: {}, screenVolumePercents: {}, voiceProcessing: null, voiceFx: this.sanitizeVoiceFx(null), messageSound: '', ringtone: '', voiceSounds: true, spatialVoices: false, spatialSpread: 0, duckScreen: true, subVolumes: { outside: 0, inside: 30 }, zoneVolumes: {} };
        try {
            const raw = localStorage.getItem(this.audioPrefsStorageKey());
            if (!raw) return fallback;
            const parsed = JSON.parse(raw);
            return {
                micDeviceId: String(parsed?.micDeviceId || ''),
                // Микрофон Bluetooth-гарнитуры выбран осознанно (pickAudioInputDevice).
                bluetoothMic: parsed?.bluetoothMic === true,
                speakerDeviceId: String(parsed?.speakerDeviceId || ''),
                masterVolumePercent: Number.isFinite(parsed?.masterVolumePercent) ? Math.max(0, Math.min(200, parsed.masterVolumePercent)) : 100,
                // Отдельная от masterVolumePercent громкость: та живёт на графе
                // звонка (remote <audio>.volume), эта — на synth-графе звука
                // уведомлений (soundBus). Один и тот же процент на оба означал
                // бы, что звонок и звук нового сообщения нельзя развести.
                notificationVolumePercent: Number.isFinite(parsed?.notificationVolumePercent) ? Math.max(0, Math.min(200, parsed.notificationVolumePercent)) : 100,
                peerVolumePercents: (parsed?.peerVolumePercents && typeof parsed.peerVolumePercents === 'object') ? parsed.peerVolumePercents : {},
                // Громкость звука ЧУЖОЙ ДЕМОНСТРАЦИИ — отдельно от голоса того же человека.
                // null — «как принято на платформе» (см. voiceProcessingEnabled).
                voiceProcessing: typeof parsed?.voiceProcessing === 'boolean' ? parsed.voiceProcessing : null,
                // Тонкая настройка обработки: отдельные эхо/шум/AGC и параметры шумодава, затвора, AGC.
                voiceFx: this.sanitizeVoiceFx(parsed?.voiceFx),
                screenVolumePercents: (parsed?.screenVolumePercents && typeof parsed.screenVolumePercents === 'object') ? parsed.screenVolumePercents : {},
                // Выбранные звук сообщения и рингтон (interface/sounds.js); '' — по умолчанию.
                messageSound: typeof parsed?.messageSound === 'string' ? parsed.messageSound : '',
                ringtone: typeof parsed?.ringtone === 'string' ? parsed.ringtone : '',
                // Звуки голосового канала (заход, демонстрация); по умолчанию включены.
                voiceSounds: parsed?.voiceSounds !== false,
                // Голоса собеседников разнесены по панораме (voicePan); по умолчанию ВЫКЛЮЧЕНО (2026-12-17).
                spatialVoices: parsed?.spatialVoices === true,
                // Как далеко голоса разнесены, % шкалы ползунка (0 — все по центру).
                spatialSpread: Number.isFinite(parsed?.spatialSpread) ? Math.max(0, Math.min(100, parsed.spatialSpread)) : 0,
                // Звук чужой демонстрации тише, пока говорят (voice_mix.js); по умолчанию включено.
                duckScreen: parsed?.duckScreen !== false,
                // Подканалы: громкость «чужой» зоны, % (outside — подканалы, пока я в основном
                // канале; inside — основной канал, пока я в подканале). Только локально.
                subVolumes: {
                    outside: Number.isFinite(parsed?.subVolumes?.outside) ? Math.max(0, Math.min(100, parsed.subVolumes.outside)) : 0,
                    inside: Number.isFinite(parsed?.subVolumes?.inside) ? Math.max(0, Math.min(100, parsed.subVolumes.inside)) : 30,
                },
                // Громкость КОНКРЕТНОЙ зоны (основной канал — ключ '', подканал — его имя), %.
                // Перекрывает общие outside/inside для этой зоны; не задана — они же.
                zoneVolumes: Object.fromEntries(Object.entries(parsed?.zoneVolumes && typeof parsed.zoneVolumes === 'object' ? parsed.zoneVolumes : {})
                    .filter(([, v]) => Number.isFinite(v)).slice(0, 64)
                    .map(([k, v]) => [String(k).slice(0, 32), Math.max(0, Math.min(100, v))])),
            };
        } catch (e) {
            return fallback;
        }
    }

    saveAudioPrefs() {
        try {
            localStorage.setItem(this.audioPrefsStorageKey(), JSON.stringify(this.audioPrefs));
        } catch (e) {}
    }

    getPeerVolumePercent(peer) {
        const name = String(peer || '').trim();
        if (!name) return 100;
        const value = this.audioPrefs?.peerVolumePercents?.[name];
        return Number.isFinite(value) ? Math.max(0, Math.min(200, value)) : 100;
    }

    setPeerVolumePercent(peer, percent) {
        const name = String(peer || '').trim();
        if (!name) return;
        const clamped = Math.max(0, Math.min(200, Math.round(Number(percent) || 0)));
        this.audioPrefs.peerVolumePercents[name] = clamped;
        this.saveAudioPrefs();
        this.applyPeerVolume(name);
    }

    setMasterVolumePercent(percent) {
        const clamped = Math.max(0, Math.min(200, Math.round(Number(percent) || 0)));
        this.audioPrefs.masterVolumePercent = clamped;
        this.saveAudioPrefs();
        this.applyMasterVolume();
        const label = document.getElementById('masterVolumeValue');
        if (label) label.textContent = `${clamped}%`;
    }

    notificationVolumeFactor() {
        const percent = Number.isFinite(this.audioPrefs?.notificationVolumePercent) ? this.audioPrefs.notificationVolumePercent : 100;
        return Math.max(0, Math.min(2, percent / 100));
    }

    setNotificationVolumePercent(percent) {
        const clamped = Math.max(0, Math.min(200, Math.round(Number(percent) || 0)));
        this.audioPrefs.notificationVolumePercent = clamped;
        this.saveAudioPrefs();
        this.applyNotificationVolume();
        const label = document.getElementById('notificationVolumeValue');
        if (label) label.textContent = `${clamped}%`;
    }

    // soundBus() кеширует узел master на этом графе, поэтому смена настройки
    // между двумя звуками не пересоздаёт граф — она обязана дотянуться до
    // уже существующего gain-узла и переставить его прямо во время игры.
    applyNotificationVolume() {
        const bus = this.sound?.bus;
        // Прямое присваивание, а не setValueAtTime(..., ctx.currentTime): это
        // не звуковая автоматизация внутри ноты (там нужна точность до сэмпла
        // при currentTime), а мгновенная реакция на слайдер настроек — и на
        // движке, где currentTime не продвигается, пока рендер-граф не
        // "тикнул", запланированное на "сейчас" значение молча не подхватится.
        if (bus?.master) bus.master.gain.value = 0.9 * this.notificationVolumeFactor();
        // Вторая ветка того же графа — выход готовых буферов (soundDirectBus).
        if (bus?.direct) bus.direct.gain.value = 0.5 * this.notificationVolumeFactor();
        if (bus?.directTee) bus.directTee.gain.value = 0.5 * this.notificationVolumeFactor();
    }

    // Общий множитель громкости собеседника: ползунок человека × общий, 0…4 (по 200 % у
    // обоих). У HTMLMediaElement.volume потолок 1.0, поэтому всё, что выше, — усиление
    // через WebAudio (applyRemoteBoost); ниже или равно 1 играет сам <audio>, как и раньше.
    remoteVolumeFactor(peer) {
        // × автовыравнивание голоса (voice_media.js, updateRemoteAutoLevel): тихий собеседник
        // поднимается до общего уровня, громкий опускается. Потолок с ним — 10 (×4 ползунков
        // хватает только на ручное усиление, тихий микрофон просит до +20 дБ).
        const auto = this.remoteAutoGain?.(peer) ?? 1;
        return Math.max(0, Math.min(10, this.remoteUserFactor(peer) * auto));
    }

    // Только то, что выбрал человек: ползунки и зона, без автовыравнивания. В графе они стоят по
    // разные стороны компрессора (applyRemoteBoost).
    remoteUserFactor(peer) {
        const peerPercent = this.getPeerVolumePercent(peer);
        const masterPercent = Number.isFinite(this.audioPrefs.masterVolumePercent) ? this.audioPrefs.masterVolumePercent : 100;
        return Math.max(0, (peerPercent / 100) * (masterPercent / 100) * this.subZoneFactor(peer));
    }

    // Подканалы (voice_ui.js): человек в другой зоне, чем мы, слышен на выбранной громкости
    // зоны — из основного канала подканал (по умолчанию 0 %), из подканала всё остальное (30 %).
    subVolumePercent(kind) {
        const v = this.audioPrefs?.subVolumes?.[kind];
        return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : (kind === 'inside' ? 30 : 0);
    }

    setSubVolumePercent(kind, percent) {
        if (!this.audioPrefs || (kind !== 'inside' && kind !== 'outside')) return;
        this.audioPrefs.subVolumes = { ...(this.audioPrefs.subVolumes || {}), [kind]: Math.max(0, Math.min(100, Math.round(Number(percent) || 0))) };
        this.saveAudioPrefs();
        this.applyAllRemoteBoost();
        // Процент рядом с группой слева в списке канала — тот же.
        if (this.S?.navMode === 'servers') this.renderServers?.();
    }

    // Громкость зоны (основной канал — '', подканал — имя) для слушателя из зоны `listener`, %:
    // выбранная вручную для этой зоны; иначе — общие outside (слушаем из основного) / inside
    // (слушаем из подканала). Ползунок зоны — это громкость её ИЗВНЕ.
    zoneHeardPercent(zone, listener) {
        const own = this.audioPrefs?.zoneVolumes?.[String(zone || '')];
        if (Number.isFinite(own)) return Math.max(0, Math.min(100, own));
        return this.subVolumePercent(String(listener || '') === '' ? 'outside' : 'inside');
    }

    // Как слышна зона мне сейчас: своя — всегда на полную (внутри зоны все слышат друг друга,
    // ползунок на неё не действует), чужая — по её громкости извне.
    zoneVolumePercent(zone) {
        const z = String(zone || '');
        const mine = String(this.voice?.subChannel || '');
        if (z === mine) return 100;
        return this.zoneHeardPercent(z, mine);
    }

    // Значение ползунка зоны: громкость её извне. Из самой зоны показываем то, что услышал бы
    // посторонний: основной канал — из подканала, подканал — из основного.
    zoneSliderPercent(zone) {
        const z = String(zone || '');
        const mine = String(this.voice?.subChannel || '');
        return this.zoneHeardPercent(z, z === mine ? (z === '' ? 'sub' : '') : mine);
    }

    setZoneVolumePercent(zone, percent) {
        if (!this.audioPrefs) return;
        const z = String(zone || '').slice(0, 32);
        const next = { ...(this.audioPrefs.zoneVolumes || {}) };
        next[z] = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
        // Подканалов, которых давно нет, копить не нужно: держим не больше 64 записей.
        const keys = Object.keys(next);
        if (keys.length > 64) delete next[keys.find(k => k !== z)];
        this.audioPrefs.zoneVolumes = next;
        this.saveAudioPrefs();
        this.applyAllRemoteBoost();
        if (this.S?.navMode === 'servers') this.renderServers?.();
    }

    subZoneFactor(peer) {
        if (String(this.voice?.roomType || '') !== 'channel') return 1;
        const theirs = String(this.voice?.memberStates?.[String(peer || '').trim().toLowerCase()]?.sub || '');
        return this.zoneVolumePercent(theirs) / 100;
    }

    effectiveRemoteVolume(peer) {
        return Math.min(1, this.remoteVolumeFactor(peer));
    }

    // Усиление выше 100 %. Голос собеседника по-прежнему играет из своего <audio> — это
    // основной путь, и он не зависит от графа: нет контекста, он не «running» или граф
    // упал — человек слышит собеседника на 100 %, а не тишину. Только когда усиление
    // реально собрано, элемент замолкает (volume 0), а тот же поток через
    // MediaStreamSource → усиление → компрессор-ограничитель → выход играет громче.
    // Ограничитель нужен, чтобы 200 % не превращались в хрип на пиках.
    // ── Голоса по панораме (2026-12-14, «улучши различение людей друг от друга») ──
    // Когда говорят двое-трое разом, голоса из одной точки сливаются; разнесённые влево-
    // вправо мозг разделяет сам (эффект «коктейльной вечеринки»), в наушниках — сразу.
    // Места — по алфавиту имён, равномерно в ±SPREAD: у двоих −0,25/+0,25, у троих
    // −0,35/0/+0,35. Крайних не ставим в одно ухо: на колонках и в одном наушнике голос не
    // должен пропадать. Один собеседник — по центру, как раньше.
    // 2026-12-17: было ±0,4 и ±0,5 (дальнее ухо тише на 6–8 дБ) — «кого-то слышно только в
    // одном ухе / сильно громче»; теперь дальнее ухо тише на 3,6 и 5 дБ. Выключатель —
    // настройки звука и меню человека в звонке (toggleSpatialVoices).
    // Сила разноса — ползунок `spatialSpread` 0…100 %: крайнее место у троих и больше —
    // ±0,00875 за процент (40 % = ±0,35), у двоих — ×5/7 (40 % = ±0,25). По умолчанию 0 % (2026-12-17): сначала все по центру.
    static get VOICE_PAN_PER_PERCENT() { return 0.00875; }
    static get VOICE_PAN_PAIR_RATIO() { return 5 / 7; }
    static get VOICE_SPREAD_DEFAULT() { return 0; }

    spatialSpreadPercent() {
        const v = this.audioPrefs?.spatialSpread;
        return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : ZaliInterface.VOICE_SPREAD_DEFAULT;
    }

    setSpatialSpreadPercent(percent) {
        if (!this.audioPrefs) return;
        this.audioPrefs.spatialSpread = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
        this.saveAudioPrefs();
        this.applyAllRemoteBoost();
        this.renderSpatialSpread();
    }

    // Крайнее место для `count` собеседников (0 — один или разнос выключен).
    spatialSpreadFor(count) {
        if (count < 2) return 0;
        const base = this.spatialSpreadPercent() * ZaliInterface.VOICE_PAN_PER_PERCENT;
        return count === 2 ? base * ZaliInterface.VOICE_PAN_PAIR_RATIO : base;
    }

    // Ползунок и полукруг в настройках звука: слушатель внизу, дуга — от левого уха до
    // правого, точки — места трёх собеседников при текущей силе разноса.
    renderSpatialSpread() {
        const on = this.spatialVoicesEnabled();
        const pct = this.spatialSpreadPercent();
        const input = document.getElementById('inputSpatialSpread');
        if (input) { input.value = String(pct); input.disabled = !on; }
        const label = document.getElementById('spatialSpreadValue');
        if (label) label.textContent = on ? `${pct}%` : 'выкл.';
        const box = document.getElementById('spatialSpreadBox');
        if (box) box.classList.toggle('is-off', !on);
        const spread = on ? this.spatialSpreadFor(3) : 0;
        const R = 96, cx = 120, cy = 112;
        const pt = (pan) => { const a = pan * Math.PI / 2; return [cx + R * Math.sin(a), cy - R * Math.cos(a)]; };
        const seg = document.getElementById('spatialArcSeg');
        if (seg) {
            const [x1, y1] = pt(-spread);
            const [x2, y2] = pt(spread);
            seg.setAttribute('d', spread > 0 ? `M${x1.toFixed(1)} ${y1.toFixed(1)} A${R} ${R} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}` : '');
        }
        for (const [id, k] of [['spatialDotL', -1], ['spatialDotC', 0], ['spatialDotR', 1]]) {
            const dot = document.getElementById(id);
            if (dot) dot.style.transform = `rotate(${(k * spread * 90).toFixed(1)}deg)`;
        }
    }

    // Компрессор голосов: порог −24 дБFS, колено 12, 3:1. Его собственная компенсация на
    // тихом сигнале — +7,2 дБ (замер OfflineAudioContext в Chromium 2026-12-17: ровно 7,20 дБ от
    // −70 до −24 дБFS; −0,4 дБ на пиках −6 дБFS, −3,7 дБ на −1 дБFS); её убираем на входе уровня,
    // чтобы тихий и обычный голос играли как раньше, а сжимались только пики.
    static get VOICE_COMP_THRESHOLD_DB() { return -24; }
    static get VOICE_COMP_MAKEUP() { return 10 ** (7.2 / 20); }

    spatialVoicesEnabled() {
        return this.audioPrefs?.spatialVoices === true;
    }

    setSpatialVoicesEnabled(enabled) {
        if (!this.audioPrefs) return;
        this.audioPrefs.spatialVoices = !!enabled;
        this.saveAudioPrefs();
        this.applyAllRemoteBoost();
        this.renderSpatialSpread();
    }

    voicePan(peer) {
        if (!this.spatialVoicesEnabled()) return 0;
        const names = Array.from(this.voice?.remoteAudios?.keys() || []).sort((a, b) => a.localeCompare(b));
        const i = names.indexOf(String(peer || '').trim());
        if (names.length < 2 || i < 0) return 0;
        const spread = this.spatialSpreadFor(names.length);
        return Math.round((-spread + (2 * spread * i) / (names.length - 1)) * 100) / 100;
    }

    // Состав сменился (вошёл/вышел) — места пересчитываются у всех.
    applyAllRemoteBoost() {
        this.syncVoiceOutputChannels(this.voice?.audioContext);
        for (const peer of this.voice?.remoteAudios?.keys() || []) this.applyRemoteBoost(peer);
    }

    applyRemoteBoost(peer) {
        const name = String(peer || '').trim();
        const audio = this.voice.remoteAudios.get(name);
        if (!audio) { this.releaseRemoteBoost(name); return; }
        const factor = this.remoteVolumeFactor(name);
        const pan = this.voicePan(name);
        const ctx = this.voice.audioContext;
        const meter = this.voice.meterRemote?.get(name);
        // Граф (моно-свод → панорама → компрессор → уровень → ограничитель) играет голос в любом
        // звонке, а не только при усилении выше 100 %: без него не было бы ни сведения в моно (у
        // собеседника с мёртвым каналом стерео-микрофона голос шёл бы в одно ухо), ни
        // компрессора. Но граф — второй путь, поэтому он берётся, лишь если: анализатор того же
        // источника уже слышал звук (`meter.alive`, updateRemoteAutoLevel — иначе тишина графа
        // заменила бы живой <audio>), и выбранные динамики графу доступны (без
        // AudioContext.setSinkId, как в WebKit, граф играл бы в системные по умолчанию).
        const sinkOk = !this.audioPrefs?.speakerDeviceId || typeof ctx?.setSinkId === 'function';
        // `graphDead` — источник графа молчит при живом RTP (diagnostics.js: reportVoiceAudioHealth):
        // тогда играет только <audio> (усиление выше 100 % в этом случае недоступно).
        const graphOk = !!meter?.alive && sinkOk && !meter?.graphDead;
        const wanted = (factor > 1 || graphOk) && !!ctx && !!meter?.source && !meter?.graphDead;
        if (wanted && ctx.state === 'suspended') ctx.resume?.().catch(() => {});
        if (!wanted || ctx.state !== 'running') {
            this.releaseRemoteBoost(name);
            this.setRemoteElementVolume(audio, Math.min(1, factor));
            this.watchBoostContext(ctx);
            return;
        }
        const boosts = this.voice.remoteBoost || (this.voice.remoteBoost = new Map());
        let node = boosts.get(name);
        let makeup = node?.makeup || 1;
        if (!node || node.source !== meter.source || node.ctx !== ctx) {
            this.releaseRemoteBoost(name);
            try {
                const gain = ctx.createGain();
                // Сначала в моно: декодер WebRTC отдаёт голос двумя одинаковыми каналами, а
                // StereoPanner на стерео не двигает звук, а перекладывает один канал в другой. Свод
                // нужен и без панорамы: у стерео-микрофона, у которого звучит один канал, голос
                // иначе слышен только в одном ухе.
                gain.channelCount = 1;
                gain.channelCountMode = 'explicit';
                gain.channelInterpretation = 'speakers';
                // Тембр: гул и «бубнение» долой, глухому микрофону — согласные (voice_mix.js).
                const tone = this.createVoiceTone(ctx);
                const panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
                // Компрессор выравнивает людей между собой: крик и громкий микрофон прижимаются,
                // обычная речь почти не затрагивается. До уровня собеседника (`level`), поэтому
                // ползунок 200 % не сжимается им, а ловится ограничителем.
                const comp = ctx.createDynamicsCompressor();
                comp.threshold.value = ZaliInterface.VOICE_COMP_THRESHOLD_DB;
                comp.knee.value = 12;
                comp.ratio.value = 3;
                comp.attack.value = 0.01;
                comp.release.value = 0.25;
                const level = ctx.createGain();
                const limiter = ctx.createDynamicsCompressor();
                limiter.threshold.value = -3;
                limiter.knee.value = 0;
                limiter.ratio.value = 20;
                // DynamicsCompressor сам добавляет «компенсацию» (на 0 дБFS выход −2,85 дБ →
                // ×1,22): без поправки уровень скачком вырос бы на 22 % при первом проценте
                // выше 100. Формула из спецификации: (1 / усиление на полной шкале) ^ 0,6.
                const fullRange = 10 ** ((-3 + (0 - -3) / 20) / 20);
                makeup = (1 / fullRange) ** 0.6;
                limiter.attack.value = 0.002;
                limiter.release.value = 0.12;
                meter.source.connect(gain);
                let tail = gain;
                if (tone) { tail.connect(tone.input); tail = tone.output; }
                if (panner) { tail.connect(panner); tail = panner; }
                tail.connect(comp); comp.connect(level); level.connect(limiter);
                limiter.connect(this.voiceMixBus(ctx));
                node = { ctx, source: meter.source, gain, tone, clarityDb: 0, panner, comp, level, limiter, makeup: makeup };
                boosts.set(name, node);
                this.voiceTrace?.('remote-boost-on', { peer: name, factor: Math.round(factor * 100) / 100 }, 'INFO');
            } catch (error) {
                this.voiceTrace?.('remote-boost-failed', { peer: name, error: error?.message || String(error) }, 'WARN');
                audio.volume = 1;
                return;
            }
        }
        // «Звук» (deafen) глушит и усиленный путь: элемент молчит сам, граф — нулём.
        // Равномощная панорама: по центру каждый канал −3 дБ, сбоку ближний — громче. Делим на
        // ближний канал, чтобы со стороны собеседника голос звучал, как без панорамы.
        const placed = node.panner && graphOk ? pan : 0;
        const near = node.panner ? Math.max(Math.cos((placed + 1) * Math.PI / 4), Math.sin((placed + 1) * Math.PI / 4)) : 1;
        if (node.panner) {
            // Новый участник сдвигает места посреди фразы — переезд за ~0,3 с, без скачка.
            if (node.pan === undefined) node.panner.pan.value = placed;
            else if (node.pan !== placed) node.panner.pan.setTargetAtTime(placed, ctx.currentTime, 0.1);
        }
        // Автовыравнивание — ДО компрессора, ползунки — после. Пока оно стояло после, громкий микрофон
        // сперва прижимал компрессор, а потом его же ещё и убавляли: −10 дБFS звучал на 8,5 дБ тише
        // микрофона с −36 (замер 2026-12-23). До компрессора все приходят к нему одинаковыми.
        const auto = this.remoteAutoGain?.(name) ?? 1;
        const level = this.voice.deafened ? 0 : this.remoteUserFactor(name) * this.voiceDeviceBoost() / node.makeup / ZaliInterface.VOICE_COMP_MAKEUP / near;
        // Громкость двигается посреди слова: ступенькой это треск, поэтому ~40 мс. В ноль («Звук»,
        // ползунок) — затухание на −40 дБ за ~230 мс: быстрее слышно как обрыв.
        const glide = (param, key, value) => {
            if (node[key] === undefined) param.value = value;
            else if (node[key] !== value) param.setTargetAtTime(value, ctx.currentTime, value === 0 ? 0.05 : 0.015);
            node[key] = value;
        };
        glide(node.gain.gain, 'autoTo', auto);
        glide(node.level.gain, 'levelTo', level);
        this.applyVoiceTone(name);
        if (node.pan !== placed) {
            node.pan = placed;
            this.voiceTrace?.('remote-pan', { peer: name, pan: placed }, 'INFO');
        }
        // Играет граф. Затухание элемента, начатое до него, иначе вернуло бы громкость назад.
        this.stopMediaFade(audio);
        audio.volume = 0;
        audio.muted = !!this.voice.deafened;
        this.watchBoostContext(ctx);
    }

    // Контекст остановили/запустили (сон, смена устройства, жест) — усиление пересобирается
    // или честно откатывается на элемент. Один слушатель на контекст.
    watchBoostContext(ctx) {
        if (!ctx || ctx.__zaliBoostWatched) return;
        ctx.__zaliBoostWatched = true;
        ctx.addEventListener?.('statechange', () => {
            for (const peer of this.voice.remoteAudios.keys()) this.applyRemoteBoost(peer);
        });
    }

    releaseRemoteBoost(peer) {
        const name = String(peer || '').trim();
        const node = this.voice.remoteBoost?.get(name);
        if (!node) return;
        try { node.source.disconnect(node.gain); } catch (e) {}
        try { node.gain.disconnect(); } catch (e) {}
        for (const part of [node.tone?.low, node.tone?.mud, node.tone?.clarity]) {
            try { part?.disconnect(); } catch (e) {}
        }
        try { node.panner?.disconnect(); } catch (e) {}
        try { node.comp?.disconnect(); } catch (e) {}
        try { node.level?.disconnect(); } catch (e) {}
        try { node.limiter.disconnect(); } catch (e) {}
        this.voice.remoteBoost.delete(name);
    }

    releaseAllRemoteBoost() {
        for (const peer of Array.from(this.voice.remoteBoost?.keys() || [])) this.releaseRemoteBoost(peer);
    }

    applyMasterVolume() {
        for (const peer of this.voice.remoteAudios.keys()) this.applyPeerVolume(peer);
        for (const peer of this.voice.remoteScreens.keys()) this.applyScreenVolume(peer);
    }

    // ── Звук чужой демонстрации экрана ────────────────────────────────────
    // Дорожка звука едет в том же MediaStream, что и картинка, и играет прямо из
    // <video> плитки. Шкала 0–100 %: у HTMLMediaElement.volume потолок 1.0,
    // «усилить» им нельзя (то же ограничение, что у effectiveRemoteVolume).
    getScreenVolumePercent(peer) {
        const name = String(peer || '').trim();
        const value = this.audioPrefs?.screenVolumePercents?.[name];
        return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 100;
    }

    setScreenVolumePercent(peer, percent) {
        const name = String(peer || '').trim();
        if (!name) return;
        if (!this.audioPrefs.screenVolumePercents) this.audioPrefs.screenVolumePercents = {};
        this.audioPrefs.screenVolumePercents[name] = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
        this.saveAudioPrefs();
        this.applyScreenVolume(name);
    }

    remoteScreenHasAudio(peer) {
        const stream = this.voice.remoteScreens.get(String(peer || '').trim())?.srcObject;
        return !!stream?.getAudioTracks?.().some(t => t.readyState === 'live');
    }

    // Звук включён, только когда: у потока есть звук, зритель уже нажал
    // «Смотреть» (до этого — размытое превью без звука), мы не «оглушены» и
    // ползунок/кнопка не выключили его.
    applyScreenVolume(peer) {
        const name = String(peer || '').trim();
        const video = this.voice.remoteScreens.get(name);
        if (!video) return;
        const percent = this.getScreenVolumePercent(name);
        const master = (this.audioPrefs.masterVolumePercent || 100) / 100;
        const userMuted = !!this.voice.screenMuted?.has(name);
        const silenced = !!this.voice.deafened || userMuted || percent === 0;
        if (!this.remoteScreenHasAudio(name) || !video.dataset.watching) {
            this.stopMediaFade(video);
            video.muted = true;
            return;
        }
        if (silenced) { this.fadeOutMedia(video); return; }
        this.stopMediaFade(video);
        video.volume = Math.max(0, Math.min(1, (percent / 100) * master * this.screenDuckFactor()));
        video.muted = false;
    }

    static get MEDIA_FADE_MS() { return 200; }

    // Элемент (<audio>, <video>) затихает и только потом глушится: `muted` сразу — это обрыв.
    // Громкость у элемента меняется ступенью, поэтому шаги по 10 мс и мелкие (квадрат — ровный
    // спад на слух). Уже тихий, остановленный или приглушённый глушится сразу.
    // `mute: false` — только громкость до нуля (ползунок): `muted` остаётся за «Звуком».
    fadeOutMedia(el, { mute = true } = {}) {
        if (el.__zaliFadeTimer) { el.__zaliFadeMute = el.__zaliFadeMute || mute; return; }
        const from = el.muted || el.paused ? 0 : Number(el.volume) || 0;
        if (from < 0.01) {
            if (mute) el.muted = true;
            else el.volume = 0;
            return;
        }
        const startedAt = performance.now();
        const tick = () => {
            const left = 1 - (performance.now() - startedAt) / ZaliInterface.MEDIA_FADE_MS;
            const next = left > 0 ? from * left * left : 0;
            el.volume = next;
            // iOS громкость элемента не меняет вовсе — ждать нечего, глушим сразу.
            if (next > 0 && Math.abs(el.volume - next) < 0.01) {
                el.__zaliFadeTimer = setTimeout(tick, 10);
                return;
            }
            el.__zaliFadeTimer = 0;
            if (!el.__zaliFadeMute) return;
            el.muted = true;
            el.volume = el.__zaliFadeFrom;
        };
        el.__zaliFadeFrom = from;
        el.__zaliFadeMute = mute;
        el.__zaliFadeTimer = setTimeout(tick, 0);
    }

    // Громкость <audio>, когда голос играет он, а не граф.
    setRemoteElementVolume(audio, volume) {
        // Затихает после «Звука»: новое значение понадобится, когда звук вернут.
        if (audio.__zaliFadeTimer && audio.__zaliFadeMute) { audio.__zaliFadeFrom = volume; return; }
        if (volume === 0) { this.fadeOutMedia(audio, { mute: false }); return; }
        this.stopMediaFade(audio);
        audio.volume = volume;
    }

    stopMediaFade(el) {
        if (!el?.__zaliFadeTimer) return;
        clearTimeout(el.__zaliFadeTimer);
        el.__zaliFadeTimer = 0;
        el.volume = el.__zaliFadeFrom;
    }

    applyPeerVolume(peer) {
        const name = String(peer || '').trim();
        const audio = this.voice.remoteAudios.get(name);
        if (audio) this.applyRemoteBoost(name);
    }

    async refreshAudioDeviceOptions() {
        const micSelect = document.getElementById('inputAudioMic');
        const speakerSelect = document.getElementById('inputAudioSpeaker');
        if (!micSelect && !speakerSelect) return;
        if (!navigator.mediaDevices?.enumerateDevices) return;
        try {
            // Device labels are only populated after a getUserMedia grant; until
            // then they just show as "Микрофон N" / "Динамики N" placeholders.
            const devices = await navigator.mediaDevices.enumerateDevices();
            let mics = devices.filter(d => d.kind === 'audioinput');
            // Микрофон захватывает оболочка — и список её (id устройств другие).
            if (this.nativeCaptureAvailable?.('mic')) {
                try {
                    const { audioinput } = await this.listNativeMediaDevices();
                    mics = audioinput.map(d => ({ deviceId: String(d.id || ''), label: d.label || '', bluetooth: d.bluetooth === true }));
                    this._bluetoothMicIds = new Set(mics.filter(d => d.bluetooth).map(d => d.deviceId));
                } catch (error) {
                    this.voiceTrace?.('native-device-list-failed', { error: error?.message || String(error) }, 'WARN');
                }
            }
            const speakers = devices.filter(d => d.kind === 'audiooutput');
            if (micSelect) {
                const current = this.audioPrefs.micDeviceId;
                micSelect.innerHTML = ['<option value="">Системный микрофон по умолчанию</option>']
                    .concat(mics.map((d, i) => `<option value="${this.esc(d.deviceId)}"${d.bluetooth ? ' data-hint="ухудшит звук в наушниках"' : ''}>${this.esc(d.label || `Микрофон ${i + 1}`)}</option>`))
                    .join('');
                micSelect.value = mics.some(d => d.deviceId === current) ? current : '';
            }
            if (speakerSelect) {
                const current = this.audioPrefs.speakerDeviceId;
                const supported = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
                speakerSelect.disabled = !supported;
                speakerSelect.innerHTML = ['<option value="">Системные динамики по умолчанию</option>']
                    .concat(speakers.map((d, i) => `<option value="${this.esc(d.deviceId)}">${this.esc(d.label || `Динамики ${i + 1}`)}</option>`))
                    .join('');
                speakerSelect.value = speakers.some(d => d.deviceId === current) ? current : '';
            }
        } catch (error) {
            this.voiceTrace?.('device-enumerate-failed', { error: error?.message || String(error) }, 'WARN');
        }
    }

    renderAudioDeviceSettings() {
        const volumeInput = document.getElementById('inputMasterVolume');
        if (volumeInput) volumeInput.value = String(this.audioPrefs.masterVolumePercent);
        const volumeLabel = document.getElementById('masterVolumeValue');
        if (volumeLabel) volumeLabel.textContent = `${this.audioPrefs.masterVolumePercent}%`;
        const spatial = document.getElementById('inputSpatialVoices');
        if (spatial) spatial.checked = this.spatialVoicesEnabled();
        this.renderSpatialSpread();
        const duck = document.getElementById('inputDuckScreen');
        if (duck) duck.checked = this.screenDuckEnabled();
        const processing = document.getElementById('inputVoiceProcessing');
        if (processing) {
            const flags = this.voiceFlags();
            processing.checked = flags.aec || flags.ns || flags.agc;
        }
        this.refreshAudioDeviceOptions();
        this.renderVoiceFxSettings();
    }

    renderNotificationVolumeSettings() {
        const volumeInput = document.getElementById('inputNotificationVolume');
        if (volumeInput) volumeInput.value = String(this.audioPrefs.notificationVolumePercent);
        const volumeLabel = document.getElementById('notificationVolumeValue');
        if (volumeLabel) volumeLabel.textContent = `${this.audioPrefs.notificationVolumePercent}%`;
        this.renderSoundSettings?.();
    }

    // ============================================================
    // Карточка «Автозапуск» (только Windows, capability `autostart`): запуск
    // свёрнутым в трей при входе в систему. Истина лежит в реестре, а не здесь:
    // автозапуск переключают ещё Диспетчер задач и установщик, поэтому при
    // каждом открытии настроек состояние спрашивается у оболочки
    // (apps/windows/src/native/autostart.rs).
    // ============================================================

    autostartSupported() {
        return this.hasNativeBridge() && this.nativeSupports('autostart');
    }

    async renderAutostartSettings() {
        const card = document.getElementById('autostartSettingsCard');
        if (!card) return;
        const supported = this.autostartSupported();
        card.hidden = !supported;
        if (!supported) return;
        this.applyAutostartStatus();
        if (this._autostartBusy) return;
        try {
            const res = await this.requestNativeAction({ type: NativeMessageTypes.AUTOSTART_REQUEST }, 5000);
            this._autostartStatus = res?.data || null;
            this._autostartError = '';
        } catch (error) {
            this._autostartError = error?.message || String(error);
        }
        this.applyAutostartStatus();
    }

    applyAutostartStatus() {
        const input = document.getElementById('inputAutostart');
        const text = document.getElementById('autostartStatusText');
        const status = this._autostartStatus;
        if (input) {
            input.checked = !!status?.enabled;
            input.disabled = !!this._autostartBusy || !status;
        }
        if (!text) return;
        if (this._autostartError) {
            text.textContent = `Автозапуск недоступен: ${this._autostartError}`;
        } else if (!status) {
            text.textContent = 'Проверяем…';
        } else if (status.blockedBySystem) {
            text.textContent = 'Автозапуск выключен в Диспетчере задач (вкладка «Автозагрузка»). Включите переключатель, чтобы вернуть его.';
        } else if (status.enabled) {
            text.textContent = 'После входа в Windows приложение запустится само и останется в трее. Закрыть его совсем можно через значок в трее → «Выход».';
        } else {
            text.textContent = 'Приложение не запускается само: пока вы его не откроете, сообщения и звонки не приходят.';
        }
    }

    // При сбое переключатель возвращается в прежнее положение: applyAutostartStatus
    // рисует последнее состояние, которое подтвердила оболочка, а не клик.
    async setAutostartFromSettings(enabled) {
        if (!this.autostartSupported() || this._autostartBusy) return;
        this._autostartBusy = true;
        this.applyAutostartStatus();
        try {
            const res = await this.requestNativeAction({ type: NativeMessageTypes.AUTOSTART_REQUEST, enabled: !!enabled }, 5000);
            this._autostartStatus = res?.data || this._autostartStatus;
            this._autostartError = '';
        } catch (error) {
            this._autostartError = error?.message || String(error);
        } finally {
            this._autostartBusy = false;
            this.applyAutostartStatus();
        }
    }

    // ============================================================
    // Карточка «Обновления» в настройках: текущая версия + ручная проверка.
    // Автопроверка (checkForAppUpdate, updates.js) идёт при каждом входе и
    // сама решает, показывать ли модалку; этой кнопке при этом ЕЩЁ нужно
    // самой сообщить результат — «версия последняя» — иначе тишина в ответ
    // на явный клик читалась бы как «не сработало».
    // ============================================================

    currentAppVersionLabel() {
        const version = String(window.__ZALI_NATIVE_APP_VERSION || '').trim();
        return version ? `v${version}` : 'веб-версия';
    }

    renderUpdateSettings() {
        const note = document.getElementById('appVersionNote');
        if (note) note.textContent = this.currentAppVersionLabel();
        const statusText = document.getElementById('appUpdateStatusText');
        const btn = document.getElementById('checkForUpdatesBtn');
        const supported = this.hasNativeBridge() && this.nativeSupports('appUpdate');
        if (btn) btn.disabled = !supported || !!this._checkingForUpdates;
        if (!statusText) return;
        if (this._checkingForUpdates) {
            statusText.textContent = 'Проверяем…';
            return;
        }
        if (!supported) {
            statusText.textContent = 'Проверка версии доступна в приложении для macOS, Windows и Android.';
            return;
        }
        const status = this.S.updateStatus || {};
        if (status.available) {
            statusText.textContent = `Доступно обновление v${status.version}. Открыть карточку в Хабе, чтобы установить.`;
        } else if (this._lastUpdateCheckFailed) {
            statusText.textContent = 'Не удалось проверить обновления — нет связи с сервером. Попробуйте ещё раз.';
        } else if (this._lastUpdateCheckAt) {
            statusText.textContent = 'У вас установлена последняя версия.';
        } else {
            statusText.textContent = 'Нажмите «Проверить обновления», чтобы узнать, есть ли новая версия.';
        }
    }

    // Обёртка над checkForAppUpdate() специально для явного клика: сама
    // функция молчит, если обновления нет (она рассчитана на тихую проверку
    // при каждом входе) — здесь же нужен видимый ответ на «не пришло
    // ничего», иначе кнопка выглядела бы сломанной.
    async checkForAppUpdateFromSettings() {
        if (this._checkingForUpdates) return;
        this._checkingForUpdates = true;
        this.renderUpdateSettings();
        // checkForAppUpdate() глотает сбои сети и сервера, поэтому «версия
        // последняя» можно показывать только после определённого ответа.
        let checked = false;
        try {
            checked = (await this.checkForAppUpdate()) === true;
        } finally {
            this._checkingForUpdates = false;
            this._lastUpdateCheckFailed = !checked;
            if (checked) this._lastUpdateCheckAt = Date.now();
            this.renderUpdateSettings();
        }
    }

    // WebKit на macOS (WKWebView — оболочки macOS) включает эхо-/шумоподавление
    // через системный аудиоблок VoiceProcessingIO. Пока он держит микрофон, другие
    // приложения слышат с него тишину или сильно придушенный звук, а выключение
    // звука у нас глушит вход системно. В Chromium (Windows, Android) подавление
    // программное и внутри процесса — там оно безвредно и остаётся включённым.
    isWebKitOnMac() {
        const ua = String(navigator.userAgent || '');
        return /Macintosh/.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);
    }

    // Явный выбор в настройках; иначе на WebKit/macOS подавление выключено, чтобы
    // не занимать микрофон системно, на остальных — включено.
    // Микрофон из оболочки (native_media.js) обрабатывает наш APM в core, без
    // системного VoiceProcessingIO, — там обработка безвредна и включена по умолчанию.
    // Это значение «по умолчанию» для эха/шума/AGC; каждый из трёх можно задать отдельно
    // (`voiceFlags`).
    voiceProcessingEnabled() {
        const pref = this.audioPrefs?.voiceProcessing;
        if (typeof pref === 'boolean') return pref;
        if (this.nativeCaptureAvailable?.('mic')) return true;
        return !this.isWebKitOnMac();
    }

    // Тонкая настройка обработки микрофона (настройки → «Обработка голоса»).
    // Диапазоны и значения по умолчанию — те же, что в core (`VoiceTuning`, audio_processing.rs):
    // по умолчанию звучит ровно то, что выбрано стендом.
    voiceFxControls() {
        return [
            { key: 'nsStrength', label: 'Сила шумоподавления', min: 0, max: 100, step: 5, def: 100, unit: '%', needs: 'ns', hint: 'Чем ниже, тем меньше шума срезается: фон остаётся, голос звучит естественнее' },
            { key: 'gateSensitivity', label: 'Чувствительность отсечения', min: 0, max: 100, step: 5, def: 50, unit: '%', needs: 'gate', hint: 'Выше — тихая речь и концы слов не отсекаются, но пропускается больше шума' },
            { key: 'gateHoldMs', label: 'Удержание после речи', min: 0, max: 1000, step: 50, def: 300, unit: ' мс', needs: 'gate', hint: 'Сколько отсечение остаётся открытым после слова — паузы между словами не рвутся' },
            { key: 'gateDepthDb', label: 'Глубина отсечения', min: 0, max: 60, step: 5, def: 40, unit: ' дБ', needs: 'gate', hint: 'Насколько тише становятся паузы. Под сильным шумом глубина уменьшается сама' },
            { key: 'voiceCompression', label: 'Сжатие голоса', min: 0, max: 100, step: 5, def: 100, unit: '%', needs: 'agc', hint: 'Выше — голос ровнее и не теряется на фоне игры, как в Discord; ниже — живее и выразительнее, громкое и тихое звучат как есть' },
            { key: 'agcTargetDb', label: 'Уровень голоса', min: -36, max: -12, step: 1, def: -18, unit: ' дБ', needs: 'agc', hint: 'К какой громкости выравнивается ваш голос; выше — собеседники слышат громче' },
        ];
    }

    sanitizeVoiceFx(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        const out = {
            aec: typeof src.aec === 'boolean' ? src.aec : null,
            ns: typeof src.ns === 'boolean' ? src.ns : null,
            agc: typeof src.agc === 'boolean' ? src.agc : null,
            gateEnabled: src.gateEnabled !== false,
            voiceFocus: src.voiceFocus !== false,
            // 2 — уровень голоса по умолчанию −18 (было −24). Старое сохранённое −24 — это
            // почти всегда не выбор человека, а прежнее значение по умолчанию: поднимаем.
            levelRev: 2,
        };
        for (const c of this.voiceFxControls()) {
            const v = Number(src[c.key]);
            out[c.key] = Number.isFinite(v) ? Math.max(c.min, Math.min(c.max, Math.round(v))) : c.def;
        }
        if (src.levelRev !== 2 && out.agcTargetDb === -24) out.agcTargetDb = -18;
        return out;
    }

    // Эффективные эхо/шум/AGC: явный выбор по каждому, иначе общий (`voiceProcessingEnabled`).
    voiceFlags() {
        const fx = this.audioPrefs?.voiceFx || {};
        const base = this.voiceProcessingEnabled();
        const pick = key => (typeof fx[key] === 'boolean' ? fx[key] : base);
        return { aec: pick('aec'), ns: pick('ns'), agc: pick('agc') };
    }

    // Параметры для оболочки (`options.tuning`; имена полей разбирают MediaController.swift и
    // media/format.rs). Браузерный getUserMedia их не знает — там только эхо/шум/AGC.
    voiceTuning() {
        const fx = this.sanitizeVoiceFx(this.audioPrefs?.voiceFx);
        return {
            nsStrength: fx.nsStrength,
            gateEnabled: fx.gateEnabled,
            gateSensitivity: fx.gateSensitivity,
            gateHoldMs: fx.gateHoldMs,
            gateDepthDb: fx.gateDepthDb,
            agcTargetDbfs: fx.agcTargetDb,
            voiceCompression: fx.voiceCompression,
            voiceFocus: fx.voiceFocus,
        };
    }

    // Ограничения захвата микрофона: устройство (если выбрано) + обработка.
    // strict — обязательные (`exact`) ограничения: на WebKit/macOS «желательное»
    // `echoCancellation: false` движок вправе проигнорировать и всё равно поднять
    // VoiceProcessingIO (в журнале macOS это CADefaultDeviceAggregate у WebKit.GPU);
    // `exact` либо отключает его, либо отказывает (OverconstrainedError) — и тогда
    // вызывающий откатывается на обычные.
    micAudioConstraints({ strict = false } = {}) {
        const flags = this.voiceFlags();
        const flag = value => (strict ? { exact: value } : value);
        const base = {
            echoCancellation: flag(flags.aec),
            noiseSuppression: flag(flags.ns),
            autoGainControl: flag(flags.agc),
            // Голос — моно: стерео-микрофон с одним живым каналом иначе уходит собеседнику в одно ухо.
            channelCount: { ideal: 1 },
        };
        return this.audioPrefs?.micDeviceId ? { ...base, deviceId: { exact: this.audioPrefs.micDeviceId } } : base;
    }

    // Общий выключатель: ставит все три сразу и снимает отдельный выбор по каждому.
    async setVoiceProcessing(enabled) {
        this.audioPrefs.voiceProcessing = !!enabled;
        this.audioPrefs.voiceFx = { ...this.sanitizeVoiceFx(this.audioPrefs.voiceFx), aec: null, ns: null, agc: null };
        await this.applyVoiceProcessing();
        this.renderVoiceFxSettings();
    }

    // Один из трёх (aec | ns | agc) отдельно.
    async setVoiceFlag(key, on) {
        if (!['aec', 'ns', 'agc'].includes(key)) return;
        this.audioPrefs.voiceFx = { ...this.sanitizeVoiceFx(this.audioPrefs.voiceFx), [key]: !!on };
        await this.applyVoiceProcessing();
        this.renderVoiceFxSettings();
    }

    // Параметр шумодава/затвора/AGC. Применяется к идущему микрофону на лету (без перезахвата),
    // частые события ползунка склеиваются в одну отправку.
    setVoiceFxValue(key, value) {
        const fx = this.sanitizeVoiceFx({ ...this.audioPrefs.voiceFx, [key]: value });
        this.audioPrefs.voiceFx = fx;
        this.saveAudioPrefs();
        clearTimeout(this._voiceFxPushTimer);
        this._voiceFxPushTimer = setTimeout(() => this.pushNativeVoiceProcessing(), 60);
    }

    resetVoiceFx() {
        this.audioPrefs.voiceFx = this.sanitizeVoiceFx(null);
        this.audioPrefs.voiceProcessing = null;
        void this.applyVoiceProcessing();
        this.renderVoiceFxSettings();
    }

    // Нативный микрофон: эхо/шум/AGC и параметры переключаются в оболочке на лету.
    pushNativeVoiceProcessing() {
        if (!(this.isNativeMediaStream?.(this.voice?.localStream) || this.nativeCaptureAvailable?.('mic'))) return false;
        this.setNativeVoiceProcessing(this.voiceFlags(), this.voiceTuning());
        return true;
    }

    // Применить набор эхо/шум/AGC: оболочка — на лету, браузерный микрофон — перезахватом.
    async applyVoiceProcessing() {
        this.saveAudioPrefs();
        if (this.pushNativeVoiceProcessing() && this.isNativeMediaStream?.(this.voice?.localStream)) return;
        // Идёт звонок — перехватываем микрофон с новыми ограничениями на лету.
        await this.setAudioInputDevice(this.audioPrefs.micDeviceId);
    }

    renderVoiceFxSettings() {
        const card = document.querySelector('[data-settings-section="voice-fx"]');
        if (!card) return;
        const flags = this.voiceFlags();
        const fx = this.sanitizeVoiceFx(this.audioPrefs?.voiceFx);
        const native = !!this.nativeCaptureAvailable?.('mic');
        const set = (id, checked, disabled = false) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.checked = !!checked;
            el.disabled = !!disabled;
        };
        set('inputVoiceFxAec', flags.aec);
        set('inputVoiceFxNs', flags.ns);
        set('inputVoiceFxAgc', flags.agc);
        // Затвор — часть шумодава: без него его не существует.
        set('inputVoiceFxGate', fx.gateEnabled && flags.ns, !native || !flags.ns);
        set('inputVoiceFxFocus', fx.voiceFocus && flags.ns, !native || !flags.ns);
        const box = document.getElementById('voiceFxSliders');
        if (box) {
            box.hidden = !native;
            if (!box.dataset.built) {
                box.dataset.built = '1';
                box.innerHTML = this.voiceFxControls().map(c => `
                    <label class="settings-field" data-fx-key="${this.esc(c.key)}">
                        <span>${this.esc(c.label)}: <span data-fx-value></span></span>
                        <input type="range" class="settings-range" min="${this.esc(String(c.min))}" max="${this.esc(String(c.max))}" step="${this.esc(String(c.step))}" data-default="${this.esc(String(c.def))}" data-unit="${this.esc(c.unit)}" aria-label="${this.esc(c.label)}">
                        <small class="settings-help">${this.esc(c.hint)}</small>
                    </label>`).join('');
                box.addEventListener('input', event => {
                    const input = event.target.closest?.('input[type="range"]');
                    const key = input?.closest('[data-fx-key]')?.dataset.fxKey;
                    if (!key) return;
                    this.setVoiceFxValue(key, Number(input.value));
                    this.renderVoiceFxValues();
                });
            }
            for (const c of this.voiceFxControls()) {
                const row = box.querySelector(`[data-fx-key="${this.esc(c.key)}"]`);
                const input = row?.querySelector('input');
                if (!input) continue;
                if (document.activeElement !== input) input.value = String(fx[c.key]);
                const active = c.needs === 'gate' ? flags.ns && fx.gateEnabled : flags[c.needs] && (c.needs !== 'agc' || flags.ns);
                input.disabled = !active;
                row.classList.toggle('is-disabled', !active);
            }
            this.renderVoiceFxValues();
        }
        const help = document.getElementById('voiceFxHelp');
        if (help) {
            help.textContent = native
                ? 'Применяется сразу, в том числе во время звонка. «Только мой голос», отсечение и «Уровень голоса» работают вместе с шумоподавлением. Значения по умолчанию подобраны по тестам — менять их стоит, только если что-то звучит не так.'
                : 'Здесь доступны только эхо-, шумо- и усиление: подавление выполняет браузер или система. «Только мой голос», отсечение, сила шумодава и уровень голоса работают в приложении для Mac и Windows.';
        }
    }

    renderVoiceFxValues() {
        const fx = this.sanitizeVoiceFx(this.audioPrefs?.voiceFx);
        for (const c of this.voiceFxControls()) {
            const out = document.querySelector(`#voiceFxSliders [data-fx-key="${this.esc(c.key)}"] [data-fx-value]`);
            if (out) out.textContent = `${String(fx[c.key]).replace('-', '−')}${c.unit}`;
        }
    }

    // Самопрослушивание (настройки → «Обработка голоса» → «Слышать себя»): свой микрофон
    // после эхо/шумодава/AGC идёт в динамики, а собеседники в это время молчат. В звонке
    // слушаем КЛОН дорожки звонка (у клона свой `enabled`) и глушим дорожку звонка —
    // иначе её тишина досталась бы и нам; вне звонка открываем свой микрофон. Параметры
    // обработки применяются на лету, поэтому на слух видно, что они делают.
    async startSelfListen() {
        if (this._selfListen || this._selfListenStarting) return !!this._selfListen;
        this._selfListenStarting = true;
        let ownStream = null;
        let ctx = null;
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) throw new Error('Воспроизведение звука здесь недоступно');
            const callStream = this.voice?.localStream || null;
            const callTrack = callStream?.getAudioTracks?.()[0] || null;
            let track = null;
            if (callTrack && callTrack.readyState === 'live') {
                try { track = callTrack.clone(); } catch (e) { track = null; }
            }
            if (!track) {
                ownStream = (await this.tryNativeMicStream?.())
                    || await navigator.mediaDevices.getUserMedia({ audio: this.micAudioConstraints(), video: false });
                track = ownStream.getAudioTracks()[0];
                if (!track) throw new Error('Микрофон не отдал звук');
            }
            // Те же 48 кГц, что у звонка (voice_media.js createVoiceAudioContext): иначе «Послушать себя»
            // при Bluetooth-гарнитуре в телефонном режиме играет в 16 кГц и сам звучит «из бочки».
            try { ctx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' }); } catch (e) { ctx = new AudioCtx(); }
            const source = ctx.createMediaStreamSource(new MediaStream([track]));
            const gain = ctx.createGain();
            gain.gain.value = 1;
            source.connect(gain);
            gain.connect(ctx.destination);
            const sink = this.audioPrefs?.speakerDeviceId || '';
            if (sink && typeof ctx.setSinkId === 'function') {
                try { await ctx.setSinkId(sink); } catch (e) { /* динамики по умолчанию */ }
            }
            await this.resumeVoiceAudioContext(ctx);
            const state = { ctx, source, gain, track, ownStream, mutedByUs: false, timer: 0 };
            // В звонке: собеседникам — тишина, пока слушаем себя.
            if (this.voice?.localStream && !state.ownStream && !this.voice.muted) {
                state.mutedByUs = this.setVoiceMuted(true, { remember: false });
                this.renderVoicePanel();
            }
            // Ушли из раздела — выключаем: иначе микрофон звонка остался бы заглушённым
            // и свой голос шёл бы в динамики незаметно.
            state.timer = setInterval(() => {
                if (!this.isSettingsSectionShown('sound')) this.stopSelfListen();
            }, 500);
            this._selfListen = state;
            return true;
        } catch (error) {
            try { ctx?.close(); } catch (e) { /* уже закрыт */ }
            ownStream?.getTracks().forEach(t => { try { t.stop(); } catch (e) { /* уже остановлен */ } });
            this.addLogEntry({ type: 'ERROR', msg: this.describeMicError(error), ts: new Date().toLocaleTimeString() });
            return false;
        } finally {
            this._selfListenStarting = false;
            this.renderSelfListenToggle();
        }
    }

    // restoreMute: false — когда микрофон звонка дальше решает человек (нажал «микрофон»)
    // или звонок кончился; иначе выключаем его мьют, если ставили сами.
    stopSelfListen({ restoreMute = true } = {}) {
        const state = this._selfListen;
        this._selfListen = null;
        if (!state) { this.renderSelfListenToggle(); return; }
        clearInterval(state.timer);
        try { state.source.disconnect(); state.gain.disconnect(); } catch (e) { /* уже отключены */ }
        try { void state.ctx.close(); } catch (e) { /* уже закрыт */ }
        const tracks = state.ownStream ? state.ownStream.getTracks() : [state.track];
        for (const t of tracks) { try { t.stop(); } catch (e) { /* уже остановлена */ } }
        if (state.mutedByUs && restoreMute && this.voice?.muted && this.voice.localStream) {
            this.setVoiceMuted(false, { remember: false });
            this.renderVoicePanel();
        }
        this.renderSelfListenToggle();
    }

    // Кнопка отдельная, а не строка-переключатель среди других: это действие «проверить
    // на слух», а не настройка, которая сохраняется. Подпись и вид показывают состояние.
    renderSelfListenToggle() {
        const btn = document.getElementById('voiceSelfListenBtn');
        if (!btn) return;
        const starting = !!this._selfListenStarting && !this._selfListen;
        const on = !!this._selfListen;
        btn.textContent = starting ? 'Включаем…' : (on ? 'Остановить прослушивание' : 'Послушать себя');
        btn.classList.toggle('is-listening', on);
        btn.disabled = starting;
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }

    // Выбор человека в настройках. Микрофон Bluetooth-гарнитуры оболочка сама не берёт
    // (noteBluetoothMic) — только если его выбрали здесь.
    pickAudioInputDevice(deviceId) {
        this.audioPrefs.bluetoothMic = !!this._bluetoothMicIds?.has(String(deviceId || ''));
        return this.setAudioInputDevice(deviceId);
    }

    // Смена микрофона или перезахват с новыми ограничениями обработки: слушающий себя
    // перезапускается на новом источнике, иначе он остался бы на старой (остановленной) дорожке.
    async setAudioInputDevice(deviceId) {
        const relisten = !!this._selfListen;
        if (relisten) this.stopSelfListen();
        try {
            await this.applyAudioInputDevice(deviceId);
        } finally {
            if (relisten) await this.startSelfListen();
        }
    }

    async applyAudioInputDevice(deviceId) {
        this.audioPrefs.micDeviceId = String(deviceId || '');
        this.saveAudioPrefs();
        if (!this.voice.localStream) return;
        try {
            let newStream = null;
            if (this.isNativeMediaStream?.(this.voice.localStream)) newStream = await this.tryNativeMicStream(this.audioPrefs.micDeviceId);
            if (!newStream) {
                const constraints = { audio: this.micAudioConstraints(), video: false };
                newStream = await navigator.mediaDevices.getUserMedia(constraints);
            }
            const newTrack = newStream.getAudioTracks()[0];
            if (!newTrack) return;
            // Новая дорожка рождается включённой: без этого смена устройства под мьютом
            // молча открывала микрофон, а следующее нажатие «микрофон» его выключало.
            newTrack.enabled = !this.voice.muted;
            this.watchVoiceMicTrack?.(newTrack);
            const oldTrack = this.voice.localStream.getAudioTracks()[0];
            for (const entry of this.voice.peerConnections.values()) {
                if (entry.audioSender) {
                    await entry.audioSender.replaceTrack(newTrack);
                }
            }
            if (oldTrack) {
                this.voice.localStream.removeTrack(oldTrack);
                try { oldTrack.stop(); } catch (e) {}
            }
            this.voice.localStream.addTrack(newTrack);
            this.ensureMeterEntry('local', this.voice.localStream);
            this.voiceTrace('mic-switched', { deviceId: this.audioPrefs.micDeviceId || 'default' }, 'SUCCESS');
        } catch (error) {
            this.addLogEntry({ type: 'ERROR', msg: error?.message || 'Не удалось переключить микрофон', ts: new Date().toLocaleTimeString() });
            this.voiceTrace('mic-switch-failed', { error: error?.message || String(error) }, 'ERROR');
        }
    }

    async setAudioOutputDevice(deviceId) {
        this.audioPrefs.speakerDeviceId = String(deviceId || '');
        this.saveAudioPrefs();
        await this.applyAudioOutputDevice();
        if (this.isNativeMediaStream?.(this.voice?.localStream)) {
            this.setNativeVoiceProcessing(this.voiceFlags(), this.voiceTuning(), await this.echoSpeakerLabel());
        }
    }

    async applyAudioOutputDevice() {
        const id = this.audioPrefs.speakerDeviceId || '';
        for (const audio of this.voice.remoteAudios.values()) {
            if (typeof audio.setSinkId === 'function') {
                try { await audio.setSinkId(id); } catch (error) {
                    this.voiceTrace?.('speaker-sink-failed', { error: error?.message || String(error) }, 'WARN');
                }
            }
        }
        // AudioContext.setSinkId is a newer API (not universally supported) — the
        // per-<audio>-element setSinkId above already covers the fallback
        // 'element' playback route from syncRemoteAudioPlaybackMode.
        const ctx = this.voice.audioContext;
        if (ctx && typeof ctx.setSinkId === 'function') {
            try { await ctx.setSinkId(id || 'default'); } catch (error) {
                this.voiceTrace?.('speaker-sink-context-failed', { error: error?.message || String(error) }, 'WARN');
            }
        }
    }

    hubSegmentCatalog() {
        return [
            { id: 'dm', label: 'ЛС', eyebrow: 'Direct', description: 'Личные диалоги и контакты' },
            { id: 'servers', label: 'Сервера', eyebrow: 'Guilds', description: 'Каналы, роли и сообщества' },
            { id: 'zalicoin', label: 'ZaliCoin', eyebrow: 'Economy', description: 'Баланс и переводы ZaliCoin' },
            { id: 'map', label: 'Карта', eyebrow: 'Map', description: 'Геопозиция в кругах близких' },
        ];
    }

    loadUiV2Enabled() {
        try {
            const raw = localStorage.getItem(this.uiV2EnabledStorageKey());
            // ZaliCoin ships as the 3rd segment of this nav (see hubSegmentCatalog),
            // so this is now the default chrome — `null` (never explicitly toggled)
            // means "on"; an explicit '0' from before this change stays respected.
            return raw === null ? true : raw === '1';
        } catch (e) {
            return true;
        }
    }

    saveUiV2Enabled(enabled) {
        this.uiV2Enabled = !!enabled;
        try {
            localStorage.setItem(this.uiV2EnabledStorageKey(), this.uiV2Enabled ? '1' : '0');
        } catch (e) {}
        this.applyUiV2Chrome();
    }

    normalizeUiV2Segments(value) {
        const allowed = new Set(this.hubSegmentCatalog().map(item => item.id));
        const source = Array.isArray(value) ? value : [];
        const next = [];
        for (const item of source) {
            const id = String(item || '').trim();
            if (!allowed.has(id) || next.includes(id)) continue;
            next.push(id);
            if (next.length >= 4) break;
        }
        return next.length ? next : ['dm', 'servers', 'map'];
    }

    loadUiV2Segments() {
        try {
            const raw = localStorage.getItem(this.uiV2SegmentsStorageKey());
            let list = this.normalizeUiV2Segments(raw ? JSON.parse(raw) : ['dm', 'servers', 'map']);
            // «Карта» появилась, когда разделов было не больше трёх: у тех, кто уже выбирал,
            // она добавляется один раз, если есть место; убрать её потом можно в настройках.
            const flag = 'zali_ui_v2_map_added_v1';
            if (raw && !localStorage.getItem(flag)) {
                localStorage.setItem(flag, '1');
                if (!list.includes('map') && list.length < 4) {
                    list = [...list, 'map'];
                    localStorage.setItem(this.uiV2SegmentsStorageKey(), JSON.stringify(list));
                }
            }
            return list;
        } catch (e) {
            return ['dm', 'servers', 'map'];
        }
    }

    saveUiV2Segments(segments) {
        this.uiV2Segments = this.normalizeUiV2Segments(segments);
        try {
            localStorage.setItem(this.uiV2SegmentsStorageKey(), JSON.stringify(this.uiV2Segments));
        } catch (e) {}
        this.applyUiV2Chrome();
    }

    activeHubSegmentId() {
        if (document.getElementById('viewHub')?.classList.contains('active')) return 'hub';
        if (document.getElementById('viewSettings')?.classList.contains('active')) return 'settings';
        if (document.getElementById('viewZaliCoin')?.classList.contains('active')) return 'zalicoin';
        if (document.getElementById('viewMap')?.classList.contains('active')) return 'map';
        return this.uiNavMode() === 'servers' ? 'servers' : 'dm';
    }

    handleHubSegment(segmentId) {
        const id = String(segmentId || '').trim();
        if (id === 'hub') {
            this.openHubView();
            return;
        }
        if (id === 'settings') {
            this.openSettingsView();
            return;
        }
        if (id === 'zalicoin') {
            this.openZaliCoinView();
            return;
        }
        if (id === 'map') {
            this.openMapView();
            return;
        }
        if (id === 'servers') {
            this.setNavMode('servers', { refresh: true });
            this.openChatView();
            return;
        }
        this.setNavMode('dm', { refresh: true });
        this.openChatView();
    }

    hubSegmentIcon(id) {
        const key = String(id || '').trim();
        const icons = {
            dm: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.25 5.75h13.5a2 2 0 0 1 2 2v7.1a2 2 0 0 1-2 2H11.4l-4.75 3.4v-3.4h-1.4a2 2 0 0 1-2-2v-7.1a2 2 0 0 1 2-2Z"/><path d="M7.4 9.3h9.2M7.4 12.6h6.4"/></svg>',
            servers: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.2 4.6h11.6a2 2 0 0 1 2 2v2.8a2 2 0 0 1-2 2H6.2a2 2 0 0 1-2-2V6.6a2 2 0 0 1 2-2Z"/><path d="M6.2 12.6h11.6a2 2 0 0 1 2 2v2.8a2 2 0 0 1-2 2H6.2a2 2 0 0 1-2-2v-2.8a2 2 0 0 1 2-2Z"/><path d="M7.6 8h.05M7.6 16h.05M10.4 8h6M10.4 16h6"/></svg>',
            settings: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h8.2"/><path d="M16.8 7H19"/><path d="M15 5.1a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8Z"/><path d="M5 17h2.2"/><path d="M10.8 17H19"/><path d="M9 15.1a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8Z"/><path d="M5 12h4.2"/><path d="M12.8 12H19"/><path d="M11 10.1a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8Z"/></svg>',
            hub: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.75 20.25 9v9.25a2 2 0 0 1-2 2h-4.1v-5.35h-4.3v5.35h-4.1a2 2 0 0 1-2-2V9L12 3.75Z"/></svg>',
            zalicoin: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.25"/><path d="M9.5 9h5l-5 6h5M10.4 12h3.2"/></svg>',
            map: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5s-6-5.2-6-10.2a6 6 0 0 1 12 0c0 5-6 10.2-6 10.2Z"/><circle cx="12" cy="10.2" r="2.3"/></svg>',
        };
        return icons[key] || icons.hub;
    }

    renderHubSegmentNav() {
        const nav = document.getElementById('hubSegmentNav');
        if (!nav) return;
        const catalog = new Map(this.hubSegmentCatalog().map(item => [item.id, item]));
        const wanted = this.activeHubSegmentId();
        const items = this.normalizeUiV2Segments(this.uiV2Segments)
            .map(id => catalog.get(id))
            .filter(Boolean);
        items.push({ id: 'hub', label: 'Хаб', eyebrow: 'Home', description: 'Новости и подприложения' });
        const signature = items.map(item => item.id).join('|');
        const hasStableButtons = nav.dataset.segmentSignature === signature
            && nav.querySelector('.hub-segment-indicator')
            && nav.querySelectorAll('.hub-segment-btn').length === items.length;
        if (hasStableButtons) {
            // Нет кнопки у открытого экрана (Настройки) — выделенным остаётся прежний
            // раздел, см. resolveHubSegmentActive.
            this.updateHubSegmentNavActive(wanted);
            this.syncHubSegmentBadges();
            return;
        }
        // Первая отрисовка: прежнего раздела нет, берём по режиму навигации.
        let active = wanted;
        if (!items.some(item => item.id === active)) {
            const fallback = this.uiNavMode() === 'servers' ? 'servers' : 'dm';
            active = items.some(item => item.id === fallback) ? fallback : (items[0]?.id || active);
        }
        nav.innerHTML = '<span class="hub-segment-indicator" aria-hidden="true"></span>' + items.map(item => `
            <button class="hub-segment-btn ${active === item.id ? 'active' : ''}" type="button" data-hub-segment="${this.esc(item.id)}" title="${this.esc(item.label)} · ${this.esc(item.description)}" aria-label="${this.esc(item.label)}" aria-pressed="${active === item.id ? 'true' : 'false'}">
                ${this.hubSegmentIcon(item.id)}
                <span class="hub-segment-badge" hidden></span>
            </button>
        `).join('');
        nav.dataset.segmentSignature = signature;
        this.observeHubSegmentGeometry(nav);
        this.syncHubSegmentIndicator();
        this.syncHubSegmentBadges();
    }

    // "Разделы" (ЛС/Сервера) accrue unread the same way the DM list and the
    // server list already do — this just surfaces the existing totals (see
    // computeTotalUnreadCount/renderServers' per-server sum) on the segment
    // buttons themselves, which previously showed no indicator at all. Other
    // segments (ZaliCoin, Хаб) have no unread concept and stay at 0.
    hubSegmentUnreadCount(id) {
        // Группы и каналы лежат во вкладке «Чаты»: их непрочитанное считается там, а не у «Серверов» (spaces.js).
        if (id === 'dm') {
            return Object.values(this.S.unread || {}).reduce((sum, value) => sum + Number(value || 0), 0)
                + this.spaceUnreadSplit().spaces;
        }
        if (id === 'servers') {
            return this.spaceUnreadSplit().servers;
        }
        return 0;
    }

    // Called on every unread increment/reset (via syncTaskbarBadge, the
    // existing single choke point for both) as well as after a full nav
    // rebuild — cheap enough to run unconditionally since it only ever
    // touches up to 4 buttons and never rebuilds the nav itself.
    syncHubSegmentBadges() {
        const nav = document.getElementById('hubSegmentNav');
        if (!nav) return;
        nav.querySelectorAll('.hub-segment-btn[data-hub-segment]').forEach(btn => {
            const id = btn.getAttribute('data-hub-segment');
            const count = this.hubSegmentUnreadCount(id);
            let badge = btn.querySelector('.hub-segment-badge');
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'hub-segment-badge';
                btn.appendChild(badge);
            }
            if (count > 0) {
                badge.textContent = count > 99 ? '99+' : String(count);
                badge.hidden = false;
            } else {
                badge.hidden = true;
            }
        });
    }

    // Раздел, который выделяет панель, когда открыт экран без своей кнопки в ней
    // (Настройки — в панели только чаты, сервера, ZaliCoin и Хаб). Раньше `active`
    // оставался 'settings', ни одна кнопка не получала `.active`, а лаймовый
    // индикатор стоял под прежней: все иконки белые, и на плашке в том числе.
    // Теперь выделенным остаётся последний раздел, на котором стоит плашка, —
    // иконка под ней чёрная. Нет прежнего — раздел по режиму навигации.
    resolveHubSegmentActive(nav, active) {
        const ids = Array.from(nav.querySelectorAll('.hub-segment-btn[data-hub-segment]'))
            .map(btn => String(btn.getAttribute('data-hub-segment') || ''));
        if (ids.includes(active)) return active;
        const current = nav.querySelector('.hub-segment-btn.active');
        if (current) return String(current.getAttribute('data-hub-segment') || '');
        const fallback = this.uiNavMode() === 'servers' ? 'servers' : 'dm';
        return ids.includes(fallback) ? fallback : (ids[0] || active);
    }

    updateHubSegmentNavActive(active) {
        const nav = document.getElementById('hubSegmentNav');
        if (!nav) return;
        active = this.resolveHubSegmentActive(nav, active);
        const previousActive = nav.querySelector('.hub-segment-btn.active');
        // Активный сегмент не сменился (переход между личками, входящее
        // сообщение): кнопки трогать незачем. Сверка индикатора с положением
        // кнопки (сменилась ширина окна) откладывается в кадр: чтение
        // offsetLeft — принудительная раскладка документа, который вызывающий
        // только что поменял (switchChat → setNavMode).
        if (previousActive && String(previousActive.getAttribute('data-hub-segment') || '') === active) {
            this.scheduleHubSegmentIndicator(false);
            return;
        }
        nav.querySelectorAll('.hub-segment-btn').forEach(btn => {
            const isActive = String(btn.getAttribute('data-hub-segment') || '') === active;
            btn.classList.toggle('active', isActive);
            btn.setAttribute('aria-pressed', String(isActive));
        });
        this.scheduleHubSegmentIndicator(true);
    }

    // Одна отложенная в кадр сверка индикатора на все вызовы. Раньше «просто
    // сверить» (без анимации) и «переехать» (с анимацией) были двумя разными
    // rAF-колбэками: при переходе из Хаба/ZaliCoin/Настроек в ЛС или Сервера
    // первым в кадре срабатывал «просто сверить» и ставил индикатор на место
    // мгновенно, а «переехать» затем ехал уже из точки назначения — анимации не
    // было. Теперь запросы сливаются, и если хоть один просил анимацию, она будет.
    scheduleHubSegmentIndicator(animate) {
        this._hubIndicatorAnimate = !!(this._hubIndicatorAnimate || animate);
        if (this._hubIndicatorRaf) return;
        this._hubIndicatorRaf = requestAnimationFrame(() => {
            this._hubIndicatorRaf = 0;
            const animateNow = this._hubIndicatorAnimate;
            this._hubIndicatorAnimate = false;
            this.syncHubSegmentIndicator({ animate: animateNow });
        });
    }

    // Кнопки панели поровну делят ширину (`flex: 1 1 0`), и класс `.active` размер не меняет,
    // поэтому геометрию достаточно перемерять, когда ResizeObserver сообщил об изменении
    // панели или кнопок. Колбэк идёт после раскладки — чтение там ничего не форсирует.
    observeHubSegmentGeometry(nav) {
        this._hubSegGeom = null;
        if (typeof ResizeObserver !== 'function') return;
        if (!this._hubSegObserver) {
            this._hubSegObserver = new ResizeObserver(() => {
                const current = document.getElementById('hubSegmentNav');
                if (!current) return;
                const geom = new Map();
                current.querySelectorAll('.hub-segment-btn').forEach(btn => {
                    geom.set(btn, { left: btn.offsetLeft, width: btn.offsetWidth });
                });
                this._hubSegGeom = geom;
                this.syncHubSegmentIndicator();
            });
        }
        this._hubSegObserver.disconnect();
        this._hubSegObserver.observe(nav);
        nav.querySelectorAll('.hub-segment-btn').forEach(btn => this._hubSegObserver.observe(btn));
    }

    // Ставит индикатор под активную кнопку; ничего не делает, если он уже там
    // (или едет туда: мгновенная пересинхронизация оборвала бы идущий переезд).
    syncHubSegmentIndicator({ animate = false } = {}) {
        const nav = document.getElementById('hubSegmentNav');
        const indicator = nav?.querySelector('.hub-segment-indicator');
        const activeBtn = nav?.querySelector('.hub-segment-btn.active');
        if (!nav || !indicator || !activeBtn) return;
        // Геометрия — из кеша ResizeObserver (observeHubSegmentGeometry): offsetLeft/offsetWidth
        // в этом месте — принудительная раскладка документа, который вызывающий только что
        // поменял (switchChat, openSettingsView). Замер (Chromium ×6): 15 мс на переход,
        // самая дорогая функция открытия настроек. Кеша ещё нет (до первого колбэка) — читаем.
        const cached = this._hubSegGeom?.get(activeBtn);
        const left = cached ? cached.left : activeBtn.offsetLeft;
        const width = cached ? cached.width : activeBtn.offsetWidth;
        const target = `${left}:${width}`;
        if (indicator.dataset.target === target) return;
        const animated = animate && !!indicator.dataset.target;
        indicator.style.transition = animated ? '' : 'none';
        indicator.style.width = `${width}px`;
        indicator.style.transform = `translate3d(${left}px, 0, 0)`;
        indicator.dataset.target = target;
        if (!animated) {
            requestAnimationFrame(() => {
                if (indicator.dataset.target === target) indicator.style.transition = '';
            });
        }
    }

    // Клик по сегменту: индикатор трогается сразу, в этом же кадре, а тяжёлая
    // перерисовка экрана (списки, настройки, кеш) откладывается на кадр позже.
    // Раньше она шла синхронно в обработчике клика и держала главный поток, пока
    // индикатор ещё не тронулся: отсюда «подлагивание» переключения. Переезд —
    // transform-переход, после старта он идёт в композиторе и не зависит от
    // главного потока.
    selectHubSegment(segmentId) {
        const id = String(segmentId || '').trim();
        if (!id) return;
        clearTimeout(this._hubSegmentDeferTimer);
        cancelAnimationFrame(this._hubSegmentDeferRaf);
        this.updateHubSegmentNavActive(id);
        // rAF → setTimeout: обработчик стартует после кадра, в котором индикатор уже поехал.
        this._hubSegmentDeferRaf = requestAnimationFrame(() => {
            this._hubSegmentDeferTimer = setTimeout(() => this.handleHubSegment(id), 0);
        });
    }

    renderUiV2Settings() {
        const toggle = document.getElementById('inputUiV2Enabled');
        if (toggle) toggle.checked = !!this.uiV2Enabled;
        const box = document.getElementById('hubSegmentSettings');
        const count = document.getElementById('hubSegmentsCount');
        if (!box) return;
        const selected = new Set(this.normalizeUiV2Segments(this.uiV2Segments));
        const total = selected.size + 1;
        if (count) count.textContent = `${total} / 5`;
        box.innerHTML = this.hubSegmentCatalog().map(item => `
            <label class="hub-segment-option">
                <input type="checkbox" value="${this.esc(item.id)}" ${selected.has(item.id) ? 'checked' : ''}>
                <span>
                    <strong>${this.esc(item.label)}</strong>
                    <small>${this.esc(item.description)}</small>
                </span>
            </label>
        `).join('');
    }

    applyUiV2Chrome() {
        document.body?.setAttribute('data-ui-v2', this.uiV2Enabled ? 'on' : 'off');
        if (!this.uiV2Enabled && document.getElementById('viewHub')?.classList.contains('active')) {
            this.openChatView();
        }
        this.renderHubSegmentNav();
        this.renderUiV2Settings();
        this.syncMobileChrome();
    }
});
