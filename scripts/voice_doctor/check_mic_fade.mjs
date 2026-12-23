// Плавный мьют/размут нативного микрофона (2026-12-14): native_media.js (усиление приёмника
// ZaliNativeAudioSink) и voice_call.js (setVoiceMuted → fadeVoiceMicTrack).
// Мьют не обрывает звук щелчком, размут не включает микрофон рывком на полную громкость.
import fs from 'node:fs';
import path from 'node:path';
import { loadZaliInterface, REPO_ROOT } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

// Настоящий класс приёмника — текстом из исходника (он не часть ZaliInterface).
const src = fs.readFileSync(path.join(REPO_ROOT, 'web/src/interface/native_media.js'), 'utf8');
const start = src.indexOf('class ZaliNativeAudioSink {');
const end = src.indexOf('\nclass ZaliNativeVideoSink');
const Sink = new Function(`${src.slice(start, end)}; return ZaliNativeAudioSink;`)();

const frame = (sink) => { const pcm = new Float32Array(480).fill(1); sink.applyGain(pcm, 1); return pcm; };

console.log('\n== приёмник: рампа усиления по отсчётам ==');
{
    const s = new Sink(null);
    const a = frame(s);
    record('по умолчанию — без изменений', a.every((v) => v === 1));
    s.setGain(0, 40); // 40 мс = 1920 отсчётов = 4 кадра
    const f = [frame(s), frame(s), frame(s), frame(s), frame(s)];
    const mono = f.every((pcm) => pcm.every((v, i) => i === 0 || v <= pcm[i - 1] + 1e-7));
    record('затухание монотонное, без скачка', mono && f[0][0] > 0.99 && f[0][479] < 0.57 && f[0][479] > 0.55, `${f[0][0].toFixed(3)}→${f[0][479].toFixed(3)}`);
    record('спад ровный на слух: на середине −12 дБ, а не −6', Math.abs(20 * Math.log10(f[1][479]) + 12) < 0.2, `${(20 * Math.log10(f[1][479])).toFixed(1)} дБ`);
    record('за 40 мс доходит до тишины и остаётся там', f[3][479] === 0 && f[4].every((v) => v === 0));
    s.setGain(1, 80);
    const up = frame(s);
    record('размут нарастает с нуля, а не сразу', up[0] < 0.01 && up[479] > 0.015 && up[479] < 0.016, `${up[0].toFixed(3)}→${up[479].toFixed(3)}`);
    s.setGain(0, 0);
    record('0 мс — сразу', frame(s).every((v) => v === 0));
    const st = new Sink(null);
    const pcm = new Float32Array([1, 1, 1, 1]);
    st.setGain(0, 0); st.setGain(1, 1 / 48); st.applyGain(pcm, 2);
    record('стерео: оба канала отсчёта с одним усилением', pcm[0] === pcm[1] && pcm[2] === pcm[3]);
}

const { ZaliInterface } = loadZaliInterface({});

function client() {
    const api = Object.create(ZaliInterface.prototype);
    api.voiceTrace = () => {};
    const calls = [];
    const track = { kind: 'audio', readyState: 'live', enabled: true, __zaliFade: (t, ms) => calls.push([t, ms]) };
    api.voice = { muted: false, localStream: { getAudioTracks: () => [track] } };
    return { api, track, calls };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n== мьют: сначала затухание, потом дорожка выключается ==');
{
    const { api, track, calls } = client();
    api.setVoiceMuted(true);
    record('затухание запрошено', JSON.stringify(calls) === JSON.stringify([[0, ZaliInterface.VOICE_MUTE_FADE_MS]]));
    record('дорожка пока включена (иначе затухания не услышать)', track.enabled === true);
    await sleep(ZaliInterface.VOICE_MUTE_FADE_MS + 80);
    record('после затухания дорожка выключена', track.enabled === false);
    record('после выключения усиление снова 1 (клон «Послушать себя» не глохнет)', JSON.stringify(calls.at(-1)) === JSON.stringify([1, 0]));
}

console.log('\n== размут: с нуля до полной громкости ==');
{
    const { api, track, calls } = client();
    api.voice.muted = true; track.enabled = false;
    api.setVoiceMuted(false);
    record('сначала 0, потом нарастание', JSON.stringify(calls) === JSON.stringify([[0, 0], [1, ZaliInterface.VOICE_UNMUTE_FADE_MS]]), JSON.stringify(calls));
    record('дорожка включена', track.enabled === true);
}

console.log('\n== размут посреди затухания — дорожка не выключается следом ==');
{
    const { api, track, calls } = client();
    api.setVoiceMuted(true);
    await sleep(10);
    api.setVoiceMuted(false);
    await sleep(ZaliInterface.VOICE_MUTE_FADE_MS + 80);
    record('дорожка включена', track.enabled === true);
    record('нарастание с текущего уровня (без сброса в 0)', JSON.stringify(calls.at(-1)) === JSON.stringify([1, ZaliInterface.VOICE_UNMUTE_FADE_MS]) && !calls.slice(1).some((c) => c[1] === 0));
}

console.log('\n== «Звук» и звук демонстрации: затихают, а не обрываются ==');
{
    const { api } = client();
    const media = (volume) => {
        const seen = [];
        let v = volume, m = false;
        return { seen, dataset: { watching: '1' }, paused: false, get volume() { return v; }, set volume(x) { v = x; seen.push(x); }, get muted() { return m; }, set muted(x) { if (x && !m) seen.push('muted'); m = x; } };
    };
    const audio = media(0.8), screen = media(0.6), quiet = media(0);
    api.audioPrefs = { masterVolumePercent: 100, screenVolumePercents: { a: 60 } };
    Object.assign(api.voice, { deafened: true, remoteAudios: new Map([['a', audio], ['b', quiet]]), remoteScreens: new Map([['a', screen]]) });
    api.applyRemoteBoost = () => {};
    api.remoteScreenHasAudio = () => true;
    api.applyVoiceDeafenState();
    record('граф играет сам (громкость элемента 0) — глушим сразу', quiet.muted);
    record('в первый миг звук ещё идёт', !audio.muted && !screen.muted && audio.volume === 0.8);
    await sleep(60);
    api.applyScreenVolume('a'); // приглушение на время речи тикает и посреди затухания
    await sleep(ZaliInterface.MEDIA_FADE_MS + 60);
    for (const [name, el, from] of [['голос', audio, 0.8], ['демонстрация', screen, 0.6]]) {
        const steps = el.seen.slice(0, el.seen.indexOf('muted'));
        const worst = steps.reduce((w, x, i) => Math.max(w, (i ? steps[i - 1] : from) - x), 0);
        record(`${name}: громкость только вниз, шагами, потом выключение`, el.muted && steps.length >= 8 && worst < from * 0.35 && steps.every((x, i) => !i || x <= steps[i - 1]), `${steps.length} шагов, самый большой ${(worst / from * 100).toFixed(0)} %`);
        record(`${name}: громкость вернулась на место под мьютом`, el.volume === from);
    }
    api.voice.deafened = false;
    api.applyVoiceDeafenState();
    record('включили «Звук» — снова слышно', !audio.muted && !screen.muted && audio.volume === 0.8 && screen.volume === 0.6);
    api.voice.deafened = true;
    api.applyVoiceDeafenState();
    await sleep(50);
    api.voice.deafened = false;
    api.applyVoiceDeafenState();
    await sleep(ZaliInterface.MEDIA_FADE_MS + 60);
    record('передумали посреди затухания — звук остался', !audio.muted && !screen.muted && audio.volume === 0.8);
}

console.log('\n== <audio> без графа: ползунок, смена пути и iOS ==');
{
    const { api } = client();
    const media = (volume, fixed = false) => {
        let v = volume;
        const seen = [];
        return { seen, paused: false, muted: false, get volume() { return v; }, set volume(x) { seen.push(x); if (!fixed) v = x; } };
    };
    const wait = () => sleep(ZaliInterface.MEDIA_FADE_MS + 60);
    const a = media(0.8);
    api.setRemoteElementVolume(a, 0);
    record('ползунок в ноль — в первый миг звук ещё идёт', a.volume === 0.8);
    await wait();
    record('ползунок в ноль — тишина шагами, без мьюта', a.volume === 0 && !a.muted && a.seen.length >= 8, `${a.seen.length} шагов`);
    api.setRemoteElementVolume(a, 0.5);
    record('ползунок вернули — громкость сразу', a.volume === 0.5 && !a.muted);
    api.setRemoteElementVolume(a, 0);
    await sleep(50);
    api.fadeOutMedia(a); // «Звук» посреди затухания от ползунка
    await wait();
    api.setRemoteElementVolume(a, 0.7);
    record('«Звук» выключили посреди него — ползунок звук не вернёт', a.muted);
    const b = media(0.8);
    api.fadeOutMedia(b);
    await sleep(50);
    api.setRemoteElementVolume(b, 0.3);
    await wait();
    record('громкость, выбранная во время затухания, не теряется', b.muted && b.volume === 0.3);
    // Голос перешёл с элемента на граф посреди затухания: элемент молчит сразу и насовсем.
    const c = media(0.8);
    const param = () => ({ value: 1, setTargetAtTime() {} });
    const source = {};
    const ctx = { state: 'running', currentTime: 0, addEventListener() {} };
    Object.assign(api.voice, {
        deafened: true, audioContext: ctx, remoteAudios: new Map([['c', c]]),
        meterRemote: new Map([['c', { alive: true, source }]]),
        remoteBoost: new Map([['c', { ctx, source, makeup: 1, gain: { gain: param() }, level: { gain: param() } }]]),
    });
    api.audioPrefs = { masterVolumePercent: 100 };
    api.applyVoiceTone = () => {};
    api.fadeOutMedia(c);
    await sleep(50);
    api.applyRemoteBoost('c');
    const muted = c.muted && c.volume === 0;
    await wait();
    record('перешли на граф посреди затухания — элемент не оживает', muted && c.muted && c.volume === 0);
    const ios = media(1, true);
    api.fadeOutMedia(ios);
    await sleep(30);
    record('iOS громкость не меняет — глушим сразу', ios.muted);
}

console.log('\n== дорожка движка (без __zaliFade) — как раньше, сразу ==');
{
    const { api, track } = client();
    delete track.__zaliFade;
    api.setVoiceMuted(true);
    record('выключена сразу', track.enabled === false);
}

console.log('\n== индикаторы: голос над шумом, а не весь сигнал ==');
{
    const api = Object.create(ZaliInterface.prototype);
    const sine = (dbfs) => { const amp = Math.sqrt(2) * 10 ** (dbfs / 20); return Float32Array.from({ length: 512 }, (_, i) => amp * Math.sin(i * 0.3)); };
    let cur = sine(-50);
    const meter = { analyser: { fftSize: 512, getFloatTimeDomainData: (b) => b.set(cur) } };
    let noise = 0;
    for (let i = 0; i < 40; i++) noise = Math.max(noise, api.computeVoiceLevel(meter));
    record('ровный остаток шума −50 дБFS — индикатор молчит', noise === 0, String(noise));
    cur = sine(-25);
    const speech = api.computeVoiceLevel(meter);
    record('речь −25 дБFS над ним — видна', speech > 0.3 && speech < 0.6, speech.toFixed(2));
    cur = sine(-120);
    api.computeVoiceLevel(meter);
    cur = sine(-70);
    record('после тишины (мьют) тихий фон −70 дБFS не зажигает', api.computeVoiceLevel(meter) === 0);
}

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
