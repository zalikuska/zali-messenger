#!/usr/bin/env python3
"""Сторож слоёв web/style.css: CSS не должен переписывать сам себя.

    python3 scripts/check_css_layers.py          # проверка (входит в perf_doctor)
    python3 scripts/check_css_layers.py --list   # показать мёртвые объявления

Три проверки:

1. **Мёртвые объявления.** Объявление мёртвое, если ниже (или с большей
   специфичностью) то же свойство задаёт правило с тем же селектором в том же или
   более широком @-контексте — или тот же селектор за префиксом
   `body[data-design-mode="focus"]`: он всегда истинен (index.html, prefs.js).
   Так рос файл: вместо правки правила ниже дописывали «слой», который его
   перебивает. В 0.2b109 таких объявлений было 1134 (из 17,7 тыс.), их убрали.
   Не считаются: повторы внутри одного правила (запасные значения вроде
   `height:100vh; height:100dvh`) и перебивающее значение, которое движок может
   не понять (dvh, color-mix, -webkit-… — тогда прежнее остаётся запасным).
   Правка: меняй само правило, а не добавляй перебивающее ниже.

2. **Слой «Фокуса» не растёт.** Правил с префиксом `body[data-design-mode…]`
   осталось столько, сколько нельзя слить в базовые без смены победителя
   каскада (префикс добавляет специфичность (0,1,1)). Новых не добавлять: режим
   оформления один, префикс — лишний слой. Число — только вниз.

3. **Нет сохранённого CSS поверх style.css.** До 0.2b109 тема уходила в
   оболочку (SAVE_STYLE) и возвращалась при запуске отдельным <style> поверх
   файла — замороженный слой со всеми переменными старых сборок.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CSS = ROOT / 'web' / 'style.css'

# Потолок правил с префиксом режима оформления (проверка 2). Только уменьшать.
MAX_DESIGN_MODE_RULES = 649

PREFIX_RE = re.compile(r'^(?:html\s+)?body\[data-design-mode(?:=(?:"focus"|focus))?\]')
# Классы и атрибуты, которые JS ставит на <html>: селектор без префикса мог бы
# совпасть с самим <html>, а с префиксом body[…] — нет.
HTML_CLASSES = {'look-vt'}
HTML_ATTRS = {'data-kbd-focus', 'data-appearance', 'data-perf-tier', 'lang', 'style'}
UNSAFE_VALUE = re.compile(
    r'dvh|svh|lvh|dvw|svw|lvw|color-mix|oklch|oklab|\blch\(|\blab\(|light-dark|anchor|calc-size'
    r'|\bround\(|\bmod\(|\brem\(|-webkit-|-moz-|-ms-|cqw|cqh|cqi|cqb|\bcap\b|\bic\b|\blh\b|rlh'
    r'|squircle|superellipse', re.I)


# ── разбор ──────────────────────────────────────────────────────────────────

def blank_comments(text):
    out = list(text)
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c in '"\'':
            q = c
            i += 1
            while i < n and text[i] != q:
                if text[i] == '\\':
                    i += 1
                i += 1
            i += 1
        elif text.startswith('/*', i):
            j = text.find('*/', i + 2)
            j = n if j < 0 else j + 2
            for k in range(i, j):
                if out[k] != '\n':
                    out[k] = ' '
            i = j
        else:
            i += 1
    return ''.join(out)


def split_top(s, sep):
    parts, depth, cur, q = [], 0, [], None
    for ch in s:
        if q:
            cur.append(ch)
            if ch == q:
                q = None
            continue
        if ch in '"\'':
            q = ch
        elif ch in '([':
            depth += 1
        elif ch in ')]':
            depth -= 1
        if ch == sep and depth == 0:
            parts.append(''.join(cur))
            cur = []
        else:
            cur.append(ch)
    parts.append(''.join(cur))
    return parts


def ws(s):
    return re.sub(r'\s+', ' ', s).strip()


class Rule:
    def __init__(self, sels, ctx, index, line):
        self.sels, self.ctx, self.index, self.line = sels, ctx, index, line
        self.decls = []  # (prop, value, important, line)


def parse(text):
    clean = blank_comments(text)
    n = len(clean)
    rules = []

    def block_end(i):
        depth, q = 0, None
        while i < n:
            c = clean[i]
            if q:
                if c == '\\':
                    i += 2
                    continue
                if c == q:
                    q = None
            elif c in '"\'':
                q = c
            elif c == '{':
                depth += 1
            elif c == '}':
                depth -= 1
                if depth == 0:
                    return i
            i += 1
        raise SystemExit('style.css: несбалансированные скобки')

    def walk(start, end, ctx):
        i = start
        while i < end:
            while i < end and clean[i].isspace():
                i += 1
            if i >= end:
                break
            j, q, depth = i, None, 0
            while j < end:
                c = clean[j]
                if q:
                    if c == q:
                        q = None
                elif c in '"\'':
                    q = c
                elif c == '(':
                    depth += 1
                elif c == ')':
                    depth -= 1
                elif depth == 0 and c in '{;}':
                    break
                j += 1
            if j >= end:
                break
            if clean[j] in ';}':
                i = j + 1
                continue
            prelude = ws(clean[i:j])
            close = block_end(j)
            if prelude.startswith('@'):
                if prelude.split()[0].lower() in ('@media', '@supports', '@layer', '@container', '@starting-style'):
                    walk(j + 1, close, ctx + (prelude,))
            else:
                r = Rule([ws(s) for s in split_top(prelude, ',')], ctx, len(rules), clean.count('\n', 0, i) + 1)
                pos = j + 1
                for chunk in split_top(clean[j + 1:close], ';'):
                    cstart = pos
                    pos += len(chunk) + 1
                    if ':' not in chunk:
                        continue
                    prop, val = chunk.split(':', 1)
                    val = val.strip()
                    imp = bool(re.search(r'!\s*important\s*$', val, re.I))
                    if imp:
                        val = re.sub(r'\s*!\s*important\s*$', '', val, flags=re.I)
                    lead = len(chunk) - len(chunk.lstrip())
                    r.decls.append((prop.strip().lower(), ws(val), imp, clean.count('\n', 0, cstart + lead) + 1))
                rules.append(r)
            i = close + 1

    walk(0, n, ())
    return rules


# ── селекторы ───────────────────────────────────────────────────────────────

ATTR = r"""\[(?:[^\]"']|"[^"]*"|'[^']*')*\]"""


def _take_fns(s, names):
    out, args, i = [], [], 0
    pat = re.compile(r':(' + names + r')\(')
    while True:
        m = pat.search(s, i)
        if not m:
            out.append(s[i:])
            break
        out.append(s[i:m.start()])
        depth, j = 1, m.end()
        while j < len(s) and depth:
            if s[j] == '(':
                depth += 1
            elif s[j] == ')':
                depth -= 1
            j += 1
        args.append((m.group(1), s[m.end():j - 1]))
        i = j
    return ''.join(out), args


def specificity(sel):
    a = b = c = 0
    attrs = re.findall(ATTR, sel)
    s = re.sub(ATTR, ' ', sel)
    b += len(attrs)
    s, fns = _take_fns(s, 'where|is|not|has|matches|-webkit-any')
    for name, inner in fns:
        if name == 'where':
            continue
        best = max((specificity(x.strip()) for x in split_top(inner, ',') if x.strip()), default=(0, 0, 0))
        a += best[0]
        b += best[1]
        c += best[2]
    s = re.sub(r'\((?:[^()]|\([^()]*\))*\)', '', s)
    a += len(re.findall(r'#[\w-]+', s))
    b += len(re.findall(r'\.[\w-]+', s))
    pe_re = r'::[\w-]+|(?<!:):(?:before|after|first-line|first-letter)\b'
    c += len(re.findall(pe_re, s))
    s = re.sub(pe_re, ' ', s)
    b += len(re.findall(r':[\w-]+', s))
    t = re.sub(r'#[\w-]+|\.[\w-]+|:[\w-]+', ' ', s)
    c += len([x for x in re.split(r'[\s>+~]+', t) if re.match(r'^[a-zA-Z][\w-]*$', x)])
    return (a, b, c)


def subject(sel):
    depth, last, q = 0, 0, None
    for i, ch in enumerate(sel):
        if q:
            if ch == q:
                q = None
            continue
        if ch in '"\'':
            q = ch
        elif ch in '([':
            depth += 1
        elif ch in ')]':
            depth -= 1
        elif depth == 0 and ch in ' >+~':
            last = i + 1
    return sel[last:].strip()


def could_be_html(compound):
    attrs = set(re.findall(r'\[\s*([\w-]+)', compound))
    c = re.sub(ATTR, '', compound)
    c = re.sub(r'\((?:[^()]|\([^()]*\))*\)', '', c)
    tag = re.match(r'^([a-zA-Z][\w-]*)', c)
    if tag and tag.group(1).lower() != 'html':
        return False
    if re.search(r'#[\w-]+', c):
        return False
    if set(re.findall(r'\.([\w-]+)', c)) - HTML_CLASSES:
        return False
    if attrs - HTML_ATTRS:
        return False
    return True


def unprefixed(sel):
    """Тот же селектор без всегда истинного префикса режима; None — если не равносилен."""
    m = PREFIX_RE.match(sel)
    if not m:
        return None
    rest = sel[m.end():]
    if rest == '':
        return 'body'
    if rest[0] in '.[:#':
        return 'body' + rest
    inner = rest.strip()
    if not rest.startswith(' ') or inner[:1] in '>+~' or re.match(r'^(html|body|:root)\b', inner):
        return None
    if could_be_html(subject(inner)):
        return None
    return inner


# ── проверки ────────────────────────────────────────────────────────────────

def dead_declarations(rules):
    """[(line, selector, prop, killer_line)] — объявления, которые никогда не побеждают."""
    by_sel = {}
    for r in rules:
        for s in r.sels:
            by_sel.setdefault(s, []).append((r, s))
            u = unprefixed(s)
            if u:
                by_sel.setdefault(u, []).append((r, s))
    spec_cache = {}

    def sp(s):
        if s not in spec_cache:
            spec_cache[s] = specificity(s)
        return spec_cache[s]

    dead = []
    for r in rules:
        for k, (prop, _val, imp, line) in enumerate(r.decls):
            killer = None
            for s in r.sels:
                found = None
                for (r2, s2) in by_sel.get(s, ()):
                    if r2 is r or r2.ctx != r.ctx[:len(r2.ctx)]:
                        continue
                    for (p2, v2, imp2, line2) in r2.decls:
                        if p2 != prop or UNSAFE_VALUE.search(v2) or (imp and not imp2):
                            continue
                        if (imp2 and not imp) or (sp(s2), r2.index) > (sp(s), r.index):
                            found = line2
                            break
                    if found:
                        break
                if not found:
                    killer = None
                    break
                killer = found
            if killer:
                dead.append((line, ', '.join(r.sels), prop, killer))
    return dead


def main():
    text = CSS.read_text(encoding='utf-8')
    rules = parse(text)
    failures = []

    dead = dead_declarations(rules)
    if '--list' in sys.argv:
        for line, sel, prop, killer in dead:
            print(f'web/style.css:{line}  {sel} {{ {prop} }}  перебито строкой {killer}')
    if dead:
        failures.append(f'{len(dead)} мёртвых объявлений в web/style.css (перебиты ниже тем же селектором). '
                        'Правь исходное правило вместо перебивающего; список: --list')
        for line, sel, prop, killer in dead[:10]:
            failures.append(f'    web/style.css:{line}  {sel[:70]} {{ {prop} }}  ← строка {killer}')

    prefixed = sum(1 for r in rules if r.decls and any(PREFIX_RE.match(s) for s in r.sels))
    if prefixed > MAX_DESIGN_MODE_RULES:
        failures.append(f'правил с префиксом body[data-design-mode…] стало {prefixed} (потолок {MAX_DESIGN_MODE_RULES}). '
                        'Режим оформления один: пиши правило без префикса, рядом с базовым.')
    elif prefixed < MAX_DESIGN_MODE_RULES:
        print(f'  слой «Фокуса» уменьшился: {prefixed} < {MAX_DESIGN_MODE_RULES} — опусти MAX_DESIGN_MODE_RULES в {Path(__file__).name}')

    protocol = (ROOT / 'web' / 'bridge_protocol.json').read_text(encoding='utf-8')
    if '"SAVE_STYLE"' in protocol:
        failures.append('bridge_protocol.json снова объявляет SAVE_STYLE: тема не сохраняется в оболочку')
    for path in sorted((ROOT / 'web' / 'src').rglob('*.js')):
        src = path.read_text(encoding='utf-8')
        if '__ZALI_SAVED_CSS' in src or 'zali-custom-style' in src:
            failures.append(f'{path.relative_to(ROOT)}: сохранённый CSS вставляется поверх style.css')

    decls = sum(len(r.decls) for r in rules)
    if failures:
        print('check_css_layers: FAIL')
        for f in failures:
            print('  ✗ ' + f)
        return 1
    print(f'  ✓ {len(rules)} правил, {decls} объявлений: мёртвых нет, слой «Фокуса» {prefixed} ≤ {MAX_DESIGN_MODE_RULES}, '
          'сохранённого CSS поверх файла нет')
    return 0


if __name__ == '__main__':
    sys.exit(main())
