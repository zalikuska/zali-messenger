// Группы и каналы: ветки комментариев, счётчики, уведомления — на боевом ZaliInterface.
//
// Разбор 2026-12-22. Группы и каналы выросли из кода серверов, и каждая общая функция,
// не знавшая о них, ошибалась по-своему: ответ на комментарий выпадал из ветки, открытая
// ветка гасила ответы под всеми постами, уведомление подписывалось «dev1 в канале».
import { loadZaliInterface } from '../voice_doctor/lib/load_interface.mjs';

let failures = 0;
const check = (n, ok, detail = '') => {
    if (!ok) failures += 1;
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${n}${!ok && detail ? ` — ${detail}` : ''}`);
};
const J = JSON.stringify;

const CH = 'ch', POSTS = 'ch-posts', COMMENTS = 'ch-comments', KEY = `${CH}:${COMMENTS}`;
const at = (n) => new Date(Date.UTC(2026, 11, 1, 10, n)).toISOString();
const reply = (id, sender, root) => J({ id, sender, text: 't', attachmentCount: 0, ...(root ? { root } : {}) });

function client() {
    const { ZaliInterface } = loadZaliInterface();
    const api = Object.create(ZaliInterface.prototype);
    const noop = () => {};
    api.S = {
        session: { username: 'me', token: 't' }, navMode: 'servers', activeServer: CH, activeChannel: POSTS,
        servers: [
            { id: CH, name: 'Новости', channels: [{ id: POSTS, name: 'Посты' }, { id: COMMENTS, name: 'Комментарии' }],
                space: { kind: 'channel', postChannelId: POSTS, commentChannelId: COMMENTS } },
            { id: 'gr', name: 'Семья', channels: [{ id: 'gr-chat', name: 'Чат' }], space: { kind: 'group', postChannelId: 'gr-chat', commentChannelId: null } },
            { id: 'srv', name: 'Сервер', channels: [{ id: 'c1', name: 'общий' }] },
        ],
        serverChats: {
            [`${CH}:${POSTS}`]: [{ id: 'p1', sender: '@channel', text: '# Релиз', timestamp: at(0) }, { id: 'p2', sender: '@channel', text: 'два', timestamp: at(1) }],
            [KEY]: [
                { id: 'a', sender: 'me', text: 'мой', timestamp: at(2), reply: reply('p1', '@channel') },
                { id: 'b', sender: 'bob', text: 'ответ', timestamp: at(3), reply: reply('a', 'me') },
                { id: 'c', sender: 'me', text: 'под вторым', timestamp: at(4), reply: reply('p2', '@channel') },
                { id: 'd', sender: 'bob', text: 'ответ 2', timestamp: at(5), reply: reply('c', 'me', 'p2') },
            ],
        },
        chats: {}, contacts: [], channelUnread: { [KEY]: 2 }, unread: {}, mutedChats: {}, blocked: [], replyDraft: null, spaceThread: null,
    };
    Object.assign(api, { trace: noop, addLogEntry: noop, renderContacts: noop, renderServerInterface: noop, scheduleRenderMessages: noop });
    return api;
}
const ids = (list) => list.map(m => m.id).join(',');

console.log('\n──────── ветки комментариев\n');
{
    const api = client();
    const server = api.S.servers[0];
    check('ответ на комментарий остаётся под своим постом', ids(api.spaceCommentsOf(server, 'p1')) === 'a,b', ids(api.spaceCommentsOf(server, 'p1')));
    api.S.serverChats[KEY] = api.S.serverChats[KEY].filter(m => m.id !== 'c');
    check('удалён комментарий — ответ на него не теряется (root в цитате)', ids(api.spaceCommentsOf(server, 'p2')) === 'd', ids(api.spaceCommentsOf(server, 'p2')));
}
{
    const api = client();
    api.S.activeChannel = COMMENTS;
    api.S.spaceThread = { serverId: CH, postId: 'p1', quote: { id: 'p1', sender: '@channel', text: 'x', attachmentCount: 0 } };
    check('ветка начинается с поста, под ним комментарии', ids(api.getCurrentMessages()) === 'p1,a,b', ids(api.getCurrentMessages()));
    check('без цитаты (стикер, GIF) уходит ответом на пост', api.spaceThreadReplyQuote(null)?.id === 'p1');
    const nested = api.spaceThreadReplyQuote({ id: 'b', sender: 'bob', text: 'ответ', attachmentCount: 0 });
    check('ответ на комментарий несёт пост', nested?.id === 'b' && nested?.root === 'p1', J(nested));
    check('root переживает разбор цитаты', api.normalizeReplyQuote(J(nested))?.root === 'p1');
}

{
    // Вышли из ветки в личку или на сервер: цитата поста не должна ехать с сообщениями туда.
    const places = [['личка', { navMode: 'dm', current: 'bob' }], ['другой сервер', { activeServer: 'srv', activeChannel: 'c1' }]];
    for (const [where, place] of places) {
        const api = client();
        api.renderComposerContext = () => {};
        api.S.activeChannel = COMMENTS;
        api.S.spaceThread = { serverId: CH, postId: 'p1', quote: { id: 'p1', sender: '@channel', text: 'x', attachmentCount: 0 } };
        Object.assign(api.S, place);
        check(`после ветки, ${where}: сообщение уходит без цитаты поста`, api.spaceThreadReplyQuote(null) === null);
        api.armSpaceThreadReply();
        check(`после ветки, ${where}: после отправки ответ на пост не ставится`, api.S.replyDraft === null, J(api.S.replyDraft));
    }
}

console.log('\n──────── счётчик ответов\n');
{
    const api = client();
    api.isServerChatAttended = (key) => key === KEY;
    api.S.activeChannel = COMMENTS;
    api.S.spaceThread = { serverId: CH, postId: 'p1' };
    const list = api.S.serverChats[KEY];
    check('ответ в открытой ветке — на глазах', api.isServerMessageAttended(KEY, list[1]));
    check('ответ под другим постом — нет', !api.isServerMessageAttended(KEY, list[3]));
    api.advanceReadMark(`${KEY}#p1`, Date.parse(at(3)));
    api.clearChannelUnread(KEY);
    check('прочитана одна ветка — непрочитанное второй осталось', api.S.channelUnread[KEY] === 1, String(api.S.channelUnread[KEY]));
    api.advanceReadMark(`${KEY}#p2`, Date.parse(at(5)));
    api.clearChannelUnread(KEY);
    check('прочитаны обе — счётчик ноль', api.S.channelUnread[KEY] === 0, String(api.S.channelUnread[KEY]));
}

console.log('\n──────── текст уведомления\n');
{
    const api = client();
    const n = (...args) => api.spaceNotification(...args);
    const group = n('gr', 'gr-chat', 'bob', 'привет');
    check('группа: заголовок — название, автор в тексте', group?.title === 'Семья' && group.text === 'bob: привет', J(group));
    const post = n(CH, POSTS, '@channel', '# Релиз **0.2**');
    check('пост: от имени канала, без автора и разметки', post?.title === 'Новости' && post.text === 'Релиз 0.2', J(post));
    const comment = n(CH, COMMENTS, 'bob', 'согласен');
    check('ответ на комментарий: канал и автор', comment?.title === 'Новости' && comment.text === 'bob: согласен', J(comment));
    check('обычный канал сервера — как раньше', n('srv', 'c1', 'bob', 'x') === null);
    check('«@channel» человеку не показывается', api.messageSenderLabel('@channel') === 'Новости', api.messageSenderLabel('@channel'));
}

console.log('\n──────── пропавшие серверы\n');
{
    const api = client();
    api.S.channelUnread = { 'gone:x': 3, [KEY]: 1 };
    api.dropLostServers();
    check('счётчик удалённой группы уходит, чужие остаются', J(api.S.channelUnread) === J({ [KEY]: 1 }), J(api.S.channelUnread));
}

if (failures) { console.log(`\n${failures} проверок провалено`); process.exit(1); }
