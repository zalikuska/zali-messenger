// Ядро «Карты» на Rust (geo/wasm → web/src/modules/geo_wasm.js) через настоящую обёртку
// geo_core.js: сутки точек раз в 5 с должны считаться за миллисекунды, стоянка находиться
// одна (а не на каждом повороте), сжатый след — укладываться в шифртекст следа сервера
// (TRACK_BLOB_MAX = 96 КБ в server/src/geo.rs, с запасом на base64 и конверт).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = rel => fs.readFileSync(path.join(root, 'web/src/modules', rel), 'utf8');
globalThis.window = globalThis;
new Function(read('geo_wasm.js') + read('geo_core.js'))();
const C = window.ZaliGeoCore;

const fail = (msg) => { console.error(`FAIL ${msg}`); process.exitCode = 1; };
if (!(await C.ready())) {
    fail('WASM-модуль не поднялся');
    process.exit(1);
}

// Детерминированный шум, чтобы проверка не мигала.
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pts = [];
const t0 = Date.UTC(2026, 11, 18, 8);
let lat = 55.75;
let lon = 37.6;
for (let i = 0; i < 17280; i++) {
    const stay = i > 3000 && i < 3720; // час на месте
    if (!stay) { const h = i / 400; lat += Math.sin(h) * 6.3e-5; lon += Math.cos(h) * 1.1e-4; } // ~5 км/ч
    pts.push(lat + (rnd() - 0.5) * 4e-5, lon + (rnd() - 0.5) * 4e-5, t0 + i * 5000);
}

let t = performance.now();
const simp = C.simplify(pts, 8);
const dw = C.dwells(pts, 50, 5 * 60000);
const enc = C.encode(simp);
const dec = C.decode(enc);
const proj = C.project(simp, 15, 0, 0, 1.5);
const runs = C.projectRuns(simp, 15, 0, 0, 1.5, t0 + 17280 * 5000, 86400000, 12);
const ms = performance.now() - t;

if (!simp || simp.length / 3 > 1000) fail(`упрощение оставило ${simp && simp.length / 3} точек из 17280`);
if (!dw || dw.length !== 1 || Math.abs((dw[0].end - dw[0].start) / 60000 - 60) > 5) fail(`стоянки: ${JSON.stringify(dw)}`);
if (!enc || enc.length > 48 * 1024) fail(`сжатый след ${enc && enc.length} байт`);
if (!dec || dec.length !== simp.length) fail('decode(encode(x)) потерял точки');
for (let i = 0; dec && i < dec.length; i += 3) {
    if (Math.abs(dec[i] - simp[i]) > 1e-5 || Math.abs(dec[i + 2] - simp[i + 2]) > 500) { fail(`точка ${i / 3} разошлась`); break; }
}
if (!proj || proj.length < 6) fail('проекция пустая');
// Остывание следа (geo_trail.js рисует по штриху на ступень): прогоны отсортированы по ступени,
// каждый отрезок покрыт ровно раз, точек столько же, сколько у project.
if (!runs || runs.xy.length !== proj.length) fail('projectRuns: точки разошлись с project');
else {
    let covered = 0;
    let sorted = true;
    for (let r = 0; r < runs.runs.length; r += 3) {
        covered += runs.runs[r + 2] - runs.runs[r + 1] + 1;
        if (r && runs.runs[r] < runs.runs[r - 3]) sorted = false;
    }
    if (covered !== runs.xy.length / 3 - 1) fail(`projectRuns покрыл ${covered} отрезков из ${runs.xy.length / 3 - 1}`);
    if (!sorted) fail('projectRuns: прогоны не по порядку ступеней');
    // Сутки точек по времени монотонны — ломаных не больше, чем ступеней (12), а не по отрезку.
    if (runs.runs.length / 3 > 12) fail(`projectRuns: ${runs.runs.length / 3} ломаных вместо ≤ 12`);
}
if (C.decode(new Uint8Array([84, 1, 255, 255, 255, 15])) !== null) fail('мусор раскодировался');
if (ms > 200) fail(`сутки точек считались ${ms.toFixed(0)} мс`);

if (!process.exitCode) {
    console.log(`ok: 17280 точек → ${simp.length / 3}, стоянка ${Math.round((dw[0].end - dw[0].start) / 60000)} мин, ${enc.length} байт, ${ms.toFixed(1)} мс`);
}
