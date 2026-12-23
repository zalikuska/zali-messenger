// Сведение голосов на приёме (web/src/interface/voice_mix.js, prefs.js: applyRemoteBoost) и дубль
// пакетов в SDP (voice_media.js: voiceSdpForPeer). Жалоба 2026-12-22: «проглатывания» и «каша».
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

// Часы и таймер приглушения — свои: проверка идёт в виртуальном времени.
let now = 1000;
let step = null;
const { ZaliInterface } = loadZaliInterface({
    performance: { now: () => now },
    setInterval: (fn) => { step = fn; return 1; },
    clearInterval: () => { step = null; },
    AudioContext: class {},
});
const make = () => {
    const a = Object.create(ZaliInterface.prototype);
    a.voiceTrace = () => {};
    a.voiceDiag = () => {};
    a.saveAudioPrefs = () => {};
    a.audioPrefs = { masterVolumePercent: 100, peerVolumePercents: {}, screenVolumePercents: {}, duckScreen: true };
    a.voice = { peerConnections: new Map(), remoteAudios: new Map(), meterRemote: new Map(), remoteScreens: new Map(), memberStates: {} };
    return a;
};

console.log('\n== дубль пакетов (RED) в SDP ==');
{
    const a = make();
    const sdp = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 13 110', 'a=mid:0', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1', 'a=rtpmap:63 red/48000/2', 'a=fmtp:63 111/111', 'a=rtpmap:9 G722/8000', ''].join('\r\n');
    const out = a.voiceSdpForPeer(sdp);
    const m = out.split('\r\n').find((l) => l.startsWith('m=audio'));
    record('RED первым, остальные на месте', m === 'm=audio 9 UDP/TLS/RTP/SAVPF 63 111 9 0 13 110', m);
    record('fmtp дубля не тронут, битрейт Opus задан', out.includes('a=fmtp:63 111/111\r\n') && /a=fmtp:111 .*maxaveragebitrate=64000/.test(out));
    record('повторная правка ничего не меняет', a.voiceSdpForPeer(out).split('\r\n').find((l) => l.startsWith('m=audio')) === m);
    record('движок без RED — порядок прежний', /m=audio 9 UDP\/TLS\/RTP\/SAVPF 111 9/.test(a.voiceSdpForPeer(sdp.replace('111 63 9', '111 9').replace(/a=rtpmap:63.*\r\na=fmtp:63.*\r\n/, ''))));
    for (let i = 0; i < 6; i++) a.voice.peerConnections.set(`p${i}`, {});
    record('большая комната — обычный Opus', /SAVPF 111 63/.test(a.voiceSdpForPeer(sdp)));
}

console.log('\n== тембр ==');
{
    const RATE = 48000;
    // «Голос»: шум с наклоном; `cut` — глухой микрофон.
    const speech = (cut) => {
        let seed = 3, low = 0, lp = 0, lp2 = 0;
        return Float32Array.from({ length: RATE * 30 }, () => {
            seed = (seed * 16807) % 2147483647;
            const white = seed / 2147483647 - 0.5;
            low += 0.1 * (white - low);
            const v = low + white * 0.05;
            lp += cut * (v - lp);
            lp2 += cut * (lp - lp2);
            return lp2;
        });
    };
    const measure = (pcm, voiced = true) => {
        const a = make();
        const meter = { floatData: new Float32Array(512), analyser: { context: { sampleRate: RATE } } };
        for (let i = 0; i + 512 < pcm.length; i += 3840) { meter.floatData.set(pcm.subarray(i, i + 512)); a.updateVoiceTone('anya', meter, voiced); }
        return meter.tone?.appliedDb || 0;
    };
    const clear = measure(speech(1));
    const dull = measure(speech(0.08));
    record('яркий голос не трогаем', clear === 0, `${clear.toFixed(1)} дБ`);
    record('глухому возвращаем согласные, но не больше 5 дБ', dull > 3 && dull <= 5, `${dull.toFixed(1)} дБ`);
    record('по шуму в паузах не решаем', measure(speech(0.08), false) === 0);
}

console.log('\n== демонстрация тише, пока говорят ==');
{
    const a = make();
    let last = 1, jump = 0;
    const run = (ms, level) => {
        for (let t = 0; t < ms; t += 10) {
            if (t % 80 === 0) a.updateScreenDuck(level);
            now += 10;
            step?.();
            jump = Math.max(jump, Math.abs(20 * Math.log10(video.volume / last)));
            last = video.volume;
        }
    };
    const video = { volume: 1, muted: false, dataset: { watching: '1' }, srcObject: { getAudioTracks: () => [{ readyState: 'live' }] } };
    a.voice.remoteScreens.set('anya', video);
    run(1000, 0);
    record('тишина — звук экрана на полную', a.screenDuckFactor() === 1);
    run(200, 0.4);
    record('заговорили — за 0,2 с почти вниз', video.volume < 0.45, video.volume.toFixed(2));
    run(2000, 0.4);
    record('во время речи −8 дБ и таймер стоит', Math.abs(video.volume - 0.4) < 0.01 && !step);
    run(400, 0);
    record('пауза между словами не качает звук', Math.abs(video.volume - 0.4) < 0.01);
    run(4000, 0);
    record('замолчали — вернулась', video.volume === 1 && !step);
    // Громкость <video> меняется ступенью: шаг в 1,6 дБ (0.2b128) трещал на первом слоге.
    record('шаги громкости не слышны', jump <= 0.51, `до ${jump.toFixed(2)} дБ`);
    run(300, 0.4);
    a.setScreenDuckEnabled(false);
    record('выключили — сразу на полную', video.volume === 1 && !step);
    run(500, 0.4);
    record('выключено — не приглушаем', video.volume === 1);
    a.setScreenDuckEnabled(true);
    run(300, 0.4);
    a.voice = { remoteScreens: new Map() };
    step?.();
    record('звонок кончился посреди речи — таймер снят', !step);
}

console.log('\n== выход голосов ==');
{
    const a = make();
    const links = [];
    const param = (v = 0) => ({ value: v, ramps: 0, setTargetAtTime(x) { this.value = x; this.ramps += 1; } });
    const node = (kind, extra = {}) => ({ kind, connect(to) { links.push([kind, to.kind]); }, disconnect() {}, ...extra });
    const ctx = { state: 'running', currentTime: 0, destination: { kind: 'out' }, addEventListener() {},
        createGain: () => node('gain', { gain: param(1) }),
        createStereoPanner: () => node('pan', { pan: param(0) }),
        createBiquadFilter: () => node('eq', { frequency: param(), Q: param(), gain: param() }),
        createDynamicsCompressor: () => node('comp', { threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }) };
    a.voice.audioContext = ctx;
    for (const p of ['anya', 'boris']) {
        a.voice.remoteAudios.set(p, { volume: 1 });
        a.voice.meterRemote.set(p, { alive: true, source: node('src'), autoLevel: { appliedDb: 0 } });
        a.applyRemoteBoost(p);
    }
    record('на выход идёт одна шина, а не каждый голос', links.filter(([, to]) => to === 'out').length === 1);
    const level = a.voice.remoteBoost.get('anya').level.gain;
    const auto = a.voice.remoteBoost.get('anya').gain.gain;
    a.voice.meterRemote.get('anya').autoLevel.appliedDb = 3;
    a.applyRemoteBoost('anya');
    record('выравнивание громкости — плавно, без ступеньки', auto.ramps === 1);
    a.applyRemoteBoost('anya');
    record('без изменений — уровень не дёргаем', auto.ramps === 1);
    record('выравнивание — до компрессора, ползунки — после', Math.abs(auto.value - 10 ** (3 / 20)) < 1e-9 && level.ramps === 0);
    a.audioPrefs.peerVolumePercents.anya = 50;
    const full = level.value;
    a.applyRemoteBoost('anya');
    record('ползунок человека — вдвое тише', Math.abs(level.value / full - 0.5) < 1e-9 && auto.ramps === 1);
    a.audioPrefs.peerVolumePercents = {};
    a.applyRemoteBoost('anya');
    const desk = level.value;
    a.isPhoneDevice = () => true;
    a.applyRemoteBoost('anya');
    const phone = 20 * Math.log10(level.value / desk);
    record('на телефоне голос громче, чем на компьютере, на 7 дБ', Math.abs(phone - 7) < 0.01, `+${phone.toFixed(1)} дБ`);
    a.voice.deafened = true;
    a.applyRemoteBoost('anya');
    record('«Звук» выключен — тишина и на телефоне', level.value === 0);
}

console.log('\n== выравнивание громкости собеседников ==');
{
    const RATE = 48000, TICK = 3840;
    const db = (v) => 20 * Math.log10(v);
    // «Речь»: слоги 4 раза в секунду с паузами между фразами, средний уровень голоса — `level` дБFS.
    const talk = (level, seconds, { wobble = 0, knock = 0 } = {}) => {
        let seed = 11;
        const amp = 10 ** (level / 20) * Math.sqrt(3) * 1.5;
        return Float32Array.from({ length: RATE * seconds }, (_, i) => {
            seed = (seed * 16807) % 2147483647;
            const t = i / RATE;
            const phrase = t % 3 < 2.2 ? 1 : 0;
            const syllable = 0.25 + 0.75 * Math.abs(Math.sin(Math.PI * 4 * t));
            const drift = 10 ** ((wobble * Math.sin(t / 2.5)) / 20);
            const hit = knock && t > 0.3 && t < 0.36 ? knock : 0;
            return (seed / 2147483647 - 0.5) * 2 * (amp * phrase * syllable * drift + hit + 1e-5);
        });
    };
    const fresh = () => Object.assign(make(), { _voiceLevelMemory: new Map() }); // хранилище у проверок общее
    const listen = (pcm, { a = fresh(), name = 'anya', hidden = false } = {}) => {
        let at = 0;
        const analyser = { fftSize: 512, getFloatTimeDomainData(out) { for (let i = 0; i < out.length; i++) out[i] = pcm[at - out.length + i] || 0; } };
        const meter = { alive: true, analyser };
        a.applyRemoteBoost = () => {};
        a.updateVoiceTone = () => {};
        a.primeVoiceLevel(name, meter);
        const gains = [];
        for (at = hidden ? RATE : TICK; at <= pcm.length; at += hidden ? RATE : TICK) {
            if (hidden) a.stepHiddenVoiceLevel(name, meter); else a.updateRemoteAutoLevel(name, meter);
            gains.push(meter.autoLevel.appliedDb);
        }
        return { a, gains, meter, at: (sec) => gains[Math.min(gains.length - 1, Math.round(sec * RATE / (hidden ? RATE : TICK)) - 1)] };
    };
    const moves = (g) => g.slice(1).reduce((s, v, i) => s + Math.abs(v - g[i]), 0);
    const out = [-14, -20, -28, -36].map((lv) => lv + listen(talk(lv, 30)).gains.at(-1));
    record('громкие и тихие микрофоны приходят к одной громкости (±1,5 дБ)', Math.max(...out) - Math.min(...out) <= 3, out.map((v) => v.toFixed(1)).join(' / '));
    const quiet = listen(talk(-36, 30));
    record('тихий собеседник на месте уже через 2,5 с', quiet.gains.at(-1) - quiet.at(2.5) < 3, `${quiet.at(2.5).toFixed(1)} из ${quiet.gains.at(-1).toFixed(1)} дБ`);
    const even = listen(talk(-26, 60, { wobble: 2 }));
    record('голос гуляет на ±2 дБ — громкость стоит', moves(even.gains.slice(125)) < 3, `${moves(even.gains.slice(125)).toFixed(1)} дБ за 50 с`);
    const clean = listen(talk(-32, 12)), hit = listen(talk(-32, 12, { knock: 0.5 }));
    record('стук в начале разговора не оставляет человека тихим', clean.at(5) - hit.at(5) < 3, `${hit.at(5).toFixed(1)} против ${clean.at(5).toFixed(1)} дБ`);
    const bg = listen(talk(-36, 30), { hidden: true });
    record('окно скрыто (игра на весь экран) — громкость та же', Math.abs(bg.gains.at(-1) - quiet.gains.at(-1)) < 2.5, `${bg.gains.at(-1).toFixed(1)} против ${quiet.gains.at(-1).toFixed(1)} дБ`);
    record('после скрытого окна анализатор и буфер — прежние', bg.meter.analyser.fftSize === 512 && (bg.meter.floatData?.length ?? 512) === 512);
    const again = listen(talk(-36, 1), { a: quiet.a });
    record('второй звонок с тем же человеком — громкость сразу', again.gains[0] > 6 && again.gains[0] <= ZaliInterface.VOICE_AUTO_LEVEL.REMEMBERED_MAX_DB, `${again.gains[0].toFixed(1)} дБ`);
    const swapped = listen(talk(-12, 6), { a: quiet.a });
    record('сменил микрофон на громкий — убавили за секунду', swapped.at(1) < 0, `${swapped.at(1).toFixed(1)} дБ`);
    // 0.2b129, «огромное эхо»: молчащего с колонками выравнивание принимало за тихий голос.
    const dialog = (peerPcm, myPcm, hidden) => {
        const a = fresh();
        let now = 0, at = 0;
        const clock = performance.now;
        const meterOf = (pcm) => ({ alive: true, analyser: { fftSize: 512, getFloatTimeDomainData(out) { for (let i = 0; i < out.length; i++) out[i] = pcm[at - out.length + i] || 0; } } });
        const peer = meterOf(peerPcm), mine = meterOf(myPcm);
        a.applyRemoteBoost = () => {};
        a.updateVoiceTone = () => {};
        performance.now = () => now;
        try {
            const step = hidden ? RATE : TICK;
            for (at = step; at <= peerPcm.length; at += step) {
                now = at / RATE * 1000;
                if (hidden) a.eachHiddenVoiceSlice(mine, () => a.noteVoiceTalk('local', a.meterBufferDb(mine)));
                else a.noteVoiceTalk('local', a.measureVoiceDb(mine));
                if (hidden) a.stepHiddenVoiceLevel('anya', peer); else a.updateRemoteAutoLevel('anya', peer);
            }
        } finally { performance.now = clock; }
        return peer.autoLevel?.appliedDb ?? 0;
    };
    const mine = talk(-20, 20);
    const echo = Float32Array.from(mine, (_, i) => (mine[i - 9600] || 0) * 10 ** (-26 / 20)); // −46 дБFS, через 200 мс
    const silent = new Float32Array(mine.length);
    for (const hidden of [false, true]) {
        const got = dialog(echo, mine, hidden);
        record(`эхо молчащего собеседника не усиливается${hidden ? ' (окно скрыто)' : ''}`, got < 1, `+${got.toFixed(1)} дБ`);
    }
    const alone = dialog(talk(-40, 20), silent, false);
    record('тихий голос, когда остальные молчат, — поднимается', alone > 12, `+${alone.toFixed(1)} дБ`);
    quiet.a.voice.meterRemote.set('anya', quiet.meter);
    quiet.a.audioPrefs.autoLevelRemote = false;
    record('выравнивание выключено в настройках — усиление ровно 1', quiet.a.remoteAutoGain('anya') === 1);
    const long = talk(-30, 12);
    for (let i = 0; i < 80; i++) listen(long, { a: quiet.a, name: `гость${i}` });
    const kept = quiet.a.voiceLevelMemory();
    record('помним не больше 64 человек', (kept.size ?? kept.length) <= ZaliInterface.VOICE_AUTO_LEVEL.REMEMBERED_PEOPLE, String(kept.size ?? kept.length));
}

console.log('\n== Android: вывод звонка — «звонок», а не «медиа» ==');
{
    const make2 = (android) => {
        const a = make();
        const opened = [];
        a.isAndroidDevice = () => android;
        a.syncRemoteAudioPlaybackMode = () => {};
        a.createVoiceAudioContext = function () {
            const ctx = { state: 'running', destination: { channelCount: 2 } };
            opened.push(ctx);
            this.syncVoiceOutputChannels(ctx);
            return ctx;
        };
        return { a, opened };
    };
    const { a, opened } = make2(true);
    record('до микрофона вывод не открываем', a.ensureVoiceAudioContext() === null && opened.length === 0);
    a.voice.localStream = {};
    record('микрофон готов — открываем, моно', !!a.ensureVoiceAudioContext() && opened[0].destination.channelCount === 1);
    a.audioPrefs.spatialVoices = true;
    a.applyAllRemoteBoost();
    record('голоса по панораме — стерео', opened[0].destination.channelCount === 2);
    const denied = make2(true);
    denied.a.voice.micError = 'нет доступа';
    record('микрофон запрещён — не ждём его', !!denied.a.ensureVoiceAudioContext());
    const desk = make2(false);
    record('компьютер и iPhone — сразу, стерео', !!desk.a.ensureVoiceAudioContext() && desk.opened[0].destination.channelCount === 2);
}

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
