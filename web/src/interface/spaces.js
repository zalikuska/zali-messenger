// --- ZaliInterface: Группы и каналы «как в Telegram». ---
// Часть класса ZaliInterface (см. web/src/interface.js). Сервер держит их как сервер с
// одним-двумя каналами (server/src/spaces.rs), а ответ сервера несёт `space`
// ({kind, handle, postChannelId, commentChannelId}). Здесь — то, что делает их отдельной
// сущностью в списке чатов: строки среди диалогов, окно создания, правило «в канале пишут
// только админы». Лента серверов группы и каналы не показывает (server_rail.js).
ZaliMixin(ZaliInterface, class {

    /** Открыта группа или канал: внутри режим серверов, но для человека это вкладка «Чаты». */
    inSpaceView() {
        return this.S.navMode === 'servers' && !!this.currentServer()?.space;
    }

    /** Режим, который видит человек: настоящие «Сервера» или «Чаты» (диалоги, группы, каналы). */
    uiNavMode() {
        return this.S.navMode === 'servers' && !this.inSpaceView() ? 'servers' : 'dm';
    }

    /** Непрочитанное по каналам, разложенное: группы/каналы (вкладка «Чаты») и настоящие серверы. */
    spaceUnreadSplit() {
        const ids = (this.S.servers || []).filter(s => s?.space).map(s => `${s.id}:`);
        let spaces = 0;
        let servers = 0;
        for (const [key, value] of Object.entries(this.S.channelUnread || {})) {
            const n = Number(value || 0);
            if (ids.some(prefix => key.startsWith(prefix))) spaces += n;
            else servers += n;
        }
        return { spaces, servers };
    }

    /**
     * Подпись автора в посте канала — не логин, а общая «@channel»: так её подставляет и сервер, и клиент
     * внутри архива (иначе подписчик с ключом канала прочёл бы имя автора из самого архива).
     */
    static get SPACE_ANON_SENDER() { return '@channel'; }

    /** Автор, которого кладём внутрь архива: в постах канала — «@channel», везде в остальном — свой логин. */
    spacePackSender(serverId, channelId, fallback) {
        const space = (this.S.servers || []).find(s => s.id === serverId)?.space;
        return space?.kind === 'channel' && channelId && channelId === space.postChannelId
            ? ZaliInterface.SPACE_ANON_SENDER
            : fallback;
    }

    /**
     * Сервер, если открыта лента постов канала, иначе null. В ней посты выходят от имени канала (подпись и
     * аватарка канала, один цвет у всех, Markdown). Зовётся на каждое сообщение при отрисовке — ответ
     * запоминается, пока не сменились сервер, канал или список серверов.
     */
    spacePostFeedServer() {
        const servers = this.S.servers;
        const sid = this.S.activeServer;
        const cid = this.S.activeChannel;
        const memo = this._spaceFeedMemo;
        if (memo && memo.servers === servers && memo.sid === sid && memo.cid === cid) return memo.value;
        const server = this.currentServer?.();
        const space = server?.space;
        const value = space?.kind === 'channel' && cid === space.postChannelId ? server : null;
        this._spaceFeedMemo = { servers, sid, cid, value };
        return value;
    }

    // ---- Обсуждение канала: группа внутри канала ----
    // Тот же канал комментариев, показанный целиком: посты канала и все сообщения в одной ленте по
    // времени, комментарий — ответ на свой пост. Писать можно и без привязки к посту.

    /** Открыто обсуждение этого канала: {serverId, from} (`from` — пост, из ветки которого пришли), иначе null. */
    activeSpaceDiscussion() {
        const state = this.S.spaceDiscussion;
        const info = this.spaceThreadInfo();
        if (this.S.navMode !== 'servers' || !state || this.S.spaceThread || !info || state.serverId !== info.server.id || this.S.activeChannel !== info.space.commentChannelId) return null;
        return state;
    }

    /**
     * Посты и сообщения обсуждения по времени. Правка и реакция подменяют объект внутри того же
     * списка, поэтому память сверяется по самим сообщениям, а не по длине: пересортировка только
     * когда что-то из них сменилось.
     */
    spaceDiscussionMessages() {
        const server = this.currentServer();
        const posts = this.S.serverChats?.[`${server.id}:${server.space.postChannelId}`] || [];
        const talk = this.S.serverChats?.[`${server.id}:${server.space.commentChannelId}`] || [];
        const source = posts.concat(talk);
        const memo = this._spaceDiscussionMemo;
        if (memo && memo.source.length === source.length && source.every((msg, i) => msg === memo.source[i])) return memo.list;
        const list = source.slice().sort((a, b) => this.compareMessagesByTime(a, b));
        this._spaceDiscussionMemo = { source, list };
        return list;
    }

    /** Кнопка справа в шапке: из ленты постов или ветки — в обсуждение, из обсуждения — обратно. */
    toggleSpaceDiscussion() {
        const state = this.activeSpaceDiscussion();
        if (!state) {
            this.openSpaceDiscussion(this.activeSpaceThread()?.postId || '');
        } else if (state.from && this.findMessageById(state.from)) {
            this.openSpaceThread(state.from);
        } else {
            this.closeSpaceThread();
        }
    }

    openSpaceDiscussion(fromPostId = '') {
        const info = this.spaceThreadInfo();
        if (!info) return;
        const key = `${info.server.id}:${info.space.commentChannelId}`;
        this.slideSpaceMessages('forward', () => {
            this.S.spaceThread = null;
            this.S.spaceDiscussion = { serverId: info.server.id, from: String(fromPostId || '') };
            // Цитата ветки не должна переехать в общее сообщение.
            this.cancelComposerContext();
            // Из ветки канал уже выбран, и setActiveChannel ничего не делает — отмечаем и рисуем сами.
            this.setActiveChannel(info.space.commentChannelId);
            this.markConversationRead(true, key);
            this.clearChannelUnread(key);
            this.requestMessagesScroll('bottom');
            this.scheduleRenderMessages();
            this.renderServerToolbar();
            this.updateSendButtonState();
        });
        this.syncTaskbarBadge();
        this.clearConversationNotifications?.(key);
        // Из ветки — к тому же посту в общей ленте.
        if (fromPostId) setTimeout(() => { if (this.activeSpaceDiscussion()) this.scrollToMessage(fromPostId); }, 450);
        void this.fillSpaceComments(info.server);
    }

    /** «Назад» внутри канала (кнопка телефона, свайп): из обсуждения — откуда пришли, из ветки — к постам. */
    stepBackInSpace() {
        if (this.activeSpaceDiscussion()) { this.toggleSpaceDiscussion(); return true; }
        if (this.activeSpaceThread()) { this.closeSpaceThread(); return true; }
        return false;
    }

    // ---- Профиль группы и канала: колонка справа, как у человека (profile_side.js) ----

    async openSpaceProfile(serverId) {
        const server = (this.S.servers || []).find(s => s.id === serverId && s.space);
        if (!server) return;
        this.setProfileSideState({
            ...ZaliInterface.emptyProfileSideState,
            open: true,
            spaceId: server.id,
            members: [],
            copied: false,
        });
        try {
            const members = await this.loadServerMembers(server.id);
            if (this.profileSideState().spaceId === server.id) this.setProfileSideState({ members });
        } catch (e) {
            // Список участников видят не все — профиль без него остаётся полным.
        }
    }

    renderSpaceProfileBody(state) {
        const server = (this.S.servers || []).find(s => s.id === state.spaceId);
        if (!server?.space) return '<p class="ps-empty">Не найдено</p>';
        const isChannel = server.space.kind === 'channel';
        const canManage = !!server.canManage;
        const handle = server.space.handle ? `@${server.space.handle}` : '';
        const link = server.joinLink || '';
        // Поддержать канал может любой подписчик (кроме владельца — свой донат не нужен):
        // пополнение — обычный взнос в казну канала, см. treasury.js.
        const isOwner = this.normalizeMemberRole(server.myRole || server.my_role || '') === 'owner';
        const donate = isChannel && !isOwner ? '<button class="ps-btn ps-btn-main" type="button" data-ps-action="sp-donate">Поддержать</button>' : '';
        const invite = (server.canInvite || canManage) ? '<button class="ps-btn" type="button" data-ps-action="sp-invite">Пригласить</button>' : '';
        const actions = [donate, canManage ? '<button class="ps-btn ps-btn-main" type="button" data-ps-action="sp-edit">Редактировать</button>' : '', invite].filter(Boolean).join('');
        const hero = `<div class="ps-cover">
                <button class="ps-close" type="button" data-ps-action="close" title="Закрыть" aria-label="Закрыть профиль">×</button>
            </div>
            <div class="ps-hero">
                <div class="ps-ava">${this.renderServerAvatarHTML(server, 'avatar-img')}</div>
                <div class="ps-name">${this.esc(server.name || 'Без названия')}</div>
                ${handle && link ? `<button class="ps-login" type="button" data-ps-action="sp-copy-link" title="Скопировать ссылку">${state.copied ? 'Ссылка скопирована' : this.esc(handle)}</button>` : (handle ? `<div class="ps-login">${this.esc(handle)}</div>` : '')}
                <div class="ps-status">${this.esc(this.spaceSummary(server))}</div>
                ${actions ? `<div class="ps-hero-actions">${actions}</div>` : ''}
            </div>`;
        const about = String(server.description || '').trim();
        const cards = [];
        if (about) cards.push(`<section class="ps-card"><h3 class="ps-title">${isChannel ? 'О канале' : 'О группе'}</h3><p class="ps-bio">${this.esc(about)}</p></section>`);
        const members = Array.isArray(state.members) ? state.members : [];
        if (isChannel) {
            // Администраторы канала анонимны: подписчику имена не показываем, управляющему — только число
            // и вход в настройки, где их назначают.
            const staff = members.filter(m => ['owner', 'admin'].includes(this.normalizeMemberRole(m.role)));
            if (canManage && staff.length) {
                cards.push(`<section class="ps-card"><h3 class="ps-title">Администраторы</h3><p class="ps-bio">${staff.length} ${this.ruPlural(staff.length, 'администратор', 'администратора', 'администраторов')}. Подписчики их не видят: посты выходят от имени канала.</p><button class="ps-link-btn" type="button" data-ps-action="sp-members">Назначить администраторов</button></section>`);
            }
        } else {
            // В группе не больше 25 участников — показываем всех.
            if (members.length) {
                const rows = members.map(m => {
                    const name = String(m.username || m.name || '').trim();
                    return `<button class="ps-row ps-row-link" type="button" data-ps-action="sp-member" data-ps-name="${this.esc(name)}">
                    <span class="ps-member-ava">${this.renderAvatarHTML(name, 'avatar-img', name)}</span>
                    <span class="ps-row-body"><span class="ps-value">${this.esc(this.messageSenderLabel(name))}</span><span class="ps-hint">${this.esc(this.roleLabel(m.role))}</span></span>
                </button>`;
                }).join('');
                const more = canManage ? '<button class="ps-link-btn" type="button" data-ps-action="sp-members">Управлять участниками</button>' : '';
                cards.push(`<section class="ps-card"><h3 class="ps-title">Участники</h3>${rows}${more}</section>`);
            }
        }
        return `<div class="ps-scroll">${hero}<div class="ps-content">${cards.join('')}</div></div>`;
    }

    handleSpaceProfileAction(action, el = null) {
        const state = this.profileSideState();
        const server = (this.S.servers || []).find(s => s.id === state.spaceId);
        if (!server) return;
        if (action === 'sp-donate') this.openTreasuryModal(server.id);
        else if (action === 'sp-invite') void this.inviteToServer(server.id);
        else if (action === 'sp-member') void this.openProfile(el?.getAttribute('data-ps-name'));
        else if (action === 'sp-edit') this.openSpaceAdmin(server.id, 'main');
        else if (action === 'sp-members') this.openSpaceAdmin(server.id, server.space.kind === 'channel' ? 'admins' : 'members');
        else if (action === 'sp-copy-link' && server.joinLink) {
            Promise.resolve(navigator.clipboard?.writeText(server.joinLink)).then(() => {
                this.setProfileSideState({ copied: true });
                setTimeout(() => { if (this.profileSideState().copied) this.setProfileSideState({ copied: false }); }, 1400);
            }).catch(() => {});
        }
    }

    // ---- Markdown в постах канала (включён в ленте постов — spacePostFeedServer) ----

    /**
     * Подмножество Markdown для поста: **жирный**, *курсив*, ~~зачёркнутый~~, `код`, блок ```код```,
     * [текст](https://адрес), «> цитата», «# заголовок», «- пункт». Весь текст сначала экранируется,
     * разметка строится поверх — HTML из поста попасть в страницу не может; ссылки только http(s).
     */
    renderPostMarkdown(text) {
        const keep = [];
        const hold = (html) => `\u0000${keep.push(html) - 1}\u0000`;
        let src = String(text ?? '');
        // Блоки кода и строчный код — до всего остального: внутри них разметка не работает.
        src = src.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_, code) => hold(`<pre class="md-pre"><code>${this.esc(code.replace(/\n$/, ''))}</code></pre>`));
        src = src.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code class="md-code">${this.esc(code)}</code>`));
        // Ссылки [текст](адрес): адрес — только http(s).
        src = src.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, label, url) =>
            hold(`<a href="${this.esc(url)}" target="_blank" rel="noopener noreferrer">${this.esc(label)}</a>`));
        src = this.esc(src);
        // Голые адреса.
        src = src.replace(/https?:\/\/[^\s<>()"\u0000]+/gi, (match) => {
            const raw = match.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
            return hold(`<a href="${this.esc(raw)}" target="_blank" rel="noopener noreferrer">${match}</a>`);
        });
        const inline = (line) => line
            .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '<strong>$1</strong>')
            .replace(/~~(?=\S)([^\n]*?\S)~~/g, '<s>$1</s>')
            .replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=$|[\s).,!?:;])/g, '$1<em>$2</em>')
            .replace(/(^|[\s(])_(?=\S)([^_\n]*?\S)_(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');
        // Блоки по строкам: цитата, заголовок, список — остальное склеивается через <br>.
        const out = [];
        let quote = [];
        let list = [];
        const flush = () => {
            if (quote.length) out.push(`<blockquote class="md-quote">${quote.join('<br>')}</blockquote>`);
            if (list.length) out.push(`<ul class="md-list">${list.map(item => `<li>${item}</li>`).join('')}</ul>`);
            quote = [];
            list = [];
        };
        let prevText = false;
        for (const line of src.split('\n')) {
            let m;
            if ((m = line.match(/^&gt;\s?(.*)$/))) {
                if (list.length) flush();
                quote.push(inline(m[1]));
                prevText = false;
            } else if ((m = line.match(/^[-*•]\s+(.*)$/))) {
                if (quote.length) flush();
                list.push(inline(m[1]));
                prevText = false;
            } else if ((m = line.match(/^#{1,3}\s+(.*)$/))) {
                flush();
                out.push(`<strong class="md-h">${inline(m[1])}</strong>`);
                prevText = false;
            } else {
                flush();
                if (prevText) out.push('<br>');
                out.push(inline(line));
                prevText = true;
            }
        }
        flush();
        return out.join('').replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)] ?? '');
    }

    // ---- Комментарии под постом (как в Telegram) ----
    // Комментарий — обычное сообщение в канале «Комментарии» с цитатой-ответом на пост
    // (reply.id = id поста): сервер связи не знает, группирует клиент. Под постом —
    // кнопка «N комментариев»; она открывает ветку: тот же канал, но только ответы на этот пост,
    // а поле ввода сразу отвечает на пост.

    /** Канал-пост и канал-комментарии открытого канала, либо null. */
    spaceThreadInfo() {
        const server = this.currentServer();
        const space = server?.space;
        if (!space || space.kind !== 'channel' || !space.commentChannelId) return null;
        return { server, space };
    }

    /** Комментарии канала, сгруппированные по посту. Строится один раз на список, а не на каждый пост. */
    spaceCommentIndex(server) {
        const list = this.S.serverChats?.[`${server.id}:${server.space.commentChannelId}`] || [];
        const memo = this._spaceCommentMemo;
        if (memo && memo.list === list && memo.size === list.length && memo.last === list[list.length - 1]) return memo.map;
        // Ответ на комментарий относится к посту, под которым тот комментарий: поднимаем цепочку
        // ответов до поста (посты — не в этом списке, поэтому цепочка на нём и останавливается).
        // Новые комментарии несут пост прямо в цитате (`root`): удалят промежуточный комментарий —
        // ответы на него останутся в ветке.
        const parentOf = new Map();
        for (const msg of list) {
            const quote = this.normalizeReplyQuote(msg.reply);
            const parent = quote?.root || quote?.id;
            if (!parent) continue;
            if (msg.id) parentOf.set(msg.id, parent);
            // Ответили на комментарий, пока он ещё отправлялся: в цитате его временный id.
            if (msg.clientId && msg.clientId !== parent) parentOf.set(msg.clientId, parent);
        }
        const rootOf = (id) => {
            let cur = id;
            for (let i = 0; i < 32 && parentOf.has(cur); i += 1) cur = parentOf.get(cur);
            return cur;
        };
        const map = new Map();
        for (const msg of list) {
            const quote = this.normalizeReplyQuote(msg.reply);
            const id = rootOf(quote?.root || quote?.id);
            if (!id) continue;
            if (!map.has(id)) map.set(id, []);
            map.get(id).push(msg);
        }
        this._spaceCommentMemo = { list, size: list.length, last: list[list.length - 1], map, rootOf };
        return map;
    }

    /** Группа или канал, чей канал комментариев лежит под ключом `<сервер>:<канал>`; иначе null. */
    spaceByCommentKey(key) {
        const id = String(key || '');
        return (this.S.servers || []).find(s => s?.space?.commentChannelId && `${s.id}:${s.space.commentChannelId}` === id) || null;
    }

    /** Пост, под которым стоит комментарий (в том числе ответ на другой комментарий). */
    spaceCommentPostId(server, msg) {
        const quote = this.normalizeReplyQuote(msg?.reply);
        if (!server || !quote) return '';
        if (quote.root) return quote.root;
        this.spaceCommentIndex(server);
        return this._spaceCommentMemo?.rootOf(quote.id) || quote.id;
    }

    /**
     * Сообщение канала перед глазами. Комментарии всех постов лежат в одном канале, поэтому открытой
     * ветки мало: ответ под другим постом человек не видит, и раньше он молча считался прочитанным.
     */
    isServerMessageAttended(key, msg) {
        if (!this.isServerChatAttended(key)) return false;
        const server = this.spaceByCommentKey(key);
        return !server || !!this.activeSpaceDiscussion() || this.S.spaceThread?.postId === this.spaceCommentPostId(server, msg);
    }

    /** Непрочитанные ответы на мои комментарии по всем постам — столько и должен показывать счётчик. */
    spaceRepliesUnread(server) {
        const key = `${server.id}:${server.space.commentChannelId}`;
        const channelMark = this.readMarkFor(key);
        const me = this.myName();
        return (this.S.serverChats?.[key] || []).filter(msg => {
            if (this.spaceSameUser(msg.sender, me)) return false;
            if (!this.spaceSameUser(this.normalizeReplyQuote(msg.reply)?.sender, me)) return false;
            const at = this.messageTimestampValue(msg.timestamp);
            return at > channelMark && at > this.readMarkFor(this.spaceCommentReadKey(server, this.spaceCommentPostId(server, msg)));
        }).length;
    }

    /**
     * Переписка открыта — снять её счётчик. У комментариев остаётся то, что под другими постами:
     * открытая ветка читает только себя. Зовётся после отметки «прочитано». true — счётчик изменился.
     */
    clearChannelUnread(key) {
        this.S.channelUnread = this.S.channelUnread || {};
        const current = Number(this.S.channelUnread[key] || 0);
        const server = this.spaceByCommentKey(key);
        const next = server ? Math.min(current, this.spaceRepliesUnread(server)) : 0;
        this.S.channelUnread[key] = next;
        return next !== current;
    }

    /** Ключ того, что нарисовано в ленте: у ветки комментариев он свой, а не общий на все посты. */
    messageViewKey() {
        if (this.S.navMode !== 'servers') return String(this.S.current || '').trim();
        const key = this.currentServerChatKey();
        if (this.activeSpaceDiscussion?.()) return `${key}#all`;
        const thread = this.activeSpaceThread?.();
        return thread ? `${key}#${thread.postId}` : key;
    }

    /**
     * Сообщения этого ключа видны в открытой ленте, хотя выбран другой канал: под постом меняется
     * счётчик комментариев, а в обсуждении стоят сами посты.
     */
    spaceFeedShowsCommentsOf(key) {
        if (this.spaceDiscussionShowsPosts(key)) return true;
        const server = this.spacePostFeedServer();
        return !!server?.space.commentChannelId && key === `${server.id}:${server.space.commentChannelId}`;
    }

    spaceDiscussionShowsPosts(key) {
        const state = this.activeSpaceDiscussion?.();
        const space = state && this.currentServer()?.space;
        return !!space && key === `${state.serverId}:${space.postChannelId}`;
    }

    /** Лента ветки, как в Telegram: сам пост, под ним комментарии. */
    spaceThreadMessages(thread) {
        const server = this.currentServer();
        const post = this.findMessageById(thread.postId)?.msg || thread.post;
        const comments = this.spaceCommentsOf(server, thread.postId);
        return post ? [post, ...comments] : comments;
    }

    /** Канал, от чьего имени стоит сообщение: пост в ленте или пост над комментариями. Иначе null. */
    messageSpaceChannel(msg) {
        const feed = this.spacePostFeedServer();
        if (feed) return feed;
        if (msg && this.activeSpaceDiscussion?.()) {
            const server = this.currentServer();
            return String(msg.channelId || '') === server.space.postChannelId ? server : null;
        }
        if (!this.S.spaceThread || !msg) return null;
        const thread = this.activeSpaceThread();
        return thread && String(msg.id || '') === thread.postId ? this.currentServer() : null;
    }

    /** Пустая лента группы, канала или ветки: [заголовок, подсказка]. */
    spaceEmptyText(server) {
        if (this.activeSpaceThread()) return ['Комментариев пока нет', 'Напишите первый'];
        if (this.activeSpaceDiscussion()) return ['Пока тихо', 'Напишите первым'];
        if (server.space.kind === 'group') return ['Сообщений пока нет', 'Вы можете быть первым'];
        return ['Постов пока нет', server.canManage ? 'Опубликуйте первый' : 'Здесь появятся посты канала'];
    }

    /** Подзаголовок шапки, как в Telegram: «12 подписчиков · описание». Плашка рядом с названием его обрезала. */
    spaceHeaderSub(server) {
        const members = Number(server.memberCount || 0);
        const words = server.space.kind === 'channel' ? ['подписчик', 'подписчика', 'подписчиков'] : ['участник', 'участника', 'участников'];
        return [members > 0 ? `${members} ${this.ruPlural(members, ...words)}` : '', String(server.description || '').trim()]
            .filter(Boolean).join(' · ');
    }

    /** Подпись под постом, пока комментариев нет. */
    spaceThreadEmptyHTML() {
        return this.spaceThreadSepHTML('Комментариев пока нет');
    }

    /** Плашка между постом и комментариями. */
    spaceThreadSepHTML(label) {
        return `<div class="date-sep space-thread-sep"><span>${this.esc(label)}</span></div>`;
    }

    /** Заголовок ветки — число комментариев, как в Telegram. */
    spaceThreadTitle() {
        const thread = this.activeSpaceThread();
        if (!thread) return '';
        const count = this.spaceCommentsOf(this.currentServer(), thread.postId).length;
        return count ? `${count} ${this.ruPlural(count, 'комментарий', 'комментария', 'комментариев')}` : 'Комментарии';
    }

    /**
     * Уведомление о сообщении группы или канала: заголовок — их название, а не «dev1 в канале».
     * Пост выходит от имени канала, поэтому автор только у групп и комментариев. null — обычный сервер.
     */
    spaceNotification(serverId, channelId, sender, text, attachmentCount = 0) {
        const server = (this.S.servers || []).find(s => s.id === serverId && s.space);
        if (!server) return null;
        const isPost = server.space.kind === 'channel' && channelId === server.space.postChannelId;
        const body = this.notificationBodyFor(isPost ? this.plainPostText(text) : text, attachmentCount);
        return {
            title: String(server.name || '').trim() || this.spaceKindLabel(server.space),
            text: isPost ? body : `${this.messageSenderLabel(sender)}: ${body}`,
        };
    }

    /** Пост одной строкой, без разметки: «# Релиз **важно**» → «Релиз важно». */
    plainPostText(text) {
        return String(text || '')
            .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
            .replace(/^[#>\-*•]+\s*/gm, '')
            .replace(/(\*\*|~~|`|(?<![\w])[*_]|[*_](?![\w]))/g, '');
    }

    /**
     * Оболочки держат окно последних сообщений, а счётчик «N комментариев» и ветка считаются по
     * всему каналу: под старыми постами комментариев не хватало. Догружаем историю, пока канал открыт.
     */
    async fillSpaceComments(server) {
        if (!this.nativeSupports('olderHistory') || !server?.space?.commentChannelId) return;
        const channelId = server.space.commentChannelId;
        const key = `${server.id}:${channelId}`;
        this._spaceFillKeys = this._spaceFillKeys || new Set();
        if (this._spaceFillKeys.has(key)) return;
        this._spaceFillKeys.add(key);
        const target = { id: `channel:${key}`, fields: { serverId: server.id, channelId } };
        const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
        const open = () => this.S.navMode === 'servers' && this.S.activeServer === server.id;
        try {
            for (let i = 0; i < 20 && this.isServerHistoryPending(key); i += 1) await wait(250);
            for (let page = 0; page < 10 && open() && (this.S.serverChats?.[key] || []).length; page += 1) {
                if (this._olderHistory?.get(target.id)?.exhausted) break;
                this.requestOlderHistory(target);
                for (let i = 0; i < 100 && this._olderHistory?.get(target.id)?.loading; i += 1) await wait(100);
            }
        } finally {
            this._spaceFillKeys.delete(key);
        }
        if (open()) this.scheduleRenderMessages();
    }

    spaceCommentsOf(server, postId) {
        const id = String(postId || '').trim();
        return id ? (this.spaceCommentIndex(server).get(id) || []) : [];
    }

    /**
     * Строка комментариев внутри пузыря поста, как в Telegram: аватарки комментаторов,
     * «N комментариев», стрелка. Пустая вне ленты постов канала с комментариями.
     */
    spaceCommentsFooter(msg) {
        // Подвал «N комментариев» — у постов ленты и обсуждения; в ветке пост уже стоит над ними.
        const server = this.spacePostFeedServer() || (this.activeSpaceDiscussion() ? this.messageSpaceChannel(msg) : null);
        const postId = String(msg?.id || '').trim();
        // Пост ещё отправляется — его id временный, и комментарий к нему потерялся бы.
        if (!server?.space.commentChannelId || !postId || msg.status === 'sending' || msg.status === 'error') return '';
        const comments = this.spaceCommentsOf(server, postId);
        const count = comments.length;
        const senders = [...new Set(comments.map(c => String(c.sender || '').trim()).filter(Boolean))].slice(-3);
        const faces = senders.map(name => `<span class="space-comments-ava">${this.renderAvatarHTML(name, 'avatar-img', name)}</span>`).join('');
        const label = count > 0
            ? `${count} ${this.ruPlural(count, 'комментарий', 'комментария', 'комментариев')}`
            : 'Оставить комментарий';
        // Точка — есть непрочитанные чужие комментарии под этим постом (отметка на этом устройстве).
        const dot = this.spaceCommentsUnread(server, postId) > 0
            ? '<span class="space-comments-dot" role="img" aria-label="Есть непрочитанные комментарии"></span>'
            : '';
        return `<span class="space-comments" role="button" tabindex="0" data-space-comments="${this.esc(postId)}">${dot}<span class="space-comments-faces">${faces}</span><span class="space-comments-label">${this.esc(label)}</span><span class="space-comments-arrow" aria-hidden="true">›</span></span>`;
    }

    /** Ключ отметки «прочитано» для комментариев одного поста (тот же реестр, что у переписок). */
    spaceCommentReadKey(server, postId) {
        return `${server.id}:${server.space.commentChannelId}#${postId}`;
    }

    /** Чужие комментарии под постом новее отметки «прочитано». Свои и «отправляется» не считаем. */
    spaceCommentsUnread(server, postId) {
        const mark = this.readMarkFor(this.spaceCommentReadKey(server, postId));
        const me = this.myName();
        return this.spaceCommentsOf(server, postId)
            .filter(msg => msg.status !== 'sending' && !this.spaceSameUser(msg.sender, me)
                && this.messageTimestampValue(msg.timestamp) > mark)
            .length;
    }

    /** Все комментарии поста прочитаны — отметка до самого нового из них (часы устройства не верим). */
    markSpaceCommentsRead(server, postId) {
        const limit = Date.now() + 60 * 1000;
        let newest = 0;
        for (const msg of this.spaceCommentsOf(server, postId)) {
            if (msg.status === 'sending' || msg.status === 'error') continue;
            const at = this.messageTimestampValue(msg.timestamp);
            if (at > 0 && at <= limit && at > newest) newest = at;
        }
        this.advanceReadMark(this.spaceCommentReadKey(server, postId), newest);
    }

    /** Ветка открыта и на экране — её новые комментарии сразу прочитаны. */
    markSpaceThreadRead(key) {
        const thread = this.activeSpaceThread?.();
        const info = this.spaceThreadInfo();
        if (!thread || !info || key !== `${thread.serverId}:${info.space.commentChannelId}`) return;
        this.markSpaceCommentsRead(info.server, thread.postId);
    }

    spaceSameUser(a, b) {
        const x = String(a || '').trim().toLowerCase();
        return !!x && x === String(b || '').trim().toLowerCase();
    }

    /**
     * Кому адресовать уведомление о комментарии: автору комментария, на который ответили.
     * Ответ на пост (в quote «@channel») и ответ самому себе — никому. Уходит в поле `notify_user`
     * загрузки; сервер шлёт пуш только этому логину (server/src/messages.rs).
     */
    spaceCommentReplyTarget(serverId, channelId, reply) {
        const server = (this.S.servers || []).find(s => s.id === serverId);
        if (!server?.space || server.space.commentChannelId !== channelId) return '';
        const who = String(this.normalizeReplyQuote(reply)?.sender || '').trim();
        if (!who || who === '@channel' || this.spaceSameUser(who, this.myName())) return '';
        return who;
    }

    /** Комментарий канала уведомляет меня, только если ответили на мой комментарий (как и пуш). */
    spaceCommentSilenced(serverId, channelId, reply) {
        const server = (this.S.servers || []).find(s => s.id === serverId);
        if (!server?.space || server.space.commentChannelId !== channelId) return false;
        const who = String(this.normalizeReplyQuote(reply)?.sender || '').trim();
        return !this.spaceSameUser(who, this.myName());
    }

    openSpaceThread(postId) {
        const info = this.spaceThreadInfo();
        const found = info ? this.findMessageById(postId) : null;
        const quote = found ? this.buildReplyQuote(found.msg) : null;
        if (!quote) return;
        // Как в Telegram: ветка открывается с поста. С непрочитанными — внизу, у них.
        const fromStart = !this.spaceCommentsUnread(info.server, quote.id);
        this.slideSpaceMessages('forward', () => {
            // `post` — снимок на случай, если лента постов уедет из памяти, пока ветка открыта.
            // Пришли из обсуждения — черновик ответа оттуда здесь не нужен.
            if (this.S.spaceDiscussion) this.cancelComposerContext();
            this.S.spaceDiscussion = null;
            this.S.spaceThread = { serverId: info.server.id, postId: quote.id, quote, post: found.msg };
            this.setActiveChannel(info.space.commentChannelId);
            this.requestMessagesScroll(fromStart ? 'top' : 'bottom');
            this.markSpaceCommentsRead(info.server, quote.id);
            this.armSpaceThreadReply();
            this.scheduleRenderMessages();
            // Из обсуждения канал уже выбран — плейсхолдер поля и кнопка шапки сами не обновятся.
            this.renderServerToolbar();
            this.updateSendButtonState();
        });
        const key = `${info.server.id}:${info.space.commentChannelId}`;
        if (!Number(this.S.channelUnread?.[key] || 0)) this.clearConversationNotifications?.(key);
        void this.fillSpaceComments(info.server);
    }

    /**
     * Уведомление о комментарии ведёт в ветку поста, на который он ответил. Канал комментариев без
     * выбранного поста редиректится в ленту постов. Уведомляет только ответ на комментарий, поэтому пост
     * ищется по всей цепочке, а не по прямой цитате. На холодном старте история ещё в пути — ждём её,
     * пока человек не ушёл из канала.
     */
    async openSpaceCommentFromNotification(server, messageId) {
        this.openSpace(server.id);
        const key = `${server.id}:${server.space.commentChannelId}`;
        for (let attempt = 0; attempt < 32; attempt += 1) {
            const comment = messageId ? (this.S.serverChats?.[key] || []).find(msg => msg.id === messageId) : null;
            const postId = comment ? this.spaceCommentPostId(server, comment) : '';
            const found = postId ? this.findMessageById(postId) : null;
            if (found && found.serverKey === `${server.id}:${server.space.postChannelId}`) {
                this.openSpaceThread(postId);
                return;
            }
            // Ответили на сообщение обсуждения, не привязанное к посту, — ветки у него нет.
            if (found && found.serverKey === key) {
                this.openSpaceDiscussion();
                setTimeout(() => { if (this.activeSpaceDiscussion()) this.scrollToMessage(messageId); }, 450);
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 250));
            if (this.S.activeServer !== server.id || this.S.activeChannel !== server.space.postChannelId) return;
        }
    }

    closeSpaceThread() {
        const info = this.spaceThreadInfo();
        this.slideSpaceMessages('back', () => {
            this.S.spaceThread = null;
            this.S.spaceDiscussion = null;
            if (info) this.setActiveChannel(info.space.postChannelId);
        });
    }

    /**
     * Переход между лентой постов и комментариями: комментарии стоят справа от основного экрана и
     * заезжают на него, посты уезжают влево; назад — наоборот. Прежняя лента остаётся «призраком»
     * (клон #msgs) на время анимации: настоящий элемент уже показывает новый канал.
     * Плавность: перерисовка ленты и прокрутка вниз происходят ДО старта (пока новая лента спрятана
     * за краем), а сама анимация — только transform/opacity на отдельных слоях, без пересчёта вёрстки.
     */
    slideSpaceMessages(direction, change) {
        const msgs = document.getElementById('msgs');
        const parent = msgs?.parentElement;
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        if (!msgs || !parent || reduced || typeof msgs.animate !== 'function' || this._spaceSliding) {
            change();
            return;
        }
        this._spaceSliding = true;
        const fwd = direction === 'forward';
        const ghost = msgs.cloneNode(true);
        ghost.removeAttribute('id');
        ghost.setAttribute('aria-hidden', 'true');
        Object.assign(ghost.style, {
            position: 'absolute', left: `${msgs.offsetLeft}px`, top: `${msgs.offsetTop}px`,
            width: `${msgs.offsetWidth}px`, height: `${msgs.offsetHeight}px`, pointerEvents: 'none', margin: '0',
            willChange: 'transform, opacity',
        });
        const prev = { position: parent.style.position, overflow: parent.style.overflow };
        if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
        parent.style.overflow = 'clip';
        parent.appendChild(ghost);
        ghost.scrollTop = msgs.scrollTop;
        // Новая лента — за краем, пока перерисовывается: ни вспышки, ни прыжка прокрутки посреди движения.
        const offscreen = `translateX(${fwd ? '100%' : '-100%'})`;
        msgs.style.transform = offscreen;
        msgs.style.willChange = 'transform';
        change();
        const finish = () => {
            if (!this._spaceSliding) return;
            this._spaceSliding = false;
            ghost.remove();
            msgs.style.transform = '';
            msgs.style.willChange = '';
            parent.style.position = prev.position;
            parent.style.overflow = prev.overflow;
        };
        const start = () => {
            const timing = { duration: 380, easing: 'cubic-bezier(.32,.72,0,1)', fill: 'both' };
            const incoming = msgs.animate([{ transform: offscreen }, { transform: 'translateX(0)' }], timing);
            ghost.animate([
                { transform: 'translateX(0)', opacity: 1 },
                { transform: `translateX(${fwd ? '-100%' : '100%'})`, opacity: .55 },
            ], timing);
            incoming.onfinish = finish;
            incoming.oncancel = finish;
        };
        // Два кадра на перерисовку; в скрытом окне rAF стоит — тогда по таймеру.
        let started = false;
        const go = () => { if (!started) { started = true; start(); } };
        requestAnimationFrame(() => requestAnimationFrame(go));
        setTimeout(go, 200);
    }

    /** Отправил комментарий с начала ветки — лента доезжает до него. */
    followSpaceThreadEnd() {
        if (!this.activeSpaceThread()) return;
        const box = document.getElementById('msgs');
        if (!box) return;
        this.markProgrammaticScroll?.();
        box.scrollTop = box.scrollHeight;
        this.pinToBottomAfterLayout?.(box);
        this.scheduleRenderMessages();
    }

    /** Поле ввода в ветке всегда отвечает на пост — и после отправки. */
    armSpaceThreadReply() {
        // Только ветка на экране: S.spaceThread переживает уход в личку, и после каждой отправки
        // там снова ставился ответ на пост канала.
        const thread = this.activeSpaceThread();
        if (!thread || this.S.editDraft) return;
        this.S.replyDraft = thread.quote;
        this.renderComposerContext();
    }

    /**
     * Цитата для отправки из ветки: без неё комментарий не попал бы ни под один пост. Ответ на
     * комментарий несёт и сам пост (`root`), и постоянный id, если тот к этому времени отправился.
     * Вне ветки — null.
     */
    spaceThreadReplyQuote(draft) {
        const thread = this.activeSpaceThread();
        if (!thread) return this.spaceDiscussionReplyQuote(draft);
        if (!draft || draft.id === thread.postId) return thread.quote;
        const liveId = String(this.findMessageById(draft.id)?.msg.id || '').trim();
        return { ...draft, id: liveId || draft.id, root: thread.postId };
    }

    /** Ответ на комментарий из обсуждения тоже несёт свой пост (`root`), как из ветки. Иначе null. */
    spaceDiscussionReplyQuote(draft) {
        if (!draft || !this.activeSpaceDiscussion()) return null;
        const server = this.currentServer();
        const target = this.findMessageById(draft.id)?.msg;
        if (!target || String(target.channelId || '') !== server.space.commentChannelId) return null;
        const root = this.spaceCommentPostId(server, target);
        const posts = this.S.serverChats?.[`${server.id}:${server.space.postChannelId}`] || [];
        if (!root || !posts.some(post => post.id === root)) return null;
        return { ...draft, id: String(target.id || draft.id), root };
    }

    composerSpacePlaceholder() {
        const space = this.currentServer()?.space;
        if (!space) return '';
        if (this.activeSpaceThread()) return 'Комментарий...';
        if (this.activeSpaceDiscussion()) return 'Сообщение...';
        return space.kind === 'channel' ? 'Новый пост...' : '';
    }

    /** Ветка открыта сейчас: комментарии именно этого поста. */
    activeSpaceThread() {
        const thread = this.S.spaceThread;
        const info = this.spaceThreadInfo();
        // navMode: в личке activeServer и activeChannel остаются от канала — цитата поста уезжала в личные сообщения.
        if (this.S.navMode !== 'servers' || !thread || !info || thread.serverId !== info.server.id || this.S.activeChannel !== info.space.commentChannelId) return null;
        return thread;
    }

    /** Группы и каналы пользователя. */
    spaceServers() {
        return (this.S.servers || []).filter(server => server && server.space);
    }

    /** Кнопка «Обсуждение» в шапке: есть только у канала с комментариями, нажата — пока обсуждение открыто. */
    syncSpaceDiscussionButton() {
        const btn = document.getElementById('spaceDiscussionBtn');
        if (!btn) return;
        const info = this.S.navMode === 'servers' ? this.spaceThreadInfo() : null;
        const state = info ? this.activeSpaceDiscussion() : null;
        const onSpace = !!info && [info.space.postChannelId, info.space.commentChannelId].includes(this.S.activeChannel);
        btn.hidden = !onSpace;
        if (!onSpace) return;
        const label = !state ? 'Обсуждение' : (state.from ? 'К комментариям поста' : 'К постам');
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.setAttribute('aria-pressed', String(!!state));
    }

    spaceKindLabel(space) {
        return space?.kind === 'channel' ? 'Канал' : 'Группа';
    }

    /** «Канал · 12 подписчиков» / «Группа · 3 участника». */
    spaceSummary(server) {
        const space = server.space || {};
        const n = Math.max(0, Number(server.memberCount) || 0);
        if (space.maxMembers) return `${this.spaceKindLabel(space)} · ${n} из ${space.maxMembers}`;
        const word = space.kind === 'channel'
            ? this.ruPlural(n, 'подписчик', 'подписчика', 'подписчиков')
            : this.ruPlural(n, 'участник', 'участника', 'участников');
        return `${this.spaceKindLabel(space)} · ${n} ${word}`;
    }

    /** Непрочитанное по всем текстовым каналам группы или канала. */
    spaceUnread(server) {
        return (server.channels || []).reduce((sum, ch) => (
            this.normalizeChannelKind(ch.kind) === 'voice'
                ? sum
                : sum + Number(this.S.channelUnread?.[`${server.id}:${ch.id}`] || 0)
        ), 0);
    }

    /** Последнее сообщение группы или канала: свежее среди текстовых каналов (посты — первыми). */
    spaceLastMessage(server) {
        let best = null;
        for (const ch of server.channels || []) {
            // В строке канала — последний пост, а не последний комментарий.
            if (server.space?.kind === 'channel' && ch.id === server.space.commentChannelId) continue;
            const list = this.S.serverChats?.[`${server.id}:${ch.id}`];
            const last = Array.isArray(list) ? list[list.length - 1] : null;
            if (!last) continue;
            if (!best || this.messageTimestampValue(last.timestamp) > this.messageTimestampValue(best.timestamp)) best = last;
        }
        return best;
    }

    /** Превью под названием: «Вы: текст» / «имя: текст» в группе, просто текст в канале. */
    spacePreview(server) {
        const last = this.spaceLastMessage(server);
        if (!last) {
            // Историю подтягиваем один раз на сервер, чтобы в списке было, что показать.
            this._spacePreviewAsked = this._spacePreviewAsked || new Set();
            const post = server.space?.postChannelId;
            if (post && !this._spacePreviewAsked.has(server.id)) {
                this._spacePreviewAsked.add(server.id);
                Promise.resolve(this.loadServerMessages(server.id, post, { silent: true }))
                    .then(() => { if (this.uiNavMode() !== 'servers') this.renderContacts(); })
                    .catch(() => {});
            }
            return this.spaceSummary(server);
        }
        const summary = this.messageSummary(last);
        // Пост выходит от имени канала — без «Вы:» и без разметки.
        if (server.space.kind === 'channel') return this.plainPostText(summary);
        const who = this.spaceSameUser(last.sender, this.myName()) ? 'Вы' : this.messageSenderLabel(last.sender);
        return who ? `${who}: ${summary}` : summary;
    }

    /** Заглушены и посты (чат), и комментарии: выключатель у группы и канала один. */
    isSpaceMuted(server) {
        return this.isChannelMuted(server?.id, server?.space?.postChannelId);
    }

    toggleMuteSpace(serverId) {
        const server = this.spaceServers().find(s => s.id === serverId);
        if (!server) return;
        const mute = !this.isSpaceMuted(server);
        this.S.mutedChats = this.S.mutedChats || {};
        for (const channelId of [server.space.postChannelId, server.space.commentChannelId].filter(Boolean)) {
            if (mute) this.S.mutedChats[`${server.id}:${channelId}`] = true;
            else delete this.S.mutedChats[`${server.id}:${channelId}`];
        }
        this.saveStoredMutedChats();
        this.renderContacts();
    }

    /** Ключ закрепления: логином он быть не может — в логине нет двоеточия. */
    spacePinKey(serverId) {
        return `space:${serverId}`;
    }

    /**
     * Строки групп и каналов для списка чатов; `query` — тот же поиск, что у диалогов. Порядок у них
     * с диалогами общий (renderContacts): закреплённые, затем по последнему сообщению.
     */
    spaceRowItems(query = '') {
        const activeId = this.inSpaceView() ? this.S.activeServer : '';
        const q = String(query || '').trim().toLowerCase();
        const pins = this.pinnedChats();
        return this.spaceServers()
            .filter(server => !q || String(server.name || '').toLowerCase().includes(q)
                || String(server.space.handle || '').includes(q.replace(/^@/, '')))
            .map(server => {
                const unread = this.spaceUnread(server);
                const last = this.spaceLastMessage(server);
                const pinnedAt = pins[this.spacePinKey(server.id)] || 0;
                const name = String(server.name || '') || 'Без названия';
                const isChannel = server.space.kind === 'channel';
                const time = last ? this.chatRowTimeLabel(last.timestamp) : '';
                const html = () => `<div class="contact space-row${server.id === activeId ? ' active' : ''}${unread > 0 ? ' has-unread' : ''}${pinnedAt ? ' is-pinned' : ''}" data-space-id="${this.esc(server.id)}" data-space-kind="${this.esc(server.space.kind)}">
                    <div class="ava">${this.renderServerAvatarHTML(server, 'avatar-img')}</div>
                    <div class="contact-info">
                        <div class="contact-name"><span class="space-kind-glyph" aria-hidden="true">${this.uiIcon(isChannel ? 'megaphone' : 'users')}</span>${this.esc(name)}${pinnedAt ? this.contactPinBadgeHTML() : ''}</div>
                        <div class="contact-prev">${this.esc(this.spacePreview(server))}</div>
                    </div>
                    <div class="contact-actions">
                        ${time ? `<span class="contact-time">${this.esc(time)}</span>` : ''}
                        ${unread > 0 ? `<div class="badge">${unread > 99 ? '99+' : unread}</div>` : ''}
                        ${this.isSpaceMuted(server) ? this.contactMuteIndicatorHTML() : ''}
                        <button class="contact-more" type="button" data-space-more="${this.esc(server.id)}" title="Действия" aria-label="${this.esc(`Действия: ${name}`)}" aria-haspopup="menu">${this.uiIcon('more')}</button>
                    </div>
                </div>`;
                return {
                    name,
                    pinnedAt,
                    // Ещё без сообщений — по времени создания: новая группа не должна теряться внизу.
                    lastMessageAt: this.messageTimestampValue(last?.timestamp) || this.messageTimestampValue(server.createdAt || server.created_at) || 0,
                    html,
                };
            });
    }

    /**
     * Открытой группы или канала больше нет в списке: удалили, вышли или исключили. Возвращаемся в
     * «Чаты» — раньше человека выбрасывало в первый попавшийся сервер на вкладке «Сервера».
     */
    leaveLostSpace(server) {
        this.S.spaceThread = null;
        this.S.spaceDiscussion = null;
        this.setNavMode('dm');
        if (this.isMobileLayout()) this.openChatView({ showList: true });
        if (this._leavingSpaceId === server.id) return;
        this.showToast?.({
            title: String(server.name || this.spaceKindLabel(server.space)),
            text: server.space.kind === 'channel' ? 'Канал больше недоступен' : 'Группа больше недоступна',
            tone: 'warn',
        });
    }

    /** Список серверов перечитан: закрыть окна пропавших групп и убрать счётчики пропавших серверов. */
    dropLostServers() {
        const known = new Set((this.S.servers || []).map(s => s.id));
        for (const key of Object.keys(this.S.channelUnread || {})) {
            if (!known.has(key.split(':')[0])) delete this.S.channelUnread[key];
        }
        const profileId = this.profileSideState?.().spaceId;
        if (profileId && !known.has(profileId)) this.closeProfileSide();
        const admin = this.S.spaceAdmin && this.spaceAdminServer();
        if (this.S.spaceAdmin && (!admin || !this.canManageServer(admin))) this.closeSpaceAdmin();
    }

    /** Состав или роли изменились на глазах: перечитать участников в открытом профиле и окне управления. */
    async refreshSpacePanels(serverId) {
        const inProfile = () => this.profileSideState().open && this.profileSideState().spaceId === serverId;
        const inAdmin = () => this.S.spaceAdmin?.serverId === serverId;
        if (!inProfile() && !inAdmin()) return;
        let members;
        try {
            members = await this.loadServerMembers(serverId);
        } catch (e) {
            return;
        }
        if (inProfile()) this.setProfileSideState({ members });
        if (inAdmin() && JSON.stringify(this.S.spaceAdmin.members) !== JSON.stringify(members)) {
            this.S.spaceAdmin.members = members;
            this.renderSpaceAdmin();
        }
    }

    /** Текст ошибки сервера: тело бывает и JSON ({"error": …}), и простой строкой. */
    async responseErrorText(res, fallback) {
        const raw = String(await res.text().catch(() => '') || '').trim();
        if (!raw) return fallback;
        try {
            const parsed = JSON.parse(raw);
            return String(parsed?.error || '') || fallback;
        } catch (e) {
            return raw;
        }
    }

    /** Выйти из группы, канала или сервера (после подтверждения). */
    async leaveServerMembership(server) {
        this._leavingSpaceId = server.id;
        try {
            const res = await this.apiFetch(this.apiRoutes.servers.membership(server.id), { method: 'DELETE' });
            if (!res.ok && res.status !== 204) throw new Error(await this.responseErrorText(res, 'Не удалось выйти'));
            await this.loadServers({ silent: true });
        } finally {
            this._leavingSpaceId = '';
        }
    }

    /** Открыть группу или канал: сервер с этим id, канал постов. */
    openSpace(serverId) {
        const server = (this.S.servers || []).find(item => item && item.id === serverId && item.space);
        if (!server) return;
        this.S.spaceThread = null;
        this.S.spaceDiscussion = null;
        this.setActiveServer(server.id, { persist: true });
        const post = server.space.postChannelId;
        if (post && (server.channels || []).some(ch => ch.id === post) && this.S.activeChannel !== post) {
            this.setActiveChannel(post);
        }
        // Счётчики «N комментариев» под постами считаются по каналу комментариев — подгрузить его.
        const comments = server.space.commentChannelId;
        if (comments && server.space.kind === 'channel') {
            Promise.resolve(this.loadServerMessages(server.id, comments, { silent: true }))
                .then(() => { if (this.S.activeServer === server.id) this.scheduleRenderMessages(); })
                .catch(() => {});
            void this.fillSpaceComments(server);
        }
    }

    /**
     * Можно ли писать в этот канал сервера. В канале (не в группе) пост пишут только
     * управляющие: подписчик читает и комментирует. Остальное решает сервер — 403 —
     * но поле ввода не должно звать писать туда, куда писать нельзя.
     */
    canPostToChannel(server, channel) {
        const space = server?.space;
        if (!space || space.kind !== 'channel') return true;
        if (!channel || channel.id !== space.postChannelId) return true;
        return !!server.canManage;
    }

    /** Окно «Новая группа или канал». */
    openSpaceCreateModal() {
        if (!this.S.session?.token) return;
        document.getElementById('spaceCreateOverlay')?._close?.();
        document.getElementById('spaceCreateOverlay')?.remove();
        const host = document.querySelector('.main') || document.body;
        const previousFocus = document.activeElement;
        const overlay = document.createElement('div');
        overlay.id = 'spaceCreateOverlay';
        overlay.className = 'coin-transfer-modal space-create-dialog';
        overlay.innerHTML = `
            <div class="coin-transfer-box" role="dialog" aria-modal="true" aria-labelledby="spaceCreateTitle">
                <div class="coin-transfer-head">
                    <h2 id="spaceCreateTitle">Новая группа или канал</h2>
                    <button class="avatar-crop-close" type="button" data-space-close aria-label="Закрыть">×</button>
                </div>
                <div class="space-kind-pick" role="radiogroup" aria-label="Что создать">
                    <button type="button" class="space-kind-card is-active" role="radio" aria-checked="true" data-space-kind-pick="group">
                        <span class="space-kind-card-icon">${this.uiIcon('users')}</span>
                        <span class="space-kind-card-title">Группа</span>
                        <span class="space-kind-card-sub">Общий чат, пишут все участники</span>
                    </button>
                    <button type="button" class="space-kind-card" role="radio" aria-checked="false" data-space-kind-pick="channel">
                        <span class="space-kind-card-icon">${this.uiIcon('megaphone')}</span>
                        <span class="space-kind-card-title">Канал</span>
                        <span class="space-kind-card-sub">Пишут только админы, подписчики читают</span>
                    </button>
                </div>
                <label class="coin-transfer-field">
                    <span>Название</span>
                    <input type="text" id="spaceCreateName" maxlength="64" placeholder="Например, Семья" autocomplete="off" enterkeyhint="next">
                </label>
                <label class="coin-transfer-field">
                    <span>Описание <i class="space-optional">необязательно</i></span>
                    <input type="text" id="spaceCreateDescription" maxlength="240" placeholder="О чём этот чат" autocomplete="off" enterkeyhint="next">
                </label>
                <label class="space-check" id="spaceCommentsRow" hidden>
                    <input type="checkbox" id="spaceCreateComments" checked>
                    <span>Комментарии подписчиков</span>
                </label>
                <label class="space-check">
                    <input type="checkbox" id="spaceCreatePublic">
                    <span>Публичная ссылка: вступить может любой</span>
                </label>
                <label class="coin-transfer-field" id="spaceHandleRow" hidden>
                    <span>Адрес</span>
                    <input type="text" id="spaceCreateHandle" maxlength="32" placeholder="zali_news" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="go">
                    <small class="space-handle-preview" id="spaceHandlePreview"></small>
                </label>
                <p class="coin-transfer-status" id="spaceCreateStatus" role="status"></p>
                <div class="coin-transfer-actions">
                    <button type="button" class="btn-flat" data-space-close>Отмена</button>
                    <button type="button" class="auth-btn primary" id="spaceCreateSubmit" disabled>Создать</button>
                </div>
            </div>`;
        host.appendChild(overlay);

        const $ = (id) => overlay.querySelector(`#${id}`);
        const nameInput = $('spaceCreateName');
        const publicBox = $('spaceCreatePublic');
        const handleRow = $('spaceHandleRow');
        const handleInput = $('spaceCreateHandle');
        const submitBtn = $('spaceCreateSubmit');
        const status = $('spaceCreateStatus');
        let kind = 'group';

        const handleValue = () => handleInput.value.trim().replace(/^@/, '').toLowerCase();
        const handleValid = (value) => /^[a-z][a-z0-9_]{3,31}$/.test(value);
        const refresh = () => {
            const isPublic = publicBox.checked;
            handleRow.hidden = !isPublic;
            $('spaceCommentsRow').hidden = kind !== 'channel';
            const handle = handleValue();
            const preview = $('spaceHandlePreview');
            if (isPublic) {
                preview.textContent = handle
                    ? (handleValid(handle) ? `…/${kind === 'channel' ? 'c/@' : 'g/'}${handle}` : '4–32 символа: латиница, цифры и «_», первая — буква')
                    : 'Ссылка появится здесь';
            }
            const ready = !!nameInput.value.trim() && (!isPublic || handleValid(handle));
            submitBtn.disabled = !ready;
        };
        const setStatus = (text) => { status.textContent = text || ''; };

        overlay.querySelectorAll('[data-space-kind-pick]').forEach(card => {
            card.addEventListener('click', () => {
                kind = card.getAttribute('data-space-kind-pick');
                overlay.querySelectorAll('[data-space-kind-pick]').forEach(other => {
                    const on = other === card;
                    other.classList.toggle('is-active', on);
                    other.setAttribute('aria-checked', String(on));
                });
                refresh();
            });
        });
        // Адрес: недопустимое не вводится вовсе — только a–z, 0–9 и «_», первая — буква, до 32 знаков
        // (то же правило, что на сервере: spaces.rs normalize_handle). Регистр приводится к нижнему.
        const cleanHandle = (raw) => raw.toLowerCase().replace(/[^a-z0-9_]/g, '').replace(/^[^a-z]+/, '').slice(0, 32);
        handleInput.addEventListener('input', () => {
            const cleaned = cleanHandle(handleInput.value);
            if (cleaned !== handleInput.value) {
                const caret = Math.max(0, (handleInput.selectionStart ?? cleaned.length) - (handleInput.value.length - cleaned.length));
                handleInput.value = cleaned;
                try { handleInput.setSelectionRange(caret, caret); } catch (e) { /* поле без выделения */ }
            }
        });
        [nameInput, handleInput].forEach(input => input.addEventListener('input', refresh));
        publicBox.addEventListener('change', () => { refresh(); if (publicBox.checked && !this.isMobileLayout()) handleInput.focus(); });

        const onKey = (e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            close();
        };
        const close = () => {
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
            try { previousFocus?.focus?.(); } catch (e) { /* элемента уже нет */ }
        };
        overlay._close = close;

        const submit = async () => {
            if (submitBtn.disabled) return;
            submitBtn.disabled = true;
            setStatus('Создаём…');
            const isPublic = publicBox.checked;
            const result = await this.createSpace({
                kind,
                name: nameInput.value.trim(),
                description: $('spaceCreateDescription').value.trim(),
                public: isPublic,
                handle: isPublic ? handleValue() : undefined,
                comments: kind === 'channel' ? $('spaceCreateComments').checked : undefined,
            });
            if (result.ok) {
                close();
                return;
            }
            setStatus(result.error);
            refresh();
        };
        submitBtn.addEventListener('click', submit);
        overlay.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); submit(); } });
        overlay.querySelectorAll('[data-space-close]').forEach(btn => btn.addEventListener('click', close));
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
        document.addEventListener('keydown', onKey, true);
        refresh();
        // На телефоне клавиатура закрыла бы само окно (гайдлайны §6).
        if (!this.isMobileLayout()) nameInput.focus();
    }

    /** POST /api/spaces; при успехе список серверов обновляется и новая группа открывается. */
    async createSpace(payload) {
        try {
            const res = await this.apiFetch(this.apiRoutes.spaces.create, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            if (!res.ok) {
                let message = '';
                try { message = (await res.json())?.error || ''; } catch (e) { /* тело не JSON */ }
                return { ok: false, error: message || (res.status === 409 ? 'Этот адрес уже занят' : 'Не удалось создать. Попробуйте ещё раз') };
            }
            const server = await res.json();
            this.ensureServersState();
            await this.loadServers({ silent: true });
            if (server?.id) this.openSpace(server.id);
            this.renderContacts();
            return { ok: true, server };
        } catch (e) {
            return { ok: false, error: 'Нет связи с сервером' };
        }
    }
});
