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
    const run = (ms, level) => { for (let t = 0; t < ms; t += 20) { if (t % 80 === 0) a.updateScreenDuck(level); now += 20; step?.(); } };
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
    a.voice.meterRemote.get('anya').autoLevel.appliedDb = 3;
    a.applyRemoteBoost('anya');
    record('выравнивание громкости — плавно, без ступеньки', level.ramps === 1);
    a.applyRemoteBoost('anya');
    record('без изменений — уровень не дёргаем', level.ramps === 1);
}

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
