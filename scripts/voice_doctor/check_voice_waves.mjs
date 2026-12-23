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

console.log('\n== волна по краю плитки ==');
{
    const cfg = ZaliInterface.VOICE_WAVE;
    for (const [w, h, r] of [[480, 270, 16], [176, 112, 16], [1200, 675, 16], [100, 60, 0]]) {
        const { points, harmonics } = api.voiceWaveEdgePath(w, h, r);
        const n = points.length / 5;
        let gap = 0, outward = true, inside = true, unit = true;
        for (let i = 0; i < n; i++) {
            const [x, y, nx, ny] = points.subarray(i * 5, i * 5 + 4);
            const j = (i + 1) % n * 5;
            gap = Math.max(gap, Math.hypot(points[j] - x, points[j + 1] - y));
            unit &&= Math.abs(Math.hypot(nx, ny) - 1) < 1e-5;
            outward &&= (x - w / 2) * nx + (y - h / 2) * ny > 0;
            inside &&= x > -0.01 && y > -0.01 && x < w + 0.01 && y < h + 0.01;
        }
        record(`${w}×${h}: контур замкнут, нормали наружу`, gap <= cfg.EDGE_STEP + 0.01 && unit && outward && inside, `точек ${n}, шаг до ${gap.toFixed(1)}`);
        const per = 2 * (w + h) - (8 - 2 * Math.PI) * r;
        const shortest = per / Math.max(...harmonics);
        record(`${w}×${h}: гармоники целые, на гребень хватает точек`, harmonics.every(Number.isInteger) && shortest > cfg.EDGE_STEP * 5, `волна от ${shortest.toFixed(0)} px`);
    }
    const css = (await import('node:fs')).readFileSync(new URL('../../web/style.css', import.meta.url), 'utf8');
    record('холст в CSS выходит за плитку ровно на гребень', css.includes(`inset: -${cfg.EDGE_REACH}px;\n    width: calc(100% + ${cfg.EDGE_REACH * 2}px)`));

    // Какой холст рисуется: у аватара или по краю; с камерой — только по краю.
    const drawn = [];
    const tile = video => ({ classList: { contains: c => c === 'has-video' && video }, querySelector: s => ({ s }) });
    const frame = (edge, video) => {
        drawn.length = 0;
        const one = Object.create(api);
        one._voiceWaves = null;
        one._voiceWaveAt = 0;
        one._voiceWaveOnEdge = edge;
        one._voiceTileNodes = new Map([['anya', tile(video)]]);
        one.readVoiceWaveInput = () => 0.6;
        one.drawVoiceWave = c => drawn.push(c.s);
        one.drawVoiceWaveEdge = c => drawn.push(c.s);
        one.voiceWaveFrame(1000);
        return drawn.join();
    };
    record('выключено — волна у аватара, с камерой её нет', frame(false, false) === '.voice-wave' && frame(false, true) === '');
    record('включено — по краю, в том числе с камерой', frame(true, false) === '.voice-wave-edge' && frame(true, true) === '.voice-wave-edge');
}

if (failures) { console.log(`\n${failures} проверок не прошло`); process.exit(1); }
console.log('\nвсе проверки прошли');
