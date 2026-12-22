// Эластичный буфер звука от оболочки (web/src/interface/native_audio_ring.js): заминка главного
// потока страницы не должна ни терять слоги, ни щёлкать, ни копить задержку навсегда.
// До 2026-12-22 кольцо выбрасывало всё сверх 80 мс и обрывало звук в тишину.
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const src = fs.readFileSync(path.join(REPO_ROOT, 'web/src/interface/native_audio_ring.js'), 'utf8');
const { ZaliElasticRing, zaliAudioRingWorkletSource } = new Function(`${src}; return { ZaliElasticRing, zaliAudioRingWorkletSource };`)();

// «Голос»: 140 Гц с обертонами и слоговой огибающей.
const RATE = 48000;
const voice = Float32Array.from({ length: RATE * 20 }, (_, i) => {
    const t = i / RATE;
    const env = 0.25 + 0.2 * Math.sin(2 * Math.PI * 3 * t);
    let v = 0;
    for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * 140 * h * t + h) / h;
    return v * env * 0.4;
});
const maxStep = (o) => { let m = 0; for (let i = 1; i < o.length; i++) m = Math.max(m, Math.abs(o[i] - o[i - 1])); return m; };
const SOURCE_STEP = maxStep(voice);

/** Блоки по 10 мс, доставка откладывается паузами страницы [[когда, сколько] мс]; вывод — по 128 отсчётов. */
function play({ stalls = [], ppm = 0, seconds = 12 }) {
    const ring = new ZaliElasticRing();
    const out = new Float32Array(Math.floor(seconds * RATE / 128) * 128);
    let block = 0;
    let depth = 0;
    let worst = 0;
    for (let pos = 0; pos < out.length; pos += 128) {
        const now = pos / 48;
        for (;;) {
            let at = (block + 1) * 10 * (1 + ppm * 1e-6);
            for (const [from, ms] of stalls) if (at >= from && at < from + ms) at = from + ms;
            if (at > now) break;
            ring.push(voice.slice(block * 480, block * 480 + 480));
            block += 1;
        }
        const t0 = performance.now();
        ring.pull(out.subarray(pos, pos + 128));
        worst = Math.max(worst, performance.now() - t0);
        depth = ring.size / 48;
    }
    return { out, stats: ring.stats, depth, reserve: ring.reserve / 48, worst };
}

console.log('\n== ровный поток ==');
{
    const r = play({});
    // Без заминок буфер прозрачен: выход — тот же звук со сдвигом.
    let shift = 0;
    while (shift < 4800 && Math.abs(r.out[RATE + shift + 7] - voice[RATE + 7]) > 1e-6) shift += 1;
    const same = shift < 4800 && [0, 1000, 50000, 200000].every((i) => Math.abs(r.out[RATE + shift + i] - voice[RATE + i]) < 1e-6);
    record('звук не меняется', same && r.stats.underruns === 0 && r.stats.skipped === 0, `задержка ${(shift / 48).toFixed(0)} мс`);
    record('задержка не больше 45 мс', shift / 48 <= 45);
}

console.log('\n== заминки страницы ==');
{
    const short = play({ stalls: [[3000, 18], [5000, 18], [7000, 18]] });
    record('заминка 18 мс не слышна', short.stats.underruns === 0, `дыр ${short.stats.underruns}`);
    const mid = play({ stalls: [[5000, 150]] });
    record('150 мс: ничего не потеряно', mid.stats.dropped === 0, `вырезано при догоне ${Math.round(mid.stats.skipped / 48)} мс`);
    record('150 мс: задержка вернулась', mid.depth < 90, `${mid.depth.toFixed(0)} мс через 7 с`);
    record('150 мс: без щелчков', maxStep(mid.out) <= SOURCE_STEP * 1.35, `шаг ${maxStep(mid.out).toFixed(3)} против ${SOURCE_STEP.toFixed(3)}`);
    const long = play({ stalls: [[5000, 300]] });
    record('300 мс: ничего не потеряно', long.stats.dropped === 0 && long.depth < 90, `буфер ${long.depth.toFixed(0)} мс`);
    const often = play({ stalls: Array.from({ length: 10 }, (_, k) => [2000 + k * 900, 50]) });
    record('частые заминки 50 мс: запас вырос, дыр не больше трёх', often.stats.underruns <= 3, `дыр ${often.stats.underruns}, запас ${often.reserve.toFixed(0)} мс`);
    const dead = play({ stalls: [[5000, 2000]] });
    record('2 с без страницы: старое не догоняется', dead.depth < 600 && dead.stats.dropped > 0, `буфер ${dead.depth.toFixed(0)} мс`);
}

console.log('\n== часы микрофона и вывода расходятся ==');
for (const ppm of [3000, -3000]) {
    const r = play({ ppm, seconds: 18 });
    record(`${ppm > 0 ? '+' : ''}${ppm} ppm: без дыр и роста задержки`, r.stats.underruns === 0 && r.depth < 70 && r.stats.dropped === 0,
        `вставлено ${Math.round(r.stats.stretched / 48)} мс, вырезано ${Math.round(r.stats.skipped / 48)} мс, буфер ${r.depth.toFixed(0)} мс`);
    record(`${ppm > 0 ? '+' : ''}${ppm} ppm: без щелчков`, maxStep(r.out) <= SOURCE_STEP * 1.35, `шаг ${maxStep(r.out).toFixed(3)}`);
}

console.log('\n== исходник AudioWorklet ==');
{
    let Processor = null;
    const posted = [];
    class AudioWorkletProcessor { constructor() { this.port = { postMessage: (m) => posted.push(m), onmessage: null }; } }
    new Function('AudioWorkletProcessor', 'registerProcessor', 'currentTime', zaliAudioRingWorkletSource())(AudioWorkletProcessor, (_, c) => { Processor = c; }, 0);
    const p = new Processor();
    for (let k = 0; k < 6; k++) p.port.onmessage({ data: voice.slice(k * 480, k * 480 + 480) });
    const out = new Float32Array(128);
    for (let k = 0; k < 8; k++) p.process([], [[out]]);
    record('собирается, играет и шлёт счётчики', out.some((v) => v !== 0) && posted[0]?.stats?.reserve > 0);
}

if (failures) {
    process.stdout.write(`\naudio ring: ${failures} проверок не прошло\n`);
    process.exit(1);
}
process.stdout.write('\naudio ring: ок\n');
