#!/usr/bin/env node
// Причины потерянных кадров на телефоне, найденные по трассам V2036 2026-12-22 (скилл performance,
// «Кадры на телефоне»). Проверяет текст кода: сам кадр без устройства не измерить.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.argv[2] || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'); // другой корень — проверить саму проверку
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const bad = [];
const need = (ok, text) => { if (!ok) bad.push(text); };

const kt = read('apps/android/app/src/main/java/org/zalikus/messenger/NativeBridge.kt');
// JSONArray/JSONObject внутри шаблона в mainHandler.post сериализуется на потоке, который рисует кадры.
for (const m of kt.matchAll(/mainHandler\.post\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)) {
    if (/window\.(loadHistory|loadServerHistory|receiveMessage)\([^)]*\$/.test(m[1])) {
        bad.push(`NativeBridge.kt:${kt.slice(0, m.index).split('\n').length}: история собирается в строку на главном потоке — через deliverJson`);
    }
}
need(/private fun deliverJson\(before: String, json: String, after: String\)/.test(kt), 'NativeBridge.kt: deliverJson должен принимать готовую строку, а не JSON-объект');

// Ролик в спрятанном чате крутился вечно: 662 мс работы за 2 с простоя вместо 55.
const render = read('web/src/interface/message_render.js');
need(/dataset\.offscreen = /.test(render) && /rootMargin:\s*'160px 0px'/.test(render), 'message_render.js: гифки за экраном не ставятся на паузу');

// Настоящий клик помечает всё, что из него вытекает (Soft Navigation), — обход отрисовки всего документа.
const viewport = read('web/src/interface/viewport.js');
need(/outsideInteraction\(fn\)/.test(viewport) && /MessageChannel/.test(viewport), 'viewport.js: outsideInteraction должен уходить через MessageChannel');
need(/outsideInteraction/.test(read('web/src/interface/events.js')), 'events.js: переходы по нажатию идут мимо outsideInteraction');

// Ожидание перед стартом на вкладках добавляло 50 мс к каждому касанию.
for (const f of ['mobile_pager.js', 'geo_view.js']) {
    need(!/playAfterRaster/.test(read(`web/src/interface/${f}`)), `${f}: playAfterRaster задерживает отклик на касание — только правка Хаба`);
}

// Настройка «Держать экраны готовыми» обязана действовать и в стилях, и в пейджере.
need(/data-warm-screens="off"/.test(read('web/style.css')), 'style.css: нет data-warm-screens');
need(/#viewMap\.view\.is-warm:not\(\.active\)\s*\{\s*display:\s*block/.test(read('web/style.css')), 'style.css: спрятанная карта должна быть display:block, как открытая, и весить больше общего правила');
need(/#viewMap\.is-warm\)\s*\{\s*will-change:\s*transform, opacity/.test(read('web/style.css')), 'style.css: у готовых экранов will-change должен держать и opacity — иначе view-enter рисует экран дважды');
need(/warmScreens === 'off'/.test(read('web/src/interface/mobile_pager.js')), 'mobile_pager.js: не смотрит на warmScreens');
need(/id="inputWarmScreens"/.test(read('web/index.html')), 'index.html: нет переключателя inputWarmScreens');

if (bad.length) { console.error(bad.map((b) => `  [FAIL] ${b}`).join('\n')); process.exit(1); }
console.log('кадры на телефоне: OK');
