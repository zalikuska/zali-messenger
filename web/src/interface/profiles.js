// --- ZaliInterface: Профили людей: состояние, загрузка, подписки, дружба, комментарии. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Здесь только модель и
// сетевой слой профиля; отрисовка живёт в profile_ui.js, а векторная стена —
// в autographs.js.
//
// Как это устроено:
//
//   - Профиль открывается поверх всего (оверлей), а не как ещё один "view":
//     на профиль тыкают из списка контактов, из шапки чата и прямо из ленты
//     сообщений, и в каждом из этих мест возвращаться нужно ровно туда, откуда
//     пришёл. Оверлей это даёт бесплатно, отдельный экран — нет.
//
//   - Всё состояние профиля лежит в S.profile одним объектом. Комментарии,
//     автографы и очередь модерации грузятся отдельными запросами, но живут
//     в одном месте, чтобы перерисовка была одна на всех.
//
//   - Данные всегда перезапрашиваются при открытии — и это не изменилось.
//     Изменилось то, ЧТО видно, пока запрос идёт: карточка из постоянного
//     кеша (interface/cache.js) вместо скелетона. Прежнее возражение —
//     «показать вчерашнее «вы не друзья» хуже, чем моргнуть» — снято тем,
//     что вчерашнее живёт на экране ровно столько, сколько идёт запрос,
//     после чего затирается свежим ответом. См. refreshProfile().
ZaliMixin(ZaliInterface, class {

    /**
     * Личные профили (стена, автографы, комментарии, подписки, друзья)
     * отключены (0.2b56, по решению владельца продукта). Код и серверные ручки
     * на месте — флаг убирает только входы: аватарки и имена больше не ведут в
     * профиль (клик по строке контакта открывает диалог), из контекстного меню
     * пропали «Профиль»/«Отслеживать»/«В друзья», своя аватарка открывает
     * настройки профиля (аватар), события профиля по WS гасятся молча.
     * Вернуть — true здесь; каждое место проверяет profilesEnabled().
     */
    static get PROFILES_ENABLED() { return false; }

    profilesEnabled() {
        return ZaliInterface.PROFILES_ENABLED === true;
    }

    /** Атрибуты «открыть профиль» для аватарки/имени — пусто, пока профили выключены. */
    profileOpenAttrs(username, title = '') {
        // Профили выключены, но колонка справа (profile_side.js) работает всегда:
        // аватарка в ленте ведёт в неё. Из списка диалогов слева атрибут не ставят —
        // там клик по строке открывает чат.
        const name = String(username || '');
        return ` data-profile-open="${this.esc(name)}" title="${this.esc(title || `Профиль: ${name}`)}"`;
    }

    /** Пустое состояние. Одна точка правды для конструктора и для закрытия. */
    static get emptyProfileState() {
        return {
            open: false,
            username: '',
            loading: false,
            error: '',
            data: null,
            tab: 'wall',
            editing: false,
            /** Черновик формы редактирования — правки видны сразу, но не уходят на сервер до «Сохранить». */
            draft: null,
            saving: false,
            comments: [],
            commentsLoading: false,
            commentDraft: '',
            commentError: '',
            autographs: [],
            pendingAutographs: [],
            autographsLoading: false,
            /** Режим рисования: см. autographs.js. */
            drawing: null,
            friendRequests: { incoming: [], outgoing: [] },
            friends: [],
            inviteDraft: '',
            inviteStatus: '',
            busy: '',
        };
    }

    /**
     * Типы WS-событий профиля. Список держится здесь, а разбор — в
     * handleProfileEvent: транспорт (voice_transport.js) должен уметь отличить
     * «наше» событие от чужого, не зная, что с ним делать.
     */
    static get PROFILE_EVENT_TYPES() {
        return ['friend_request', 'friend_accepted', 'profile_comment', 'profile_autograph', 'profile_follow', 'autograph_approved'];
    }

    /** Варианты аудитории — один список для всех трёх селекторов политики. */
    static get audienceOptions() {
        return [
            { value: 'anyone', label: 'Любые' },
            { value: 'contacts', label: 'Контакты' },
            { value: 'followers', label: 'Отслеживающие' },
            { value: 'friends', label: 'Друзья' },
        ];
    }

    /** То же плюс «решаю сам» — только для автоодобрения автографов. */
    static get autoApproveOptions() {
        return ZaliInterface.audienceOptions.concat([{ value: 'nobody', label: 'Одобряю сам' }]);
    }

    ensureProfileState() {
        if (!this.S.profile) this.S.profile = ZaliInterface.emptyProfileState;
        return this.S.profile;
    }

    setProfileState(partial = {}) {
        this.S.profile = { ...this.ensureProfileState(), ...partial };
        this.renderProfileOverlay();
    }

    audienceLabel(value) {
        const found = ZaliInterface.autoApproveOptions.find(option => option.value === value);
        return found ? found.label : 'Любые';
    }

    // ------------------------------------------------------------
    // Открытие / закрытие
    // ------------------------------------------------------------

    /**
     * Единственная точка входа в профиль. Все клики по аватаркам ведут сюда.
     * @param {string} username
     * @param {{editing?: boolean, tab?: string}} options
     */
    async openProfile(username, { editing = false, tab = '' } = {}) {
        const name = String(username || '').trim();
        // «@channel» — подпись постов канала, такого человека нет (spaces.js).
        if (!name || name === ZaliInterface.SPACE_ANON_SENDER) return;
        // Прежний оверлей выключен — вместо него колонка справа от чата.
        if (!this.profilesEnabled()) {
            void this.openProfileSide(name, { edit: editing });
            return;
        }
        if (!this.S.session?.token) {
            this.addLogEntry({ type: 'WARN', msg: 'Профили доступны только после входа', ts: new Date().toLocaleTimeString() });
            return;
        }

        const isSelf = name === this.myName();
        this.setProfileState({
            ...ZaliInterface.emptyProfileState,
            open: true,
            username: name,
            loading: true,
            editing: editing && isSelf,
            tab: tab || 'wall',
        });
        this.showProfileOverlay();
        await this.refreshProfile();
        // Свои заявки в друзья нужны и на чужом профиле: именно там видно
        // «вам уже написали» и есть чем ответить, не уходя со страницы.
        if (isSelf) void this.loadFriendRequests();
        void this.loadProfileComments();
        void this.loadProfileAutographs();
    }

    closeProfile() {
        // Незавершённый рисунок отменяется вместе с оверлеем: держать его в
        // состоянии до следующего открытия — верный способ показать человеку
        // чужие штрихи на другой стене.
        this.cancelAutographDrawing({ silent: true });
        this.hideProfileOverlay();
        this.S.profile = ZaliInterface.emptyProfileState;
    }

    /**
     * Карточка профиля с диска. Хранится JSON-ответом целиком: он маленький
     * (единицы килобайт), а разбирать его на части значило бы держать вторую
     * схему рядом с серверной.
     */
    async loadCachedProfile(name) {
        try {
            const blob = await this.cacheGet('profile', String(name || '').trim().toLowerCase());
            if (!blob) return null;
            const parsed = JSON.parse(await this.blobToText(blob));
            return parsed && typeof parsed === 'object' ? parsed : null;
        } catch (e) {
            return null;
        }
    }

    /**
     * Профиль показывается из кеша сразу и обновляется под рукой.
     *
     * Раньше здесь было записано обратное решение — «данные всегда
     * перезапрашиваются, показать вчерашнее хуже, чем моргнуть скелетоном».
     * Возражение верное, но оно про КЕШ ВМЕСТО ЗАПРОСА. Запрос никуда не
     * делся: он уходит в той же строке, а кешированная карточка просто
     * занимает место скелетона на те 100–300 мс, что он идёт. Счётчик
     * подписчиков и статус дружбы приезжают ровно так же быстро, как
     * раньше, — но вместо пустой рамки человек всё это время видит профиль.
     */
    async refreshProfile() {
        const state = this.ensureProfileState();
        const name = state.username;
        if (!name) return;
        // Запрос уходит ПЕРВЫМ, до чтения кеша. Чтение с диска может оказаться
        // первым обращением к базе за сеанс, то есть включать в себя открытие
        // IndexedDB — а оно в патологическом случае длится до
        // ZALI_CACHE_OPEN_TIMEOUT_MS. Дожидаться его перед отправкой запроса
        // значит превратить ускорение в задержку: профиль начинал бы грузиться
        // на секунды позже, чем до появления кеша.
        let request;
        try {
            request = this.apiFetch(this.apiRoutes.profiles.byUsername(name), { interactive: true });
        } catch (e) {
            request = Promise.reject(e);
        }
        const cached = state.data ? null : await this.loadCachedProfile(name);
        if (cached && this.ensureProfileState().username === name && !this.ensureProfileState().data) {
            this.rememberContactRelation(name, cached);
            if (this.rememberSenderDisplayName(name, cached.displayName)) this.scheduleRenderMessages();
            this.setProfileState({
                loading: false,
                error: '',
                data: cached,
                draft: this.ensureProfileState().editing ? this.ensureProfileState().draft : this.profileDraftFrom(cached),
            });
            this.ensureAvatarLoaded(name);
        }
        try {
            const res = await request;
            if (this.ensureProfileState().username !== name) return;
            if (res.status === 404) {
                // Профиля больше нет — кешированная карточка обязана уйти
                // вместе с ним, иначе следующее открытие снова покажет её.
                void this.cacheDelete('profile', String(name).trim().toLowerCase());
                this.setProfileState({ loading: false, error: 'Пользователь не найден', data: null });
                return;
            }
            if (!res.ok) {
                // Сеть отвалилась, а карточка из кеша уже на экране — она
                // лучше, чем ошибка на пустом месте; ошибку показываем только
                // когда показывать больше нечего.
                if (this.ensureProfileState().data) {
                    this.setProfileState({ loading: false });
                    return;
                }
                this.setProfileState({ loading: false, error: 'Не удалось загрузить профиль' });
                return;
            }
            const data = await res.json();
            void this.cachePut('profile', String(name).trim().toLowerCase(), JSON.stringify(data), { contentType: 'application/json' });
            this.rememberContactRelation(name, data);
            if (this.rememberSenderDisplayName(name, data?.displayName)) this.scheduleRenderMessages();
            this.setProfileState({
                loading: false,
                error: '',
                data,
                // Черновик пересобирается из свежих данных только когда форма не
                // открыта — иначе ответ сервера затёр бы то, что человек печатает.
                draft: this.ensureProfileState().editing ? this.ensureProfileState().draft : this.profileDraftFrom(data),
            });
            this.ensureAvatarLoaded(name);
        } catch (e) {
            if (this.ensureProfileState().data) {
                this.setProfileState({ loading: false });
                return;
            }
            this.setProfileState({ loading: false, error: 'Не удалось загрузить профиль' });
        }
    }

    profileDraftFrom(data) {
        return {
            displayName: data?.displayName || '',
            bio: data?.bio || '',
            status: data?.status || '',
            location: data?.location || '',
            accentColor: data?.accentColor || '',
            commentPolicy: data?.commentPolicy || 'anyone',
            autographPolicy: data?.autographPolicy || 'anyone',
            autographAutoApprove: data?.autographAutoApprove || 'nobody',
            links: Array.isArray(data?.links) ? data.links.map(link => ({ ...link })) : [],
        };
    }

    setProfileTab(tab) {
        const next = String(tab || '').trim();
        if (!next) return;
        this.setProfileState({ tab: next });
        if (next === 'moderation') void this.loadPendingAutographs();
        if (next === 'friends') void this.loadFriendRequests();
    }

    // ------------------------------------------------------------
    // Редактирование своего профиля
    // ------------------------------------------------------------

    startProfileEditing() {
        const state = this.ensureProfileState();
        if (!state.data?.isSelf) return;
        this.setProfileState({ editing: true, draft: this.profileDraftFrom(state.data) });
    }

    cancelProfileEditing() {
        const state = this.ensureProfileState();
        this.setProfileState({ editing: false, draft: this.profileDraftFrom(state.data) });
    }

    updateProfileDraft(field, value) {
        const state = this.ensureProfileState();
        const draft = { ...(state.draft || this.profileDraftFrom(state.data)) };
        draft[field] = value;
        // Без перерисовки: поле уже содержит то, что напечатали, а повторный
        // рендер увёл бы каретку в конец строки на каждом символе.
        this.S.profile = { ...state, draft };
    }

    updateProfileDraftLink(index, field, value) {
        const state = this.ensureProfileState();
        const draft = { ...(state.draft || this.profileDraftFrom(state.data)) };
        const links = Array.isArray(draft.links) ? draft.links.map(link => ({ ...link })) : [];
        if (!links[index]) return;
        links[index][field] = value;
        draft.links = links;
        this.S.profile = { ...state, draft };
    }

    addProfileDraftLink() {
        const state = this.ensureProfileState();
        const draft = { ...(state.draft || this.profileDraftFrom(state.data)) };
        const links = Array.isArray(draft.links) ? draft.links.map(link => ({ ...link })) : [];
        if (links.length >= 6) return;
        links.push({ label: '', url: '', color: '' });
        this.setProfileState({ draft: { ...draft, links } });
    }

    removeProfileDraftLink(index) {
        const state = this.ensureProfileState();
        const draft = { ...(state.draft || this.profileDraftFrom(state.data)) };
        const links = (Array.isArray(draft.links) ? draft.links : []).filter((_, i) => i !== index);
        this.setProfileState({ draft: { ...draft, links } });
    }

    /**
     * «vk.com/имя» — это https://vk.com/имя, а не мусор. Голый адрес получает
     * схему; то, что уже несёт какую-то схему (в том числе javascript:),
     * возвращается как есть — решение принимает сервер, а не эта функция.
     */
    normalizeProfileLinkUrl(value) {
        const raw = String(value || '').trim();
        if (!raw) return '';
        if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw;
        if (raw.startsWith('//')) return `https:${raw}`;
        return `https://${raw}`;
    }

    async saveProfile() {
        const state = this.ensureProfileState();
        if (!state.data?.isSelf || state.saving) return;
        const draft = state.draft || this.profileDraftFrom(state.data);
        this.setProfileState({ saving: true, error: '' });
        try {
            // Сервер принимает только http/https (sanitize_links в profiles.rs) и
            // всё остальное выбрасывает МОЛЧА: человек вводил «vk.com/имя»,
            // сохранял, и ссылка просто не появлялась в профиле — ни ошибки,
            // ни следа. Голый адрес — это https, дописываем схему за него;
            // явную чужую схему не трогаем, её отклонит сервер, и об этом
            // ниже будет сказано вслух.
            const outgoingLinks = (draft.links || [])
                .map(link => ({ ...link, url: this.normalizeProfileLinkUrl(link.url) }))
                .filter(link => link.url);
            const res = await this.apiFetch(this.apiRoutes.profiles.update, {
                method: 'PUT',
                interactive: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    displayName: draft.displayName || '',
                    bio: draft.bio || '',
                    status: draft.status || '',
                    location: draft.location || '',
                    accentColor: draft.accentColor || '',
                    commentPolicy: draft.commentPolicy || 'anyone',
                    autographPolicy: draft.autographPolicy || 'anyone',
                    autographAutoApprove: draft.autographAutoApprove || 'nobody',
                    links: outgoingLinks,
                }),
            });
            if (!res.ok) {
                const message = await res.text().catch(() => '');
                this.setProfileState({ saving: false, error: message || 'Не удалось сохранить профиль' });
                return;
            }
            const data = await res.json();
            if (this.rememberSenderDisplayName(state.username, data?.displayName)) this.scheduleRenderMessages();
            const kept = Array.isArray(data?.links) ? data.links.length : 0;
            const dropped = outgoingLinks.length - kept;
            if (dropped > 0) {
                // Редактор НЕ закрываем: иначе единственным следом отказа
                // осталось бы отсутствие ссылки в профиле — ровно то, на что
                // и жаловались.
                this.setProfileState({
                    saving: false,
                    data,
                    draft: this.profileDraftFrom(data),
                    error: `Профиль сохранён, но ${dropped} ${this.ruPlural(dropped, 'ссылка отклонена', 'ссылки отклонены', 'ссылок отклонено')}: принимаются только http/https-адреса.`,
                });
                return;
            }
            this.setProfileState({ saving: false, editing: false, data, draft: this.profileDraftFrom(data), error: '' });
            this.addLogEntry({ type: 'SUCCESS', msg: 'Профиль сохранён', ts: new Date().toLocaleTimeString() });
        } catch (e) {
            this.setProfileState({ saving: false, error: 'Не удалось сохранить профиль' });
        }
    }

    // ------------------------------------------------------------
    // Подписки и дружба
    // ------------------------------------------------------------

    /**
     * Подписка/отписка. Ответ сервера — уже готовый профиль со свежими
     * счётчиками, поэтому локально ничего досчитывать не надо (и разъехаться
     * с сервером на гонке двух кликов тоже не получится).
     */
    async toggleFollow(username = '') {
        const state = this.ensureProfileState();
        const name = String(username || state.username || '').trim();
        if (!name || state.busy === 'follow') return;
        const following = name === state.username ? !!state.data?.isFollowing : false;
        this.setProfileState({ busy: 'follow' });
        try {
            const res = await this.apiFetch(this.apiRoutes.profiles.follow(name), {
                method: following ? 'DELETE' : 'POST',
                interactive: true,
            });
            if (!res.ok) {
                this.setProfileState({ busy: '', error: 'Не удалось изменить подписку' });
                return;
            }
            const data = await res.json();
            this.rememberContactRelation(name, data);
            if (this.ensureProfileState().username === name) {
                this.setProfileState({ busy: '', data, error: '' });
            } else {
                this.setProfileState({ busy: '' });
            }
            this.addLogEntry({
                type: 'INFO',
                msg: following ? `Вы отписались от ${name}` : `Вы подписались на ${name}`,
                ts: new Date().toLocaleTimeString(),
            });
        } catch (e) {
            this.setProfileState({ busy: '', error: 'Не удалось изменить подписку' });
        }
    }

    /** Подписка из контекстного меню — вне профиля, без его состояния. */
    async followUserDirect(username, unfollow = false) {
        const name = String(username || '').trim();
        if (!name) return;
        try {
            const res = await this.apiFetch(this.apiRoutes.profiles.follow(name), {
                method: unfollow ? 'DELETE' : 'POST',
                interactive: true,
            });
            this.addLogEntry({
                type: res.ok ? 'SUCCESS' : 'ERROR',
                msg: res.ok
                    ? (unfollow ? `Вы отписались от ${name}` : `Вы подписались на ${name}`)
                    : `Не удалось изменить подписку на ${name}`,
                ts: new Date().toLocaleTimeString(),
            });
            if (res.ok) {
                // Действие вызывается из контекстного меню, которое к этому
                // моменту уже закрыто, — но новое состояние подписки точно
                // известно уже сейчас. Без этого следующее открытие меню
                // снова показывало бы старую подпись до ответа сервера.
                this.rememberContactRelation(name, { ...this.getCachedContactRelation(name), isFollowing: !unfollow });
            }
            if (res.ok && this.ensureProfileState().username === name) await this.refreshProfile();
        } catch (e) {
            this.addLogEntry({ type: 'ERROR', msg: `Не удалось изменить подписку на ${name}`, ts: new Date().toLocaleTimeString() });
        }
    }

    /**
     * Отправить заявку в друзья. Сервер сам сводит встречные заявки в дружбу,
     * поэтому здесь достаточно различить два его ответа.
     */
    async requestFriendship(username = '') {
        const state = this.ensureProfileState();
        const name = String(username || state.username || '').trim();
        if (!name || state.busy === 'friend') return;
        this.setProfileState({ busy: 'friend' });
        try {
            const res = await this.apiFetch(this.apiRoutes.friends.requests, {
                method: 'POST',
                interactive: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ to: name }),
            });
            if (!res.ok) {
                const message = await res.text().catch(() => '');
                this.setProfileState({ busy: '', error: message || 'Не удалось отправить заявку' });
                return;
            }
            const body = await res.json().catch(() => ({}));
            this.addLogEntry({
                type: 'SUCCESS',
                msg: body?.status === 'accepted' ? `Теперь вы друзья с ${name}` : `Заявка в друзья отправлена: ${name}`,
                ts: new Date().toLocaleTimeString(),
            });
            this.rememberContactRelation(name, body?.status === 'accepted'
                ? { ...this.getCachedContactRelation(name), isFriend: true, friendRequest: null }
                : { ...this.getCachedContactRelation(name), friendRequest: { direction: 'outgoing' } });
            this.setProfileState({ busy: '' });
            if (this.ensureProfileState().username === name) await this.refreshProfile();
            void this.loadFriendRequests();
        } catch (e) {
            this.setProfileState({ busy: '', error: 'Не удалось отправить заявку' });
        }
    }

    async respondFriendRequest(requestId, action) {
        const id = String(requestId || '').trim();
        if (!id) return;
        try {
            const res = await this.apiFetch(this.apiRoutes.friends.request(id), {
                method: 'POST',
                interactive: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action }),
            });
            if (!res.ok) {
                this.setProfileState({ error: 'Не удалось обработать заявку' });
                return;
            }
            const body = await res.json().catch(() => ({}));
            if (body?.status === 'accepted' && body?.friend) {
                this.addLogEntry({ type: 'SUCCESS', msg: `Теперь вы друзья с ${body.friend}`, ts: new Date().toLocaleTimeString() });
                this.rememberContactRelation(body.friend, { ...this.getCachedContactRelation(body.friend), isFriend: true, friendRequest: null });
            }
            await this.loadFriendRequests();
            if (this.ensureProfileState().username) await this.refreshProfile();
        } catch (e) {
            this.setProfileState({ error: 'Не удалось обработать заявку' });
        }
    }

    async removeFriend(username) {
        const name = String(username || '').trim();
        if (!name) return;
        try {
            const res = await this.apiFetch(this.apiRoutes.friends.byUsername(name), {
                method: 'DELETE',
                interactive: true,
            });
            if (!res.ok) return;
            this.rememberContactRelation(name, { ...this.getCachedContactRelation(name), isFriend: false, friendRequest: null });
            await this.loadFriendRequests();
            if (this.ensureProfileState().username) await this.refreshProfile();
        } catch (e) {
            // Молча: список всё равно перечитается при следующем открытии.
        }
    }

    async loadFriendRequests() {
        try {
            const [requestsRes, friendsRes] = await Promise.all([
                this.apiFetch(this.apiRoutes.friends.requests),
                this.apiFetch(this.apiRoutes.friends.list),
            ]);
            const requests = requestsRes.ok ? await requestsRes.json() : { incoming: [], outgoing: [] };
            const friends = friendsRes.ok ? await friendsRes.json() : { friends: [] };
            this.setProfileState({
                friendRequests: {
                    incoming: Array.isArray(requests?.incoming) ? requests.incoming : [],
                    outgoing: Array.isArray(requests?.outgoing) ? requests.outgoing : [],
                },
                friends: Array.isArray(friends?.friends) ? friends.friends : [],
            });
            this.updateFriendRequestBadge();
        } catch (e) {
            // Не критично: заявки перечитаются при следующем открытии вкладки.
        }
    }

    /** Отправить приглашение в друзья по имени из формы «Пригласить». */
    async submitFriendInvite() {
        const state = this.ensureProfileState();
        const name = String(state.inviteDraft || '').trim();
        if (!name) return;
        if (name === this.myName()) {
            this.setProfileState({ inviteStatus: 'Нельзя пригласить самого себя' });
            return;
        }
        this.setProfileState({ inviteStatus: 'Отправляем...' });
        try {
            const res = await this.apiFetch(this.apiRoutes.friends.requests, {
                method: 'POST',
                interactive: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ to: name }),
            });
            if (!res.ok) {
                const message = await res.text().catch(() => '');
                this.setProfileState({ inviteStatus: message || 'Не удалось отправить приглашение' });
                return;
            }
            const body = await res.json().catch(() => ({}));
            this.setProfileState({
                inviteDraft: '',
                inviteStatus: body?.status === 'accepted' ? `Теперь вы друзья с ${name}` : `Приглашение отправлено: ${name}`,
            });
            await this.loadFriendRequests();
        } catch (e) {
            this.setProfileState({ inviteStatus: 'Не удалось отправить приглашение' });
        }
    }

    /**
     * Бейдж «есть входящие заявки» на кнопке своего профиля. Считается по уже
     * загруженному списку, отдельного запроса не делает.
     */
    updateFriendRequestBadge() {
        const badge = document.getElementById('meFriendBadge');
        if (!badge) return;
        const count = (this.ensureProfileState().friendRequests?.incoming || []).length;
        badge.textContent = count > 99 ? '99+' : String(count);
        badge.hidden = count === 0;
    }

    // ------------------------------------------------------------
    // Комментарии
    // ------------------------------------------------------------

    async loadProfileComments() {
        const name = this.ensureProfileState().username;
        if (!name) return;
        this.setProfileState({ commentsLoading: true });
        try {
            const res = await this.apiFetch(this.apiRoutes.profiles.comments(name));
            if (this.ensureProfileState().username !== name) return;
            if (!res.ok) {
                this.setProfileState({ commentsLoading: false, comments: [] });
                return;
            }
            const body = await res.json();
            this.setProfileState({
                commentsLoading: false,
                comments: Array.isArray(body?.comments) ? body.comments : [],
            });
            (body?.comments || []).forEach(comment => this.ensureAvatarLoaded(comment.author));
        } catch (e) {
            this.setProfileState({ commentsLoading: false });
        }
    }

    async submitProfileComment() {
        const state = this.ensureProfileState();
        const name = state.username;
        const body = String(state.commentDraft || '').trim();
        if (!name || !body || state.busy === 'comment') return;
        this.setProfileState({ busy: 'comment', commentError: '' });
        try {
            const res = await this.apiFetch(this.apiRoutes.profiles.comments(name), {
                method: 'POST',
                interactive: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ body }),
            });
            if (res.status === 403) {
                this.setProfileState({ busy: '', commentError: 'Владелец закрыл комментарии для вас' });
                return;
            }
            if (!res.ok) {
                this.setProfileState({ busy: '', commentError: 'Не удалось отправить комментарий' });
                return;
            }
            const payload = await res.json();
            this.setProfileState({
                busy: '',
                commentDraft: '',
                commentError: '',
                comments: Array.isArray(payload?.comments) ? payload.comments : state.comments,
            });
        } catch (e) {
            this.setProfileState({ busy: '', commentError: 'Не удалось отправить комментарий' });
        }
    }

    async deleteProfileComment(commentId) {
        const id = String(commentId || '').trim();
        if (!id) return;
        const state = this.ensureProfileState();
        // Оптимистично: строка исчезает сразу, при ошибке список перечитывается.
        this.setProfileState({ comments: (state.comments || []).filter(comment => comment.id !== id) });
        try {
            const res = await this.apiFetch(this.apiRoutes.profiles.comment(id), {
                method: 'DELETE',
                interactive: true,
            });
            if (!res.ok) await this.loadProfileComments();
        } catch (e) {
            await this.loadProfileComments();
        }
    }

    // ------------------------------------------------------------
    // Живые события с сервера
    // ------------------------------------------------------------

    /**
     * WS-события профиля (заявка в друзья, новый комментарий, новый автограф).
     * Вызывается из общего разбора входящих событий; неизвестные типы сюда
     * не доходят.
     */
    handleProfileEvent(event = {}) {
        const type = String(event?.type || '');
        const from = String(event?.from || '').trim();
        const state = this.ensureProfileState();

        if (type === 'friend_request') {
            this.addLogEntry({ type: 'INFO', msg: `Заявка в друзья от ${from}`, ts: new Date().toLocaleTimeString() });
            void this.loadFriendRequests();
        } else if (type === 'friend_accepted') {
            this.addLogEntry({ type: 'SUCCESS', msg: `${from} теперь ваш друг`, ts: new Date().toLocaleTimeString() });
            void this.loadFriendRequests();
        } else if (type === 'autograph_approved') {
            this.addLogEntry({ type: 'SUCCESS', msg: `Ваш автограф одобрен: ${event?.wall || ''}`, ts: new Date().toLocaleTimeString() });
        }

        if (!state.open) return;
        // Открыт как раз тот профиль, которого касается событие — обновляем.
        const mine = state.username === this.myName();
        if (type === 'profile_comment' && mine) void this.loadProfileComments();
        if (type === 'profile_autograph' && mine) {
            void this.refreshProfile();
            void this.loadPendingAutographs();
        }
        if ((type === 'profile_follow' || type === 'friend_accepted' || type === 'friend_request') && mine) {
            void this.refreshProfile();
        }
    }

});
