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
    record('затухание монотонное, без скачка', mono && f[0][0] > 0.99 && f[0][479] < 0.76 && f[0][479] > 0.74, `${f[0][0].toFixed(3)}→${f[0][479].toFixed(3)}`);
    record('за 40 мс доходит до тишины и остаётся там', f[3][479] === 0 && f[4].every((v) => v === 0));
    s.setGain(1, 80);
    const up = frame(s);
    record('размут нарастает с нуля, а не сразу', up[0] < 0.01 && up[479] > 0.12 && up[479] < 0.13, `${up[0].toFixed(3)}→${up[479].toFixed(3)}`);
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
