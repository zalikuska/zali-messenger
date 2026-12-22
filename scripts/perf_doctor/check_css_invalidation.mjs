#!/usr/bin/env node
// Селектор «атрибут/класс body … > *» без признака в правой части: Chromium и WebKit не знают, какие
// узлы он затрагивает, и смена этого атрибута пересчитывает стили ВСЕЙ страницы. Так смена
// data-nav-mode («Чаты» ↔ «Сервера») стоила 72–78 мс на касание (V2036, 2026-12-21).
// Проверяем состояния, которые переключаются навигацией; темы и настройки меняются редко.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NAV_STATES = ['[data-nav-mode', '[data-sidebar-panel', '[data-geo-sidebar', '.mobile-sidebar-open',
    '.mobile-list-visible', '.mobile-nav-animating', '.mobile-nav-instant', '.mobile-nav-dragging', '.kbd-open'];
const css = fs.readFileSync(path.join(ROOT, 'web/style.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));

const split = (text, re) => {
    const out = [];
    let depth = 0;
    let cur = '';
    for (const c of text) {
        if (c === '(' || c === '[') depth += 1;
        if (c === ')' || c === ']') depth -= 1;
        if (!depth && re.test(c)) { out.push(cur.trim()); cur = ''; } else cur += c;
    }
    out.push(cur.trim());
    return out.filter(Boolean);
};
// Псевдоклассы, кроме :is()/:where(), признака не дают.
const bare = (part) => part.replace(/::?[\w-]+(\((?:[^()]|\([^()]*\))*\))?/g, (m) => (/^:(is|where)\(/.test(m) ? m : ''));

const bad = [];
for (const m of css.matchAll(/([^{};]+)\{/g)) {
    const selector = m[1].trim();
    if (!selector || selector.startsWith('@')) continue;
    for (const one of split(selector, /,/)) {
        const parts = split(one.replace(/\s*([>+~])\s*/g, ' '), /\s/);
        if (parts.length < 2) continue;
        if (/[.#[]|^[a-z]/i.test(bare(parts.at(-1)).replace('*', ''))) continue;
        const left = parts.slice(0, -1).join(' ');
        if (NAV_STATES.some((state) => left.includes(state))) {
            bad.push(`style.css:${css.slice(0, m.index + m[0].length).split('\n').length} ${one}`);
        }
    }
}
if (bad.length) {
    console.log(`  ✗ навигация пересчитывает стили всей страницы:\n    ${bad.join('\n    ')}`);
    process.exit(1);
}
console.log('  ✓ у правил, зависящих от навигации, справа класс, а не «*»');
