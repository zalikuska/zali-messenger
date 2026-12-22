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
need((pagerCode.match(/this\.mobilePagerHoldEnter\(target\)/g) || []).length === 3 && /style\.animation = 'none'/.test(pagerCode), 'mobile_pager.js: view-enter въезжающего экрана спорит с лентой за transform, и ленту двигает главный поток');
need(/bindPressedState\(\)/.test(mobileCode) && /addEventListener\('touchend', endPress\)/.test(mobileCode), 'mobile.js: нажатый вид должен сниматься до движения или после него');
need(/mobileInTransition\?\.\(\)/.test(viewport), 'viewport.js: достройка строк чата обязана ждать конца перехода');
need(/afterMobileTransition\(resolve\)/.test(read('web/src/interface/zalicoin.js')), 'zalicoin.js: ответы сервера не рисуются посреди въезда экрана');

// Ведение капсулы (2026-12-22): лента из копий пяти экранов рисовалась заново на каждый жест, и FPS падал.
const startCode = pagerCode.slice(pagerCode.indexOf('mobilePagerStartLive(sections, index) {'), pagerCode.indexOf('mobilePagerRelease(index) {'));
need(/this\.mobilePagerStartLive\(sections, index\)\) return;/.test(pagerCode), 'mobile_pager.js: под капсулой должны ехать сами экраны (mobilePagerStartLive), а не их копии');
need(startCode && !/mobilePager(Capture|Build|Synthetic)\(|cloneNode|getComputedStyle/.test(startCode), 'mobile_pager.js: в начале ведения нельзя снимать копии экранов — это работа под пальцем');
// Первое открытие вкладки: разметка — в простое, а не в обработчике касания; карта не рисует посреди движения.
need(/this\.warmMobileScreens\(\);/.test(pagerCode), 'mobile_pager.js: Хаб, ZaliCoin и карта должны готовиться в простое (warmMobileScreens)');
need(/mobileInTransition\?\.\(\) \? 'busy'/.test(read('web/src/interface/geo_view.js')) && /const paused = this\.paused\?\.\(\)/.test(read('web/src/modules/geo_map.js')), 'карта не должна рисовать, пока экран едет или спрятан');

need(/:not\(\.active\):not\(\.is-under\) \{\s*display: grid;\s*transform: translate3d\(100%, 0, 0\);/.test(rules), 'style.css: готовый экран должен стоять вплотную к правому краю — дальше Chromium заранее его не рисует');
for (const m of rules.matchAll(/([^{}]+)\{([^{}]*will-change[^{}]*)\}/g)) {
    if (/\.hub-tile-(art|text|value)/.test(m[1]) && !/\.is-lifted/.test(m[1])) bad.push('style.css: постоянные слои у плиток Хаба рисуются на его въезде — только под .is-lifted (правка)');
}
const hubCode = read('web/src/interface/hub_tiles.js');
need(/this\.patchHubGrid\(grid, /.test(hubCode) && /morphListChildren\(grid, /.test(hubCode), 'hub_tiles.js: из-за одной цифры нельзя пересоздавать все плитки (patchHubGrid)');
need(/hubDataChanged\(\)/.test(read('web/src/interface/support_hub.js')), 'support_hub.js: спрятанный Хаб обновляется в тишине (hubDataChanged), а не на въезде');
need(/whenMobileQuiet\(\(\) => idle\(first, 5000\), still\)/.test(read('web/src/interface/sounds.js')), 'sounds.js: прогрев звуков не должен попадать на первое касание');
const pagerSrc = read('web/src/interface/mobile_pager.js');
const cssSrc = read('web/style.css');
need(/mobilePagerStartLive\(sections, index\) \{\s+const state = [^\n]+\s+this\.mobileShelveChat\(\)/.test(pagerSrc) && /if \(animate\) this\.mobileShelveChat\(\)/.test(pagerSrc), 'mobile_pager.js: чат на время езды вкладок должен стоять дальше края (лимит WebView 100 МБ)');
need(/mobile-sidebar-open #viewChat\[data-shelved\]/.test(cssSrc) && !/\n#viewChat\[data-shelved\]/.test(cssSrc), 'style.css: полка чата не должна действовать на открытый чат');
need(/clip-path: inset\(-80px 0 0 0\)/.test(cssSrc), 'style.css: слой листа карты шире экрана — лишний ряд кусков');
need(/mobilePagerPrimeRaster\(snap\);/.test(pagerSrc), 'mobile_pager.js: второй список должен один раз нарисоваться заранее');
need((pagerSrc.match(/animate\(this\.mobilePagerPath\(/g) || []).length === 2, 'mobile_pager.js: экраны не должны уезжать дальше одной ширины');
need(/this\._streamSidebarRaf = -1;/.test(list), 'message_list.js: история сервера не перерисовывает список посреди въезда');

// Настройка «Держать экраны готовыми» обязана действовать и в стилях, и в пейджере.
need(/data-warm-screens="off"/.test(read('web/style.css')), 'style.css: нет data-warm-screens');
need(/#viewMap\.view\.is-warm:not\(\.active\)\s*\{\s*display:\s*block/.test(read('web/style.css')), 'style.css: спрятанная карта должна быть display:block, как открытая, и весить больше общего правила');
need(/#viewMap\.is-warm\)\s*\{\s*will-change:\s*transform, opacity/.test(read('web/style.css')), 'style.css: у готовых экранов will-change должен держать и opacity — иначе view-enter рисует экран дважды');
need(/warmScreens === 'off'/.test(read('web/src/interface/mobile_pager.js')), 'mobile_pager.js: не смотрит на warmScreens');
need(/id="inputWarmScreens"/.test(read('web/index.html')), 'index.html: нет переключателя inputWarmScreens');

// Нижние листы и клавиатура (2026-12-22): тень листа расширяла его слой за края экрана (вдвое больше кусков),
// а клавиатура меняла размер страницы, и всё рисовалось заново под едущим листом.
const mainKt = read('apps/android/app/src/main/java/org/zalikus/messenger/MainActivity.kt');
need((rules.match(/clip-path: inset\(-40px 0 0 0\)/g) || []).length >= 2, 'style.css: тень нижних листов обрезается по бокам (clip-path), иначе слой листа шире экрана');
need(/WindowInsets\.imeAnimationTarget/.test(mainKt) && !/\.imePadding\(\)/.test(mainKt.replace(/\/\/.*$/gm, '')), 'MainActivity.kt: высота клавиатуры сообщается один раз (imeAnimationTarget), а не на каждом шаге');
need(/if \(webHandlesKeyboard\) Modifier\.fillMaxSize\(\)/.test(mainKt), 'MainActivity.kt: на телефоне вебвью под клавиатуру не сжимается — содержимое поднимает веб');
need(mainKt.indexOf('window.__zaliKeyboard(window') > 0 && mainKt.indexOf('window.__zaliKeyboard(window') < mainKt.indexOf("setProperty('--m-safe-bottom'"), 'MainActivity.kt: __zaliKeyboard — до записи отступов, иначе стили считаются дважды');
need(/window\.__zaliKeyboard = /.test(mobileCode) && /KEYBOARD_OVERLAYS/.test(mobileCode), 'mobile.js: нет приёма высоты клавиатуры от оболочки');
need(/window\.__zaliKeyboardInset \|\| 0/.test(read('web/src/interface.js')), 'interface.js: zaliUsableViewportHeight должна вычитать клавиатуру');
need(/--m-safe-nav/.test(mainKt) && /height: var\(--m-full-h/.test(rules), 'спрятанные экраны не должны зависеть от клавиатуры (--m-safe-nav, --m-full-h)');
for (const f of ['zalicoin', 'confirm_dialog', 'contact_local', 'bug_report', 'raffles']) {
    need(/this\.focusSheetField\(/.test(read(`web/src/interface/${f}.js`)), `${f}.js: фокус в поле листа — через focusSheetField, иначе клавиатура приходит посреди въезда`);
}
// Чат открывался со второго раза (2026-12-22): Chromium не присылает click, если палец сполз > 8 px или список докатывался.
need(/this\.bindRowTap\(contactsEl\)/.test(mobileCode) && /ZaliInterface\.TAP_DRIFT = \d+/.test(mobileCode), 'mobile.js: касание строки чата распознаётся само (bindRowTap), а не по click браузера');
need(/const DRAG_ACTIVATE = ZaliInterface\.TAP_DRIFT;/.test(mobileCode), 'mobile.js: свайп к чату начинается там, где кончается касание (TAP_DRIFT), иначе откроется не тот чат');

// Иконку вкладки WebView загружал и рисовал заново на каждую смену размера — до 330 мс.
need(/rel="icon"/.test(read('scripts/bundle_web.py')) && /rel=\\?"icon/.test(read('apps/android/app/build.gradle.kts')), 'Android-копия index.html должна идти без <link rel="icon"> (bundle_web.py и build.gradle.kts)');

if (bad.length) { console.error(bad.map((b) => `  [FAIL] ${b}`).join('\n')); process.exit(1); }
console.log('кадры на телефоне: OK');
