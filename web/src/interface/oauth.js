// --- ZaliInterface: «Войти через Zali» для сторонних сайтов (сервер — server/src/oauth.rs). ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Сайт отправляет человека на {API}/oauth/authorize; сервер проверяет приложение и
// перенаправляет сюда: msg.zalikus.org/web/?oauth=<исходный запрос>. Запрос запоминается
// до входа (переживает регистрацию), после входа показывается экран согласия
// «Войти в … через Zali», решение уходит POST /api/oauth/authorize, а страница
// переходит на адрес, который вернул сервер (сайт получает code или access_denied).
//
// Повторный вход в то же приложение с тем же набором данных — без вопроса, сразу назад
// (как у Google), если сайт не попросил prompt=consent.
//
// Настройки: «Аккаунт → Вход через Zali» — куда человек входил, с отзывом доступа;
// «Для разработчиков → Свои приложения» — регистрация приложений (client_id, секрет).
//
// В нативных оболочках `?oauth=` не появляется: сайт открывают в браузере.

const ZALI_PENDING_OAUTH_KEY = 'zali_pending_oauth_v1';

ZaliMixin(ZaliInterface, class {

    oauthDiscoveryUrl() {
        let base = '';
        try { base = String(this.getApiBaseUrl() || '').replace(/\/+$/, ''); } catch (e) { base = ''; }
        return `${base || 'https://msgs.zalikus.org'}/.well-known/openid-configuration`;
    }

    oauthRoute(path) {
        return `/api/oauth${path}`;
    }

    oauthIcon(name) {
        const attrs = 'viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"';
        const icons = {
            person: `<svg ${attrs}><circle cx="12" cy="8.5" r="3.6"/><path d="M4.8 20c.7-3.7 3.6-5.9 7.2-5.9s6.5 2.2 7.2 5.9"/></svg>`,
            id: `<svg ${attrs}><rect x="3.5" y="5.5" width="17" height="13" rx="2.6"/><circle cx="9" cy="11" r="2"/><path d="M6.2 15.5c.5-1.4 1.5-2.1 2.8-2.1s2.3.7 2.8 2.1M14 10h3.5M14 13.5h2.5"/></svg>`,
            mail: this.flowIcon?.('mail') || '',
            link: `<svg ${attrs}><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>`,
            app: `<svg ${attrs}><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M9 12h6M12 9v6"/></svg>`,
        };
        return icons[name] || '';
    }

    // ── Запрос из адреса ─────────────────────────────────────────────────

    /** `?oauth=<запрос>`: запоминаем до входа и чистим адрес. */
    captureOAuthRequest() {
        try {
            if (!/^https?:$/i.test(location.protocol)) return;
            const params = new URLSearchParams(location.search);
            const raw = params.get('oauth');
            if (raw === null) return;
            params.delete('oauth');
            const query = params.toString();
            history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash || ''}`);
            const request = new URLSearchParams(raw);
            if (!request.get('client_id') || !request.get('redirect_uri')) return;
            sessionStorage.setItem(ZALI_PENDING_OAUTH_KEY, request.toString());
        } catch (e) { /* без sessionStorage вход через Zali не продолжится сам */ }
    }

    takePendingOAuthRequest() {
        try {
            const raw = sessionStorage.getItem(ZALI_PENDING_OAUTH_KEY);
            sessionStorage.removeItem(ZALI_PENDING_OAUTH_KEY);
            return raw ? new URLSearchParams(raw) : null;
        } catch (e) {
            return null;
        }
    }

    /** Зовётся из scheduleDeepLinkConsume при каждой перерисовке входа: один раз, когда сессия есть. */
    scheduleOAuthConsent() {
        if (!this.S.session?.token || this.S.session?.guest || this._oauthTimer || this._oauthConsent) return;
        let pending = false;
        try { pending = !!sessionStorage.getItem(ZALI_PENDING_OAUTH_KEY); } catch (e) { /* нет хранилища */ }
        if (!pending) return;
        this._oauthTimer = setTimeout(() => {
            this._oauthTimer = 0;
            const request = this.takePendingOAuthRequest();
            if (request) void this.openOAuthConsent(request);
        }, 300);
    }

    // ── Экран согласия ───────────────────────────────────────────────────

    async openOAuthConsent(request) {
        // Экран согласия в чужой рамке — классический clickjacking: не показываем вовсе.
        let framed = false;
        try { framed = window.top !== window.self; } catch (e) { framed = true; }
        if (framed) return;
        const fields = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'nonce', 'prompt'];
        const params = {};
        fields.forEach((key) => { const v = request.get(key); if (v !== null) params[key] = v; });
        const state = { params, info: null, error: '', busy: false, overlay: null, leaving: '' };
        this._oauthConsent = state;
        let info = null;
        try {
            const res = await this.apiFetch(`${this.oauthRoute('/authorize/info')}?${request.toString()}`, { timeoutMs: 12000 });
            const data = await res.json().catch(() => null);
            if (!res.ok) {
                state.error = data?.message || (res.status === 401 ? 'Войдите в Zali и откройте ссылку ещё раз.' : 'Сервер не принял запрос входа.');
            } else {
                info = data;
            }
        } catch (e) {
            state.error = this.networkErrorText?.(e, 'Не удалось связаться с сервером') || 'Не удалось связаться с сервером';
        }
        state.info = info;
        const prompt = String(params.prompt || '');
        if (info?.granted && !/\bconsent\b/.test(prompt)) {
            // Уже разрешали то же самое — сразу назад, но с понятной заставкой.
            this.renderOAuthConsentShell(state);
            await this.decideOAuth(true);
            return;
        }
        if (!info && /\bnone\b/.test(prompt)) {
            this._oauthConsent = null;
            return;
        }
        this.renderOAuthConsentShell(state);
        if (info && /\bnone\b/.test(prompt)) await this.decideOAuth(false);
    }

    renderOAuthConsentShell(state) {
        const host = document.querySelector('.main') || document.body;
        state.overlay?.remove();
        const overlay = document.createElement('div');
        overlay.className = 'coin-transfer-modal oauth-consent';
        overlay.innerHTML = `<div class="coin-transfer-box oauth-consent-box" role="dialog" aria-modal="true" aria-labelledby="oauthConsentTitle"></div>`;
        state.overlay = overlay;
        overlay.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-oauth]');
            if (!btn || btn.disabled || state.busy) return;
            if (btn.dataset.oauth === 'allow') void this.decideOAuth(true);
            else if (btn.dataset.oauth === 'deny') void this.decideOAuth(false);
            else if (btn.dataset.oauth === 'close') this.closeOAuthConsent();
        });
        overlay.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !state.busy) {
                e.preventDefault();
                e.stopPropagation();
                if (state.info) void this.decideOAuth(false);
                else this.closeOAuthConsent();
            }
        });
        host.appendChild(overlay);
        this.renderOAuthConsent();
    }

    renderOAuthConsent() {
        const state = this._oauthConsent;
        const box = state?.overlay?.querySelector('.oauth-consent-box');
        if (!box) return;
        const esc = (v) => this.esc(String(v ?? ''));
        const info = state.info;
        if (state.leaving) {
            box.innerHTML = `
                <div class="oauth-consent-leaving" role="status">
                    <span class="oauth-consent-spinner" aria-hidden="true"></span>
                    <h2 id="oauthConsentTitle">Возвращаем на ${esc(state.leaving)}</h2>
                </div>`;
            return;
        }
        if (!info) {
            box.innerHTML = `
                <div class="coin-transfer-head">
                    <h2 id="oauthConsentTitle">Не удалось войти через Zali</h2>
                </div>
                <p class="email-dialog-text">${esc(state.error)}</p>
                <div class="coin-transfer-actions"><button class="auth-btn primary" type="button" data-oauth="close">Понятно</button></div>`;
            box.querySelector('[data-oauth="close"]')?.focus();
            return;
        }
        const client = info.client || {};
        const shared = info.shared || {};
        const scopes = Array.isArray(info.scopes) ? info.scopes : [];
        const me = this.myName();
        const appInitial = String(client.name || '?').trim().charAt(0).toUpperCase() || '?';
        const rows = [];
        if (scopes.includes('profile')) {
            const name = shared.name && shared.name !== me ? ` · ${shared.name}` : '';
            rows.push(this.oauthScopeRow('person', 'Ник, имя и аватар', `@${me}${name}`));
        }
        if (scopes.includes('email')) {
            rows.push(shared.email
                ? this.oauthScopeRow('mail', 'Почта', shared.email)
                : this.oauthScopeRow('mail', 'Почта', 'Не привязана — не передадим', true));
        }
        if (!scopes.includes('profile')) {
            rows.push(this.oauthScopeRow('id', 'Идентификатор аккаунта', 'Без ника и имени — только чтобы узнать вас в следующий раз'));
        }
        const homepage = client.homepage ? `<a class="oauth-consent-site" href="${esc(client.homepage)}" target="_blank" rel="noopener noreferrer">${esc(client.redirectHost || client.homepage)}</a>` : `<span class="oauth-consent-site">${esc(client.redirectHost)}</span>`;
        box.innerHTML = `
            <div class="oauth-consent-pair" aria-hidden="true">
                <span class="oauth-app-tile">${esc(appInitial)}</span>
                <span class="oauth-consent-bond">${this.oauthIcon('link')}</span>
                <span class="oauth-me-tile">${this.renderAvatarHTML ? this.renderAvatarHTML(me, 'oauth-me-img') : esc(me.charAt(0).toUpperCase())}</span>
            </div>
            <div class="oauth-consent-head">
                <h2 id="oauthConsentTitle">Войти в ${/[«»"]/.test(client.name || '') ? esc(client.name) : `«${esc(client.name)}»`} через Zali</h2>
                <p>${homepage} · приложение @${esc(client.owner)}</p>
            </div>
            <div class="oauth-scope-list">${rows.join('')}</div>
            <p class="oauth-consent-note">Переписка, контакты, ключи и монеты не передаются. Отозвать доступ можно в Настройки → Аккаунт → «Вход через Zali».</p>
            <div class="email-dialog-error${state.error ? ' is-shown' : ''}" role="alert">${esc(state.error)}</div>
            <div class="coin-transfer-actions oauth-consent-actions">
                <button class="btn-flat" type="button" data-oauth="deny"${state.busy ? ' disabled' : ''}>Отмена</button>
                <button class="auth-btn primary" type="button" data-oauth="allow"${state.busy ? ' disabled' : ''}>${state.busy ? 'Входим…' : (me.length <= 10 ? `Продолжить как ${esc(me)}` : 'Продолжить')}</button>
            </div>`;
        if (!this.isMobileLayout?.()) box.querySelector('[data-oauth="allow"]')?.focus({ preventScroll: true });
    }

    oauthScopeRow(icon, title, value, muted = false) {
        return `
            <div class="email-row oauth-scope-row">
                <span class="email-row-icon${muted ? ' is-warn' : ''}">${this.oauthIcon(icon)}</span>
                <div class="email-row-text">
                    <strong>${this.esc(title)}</strong>
                    <span>${this.esc(value)}</span>
                </div>
            </div>`;
    }

    async decideOAuth(approve) {
        const state = this._oauthConsent;
        if (!state || state.busy) return;
        state.busy = true;
        state.error = '';
        this.renderOAuthConsent();
        try {
            const res = await this.apiFetch(this.oauthRoute('/authorize'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...state.params, approve: !!approve }),
                timeoutMs: 12000,
            });
            const data = await res.json().catch(() => null);
            if (!res.ok || !data?.redirect) throw new Error(data?.message || 'Сервер не принял решение. Попробуйте ещё раз.');
            let host = '';
            try { host = new URL(data.redirect).host || state.info?.client?.redirectHost || ''; } catch (e) { host = state.info?.client?.redirectHost || ''; }
            state.leaving = host || 'сайт';
            state.busy = true;
            this.renderOAuthConsent();
            this.addLogEntry?.({ type: approve ? 'SUCCESS' : 'INFO', msg: approve ? `Вход через Zali: ${state.info?.client?.name || ''}` : 'Вход через Zali отменён', ts: new Date().toLocaleTimeString() });
            location.assign(data.redirect);
        } catch (e) {
            state.busy = false;
            state.error = String(e?.message || e || 'Не получилось');
            this.renderOAuthConsent();
        }
    }

    closeOAuthConsent() {
        const state = this._oauthConsent;
        if (!state) return;
        this._oauthConsent = null;
        state.overlay?.remove();
    }

    // ── Настройки ────────────────────────────────────────────────────────

    /** Зовётся при открытии настроек. */
    refreshOAuthSettings() {
        const signedIn = !!this.S.session?.token && !this.S.session?.guest;
        ['oauthGrantsCard', 'oauthAppsCard'].forEach((id) => {
            const card = document.getElementById(id);
            if (card) card.hidden = !signedIn;
        });
        this.bindOAuthSettingsEvents();
        if (!signedIn) return;
        this.renderOAuthSettings();
        void this.loadOAuthSettings();
    }

    async loadOAuthSettings() {
        const user = this.myName();
        const get = async (path) => {
            const res = await this.apiFetch(this.oauthRoute(path), { timeoutMs: 10000 });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
        };
        try {
            const [grants, clients] = await Promise.all([get('/grants'), get('/clients')]);
            if (this.myName() !== user) return;
            this.S.oauth = { grants: grants?.grants || [], clients: clients?.clients || [] };
        } catch (e) {
            this.trace?.(`loadOAuthSettings failed error=${e?.message || e}`);
            // Сервер старше этой функции (404) — карточки остаются пустыми и скрываются.
            this.S.oauth = this.S.oauth || null;
        }
        this.renderOAuthSettings();
    }

    oauthAgo(secs) {
        const diff = Math.max(0, Date.now() / 1000 - Number(secs || 0));
        if (diff < 3600) return 'только что';
        if (diff < 86400) return `${Math.floor(diff / 3600)} ч назад`;
        return `${Math.floor(diff / 86400)} дн. назад`;
    }

    oauthScopeLabel(scopes) {
        const names = [];
        if (scopes.includes('profile')) names.push('профиль');
        if (scopes.includes('email')) names.push('почта');
        if (!names.length) names.push('только идентификатор');
        return names.join(', ');
    }

    renderOAuthSettings() {
        const grantsHost = document.getElementById('oauthGrants');
        const appsHost = document.getElementById('oauthApps');
        const data = this.S.oauth;
        const esc = (v) => this.esc(String(v ?? ''));
        const initialTile = (name) => `<span class="email-row-icon oauth-row-tile">${esc(String(name || '?').trim().charAt(0).toUpperCase() || '?')}</span>`;
        if (grantsHost) {
            // Пока ответа нет — тишина (§2 п. 3 гайдлайнов).
            const html = !data ? '' : data.grants.length ? data.grants.map((g) => {
                let host = '';
                try { host = g.homepage ? new URL(g.homepage).host : ''; } catch (e) { host = ''; }
                return `
                    <div class="email-row">
                        ${initialTile(g.name)}
                        <div class="email-row-text">
                            <strong>${esc(g.name)}</strong>
                            <span>${host ? `${esc(host)} · ` : ''}${esc(this.oauthScopeLabel(g.scopes || []))} · вход ${esc(this.oauthAgo(g.lastUsedAt))}</span>
                        </div>
                        <button class="btn-flat email-btn" type="button" data-oauth-revoke="${esc(g.clientId)}" data-oauth-name="${esc(g.name)}">Отозвать</button>
                    </div>`;
            }).join('') : `
                <div class="email-row">
                    <span class="email-row-icon">${this.oauthIcon('link')}</span>
                    <div class="email-row-text">
                        <strong>Пока ни одного сайта</strong>
                        <span>Когда войдёте куда-нибудь кнопкой «Войти через Zali», сайт появится здесь.</span>
                    </div>
                </div>`;
            this.setHTMLIfChanged ? this.setHTMLIfChanged(grantsHost, html) : (grantsHost.innerHTML = html);
        }
        if (appsHost) {
            const list = !data ? '' : data.clients.map((c) => `
                <div class="email-row oauth-app-row">
                    ${initialTile(c.name)}
                    <div class="email-row-text">
                        <strong>${esc(c.name)}</strong>
                        <span><code class="oauth-client-id">${esc(c.clientId)}</code> · ${c.public ? 'публичное, PKCE' : 'с секретом'}</span>
                        <span class="oauth-app-uris">${(c.redirectUris || []).map(esc).join('<br>')}</span>
                    </div>
                    <div class="oauth-app-actions">
                        <button class="btn-flat email-btn" type="button" data-oauth-app="copy" data-id="${esc(c.clientId)}">ID</button>
                        <button class="btn-flat email-btn" type="button" data-oauth-app="edit" data-id="${esc(c.clientId)}">Изменить</button>
                        ${c.public ? '' : `<button class="btn-flat email-btn" type="button" data-oauth-app="secret" data-id="${esc(c.clientId)}">Секрет</button>`}
                        <button class="btn-flat email-btn" type="button" data-oauth-app="delete" data-id="${esc(c.clientId)}">Удалить</button>
                    </div>
                </div>`).join('');
            const html = !data ? '' : `${list}
                <button class="auth-btn primary email-link-btn" type="button" data-oauth-app="create">Зарегистрировать приложение</button>`;
            this.setHTMLIfChanged ? this.setHTMLIfChanged(appsHost, html) : (appsHost.innerHTML = html);
        }
    }

    bindOAuthSettingsEvents() {
        const grantsHost = document.getElementById('oauthGrants');
        if (grantsHost && !grantsHost.dataset.bound) {
            grantsHost.dataset.bound = '1';
            grantsHost.addEventListener('click', async (e) => {
                const btn = e.target.closest('[data-oauth-revoke]');
                if (!btn || btn.disabled) return;
                const ok = await this.confirmAction({
                    title: `Отозвать доступ «${btn.dataset.oauthName}»?`,
                    message: 'Сайт больше не получит ваши данные. Чтобы снова войти на нём через Zali, придётся разрешить вход заново.',
                    confirmLabel: 'Отозвать',
                });
                if (!ok) return;
                btn.disabled = true;
                try {
                    const res = await this.apiFetch(this.oauthRoute(`/grants/${encodeURIComponent(btn.dataset.oauthRevoke)}`), { method: 'DELETE' });
                    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
                } catch (err) {
                    btn.disabled = false;
                    this.addLogEntry?.({ type: 'ERROR', msg: 'Не удалось отозвать доступ', ts: new Date().toLocaleTimeString() });
                    return;
                }
                await this.loadOAuthSettings();
            });
        }
        const appsHost = document.getElementById('oauthApps');
        if (appsHost && !appsHost.dataset.bound) {
            appsHost.dataset.bound = '1';
            appsHost.addEventListener('click', (e) => {
                const btn = e.target.closest('[data-oauth-app]');
                if (!btn || btn.disabled) return;
                const action = btn.dataset.oauthApp;
                const client = (this.S.oauth?.clients || []).find((c) => c.clientId === btn.dataset.id) || null;
                if (action === 'create') this.openOAuthAppDialog(null);
                else if (action === 'edit' && client) this.openOAuthAppDialog(client);
                else if (action === 'copy' && client) void this.copyOAuthClientId(btn, client.clientId);
                else if (action === 'secret' && client) void this.rotateOAuthSecret(client);
                else if (action === 'delete' && client) void this.deleteOAuthApp(client);
            });
        }
    }

    async copyOAuthClientId(btn, id) {
        try {
            await navigator.clipboard.writeText(id);
            btn.textContent = 'Скопировано';
        } catch (e) {
            btn.textContent = 'Не удалось';
        }
        setTimeout(() => { if (btn.isConnected) btn.textContent = 'ID'; }, 1200);
    }

    async rotateOAuthSecret(client) {
        const ok = await this.confirmAction({
            title: `Новый секрет для «${client.name}»?`,
            message: 'Старый секрет перестанет работать сразу — замените его на сервере приложения.',
            confirmLabel: 'Выпустить',
        });
        if (!ok) return;
        try {
            const res = await this.apiFetch(this.oauthRoute(`/clients/${encodeURIComponent(client.clientId)}/secret`), { method: 'POST' });
            const data = await res.json().catch(() => null);
            if (!res.ok || !data?.clientSecret) throw new Error('fail');
            await this.showSecretDialog({
                title: 'Секрет приложения',
                message: 'Показываем один раз. Храните его только на сервере приложения — не в коде страницы и не в мобильном приложении.',
                secret: data.clientSecret,
            });
        } catch (e) {
            this.addLogEntry?.({ type: 'ERROR', msg: 'Не удалось выпустить секрет', ts: new Date().toLocaleTimeString() });
        }
    }

    async deleteOAuthApp(client) {
        const ok = await this.confirmAction({
            title: `Удалить «${client.name}»?`,
            message: 'Вход через Zali на этом приложении перестанет работать у всех, выданные токены погаснут.',
            confirmLabel: 'Удалить',
        });
        if (!ok) return;
        try {
            const res = await this.apiFetch(this.oauthRoute(`/clients/${encodeURIComponent(client.clientId)}`), { method: 'DELETE' });
            if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
        } catch (e) {
            this.addLogEntry?.({ type: 'ERROR', msg: 'Не удалось удалить приложение', ts: new Date().toLocaleTimeString() });
        }
        await this.loadOAuthSettings();
    }

    /** Диалог регистрации/изменения приложения — каркас .coin-transfer-modal, поля как у «Почты». */
    openOAuthAppDialog(client) {
        document.querySelector('.oauth-app-dialog')?.remove();
        const host = document.querySelector('.main') || document.body;
        const esc = (v) => this.esc(String(v ?? ''));
        const overlay = document.createElement('div');
        overlay.className = 'coin-transfer-modal email-dialog oauth-app-dialog';
        overlay.innerHTML = `
            <div class="coin-transfer-box email-dialog-box" role="dialog" aria-modal="true" aria-labelledby="oauthAppTitle">
                <div class="coin-transfer-head">
                    <h2 id="oauthAppTitle">${client ? 'Приложение' : 'Новое приложение'}</h2>
                    <button class="avatar-crop-close" type="button" aria-label="Закрыть" data-oauth-dialog="close">×</button>
                </div>
                <form class="email-dialog-form" novalidate>
                    <p class="email-dialog-text">Сайт или приложение, где люди будут входить кнопкой «Войти через Zali». Настройки OpenID Connect для библиотеки: <code class="oauth-client-id">${esc(this.oauthDiscoveryUrl())}</code></p>
                    <label class="email-dialog-label" for="oauthAppName">Название — его увидят на экране входа</label>
                    <input id="oauthAppName" class="settings-input email-dialog-input" maxlength="48" value="${esc(client?.name || '')}" placeholder="Мой сайт">
                    <label class="email-dialog-label" for="oauthAppHome">Сайт (необязательно)</label>
                    <input id="oauthAppHome" class="settings-input email-dialog-input" type="url" inputmode="url" autocapitalize="none" spellcheck="false" maxlength="200" value="${esc(client?.homepage || '')}" placeholder="https://example.org">
                    <label class="email-dialog-label" for="oauthAppUris">Адреса возврата — по одному в строке</label>
                    <textarea id="oauthAppUris" class="settings-input email-dialog-input oauth-uris-input" rows="3" autocapitalize="none" spellcheck="false" placeholder="https://example.org/auth/callback">${esc((client?.redirectUris || []).join('\n'))}</textarea>
                    ${client ? '' : `
                    <label class="server-toggle settings-toggle oauth-public-toggle">
                        <input id="oauthAppPublic" type="checkbox">
                        <span>
                            <strong>Без секрета (PKCE)</strong>
                            <small>Для страниц без своего сервера и мобильных приложений: секрет там не спрятать</small>
                        </span>
                    </label>`}
                    <div class="email-dialog-error" data-oauth-error role="alert"></div>
                    <div class="coin-transfer-actions">
                        <button class="btn-flat" type="button" data-oauth-dialog="close">Отмена</button>
                        <button class="auth-btn primary" type="submit" data-oauth-primary>${client ? 'Сохранить' : 'Зарегистрировать'}</button>
                    </div>
                </form>
            </div>`;
        const close = () => overlay.remove();
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay || e.target.closest('[data-oauth-dialog="close"]')) close();
        });
        overlay.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
        });
        overlay.querySelector('form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const primary = overlay.querySelector('[data-oauth-primary]');
            const errorEl = overlay.querySelector('[data-oauth-error]');
            const body = {
                name: overlay.querySelector('#oauthAppName').value.trim(),
                homepage: overlay.querySelector('#oauthAppHome').value.trim(),
                redirectUris: overlay.querySelector('#oauthAppUris').value.split(/\s+/).map((v) => v.trim()).filter(Boolean),
                public: !!overlay.querySelector('#oauthAppPublic')?.checked,
            };
            primary.disabled = true;
            errorEl.classList.remove('is-shown');
            try {
                const url = client ? this.oauthRoute(`/clients/${encodeURIComponent(client.clientId)}`) : this.oauthRoute('/clients');
                const res = await this.apiFetch(url, {
                    method: client ? 'PUT' : 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                });
                if (!res.ok) throw new Error(await this.readApiError(res, 'Не удалось сохранить приложение'));
                const data = await res.json();
                close();
                await this.loadOAuthSettings();
                if (!client) {
                    await this.showSecretDialog({
                        title: 'Приложение зарегистрировано',
                        message: data.clientSecret
                            ? `client_id: ${data.clientId}. Ниже — секрет: показываем один раз, храните только на сервере приложения.`
                            : 'Это client_id. Секрета нет: вход только с PKCE (S256).',
                        secret: data.clientSecret || data.clientId,
                    });
                }
            } catch (err) {
                primary.disabled = false;
                errorEl.textContent = String(err?.message || err);
                errorEl.classList.add('is-shown');
            }
        });
        host.appendChild(overlay);
        this.focusIfDesktop?.(overlay.querySelector('#oauthAppName'));
    }
});
