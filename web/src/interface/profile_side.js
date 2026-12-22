// --- ZaliInterface: профиль человека колонкой справа (`#profileSide`). ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Что это и чем отличается от profiles.js / profile_ui.js
//
//   Прежний профиль (стена, автографы, комментарии, друзья) выключен флагом
//   PROFILES_ENABLED по решению владельца и живёт оверлеем на весь экран. Это — новая,
//   маленькая вещь: справа от чата карточка человека, чат остаётся на виду.
//   Сетевой слой общий (GET /api/profile/:логин, PUT /api/profile — те же ручки), а
//   состояние и разметка свои (`S.profileSide`), чтобы не тянуть за собой ничего из
//   выключенного.
//
// Откуда открывается (openProfile → openProfileSide, пока профили выключены):
//   аватарка и имя над сообщением в ленте, аватарка в шапке личного чата, своя
//   аватарка слева снизу. НЕ из списка диалогов слева: клик по строке открывает чат.
//
// Как устроена карточка (сверху вниз, самое нужное — выше)
//   полоса с кнопкой «закрыть» (подложки-обложки нет с 2026-12-17) →
//   крупная аватарка → имя, логин (клик копирует), статус (играет / в сети) →
//   действия (чужой: «Написать»; свой: «Редактировать») → факты (ник для тебя, «в Zali
//   с …») → «О себе» → ссылки значками → недавние игры (список или шкала — profile_games.js).
//
// Ссылки — только значком сайта, как вкладка в браузере. Значок отдаёт и кэширует
// СЕРВЕР (server/src/favicons.rs): сайт может не открываться у зрителя, а сам клиент
// не должен ходить на чужие сайты — владелец ссылки узнавал бы, кто открыл профиль.
// Пока значок не пришёл или его нет — монограмма сайта.
//
// «Ник для тебя» — подпись, которую видишь только ты (contact_local.js); правится тут же.
// Игры видят только те, кому сервер вправе их показать (profiles.rs).
//
// Редактирование — только у своего профиля: описание (до 600 знаков) и
// до 6 ссылок; «Сохранить / Отмена» прибиты к низу колонки. Поля ввода не
// перерисовываются на каждый символ (как в profile_ui.js): обработчики input пишут в
// черновик мимо рендера, иначе каретка прыгала бы.
ZaliMixin(ZaliInterface, class {

    static get PROFILE_SIDE_MAX_BIO() { return 600; }
    static get PROFILE_SIDE_MAX_LINKS() { return 6; }
    static get PROFILE_SIDE_GAMES_SHOWN() { return 4; }
    /** Сколько карточки игр видно под длинным профилем, прежде чем она начнёт его накрывать, px. */
    static get PROFILE_SIDE_GAMES_PEEK_PX() { return 120; }
    /** Цвета обложки на выбор; пустой — нейтральный тон схемы. */
    static get PROFILE_SIDE_COVERS() {
        return ['', '#ff6b6b', '#ff9f43', '#f7c948', '#5fd068', '#4dabf7', '#8c7bff', '#f06fb0'];
    }

    profileSideState() {
        if (!this.S.profileSide) this.S.profileSide = ZaliInterface.emptyProfileSideState;
        return this.S.profileSide;
    }

    static get emptyProfileSideState() {
        return {
            open: false,
            username: '',
            loading: false,
            error: '',
            data: null,
            editing: false,
            draft: null,
            saving: false,
            nickEditing: false,
            gamesExpanded: false,
            aboutExpanded: false,
            copied: false,
        };
    }

    setProfileSideState(partial = {}) {
        this.S.profileSide = { ...this.profileSideState(), ...partial };
        this.renderProfileSide();
    }

    // ------------------------------------------------------------
    // Открытие / закрытие
    // ------------------------------------------------------------

    async openProfileSide(username, { edit = false } = {}) {
        const name = String(username || '').trim();
        if (!name || !this.S.session?.token) return;
        const isSelf = name.toLowerCase() === String(this.myName?.() || '').toLowerCase();
        this.setProfileSideState({
            ...ZaliInterface.emptyProfileSideState,
            open: true,
            username: name,
            loading: true,
        });
        if (!isSelf) void this.loadProfileSafety?.(name);
        await this.refreshProfileSide();
        if (edit && isSelf && this.profileSideState().username === name && this.profileSideState().data) {
            this.startProfileSideEditing();
        }
    }

    closeProfileSide() {
        this.S.profileSide = ZaliInterface.emptyProfileSideState;
        this.renderProfileSide();
    }

    // Переход на другой экран (Хаб, Настройки, ZaliCoin; на телефоне — и чат) закрывает
    // профиль: на телефоне он fixed-лист на весь экран (z-index 80) и иначе оставался бы
    // поверх чужого экрана, а закрыть его было нечем. На компьютере у чата колонка остаётся.
    closeProfileSideForNavigation({ onlyPhone = false } = {}) {
        if (!this.profileSideState().open) return;
        if (onlyPhone && !this.isMobileLayout?.()) return;
        this.closeProfileSide();
    }

    async refreshProfileSide() {
        const name = this.profileSideState().username;
        if (!name) return;
        let request;
        try {
            request = this.apiFetch(this.apiRoutes.profiles.byUsername(name), { interactive: true });
        } catch (e) {
            request = Promise.reject(e);
        }
        // Карточка из постоянного кеша встаёт на место ожидания (тот же ключ, что у
        // прежнего профиля), свежий ответ затирает её через сотни миллисекунд.
        const cached = await this.loadCachedProfile?.(name);
        if (cached && this.profileSideState().username === name && !this.profileSideState().data) {
            this.setProfileSideState({ loading: false, error: '', data: cached });
        }
        try {
            const res = await request;
            if (this.profileSideState().username !== name) return;
            if (res.status === 404) {
                this.setProfileSideState({ loading: false, error: 'Пользователь не найден', data: null });
                return;
            }
            if (!res.ok) {
                if (!this.profileSideState().data) this.setProfileSideState({ loading: false, error: 'Не удалось загрузить профиль' });
                else this.setProfileSideState({ loading: false });
                return;
            }
            const data = await res.json();
            void this.cachePut?.('profile', name.toLowerCase(), JSON.stringify(data), { contentType: 'application/json' });
            this.rememberSenderDisplayName?.(name, data?.displayName);
            this.setProfileSideState({ loading: false, error: '', data });
            this.ensureAvatarLoaded?.(name);
        } catch (e) {
            if (this.profileSideState().username !== name) return;
            if (!this.profileSideState().data) this.setProfileSideState({ loading: false, error: 'Не удалось загрузить профиль' });
            else this.setProfileSideState({ loading: false });
        }
    }

    // ------------------------------------------------------------
    // Значки сайтов (с сервера)
    // ------------------------------------------------------------

    siteFaviconMap() {
        if (!this._siteFavicons) this._siteFavicons = new Map();
        return this._siteFavicons;
    }

    /** Имя хоста из ссылки в том виде, в каком его ждёт сервер; '' — не http(s). */
    siteHostOf(rawUrl) {
        const url = String(rawUrl || '').trim();
        if (!/^https?:\/\//i.test(url)) return '';
        try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch (e) { return ''; }
    }

    /** Запросить значок один раз; результат (или «нет») запоминается, после ответа колонка перерисуется. */
    requestSiteFavicon(host) {
        if (!host) return;
        const map = this.siteFaviconMap();
        const known = map.get(host);
        if (known) {
            if (known.state === 'ok' || known.state === 'loading') return;
            if (known.until && Date.now() < known.until) return;
        }
        map.set(host, { state: 'loading' });
        void (async () => {
            let entry;
            try {
                // Сервер может сам идти на сайт (до 12 с), поэтому таймаут щедрее обычного.
                const res = await this.apiFetch(this.apiRoutes.favicon(host), { timeoutMs: 20000 });
                if (res.ok) {
                    const blob = await res.blob();
                    entry = blob && blob.size ? { state: 'ok', url: URL.createObjectURL(blob) } : { state: 'none', until: Date.now() + 600000 };
                } else if (res.status === 404) {
                    // Значка нет (пока): сервер мог ещё не успеть — спросим снова через 10 минут.
                    entry = { state: 'none', until: Date.now() + 600000 };
                } else {
                    entry = { state: 'retry', until: Date.now() + 30000 };
                }
            } catch (e) {
                entry = { state: 'retry', until: Date.now() + 30000 };
            }
            map.set(host, entry);
            if (this.profileSideState().open) this.renderProfileSide();
        })();
    }

    // ------------------------------------------------------------
    // Обложки игр (с сервера, SteamGridDB)
    // ------------------------------------------------------------

    gameArtMap() {
        if (!this._gameArt) this._gameArt = new Map();
        return this._gameArt;
    }

    /** Запросить обложку один раз; «нет» помнится сутки (сервер сам не ищет чаще). */
    requestGameArt(name) {
        const key = String(name || '').trim().toLowerCase();
        if (!key) return;
        const map = this.gameArtMap();
        const known = map.get(key);
        if (known) {
            if (known.state === 'ok' || known.state === 'loading') return;
            if (known.until && Date.now() < known.until) return;
        }
        map.set(key, { state: 'loading' });
        void (async () => {
            let entry;
            try {
                const res = await this.apiFetch(this.apiRoutes.gameArt(String(name).trim()), { timeoutMs: 25000 });
                if (res.ok) {
                    const blob = await res.blob();
                    entry = blob && blob.size
                        ? { state: 'ok', url: URL.createObjectURL(blob), color: await this.gameArtColor(blob) }
                        : { state: 'none', until: Date.now() + 3600000 };
                } else if (res.status === 404) {
                    entry = { state: 'none', until: Date.now() + 3600000 };
                } else {
                    entry = { state: 'retry', until: Date.now() + 30000 };
                }
            } catch (e) {
                entry = { state: 'retry', until: Date.now() + 30000 };
            }
            map.set(key, entry);
            if (this.profileSideState().open) this.renderProfileSide();
        })();
    }

    // ------------------------------------------------------------
    // Редактирование своего профиля
    // ------------------------------------------------------------

    startProfileSideEditing() {
        const state = this.profileSideState();
        if (!state.data?.isSelf) return;
        const links = (Array.isArray(state.data.links) ? state.data.links : []).map(link => ({ url: String(link.url || '') }));
        this.setProfileSideState({
            editing: true,
            error: '',
            draft: { bio: String(state.data.bio || ''), links, accentColor: this.profileSideCover(state.data.accentColor) },
        });
    }

    cancelProfileSideEditing() {
        this.setProfileSideState({ editing: false, draft: null, error: '' });
    }

    async saveProfileSide() {
        const state = this.profileSideState();
        if (!state.data?.isSelf || !state.editing || state.saving || !state.draft) return;
        const outgoing = state.draft.links
            .map(link => this.normalizeProfileLinkUrl(link.url))
            .filter(Boolean)
            .slice(0, ZaliInterface.PROFILE_SIDE_MAX_LINKS)
            // Подпись не нужна — ссылка показывается значком сайта.
            .map(url => ({ label: '', url, color: '' }));
        this.setProfileSideState({ saving: true, error: '' });
        try {
            // Только изменённые поля: пропущенное сервер не трогает (имя, статус,
            // политики прежнего профиля остаются как были).
            const res = await this.apiFetch(this.apiRoutes.profiles.update, {
                method: 'PUT',
                interactive: true,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    bio: state.draft.bio.slice(0, ZaliInterface.PROFILE_SIDE_MAX_BIO),
                    links: outgoing,
                    accentColor: state.draft.accentColor || '',
                }),
            });
            if (!res.ok) {
                const message = await res.text().catch(() => '');
                this.setProfileSideState({ saving: false, error: message || 'Не удалось сохранить профиль' });
                return;
            }
            const data = await res.json();
            void this.cachePut?.('profile', String(state.username).toLowerCase(), JSON.stringify(data), { contentType: 'application/json' });
            const dropped = outgoing.length - (Array.isArray(data?.links) ? data.links.length : 0);
            if (dropped > 0) {
                // Форму не закрываем: иначе единственным следом отказа осталось бы
                // отсутствие значка — ровно то, на что жаловались у прежнего профиля.
                this.setProfileSideState({
                    saving: false,
                    data,
                    draft: {
                        bio: String(data.bio || ''),
                        links: (data.links || []).map(link => ({ url: String(link.url || '') })),
                        accentColor: this.profileSideCover(data.accentColor),
                    },
                    error: `Сохранено, но ${dropped} ${this.ruPlural(dropped, 'ссылка отклонена', 'ссылки отклонены', 'ссылок отклонено')}: принимаются только адреса http и https.`,
                });
                return;
            }
            this.setProfileSideState({ saving: false, editing: false, draft: null, data, error: '' });
        } catch (e) {
            this.setProfileSideState({ saving: false, error: 'Не удалось сохранить профиль' });
        }
    }

    // ------------------------------------------------------------
    // Разметка: мелочи
    // ------------------------------------------------------------

    /** Цвет обложки только в виде #rrggbb: идёт в inline-стиль, произвольная строка — инъекция CSS. */
    profileSideCover(value) {
        const color = String(value || '').trim();
        return /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : '';
    }

    /** Значок ссылки: значок сайта с сервера, пока его нет — монограмма. */
    siteLogoHTML(rawUrl) {
        const url = String(rawUrl || '').trim();
        const host = this.siteHostOf(url);
        if (!host) return '';
        this.requestSiteFavicon(host);
        const icon = this.siteFaviconMap().get(host);
        const shown = host.replace(/^www\./, '');
        const labels = shown.split('.');
        const main = labels.length > 1 ? labels[labels.length - 2] : labels[0];
        const mark = (Array.from(main)[0] || '?').toUpperCase();
        const face = icon?.state === 'ok'
            ? `<img class="ps-site-img" src="${this.esc(icon.url)}" alt="" draggable="false">`
            : `<span class="ps-site-mark">${this.esc(mark)}</span>`;
        return `<a class="ps-site" href="${this.esc(url)}" target="_blank" rel="noopener noreferrer" title="${this.esc(shown)}" aria-label="${this.esc(shown)}">${face}</a>`;
    }

    profileSideDateLabel(raw) {
        const date = new Date(String(raw || ''));
        if (Number.isNaN(date.getTime())) return '';
        return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' }).replace(/\s*г\.$/, '').replace('.', '');
    }

    /** «17 дней» — мета рядом с датой регистрации. */
    profileSideTenure(raw) {
        const time = new Date(String(raw || '')).getTime();
        if (!Number.isFinite(time)) return '';
        const days = Math.floor((Date.now() - time) / 86400000);
        if (days < 1) return 'сегодня';
        if (days < 31) return `${days} ${this.ruPlural(days, 'день', 'дня', 'дней')}`;
        const months = Math.floor(days / 30.4);
        if (months < 12) return `${months} ${this.ruPlural(months, 'месяц', 'месяца', 'месяцев')}`;
        const years = Math.floor(days / 365.25);
        return `${years} ${this.ruPlural(years, 'год', 'года', 'лет')}`;
    }

    profileSideGameWhen(lastPlayed) {
        const time = Number(lastPlayed) || 0;
        if (!time) return '';
        const startOfDay = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
        const days = Math.round((startOfDay(Date.now()) - startOfDay(time)) / 86400000);
        if (days <= 0) return 'сегодня';
        if (days === 1) return 'вчера';
        return `${days} ${this.ruPlural(days, 'день', 'дня', 'дней')} назад`;
    }

    profileSideGameTime(seconds) {
        const total = Number(seconds) || 0;
        if (total >= 3600) {
            const hours = Math.round(total / 360) / 10;
            return `${String(hours).replace('.', ',')} ч`;
        }
        if (total >= 60) return `${Math.floor(total / 60)} мин`;
        return '';
    }

    /** Строка факта: знак на плитке, подпись, значение, действие справа. */
    profileSideRow(sign, label, valueHTML, trailingHTML = '') {
        return `<div class="ps-row">
            <span class="ps-tile">${this.zaliSign(sign)}</span>
            <span class="ps-row-body"><span class="ps-label">${this.esc(label)}</span>${valueHTML}</span>
            ${trailingHTML}
        </div>`;
    }

    // ------------------------------------------------------------
    // Разметка: секции
    // ------------------------------------------------------------

    renderProfileSideHero(state, data, login, isSelf) {
        const name = isSelf ? (data?.displayName || login) : this.messageSenderLabel(login);
        const avatar = this.renderAvatarHTML(login, 'avatar-img', login);
        const presence = this.presenceFor?.(login);
        const playing = this.gameActivityFor?.(login);
        let status = '';
        if (playing) status = `<div class="ps-status is-playing">${this.gameActivityLineHTML(login, { withDuration: true })}</div>`;
        else if (presence) status = `<div class="ps-status"><span class="ps-dot ${this.esc(this.presenceStateClass(presence))}" aria-hidden="true"></span>${this.esc(this.presenceLabel(presence))}</div>`;
        const current = String(this.S.current || '').toLowerCase();
        const inThisChat = this.S.navMode !== 'servers' && current === login.toLowerCase();
        let actions = '';
        if (!state.editing && data) {
            if (isSelf) actions = '<button class="ps-btn ps-btn-main" type="button" data-ps-action="edit">Редактировать</button>';
            else if (!inThisChat) actions = '<button class="ps-btn ps-btn-main" type="button" data-ps-action="write">Написать</button>';
        }
        return `<div class="ps-cover">
                <button class="ps-close" type="button" data-ps-action="close" title="Закрыть" aria-label="Закрыть профиль">×</button>
            </div>
            <div class="ps-hero">
                ${isSelf
                    ? `<button class="ps-ava is-editable" type="button" data-ps-action="avatar" title="Сменить аватарку" aria-label="Сменить аватарку">${avatar}</button>`
                    : `<div class="ps-ava">${avatar}</div>`}
                <div class="ps-name">${this.esc(name)}</div>
                <button class="ps-login" type="button" data-ps-action="copy-login" title="Скопировать логин">${state.copied ? 'Скопировано' : `@${this.esc(login)}`}</button>
                ${status}
                ${actions ? `<div class="ps-hero-actions">${actions}</div>` : ''}
            </div>`;
    }

    renderProfileSideFacts(state, data, login) {
        const rows = [];
        if (!data.isSelf) {
            const nick = this.localNickname(login);
            if (state.nickEditing) {
                rows.push(`<div class="ps-row is-editing">
                    <span class="ps-tile">${this.zaliSign('tag')}</span>
                    <span class="ps-row-body">
                        <span class="ps-label">Ник для тебя</span>
                        <span class="ps-nick-edit">
                            <input class="ps-input" type="text" maxlength="40" autocomplete="off" spellcheck="false" data-ps-nick value="${this.esc(nick)}" placeholder="${this.esc(login)}">
                            <button class="ps-btn ps-btn-main" type="button" data-ps-action="nick-save">ОК</button>
                        </span>
                        <span class="ps-hint">Виден только тебе. Пустое поле вернёт обычное имя.</span>
                    </span>
                </div>`);
            } else {
                rows.push(this.profileSideRow(
                    'tag',
                    'Ник для тебя',
                    `<span class="ps-value${nick ? '' : ' is-muted'}">${this.esc(nick || 'Не задан')}</span>`,
                    `<button class="ps-link-btn" type="button" data-ps-action="nick-edit">${nick ? 'Изменить' : 'Задать'}</button>`,
                ));
            }
        }
        if (!data.isSelf) {
            const safetyRow = this.profileSafetyRowHTML?.(state, login);
            if (safetyRow) rows.push(safetyRow);
        }
        const registered = this.profileSideDateLabel(data.registeredAt);
        if (registered) {
            const tenure = this.profileSideTenure(data.registeredAt);
            rows.push(this.profileSideRow(
                'calendar',
                'В Zali с',
                `<span class="ps-value">${this.esc(registered)}</span>`,
                tenure ? `<span class="ps-meta">${this.esc(tenure)}</span>` : '',
            ));
        }
        return rows.length ? `<section class="ps-card ps-facts">${rows.join('')}</section>` : '';
    }

    renderProfileSideAbout(state, data) {
        const bio = String(data.bio || '').trim();
        if (!bio) return '';
        // Длинное описание свёрнуто на 5 строк: колонка остаётся обзорной.
        const long = bio.length > 220 || bio.split('\n').length > 5;
        const clamped = long && !state.aboutExpanded;
        return `<section class="ps-card">
            <h3 class="ps-title">О себе</h3>
            <p class="ps-bio${clamped ? ' is-clamped' : ''}">${this.esc(bio)}</p>
            ${long ? `<button class="ps-link-btn" type="button" data-ps-action="about-toggle">${state.aboutExpanded ? 'Свернуть' : 'Показать полностью'}</button>` : ''}
        </section>`;
    }

    renderProfileSideLinks(data) {
        const logos = (Array.isArray(data.links) ? data.links : []).map(link => this.siteLogoHTML(link.url)).filter(Boolean);
        if (!logos.length) return '';
        return `<section class="ps-card"><h3 class="ps-title">Ссылки</h3><div class="ps-sites">${logos.join('')}</div></section>`;
    }

    renderProfileSideGames(state, data, login) {
        const games = Array.isArray(data?.games) ? data.games.filter(game => String(game?.name || '').trim()) : [];
        if (!games.length) return '';
        // Сеансы присылает только новый сервер; без них показывать нечего, кроме списка.
        const scalable = games.some(game => Array.isArray(game.sessions));
        if (scalable && this.profileGamesView() === 'scale') return this.renderGameScale(games, this.gameActivityFor?.(login));
        const head = this.profileGamesHeadHTML(scalable ? 'list' : '');
        const now = this.gameActivityFor?.(login);
        const sorted = this.profileGamesByRecency(games, now);
        const shown = state.gamesExpanded ? sorted : sorted.slice(0, ZaliInterface.PROFILE_SIDE_GAMES_SHOWN);
        const rows = shown.map(game => {
            const live = !!now && String(now.name || '').toLowerCase() === String(game.name).toLowerCase();
            const meta = [this.profileSideGameWhen(game.lastPlayed), this.profileSideGameTime(game.seconds)].filter(Boolean).join(' · ');
            return `<div class="ps-game">
                ${this.profileGameTileHTML(game.name)}
                <span class="ps-row-body"><span class="ps-value">${this.esc(game.name)}</span><span class="ps-meta-line">${this.esc(meta)}</span></span>
                ${live ? '<span class="ps-live">сейчас</span>' : ''}
            </div>`;
        }).join('');
        const more = games.length > ZaliInterface.PROFILE_SIDE_GAMES_SHOWN
            ? `<button class="ps-link-btn" type="button" data-ps-action="games-toggle">${state.gamesExpanded ? 'Свернуть' : `Ещё ${games.length - ZaliInterface.PROFILE_SIDE_GAMES_SHOWN}`}</button>`
            : '';
        return `<section class="ps-card">${head}<div class="ps-games">${rows}</div>${more}</section>`;
    }

    renderProfileSideEditor(state) {
        const draft = state.draft || { bio: '', links: [], accentColor: '' };
        const max = ZaliInterface.PROFILE_SIDE_MAX_LINKS;
        const linkRows = draft.links.map((link, index) => `<div class="ps-link-row">
            <input class="ps-input" type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://…" data-ps-link="${this.esc(String(index))}" value="${this.esc(link.url)}">
            <button class="ps-icon-btn" type="button" data-ps-action="link-remove" data-ps-index="${this.esc(String(index))}" title="Убрать ссылку" aria-label="Убрать ссылку">×</button>
        </div>`).join('');
        return `<section class="ps-card ps-editor">
            <label class="ps-title" for="psBio">О себе</label>
            <textarea class="ps-input ps-textarea" id="psBio" rows="5" maxlength="${this.esc(String(ZaliInterface.PROFILE_SIDE_MAX_BIO))}" data-ps-bio placeholder="Пара слов о себе">${this.esc(draft.bio)}</textarea>
            <span class="ps-hint" data-ps-bio-count>${draft.bio.length} / ${ZaliInterface.PROFILE_SIDE_MAX_BIO}</span>
            <h3 class="ps-title">Ссылки</h3>
            <span class="ps-hint">Покажутся значком сайта — без адреса и подписи.</span>
            ${linkRows}
            <button class="ps-btn" type="button" data-ps-action="link-add"${draft.links.length >= max ? ' disabled' : ''}>Добавить ссылку</button>
            ${state.error ? `<p class="ps-error" role="alert">${this.esc(state.error)}</p>` : ''}
        </section>`;
    }

    renderProfileSideBody(state) {
        // Профиль группы или канала — та же колонка, свои секции (spaces.js).
        if (state.spaceId) return this.renderSpaceProfileBody(state);
        const login = state.username;
        const data = state.data;
        const isSelf = !!data?.isSelf || login.toLowerCase() === String(this.myName?.() || '').toLowerCase();
        let content = '';
        if (state.error && !data) {
            content = `<p class="ps-empty">${this.esc(state.error)}</p>`;
        } else if (data) {
            const hasAbout = !!String(data.bio || '').trim();
            const hasLinks = (Array.isArray(data.links) ? data.links : []).some(link => this.siteHostOf(link.url));
            content = this.renderProfileSideFacts(state, data, login)
                + (state.editing
                    ? this.renderProfileSideEditor(state)
                    : this.renderProfileSideAbout(state, data) + this.renderProfileSideLinks(data))
                + (isSelf && !state.editing && !hasAbout && !hasLinks
                    ? '<p class="ps-empty">Здесь пока пусто. Нажми «Редактировать» — добавь описание и ссылки.</p>'
                    : '');
        }
        const games = data ? this.renderProfileSideGames(state, data, login) : '';
        const footer = state.editing
            ? `<div class="ps-footer">
                <button class="ps-btn" type="button" data-ps-action="cancel"${state.saving ? ' disabled' : ''}>Отмена</button>
                <button class="ps-btn ps-btn-main" type="button" data-ps-action="save"${state.saving ? ' disabled' : ''}>${state.saving ? 'Сохраняю…' : 'Сохранить'}</button>
            </div>`
            : '';
        const about = `${this.renderProfileSideHero(state, data, login, isSelf)}<div class="ps-content">${content}</div>`;
        if (!games) return `<div class="ps-scroll">${about}</div>${footer}`;
        // Профиль стоит на месте, а «Недавно играл» при прокрутке поднимается поверх него.
        // Форма редактирования прокручивается: иначе карточка закрыла бы её поля.
        return `<div class="ps-scroll"><div class="ps-under${state.editing ? '' : ' is-pinned'}">${about}</div><div class="ps-over">${games}</div></div>${footer}`;
    }

    /**
     * Где прилипает профиль под карточкой игр. Обычно — у верха колонки; если он выше неё,
     * сперва долистывается до своего конца, оставляя место под начало карточки.
     */
    watchProfileUnder(host) {
        if (typeof ResizeObserver !== 'function') return;
        const under = host.querySelector('.ps-under.is-pinned');
        if (this._psUnder === under) return;
        this._psUnder = under;
        this._psUnderObserver?.disconnect();
        if (!under) return;
        const scroller = under.parentElement;
        this._psUnderObserver = new ResizeObserver(() => {
            const top = scroller.clientHeight - under.offsetHeight - ZaliInterface.PROFILE_SIDE_GAMES_PEEK_PX;
            under.style.top = `${Math.min(0, top)}px`;
        });
        this._psUnderObserver.observe(under);
        this._psUnderObserver.observe(scroller);
    }

    renderProfileSide() {
        const host = document.getElementById('profileSide');
        if (!host) return;
        const state = this.profileSideState();
        const wasOpen = !host.hidden;
        if (!state.open) {
            if (wasOpen) {
                host.hidden = true;
                host.innerHTML = '';
                host.classList.remove('is-entering');
            }
            this.syncGameTip();
            document.body.classList.remove('profile-side-open');
            return;
        }
        this.bindProfileSideEvents(host);
        // Фокус и выделение переживают перерисовку: setHTMLIfChanged пишет в DOM, только
        // если разметка изменилась, но состав формы (добавили ссылку) меняет её целиком.
        const focused = host.contains(document.activeElement) ? document.activeElement : null;
        const focusKey = !focused ? ''
            : focused.hasAttribute('data-ps-bio') ? 'bio'
            : focused.hasAttribute('data-ps-nick') ? 'nick'
            : focused.hasAttribute('data-ps-link') ? `link:${focused.getAttribute('data-ps-link')}` : '';
        const selection = focused && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd] : null;
        const scroller = host.querySelector('.ps-scroll');
        const scrollTop = scroller ? scroller.scrollTop : 0;
        host.hidden = false;
        if (!wasOpen) {
            // Появилась сама — мягко выезжает; смена содержимого внутри анимаций не запускает.
            host.classList.add('is-entering');
            setTimeout(() => host.classList.remove('is-entering'), 260);
        }
        this.setHTMLIfChanged(host, this.renderProfileSideBody(state));
        this.syncGameTip();
        this.watchProfileUnder(host);
        document.body.classList.add('profile-side-open');
        const nextScroller = host.querySelector('.ps-scroll');
        if (nextScroller && scrollTop) nextScroller.scrollTop = scrollTop;
        if (focusKey) {
            const selector = focusKey === 'bio' ? '[data-ps-bio]' : focusKey === 'nick' ? '[data-ps-nick]' : `[data-ps-link="${focusKey.slice(5)}"]`;
            const next = host.querySelector(selector);
            if (next && next !== document.activeElement) {
                next.focus({ preventScroll: true });
                if (selection && typeof next.setSelectionRange === 'function') next.setSelectionRange(selection[0], selection[1]);
            }
        }
    }

    // ------------------------------------------------------------
    // События
    // ------------------------------------------------------------

    bindProfileSideEvents(host) {
        if (host._psBound) return;
        host._psBound = true;
        this.bindGameScaleEvents(host);
        host.addEventListener('click', (event) => {
            const button = event.target.closest('[data-ps-action]');
            if (!button || !host.contains(button)) return;
            this.handleProfileSideAction(button.getAttribute('data-ps-action'), button);
        });
        // Tab на кнопку, которую накрыла карточка игр: возвращаем прокрутку, чтобы её было видно.
        host.addEventListener('focusin', (event) => {
            const under = event.target.closest('.ps-under.is-pinned');
            if (under && event.target.matches(':focus-visible')) under.parentElement.scrollTop = 0;
        });
        host.addEventListener('input', (event) => {
            const target = event.target;
            const state = this.profileSideState();
            if (target.hasAttribute('data-ps-bio') && state.draft) {
                const value = target.value.slice(0, ZaliInterface.PROFILE_SIDE_MAX_BIO);
                this.S.profileSide = { ...state, draft: { ...state.draft, bio: value } };
                const counter = host.querySelector('[data-ps-bio-count]');
                if (counter) counter.textContent = `${value.length} / ${ZaliInterface.PROFILE_SIDE_MAX_BIO}`;
            } else if (target.hasAttribute('data-ps-link') && state.draft) {
                const index = Number(target.getAttribute('data-ps-link'));
                const links = state.draft.links.map(link => ({ ...link }));
                if (links[index]) links[index].url = target.value;
                this.S.profileSide = { ...state, draft: { ...state.draft, links } };
            }
        });
        host.addEventListener('keydown', (event) => {
            if (event.target.hasAttribute?.('data-ps-nick')) {
                if (event.key === 'Enter') { event.preventDefault(); this.handleProfileSideAction('nick-save'); }
                else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.setProfileSideState({ nickEditing: false }); }
            }
        });
        // Esc закрывает колонку, если фокус не в поле и поверх нет окна.
        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape' || !this.profileSideState().open) return;
            const active = document.activeElement;
            if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
            if (document.querySelector('.coin-transfer-modal, .modal-overlay.visible, .server-modal.visible')) return;
            this.closeProfileSide();
        });
    }

    async copyProfileSideLogin() {
        const login = this.profileSideState().username;
        if (!login) return;
        try {
            await navigator.clipboard.writeText(login);
        } catch (e) {
            return;
        }
        this.setProfileSideState({ copied: true });
        setTimeout(() => {
            if (this.profileSideState().copied) this.setProfileSideState({ copied: false });
        }, 1400);
    }

    handleProfileSideAction(action, element) {
        if (String(action || '').startsWith('sp-')) { this.handleSpaceProfileAction(action, element); return; }
        const state = this.profileSideState();
        switch (action) {
            case 'close': this.closeProfileSide(); break;
            case 'avatar': this.openAvatarPicker?.(); break;
            case 'edit': this.startProfileSideEditing(); break;
            case 'cancel': this.cancelProfileSideEditing(); break;
            case 'save': void this.saveProfileSide(); break;
            case 'copy-login': void this.copyProfileSideLogin(); break;
            case 'safety': void this.showSafetyNumberDialog?.(state.username); break;
            case 'about-toggle': this.setProfileSideState({ aboutExpanded: !state.aboutExpanded }); break;
            case 'games-toggle': this.setProfileSideState({ gamesExpanded: !state.gamesExpanded }); break;
            case 'games-view': this.setProfileGamesView(element?.getAttribute('data-ps-view')); break;
            case 'games-cut': this.toggleProfileGamesCut(); break;
            case 'games-zoom': this.zoomProfileGames(Number(element?.getAttribute('data-ps-zoom'))); break;
            case 'write': {
                // Тот же путь, что у ссылки на профиль: режим «ЛС», контакт, диалог.
                const name = state.username;
                this.setNavMode?.('dm');
                this.ensureContact?.(name);
                this.switchChat(name);
                // Телефон: колонка закрывает чат собой — убрать, чтобы диалог был виден.
                if (this.isMobileLayout?.()) this.closeProfileSide();
                else this.renderProfileSide();
                break;
            }
            case 'nick-edit':
                this.setProfileSideState({ nickEditing: true });
                requestAnimationFrame(() => {
                    const input = document.querySelector('#profileSide [data-ps-nick]');
                    input?.focus?.();
                    input?.select?.();
                });
                break;
            case 'nick-save': {
                const input = document.querySelector('#profileSide [data-ps-nick]');
                this.setProfileSideState({ nickEditing: false });
                this.setLocalNickname(state.username, input ? input.value : '');
                // Имя в колонке — тоже «ник»: перерисовать с новым значением.
                this.renderProfileSide();
                break;
            }
            case 'link-add': {
                if (!state.draft || state.draft.links.length >= ZaliInterface.PROFILE_SIDE_MAX_LINKS) break;
                this.setProfileSideState({ draft: { ...state.draft, links: [...state.draft.links, { url: '' }] } });
                requestAnimationFrame(() => {
                    const inputs = document.querySelectorAll('#profileSide [data-ps-link]');
                    inputs[inputs.length - 1]?.focus?.();
                });
                break;
            }
            case 'link-remove': {
                if (!state.draft) break;
                const index = Number(element?.getAttribute('data-ps-index'));
                this.setProfileSideState({ draft: { ...state.draft, links: state.draft.links.filter((_, i) => i !== index) } });
                break;
            }
            default: break;
        }
    }
});
