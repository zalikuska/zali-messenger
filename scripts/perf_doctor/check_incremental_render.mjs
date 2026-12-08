// Цена одного события в уже открытом интерфейсе: пришло сообщение, сменился
// статус, в журнал упала строка.
//
// До 2026-09-22 каждое такое событие переписывало список сообщений и сайдбар
// целиком через innerHTML — все пузыри окна (с их <img>/<video>) и все строки
// контактов создавались заново и заново раскладывались. Замер в браузере:
// приём одного сообщения на аккаунте со 150 чатами — ~13 мс JS (из них 9 мс
// принудительная раскладка в addLogEntry) плюс ~7 мс раскладки сайдбара;
// кадр списка из 78 пузырей — 6,5 мс, из них 5 мс на даты (toLocale*String
// строит ICU-форматтер на каждый вызов).
//
// Меряется размерность: сколько узлов создано и сколько символов разметки
// разобрано на событие, сколько раз журнал синхронно читал раскладку, сколько
// форматтеров дат построено за кадр.
import vm from 'node:vm';
import fs from 'node:fs';
import { RenderClient } from './lib/render_client.mjs';
import { MiniDocument } from './lib/mini_dom.mjs';

let failures = 0;
let checks = 0;
const pass = (n, d = '') => { checks += 1; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ''}`); };
const fail = (n, d = '') => { checks += 1; failures += 1; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ''}`); };
const check = (n, ok, failDetail = '', passDetail = '') => (ok ? pass(n, passDetail) : fail(n, failDetail));

/** RenderClient, у которого #msgs, #contacts и #logBody — узлы мини-DOM. */
function clientWithDom() {
    const client = new RenderClient();
    const doc = new MiniDocument();
    const nodes = {
        msgs: doc.createElement('div'),
        contacts: doc.createElement('div'),
        logBody: doc.createElement('div'),
    };
    client.box = nodes.msgs;
    client.sandbox.document.getElementById = (id) => nodes[id] || null;
    client.sandbox.document.createElement = (tag) => doc.createElement(tag);
    return { client, doc, nodes };
}

function message(client, i, extra = {}) {
    return {
        id: `msg-${i}`,
        clientId: `client-${i}`,
        sender: i % 2 === 0 ? client.me : client.peer,
        receiver: i % 2 === 0 ? client.peer : client.me,
        text: `сообщение номер ${i}`,
        timestamp: new Date(1_700_000_000_000 + i * 60_000).toISOString(),
        attachments: [],
        reactions: [],
        myReactions: [],
        ...extra,
    };
}

function messageListIsPatched() {
    console.log('\n──────── список сообщений: новое сообщение и смена статуса\n');
    const { client, doc, nodes } = clientWithDom();
    const box = nodes.msgs;
    client.seedConversation({ count: 60 });
    client.render();
    const fullChars = doc.stats.charsParsed;
    const before = box.childNodes.slice();
    console.log(`  первый кадр: ${before.length} узлов, ${fullChars} символов разметки`);

    // Новое сообщение внизу.
    doc.resetStats();
    const msgs = client.api.S.chats[client.peer];
    msgs.push(message(client, 60));
    client.render();
    const survived = before.filter((node) => box.childNodes.includes(node)).length;
    console.log(`  +1 сообщение: создано ${doc.stats.nodesCreated} узлов, разобрано ${doc.stats.charsParsed} символов, полных записей ${doc.stats.fullWrites}`);
    check('новое сообщение не пересоздаёт остальные пузыри',
        doc.stats.fullWrites === 0 && doc.stats.nodesCreated <= 3,
        `создано ${doc.stats.nodesCreated} узлов, полных записей ${doc.stats.fullWrites}`,
        `создано ${doc.stats.nodesCreated} узлов, ${survived} из ${before.length} прежних на месте`);
    check('разбирается только новая разметка, а не весь список',
        doc.stats.charsParsed * 5 < fullChars,
        `${doc.stats.charsParsed} символов при ${fullChars} у полного кадра`);

    // Смена статуса последнего (своего) сообщения: «отправляется» → отправлено.
    msgs.push(message(client, 62, { status: 'sending' }));
    client.render();
    const beforeStatus = box.childNodes.slice();
    doc.resetStats();
    msgs[msgs.length - 1] = { ...msgs[msgs.length - 1], status: 'sent' };
    client.render();
    const replaced = beforeStatus.filter((node) => !box.childNodes.includes(node)).length;
    check('смена статуса заменяет ровно одну строку',
        replaced === 1 && doc.stats.nodesCreated === 1,
        `заменено ${replaced}, создано ${doc.stats.nodesCreated}`,
        '1 узел из ' + beforeStatus.length);

    // Результат патча обязан совпадать с полной отрисовкой того же состояния.
    const patchedHTML = box.innerHTML;
    client.api._messageRowState = null;
    client.api._lastMessagesHTML = null;
    box.innerHTML = '';
    client.render();
    check('после патчей список побайтно равен полной отрисовке', box.innerHTML === patchedHTML,
        'разметка разошлась с полной отрисовкой того же состояния');

    // Кто-то переписал #msgs мимо рендера (пустое состояние, голосовой канал):
    // соответствие строк узлам потеряно, следующий кадр обязан писать целиком.
    box.innerHTML = '<div class="empty-state"></div>';
    doc.resetStats();
    msgs.push(message(client, 63));
    client.render();
    check('чужая запись в #msgs не оставляет список склеенным из обрывков',
        doc.stats.fullWrites === 1 && !box.innerHTML.includes('empty-state'),
        'после внешней записи патч применился к чужим узлам');
}

function sidebarIsPatched() {
    console.log('\n──────── сайдбар: сообщение в одном из 50 чатов\n');
    const { client, doc, nodes } = clientWithDom();
    const api = client.api;
    const peers = [];
    for (let c = 0; c < 50; c += 1) {
        const peer = `peer${c}`;
        peers.push(peer);
        api.S.chats[peer] = [message(client, c, { sender: peer, receiver: client.me, id: `${peer}-0` })];
    }
    api.S.contacts = peers;
    api.S.current = 'peer0';
    api.renderContacts();
    const before = nodes.contacts.childNodes.slice();
    doc.resetStats();
    // Новое сообщение в чате, который и так последний по времени: его строка
    // меняет превью, порядок остальных не меняется.
    api.S.chats.peer49.push(message(client, 1000, { sender: 'peer49', receiver: client.me, id: 'peer49-1' }));
    api.renderContacts();
    const replaced = before.filter((node) => !nodes.contacts.childNodes.includes(node)).length;
    console.log(`  строк ${before.length}: заменено ${replaced}, создано узлов ${doc.stats.nodesCreated}`);
    check('новое сообщение пересоздаёт одну строку сайдбара, а не все',
        doc.stats.fullWrites === 0 && replaced === 1,
        `заменено ${replaced} строк, полных записей ${doc.stats.fullWrites}`);

    // Пустое состояние поиска и обратно: слот тот же, commitListHTML пишет
    // напрямую — кэш построчной записи не должен выдать это за «без изменений».
    api.S.searchQ = 'nobody-matches';
    api.renderContacts();
    api.S.searchQ = '';
    api.renderContacts();
    check('после пустого состояния сайдбар снова показывает контакты',
        nodes.contacts.childNodes.length === peers.length,
        `в сайдбаре ${nodes.contacts.childNodes.length} узлов вместо ${peers.length}`);
}

async function journalDoesNotForceLayout() {
    console.log('\n──────── журнал: строка на каждое входящее сообщение\n');
    const { client, nodes } = clientWithDom();
    const addLogEntry = Object.getPrototypeOf(client.api).addLogEntry;
    const realLog = console.log;
    console.log = () => {};
    try {
        for (let i = 0; i < 40; i += 1) {
            addLogEntry.call(client.api, { type: 'SUCCESS', msg: `Получено: ${i}`, ts: '12:00:00' });
        }
    } finally {
        console.log = realLog;
    }
    const syncReads = nodes.logBody.scrollHeightReads;
    const syncNodes = nodes.logBody.childNodes.length;
    await new Promise((resolve) => setTimeout(resolve, 5));
    check('запись в журнал не читает раскладку синхронно',
        syncReads === 0 && syncNodes === 0,
        `${syncReads} синхронных чтений scrollHeight, ${syncNodes} узлов вставлено сразу`);
    check('строки журнала вставляются пачкой за кадр',
        nodes.logBody.childNodes.length === 40 && nodes.logBody.scrollHeightReads === 1,
        `${nodes.logBody.childNodes.length} строк, ${nodes.logBody.scrollHeightReads} чтений раскладки`,
        '40 строк, одно чтение раскладки');
}

function dateFormattersAreReused() {
    console.log('\n──────── даты в кадре списка\n');
    const { client } = clientWithDom();
    let constructed = 0;
    const RealDTF = vm.runInContext('Intl.DateTimeFormat', client.sandbox);
    vm.runInContext('Intl', client.sandbox).DateTimeFormat = new Proxy(RealDTF, {
        construct(target, args) { constructed += 1; return new target(...args); },
    });
    const api = client.api;
    const stamps = [];
    for (let i = 0; i < 300; i += 1) stamps.push(new Date(1_700_000_000_000 + i * 3_600_000 * 7).toISOString());
    stamps.push(new Date().toISOString(), new Date(Date.now() - 86_400_000).toISOString());
    let mismatches = 0;
    for (const iso of stamps) {
        const d = new Date(iso);
        const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        const today = new Date();
        const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
        const date = d.toDateString() === today.toDateString() ? 'Сегодня'
            : d.toDateString() === yesterday.toDateString() ? 'Вчера'
                : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
        if (api.fmtTime(iso) !== time || api.fmtDate(iso) !== date) mismatches += 1;
        if (api.fmtTime(d.getTime()) !== time) mismatches += 1;
    }
    check('fmtTime/fmtDate дают те же строки, что toLocale*String', mismatches === 0,
        `${mismatches} расхождений на ${stamps.length} метках`);
    const afterFirst = constructed;
    for (let r = 0; r < 20; r += 1) for (const iso of stamps) { api.fmtTime(iso); api.fmtDate(iso); }
    check('форматтеры дат создаются один раз, а не на каждый вызов',
        afterFirst <= 3 && constructed === afterFirst,
        `${constructed} форматтеров на ${stamps.length * 21 * 2} вызовов`,
        `${constructed} форматтера на ${stamps.length * 21 * 2} вызовов`);
    check('невалидная дата выглядит как прежде', api.fmtTime('garbage') === 'Invalid Date' && api.fmtDate('garbage') === 'Invalid Date',
        `fmtTime → ${api.fmtTime('garbage')}, fmtDate → ${api.fmtDate('garbage')}`);
}

async function keySweepIsGone() {
    console.log('\n──────── свип переотправки ключей: его больше нет\n');
    // Ключи личных переписок выводятся каждым устройством само (dm_keys.js), ключи
    // каналов — из scope. Свип на каждом входе (POST конвертов по устройствам на
    // каждую переписку, когда-то 11 098 запросов) доставлять больше нечего.
    const { client } = clientWithDom();
    const api = client.api;
    const scopes = {};
    for (let c = 0; c < 40; c += 1) scopes[`dm:${client.me}:peer${c}`] = `key-${c}`;
    api.loadStoredConversationKeys = () => ({ ...scopes });
    api.S.session = { token: 't', username: client.me };
    let requests = 0;
    api.apiFetch = async () => { requests += 1; return { ok: true, json: async () => ({}), text: async () => '' }; };
    await api.retryPublishConversationKeys({ reason: 'check' });
    check('свип на 40 переписок не делает ни одного запроса', requests === 0, `${requests} запросов`);
    await api.publishConversationKeyToOwnDevices({ scope: `dm:${client.me}:peer1`, key: 'k' });
    await api.publishConversationKeyToPeer({ peer: 'peer1', scope: `dm:${client.me}:peer1`, key: 'k' });
    check('ключ личной переписки не рассылается конвертами ни себе, ни собеседнику', requests === 0, `${requests} запросов`);
}

async function historySyncIsNotRepeated() {
    console.log('\n──────── синхронизация открытого чата: без повторов подряд\n');
    // При старте одна и та же история качалась 6–7 раз: switchChat, setContacts, два
    // visibilitychange, догонялка, setContacts из догонялки контактов. Вызовы «на всякий
    // случай» дают окно recentMs (или идут без force), знающие об изменениях — нет.
    const { client } = clientWithDom();
    const api = client.api;
    api.S.session = { token: 't', username: client.me };
    api.S.navMode = 'dm';
    api.S.current = 'peer';
    api.conversationSyncAt = new Map();
    api.resolveConversationCryptoKey = async () => 'k';
    api.nativeSupports = () => false;
    let loads = 0;
    api.loadBrowserDmHistory = async () => { loads += 1; };
    await api.syncActiveConversation({ force: true });
    check('первое открытие чата читает историю', loads === 1, `${loads} загрузок`);
    await api.syncActiveConversation();
    check('вызов без force сразу после — пропускается (setContacts)', loads === 1, `${loads} загрузок`);
    await api.syncActiveConversation({ force: true, recentMs: 10000 });
    check('force с окном сразу после — пропускается (visibilitychange, switchChat A→B→A)', loads === 1, `${loads} загрузок`);
    await api.syncActiveConversation({ force: true, catchUp: true });
    check('догонялка после переподключения сокета — читает всегда', loads === 2, `${loads} загрузок`);
    await api.syncActiveConversation({ force: true });
    check('force без окна (после правки сообщения) — читает всегда', loads === 3, `${loads} загрузок`);
    const src = fs.readFileSync(new URL('../../web/src/interface/state_sync.js', import.meta.url), 'utf8');
    check('setContacts не форсирует синхронизацию открытого чата',
        !/reason: 'setContacts' \}\);\s*this\.syncActiveConversation\(\{ force: true/.test(src));
}

async function nativeCacheCopyIsNotResentPerBatch() {
    console.log('\n──────── копия кеша в оболочке (macOS): не на каждую пачку истории\n');
    // macOS держит кеш сообщений файлом и получает его полным JSON с байтами вложений —
    // у живого аккаунта ~24 МБ одной строкой через мост. Уходил он на каждое сохранение,
    // а при запуске — на каждую из 15–17 пачек истории (loadHistory звал полный
    // синхронный проход), и normalizeDmChatStore подменял массивы чатов, ломая мемо.
    const { client } = clientWithDom();
    const api = client.api;
    api.S.session = { token: 't', username: client.me };
    const peers = ['p0', 'p1', 'p2'];
    api.S.chats = {};
    for (const peer of peers) {
        api.S.chats[peer] = Array.from({ length: 5 }, (_, i) => ({
            id: `${peer}-${i}`, clientId: '', sender: peer, receiver: client.me, text: `t${i}`,
            timestamp: new Date(1_700_000_000_000 + i * 60_000).toISOString(),
            attachments: i === 0 ? [{ name: `${peer}.jpg`, mimeType: 'image/jpeg', kind: 'image', size: 3, dataUrl: 'data:image/jpeg;base64,QUJD' }] : [],
            reactions: [], myReactions: [],
        }));
    }
    api.S.serverChats = {};
    api.nativeSupports = (f) => f === 'saveMessageCache';
    api.cacheStoreMessageAttachments = () => {};
    const posts = [];
    api.postNativeMessage = (m) => { if (m.type === 'SAVE_MESSAGE_CACHE' || m.cache) posts.push(m.cache.length); };
    api.saveStoredMessageCache();
    const afterFirst = posts.length;
    const before = Object.fromEntries(peers.map(p => [p, api.S.chats[p]]));
    api.normalizeDmChatStore();
    check('normalizeDmChatStore без перестановок не подменяет массивы чатов',
        peers.every(p => api.S.chats[p] === before[p]));
    for (let b = 0; b < 15; b += 1) {
        const peer = peers[b % peers.length];
        api.S.chats[peer].push({ ...api.S.chats[peer][1], id: `new-${b}`, text: `n${b}`, timestamp: new Date(1_700_000_900_000 + b * 1000).toISOString() });
        api.normalizeDmChatStore();
        api.saveStoredMessageCache(new Set([`chats\u0001${peer}`]));
    }
    check('15 пачек истории без новых вложений не отправляют копию в оболочку', posts.length === afterFirst, `${posts.length - afterFirst} отправок`);
    api.S.chats.p1.push({ ...api.S.chats.p1[1], id: 'photo', text: '', attachments: [{ name: 'x.jpg', mimeType: 'image/jpeg', kind: 'image', size: 3, dataUrl: 'data:image/jpeg;base64,WFla' }] });
    api.saveStoredMessageCache(new Set(['chats\u0001p1']));
    check('новое вложение отправляет копию сразу', posts.length === afterFirst + 1, `${posts.length - afterFirst} отправок`);
    api.S.chats.p2.push({ ...api.S.chats.p2[1], id: 'late', text: 'late' });
    api.saveStoredMessageCache(new Set(['chats\u0001p2']));
    api.flushPendingMessageCacheSave();
    check('при уходе со страницы придержанная копия уходит', posts.length === afterFirst + 2, `${posts.length - afterFirst} отправок`);
    const src = fs.readFileSync(new URL('../../web/src/interface/state_sync.js', import.meta.url), 'utf8');
    check('loadHistory сохраняет кеш отложенно и только тронутые чаты',
        /normalizeDmChatStore\(\);\s*this\.scheduleSaveStoredMessageCache\(undefined, \[\.\.\.touchedPeers\]/.test(src));
}

async function nativeAttachmentBytesLiveApart() {
    console.log('\n──────── байты вложений в оболочках (macOS, Windows, Android): отдельно от копии кеша\n');
    // Копия кеша в оболочке держала байты всех вложений внутри и дорастала до 221 МБ;
    // при каждом запуске оболочка разбирала её и вставляла в страницу (~3 с до старта).
    // Теперь байты — в хранилище вложений (ATTACHMENT_STORE), копия кеша — только текст,
    // а страница досыпает байты после запуска по одному вложению.
    const { client } = clientWithDom();
    const api = client.api;
    api.S.session = { token: 't', username: client.me };
    const photo = (name, b64) => ({ name, mimeType: 'image/jpeg', kind: 'image', size: 3, dataUrl: `data:image/jpeg;base64,${b64}` });
    api.S.chats = {
        p0: [
            { id: 'm0', sender: 'p0', receiver: client.me, text: 'a', timestamp: '2026-12-01T10:00:00Z', attachments: [photo('a.jpg', 'QUJD')], reactions: [], myReactions: [] },
            { id: 'm1', sender: 'p0', receiver: client.me, text: 'b', timestamp: '2026-12-01T10:01:00Z', attachments: [photo('b.jpg', 'REVG')], reactions: [], myReactions: [] },
        ],
    };
    api.S.serverChats = {};
    api.nativeSupports = (f) => f === 'saveMessageCache' || f === 'attachmentStore';
    api.cacheStoreMessageAttachments = () => {};
    const posts = [];
    api.postNativeMessage = (m) => { posts.push(m); return true; };
    api.saveStoredMessageCache();
    const puts = () => posts.filter(m => m.type === 'ATTACHMENT_STORE' && m.op === 'put');
    const caches = () => posts.filter(m => m.type === 'SAVE_MESSAGE_CACHE');
    check('байты каждого вложения уходят в хранилище один раз', puts().length === 2
        && puts().every(m => !m.key.startsWith('zali_msg_att') && /^m[01]#0#[ab]\.jpg$/.test(m.key)), puts().map(m => m.key).join(','));
    check('копия кеша в оболочке — без байтов', caches().length === 1 && !caches()[0].cache.includes('base64,'));
    api.S.chats.p0.push({ id: 'm2', sender: 'p0', receiver: client.me, text: 'c', timestamp: '2026-12-01T10:02:00Z', attachments: [], reactions: [], myReactions: [] });
    api.saveStoredMessageCache(new Set(['chats\u0001p0']));
    check('пересборка чата не шлёт те же байты повторно', puts().length === 2, `${puts().length} записей`);
    api.S.chats.p0 = api.S.chats.p0.filter(m => m.id !== 'm1');
    api.saveStoredMessageCache(new Set(['chats\u0001p0']));
    const drops = posts.filter(m => m.type === 'ATTACHMENT_STORE' && m.op === 'drop');
    check('удалённое сообщение снимает свои байты из хранилища', drops.length === 1 && drops[0].keys.join() === 'm1#0#b.jpg', JSON.stringify(drops.map(m => m.keys)));

    // Запуск: кеш из localStorage без байтов, байты отдаёт оболочка.
    const store = { 'm0#0#a.jpg': 'data:image/jpeg;base64,QUJD', 'm5#0#e.jpg': 'data:image/jpeg;base64,RUVF' };
    api._nativeAtt = null;
    api.S.chats.p0 = [
        { id: 'm0', sender: 'p0', receiver: client.me, text: 'a', timestamp: '2026-12-01T10:00:00Z', attachments: [{ ...photo('a.jpg', ''), dataUrl: '' }] },
        { id: 'm9', sender: 'p0', receiver: client.me, text: 'z', timestamp: '2026-12-01T10:09:00Z', attachments: [{ ...photo('z.jpg', ''), dataUrl: '' }] },
    ];
    const asked = [];
    api.requestNativeAction = async (m) => {
        asked.push(m.op);
        if (m.op === 'list') return { ok: true, keys: Object.keys(store) };
        if (m.op === 'get' && store[m.key]) return { ok: true, dataUrl: store[m.key] };
        throw new Error('нет');
    };
    let renders = 0;
    api.scheduleRenderMessages = () => { renders += 1; };
    const restored = await api.restoreNativeAttachmentBytes();
    check('после запуска байты досыпаются из хранилища оболочки', restored === 1 && api.S.chats.p0[0].attachments[0].dataUrl === store['m0#0#a.jpg'] && renders === 1,
        `restored=${restored} renders=${renders}`);
    check('за байтами, которых в хранилище нет, оболочку не спрашивают', asked.join() === 'list,get', asked.join());

    const kept = api.keepAttachmentPayloads(
        [{ name: 'a.jpg', dataUrl: '' }, { name: 'other.jpg', dataUrl: '' }],
        [{ name: 'a.jpg', dataUrl: 'data:x' }, { name: 'b.jpg', dataUrl: 'data:y' }],
    );
    check('строка истории без байтов не стирает байты в ленте (то же вложение)', kept[0].dataUrl === 'data:x' && !kept[1].dataUrl);

    const swiftNet = fs.readFileSync(new URL('../../apps/macos/Sources/ZaliMessenger/Services/NetworkService.swift', import.meta.url), 'utf8');
    const swiftView = fs.readFileSync(new URL('../../apps/macos/Sources/ZaliMessenger/Views/WebView.swift', import.meta.url), 'utf8');
    check('оболочка не читает на старте огромный файл кеша и переносит из него байты',
        /size\.int64Value > Self\.messageCacheInlineLimit/.test(swiftNet) && /scheduleMessageCachePayloadMigration\(storageKey: messageCacheStorageKey\)/.test(swiftNet));
    check('оболочка объявляет хранилище вложений', /"attachmentStore": true/.test(swiftView) && /case \.attachmentStore:/.test(swiftView));

    // Байты, которых в хранилище не оказалось, не спрашиваются на каждом проходе.
    api._nativeAtt = null;
    store['m9#0#z.jpg'] = null;
    asked.length = 0;
    api.requestNativeAction = async (m) => {
        asked.push(m.op);
        if (m.op === 'list') return { ok: true, keys: ['m9#0#z.jpg'] };
        throw new Error('Нет байтов вложения');
    };
    await api.restoreNativeAttachmentBytes();
    await api.restoreNativeAttachmentBytes();
    check('пропавшие байты спрашиваются один раз, а не на каждом проходе', asked.join() === 'list,get', asked.join());

    // Windows и Android держали байты в localStorage — переносятся в оболочку один раз.
    const ls = client.sandbox.localStorage;
    if (ls) {
        const prefix = api.attachmentStoragePrefix();
        ls.setItem(`${prefix}m7#0#q.jpg`, 'data:image/jpeg;base64,UVFR');
        ls.setItem(`${prefix}m8#0#r.jpg`, 'data:image/jpeg;base64,UlJS');
        api._nativeAtt = null;
        api._attMigratedPrefix = null;
        posts.length = 0;
        api.requestNativeAction = async (m) => (m.op === 'list' ? { ok: true, keys: [] } : { ok: false });
        await api.restoreNativeAttachmentBytes();
        const moved = puts().map(m => m.key).sort().join();
        check('байты из localStorage переезжают в оболочку и освобождают квоту',
            moved === 'm7#0#q.jpg,m8#0#r.jpg' && ls.getItem(`${prefix}m7#0#q.jpg`) === null, moved);
        posts.length = 0;
        api._nativeAtt = null;
        await api.restoreNativeAttachmentBytes();
        check('перенос из localStorage — один раз', puts().length === 0, `${puts().length}`);
    } else {
        check('в стенде есть localStorage для проверки переноса', false);
    }

    const winRs = fs.readFileSync(new URL('../../apps/windows/src/native.rs', import.meta.url), 'utf8');
    const androidKt = fs.readFileSync(new URL('../../apps/android/app/src/main/java/org/zalikus/messenger/NativeBridge.kt', import.meta.url), 'utf8');
    check('Windows объявляет копию кеша и хранилище вложений под именами, которые спрашивает веб',
        /save_message_cache: true/.test(winRs) && /attachment_store: true/.test(winRs)
        && /BridgeProtocolMessageType::AttachmentStore =>/.test(winRs) && !/\bmessage_cache: true/.test(winRs));
    check('Windows не держит копию кеша в native_config.json',
        /#\[serde\(default, skip_serializing\)\]\s*message_cache: Option<String>/.test(winRs) && !/message_cache: Some\(self\./.test(winRs));
    check('Android объявляет копию кеша и хранилище вложений',
        /saveMessageCache: true/.test(androidKt) && /attachmentStore: true/.test(androidKt)
        && /"ATTACHMENT_STORE" -> handleAttachmentStore/.test(androidKt) && /"SAVE_MESSAGE_CACHE" ->/.test(androidKt));
}

messageListIsPatched();
sidebarIsPatched();
await journalDoesNotForceLayout();
dateFormattersAreReused();
await keySweepIsGone();
await historySyncIsNotRepeated();
await nativeCacheCopyIsNotResentPerBatch();
await nativeAttachmentBytesLiveApart();
console.log(`\n  итог: ${checks} проверок, ${failures} нарушено`);
process.exit(failures > 0 ? 1 : 0);
