// --- ZaliInterface: галочки у пользователей и серверов. ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Два уровня (server/src/badges.rs): `verified` — обычная, серая; `developer` — золотая,
// для разработчиков. Выдаёт только оператор (scripts/badge_ctl.py), сам пользователь ни
// получить, ни подделать значок не может: имя в профиле значка не даёт, галочку рисует
// клиент по справочнику сервера.
//
// Справочник — одна маленькая карта `{users:{имя в нижнем регистре: уровень}, servers:{id: уровень}}`
// (`GET /api/badges`), а не поле в каждом ответе: значков единицы. Клиент держит её в памяти
// и в localStorage (первая отрисовка после запуска уже с галочками), обновляет на входе,
// на каждом реконнекте и по событию `badges_changed`. Старый сервер маршрута не знает (404) —
// тогда значков просто нет.
//
// Галочка — не «знак» из signs.js: знак — иллюстрация без своих цветов на плитке, а здесь
// цветной маркер в строке текста, как точка присутствия. Рисует её `badgeHTML()` — одно место
// на все экраны; в разметку имён она вставляется сразу после текста имени.
ZaliMixin(ZaliInterface, class {

    static get BADGE_STORAGE_KEY() { return 'zali_badges_v1'; }

    static get BADGE_TIERS() { return ['verified', 'developer']; }

    // ---- Справочник ----

    badgeDirectory() {
        if (!this._badges) {
            let stored = null;
            try { stored = JSON.parse(localStorage.getItem(ZaliInterface.BADGE_STORAGE_KEY) || 'null'); } catch (e) { /* пусто */ }
            this._badges = this.normalizeBadges(stored);
        }
        return this._badges;
    }

    /** Только известные уровни, ключи пользователей — в нижнем регистре. Чужой мусор отбрасывается. */
    normalizeBadges(raw) {
        const tiers = ZaliInterface.BADGE_TIERS;
        const pick = (map, lower) => {
            const out = {};
            if (map && typeof map === 'object' && !Array.isArray(map)) {
                for (const [key, tier] of Object.entries(map)) {
                    if (tiers.includes(tier) && key) out[lower ? String(key).toLowerCase() : String(key)] = tier;
                }
            }
            return out;
        };
        return { users: pick(raw?.users, true), servers: pick(raw?.servers, false) };
    }

    /** `'verified' | 'developer' | ''` для `kind` = `'user'` | `'server'`. */
    badgeTier(kind, key) {
        const id = String(key || '').trim();
        if (!id) return '';
        const dir = this.badgeDirectory();
        return kind === 'server' ? (dir.servers[id] || '') : (dir.users[id.toLowerCase()] || '');
    }

    badgeLabel(kind, tier) {
        if (kind === 'server') return tier === 'developer' ? 'Сервер разработчиков Zali' : 'Подтверждённый сервер';
        return tier === 'developer' ? 'Разработчик Zali' : 'Подтверждённый аккаунт';
    }

    /**
     * Разметка галочки или пустая строка. `corner` — угловая метка на аватарке (лента серверов).
     * Рисунок — общий спрайт `#vb-mark` в index.html (волнистая розетка и галочка): в строках только
     * `<use>`. Цвета задаёт `.vbadge--<уровень>` в style.css.
     */
    badgeHTML(kind, key, { corner = false } = {}) {
        const tier = this.badgeTier(kind, key);
        if (!tier) return '';
        const label = this.badgeLabel(kind, tier);
        return `<span class="vbadge vbadge--${this.esc(tier)}${corner ? ' vbadge--corner' : ''}" role="img" aria-label="${this.esc(label)}" title="${this.esc(label)}"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="#vb-mark"/></svg></span>`;
    }

    // ---- Загрузка и обновление ----

    // Из onGameActivityConnected: вход и каждый реконнект.
    badgesOnConnected() {
        void this.loadBadges();
    }

    handleBadgesRealtime() {
        void this.loadBadges();
    }

    async loadBadges() {
        let data = null;
        try {
            const res = await this.apiFetch('/api/badges');
            if (!res.ok) return;
            data = await res.json();
        } catch (e) {
            this.trace?.(`loadBadges failed: ${e?.message || e}`);
            return;
        }
        const next = this.normalizeBadges(data);
        if (JSON.stringify(next) === JSON.stringify(this.badgeDirectory())) return;
        this._badges = next;
        try { localStorage.setItem(ZaliInterface.BADGE_STORAGE_KEY, JSON.stringify(next)); } catch (e) { /* квота */ }
        this.onBadgesChanged();
    }

    /** Имя собеседника в шапке лички: текст + галочка. Единственное место записи `#chatHdrName` для лички. */
    setChatHdrPeerName(name, peer) {
        const el = document.getElementById('chatHdrName');
        if (!el) return;
        // Имя — в отдельном span с обрезкой «…»: голый текст в flex-строке шапки
        // переносился на несколько строк и выталкивал подпись («в сети») за экран.
        // Через setHTMLIfChanged, а не голый innerHTML: иначе его кеш сигнатур
        // помнит разметку канала, и возврат в тот же канал считался «уже
        // нарисованным» — ник собеседника оставался в шапке канала.
        const badge = peer ? this.badgeHTML('user', peer) : '';
        this.setHTMLIfChanged(el, `<span class="chat-hdr-peer">${this.esc(name)}</span>${badge || ''}`);
    }

    /** Справочник изменился: перерисовать всё, где стоят имена. */
    onBadgesChanged() {
        this.renderContacts?.();
        if (this.S.navMode === 'servers') {
            const server = this.currentServer?.();
            if (server) this.renderServerChatHeader?.(server, this.currentChannel?.());
            this.renderServerRails?.();
        } else if (this.S.current) {
            this.setChatHdrPeerName(this.contactDisplayName(this.S.current), this.S.current);
        }
        this.scheduleRenderMessages?.();
    }
});
