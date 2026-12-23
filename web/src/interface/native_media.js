// --- ZaliInterface: нативный захват микрофона, камеры и экрана (macOS, Windows). ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Зачем. WebKit на macOS захватывает микрофон только через системный VoiceProcessingIO:
// на каждый вход в звонок он приглушает звук всех остальных приложений (до −15 дБ) и
// пересобирает аудиоустройство — звук во всей системе заикается. Поэтому на десктопе
// устройства открывает оболочка: микрофон обычным HAL/WASAPI-вводом с нашей обработкой
// (core/src/audio_processing.rs: AEC3 → DeepFilterNet3 → AGC2), камеру и экран — системными
// API со своим окном выбора. Страница получает кадры и делает из них MediaStreamTrack,
// а дальше всё идёт по обычным путям voice_*.js (attach/renegotiate не меняются).
//
// Управление — JSON-мост: MEDIA_REQUEST {op, requestId, stream, kind, deviceId,
// sourceId, options} туда, событие шины `media_event` {event, requestId?, stream?, …}
// обратно. Данные — НЕ через JSON-мост, а бинарными кадрами:
//   * macOS — WebSocket на 127.0.0.1 (window.__ZALI_MEDIA_BRIDGE = {kind:'websocket',
//     url, token}); первым сообщением страница шлёт {"hello": token}, оболочка проверяет
//     его и Origin, второе соединение не принимает. Токен в URL не кладётся.
//   * Windows — общая память WebView2 (PostSharedBufferToScript,
//     __ZALI_MEDIA_BRIDGE = {kind:'sharedbuffer'}), кадры без копирования.
//   * Android — WebMessage-порт (__ZALI_MEDIA_BRIDGE = {kind:'webmessage'}): страница
//     шлёт MEDIA_REQUEST op 'transport', оболочка отдаёт конец канала сообщением
//     "zali-media-port:<__ZALI_BRIDGE_NONCE__>"; по порту — ArrayBuffer с кадрами. Только
//     экран (H.264 из MediaCodec, ScreenH264Encoder.kt).
//
// Формат кадра (little-endian), 32 байта заголовка + данные:
//   0 u8  0x5A        4 u32 stream      16 u16 width    21 u8  channels
//   1 u8  версия = 1  8 u64 ts, мкс     18 u16 height   22 u16 резерв
//   2 u8  вид: 1 звук, 2 видео          20 u8  флаги (бит 0 — ключевой кадр)
//   3 u8  кодек: звук 1 = f32 PCM 48 кГц; видео 1 = H.264 Annex B, 2 = NV12
//   24 u32 длина данных  28 u32 номер кадра
//
// Приёмники:
//   * Chromium (WebView2): MediaStreamTrackGenerator — AudioData и VideoFrame(NV12).
//   * WebKit: звук — AudioWorklet с кольцевым буфером → MediaStreamAudioDestinationNode;
//     видео — H.264 → VideoDecoder → VideoTrackGenerator в воркере, иначе canvas.
//
// Любой отказ нативного пути — повод вернуться к getUserMedia/getDisplayMedia (это
// решают вызывающие в voice_media.js), а не ошибка звонка.

const ZALI_MEDIA_MAGIC = 0x5a;
const ZALI_MEDIA_HEADER = 32;
const ZALI_MEDIA_KIND_AUDIO = 1;
const ZALI_MEDIA_KIND_VIDEO = 2;
const ZALI_MEDIA_CODEC_PCM_F32 = 1;
const ZALI_MEDIA_CODEC_H264 = 1;
const ZALI_MEDIA_CODEC_NV12 = 2;
// Превью нативной демонстрации через SFU, когда слои сжаты H.265/AV1 (macOS, Android):
// Annex B / OBU low-overhead, параметры последовательности — внутри ключевого кадра.
const ZALI_MEDIA_CODEC_H265 = 3;
const ZALI_MEDIA_CODEC_AV1 = 4;
// Строка кодека для VideoDecoder, если оболочка не назвала (или назвала не того кодека).
const ZALI_MEDIA_CODEC_DEFAULTS = {
    [ZALI_MEDIA_CODEC_H264]: ['avc1.', 'avc1.42E01F'],
    [ZALI_MEDIA_CODEC_H265]: ['hvc1.', 'hvc1.1.6.L120.B0'],
    [ZALI_MEDIA_CODEC_AV1]: ['av01.', 'av01.0.08M.08'],
};

/** Разбор заголовка кадра. `bytes` — Uint8Array с кадром целиком. */
function zaliParseMediaFrame(bytes) {
    if (!bytes || bytes.byteLength < ZALI_MEDIA_HEADER) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint8(0) !== ZALI_MEDIA_MAGIC || dv.getUint8(1) !== 1) return null;
    const length = dv.getUint32(24, true);
    if (ZALI_MEDIA_HEADER + length > bytes.byteLength) return null;
    return {
        kind: dv.getUint8(2),
        codec: dv.getUint8(3),
        stream: dv.getUint32(4, true),
        timestamp: Number(dv.getBigUint64(8, true)),
        width: dv.getUint16(16, true),
        height: dv.getUint16(18, true),
        keyframe: (dv.getUint8(20) & 1) === 1,
        channels: dv.getUint8(21) || 1,
        seq: dv.getUint32(28, true),
        payload: bytes.subarray(ZALI_MEDIA_HEADER, ZALI_MEDIA_HEADER + length),
    };
}

/** Кодирование кадра — нужно тестам (FakeTransport) и для симметрии формата. */
function zaliEncodeMediaFrame({ kind, codec, stream, timestamp = 0, width = 0, height = 0, keyframe = false, channels = 1, seq = 0, payload }) {
    const data = payload instanceof Uint8Array ? payload : new Uint8Array(payload.buffer || payload);
    const out = new Uint8Array(ZALI_MEDIA_HEADER + data.byteLength);
    const dv = new DataView(out.buffer);
    dv.setUint8(0, ZALI_MEDIA_MAGIC);
    dv.setUint8(1, 1);
    dv.setUint8(2, kind);
    dv.setUint8(3, codec);
    dv.setUint32(4, stream, true);
    dv.setBigUint64(8, BigInt(Math.max(0, Math.floor(timestamp))), true);
    dv.setUint16(16, width, true);
    dv.setUint16(18, height, true);
    dv.setUint8(20, keyframe ? 1 : 0);
    dv.setUint8(21, channels);
    dv.setUint32(24, data.byteLength, true);
    dv.setUint32(28, seq >>> 0, true);
    out.set(data, ZALI_MEDIA_HEADER);
    return out;
}

// Воркер с VideoTrackGenerator (WebKit: генератор живёт только в воркере, его дорожка
// передаётся в основной поток). Кадры приходят сюда уже декодированными.
const ZALI_VIDEO_GENERATOR_WORKER = `
let writer = null;
self.onmessage = async (e) => {
  const d = e.data || {};
  if (d.op === 'start') {
    try {
      const g = new VideoTrackGenerator();
      writer = g.writable.getWriter();
      self.postMessage({ op: 'track', track: g.track }, [g.track]);
    } catch (err) { self.postMessage({ op: 'error', error: String(err && err.message || err) }); }
  } else if (d.op === 'frame' && d.frame) {
    if (!writer) { d.frame.close(); return; }
    try { await writer.write(d.frame); } catch (err) {}
    try { d.frame.close(); } catch (err) {}
  } else if (d.op === 'stop') {
    try { await writer?.close(); } catch (err) {}
    writer = null;
  }
};
`;

class ZaliNativeAudioSink {
    constructor(onFirstFrame) {
        this.onFirstFrame = onFirstFrame;
        this.track = null;
        this.generator = null;
        this.writer = null;
        this.ctx = null;
        this.node = null;
        this.ready = null;
        this.frames = 0;
        this.closed = false;
        // Счётчики эластичного буфера (native_audio_ring.js), раз в 5 с из AudioWorklet.
        this.ringStats = null;
        // Плавный мьют/размут (2026-12-14, «сделай размуты более плавными»): усиление кадров
        // идёт к цели линейно по отсчётам, а не прыгает — без щелчка на обрыве и без рывка
        // на полную громкость посреди слова. Рампа — по кадрам, которые реально приходят от
        // оболочки, то есть в реальном времени звука. См. voice_call.js: setVoiceMuted.
        this.gain = 1;
        this.gainTarget = 1;
        this.gainStep = 0;
    }

    /** Усиление к `target` (0…1) за `ms` миллисекунд звука; 0 мс — сразу. */
    setGain(target, ms = 0) {
        this.gainTarget = Math.max(0, Math.min(1, Number(target) || 0));
        const samples = Math.max(0, Math.round((Number(ms) || 0) * 48));
        if (!samples) {
            this.gain = this.gainTarget;
            this.gainStep = 0;
            return;
        }
        this.gainStep = (this.gainTarget - this.gain) / samples;
    }

    /** Применяет текущую рампу к кадру (`ch` каналов, чередование). */
    applyGain(pcm, ch) {
        if (this.gain === 1 && this.gainTarget === 1) return;
        const frames = Math.floor(pcm.length / ch);
        for (let i = 0; i < frames; i++) {
            if (this.gain !== this.gainTarget) {
                const next = this.gain + this.gainStep;
                // Допуск — на накопленную ошибку сложения: иначе рампа «не доходила» на один отсчёт.
                const reached = this.gainStep > 0 ? next >= this.gainTarget - 1e-6 : next <= this.gainTarget + 1e-6;
                this.gain = reached ? this.gainTarget : next;
            }
            // Квадрат: на слух спад ровный. Линейная рампа почти не меняла громкость до самого конца, а
            // потом проваливалась — тот же обрыв, только на 40 мс позже.
            const g = this.gain * this.gain;
            for (let c = 0; c < ch; c++) pcm[i * ch + c] *= g;
        }
    }

    static available() {
        return typeof MediaStreamTrackGenerator === 'function'
            || (typeof AudioWorkletNode === 'function' && !!(window.AudioContext || window.webkitAudioContext));
    }

    /** Готовит дорожку. Возвращает промис, который всегда завершается. */
    start() {
        if (this.ready) return this.ready;
        this.ready = (async () => {
            if (typeof MediaStreamTrackGenerator === 'function') {
                this.generator = new MediaStreamTrackGenerator({ kind: 'audio' });
                this.writer = this.generator.writable.getWriter();
                this.track = this.generator;
                return true;
            }
            const Ctx = window.AudioContext || window.webkitAudioContext;
            this.ctx = new Ctx({ sampleRate: 48000, latencyHint: 'interactive' });
            const url = URL.createObjectURL(new Blob([zaliAudioRingWorkletSource()], { type: 'text/javascript' }));
            try {
                await Promise.race([
                    this.ctx.audioWorklet.addModule(url),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('audioWorklet.addModule timeout')), 4000)),
                ]);
            } finally {
                URL.revokeObjectURL(url);
            }
            this.node = new AudioWorkletNode(this.ctx, 'zali-native-audio-ring', { numberOfInputs: 0, outputChannelCount: [1] });
            this.node.port.onmessage = (event) => { if (event.data?.stats) this.ringStats = event.data.stats; };
            const dest = this.ctx.createMediaStreamDestination();
            this.node.connect(dest);
            this.track = dest.stream.getAudioTracks()[0] || null;
            // WebKit может никогда не разрешить resume() — ждём не дольше 1.5 с
            // (см. resumeVoiceAudioContext в voice_media.js).
            if (this.ctx.state !== 'running') {
                await Promise.race([this.ctx.resume().catch(() => {}), new Promise(r => setTimeout(r, 1500))]);
            }
            return !!this.track;
        })();
        return this.ready;
    }

    push(frame) {
        if (this.closed || frame.codec !== ZALI_MEDIA_CODEC_PCM_F32) return;
        const ch = frame.channels || 1;
        const count = Math.floor(frame.payload.byteLength / 4);
        // Отдельная копия: данные транспорта (общая память WebView2) освобождаются сразу.
        const pcm = new Float32Array(count);
        new Uint8Array(pcm.buffer).set(frame.payload.subarray(0, count * 4));
        this.applyGain(pcm, ch);
        // Всегда моно: голос один, а стерео-устройство с живым одним каналом (USB-микрофон,
        // интерфейс, виртуальный кабель) у собеседника звучало бы в одном ухе.
        const mono = ch > 1 ? this.downmix(pcm, ch) : pcm;
        if (this.writer) {
            const data = new AudioData({
                format: 'f32-planar',
                sampleRate: 48000,
                numberOfFrames: mono.length,
                numberOfChannels: 1,
                timestamp: frame.timestamp,
                data: mono,
            });
            this.writer.write(data).catch(() => {});
        } else if (this.node) {
            this.node.port.postMessage(mono, [mono.buffer]);
        } else {
            return;
        }
        if (this.frames++ === 0) this.onFirstFrame?.();
    }

    /**
     * Стерео → моно. Среднее каналов, но если один из них почти мёртв (мощность < 1 % другого,
     * −20 дБ), берётся только живой: среднее роняло бы голос на 6 дБ, а в стерео он шёл бы в одно
     * ухо. Мощность — скользящая по кадрам, а не по одному кадру, чтобы пауза в речи не
     * переключала режим.
     */
    downmix(pcm, ch) {
        const frames = Math.floor(pcm.length / ch);
        const out = new Float32Array(frames);
        const energy = this.channelEnergy && this.channelEnergy.length === ch ? this.channelEnergy : (this.channelEnergy = new Float64Array(ch));
        const sums = new Float64Array(ch);
        for (let i = 0; i < frames; i++) {
            for (let c = 0; c < ch; c++) { const v = pcm[i * ch + c]; sums[c] += v * v; }
        }
        let max = 0;
        let loud = 0;
        for (let c = 0; c < ch; c++) {
            // ~0,5 с памяти при кадрах по 10 мс.
            energy[c] += 0.02 * (sums[c] / Math.max(1, frames) - energy[c]);
            if (energy[c] > max) { max = energy[c]; loud = c; }
        }
        let alive = 0;
        for (let c = 0; c < ch; c++) if (energy[c] >= max * 0.01) alive += 1;
        // Тишина на всех каналах (max≈0) — обычное среднее.
        const single = max > 1e-10 && alive === 1;
        for (let i = 0; i < frames; i++) {
            if (single) { out[i] = pcm[i * ch + loud]; continue; }
            let sum = 0;
            for (let c = 0; c < ch; c++) sum += pcm[i * ch + c];
            out[i] = sum / ch;
        }
        return out;
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        try { this.writer?.close(); } catch (e) {}
        try { this.node?.disconnect(); } catch (e) {}
        try { this.ctx?.close(); } catch (e) {}
    }
}

class ZaliNativeVideoSink {
    constructor({ onFirstFrame, onNeedKeyframe, trace }) {
        this.onFirstFrame = onFirstFrame;
        this.onNeedKeyframe = onNeedKeyframe;
        this.trace = trace || (() => {});
        this.track = null;
        this.writer = null;
        this.worker = null;
        this.canvas = null;
        this.ctx2d = null;
        this.decoder = null;
        this.decoderCodec = '';
        this.waitingKeyframe = true;
        this.frames = 0;
        this.closed = false;
        this.ready = null;
        this.mode = '';
    }

    static available() {
        if (typeof MediaStreamTrackGenerator === 'function' && typeof VideoFrame === 'function') return true;
        return typeof VideoDecoder === 'function' && typeof VideoFrame === 'function';
    }

    start() {
        if (this.ready) return this.ready;
        this.ready = (async () => {
            if (typeof MediaStreamTrackGenerator === 'function') {
                const g = new MediaStreamTrackGenerator({ kind: 'video' });
                this.writer = g.writable.getWriter();
                this.track = g;
                this.mode = 'generator';
                return true;
            }
            // WebKit: генератор в воркере; не вышло — canvas.captureStream.
            try {
                const url = URL.createObjectURL(new Blob([ZALI_VIDEO_GENERATOR_WORKER], { type: 'text/javascript' }));
                this.worker = new Worker(url);
                URL.revokeObjectURL(url);
                const track = await new Promise((resolve) => {
                    const timer = setTimeout(() => resolve(null), 3000);
                    this.worker.onmessage = (e) => {
                        if (e.data?.op === 'track') { clearTimeout(timer); resolve(e.data.track || null); }
                        else if (e.data?.op === 'error') { clearTimeout(timer); resolve(null); }
                    };
                    this.worker.postMessage({ op: 'start' });
                });
                if (track) {
                    this.track = track;
                    this.mode = 'worker-generator';
                    return true;
                }
            } catch (e) {}
            try { this.worker?.terminate(); } catch (e) {}
            this.worker = null;
            this.canvas = document.createElement('canvas');
            this.canvas.width = 2;
            this.canvas.height = 2;
            this.ctx2d = this.canvas.getContext('2d');
            // Без числа: кадр на каждую отрисовку — «Общий браузер» идёт с частотой экрана (до 120+).
            this.track = this.canvas.captureStream().getVideoTracks()[0] || null;
            this.mode = 'canvas';
            return !!this.track;
        })();
        return this.ready;
    }

    deliver(frame) {
        if (this.closed) { try { frame.close(); } catch (e) {} return; }
        if (this.frames++ === 0) this.onFirstFrame?.();
        if (this.writer) {
            this.writer.write(frame).catch(() => {}).finally(() => { try { frame.close(); } catch (e) {} });
        } else if (this.worker) {
            this.worker.postMessage({ op: 'frame', frame }, [frame]);
        } else if (this.ctx2d) {
            const w = frame.displayWidth || frame.codedWidth;
            const h = frame.displayHeight || frame.codedHeight;
            if (this.canvas.width !== w || this.canvas.height !== h) {
                this.canvas.width = w;
                this.canvas.height = h;
            }
            try { this.ctx2d.drawImage(frame, 0, 0); } catch (e) {}
            try { frame.close(); } catch (e) {}
        } else {
            try { frame.close(); } catch (e) {}
        }
    }

    push(header, codecString) {
        if (this.closed) return;
        if (header.codec === ZALI_MEDIA_CODEC_NV12) {
            let frame;
            try {
                frame = new VideoFrame(header.payload, {
                    format: 'NV12',
                    codedWidth: header.width,
                    codedHeight: header.height,
                    timestamp: header.timestamp,
                });
            } catch (e) {
                return;
            }
            this.deliver(frame);
            return;
        }
        const known = ZALI_MEDIA_CODEC_DEFAULTS[header.codec];
        if (!known) return;
        const wanted = String(codecString || '').startsWith(known[0]) ? codecString : known[1];
        if (!this.decoder || this.decoderCodec !== wanted || this.decoder.state === 'closed') {
            try { this.decoder?.close(); } catch (e) {}
            this.decoderCodec = wanted;
            this.decoder = new VideoDecoder({
                output: (frame) => this.deliver(frame),
                error: (error) => {
                    this.resets = (this.resets || 0) + 1;
                    this.trace('native-video-decoder-error', { error: error?.message || String(error), codec: this.decoderCodec, resets: this.resets }, 'WARN');
                    this.waitingKeyframe = true;
                    this.onNeedKeyframe?.();
                },
            });
            this.decoder.configure({ codec: this.decoderCodec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' });
            this.waitingKeyframe = true;
        }
        if (this.waitingKeyframe && !header.keyframe) {
            this.onNeedKeyframe?.();
            return;
        }
        this.waitingKeyframe = false;
        // Копия: EncodedVideoChunk копирует сам, но payload может жить в чужом буфере.
        try {
            this.decoder.decode(new EncodedVideoChunk({
                type: header.keyframe ? 'key' : 'delta',
                timestamp: header.timestamp,
                data: header.payload,
            }));
        } catch (e) {
            this.resets = (this.resets || 0) + 1;
            if (this.resets === 1 || this.resets % 50 === 0) {
                this.trace('native-video-decode-throw', { error: e?.message || String(e), resets: this.resets }, 'WARN');
            }
            this.waitingKeyframe = true;
            this.onNeedKeyframe?.();
        }
        // Декодер не успевает — копится очередь, растёт задержка: ждём ключевой кадр.
        if (this.decoder.decodeQueueSize > 8) {
            this.resets = (this.resets || 0) + 1;
            this.trace('native-video-decoder-behind', { queue: this.decoder.decodeQueueSize, resets: this.resets }, 'WARN');
            try { this.decoder.reset(); this.decoder.configure({ codec: this.decoderCodec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' }); } catch (e) {}
            this.waitingKeyframe = true;
            this.onNeedKeyframe?.();
        }
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        try { this.decoder?.close(); } catch (e) {}
        try { this.writer?.close(); } catch (e) {}
        try { this.worker?.postMessage({ op: 'stop' }); } catch (e) {}
        setTimeout(() => { try { this.worker?.terminate(); } catch (e) {} }, 500);
    }
}

ZaliMixin(ZaliInterface, class {

    /** Транспорт кадров, объявленный оболочкой, или null. */
    nativeMediaBridgeInfo() {
        const info = window.__ZALI_MEDIA_BRIDGE;
        if (!info || typeof info !== 'object') return null;
        if (info.kind === 'websocket' && typeof info.url === 'string' && /^ws:\/\/127\.0\.0\.1:\d+\//.test(info.url) && info.token) return info;
        if (info.kind === 'sharedbuffer' && window.chrome?.webview?.addEventListener) return info;
        if (info.kind === 'webmessage' && window.__ZALI_NATIVE_PLATFORM === 'android' && window.__ZALI_BRIDGE_NONCE__) return info;
        if (info.kind === 'fake' && typeof info.attach === 'function') return info;
        return null;
    }

    /** Можно ли брать `kind` ('mic' | 'camera' | 'screen') у оболочки. */
    nativeCaptureAvailable(kind) {
        // browser — скрытый встроенный браузер оболочки («Общий браузер», shared_browser.js).
        const cap = { mic: 'nativeMic', camera: 'nativeCamera', screen: 'nativeScreen', browser: 'nativeSharedBrowser' }[kind];
        if (!cap || !this.nativeSupports(cap) || !this.nativeMediaBridgeInfo()) return false;
        if (this.voice?.nativeCaptureDisabled?.[kind]) return false;
        // Оболочка сообщила, что кадры в страницу не доставить (Windows: старый WebView2
        // без общей памяти) — до перезагрузки только движок, без ожидания таймаутов.
        if (this._nativeMedia?.transportUnavailable) return false;
        return kind === 'mic' ? ZaliNativeAudioSink.available() : ZaliNativeVideoSink.available();
    }

    nativeMediaState() {
        if (!this._nativeMedia) {
            this._nativeMedia = {
                transport: null,
                connecting: null,
                streams: new Map(),
                pending: new Map(),
                nextStream: 1,
            };
        }
        return this._nativeMedia;
    }

    /** Поднимает транспорт кадров (один на сессию страницы). Всегда завершается. */
    ensureNativeMediaTransport() {
        const state = this.nativeMediaState();
        if (state.transport?.open) return Promise.resolve(true);
        if (state.connecting) return state.connecting;
        const info = this.nativeMediaBridgeInfo();
        if (!info) return Promise.resolve(false);
        const onBytes = (bytes) => this.handleNativeMediaFrame(bytes);
        state.connecting = new Promise((resolve) => {
            const done = (ok) => { state.connecting = null; resolve(ok); };
            if (info.kind === 'sharedbuffer') {
                const handler = (event) => {
                    let buffer = null;
                    try {
                        buffer = event.getBuffer();
                        onBytes(new Uint8Array(buffer));
                    } finally {
                        // Освобождаем сразу: приёмники копируют данные (VideoFrame/AudioData).
                        try { if (buffer) window.chrome.webview.releaseBuffer(buffer); } catch (e) {}
                    }
                };
                window.chrome.webview.addEventListener('sharedbufferreceived', handler);
                state.transport = { open: true, kind: 'sharedbuffer', close: () => window.chrome.webview.removeEventListener('sharedbufferreceived', handler) };
                done(true);
                return;
            }
            if (info.kind === 'webmessage') {
                // Порт принимаем только с секретом моста: вложенные фреймы (песочница
                // аддонов) могут слать окну сообщения, но секрета не знают.
                const expected = `zali-media-port:${window.__ZALI_BRIDGE_NONCE__}`;
                let timer = null;
                const onMessage = (e) => {
                    if (e.data !== expected || !e.ports?.[0]) return;
                    window.removeEventListener('message', onMessage);
                    clearTimeout(timer);
                    const port = e.ports[0];
                    port.onmessage = (m) => { if (m.data instanceof ArrayBuffer) onBytes(new Uint8Array(m.data)); };
                    state.transport = { open: true, kind: 'webmessage', close: () => { try { port.close(); } catch (err) {} } };
                    done(true);
                };
                timer = setTimeout(() => { window.removeEventListener('message', onMessage); done(false); }, 4000);
                window.addEventListener('message', onMessage);
                if (!this.postNativeMessage({ type: NativeMessageTypes.MEDIA_REQUEST, op: 'transport' })) {
                    window.removeEventListener('message', onMessage);
                    clearTimeout(timer);
                    done(false);
                }
                return;
            }
            if (info.kind === 'fake') {
                state.transport = { open: true, kind: 'fake', close: () => {} };
                info.attach(onBytes);
                done(true);
                return;
            }
            let ws;
            try {
                ws = new WebSocket(info.url);
            } catch (e) {
                this.voiceDiag?.('native-media-transport-failed', { error: e?.message || String(e) }, 'WARN');
                done(false);
                return;
            }
            ws.binaryType = 'arraybuffer';
            const timer = setTimeout(() => { try { ws.close(); } catch (e) {} done(false); }, 4000);
            ws.onopen = () => {
                clearTimeout(timer);
                ws.send(JSON.stringify({ hello: info.token }));
                state.transport = { open: true, kind: 'websocket', close: () => { try { ws.close(); } catch (e) {} } };
                done(true);
            };
            ws.onmessage = (e) => { if (e.data instanceof ArrayBuffer) onBytes(new Uint8Array(e.data)); };
            ws.onclose = () => {
                clearTimeout(timer);
                const wasOpen = !!state.transport?.open;
                state.transport = null;
                if (wasOpen) {
                    this.voiceDiag?.('native-media-transport-closed', { streams: state.streams.size }, 'WARN');
                    for (const stream of Array.from(state.streams.keys())) this.endNativeMediaStream(stream, 'transport-closed');
                }
                done(false);
            };
            ws.onerror = () => {};
        });
        return state.connecting;
    }

    /** Запрос с ответом: MEDIA_REQUEST → `media_event` с тем же requestId. */
    nativeMediaRequest(op, fields = {}, timeoutMs = 8000) {
        const state = this.nativeMediaState();
        const requestId = this.newRequestId();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                state.pending.delete(requestId);
                reject(new Error(`MEDIA_REQUEST ${op}: нет ответа за ${timeoutMs} мс`));
            }, timeoutMs);
            state.pending.set(requestId, { resolve, reject, timer });
            const sent = this.postNativeMessage({ type: NativeMessageTypes.MEDIA_REQUEST, op, requestId, ...fields });
            if (!sent) {
                clearTimeout(timer);
                state.pending.delete(requestId);
                reject(new Error(`MEDIA_REQUEST ${op}: мост не принял сообщение`));
            }
        });
    }

    onNativeMediaEvent(payload = {}) {
        const state = this.nativeMediaState();
        const { event, requestId, stream } = payload || {};
        if (requestId && state.pending.has(requestId)) {
            const p = state.pending.get(requestId);
            state.pending.delete(requestId);
            clearTimeout(p.timer);
            if (event === 'error') p.reject(Object.assign(new Error(payload.message || 'native media error'), { code: payload.code || '' }));
            else p.resolve(payload);
        }
        const entry = stream ? state.streams.get(Number(stream)) : null;
        if (event === 'started' && entry) {
            entry.codec = payload.codec || entry.codec;
            entry.label = payload.label || entry.label;
            entry.info = payload;
        } else if (event === 'ended' && entry) {
            this.endNativeMediaStream(Number(stream), payload.reason || 'native');
        } else if (event === 'error' && entry && !requestId) {
            this.voiceDiag?.('native-media-stream-error', { stream, kind: entry.kind, message: payload.message || '' }, 'WARN');
            this.endNativeMediaStream(Number(stream), 'error');
        } else if (event === 'transport_unavailable') {
            state.transportUnavailable = true;
            this.voiceDiag?.('native-media-transport-unavailable', { streams: state.streams.size }, 'WARN');
            for (const id of Array.from(state.streams.keys())) this.endNativeMediaStream(id, 'transport-unavailable');
        } else if (event === 'sfu') {
            // Издатель экрана в ядре оболочки (voice_sfu.js → startVoiceNativeSfuScreen).
            this.onNativeSfuEvent?.(Number(stream), payload.sfu || {});
        } else if (event === 'devices_changed') {
            this.onNativeMediaDevicesChanged?.(payload);
        } else if (event === 'browser_state') {
            // Адрес/заголовок/история скрытого браузера «Общего браузера».
            this.onNativeSharedBrowserState?.(payload);
        } else if (event === 'hotkey') {
            // Глобальное сочетание сработало в оболочке (screen_privacy.js).
            this.onNativeHotkey?.(String(payload.action || ''));
        } else if (event === 'rc_revoked') {
            // Оболочка сама сняла разрешение на удалённое управление (поток экрана кончился).
            this.onNativeRemoteControlRevoked?.(payload);
        } else if (event === 'info' && payload.code === 'screen_audio_census') {
            // Windows: кто звучит при показе экрана и внутри ли он вырезаемого дерева (in — не
            // попадёт в стрим, out — попадёт). Строка ≤400 символов (отчёт режет длиннее).
            this.voiceDiag?.('screen-audio-census', {
                stream,
                phase: payload.phase,
                root: payload.root,
                why: payload.why,
                census: String(payload.census || '').slice(0, 260),
            });
        } else if (event === 'warn' && payload.code === 'mic_digital_silence') {
            // Windows: устройство отдаёт ровные нули — почти всегда выключен доступ
            // классических приложений к микрофону. Собеседник слышит тишину, пакеты идут.
            this.voiceDiag?.('mic-digital-silence', { stream, device: payload.device || '' }, 'WARN');
            this.showToast?.({
                title: 'Микрофон молчит',
                text: `«${payload.device || 'Микрофон'}» отдаёт полную тишину. Проверьте «Параметры → Конфиденциальность → Микрофон → Разрешить классическим приложениям» и выбранное устройство.`,
                tone: 'warn',
                timeoutMs: 12000,
            });
        } else if (event === 'stats' && payload.processing) {
            // Две короткие строки вместо одной длинной: отчёт клиента режет строку на 400
            // символов (diagnostic_reports.js), а в полной статистике их ~900 — у Windows-
            // пользователей пропадали ровно `reference`, `ns_attenuation_db`, `speech_ratio`
            // и `output_dbfs` (разбор «у кого-то эхо, у кого-то задавлено», 2026-11-26).
            // Числа — до десятых, ключевые поля первыми.
            const p = payload.processing;
            const r1 = value => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10) / 10 : value);
            const pick = keys => Object.fromEntries(keys.filter(key => p[key] !== undefined && p[key] !== null).map(key => [key, r1(p[key])]));
            this.voiceDiag?.('mic-processing-native', {
                stream,
                ...pick(['device', 'reference', 'reference_status', 'aec', 'ns', 'agc', 'erle_db', 'delay_ms', 'speech_ratio',
                    'input_dbfs', 'output_dbfs', 'ns_attenuation_db', 'ns_input_gain_db', 'gate_closed_ratio', 'gate_depth_db', 'raw_peak_dbfs', 'voice_dbfs', 'background_cut_dbfs', 'background_frames', 'burst_frames']),
            }, 'INFO', { everyMs: 60000 });
            this.voiceDiag?.('mic-processing-native-2', {
                stream,
                ...pick(['noise_in_dbfs', 'noise_out_dbfs', 'noise_final_dbfs', 'clipped_frames', 'tail_frames', 'capture', 'device_rate', 'source']),
                ...this.nativeMediaPageCounters(entry),
            }, 'INFO', { everyMs: 60000 });
            // Эхо — своей строкой: вместе с остальным не влезало в 400 символов.
            if (p.aec !== false) {
                this.voiceDiag?.('mic-echo-native', {
                    stream,
                    ...pick(['echo_free', 'echo_lag_ms', 'echo_corr', 'echo_z', 'echo_residual_frames', 'echo_return_loss_db', 'ref_lag_ms', 'hold_ms', 'ref_bias_ms',
                        'ref_drift_ppm', 'ref_jitter_ms', 'ref_zero_frames', 'ref_forced_frames', 'ref_late_dropped']),
                }, 'INFO', { everyMs: 60000 });
            }
            const ring = this.nativeMediaRingCounters(entry);
            if (ring) this.voiceDiag?.('mic-page-buffer', { stream, ...ring }, ring.lost_ms > 0 || ring.holes > 5 ? 'WARN' : 'INFO');
        } else if (event === 'stats' && payload.video) {
            // Оболочка: кадры, кбит/с, пропуски (затор), повторы неподвижного экрана;
            // страница: сколько кадров дошло и сколько раз пересобирался декодер.
            const v = payload.video;
            const level = (Number(v.dropped) > 0 || (entry && entry.pageFramesWindow === 0)) ? 'WARN' : 'INFO';
            this.voiceDiag?.('native-video-stats', { stream, ...v, ...this.nativeMediaPageCounters(entry) }, level, { everyMs: 60000 });
        }
    }

    /** Счётчики страницы за окно с прошлого вызова (кадры дошли/битые) и сброс окна. */
    nativeMediaPageCounters(entry) {
        if (!entry) return {};
        const out = {
            page_frames: entry.pageFramesWindow || 0,
            page_frames_total: entry.pageFrames || 0,
            page_bad_frames: entry.badFrames || 0,
        };
        entry.pageFramesWindow = 0;
        return out;
    }

    /** Эластичный буфер звука (native_audio_ring.js) за минуту: заминки страницы и чем они кончились. */
    nativeMediaRingCounters(entry) {
        const ring = entry?.audio?.ringStats;
        const now = Date.now();
        if (!ring || now - (entry.ringSeenAt || 0) < 60000) return null;
        entry.ringSeenAt = now;
        const last = entry.ringSeen || {};
        const ms = key => Math.round(((ring[key] || 0) - (last[key] || 0)) / 48);
        entry.ringSeen = { ...ring };
        return {
            holes: (ring.underruns || 0) - (last.underruns || 0),
            hole_ms: ms('concealed'),
            cut_ms: ms('skipped'),
            added_ms: ms('stretched'),
            lost_ms: ms('dropped'),
            stall_max_ms: Math.round((ring.stallMax || 0) / 48),
            reserve_ms: Math.round((ring.reserve || 0) / 48),
        };
    }

    handleNativeMediaFrame(bytes) {
        const frame = zaliParseMediaFrame(bytes);
        const state = this.nativeMediaState();
        if (!frame) {
            state.badFrames = (state.badFrames || 0) + 1;
            if (state.badFrames === 1 || state.badFrames % 500 === 0) {
                this.voiceDiag?.('native-media-bad-frame', { count: state.badFrames, bytes: bytes?.byteLength || 0 }, 'WARN');
            }
            return;
        }
        const entry = state.streams.get(frame.stream);
        if (!entry || entry.ended) return;
        entry.pageFrames = (entry.pageFrames || 0) + 1;
        entry.pageFramesWindow = (entry.pageFramesWindow || 0) + 1;
        if (!entry.firstFrameAt) entry.firstFrameAt = Date.now();
        if (frame.kind === ZALI_MEDIA_KIND_AUDIO) {
            entry.audio?.push(frame);
        } else if (frame.kind === ZALI_MEDIA_KIND_VIDEO) {
            entry.video?.push(frame, entry.codec);
        }
    }

    /**
     * Открывает нативный поток и отдаёт MediaStream после первого кадра.
     * kind: 'mic' | 'camera' | 'screen'; options: для экрана {fps, maxHeight, audio, cursor},
     * для микрофона {processing: {aec, ns, agc}}.
     */
    /**
     * defaultIfUnknown: сохранённый id может быть от движка (WebKit/Chromium хешируют
     * id по origin) — оболочка его не знает (not_found). Тогда — устройство по
     * умолчанию из оболочки, а не getUserMedia (на macOS это снова VoiceProcessingIO).
     * Одно место для всех вызовов: микрофон, камера, превью.
     */
    async openNativeMediaStream(params = {}) {
        try {
            return await this.openNativeMediaStreamOnce(params);
        } catch (error) {
            if (!(params.defaultIfUnknown && params.deviceId && error?.code === 'not_found')) throw error;
            this.voiceDiag?.('native-media-unknown-device', { kind: params.kind, deviceId: String(params.deviceId).slice(0, 12) }, 'WARN');
            return this.openNativeMediaStreamOnce({ ...params, deviceId: '' });
        }
    }

    /**
     * startTimeoutMs — сколько ждать ответа `started`: на Android перед ним системное окно
     * согласия на захват экрана, человек может думать дольше 10 с.
     */
    async openNativeMediaStreamOnce({ kind, deviceId = '', sourceId = '', options = {}, firstFrameTimeoutMs = 5000, startTimeoutMs = 10000 } = {}) {
        if (!this.nativeCaptureAvailable(kind)) throw new Error(`нативный захват ${kind} недоступен`);
        const transportOk = await this.ensureNativeMediaTransport();
        if (!transportOk) throw new Error('транспорт кадров не поднялся');
        const state = this.nativeMediaState();
        const stream = state.nextStream++;
        let firstFrame;
        const firstFramePromise = new Promise((resolve) => { firstFrame = resolve; });
        const trace = (stage, details, level) => this.voiceDiag?.(stage, { stream, kind, ...details }, level);
        const entry = { stream, kind, codec: '', label: '', ended: false, audio: null, video: null, tracks: [], info: null };
        // Общий браузер: звук его страниц оболочка шлёт тем же потоком (Windows — process
        // loopback по дереву WebView2). Без приёмника кадры звука выбрасывались, и звук
        // браузера слышал только запустивший — из своих динамиков.
        const wantsAudio = kind === 'mic' || ((kind === 'screen' || kind === 'browser') && !!options.audio);
        const wantsVideo = kind === 'camera' || kind === 'screen' || kind === 'browser';
        if (wantsAudio) entry.audio = new ZaliNativeAudioSink(kind === 'mic' ? firstFrame : null);
        if (wantsVideo) {
            entry.video = new ZaliNativeVideoSink({
                onFirstFrame: firstFrame,
                onNeedKeyframe: () => this.requestNativeKeyframe(stream),
                trace,
            });
        }
        state.streams.set(stream, entry);
        entry.openedAt = Date.now();
        trace('native-media-open', { deviceId: String(deviceId || '').slice(0, 12), sourceId: String(sourceId || ''), options: JSON.stringify(options) });
        try {
            await Promise.all([entry.audio?.start(), entry.video?.start()]);
            const started = await this.nativeMediaRequest('start', { stream, kind, deviceId, sourceId, options }, startTimeoutMs);
            entry.codec = started?.codec || entry.codec;
            entry.label = started?.label || '';
            entry.info = started || null;
            const gotFrame = await Promise.race([
                firstFramePromise.then(() => true),
                // Поток закрыли раньше первого кадра (транспорт пропал, оболочка
                // сообщила о недоступности) — не ждать таймаута.
                new Promise(r => { entry.onEnd = () => r(false); }),
                new Promise(r => setTimeout(() => r(false), firstFrameTimeoutMs)),
            ]);
            if (!gotFrame) throw new Error(entry.ended ? 'поток закрыт до первого кадра' : `нет кадров за ${firstFrameTimeoutMs} мс`);
        } catch (error) {
            trace('native-media-open-failed', {
                error: error?.message || String(error),
                code: error?.code || '',
                ms: Date.now() - entry.openedAt,
                started: !!entry.info,
                frames: entry.pageFrames || 0,
            }, 'WARN');
            this.endNativeMediaStream(stream, 'start-failed');
            throw error;
        }
        // Плавный мьют микрофона (voice_call.js: setVoiceMuted) — через усиление приёмника.
        if (kind === 'mic' && entry.audio?.track) {
            const sink = entry.audio;
            entry.audio.track.__zaliFade = (target, ms) => sink.setGain(target, ms);
        }
        const tracks = [entry.video?.track, entry.audio?.track].filter(Boolean);
        for (const track of tracks) {
            // Остановка дорожки страницей (track.stop() в resetVoiceState, смена
            // устройства) должна закрыть захват в оболочке — у генератора своего
            // канала обратно нет.
            const nativeStop = track.stop.bind(track);
            track.stop = () => {
                nativeStop();
                this.stopNativeMediaStream(stream, 'track-stopped');
            };
            try {
                Object.defineProperty(track, 'label', { value: entry.label || `${kind} (native)`, configurable: true });
            } catch (e) {}
        }
        entry.tracks = tracks;
        trace('native-media-started', {
            ms: Date.now() - entry.openedAt,
            width: entry.info?.width || 0,
            height: entry.info?.height || 0,
            codec: entry.codec || '',
            video: entry.video?.mode || '',
            audio: entry.audio ? (entry.audio.writer ? 'generator' : 'worklet') : '',
            label: entry.label || '',
            // Windows: частота микрофона и устройства вывода, признак Bluetooth Hands-Free (devices.rs).
            hfp: entry.info?.bluetoothHandsfree ? 1 : '',
            mixHz: entry.info?.mixHz || '',
            instead: entry.info?.replacedBluetoothMic || '',
            renderDevice: entry.info?.renderDevice || '',
            renderHz: entry.info?.renderHz || '',
        });
        const media = new MediaStream(tracks);
        media.__zaliNativeStream = stream;
        // Фактическое устройство (камера по умолчанию, когда id не задан) — у
        // дорожки-генератора нет getSettings().deviceId.
        media.__zaliDeviceId = String(entry.info?.deviceId || deviceId || '');
        // Ответ started целиком (например, audioExcludesApp у экрана).
        media.__zaliNativeInfo = entry.info || null;
        return media;
    }

    requestNativeKeyframe(stream) {
        const entry = this.nativeMediaState().streams.get(stream);
        if (!entry || entry.ended) return;
        const now = Date.now();
        if (now - (entry.keyframeAskedAt || 0) < 500) return;
        entry.keyframeAskedAt = now;
        this.postNativeMessage({ type: NativeMessageTypes.MEDIA_REQUEST, op: 'request_keyframe', stream });
    }

    /** Страница больше не нуждается в потоке: закрыть захват в оболочке. */
    stopNativeMediaStream(stream, reason = 'page') {
        const entry = this.nativeMediaState().streams.get(stream);
        if (!entry || entry.ended) return;
        this.postNativeMessage({ type: NativeMessageTypes.MEDIA_REQUEST, op: 'stop', stream });
        this.endNativeMediaStream(stream, reason);
    }

    /** Поток закончился (любая сторона): закрыть приёмники, погасить дорожки. */
    endNativeMediaStream(stream, reason) {
        const state = this.nativeMediaState();
        const entry = state.streams.get(stream);
        if (!entry || entry.ended) return;
        entry.ended = true;
        state.streams.delete(stream);
        try { entry.onEnd?.(); } catch (e) {}
        entry.audio?.close();
        entry.video?.close();
        for (const track of entry.tracks) {
            if (track.readyState !== 'ended') {
                try { Object.getPrototypeOf(track).stop.call(track); } catch (e) {}
                // Генератор/канвас не шлёт 'ended' при собственном stop() — шлём сами,
                // на это подписаны stopScreenShare и др.
                try { track.dispatchEvent(new Event('ended')); } catch (e) {}
            }
        }
        this.voiceDiag?.('native-media-ended', {
            stream,
            kind: entry.kind,
            reason,
            seconds: entry.firstFrameAt ? Math.round((Date.now() - entry.firstFrameAt) / 1000) : 0,
            frames: entry.pageFrames || 0,
            video: entry.video?.mode || '',
            decoderResets: entry.video?.resets || 0,
        });
    }

    /** Список устройств оболочки: {audioinput: [...], videoinput: [...]}, элементы {id, label, isDefault}. */
    async listNativeMediaDevices() {
        const res = await this.nativeMediaRequest('list_devices', {}, 5000);
        return {
            audioinput: Array.isArray(res?.audioinput) ? res.audioinput : [],
            videoinput: Array.isArray(res?.videoinput) ? res.videoinput : [],
        };
    }

    /** Экраны и окна для окна выбора: [{id, kind:'display'|'window', title, app, thumb, width, height}]. */
    async listNativeScreenSources({ thumbWidth = 320 } = {}) {
        const res = await this.nativeMediaRequest('list_screen_sources', { options: { thumbWidth } }, 8000);
        return Array.isArray(res?.sources) ? res.sources : [];
    }

    /**
     * Эхо/шум/громкость нашей обработки микрофона (core APM) — на лету.
     * flags — `{aec, ns, agc}` (или один boolean на все три), tuning — тонкая настройка
     * (`voiceTuning()` в prefs.js: сила шумодава, затвор, уровень голоса), speakerLabel —
     * выбранные динамики (`echoSpeakerLabel()`; null — не менялись).
     */
    setNativeVoiceProcessing(flags, tuning = null, speakerLabel = null) {
        const f = typeof flags === 'boolean' ? { aec: flags, ns: flags, agc: flags } : { aec: !!flags?.aec, ns: !!flags?.ns, agc: !!flags?.agc };
        return this.postNativeMessage({
            type: NativeMessageTypes.MEDIA_REQUEST,
            op: 'set_processing',
            options: { ...f, ...(tuning ? { tuning } : {}), ...(speakerLabel === null ? {} : { speakerLabel }) },
        });
    }

    /** Хоть один поток идёт из оболочки (для журнала и тестов). */
    isNativeMediaStream(stream) {
        return !!stream && typeof stream.__zaliNativeStream === 'number';
    }
});

window.ZaliNativeMediaFormat = { parse: zaliParseMediaFrame, encode: zaliEncodeMediaFrame };
