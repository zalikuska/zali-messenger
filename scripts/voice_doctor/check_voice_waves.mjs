// Волны громкости вокруг человека (voice_waves.js): высота — от громкости, скорость — от
// громкости и изменения звука, круг без шва, в тишине цикл стоит.
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface, sandbox } = loadZaliInterface({});
const api = Object.create(ZaliInterface.prototype);
api.audioPrefs = {};
const DT = 1 / 60;
const TOP = ZaliInterface.VOICE_WAVE.LAYERS[0];
const flat = [0.5, 0.5, 0.5, 0.5, 0.5];
const run = (level, bandsAt, frames = 120) => {
    const wave = api.createVoiceWave();
    const from = Array.from(wave.phases);
    let step = 0;
    for (let i = 0; i < frames; i++) {
        const before = wave.level;
        api.stepVoiceWave(wave, level, bandsAt(i), DT);
        step = Math.max(step, Math.abs(wave.level - before));
    }
    const travel = Array.from(wave.phases).reduce((s, p, i) => s + Math.abs(p - from[i]), 0);
    let peak = 0;
    for (let i = 0; i < 360; i++) peak = Math.max(peak, api.voiceWaveHeight(wave, TOP, i * Math.PI / 180));
    return { wave, travel, peak, step };
};

console.log('\n== высота и скорость ==');
{
    const quiet = run(0.2, () => flat);
    const loud = run(0.9, () => flat);
    record('громче — выше', loud.peak > quiet.peak * 2, `${quiet.peak.toFixed(2)} → ${loud.peak.toFixed(2)}`);
    record('гребень не выходит за холст', loud.peak <= 1);
    record('громче — быстрее', loud.travel > quiet.travel * 1.3, `${quiet.travel.toFixed(1)} → ${loud.travel.toFixed(1)}`);
    const lively = run(0.9, i => flat.map((v, b) => v + 0.12 * Math.sin(i * 0.8 + b)));
    record('меняющийся звук быстрее ровного той же громкости', lively.travel > loud.travel * 1.15, `${loud.travel.toFixed(1)} → ${lively.travel.toFixed(1)}`);
    record('подъём мягкий: за кадр не больше 12 % высоты', run(1, () => flat).step < 0.12);
    const a = api.voiceWaveHeight(loud.wave, TOP, 0);
    const b = api.voiceWaveHeight(loud.wave, TOP, Math.PI * 2);
    record('круг смыкается без шва', Math.abs(a - b) < 1e-9);
}

console.log('\n== громкость: шорох не волна, речь не упирается в максимум ==');
{
    const meter = (db, floor = -80) => ({
        voiceFloorDb: floor,
        analyser: { fftSize: 512, getFloatTimeDomainData: out => out.fill(10 ** (db / 20)) },
    });
    const at = (db, floor) => api.voiceWaveLoudness(meter(db, floor));
    record('шум комнаты у самого порога — 0', at(-52, -58) === 0);
    record('тихая < обычная < громкая', at(-34) < at(-20) && at(-20) < at(-11), [-34, -20, -11].map(d => at(d).toFixed(2)).join(' '));
    record('обычная речь (−18 дБFS) оставляет запас', at(-18) > 0.5 && at(-18) < 0.85, at(-18).toFixed(2));
    const m = meter(-30);
    api.voiceWaveLoudness(m);
    record('чтение в кадре не двигает минимум шума счётчика', m.voiceFloorDb === -80);
}

console.log('\n== цикл кадров: будится голосом, в тишине стоит ==');
{
    let queued = null;
    let asked = 0;
    sandbox.requestAnimationFrame = fn => { asked += 1; queued = fn; return asked; };
    const tile = { classList: { contains: () => false }, querySelector: () => ({}) };
    api._voiceTileNodes = new Map([['anya', tile]]);
    let db = -18;
    api._voiceWaveMeters = new Map([['anya', {
        voiceFloorDb: -80,
        analyser: { fftSize: 512, getFloatTimeDomainData: out => out.fill(10 ** (db / 20)) },
    }]]);
    api.drawVoiceWave = () => {};
    api.wakeVoiceWaves({ anya: 0 });
    record('тишина цикл не будит', asked === 0);
    api.wakeVoiceWaves({ anya: 50 });
    api.wakeVoiceWaves({ anya: 50 });
    record('голос будит один цикл', asked === 1);
    let now = 1000;
    const spin = n => { for (let i = 0; i < n && queued; i++) { const fn = queued; queued = null; fn(now += 16.7); } };
    spin(60);
    record('пока говорит — рисует', !!queued && api._voiceWaves.get('anya').level > 0.4);
    db = -100;
    spin(400);
    record('замолчал — волна улеглась, кадров больше нет', !queued && api._voiceWaves.get('anya').level === 0);
}

if (failures) { console.log(`\n${failures} проверок не прошло`); process.exit(1); }
console.log('\nвсе проверки прошли');
