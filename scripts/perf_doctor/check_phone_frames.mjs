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

// Касание обязано отвечать: «сначала тормозит, потом рывок» (2026-12-22) — это ожидания перед стартом,
// которых счётчик потерянных кадров не видит.
for (const f of ['mobile_pager.js', 'geo_view.js', 'hub_tiles.js', 'viewport.js']) {
    need(!/playAfterRaster/.test(read(`web/src/interface/${f}`)), `${f}: playAfterRaster держит движение на первом кадре до 150 мс`);
}
need(/listen\('pointerdown', 600, true\)/.test(viewport) && /arm\.port1\.onmessage/.test(viewport), 'viewport.js: outsideInteraction без цикла кадров под пальцем — переход начнётся на кадр позже');
const css = read('web/style.css');
need(/html body \.contacts \.sidebar-channel \{\s*transition: transform /.test(css), 'style.css: строка списка должна плавно сжиматься под пальцем — до въезда чата это единственный отклик');
need(/!this\._mobileNavPending/.test(read('web/src/interface/mobile.js')), 'mobile.js: док уезжает раньше чата, который ждёт свою ленту');
for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/--[\w-]+\s*:/.test(m[2]) && m[1].split(',').some((one) => /body\S*\.mobile-nav-(dragging|animating|instant)$/.test(one.trim()))) {
        bad.push(`style.css: переменная на ${m[1].trim().replace(/\s+/g, ' ')} наследуется — каждый переход пересчитает стили всего документа`);
    }
}
const list = read('web/src/interface/message_list.js');
need(/prerenderChat\(\{ peer = '', channelId = '' \} = \{\}\)/.test(list) && /if \(this\.chatFeedReady\(\)\)/.test(list), 'message_list.js: лента должна рисоваться под пальцем (prerenderChat), а не между касанием и въездом');
need(/this\.whilePressed\(/.test(read('web/src/interface/mobile.js')), 'mobile.js: заготовка чата — через whilePressed: таймер под пальцем не успевает');
need(/_msgFollowState\.gap = box\.scrollHeight/.test(viewport), 'viewport.js: applyScrollRestore обязан обновить отступ, иначе место чтения тут же теряется');
const slide = 'transition: transform .32s cubic-bezier(.35,.4,.2,1);'; // с места — разгон, без прыжка в первом кадре
need(/PAGER_TAP_EASING = 'cubic-bezier\(\.35,\.4,\.2,1\)'/.test(read('web/src/interface/mobile_pager.js')), 'mobile_pager.js: касание вкладки — с той же кривой разгона, что и чат');
need(!/setTimeout\(finish, \d/.test(read('web/src/interface/mobile_pager.js')), 'mobile_pager.js: страховка — через PAGER_GUARD_MS, короткая обрывает анимацию');
need(css.split(slide).length - 1 === 2, 'style.css: у #viewChat и .mobile-dock должна быть одна кривая и длительность');

// Касание посреди перехода продолжает движение, а не обрывает его (пропадало 66–100% пути).
const pagerCode = read('web/src/interface/mobile_pager.js');
need(/this\.mobilePagerContinue\(from, target, sections, doSwitch\)/.test(pagerCode), 'mobile_pager.js: второе касание должно продолжать ленту (mobilePagerContinue)');
need(/if \(state\.active \|\| !this\.isMobileLayout\?\.\(\)\) return;/.test(pagerCode), 'mobile_pager.js: нажатие (mobilePagerPrepareTap) не должно обрывать идущий переход');
need(/this\.mobilePagerEnd\(index, \{ retarget: true \}\)/.test(pagerCode), 'mobile_pager.js: касание во время доводки после пальца меняет цель, а не перескакивает');

// Во время движения главный поток не будят: разбуженный, он задерживает кадр на такт (33 мс вместо 16,7).
const mobileCode = read('web/src/interface/mobile.js');
const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
for (const m of rules.matchAll(/([^{}]+)\{/g)) {
    for (const one of m[1].split(/,(?![^()]*\))/)) {
        if (/(\.mobile-dock-btn|\.chat-back-btn|\.contact|\.sidebar-channel):active/.test(one)) {
            bad.push(`style.css: ${one.trim()} — браузер снимает :active посреди перехода; нажатие показывают .is-pressed и .press-hold`);
        }
    }
}
need(/#viewChat:not\(\.active\)[^{]*\{[^}]*translateX\(100%\)/.test(rules), 'style.css: спрятанный чат — translateX(100%), как пишет mobile.js: другая запись той же точки запускает холостой переход');
need(!/\.chat-back-btn\s*\{[^}]*transition:[^;}]*background/.test(rules), 'style.css: переход background у «назад» идёт на главном потоке весь уезд чата');
need((pagerCode.match(/this\.mobilePagerHoldEnter\(target\)/g) || []).length === 2 && /style\.animation = 'none'/.test(pagerCode), 'mobile_pager.js: view-enter въезжающего экрана спорит с лентой за transform, и ленту двигает главный поток');
need(/bindPressedState\(\)/.test(mobileCode) && /addEventListener\('touchend', endPress\)/.test(mobileCode), 'mobile.js: нажатый вид должен сниматься до движения или после него');
need(/mobileInTransition\?\.\(\)/.test(viewport), 'viewport.js: достройка строк чата обязана ждать конца перехода');
need(/afterMobileTransition\(resolve\)/.test(read('web/src/interface/zalicoin.js')), 'zalicoin.js: ответы сервера не рисуются посреди въезда экрана');

// Настройка «Держать экраны готовыми» обязана действовать и в стилях, и в пейджере.
need(/data-warm-screens="off"/.test(read('web/style.css')), 'style.css: нет data-warm-screens');
need(/#viewMap\.view\.is-warm:not\(\.active\)\s*\{\s*display:\s*block/.test(read('web/style.css')), 'style.css: спрятанная карта должна быть display:block, как открытая, и весить больше общего правила');
need(/#viewMap\.is-warm\)\s*\{\s*will-change:\s*transform, opacity/.test(read('web/style.css')), 'style.css: у готовых экранов will-change должен держать и opacity — иначе view-enter рисует экран дважды');
need(/warmScreens === 'off'/.test(read('web/src/interface/mobile_pager.js')), 'mobile_pager.js: не смотрит на warmScreens');
need(/id="inputWarmScreens"/.test(read('web/index.html')), 'index.html: нет переключателя inputWarmScreens');

if (bad.length) { console.error(bad.map((b) => `  [FAIL] ${b}`).join('\n')); process.exit(1); }
console.log('кадры на телефоне: OK');
