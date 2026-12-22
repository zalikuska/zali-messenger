#!/usr/bin/env node
// Анимация, которая меняет размеры или отступы, считает раскладку на каждом кадре; фильтр с blur,
// clip-path и тень — перерисовку. Хуже того: одно такое свойство в ключевых кадрах снимает с
// композитора ВСЮ анимацию элемента, вместе с transform и opacity, — так разворот ленты серверов
// (box-shadow рядом с transform), плитки хаба (width/height) и лист карты (max-height) роняли
// кадры и на мощных машинах (2026-12-21, трасса Chromium: Animation.compositeFailed).
// Замены — скилл performance, «Анимации: только композитор».
//
//   node check_animation_properties.mjs [style.css]   — другой файл, чтобы проверить саму проверку
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const css = fs.readFileSync(process.argv[2] || path.join(ROOT, 'web/style.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
const lineOf = (i) => css.slice(0, i).split('\n').length;

const LAYOUT = /^((min-|max-)?(width|height)|top|right|bottom|left|inset.*|margin.*|padding.*|flex.*|grid-.*|gap|font-size|line-height|letter-spacing|border(-\w+)?-width)$/;
const PAINT = /^(box-shadow|clip-path|background(-\w+)*|border-color|border-radius|color|stroke.*|fill|(-webkit-)?mask.*)$/;
const COMPOSITED = /^(transform|translate|scale|rotate|opacity)$/;

// Переходы размеров, оставленные осознанно: крошечный элемент вне потока, разовое движение.
const SMALL = [
    '.update-strip[data-state="downloading"]::before',      // полоска загрузки обновления
    '.voice-meter-fill', '.cache-usage-bar > span', '.rf-bar i', '.cu-meter > i', // полоски-индикаторы
    '.zr-track', '.zr-thumb', '.zr-fill',                   // ползунок настроек
    '.chat-scroll-thumb',                                   // полоса прокрутки, 6 px
    '.settings-body .server-toggle.settings-toggle > input[type="checkbox"]::after', // нажатый тумблер
];

const bad = [];
for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; depth && i < css.length; i += 1) depth += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0;
    const body = css.slice(m.index + m[0].length, i);
    const props = new Set([...body.matchAll(/[{;]\s*([\w-]+)\s*:/g)].map((x) => x[1]));
    const layout = [...props].filter((p) => LAYOUT.test(p));
    const paint = [...props].filter((p) => PAINT.test(p));
    const at = `style.css:${lineOf(m.index)} @keyframes ${m[1]}`;
    if (layout.length) bad.push(`${at}: раскладка на каждом кадре — ${layout.join(', ')}`);
    if (/filter\s*:[^;}]*blur\(/.test(body)) bad.push(`${at}: blur() считается в главном потоке и уводит за собой transform`);
    if (paint.length && [...props].some((p) => COMPOSITED.test(p))) {
        bad.push(`${at}: ${paint.join(', ')} рядом с transform/opacity — разнести на две анимации`);
    }
}
for (const m of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    const t = /(?:^|[;\s])transition(?:-property)?\s*:\s*([^;]+)/.exec(m[2]);
    if (!t) continue;
    const props = t[1].split(/,(?![^(]*\))/).map((s) => s.trim().split(/\s+/)[0]).filter((p) => LAYOUT.test(p) || p === 'all');
    const selector = m[1].replace(/\s+/g, ' ').trim();
    if (props.length && !SMALL.includes(selector)) {
        bad.push(`style.css:${lineOf(m.index + m[1].length)} ${selector.slice(0, 90)}: transition ${props.join(', ')}`);
    }
}
// Непрозрачное окно во весь слой: размытие под ним не видно, но считается каждый кадр появления.
for (const m of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    if (m[1].trim() === '.server-overlay' && /backdrop-filter\s*:\s*(?!none)/.test(m[2])) {
        bad.push(`style.css:${lineOf(m.index + m[1].length)} .server-overlay: размытие под непрозрачным окном`);
    }
}
// Web Animations: размеры и тень в кадрах .animate([...]).
if (!process.argv[2]) {
    for (const dir of ['web/src/interface', 'web/src/modules']) {
        for (const name of fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.js'))) {
            const src = fs.readFileSync(path.join(ROOT, dir, name), 'utf8');
            for (const m of src.matchAll(/\.animate\(\s*(\[[\s\S]{0,900}?\])\s*,/g)) {
                const hit = m[1].match(/[{,\s](width|height|left|top|maxHeight|boxShadow|borderWidth|clipPath|filter|transformOrigin)\s*:/);
                if (hit && !(name === 'smooth_scroll.js' && hit[1] === 'filter')) { // размытие в движении — только WebKit
                    bad.push(`${dir}/${name}:${src.slice(0, m.index).split('\n').length} .animate(): ${hit[1]}`);
                }
            }
        }
    }
}
if (bad.length) {
    console.log(`  ✗ анимации мимо композитора:\n    ${bad.join('\n    ')}`);
    process.exit(1);
}
console.log('  ✓ анимации и переходы — transform/opacity; размеры, тень и blur() кадры не считают');
