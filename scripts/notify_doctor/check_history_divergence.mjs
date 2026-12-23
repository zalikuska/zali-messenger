// Расхождение истории между устройствами одного аккаунта — на боевом ZaliInterface.
//
// Разбор 2026-12-07 («почему некоторые пропадают, история расходится на разных
// устройствах»): удаление на сервере жёсткое, и устройство, пропустившее кадр
// `message_deleted`, хранило сообщение вечно; страница истории, скачанная за миг до
// удаления, возвращала его обратно; правка и снятые реакции своих сообщений с другого
// устройства из истории не брались (ветка сверки по clientId выходила раньше); пустой
// массив реакций не снимал старые; если за офлайн пришло больше окна догрузки, между
// кэшем и новой страницей оставалась дыра, которую листание не находило.
import fs from 'node:fs';
import { loadZaliInterface } from '../voice_doctor/lib/load_interface.mjs';

let failures = 0;
let checks = 0;
const pass = (n, d = '') => { checks += 1; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ''}`); };
const fail = (n, d = '') => { checks += 1; failures += 1; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ''}`); };
const check = (n, ok, failDetail = '', passDetail = '') => (ok ? pass(n, passDetail) : fail(n, failDetail));
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

function makeClient({ current = 'alice', older = false } = {}) {
    const { ZaliInterface, sandbox } = loadZaliInterface();
    const doc = sandbox.document;
    Object.defineProperty(doc, 'hidden', { get: () => true, configurable: true });
    Object.defineProperty(doc, 'visibilityState', { get: () => 'hidden', configurable: true });
    doc.hasFocus = () => false;
    sandbox.performance = globalThis.performance;
    sandbox.requestAnimationFrame = () => 0;
    const posted = [];
    const actions = [];
    const api = Object.create(ZaliInterface.prototype);
    api.S = {
        session: { username: 'me', token: 't' },
        chats: {}, serverChats: {}, unread: {}, channelUnread: {}, mutedChats: {},
        contacts: ['alice', 'bob'], navMode: 'dm', current,
        activeServer: null, activeChannel: null, servers: [],
    };
    api.historyLoadSeq = 0;
    api._historyPrimedPeers = new Set();
    api._historyPrimedChannels = new Set();
    for (const field of ['messageAnimSeen', 'storageWarningSeen', 'tenorPending']) api[field] = new Set();
    for (const field of ['mediaSizeCache', 'conversationSyncAt', 'conversationRefreshTimers', 'serverHistoryLoadSeq', 'sendWatchdogTimers', 'avatarCache']) api[field] = new Map();
    api.sound = {};
    api.voice = { status: 'idle', peerConnections: new Map() };
    api.nativeBridge = () => ({
        available: true,
        supports: { sendMessage: true, serverHistory: true, olderHistory: older },
        postMessage: (payload) => { posted.push(payload); return true; },
    });
    api.olderPageCount = 40;
    api.requestNativeAction = (payload) => {
        actions.push(payload);
        return Promise.resolve({ data: { count: api.olderPageCount } });
    };
    const noop = () => {};
    Object.assign(api, {
        trace: noop, addLogEntry: noop, playMessageChime: noop, hideReactionMenu: noop,
        renderContacts: noop, renderServerInterface: noop, scheduleRenderMessages: noop,
        syncHubSegmentBadges: noop, saveStoredMessageCache: noop, scheduleSaveStoredMessageCache: noop,
        saveStoredServerChats: noop, scheduleFlushPendingOutbox: noop, scheduleConversationRefresh: noop,
        loadPendingOutbox: () => [], loadStoredCurrentContact: () => current, dropPendingOutbox: noop,
        updatePendingOutboxItem: noop, queueReadMarkPush: noop, notifyBackgroundMessage: noop,
    });
    return { api, posted, actions, sandbox };
}

const iso = (min) => new Date(Date.now() - min * 60 * 1000).toISOString();

function ownEditFromOtherDevice() {
    console.log('\n──────── правка и реакции своего сообщения с другого устройства\n');
    const { api } = makeClient();
    api.S.chats.alice = [
        { id: 's1', clientId: 'c1', sender: 'me', receiver: 'alice', text: 'было', timestamp: iso(10), status: 'sent',
          reactions: [{ emoji: '👍', count: 1 }], myReactions: [] },
    ];
    api.loadHistory([{ id: 's1', clientId: 'c1', sender: 'me', receiver: 'alice', text: 'стало', timestamp: iso(10),
        reactions: [], myReactions: [] }]);
    const m = api.S.chats.alice[0];
    check('история приносит правку своего сообщения', m?.text === 'стало', `текст «${m?.text}»`);
    check('и снимает реакцию, снятую на другом устройстве', Array.isArray(m?.reactions) && m.reactions.length === 0,
        JSON.stringify(m?.reactions));
    check('правка видна ленте (editRev)', Number(m?.editRev || 0) >= 1);

    api.loadHistory([{ id: 's1', clientId: 'c1', sender: 'me', receiver: 'alice', text: '🔒 Сообщение зашифровано другим ключом', timestamp: iso(10),
        reactions: [], myReactions: [] }]);
    check('заглушка расшифровки читаемый текст не затирает', api.S.chats.alice[0]?.text === 'стало', api.S.chats.alice[0]?.text);

    // Чужое сообщение: пустой массив реакций — тоже «реакций нет».
    api.S.chats.alice.push({ id: 'a2', sender: 'alice', receiver: 'me', text: 'привет', timestamp: iso(5), status: 'sent',
        reactions: [{ emoji: '❤️', count: 2 }], myReactions: ['❤️'] });
    api.loadHistory([{ id: 'a2', sender: 'alice', receiver: 'me', text: 'привет', timestamp: iso(5), reactions: [], myReactions: [] }]);
    const a2 = api.S.chats.alice.find(x => x.id === 'a2');
    check('чужое сообщение: снятые реакции снимаются', a2?.reactions?.length === 0 && a2?.myReactions?.length === 0,
        JSON.stringify([a2?.reactions, a2?.myReactions]));
    // Старая оболочка без поля — реакции не трогаем.
    api.S.chats.alice[1] = { ...a2, reactions: [{ emoji: '❤️', count: 1 }] };
    api.loadHistory([{ id: 'a2', sender: 'alice', receiver: 'me', text: 'привет', timestamp: iso(5) }]);
    api.loadHistory([{ id: 'a2', sender: 'alice', receiver: 'me', text: '🔑 Получение ключа…', timestamp: iso(5) }]);
    check('чужое: заглушка «нет ключа» не затирает прочитанное', api.S.chats.alice.find(x => x.id === 'a2')?.text === 'привет',
        api.S.chats.alice.find(x => x.id === 'a2')?.text);
    check('нет поля reactions — реакции остаются', api.S.chats.alice.find(x => x.id === 'a2')?.reactions?.length === 1);
}

function ownChannelEdit() {
    console.log('\n──────── своё сообщение в канале\n');
    const { api } = makeClient();
    api.S.serverChats['s:c'] = [
        { id: 'k1', clientId: 'ck1', sender: 'me', text: 'было', timestamp: iso(3), status: 'sent', serverId: 's', channelId: 'c' },
    ];
    api.loadServerHistory({ serverId: 's', channelId: 'c', messages: [
        { id: 'k1', clientId: 'ck1', sender: 'me', text: 'стало', timestamp: iso(3), reactions: [{ emoji: '🔥', count: 1 }], myReactions: [] },
    ] });
    const k1 = api.S.serverChats['s:c'].find(m => m.id === 'k1');
    check('правка своего сообщения в канале приходит из истории', k1?.text === 'стало', `текст «${k1?.text}»`);
    check('и реакции на него', k1?.reactions?.length === 1, JSON.stringify(k1?.reactions));
    api.S.serverChats['s:c'].push({ id: 'k2', sender: 'bob', text: 'читаемое', timestamp: iso(2), status: 'sent', serverId: 's', channelId: 'c' });
    api.loadServerHistory({ serverId: 's', channelId: 'c', messages: [
        { id: 'k2', sender: 'bob', text: 'Не удалось расшифровать сообщение: нет ключа', timestamp: iso(2), reactions: [], myReactions: [] },
    ] });
    check('канал: заглушка Windows не затирает прочитанное', api.S.serverChats['s:c'].find(m => m.id === 'k2')?.text === 'читаемое',
        api.S.serverChats['s:c'].find(m => m.id === 'k2')?.text);
}

function channelHistoryEntryPoint() {
    console.log('\n──────── история канала: точка входа страницы и потоковая выдача Android\n');
    const source = fs.readFileSync(new URL('../../web/src/bootstrap.js', import.meta.url), 'utf8');
    const body = source.match(/window\.loadServerHistory = (function[\s\S]*?\n {4}\});/)?.[1];
    const { api } = makeClient();
    const notified = [];
    api.notifyBackgroundMessage = (note) => notified.push(note.messageId);
    const enter = new Function('window', 'loader', `return ${body};`)({}, { bus: { send: (_, payload) => api.loadServerHistory(payload) } });
    const row = (n) => ({ id: `h${n}`, sender: 'bob', text: `t${n}`, timestamp: iso(100 - n), reactions: [], myReactions: [] });
    const ids = (key) => (api.S.serverChats[key] || []).map(m => m.id).join(',');

    enter('s', 'mac', [row(1)]);
    check('три аргумента (macOS)', ids('s:mac') === 'h1', ids('s:mac'));
    enter({ serverId: 's', channelId: 'win', messages: [row(1)] });
    check('один объект (Android)', ids('s:win') === 'h1', ids('s:win'));

    enter({ serverId: 's', channelId: 'c', messages: [row(3), row(4)], partial: true });
    enter({ serverId: 's', channelId: 'c', messages: [row(3), row(1), row(2)] });
    check('обе части потоковой выдачи в ленте по порядку', ids('s:c') === 'h1,h2,h3,h4', ids('s:c'));
    check('старые строки второй части не дают уведомлений', notified.length === 0, notified.join(','));
    enter({ serverId: 's', channelId: 'c', messages: [row(5)] });
    check('новое сообщение после загрузки — даёт', notified.join(',') === 'h5', notified.join(','));
}

function tombstones() {
    console.log('\n──────── удалённое не воскресает\n');
    const { api } = makeClient();
    api.S.chats.alice = [{ id: 'x1', sender: 'alice', receiver: 'me', text: 'удалят', timestamp: iso(4), status: 'sent' }];
    api.onMessageDeleted({ messageId: 'x1' });
    check('кадр удаления убирает сообщение', !api.S.chats.alice.some(m => m.id === 'x1'));
    // Страница истории, скачанная до удаления, приходит после кадра.
    api.loadHistory([{ id: 'x1', sender: 'alice', receiver: 'me', text: 'удалят', timestamp: iso(4) }]);
    check('опоздавшая страница истории его не возвращает', !(api.S.chats.alice || []).some(m => m.id === 'x1'));
    api.receiveMessage({ id: 'x1', sender: 'alice', receiver: 'me', text: 'удалят', timestamp: iso(4) });
    check('и повторная доставка тоже', !(api.S.chats.alice || []).some(m => m.id === 'x1'));
    // Кадр удаления обогнал доставку самого сообщения.
    api.onMessageDeleted({ messageId: 'x2' });
    api.loadServerHistory({ serverId: 's', channelId: 'c', messages: [{ id: 'x2', sender: 'bob', text: 'ушло', timestamp: iso(2) }] });
    check('канал: удалённое до прихода истории не появляется', !(api.S.serverChats['s:c'] || []).some(m => m.id === 'x2'));
}

async function deletionFeed() {
    console.log('\n──────── удаления, пропущенные офлайн\n');
    const { api, sandbox } = makeClient();
    api.S.chats.alice = [
        { id: 'd1', sender: 'alice', receiver: 'me', text: 'удалено, пока спал', timestamp: iso(30), status: 'sent' },
        { id: 'd2', sender: 'alice', receiver: 'me', text: 'останется', timestamp: iso(20), status: 'sent' },
    ];
    api.S.serverChats['s:c'] = [{ id: 'd3', sender: 'bob', text: 'и в канале', timestamp: iso(10), status: 'sent' }];
    const calls = [];
    const pages = [
        { items: [{ id: 'd1', peer: 'alice' }], cursor: 7, more: true },
        { items: [{ id: 'd3', serverId: 's', channelId: 'c' }, { id: 'unknown' }], cursor: 9, more: false },
        { items: [], cursor: 9, more: false },
    ];
    api.apiFetch = async (path) => {
        calls.push(path);
        const body = pages.shift() || { items: [], cursor: 9, more: false };
        return { ok: true, status: 200, json: async () => body };
    };
    await api.syncDeletedMessages();
    check('сообщение, удалённое на другом устройстве, уходит из кэша', !api.S.chats.alice.some(m => m.id === 'd1'));
    check('остальные на месте', api.S.chats.alice.some(m => m.id === 'd2'));
    check('канал — тоже', !api.S.serverChats['s:c'].some(m => m.id === 'd3'));
    check('первый вызов без курсора, дальше — по курсору страниц',
        calls[0] === '/api/conversations/deleted-messages' && calls[1] === '/api/conversations/deleted-messages?after=7',
        JSON.stringify(calls));
    const stored = JSON.parse(sandbox.localStorage.getItem('zali_deleted_sync_v1:me') || 'null');
    check('курсор сохранён по аккаунту', stored?.cursor === 9, JSON.stringify(stored));
    await api.syncDeletedMessages();
    check('следующий вход продолжает с курсора', calls[2] === '/api/conversations/deleted-messages?after=9', calls[2]);

    const old = makeClient();
    let asked = 0;
    old.api.apiFetch = async () => { asked += 1; return { ok: false, status: 404, json: async () => ({}) }; };
    await old.api.syncDeletedMessages();
    await old.api.syncDeletedMessages();
    check('старый сервер (404) не спрашиваем повторно', asked === 1, `запросов ${asked}`);
}

async function gapFill() {
    console.log('\n──────── дыра после долгого офлайна\n');
    const { api, actions } = makeClient({ older: true });
    const old = Array.from({ length: 5 }, (_, i) => ({ id: `o${i}`, sender: 'alice', receiver: 'me', text: `старое ${i}`, timestamp: iso(1000 - i), status: 'sent' }));
    api.S.chats.alice = old.slice();
    api._historyPrimedPeers.add('alice');
    // Догрузка после обрыва просит 200 строк.
    api.postNativeMessage({ type: 'REFRESH_HISTORY', key: 'k', peer: 'alice', catchUp: true });
    const page = (from, n) => Array.from({ length: n }, (_, i) => ({ id: `n${from + i}`, sender: 'alice', receiver: 'me', text: `новое ${from + i}`, timestamp: iso(500 - from - i) }));
    api.loadHistory(page(0, 200));
    await settle();
    check('полная страница без перекрытия — просим старее', actions.length === 1 && actions[0]?.type === 'LOAD_OLDER_HISTORY' && actions[0]?.peer === 'alice',
        JSON.stringify(actions));
    // Страница старее — снова вся новая: просим дальше.
    api.postNativeMessage({ type: 'LOAD_OLDER_HISTORY', peer: 'alice' });
    api.loadHistory(page(300, 40));
    await settle();
    check('страница старее тоже вся новая — просим дальше', actions.length === 2, `запросов ${actions.length}`);
    // Следующая страница перекрывается с тем, что было на устройстве: дыра закрыта.
    api.postNativeMessage({ type: 'LOAD_OLDER_HISTORY', peer: 'alice' });
    api.loadHistory([...page(400, 10), ...old.slice(3).map(({ status, ...m }) => m)]);
    await settle();
    check('перекрытие с кэшем — больше не просим', actions.length === 2, `запросов ${actions.length}`);

    const quiet = makeClient({ older: true });
    quiet.api.S.chats.alice = old.slice();
    quiet.api._historyPrimedPeers.add('alice');
    quiet.api.postNativeMessage({ type: 'REFRESH_HISTORY', key: 'k', peer: 'alice', catchUp: true });
    quiet.api.loadHistory(page(0, 3));
    await settle();
    check('обычная догрузка (меньше окна) дыру не ищет', quiet.actions.length === 0, `запросов ${quiet.actions.length}`);

    const fresh = makeClient({ older: true });
    fresh.api.postNativeMessage({ type: 'REFRESH_HISTORY', key: 'k', peer: 'alice', catchUp: true });
    fresh.api.loadHistory(page(0, 200));
    await settle();
    check('новое устройство (кэш пуст) не тянет всю историю', fresh.actions.length === 0, `запросов ${fresh.actions.length}`);

    const channel = makeClient({ older: true });
    channel.api.S.serverChats['s:c'] = [{ id: 'co', sender: 'bob', text: 'старое', timestamp: iso(900), status: 'sent' }];
    channel.api.postNativeMessage({ type: 'LOAD_SERVER_HISTORY', key: 'k', serverId: 's', channelId: 'c', catchUp: true });
    channel.api.loadServerHistory({ serverId: 's', channelId: 'c', messages: page(0, 200).map(m => ({ ...m, receiver: undefined })) });
    await settle();
    check('канал: та же дыра ищется', channel.actions.length === 1 && channel.actions[0]?.serverId === 's' && channel.actions[0]?.channelId === 'c',
        JSON.stringify(channel.actions));
}

async function browserPathChecks() {
    console.log('\n──────── браузер: ключи, заглушки, пропуски, падение строки\n');

    // Порядок кандидатов: своя переписка первой, хвост — по имени области (как у macOS/Windows).
    {
        const { api } = makeClient();
        const scope = api.conversationScopeKey('bob');
        api.loadStoredConversationKeys = () => ({ 'zz-other': 'KZ', [scope]: 'KS', 'aa-other': 'KA' });
        const got = api.browserDecryptCandidates({ peer: 'bob' });
        check('кандидаты: своя переписка, затем хвост по имени области', JSON.stringify(got) === JSON.stringify(['KS', 'KA', 'KZ']),
            JSON.stringify(got));
    }

    // Заглушка: не пишется поверх прочитанного и не уведомляет.
    {
        const { api } = makeClient();
        const sent = [];
        api.bus = { send: (type, payload) => { sent.push({ type, payload }); } };
        api.S.chats.bob = [{ id: 'm1', sender: 'bob', receiver: 'me', text: 'прочитано', timestamp: iso(5), status: 'sent' }];
        api.showBrowserUndecryptablePlaceholder({ id: 'm1', sender: 'bob', receiver: 'me', timestamp: iso(5) }, { peer: 'bob' }, '🔑 Получение ключа…');
        check('заглушка не пишется поверх уже прочитанного', sent.length === 0, `отправлено ${sent.length}`);
        api.showBrowserUndecryptablePlaceholder({ id: 'm2', sender: 'bob', receiver: 'me', timestamp: iso(5) }, { peer: 'bob' }, '🔑 Получение ключа…');
        check('заглушка для нового сообщения уходит с placeholder=true', sent.length === 1 && sent[0].payload?.placeholder === true
            && sent[0].payload?.text === '🔑 Получение ключа…', JSON.stringify(sent));
        let notified = 0;
        api.notifyBackgroundMessage = () => { notified += 1; };
        api.receiveMessage({ id: 'm2', sender: 'bob', receiver: 'me', text: sent[0]?.payload?.text || '', timestamp: iso(5), placeholder: true });
        check('заглушка в ленте не уведомляет', notified === 0 && (api.S.chats.bob || []).some(m => m.id === 'm2'), `уведомлений ${notified}`);
        // Ключ пришёл: то же сообщение расшифровано — текст заменяет заглушку.
        api.receiveMessage({ id: 'm2', sender: 'bob', receiver: 'me', text: 'наконец читаемо', timestamp: iso(5) });
        const healed = (api.S.chats.bob || []).find(m => m.id === 'm2');
        check('расшифровка заменяет заглушку', healed?.text === 'наконец читаемо', `текст «${healed?.text}»`);
    }

    // Пропуск перечитывается один раз на смену набора ключей, а не на каждый refreshAfterKey.
    {
        const { api } = makeClient();
        let stored = {};
        api.loadStoredConversationKeys = () => stored;
        let loads = 0;
        api.resolveConversationCryptoKey = async () => 'K';
        api.loadBrowserDmHistory = async () => { loads += 1; };
        api.markBrowserDecryptGap({ peer: 'bob' });
        api.refreshBrowserDecryptGapsAfterKey('');
        await settle();
        check('пропуск: без нового ключа не перечитываем', loads === 0, `загрузок ${loads}`);
        stored = { 'zz-key': 'K9' };
        api.refreshBrowserDecryptGapsAfterKey('');
        api.refreshBrowserDecryptGapsAfterKey('');
        await settle();
        check('пропуск: новый ключ — одна перезагрузка, повтор не грузит', loads === 1, `загрузок ${loads}`);
        check('активную переписку не трогаем', (() => { const before = loads; api.markBrowserDecryptGap({ peer: 'carol' }); api.refreshBrowserDecryptGapsAfterKey(api.conversationScopeKey('carol')); return loads === before; })());
    }

    // Падение одной строки истории не теряет остальную пачку.
    {
        const { api } = makeClient();
        api._historyPageSession = 'page-1';
        const realMark = api.markMessageSeen.bind(api);
        api.markMessageSeen = (m) => { if (m?.id === 'bad') throw new Error('boom'); return realMark(m); };
        api.loadHistory([
            { id: 'a1', sender: 'alice', receiver: 'me', text: 'первое', timestamp: iso(30) },
            { id: 'bad', sender: 'alice', receiver: 'me', text: 'сломанное', timestamp: iso(20) },
            { id: 'c3', sender: 'alice', receiver: 'me', text: 'последнее', timestamp: iso(10) },
        ]);
        const ids = (api.S.chats.alice || []).map(m => m.id);
        check('строка с ошибкой не обрывает пачку', ids.includes('a1') && ids.includes('c3'), `есть ${ids.join(',')}`);
        check('после ошибки страница истории сбрасывается один раз', api._historyPageSession === '', `сессия «${api._historyPageSession}»`);
    }
}

ownEditFromOtherDevice();
ownChannelEdit();
channelHistoryEntryPoint();
tombstones();
await deletionFeed();
await gapFill();
await browserPathChecks();

console.log(`\n  итог: ${checks} проверок, ${failures} нарушено`);
process.exit(failures ? 1 : 0);
