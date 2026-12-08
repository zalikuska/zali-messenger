// Время сообщения и догрузка после обрыва — на боевом ZaliInterface.
//
// Разбор 2026-12-07 («сообщения опаздывают, не приходят в фоне, время отправки = время
// получения»): macOS и Android не передавали вебу время сервера при живой доставке, и веб
// ставил момент, когда сообщение дошло до страницы; повторная доставка переписывала время
// на «сейчас»; это время двигало отметку «прочитано» (она синхронизируется между
// устройствами) и прятало уведомления о догруженном; своё сообщение навсегда оставалось на
// часах устройства; догрузка после обрыва брала только адаптивное окно (до 10 строк);
// разбор истории канала в скрытом окне ждал кадра, которого нет.
import fs from 'node:fs';
import { loadZaliInterface } from '../voice_doctor/lib/load_interface.mjs';

let failures = 0;
let checks = 0;
const pass = (n, d = '') => { checks += 1; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ''}`); };
const fail = (n, d = '') => { checks += 1; failures += 1; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ''}`); };
const check = (n, ok, failDetail = '', passDetail = '') => (ok ? pass(n, passDetail) : fail(n, failDetail));
const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

function makeClient({ current = 'alice', hidden = false } = {}) {
    const { ZaliInterface, sandbox } = loadZaliInterface();
    const env = { hidden, focused: !hidden };
    const doc = sandbox.document;
    Object.defineProperty(doc, 'hidden', { get: () => env.hidden, configurable: true });
    Object.defineProperty(doc, 'visibilityState', { get: () => (env.hidden ? 'hidden' : 'visible'), configurable: true });
    doc.hasFocus = () => env.focused;
    sandbox.performance = globalThis.performance;
    // Скрытому окну браузер не выдаёт кадров вовсе.
    sandbox.requestAnimationFrame = (fn) => (env.hidden ? 0 : setTimeout(() => fn(Date.now()), 0));
    const posted = [];
    const shown = [];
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
        supports: { sendMessage: true, serverHistory: true },
        postMessage: (payload) => {
            posted.push(payload);
            if (payload?.type === 'SHOW_NOTIFICATION') shown.push(payload);
            return true;
        },
    });
    const noop = () => {};
    Object.assign(api, {
        trace: noop, addLogEntry: noop, playMessageChime: noop,
        renderContacts: noop, renderServerInterface: noop, scheduleRenderMessages: noop,
        syncHubSegmentBadges: noop, saveStoredMessageCache: noop, scheduleSaveStoredMessageCache: noop,
        saveStoredServerChats: noop, scheduleFlushPendingOutbox: noop, scheduleConversationRefresh: noop,
        loadPendingOutbox: () => [], loadStoredCurrentContact: () => current, dropPendingOutbox: noop,
        updatePendingOutboxItem: noop, queueReadMarkPush: noop,
    });
    return { api, env, posted, shown, sandbox };
}

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const value = (api, ts) => api.messageTimestampValue(ts);

function liveTime() {
    console.log('\n──────── время живой доставки\n');
    const { api } = makeClient({ current: 'bob' });
    const serverTs = iso(10 * 60 * 1000);
    api.receiveMessage({ id: 'm1', sender: 'alice', receiver: 'me', text: 'опоздало', timestamp: serverTs });
    const m1 = api.S.chats.alice.find(m => m.id === 'm1');
    check('время сервера из кадра — время сообщения', m1?.timestamp === serverTs,
        `стоит ${m1?.timestamp}, ждали ${serverTs}`, 'не момент получения');

    api.receiveMessage({ id: 'm1', sender: 'alice', receiver: 'me', text: 'опоздало' });
    const again = api.S.chats.alice.find(m => m.id === 'm1');
    check('повторная доставка без времени не переписывает его на «сейчас»', again?.timestamp === serverTs,
        `стало ${again?.timestamp}`);

    const before = Date.now();
    api.receiveMessage({ id: 'm2', sender: 'alice', receiver: 'me', text: 'старая оболочка' });
    const m2 = api.S.chats.alice.find(m => m.id === 'm2');
    check('без времени (старая оболочка) — текущий момент, как раньше',
        value(api, m2?.timestamp) >= before - 5 && value(api, m2?.timestamp) <= Date.now() + 5, `стоит ${m2?.timestamp}`);

    const seconds = Math.floor(Date.now() / 1000) - 3600;
    api.receiveMessage({ id: 'm3', sender: 'alice', receiver: 'me', text: 'из архива', timestamp: seconds });
    const m3 = api.S.chats.alice.find(m => m.id === 'm3');
    check('unix-секунды архива приводятся к ISO', typeof m3?.timestamp === 'string' && value(api, m3.timestamp) === seconds * 1000,
        `стоит ${JSON.stringify(m3?.timestamp)}`);
    check('миллисекунды тоже', api.normalizeMessageTimestamp(seconds * 1000) === new Date(seconds * 1000).toISOString());
    api.receiveMessage({ id: 'old', sender: 'alice', receiver: 'me', text: 'догружено из истории', timestamp: iso(60 * 60 * 1000 + 5000) });
    const order = api.S.chats.alice.map(m => m.id);
    check('старое сообщение, пришедшее позже нового, встаёт на своё место, а не в конец',
        order.indexOf('old') < order.indexOf('m1') && order.at(-1) !== 'old', order.join(','));
    check('мусор — пусто', api.normalizeMessageTimestamp('not a date') === '' && api.normalizeMessageTimestamp(0) === '');
}

function readMarkCascade() {
    console.log('\n──────── опоздавшее сообщение не прячет догруженные\n');
    const { api, env, shown } = makeClient({ current: 'alice' });
    api._readMarks = {};
    api.S.chats.alice = [];
    api._historyPrimedPeers.add('alice');
    // Сообщение отправлено 10 минут назад, дошло только сейчас — чат открыт и виден.
    api.receiveMessage({ id: 'late', sender: 'alice', receiver: 'me', text: 'опоздало', timestamp: iso(10 * 60 * 1000) });
    // Ушёл из окна; догрузка приносит сообщение, отправленное 5 минут назад.
    env.focused = false;
    env.hidden = true;
    api.loadHistory([{ id: 'between', sender: 'alice', receiver: 'me', text: 'между', timestamp: iso(5 * 60 * 1000) }]);
    check('догруженное сообщение новее опоздавшего — уведомление есть', shown.length === 1,
        'отметка «прочитано» ушла на момент получения и спрятала его');
}

function ownMessageTime() {
    console.log('\n──────── своё сообщение — по времени сервера\n');
    const { api } = makeClient({ current: 'alice' });
    const t = (min) => iso(min * 60 * 1000);
    api.S.chats.alice = [
        { id: 'a1', sender: 'alice', receiver: 'me', text: 'вопрос', timestamp: t(10), status: 'sent' },
        // Часы устройства отстают на 20 минут: эхо встало выше вопроса.
        { id: 'c1', clientId: 'c1', sender: 'me', receiver: 'alice', text: 'ответ', timestamp: t(30), status: 'sending' },
    ];
    api.S.chats.alice.sort((a, b) => api.compareMessagesByTime(a, b));
    const before = api.S.chats.alice.find(m => m.clientId === 'c1');
    const serverTs = t(5);
    const found = api.receiveMessage({ id: 's1', clientId: 'c1', sender: 'me', receiver: 'alice', text: 'ответ', timestamp: serverTs });
    void found;
    const after = api.S.chats.alice.find(m => m.clientId === 'c1');
    check('эхо с сервера: время своего сообщения — время сервера', after?.timestamp === serverTs, `стоит ${after?.timestamp}`);
    check('объект заменён, а не правлен (мемо сайдбара по ссылкам)', after !== before);
    check('и лента пересортирована: ответ ниже вопроса', api.S.chats.alice.map(m => m.id).join(',') === 'a1,s1',
        api.S.chats.alice.map(m => m.id).join(','));
    check('статус — отправлено', after?.status === 'sent', String(after?.status));
}

function catchUpWindow() {
    console.log('\n──────── окно догрузки после обрыва\n');
    const { api, posted } = makeClient();
    api._historyWindowLimit = 10;
    api.postNativeMessage({ type: 'REFRESH_HISTORY', key: 'k', peer: 'alice', catchUp: true });
    api.postNativeMessage({ type: 'REFRESH_HISTORY', key: 'k', peer: 'alice' });
    api.postNativeMessage({ type: 'LOAD_SERVER_HISTORY', key: 'k', serverId: 's', channelId: 'c', catchUp: true });
    const [catchUp, normal, channel] = posted;
    check('догрузка просит потолок оболочек (200), а не сжатое окно', catchUp?.limit === 200, `limit=${catchUp?.limit}`);
    check('обычное обновление — адаптивное окно', normal?.limit === 10, `limit=${normal?.limit}`);
    check('канал — тоже', channel?.limit === 200, `limit=${channel?.limit}`);
    check('служебное поле catchUp в мост не уходит', !('catchUp' in (catchUp || {})) && !('catchUp' in (normal || {})));
    check('догрузка не меняет замер окна открытого чата', !api._historyRequestAt?.has('dm:alice') || api._historyRequestAt.size === 1);
    const src = fs.readFileSync(new URL('../../web/src/interface/state_sync.js', import.meta.url), 'utf8');
    check('догонялка контактов и каналов помечает запросы catchUp',
        /REFRESH_HISTORY, key, peer, catchUp: true/.test(src) && /loadServerMessages\(sid, cid, \{ silent: true, catchUp: true \}\)/.test(src));
}

async function deferredSweep() {
    console.log('\n──────── второй обрыв внутри окна не теряет проход\n');
    const { api } = makeClient();
    let sweeps = 0;
    api.catchUpBackgroundContactsAfterReconnect = async () => { sweeps += 1; };
    api.catchUpBackgroundChannelsAfterReconnect = async () => {};
    api.S.wsOn = true;
    api.runReconnectCatchUpSweep();
    check('первое подключение — проход сразу', sweeps === 1, `проходов ${sweeps}`);
    // Второй обрыв почти в конце окна — проход откладывается, а не выбрасывается.
    api._lastReconnectCatchUpAt = Date.now() - 19900;
    api.runReconnectCatchUpSweep();
    api.runReconnectCatchUpSweep();
    check('внутри окна — не сразу', sweeps === 1);
    await settle(400);
    check('в конце окна — один отложенный проход', sweeps === 2, `проходов ${sweeps}`);
}

async function hiddenChannelHistory() {
    console.log('\n──────── история канала в скрытом окне\n');
    const { api } = makeClient({ hidden: true });
    api.S.serverChats['s:c'] = [];
    const rows = Array.from({ length: 300 }, (_, i) => ({
        id: `r${i}`, sender: 'alice', receiver: 'c', text: `${i}`, timestamp: iso((300 - i) * 1000),
    }));
    api.loadServerHistory({ serverId: 's', channelId: 'c', messages: rows });
    await settle(50);
    const got = (api.S.serverChats['s:c'] || []).length;
    check('300 строк разобраны без кадров анимации', got === 300, `разобрано ${got} из 300 — ждёт rAF, которого нет`);
}

async function browserSend() {
    console.log('\n──────── браузер: подтверждение по ответу сервера\n');
    const make = (status, body) => {
        const client = makeClient({ current: 'alice' });
        const { api, sandbox } = client;
        api.nativeBridge = () => null;
        sandbox.FormData = globalThis.FormData;
        api.apiRoutes = { messages: { upload: '/api/upload' } };
        sandbox.Blob = globalThis.Blob;
        sandbox.window.ZaliWasm = { isAvailable: async () => true, packMessage: async () => new Uint8Array([1, 2, 3]) };
        globalThis.ZaliWasm = sandbox.window.ZaliWasm;
        api.apiFetch = async () => ({
            ok: status >= 200 && status < 300, status,
            json: async () => body, text: async () => JSON.stringify(body || ''),
        });
        api.S.chats.alice = [{ id: 'c9', clientId: 'c9', sender: 'me', receiver: 'alice', text: 'x', timestamp: iso(0), status: 'sending' }];
        return client;
    };
    const ok = make(201, { id: 'srv-9', clientId: 'c9' });
    const sent = await ok.api.browserSendMessage({ text: 'x', key: 'k', keyVersion: 2, sender: 'me', receiver: 'alice', clientId: 'c9', attachments: [] });
    const msg = ok.api.S.chats.alice[0];
    check('201 — сразу «отправлено», без ожидания эха по сокету', sent === true && msg.status === 'sent' && msg.id === 'srv-9',
        `sent=${sent} status=${msg.status} id=${msg.id}`);
    const big = make(413, 'too large');
    big.api.showToast = () => {};
    const rejected = await big.api.browserSendMessage({ text: 'x', key: 'k', keyVersion: 2, sender: 'me', receiver: 'alice', clientId: 'c9', attachments: [] });
    check('413 — «не отправлено» без 50 повторов', rejected === 'rejected' && big.api.S.chats.alice[0].status === 'error',
        `ответ=${rejected} status=${big.api.S.chats.alice[0].status}`);
    const flaky = make(503, '');
    const retry = await flaky.api.browserSendMessage({ text: 'x', key: 'k', keyVersion: 2, sender: 'me', receiver: 'alice', clientId: 'c9', attachments: [] });
    check('503 — в очередь повтора, как раньше', retry === false && flaky.api.S.chats.alice[0].status === 'sending');
}

liveTime();
readMarkCascade();
ownMessageTime();
catchUpWindow();
await deferredSweep();
await hiddenChannelHistory();
await browserSend();

console.log(`\nmessage-time: ${checks} checks, ${failures} failed`);
process.exit(failures ? 1 : 0);
