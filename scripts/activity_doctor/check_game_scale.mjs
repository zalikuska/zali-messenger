// Шкала времени в «Недавно играл» (web/src/interface/profile_games.js): откуда берутся
// полосы, где они стоят и что видно, когда сеансов нет.
import { loadZaliInterface } from '../voice_doctor/lib/load_interface.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failures += 1;
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${!ok && detail ? ` — ${detail}` : ''}`);
};

const { ZaliInterface, sandbox } = loadZaliInterface();
const store = new Map();
sandbox.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const make = () => {
    const api = Object.create(ZaliInterface.prototype);
    api.S = { session: { username: 'me', token: 't' } };
    api.requestGameArt = () => {};
    api.renderProfileSide = () => {};
    return api;
};
const api = make();
const HOUR = 3600000;
const now = Date.now();
const at = (back, hour) => api.gameScaleDayStart(back) + hour * HOUR;
const count = (html, what) => html.split(what).length - 1;

console.log('\n──────── сеансы');
{
    const game = { name: 'Hades', sessions: [[now - 9 * HOUR, now - 8 * HOUR], [now - 3 * HOUR, now - 2 * HOUR]] };
    check('без живого статуса — как прислал сервер', api.gameSessionsOf(game, null, now).length === 2);
    const live = api.gameSessionsOf(game, { name: 'hades', since: now - 3 * HOUR }, now);
    check('идущий сеанс поглощает свой записанный кусок', live.length === 2 && live[1].live && live[1].from === now - 3 * HOUR && live[1].to === now, JSON.stringify(live));
    check('чужая игра в статусе ничего не добавляет', api.gameSessionsOf(game, { name: 'Celeste', since: now - HOUR }, now).length === 2);
    check('мусор вместо сеансов не роняет', api.gameSessionsOf({ name: 'x', sessions: [null, [5], ['a', 'b'], [now, now - 1]] }, null, now).length === 0);
}

console.log('\n──────── положение на шкале');
{
    const starts = [-1, 0, 1, 2].map(back => api.gameScaleDayStart(back));
    const px = ZaliInterface.GAME_SCALE_DAY_PX;
    check('полночь сегодняшнего дня — ровно один день сверху', api.gameScaleOffset(starts[1], starts) === px);
    check('вчерашний полдень — полтора дня сверху', Math.abs(api.gameScaleOffset(at(1, 12), starts) - px * 1.5) < 3);
    check('раньше края — не дальше края', api.gameScaleOffset(starts[3] - HOUR, starts) === px * 3);
}

console.log('\n──────── разметка');
{
    const games = [
        { name: '<b>Evil', sessions: [[at(1, 10), at(1, 12)], [at(9, 10), at(9, 12)], [at(20, 10), at(20, 12)]] },
        { name: 'Celeste', sessions: [[at(2, 23), at(1, 1)]] },
        { name: 'Old', sessions: [[at(20, 1), at(20, 2)]] },
        { name: 'Never', sessions: [] },
    ];
    const html = api.renderGameScale(games, null);
    check('полоса каждой игры, у которой есть сеансы', count(html, '"ps-gt-lane"') === 2 && count(html, '"ps-gt-bar"') === 3);
    check('дни — до самого раннего сеанса, каждый подписан', count(html, '"ps-gt-date"') === 10 && html.includes('>сегодня<') && html.includes('>вчера<'));
    check('старше двух недель — ничего', !html.includes('Old') && count(api.renderGameScale([{ name: 'x', sessions: [[at(40, 1), at(1, 1)]] }], null), '"ps-gt-date"') === 14);
    check('сеанс через полночь — одна полоса с двумя датами', /data-gt-title="Celeste" data-gt-when="[^"]+, 23:00 – [^"]+, 01:00" data-gt-length="2 ч"/.test(html));
    check('название игры экранировано', !html.includes('<b>Evil') && html.includes('&lt;b&gt;Evil'));
    check('сеансов нет — объяснение вместо пустой сетки', !api.renderGameScale([games[3]], null).includes('ps-gt'));
}

console.log('\n──────── слияние точек');
{
    const starts = [-1, 0, 1, 2].map(back => api.gameScaleDayStart(back));
    const s = (from, to) => ({ from: at(1, from), to: at(1, to), live: false });
    const bars = (px, ...sessions) => api.gameScaleBars(sessions, starts, px, 25);
    check('короткий сеанс — кружок', Math.abs(bars(160, s(10, 10.5))[0].bottom - bars(160, s(10, 10.5))[0].top - 25) < .01);
    const near = [s(19, 19.5), s(21, 23)];
    check('налезающие точки — одна полоса', bars(160, ...near).length === 1 && bars(160, ...near)[0].sessions.length === 2);
    check('крупнее — снова две', bars(640, ...near).length === 2);
    check('далёкие не сливаются', bars(160, s(1, 2), s(20, 21)).length === 2);
    const edge = api.gameScaleBars([{ from: at(0, 23.8), to: at(0, 23.99) }], starts, 160, 25)[0];
    check('у края шкалы кружок не вылезает', edge.top === 0 && edge.bottom === 25);
    const text = api.gameBarText(bars(160, ...near)[0].sessions);
    check('в подсказке — оба сеанса и сумма', text.when.split('\n').length === 2 && text.length === 'всего 2 ч 30 мин', JSON.stringify(text));
}

console.log('\n──────── масштаб');
{
    const client = make();
    const games = [{ name: 'Hades', sessions: [[at(1, 8), at(1, 18)]] }];
    const html = () => client.renderGameScale(games, null);
    const length = () => Number(html().match(/;height:([\d.]+)px/)[1]);
    const usual = length();
    client.zoomProfileGames(1);
    check('плюс — вдвое крупнее', Math.abs(length() - usual * 2) < .2 && count(html(), 'style="height:320.0px"><span class="ps-gt-date"') === 3);
    check('крупнее — чаще подписи часов', html().includes('>18:00<') && html().includes('>06:00<'));
    check('масштаб переживает перезапуск', make().profileGamesZoom() === 320);
    for (let i = 0; i < 9; i += 1) client.zoomProfileGames(1);
    check('на краю плюс выключен, минус работает', /data-ps-zoom="1" disabled/.test(html()) && !/data-ps-zoom="-1" disabled/.test(html()));
    for (let i = 0; i < 9; i += 1) client.zoomProfileGames(-1);
    check('на другом краю — наоборот', /data-ps-zoom="-1" disabled/.test(html()) && !/data-ps-zoom="1" disabled/.test(html()));
}

console.log('\n──────── движение масштаба');
{
    const starts = [-1, 0, 1, 2].map(back => api.gameScaleDayStart(back));
    const sessions = [[8, 8.5], [10, 10.5], [20, 23]].map(([from, to]) => ({ from: at(1, from), to: at(1, to), live: false }));
    const shot = (px, squeeze = 1) => api.gameLaneShot(api.gameScaleBars(sessions, starts, px, 25)
        .map(bar => ({ ...bar, box: { top: bar.top * squeeze, height: (bar.bottom - bar.top) * squeeze } })));
    const [small, big] = [shot(160), shot(640)];
    check('сеансы слиты мельче и разделены крупнее', small.shapes.length === 2 && big.shapes.length === 3);
    const apart = api.gameLanePieces(small, big, 25);
    const { top, bottom } = small.shapes[1];
    check('капсула делится на свои сеансы', apart.length === 3 && apart.every(({ to }, k) => Math.abs(to[0] - big.shapes[k].top) < .01 && Math.abs(to[1] - big.shapes[k].bottom) < .01));
    check('в начале куски вместе — ровно прежняя капсула', Math.abs(apart[1].from[0] - top) < .01 && Math.abs(apart[2].from[1] - bottom) < .01 && Math.abs(apart[1].from[1] - apart[2].from[0] - 25) < .01, JSON.stringify(apart));
    const back = api.gameLanePieces(big, small, 25);
    check('обратно — тем же путём', back.every(({ from, to }, k) => JSON.stringify([to, from]) === JSON.stringify([apart[k].from, apart[k].to])));
    check('нажатие посреди движения — от того, что на экране', Math.abs(api.gameLanePieces(shot(160, 1.5), big, 25)[2].from[1] - bottom * 1.5) < .01);
    check('сеансов стало больше — без движения', api.gameLanePieces({ ...small, spans: small.spans.slice(1) }, big, 25).length === 0);
}

console.log('\n──────── вырезание времени без игр');
{
    store.clear();
    const client = make();
    const games = [
        { name: 'Hades', sessions: [[at(1, 20), at(1, 23)], [at(9, 1), at(9, 3)]] },
        { name: 'Celeste', sessions: [[at(1, 12), at(1, 13)], [at(5, 14), at(4, 6)]] },
    ];
    const render = (list = games) => client.renderGameScale(list, null);
    const bars = (html) => [...html.matchAll(/data-gt-length="([^"]+)" style="top:([\d.]+)px;height:([\d.]+)px"/g)].map(m => [m[1], Number(m[2]), Number(m[3])]);
    const full = render();
    check('по умолчанию выключено', full.includes('aria-pressed="false"') && !full.includes('ps-gt-cut'));
    const fullHeight = client._gameScaleAxis.height;
    client.toggleProfileGamesCut();
    const html = render();
    const axis = client._gameScaleAxis;
    check('пустое время вырезано', axis.height < fullHeight / 3 && count(html, '"ps-gt-cut"') === 3, `${axis.height} из ${fullHeight}`);
    check('длина полос не меняется', JSON.stringify(bars(html).map(b => [b[0], b[2]])) === JSON.stringify(bars(full).map(b => [b[0], b[2]])));
    const edges = axis.times.filter(time => time.edge).map(time => time.text).join(' ');
    check('у каждого куска — конец и начало', edges === '23:00 20:00 13:00 12:00 06:00 14:00 03:00 01:00', edges);
    check('подписаны только дни с игрой', axis.days.map(day => day.day).join() === '1,4,5,9', axis.days.map(day => day.day).join());
    const pair = (hours) => { render([{ name: 'Hades', sessions: [[at(1, 5), at(1, 6)], [at(1, 6 + hours), at(1, 12)]] }]); return client._gameScaleAxis.cuts.length; };
    check('перерыв в 4 часа остаётся, дольше — вырезан', pair(4) === 0 && pair(4.1) === 1);
    render([{ name: 'Hades', sessions: [[at(2, 23.5), at(1, 1)]] }]);
    check('сеанс через полночь — обе даты', client._gameScaleAxis.days.map(day => day.day).join() === '1,2');
    check('момент и px переводятся туда и обратно', [40, 80, 120].every(y => Math.abs(axis.offsetOf(axis.momentAt(y)) - y) < 16));
    check('выбор переживает перезапуск', make().profileGamesCut());
    let sound = true;
    for (const zoom of ZaliInterface.GAME_SCALE_ZOOMS) {
        client._profileGamesZoom = zoom;
        const drawn = bars(render());
        const { days, times, cuts, height } = client._gameScaleAxis;
        const apart = (list, gap) => list.every((y, k) => !k || y - list[k - 1] >= gap);
        sound = sound && apart(days.map(day => day.top), 20) && apart(times.map(time => time.y), 14)
            && drawn.every(([, top, size]) => top >= 0 && top + size <= height && !cuts.some(y => y > top && y < top + size));
    }
    check('на всех масштабах подписи не налезают, стык не режет полосу', sound);
    client._profileGamesZoom = 160;
    client.toggleProfileGamesCut();
    check('выключается обратно', render() === full);
    store.clear();
}

console.log('\n──────── цвет полосы');
{
    const pixels = (...groups) => groups.flatMap(([n, ...rgba]) => Array.from({ length: n }, () => rgba).flat());
    const hue = (hex) => Math.round(api.rgbToHsl(...[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))).h);
    const pink = api.mainColorOf(pixels([600, 240, 240, 240, 255], [300, 220, 90, 160, 255], [100, 60, 90, 200, 255]));
    check('тон рисунка, а не белого фона', Math.abs(hue(pink) - 328) < 12, pink);
    const dark = api.mainColorOf(pixels([1000, 60, 8, 8, 255]));
    check('тёмный цвет высветлен до читаемого', hue(dark) === 0 && parseInt(dark.slice(1, 3), 16) > 150, dark);
    check('чёрно-белая обложка — серый', api.mainColorOf(pixels([500, 20, 20, 20, 255], [500, 230, 230, 232, 255])) === '#85888f');
    check('прозрачная картинка — без цвета', api.mainColorOf(pixels([10, 255, 0, 0, 0])) === '');
    api.gameArtMap().set('hades', { state: 'none', color: pink });
    api.gameArtMap().set('celeste', { state: 'none', color: 'red;}' });
    const html = api.renderGameScale(['Hades', 'Celeste'].map(name => ({ name, sessions: [[at(1, 10), at(1, 12)]] })), null);
    check('цвет попадает в полосу, мусор вместо цвета — нет', html.includes(`--gt-color:${pink}`) && !html.includes('red;}'));
}

console.log('\n──────── порядок игр');
{
    const game = (name, ago, hours) => ({ name, lastPlayed: now - ago * HOUR, seconds: hours * 3600, sessions: [[now - (ago + hours) * HOUR, now - ago * HOUR]] });
    const games = [game('Hades', 40, 4), game('Celeste', 20, 1), game('Doom', 50, 6), game('Portal', 30, 2)];
    const client = make();
    const list = (activity) => {
        client.gameActivityFor = () => activity;
        const html = client.renderProfileSideGames({}, { games }, 'bob');
        return [...html.matchAll(/ps-value">([^<]+)<[^]*?ps-meta-line">[^<]*· ([^<]+)</g)].map(m => `${m[1]} ${m[2]}`).join();
    };
    const scale = (activity) => [...client.renderGameScale(games, activity).matchAll(/ps-gt-game"[^>]*data-gt-title="([^"]+)" data-gt-when="([^"]+) за 2 недели"/g)].map(m => `${m[1]} ${m[2]}`).join();
    check('список — от последней игры к давней', list(null) === 'Celeste 1 ч,Portal 2 ч,Hades 4 ч,Doom 6 ч', list(null));
    check('шкала — две последние, дальше по часам', scale(null) === 'Celeste 1 ч,Portal 2 ч,Doom 6 ч,Hades 4 ч', scale(null));
    const live = { name: 'hades', since: Math.floor(now / 60000) * 60000 - 5 * HOUR };
    check('идущая сейчас — первая, её сеанс входит в часы', list(live).startsWith('Hades 9 ч,Celeste') && scale(live) === 'Hades 9 ч,Celeste 1 ч,Doom 6 ч,Portal 2 ч', `${list(live)} | ${scale(live)}`);
}

console.log('\n──────── переключатель');
{
    const render = (client, games) => client.renderProfileSideGames({}, { games }, 'bob');
    check('старый сервер без сеансов — только список', !render(make(), [{ name: 'Hades', lastPlayed: now, seconds: 60 }]).includes('games-view'));
    const games = [{ name: 'Hades', lastPlayed: now, seconds: 7200, sessions: [[now - 2 * HOUR, now - HOUR]] }];
    const first = make();
    check('по умолчанию — список', render(first, games).includes('ps-games"') && !render(first, games).includes('ps-gt'));
    check('кнопка предлагает другой вид', render(first, games).includes('data-ps-view="scale"'));
    first.setProfileGamesView('scale');
    check('и обратно', render(first, games).includes('data-ps-view="list"') && !render(first, games).includes('data-ps-view="scale"'));
    const order = [...render(first, games).matchAll(/data-ps-action="games-(\w+)"/g)].map(m => m[1]).join();
    check('вид — у заголовка, под ним масштаб и ножницы', order === 'view,zoom,zoom,cut', order);
    check('шкала включается', render(first, games).includes('ps-gt-bar'));
    check('выбор переживает перезапуск', render(make(), games).includes('ps-gt-bar'));
}

console.log('');
console.log(failures === 0 ? '  итог: все проверки пройдены' : `  итог: нарушено ${failures}`);
process.exit(failures === 0 ? 0 : 1);
