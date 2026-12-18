// --- ZaliInterface: Бутстрап сессии, вход/регистрация, контакты. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    async bootstrapSession() {
        this.trace('bootstrapSession start');
        this.sessionBootstrapInProgress = true;
        try {
            const stored = this.loadStoredSession();
            const lastStored = this.loadStoredSession(this.lastAuthStorageKey());
            const injected = this.loadInjectedSession();
            const seenTokens = new Set();
            const candidates = [stored, lastStored, injected]
                .map(s => this.normalizeSession(s))
                .filter(s => {
                    const token = String(s?.token || '').trim();
                    if (!token || seenTokens.has(token)) return false;
                    // Skip already-expired tokens. Otherwise an expired stored token
                    // was applied as a "fallback" session and every request hit the
                    // server's "невалидный JWT" rejection — manifesting as 12s timeouts
                    // and empty history instead of a clean re-login prompt.
                    if (this.isTokenExpired(token)) {
                        this.trace(`bootstrapSession skip expired token username=${s?.username || ''}`);
                        return false;
                    }
                    seenTokens.add(token);
                    return true;
                });
            const hasCandidates = candidates.length > 0;
            // If we had a saved session but every token was expired, tell the user why
            // they are back at the login screen and clear the dead tokens.
            const hadStoredToken = !!(String(stored?.token || '').trim() || String(lastStored?.token || '').trim());
            if (!hasCandidates && hadStoredToken) {
                this.clearStoredSession();
                this.clearLastStoredSession();
                this.S.auth.error = 'Сессия истекла. Войдите заново.';
                this.addLogEntry({ type: 'WARN', msg: 'Сохранённая сессия истекла — войдите заново', ts: new Date().toLocaleTimeString() });
            }

            let restored = false;
            let invalidateStoredSession = false;
            // Start from the stored session straight away and verify it in the
            // background. restoreSession() awaits GET /api/auth/me (12 s timeout), and
            // the boot splash covers the whole app until bootstrapSession() returns —
            // so with a slow or unreachable server every launch was a 12-second freeze
            // on a screen that could already have shown the user's cached chats. The
            // token is a locally-checked, unexpired JWT; a server that has revoked it
            // still gets the user back to the login form, just a moment later.
            const optimistic = candidates.find(c => String(c?.username || '').trim()) || null;
            if (optimistic) {
                this.trace(`bootstrapSession optimistic username=${optimistic.username}`);
                this.applySession(optimistic, { persist: false, syncNative: false });
                restored = true;
                this.revalidateBootSession(candidates, optimistic, { hadStored: !!stored?.token, hadLast: !!lastStored?.token });
            } else {
                for (const candidate of candidates) {
                    const result = await this.restoreSession(candidate);
                    restored = !!result?.ok;
                    invalidateStoredSession = invalidateStoredSession || !!result?.invalidate;
                    if (restored) break;
                }
            }

            if (!restored) {
                if (invalidateStoredSession && stored?.token) this.clearStoredSession();
                if (invalidateStoredSession && lastStored?.token) this.clearLastStoredSession();
                if (hasCandidates && !invalidateStoredSession) {
                    const fallback = candidates[0];
                    this.trace(`bootstrapSession fallback session username=${fallback?.username || ''} tokenSet=${!!fallback?.token}`);
                    this.applySession(fallback, { persist: false, syncNative: false });
                    this.startPostAuthSetup({
                        reason: 'bootstrapSession-fallback',
                        restoreStoredUnlockSecret: true,
                        resetVault: true,
                    });
                    this.S.auth.error = 'Не удалось проверить последний вход сейчас. Сессия будет восстановлена при следующей попытке.';
                    this.updateAuthView();
                } else {
                    this.applySession({ username: '', token: null, guest: true }, { persist: false });
                }
            }

            this.clearAuthInputs();
            this.S.auth.fieldsCleared = true;

            if (this.S.session?.token) {
                this.startPostAuthSetup({
                    reason: 'bootstrapSession',
                    restoreStoredUnlockSecret: true,
                });
                // Регистрацию прервали перезагрузкой на шаге с почтой — вернуть к нему.
                void this.maybeResumeEmailOnboarding?.();
            } else {
                this.S.contacts = [];
                this.S.users = [];
                this.S.servers = [];
                this.ensureServerSelection();
                this.renderContacts();
                this.renderServerInterface();
                this.scheduleRenderMessages();
            }
            this.updateAuthView();
            this.applyNetworkConfigToInputs();
            this.syncNativeNetworkConfig();
            this.updateSendButtonState();
            if (this.nativeSupports('sessionSync')) {
                this.syncNativeSession();
            }
            // Критическое обновление блокирует и без входа: сначала запомненное с прошлого
            // запуска (работает без сети), затем живая проверка — /api/version публичный.
            void this.restoreCriticalUpdate();
            this.checkForAppUpdate();
        } finally {
            this.sessionBootstrapInProgress = false;
            // Время старта от открытия страницы/WebView до готового интерфейса — одна строка.
            this.trace(`perf boot ms=${Math.round(this.nowMs())} session=${!!this.S.session?.token}`);
            this.rehydratePendingOutbox();
            this.scheduleFlushPendingOutbox(300);
            // Whatever the outcome (restored / login form / guest), updateAuthView()
            // above already rendered it — safe to reveal now. `success` mirrors the
            // same predicate updateAuthView() uses to decide whether the login
            // overlay shows: a token means we're entering the app, so the splash
            // gets to say "Готово"; no token means the login form is what's under
            // it, and "Готово" there would just be a lie.
            this.hideBootSplash(!!this.S.session?.token);
            this.trace('bootstrapSession done');
        }
    }

    // Background half of the optimistic start in bootstrapSession(). Asks the
    // server whether the session we already entered the app with is still good.
    //  - accepted: persist it and sync the native shell, as restoreSession() did;
    //  - refused (401/403 for every candidate): clear the stored tokens and return
    //    to the login form, exactly where the blocking path used to end up;
    //  - unreachable / 5xx: keep the session — the same answer the old fallback gave.
    // Every step bails if the user has meanwhile signed out or switched account.
    revalidateBootSession(candidates, applied, { hadStored = false, hadLast = false } = {}) {
        const appliedToken = String(applied?.token || '');
        const stillCurrent = () => String(this.S.session?.token || '') === appliedToken;
        void (async () => {
            let refused = false;
            for (const candidate of candidates) {
                let result;
                try {
                    result = await this.verifyRecentAccountSession(candidate);
                } catch (e) {
                    result = { ok: false, invalidate: false };
                }
                if (!stillCurrent()) return;
                if (result?.ok) {
                    const username = result.username || candidate.username || '';
                    // Токен мог быть продлён в verifyRecentAccountSession — берём актуальный.
                    const liveToken = result.token || candidate.token;
                    this.applySession({ username, token: liveToken, guest: false }, { persist: true, syncNative: true });
                    if (typeof result.cloudVaultSyncEnabled !== 'undefined') {
                        this.applyVaultCloudSyncEnabled(!!result.cloudVaultSyncEnabled, { persistLocal: true });
                    }
                    if (String(candidate.token || '') !== appliedToken) {
                        this.startPostAuthSetup({ reason: 'bootstrapSession-revalidate', restoreStoredUnlockSecret: true });
                    }
                    this.trace(`bootstrapSession revalidated username=${username}`);
                    return;
                }
                refused = refused || !!result?.invalidate;
                if (!result?.invalidate) {
                    // Server unreachable: later candidates would fail the same way.
                    this.trace('bootstrapSession revalidate inconclusive — keeping session');
                    return;
                }
            }
            if (!refused || !stillCurrent()) return;
            this.trace('bootstrapSession revalidate refused — back to login');
            if (hadStored) this.clearStoredSession();
            if (hadLast) this.clearLastStoredSession();
            this.S.auth.error = 'Сессия истекла. Войдите заново.';
            this.addLogEntry({ type: 'WARN', msg: 'Сохранённая сессия отклонена сервером — войдите заново', ts: new Date().toLocaleTimeString() });
            this.applySession({ username: '', token: null, guest: true }, { persist: false });
            this.S.contacts = [];
            this.S.users = [];
            this.S.servers = [];
            this.ensureServerSelection();
            this.renderContacts();
            this.renderServerInterface();
            this.scheduleRenderMessages();
            this.updateAuthView();
        })();
    }

    /**
     * Resolves #bootSplash's looping "Авторизация..." status (see the inline
     * script in index.html) once bootstrapSession() has decided what to show.
     * `success` true scrambles the status into "Готово" before fading; false
     * just stops the loop and fades. Removed from layout after the fade so it
     * can't eat clicks or show up in the accessibility tree.
     */
    hideBootSplash(success) {
        if (typeof window.__resolveBootScreen === 'function') {
            window.__resolveBootScreen(!!success);
            return;
        }
        // Fallback in case the inline boot script didn't run for some reason —
        // still guarantees the splash doesn't get stuck covering the app.
        const splash = document.getElementById('bootSplash');
        if (!splash || splash.hidden) return;
        splash.classList.add('fade-out');
        setTimeout(() => { splash.hidden = true; }, 400);
    }

    async restoreSession(session) {
        try {
            const token = session?.token || null;
            if (!token) return false;
            this.trace(`restoreSession start username=${session?.username || ''} tokenSet=${!!token}`);
            const res = await this.apiFetch(this.apiRoutes.auth.me, {
                allowSessionInvalidation: true,
                timeoutMs: SESSION_RESTORE_TIMEOUT_MS,
                headers: {
                    Authorization: `Bearer ${token}`,
                },
            });
            if (!res.ok) {
                const status = Number(res.status || 0);
                if (status === 401 || status === 403) {
                    this.trace(`restoreSession unauthorized status=${status}`);
                    return { ok: false, invalidate: true };
                }
                this.trace(`restoreSession retryable status=${status}`);
                return { ok: false, invalidate: false };
            }
            const data = await res.json();
            // Если токен на ходу продлили (apiFetch → refreshSessionToken), дальше работаем с новым.
            const usedToken = this.followRefreshedToken(token);
            this.trace(`restoreSession success username=${data.username || session.username || ''}`);
            this.applySession({
                username: data.username || session.username || '',
                token: usedToken,
                guest: false,
            }, { persist: true, syncNative: true });
            if (this.sessionTokenNeedsRefresh(usedToken)) void this.refreshSessionToken(usedToken);
            if (typeof data.cloudVaultSyncEnabled !== 'undefined') {
                this.applyVaultCloudSyncEnabled(!!data.cloudVaultSyncEnabled, { persistLocal: true });
            }
            return {
                ok: true,
                invalidate: false,
                username: data.username || session.username || '',
                token: usedToken,
            };
        } catch (e) {
            this.trace(`restoreSession failed error=${e?.message || e}`);
            return { ok: false, invalidate: false };
        }
    }

    applySession(session, { persist = true, syncNative = true, connectVoiceSocket = true } = {}) {
        const previousUsername = this.S.session?.username;
        const previousToken = this.S.session?.token;
        const username = session?.username || '';
        const token = session?.token || null;
        const guest = !!session?.guest || !token;
        this.trace(`applySession username=${username} tokenSet=${!!token} guest=${guest} persist=${persist} syncNative=${syncNative}`);
        if (!guest) this.startSessionTokenWatch();

        if (previousUsername !== username || previousToken !== token) {
            // A deferred cache save scheduled under the OLD account must land now,
            // while _userSuffix() still resolves to that account — once the session
            // switches, the debounced timer would write the old user's chats under
            // the new user's storage key.
            this.flushPendingMessageCacheSave();
            // The one-shot cloud-vault fetch guard is per-account: without resetting it,
            // the next account logged in during this page session would skip its own
            // on-demand vault fetch and mint a temporary key instead of adopting the
            // real key from its vault (key divergence on the account-switch flow).
            this._cloudVaultResolveFetchDone = false;
            // Memo of key envelopes this session has already opened, keyed by envelope
            // id. Envelope ids are per-account, and the incoming account must open its
            // own from scratch — a stale hit here would skip an import it needs.
            this._openedEnvelopeStamps = null;
            // Same story for the "no key of ours opens this message" memo: message ids
            // are per-account and the incoming account must judge them for itself.
            this._failedBrowserUnpacks = null;
            this._decodedBrowserMessageIds = null;
            // Отметки дельты истории (message_send.js) — тоже на аккаунт.
            this._dmHistorySince = null;
            // Storage keys are per-account, so what the previous account had on disk
            // says nothing about the incoming one — the read path must write its own
            // merge through at least once.
            this._lastConversationKeysEncoded = null;
            // Registry answers are per-account; carrying "this scope has no claim"
            // across a switch could let the new account skip a wait it never made.
            this._canonicalLookupAnswered = null;
            this._browserDecryptGaps = null;
            this.S.current = null;
            this.S.activeServer = null;
            this.S.activeChannel = null;
            this.S.activeConversationType = 'dm';
            this.S.draftAttachments = [];
            this.resetVoiceState({ preserveInvite: false });
            this.disconnectBrowserVoiceSocket();
            this.S.auth.vaultPassphrase = '';
            this.setServerModalState({
                mode: 'create',
                serverId: null,
                members: [],
                loading: false,
                saving: false,
                error: '',
            });
            this.closeServerOverlay();
        }

        this.S.session = { username, token, guest };
        if (username && username !== previousUsername) {
            // Повторы загрузки предыдущего аккаунта здесь уже не нужны (см. также logout()).
            this.cancelBrowserMessageRetries?.();
            const userCachedMessages = this.loadStoredMessageCache();
            // Шелл не должен считать отданным этому аккаунту то, что он отдал предыдущему.
            this.resetHistoryPageSession();
            this.S.chats = userCachedMessages.chats && typeof userCachedMessages.chats === 'object'
                ? userCachedMessages.chats
                : {};
            this.S.serverChats = userCachedMessages.serverChats && typeof userCachedMessages.serverChats === 'object'
                ? userCachedMessages.serverChats
                : {};
            // PWA: байты фото из IndexedDB дозаполняются асинхронно, после первой отрисовки.
            void this.restoreBrowserAttachmentBytes();
            // macOS: байты — из хранилища оболочки, по одному вложению (AttachmentStore.swift).
            void this.restoreNativeAttachmentBytes();
            // Кеш, сохранённый до исправления, уже держит дубли записей о звонках
            // (текстом рядом с карточкой) — сводим их один раз при входе.
            for (const arr of Object.values(this.S.chats)) this.collapseCallRecordRows(arr);
            // Мут чатов и каналов лежит под ключом аккаунта (mutedChatsStorageKey), а в
            // конструкторе сессии ещё нет — ключ там выходил без логина и карта была
            // пустой: после каждого перезапуска мут «спадал». Перечитываем здесь, когда
            // S.session уже переставлен. Закрепления читаются лениво и от этого свободны.
            this.S.mutedChats = this.loadStoredMutedChats();
            const cachedContacts = this.loadStoredContacts();
            const localContacts = this.localConversationContacts();
            this.S.contacts = Array.from(new Set([...cachedContacts, ...localContacts]))
                .filter(contact => contact !== username);
            this.S.contacts.forEach(contact => this.initChat(contact));
            this.lastNativeConversationKeySignature = '';
            this.syncNativeConversationKeys(this.loadStoredConversationKeys());
        }
        if (token) {
            this.S.auth.dismissed = true;
        }
        if (persist) {
            if (token) {
                this.saveStoredSession(this.S.session);
            } else {
                this.clearStoredSession();
            }
        }

        // Аватарки и иконки серверов поднимаются с диска ДО первого кадра —
        // ради этого постоянный кеш и существует. Прогрев идёт по текущему
        // аккаунту, поэтому его место здесь, где S.session уже переставлен,
        // и до renderSidebarProfile()/renderContacts() ниже.
        void this.primeAssetCacheFromDisk();
        void this.hydrateAttachmentPayloadsFromCache();

        this.updateAuthView();
        const overlay = document.getElementById('authOverlay');
        if (overlay && token) {
            overlay.classList.remove('visible');
        }
        this.normalizeDmChatStore();
        this.renderSidebarProfile();
        this.renderRecentAccounts();
        this.updateContactControls();
        this.renderContacts();
        this.scheduleRenderMessages();
        this.updateSendButtonState();
        if (syncNative) {
            this.syncNativeSession();
        }
        if (connectVoiceSocket && !this.nativeSupports('voice')) {
            this.connectBrowserVoiceSocket();
        }
        if (token && !this.hasNativeBridge()) {
            this.subscribeWebPush();
        }
        if (!this.sessionBootstrapInProgress) {
            this.rehydratePendingOutbox();
            this.recoverOrphanSendingMessages();
            this.scheduleFlushPendingOutbox(300);
        }
    }

    clearAuthInputs() {
        const usernameInput = document.getElementById('authUsername');
        const passwordInput = document.getElementById('authPassword');
        if (usernameInput) usernameInput.value = '';
        if (passwordInput) passwordInput.value = '';
        for (const id of ['authEmail', 'authPasswordRepeat']) {
            const input = document.getElementById(id);
            if (input) input.value = '';
        }
    }

    updateContactControls() {
        const enabled = !!this.S.session?.token;
        const contactAddBtn = document.getElementById('contactAddBtn');
        if (contactAddBtn) {
            contactAddBtn.disabled = !enabled;
        }
        const spaceAddBtn = document.getElementById('spaceAddBtn');
        if (spaceAddBtn) spaceAddBtn.disabled = !enabled;
        if (!enabled) {
            this.exitContactAddMode({ restoreSearch: false });
            this.setContactStatus('');
        }
        this.updateContactAddButtonState();
    }

    enterContactAddMode() {
        if (!this.S.session?.token) return;
        this.S.contactAddMode = true;
        this._searchQBeforeContactAdd = this.S.searchQ || '';
        const input = document.getElementById('searchInput');
        if (input) {
            input.value = '';
            input.placeholder = 'Логин контакта';
            input.focus();
        }
        this.setContactStatus('');
        this.updateContactAddButtonState();
        this.renderContactSuggestions(true);
        void this.loadUsers('').then(() => this.renderContactSuggestions(true));
    }

    exitContactAddMode({ restoreSearch = true } = {}) {
        if (!this.S.contactAddMode) return;
        this.S.contactAddMode = false;
        const input = document.getElementById('searchInput');
        const restoredQuery = restoreSearch ? (this._searchQBeforeContactAdd || '') : '';
        if (input) {
            input.value = restoredQuery;
            input.placeholder = 'Поиск...';
        }
        this.S.searchQ = restoredQuery;
        this._searchQBeforeContactAdd = '';
        this.hideContactSuggestions();
        this.setContactStatus('');
        this.updateContactAddButtonState();
        this.renderContacts();
    }

    updateContactAddButtonState() {
        const contactAddBtn = document.getElementById('contactAddBtn');
        const input = document.getElementById('searchInput');
        if (!contactAddBtn) return;
        const enabled = !!this.S.session?.token;
        const addMode = !!this.S.contactAddMode;
        const hasText = addMode && !!String(input?.value || '').trim();
        contactAddBtn.disabled = !enabled;
        contactAddBtn.classList.toggle('is-empty', addMode && !hasText);
        contactAddBtn.classList.toggle('is-active', addMode);
        contactAddBtn.title = !enabled
            ? 'Войдите, чтобы добавить контакт'
            : (!addMode ? 'Добавить контакт' : (hasText ? 'Добавить контакт' : 'Введите логин контакта'));
    }

    setContactStatus(message = '', tone = '') {
        const status = document.getElementById('contactStatus');
        if (!status) return;
        const text = String(message || '').trim();
        status.textContent = text;
        if (tone) {
            status.dataset.tone = tone;
        } else {
            delete status.dataset.tone;
        }
        status.hidden = !text;
    }

    resolveContactInputUsername(rawValue) {
        const query = String(rawValue || '').trim();
        if (!query) return '';
        const lower = query.toLowerCase();
        const users = Array.isArray(this.S.users) ? this.S.users.filter(Boolean) : [];
        const exactUser = users.find(user => String(user || '').trim().toLowerCase() === lower);
        if (exactUser) return String(exactUser).trim();
        const suggestions = this.getContactSuggestions(query);
        if (suggestions.length === 1) {
            return String(suggestions[0]).trim();
        }
        return query;
    }

    getContactSuggestions(query = '') {
        const q = String(query || '').trim().toLowerCase();
        const me = this.myName();
        const existing = new Set((this.S.contacts || []).map(contact => String(contact).toLowerCase()));
        return (this.S.users || [])
            .filter(Boolean)
            .filter(contact => contact !== me)
            .filter(contact => !existing.has(String(contact).toLowerCase()))
            .filter(contact => !q || String(contact).toLowerCase().includes(q))
            .slice(0, 8);
    }

    hideContactSuggestions() {
        const outer = document.getElementById('contactSuggestionsWrap');
        const wrap = document.getElementById('contactSuggestions');
        if (outer) outer.hidden = true;
        if (!wrap) return;
        wrap.hidden = true;
        wrap.innerHTML = '';
    }

    renderContactSuggestions(force = false) {
        const outer = document.getElementById('contactSuggestionsWrap');
        const wrap = document.getElementById('contactSuggestions');
        const input = document.getElementById('searchInput');
        if (!outer || !wrap || !input) return;

        if (!this.S.session?.token || !this.S.contactAddMode) {
            this.hideContactSuggestions();
            return;
        }

        const query = input.value || '';
        const list = this.getContactSuggestions(query);
        const hasFocus = document.activeElement === input;
        const shouldShow = force || hasFocus || query.trim().length > 0;

        if (!shouldShow) {
            outer.hidden = true;
            wrap.hidden = true;
            wrap.innerHTML = '';
            return;
        }

        if (list.length === 0) {
            outer.hidden = false;
            wrap.hidden = false;
            wrap.innerHTML = `
                <div class="contact-suggest-empty">
                    Ничего не найдено
                </div>
            `;
            return;
        }

        outer.hidden = false;
        wrap.hidden = false;
        wrap.innerHTML = list.map(username => {
            return `
                <button class="contact-suggest-item" type="button" data-username="${this.esc(username)}">
                    <div class="contact-suggest-ava">${this.renderAvatarHTML(username, 'avatar-img', username)}</div>
                    <div class="contact-suggest-meta">
                        <div class="contact-suggest-name">${this.esc(username)}</div>
                        <div class="contact-suggest-hint">Добавить и начать чат</div>
                    </div>
                    <div class="contact-suggest-plus">+</div>
                </button>
            `;
        }).join('');
    }

    setAuthMode(mode, { clearInputs = true, focus = true } = {}) {
        this.S.auth.failure = null;
        this.S.auth.mode = mode === 'register' ? 'register' : 'login';
        this.S.auth.error = '';
        this.S.auth.loading = false;
        this.S.auth.fieldsCleared = false;
        if (clearInputs) {
            this.clearAuthInputs();
            this.S.auth.fieldsCleared = true;
        }
        this.updateAuthView();
        if (focus) {
            const usernameInput = document.getElementById('authUsername');
            if (usernameInput) usernameInput.focus();
        }
    }

    syncNativeSession() {
        if (!this.nativeSupports('sessionSync')) return;
        const deviceId = this.currentDeviceId();
        const username = this.S.session.username;
        const token = this.S.session.token || '';
        const guest = this.S.session.guest;
        // Skip redundant SET_SESSION: startup/auth calls applySession several times,
        // and every identical re-send made native tear down and re-open the WebSocket,
        // which showed up as the connection flapping (connect/disconnect repeatedly)
        // and left the client briefly offline — so real-time messages were missed.
        const signature = `${username}|${token}|${guest ? 1 : 0}|${deviceId}`;
        if (signature === this._lastNativeSessionSignature) {
            this.trace(`syncNativeSession skip duplicate username=${username}`);
            return;
        }
        this._lastNativeSessionSignature = signature;
        this.trace(`syncNativeSession username=${username} tokenSet=${!!token} deviceId=${deviceId || 'none'}`);
        this.postNativeMessage({
            type: NativeMessageTypes.SET_SESSION,
            username,
            token,
            guest,
            deviceId,
        });
    }

    // Отметка последней загрузки — для догонялки после подключения сокета: она
    // перечитывала список через ~0,5 с после того, как его загрузил старт
    // (loadContactsUnlessFresh). Обычные вызовы всегда идут на сервер: после
    // добавления контакта нужен ответ, начатый ПОСЛЕ него.
    loadContacts() {
        const promise = this._loadContactsNow();
        this._contactsLoad = { promise, startedAt: Date.now() };
        return promise;
    }

    loadContactsUnlessFresh(maxAgeMs) {
        const last = this._contactsLoad;
        if (last && Date.now() - last.startedAt < maxAgeMs) return last.promise;
        return this.loadContacts();
    }

    async _loadContactsNow() {
        try {
            this.trace(`loadContacts start user=${this.myName()} tokenSet=${!!this.S.session?.token}`);
            if (!this.S.session?.token) {
                this.S.contacts = [];
                this.renderContacts();
                return;
            }
            const res = await this.apiFetch(this.apiRoutes.contacts.list);
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                this.trace(`loadContacts failed status=${res.status} body=${text.slice(0, 300)}`);
                if (!this.S.contacts.length) {
                    const cachedContacts = this.loadStoredContacts();
                    if (cachedContacts.length) this.setContacts(cachedContacts);
                }
                this.renderContacts();
                return;
            }
            const data = await res.json();
            const contacts = Array.isArray(data?.contacts) ? data.contacts : [];
            this.trace(`loadContacts success count=${contacts.length} contacts=${contacts.join(',')}`);
            this.setContacts(contacts);
        } catch (e) {
            this.trace(`loadContacts error=${e?.message || e}`);
            this.renderContacts();
        }
    }

    // Debounced user search for the contact-add field. Typing "alexander" used
    // to fire nine searches, one per keystroke, none of them cancelled — so the
    // suggestion list also flickered through stale results whenever an earlier
    // response overtook a later one. One request per pause in typing, and
    // loadUsers() below drops any answer that is no longer the newest.
    scheduleUserSearch(query, { delayMs = 220, onDone = null } = {}) {
        const value = String(query || '');
        if (this._userSearchTimer) clearTimeout(this._userSearchTimer);
        this._userSearchTimer = setTimeout(() => {
            this._userSearchTimer = 0;
            void this.loadUsers(value).then(() => { if (onDone) onDone(); });
        }, Math.max(0, Number(delayMs) || 0));
    }

    async loadUsers(query = '', { interactive = false } = {}) {
        const seq = (this._loadUsersSeq = (this._loadUsersSeq || 0) + 1);
        try {
            this.trace(`loadUsers start user=${this.myName()} tokenSet=${!!this.S.session?.token}`);
            if (!this.S.session?.token) {
                this.S.users = [];
                return;
            }
            const search = String(query || '').trim();
            const res = await this.apiFetch(this.apiRoutes.users.search(search), { interactive });
            // A slower earlier query must never overwrite a newer answer.
            if (seq !== this._loadUsersSeq) return;
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                this.trace(`loadUsers failed status=${res.status} body=${text.slice(0, 300)}`);
                return;
            }
            const users = await res.json();
            this.trace(`loadUsers success count=${Array.isArray(users) ? users.length : 0} users=${Array.isArray(users) ? users.join(',') : 'invalid'}`);
            this.setUsers(users);
        } catch (e) {
            this.trace(`loadUsers error=${e?.message || e}`);
        }
    }

    startPostAuthSetup({
        passphrase = '',
        reason = 'login',
        saveUnlockSecret = false,
        restoreStoredUnlockSecret = false,
        resetVault = false,
    } = {}) {
        const token = String(this.S.session?.token || '').trim();
        if (!token) return;
        const runId = ++this.postAuthSetupRunId;
        // Нативный вход Windows идёт мимо apiFetch и не несёт id установки: один лёгкий
        // запрос с заголовком, чтобы антифрод успел сверить устройство (antifraud.rs).
        if (this.isWindowsNativeAuth?.()) {
            void this.apiFetch(this.apiRoutes.auth.me, { timeoutMs: 10000 }).catch(() => {});
        }
        void (async () => {
            // A newer run supersedes this one. bootstrapSession can fire two setups
            // back-to-back (fallback + token branch); without a real guard both ran
            // the full request set concurrently, doubling load and causing 12s
            // timeouts. Bail at each checkpoint if a newer run started.
            const superseded = () => this.postAuthSetupRunId !== runId;
            this.postAuthSetupInFlight = true;
            // Запросы «Восстановить переписку» ждут, пока ключи этого входа не загружены:
            // ответ «нечего прислать» до восстановления vault был бы ложным.
            this._historyRecoveryReady = false;
            const tStart = this.nowMs();
            try {
                let code = String(passphrase || this.S.auth?.vaultPassphrase || '').trim();
                if (!code && restoreStoredUnlockSecret) {
                    code = await this.timeStage('loadVaultUnlockSecret', () => this.loadVaultUnlockSecret(token));
                    if (code) {
                        this.S.auth.vaultPassphrase = code;
                    }
                }
                if (superseded()) { this.trace(`postAuthSetup superseded reason=${reason} run=${runId}`); return; }
                // Ключ аккаунта (account_keys.js). Сессия, восстановленная со старой
                // схемой, хранит парольной фразой сам пароль — им аккаунт и переводится,
                // без повторного ввода. Дальше vault живёт под секретом из DEK.
                const account = await this.timeStage('ensureAccountKeys', () => this.ensureAccountKeysForSession(code));
                const migrateVaultFrom = account.migrateFrom || '';
                // Флаг «умею выводимые ключи личек» — до того, как собеседники начнут
                // решать, можно ли нам писать (dm_keys.js).
                void this.publishDmCapability?.();
                if (account.code && account.code !== code) {
                    code = account.code;
                    this.S.auth.vaultPassphrase = code;
                    saveUnlockSecret = true;
                }
                if (superseded()) { this.trace(`postAuthSetup superseded reason=${reason} run=${runId}`); return; }
                if (saveUnlockSecret && code) {
                    await this.timeStage('saveVaultUnlockSecret', () => this.saveVaultUnlockSecret(code, token));
                }
                if (resetVault) {
                    await this.timeStage('ensureServerVaultReset', () => this.ensureServerVaultReset({ reason }));
                }
                // Contacts/users/servers are independent of device registration, so fire
                // them NOW in parallel with bootstrapDeviceTrust instead of after it —
                // they all multiplex over the single HTTP/2 connection. Key envelopes do
                // need the device registered, so they wait for bootstrap.
                const uiLoads = Promise.allSettled([
                    this.timeStage('loadContacts', () => this.loadContacts()),
                    this.timeStage('loadUsers', () => this.loadUsers()),
                    this.timeStage('loadServers', () => this.loadServers({ silent: true })),
                    // Заявки в друзья нужны здесь, а не при открытии профиля:
                    // без них бейдж на своей аватарке остался бы пустым до
                    // первого захода в профиль, то есть о заявке никто бы не узнал.
                    ...(this.profilesEnabled() ? [this.timeStage('loadFriendRequests', () => this.loadFriendRequests())] : []),
                ]);
                await this.timeStage('bootstrapDeviceTrust', () => this.bootstrapDeviceTrust());
                if (migrateVaultFrom) {
                    // Один раз на аккаунт: прочитать vault под паролем и опубликовать под
                    // секретом из DEK — до разбора ключей, иначе свежее устройство не
                    // увидело бы ключей, лежащих только в старом vault.
                    await this.timeStage('migrateCloudVault', () => this.migrateCloudVaultToAccountSecret(migrateVaultFrom, code, { reason }));
                }
                await this.timeStage('restoreCloudVaultSnapshot', () => this.restoreCloudVaultSnapshot({ reason }));
                if (superseded()) { this.trace(`postAuthSetup superseded reason=${reason} run=${runId}`); return; }
                await Promise.allSettled([
                    this.timeStage('syncIncomingKeyEnvelopes', () => this.syncIncomingKeyEnvelopes({ reason, force: true })),
                    uiLoads,
                ]);
                this.addLogEntry({ type: 'INFO', msg: `⏱ postAuthSetup ВСЕГО (reason=${reason}): ${Math.round(this.nowMs() - tStart)} мс`, ts: new Date().toLocaleTimeString() });
                if (!superseded()) void this.processPendingHistoryRecovery?.();
                this.trace(`postAuthSetup done reason=${reason} run=${runId}`);
                // Background, OFF the critical path. These are slow (cloud vault backup
                // POSTs a package + a history ticket per scope; key republish sends one
                // request per peer device) but none are needed to render the chat, so
                // they must not block or starve the loads above.
                if (!superseded()) {
                    if (code) {
                        void this.timeStage('syncCloudVaultPackage(bg)', () => this.syncCloudVaultPackage({ passphrase: code, reason, daily: true }));
                    } else if (this.isVaultCloudSyncEnabled()) {
                        // No passphrase means the cloud vault is off for this whole
                        // session: syncCloudVaultPackage bails without one and so does
                        // scheduleCloudVaultSync, so nothing this device learns can ever
                        // reach the account's other devices through the vault, and
                        // nothing they publish reaches it. That is a real, load-bearing
                        // failure — a restored session whose stored unlock secret was
                        // lost (cleared storage, or a blob sealed with a since-rotated
                        // token) hits it — and until now it happened without a single
                        // word anywhere. Say so; a password login re-seals the secret.
                        this.addLogEntry({
                            type: 'WARN',
                            msg: 'Облачная синхронизация ключей недоступна: не восстановлена парольная фраза vault. Войдите по паролю, чтобы включить её снова.',
                            ts: new Date().toLocaleTimeString(),
                        });
                        this.trace(`postAuthSetup cloud vault disabled reason=${reason} no_passphrase=true`);
                    }
                }
            } catch (e) {
                this.trace(`postAuthSetup failed reason=${reason} run=${runId} error=${e?.message || e}`);
            } finally {
                if (runId === this.postAuthSetupRunId) {
                    this.postAuthSetupInFlight = false;
                }
            }
        })();
    }

    async executeAuth(mode, username, password, { logAttempt = true, silent = false } = {}) {
        const errorBox = document.getElementById('authError');
        this.S.auth.loading = true;
        this.updateAuthView();

        try {
            // Пароль на сервер не уходит (account_keys.js): из него здесь выводятся
            // ключ входа и ключ хранилища. Исключение — первый вход в аккаунт старой
            // схемы: сервер сверит пароль последний раз и переведёт аккаунт.
            const prepared = await this.prepareAuthRequest(mode, username, password);

            if (this.isWindowsNativeAuth()) {
                return await this.executeNativeAuth(mode, username, password, { logAttempt, prepared });
            }

            const endpoint = mode === 'register' ? this.apiRoutes.auth.register : this.apiRoutes.auth.login;
            if (mode === 'register' && logAttempt) {
                this.addLogEntry({
                    type: 'INFO',
                    msg: `Попытка регистрации: ${username}`,
                    ts: new Date().toLocaleTimeString()
                });
            }

            const requestAuth = async () => {
                return await this.apiFetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(prepared.body),
                    timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
                    interactive: true,
                });
            };

            let res;
            let lastError = null;
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    res = await requestAuth();
                    lastError = null;
                    break;
                } catch (err) {
                    lastError = err;
                    const msg = String(err?.message || err || '');
                    if (!/load failed|failed to fetch|network error|abort/i.test(msg) || attempt === 1) {
                        break;
                    }
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
            }

            if (!res) {
                throw lastError || new Error('Не удалось связаться с сервером');
            }

            if (mode === 'register') {
                if (!res.ok) {
                    const text = await res.text();
                    if (res.status === 409 || /Пользователь уже существует/i.test(text)) {
                        this.addLogEntry({
                            type: 'INFO',
                            msg: `Аккаунт ${username} уже есть, пробуем войти с этим паролем`,
                            ts: new Date().toLocaleTimeString()
                        });

                        const recovered = await this.executeAuth('login', username, password, { logAttempt: false, silent: true });
                        if (recovered) {
                            this.addLogEntry({
                                type: 'SUCCESS',
                                msg: `Вход восстановлен для ${username}`,
                                ts: new Date().toLocaleTimeString()
                            });
                            return true;
                        }
                    }

                    this.addLogEntry({
                        type: 'WARN',
                        msg: `Регистрация отклонена для ${username}: ${text || res.status}`,
                        ts: new Date().toLocaleTimeString()
                    });
                    const rejected = new Error(text || 'Не удалось зарегистрироваться');
                    rejected.status = res.status;
                    throw rejected;
                }

                const data = await res.json();
                this.applySession({
                    username: data.username || username,
                    token: data.token,
                    guest: false,
                });
                if (typeof data.cloudVaultSyncEnabled !== 'undefined') {
                    this.applyVaultCloudSyncEnabled(!!data.cloudVaultSyncEnabled, { persistLocal: true });
                }
                const account = await this.finishAuthWithAccount(prepared, password);
                this.setAuthMode('login', { clearInputs: true, focus: false });
                this.startPostAuthSetup({
                    passphrase: account.vaultPassphrase,
                    reason: 'register',
                    saveUnlockSecret: true,
                    resetVault: true,
                });

                this.addLogEntry({
                    type: 'SUCCESS',
                    msg: `Регистрация успешна, вход выполнен как ${this.myName()}`,
                    ts: new Date().toLocaleTimeString()
                });
                this.clearAuthInputs();
                // Новый аккаунт — приветствие с выбором темы и разделов (welcome_tour.js).
                // Оно встанет после шага с почтой: пока открыт шаг, экран входа не уходит.
                this.queueWelcomeTour?.(this.myName());
                this.beginRegistrationEmailStep(password);
                this.offerRecoveryKeyAfterRegistration?.();
                return true;
            }

            if (!res.ok) {
                const text = await res.text();
                const rejected = new Error(text || 'Не удалось войти');
                rejected.status = res.status;
                throw rejected;
            }

            const data = await res.json();
            this.applySession({
                username: data.username || username,
                token: data.token,
                guest: false,
            });
            if (typeof data.cloudVaultSyncEnabled !== 'undefined') {
                this.applyVaultCloudSyncEnabled(!!data.cloudVaultSyncEnabled, { persistLocal: true });
            }
            const account = await this.finishAuthWithAccount(prepared, password);
            this.setAuthMode('login', { clearInputs: true, focus: false });
            this.startPostAuthSetup({
                passphrase: account.vaultPassphrase,
                reason: 'login',
                saveUnlockSecret: true,
                resetVault: true,
            });
            this.clearAuthInputs();
            this.addLogEntry({ type: 'SUCCESS', msg: `Вход выполнен как ${this.myName()}`, ts: new Date().toLocaleTimeString() });
            return true;
        } catch (e) {
            const raw = e.message || 'Ошибка входа';
            const networkFailure = NETWORK_FAILURE_TEXT_RE.test(raw);
            const friendly = networkFailure
                ? 'Не удалось связаться с сервером. Проверьте интернет или адрес в разделе «Свой сервер» ниже.'
                : raw;
            // Адрес сервера свёрнут по умолчанию; при сбое связи он как раз нужен.
            if (networkFailure && !silent) {
                const box = document.querySelector('#authNetworkHead')?.closest('.auth-network');
                box?.classList.add('is-open');
                document.getElementById('authNetworkHead')?.setAttribute('aria-expanded', 'true');
            }
            // silent: this is the register-flow's internal "maybe it's already my
            // account" login probe, not a user-facing login attempt — its own
            // generic "Неверный логин или пароль" (deliberately the same wording
            // for a wrong password AND an unknown username, see login()'s comment
            // in server/src/auth.rs) must never reach the visible error box: it
            // would mask the real, more useful "логин уже занят" that the outer
            // register call is about to show once this recovery attempt fails.
            if (!silent) {
                this.S.auth.error = friendly;
                if (errorBox) errorBox.textContent = friendly;
                // Сбой самого входа — отдельный экран с повтором и сменой сервера.
                // Проверки формы (пустой логин, короткий пароль) до сюда не доходят.
                this.showAuthFailure({
                    error: e,
                    mode,
                    retry: () => this.executeAuth(mode, username, password, { logAttempt: false }),
                });
            }
            if (mode === 'register') {
                this.addLogEntry({
                    type: 'ERROR',
                    msg: `Ошибка регистрации для ${username}: ${friendly}`,
                    ts: new Date().toLocaleTimeString()
                });
            }
            return false;
        } finally {
            this.S.auth.loading = false;
            this.updateAuthView();
        }
    }

    async executeNativeAuth(mode, username, password, { logAttempt = true, prepared = null } = {}) {
        const requestId = `auth-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        // Оболочка шлёт готовое тело как есть: пароля в нём нет (кроме перевода
        // аккаунта старой схемы — там его сверяет сервер последний раз).
        const request = {
            type: NativeMessageTypes.AUTH_REQUEST,
            mode,
            username,
            body: JSON.stringify(prepared?.body || { username, password }),
            requestId,
        };

        if (mode === 'register' && logAttempt) {
            this.addLogEntry({
                type: 'INFO',
                msg: `Попытка регистрации: ${username}`,
                ts: new Date().toLocaleTimeString()
            });
        }

        const nativeAuthTimeoutMs = mode === 'register'
            ? AUTH_REQUEST_TIMEOUT_MS * 2
            : AUTH_REQUEST_TIMEOUT_MS;
        let payload;
        try {
            payload = await new Promise((resolve, reject) => {
                const timeoutId = setTimeout(() => {
                    this.nativeAuthRequests.delete(requestId);
                    reject(new Error('Не удалось связаться с сервером'));
                }, nativeAuthTimeoutMs);

                this.nativeAuthRequests.set(requestId, { resolve, reject, timeoutId });

                if (!this.postNativeMessage(request)) {
                    clearTimeout(timeoutId);
                    this.nativeAuthRequests.delete(requestId);
                    reject(new Error('Не удалось связаться с сервером'));
                }
            });
        } catch (error) {
            // «Логин занят» — тот же повтор входом, что делал сам Windows-шелл, пока
            // тело собирал он (теперь его собирает веб, и у входа тело другое).
            if (mode === 'register' && error?.status === 409) {
                return this.executeNativeAuth('login', username, password, {
                    logAttempt: false,
                    prepared: await this.prepareAuthRequest('login', username, password),
                });
            }
            throw error;
        }

        const data = payload?.data || payload;
        this.applySession({
            username: data.username || username,
            token: data.token,
            guest: false,
        });
        if (typeof data.cloudVaultSyncEnabled !== 'undefined') {
            this.applyVaultCloudSyncEnabled(!!data.cloudVaultSyncEnabled, { persistLocal: true });
        }
        const account = await this.finishAuthWithAccount(prepared, password);
        this.setAuthMode('login', { clearInputs: true, focus: false });
        this.startPostAuthSetup({
            passphrase: account.vaultPassphrase,
            reason: 'native-auth',
            saveUnlockSecret: true,
            resetVault: true,
        });
        this.clearAuthInputs();
        if (mode === 'register') {
            this.queueWelcomeTour?.(this.myName());
            this.beginRegistrationEmailStep(password);
            this.offerRecoveryKeyAfterRegistration?.();
        }
        this.addLogEntry({
            type: 'SUCCESS',
            msg: mode === 'register'
                ? `Регистрация успешна, вход выполнен как ${this.myName()}`
                : `Вход выполнен как ${this.myName()}`,
            ts: new Date().toLocaleTimeString()
        });
        return true;
    }

    async requestNativeAction(payload, timeoutMs = 15000) {
        const requestId = String(payload?.requestId || `native-${Date.now()}-${Math.random().toString(16).slice(2)}`);
        const request = { ...payload, requestId };
        return await new Promise((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                this.nativeRequests.delete(requestId);
                reject(new Error('Не удалось связаться с сервером'));
            }, timeoutMs);

            this.nativeRequests.set(requestId, { resolve, reject, timeoutId });

            if (!this.postNativeMessage(request)) {
                clearTimeout(timeoutId);
                this.nativeRequests.delete(requestId);
                reject(new Error('Не удалось связаться с сервером'));
            }
        });
    }

    onNativeResponse(payload) {
        if (!payload || typeof payload !== 'object') return;
        const requestId = String(payload.requestId || '').trim();
        if (!requestId) return;
        const pending = this.nativeRequests.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timeoutId);
        this.nativeRequests.delete(requestId);
        if (payload.ok) {
            pending.resolve(payload);
        } else {
            pending.reject(new Error(payload.error || 'Операция не удалась'));
        }
    }

    onNativeAuthResponse(payload) {
        if (!payload || typeof payload !== 'object') return;
        const requestId = String(payload.requestId || '').trim();
        if (!requestId) return;
        const pending = this.nativeAuthRequests.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timeoutId);
        this.nativeAuthRequests.delete(requestId);
        if (payload.ok) {
            pending.resolve(payload);
        } else {
            const error = new Error(payload.error || 'Не удалось войти');
            if (payload.status) error.status = Number(payload.status);
            pending.reject(error);
        }
    }

    // После ответа сервера: ключ аккаунта (account_keys.js) и парольная фраза
    // облачного vault. Сбой здесь не отменяет вход — переписка просто останется без
    // облачной синхронизации ключей, а postAuthSetup попробует ещё раз.
    async finishAuthWithAccount(prepared, password) {
        let result = { vaultPassphrase: '' };
        try {
            result = await this.completeAccountLogin(prepared || { scheme: 'password' }, password);
        } catch (e) {
            this.addLogEntry({ type: 'WARN', msg: `Ключ аккаунта не поднят: ${e?.message || e}`, ts: new Date().toLocaleTimeString() });
            this.trace(`finishAuthWithAccount failed error=${e?.message || e}`);
        }
        this.S.auth.vaultPassphrase = String(result.vaultPassphrase || '').trim();
        return result;
    }

    async submitAuth(mode) {
        if (this.S.auth.loading) {
            return;
        }

        const usernameInput = document.getElementById('authUsername');
        const passwordInput = document.getElementById('authPassword');
        const username = (usernameInput?.value || '').trim();
        const password = passwordInput?.value || '';
        const errorBox = document.getElementById('authError');

        if (errorBox) errorBox.textContent = '';
        this.S.auth.error = '';
        if (!username || !password) {
            const msg = 'Введите логин и пароль';
            this.S.auth.error = msg;
            if (errorBox) errorBox.textContent = msg;
            return;
        }

        if (mode === 'register') {
            // Согласие с Правилами сообщества (rules.js) — до любых запросов.
            if (!this.rulesAccepted()) {
                const msg = this.rulesRequiredMessage();
                this.S.auth.error = msg;
                if (errorBox) errorBox.textContent = msg;
                document.getElementById('authRulesAccept')?.focus();
                return;
            }
            if (username.length > 64) {
                const msg = 'Логин слишком длинный: максимум 64 символа';
                this.S.auth.error = msg;
                if (errorBox) errorBox.textContent = msg;
                this.addLogEntry({ type: 'WARN', msg: `Регистрация отклонена для ${username}: ${msg}`, ts: new Date().toLocaleTimeString() });
                return;
            }

            const policyError = this.localPasswordPolicyError(username, password);
            if (policyError) {
                const msg = policyError;
                this.S.auth.error = msg;
                if (errorBox) errorBox.textContent = msg;
                this.addLogEntry({ type: 'WARN', msg: `Регистрация отклонена для ${username}: ${msg}`, ts: new Date().toLocaleTimeString() });
                return;
            }

            // Второй ввод пароля: опечатка в новом пароле иначе обнаружилась бы
            // только при следующем входе — когда исправить её уже нечем.
            const repeatInput = document.getElementById('authPasswordRepeat');
            if (repeatInput && password !== String(repeatInput.value || '')) {
                const msg = 'Пароли не совпадают';
                this.S.auth.error = msg;
                if (errorBox) errorBox.textContent = msg;
                repeatInput.focus();
                return;
            }

            // Почта необязательна в форме: без неё после регистрации откроется
            // экран «Оставить аккаунт без почты?». Окончательно адрес проверяет сервер.
            const emailInput = document.getElementById('authEmail');
            const email = this.emailEnabled() ? String(emailInput?.value || '').trim() : '';
            if (email && !this.looksLikeEmail(email)) {
                const msg = 'Проверьте адрес почты';
                this.S.auth.error = msg;
                if (errorBox) errorBox.textContent = msg;
                emailInput?.focus();
                return;
            }
            // Шаг с почтой — только для регистрации через эту форму: ссылка
            // разработчика (?as=) и прочие программные вызовы executeAuth его не видят.
            this._registrationEmail = { email };
        } else {
            this._registrationEmail = null;
        }

        const authApiBaseUrl = document.getElementById('authApiBaseUrl');
        const typedApiBaseUrl = String(authApiBaseUrl?.value || '').trim();
        if (typedApiBaseUrl) {
            try {
                const current = this.loadNetworkConfig();
                const typedWsBaseUrl = this.deriveWsBaseUrl(typedApiBaseUrl);
                if (typedApiBaseUrl !== current.apiBaseUrl || typedWsBaseUrl !== current.wsBaseUrl) {
                    this.setNetworkConfig({
                        apiBaseUrl: typedApiBaseUrl,
                        wsBaseUrl: typedWsBaseUrl,
                        iceServers: current.iceServers,
                    });
                }
            } catch (e) {
                const msg = e?.message || 'Не удалось сохранить адрес сервера';
                this.S.auth.error = msg;
                if (errorBox) errorBox.textContent = msg;
                return;
            }
        }

        return this.executeAuth(mode, username, password);
    }

    setChangePasswordStatus(text, tone = '') {
        const el = document.getElementById('changePasswordStatus');
        if (!el) return;
        el.textContent = text || '';
        el.hidden = !text;
        el.dataset.tone = tone;
    }

    /**
     * Смена пароля. Две схемы:
     *  • derived-v1 (account_keys.js): на сервер уходят ключи входа из старого и
     *    нового пароля, новая соль и DEK связки, перезавёрнутый новым ключом
     *    хранилища, — одной транзакцией. Vault ключей переписок живёт под секретом из
     *    DEK и не перепубликуется.
     *  • password (старые аккаунты): пароль — ещё и парольная фраза облачного vault,
     *    поэтому сначала vault синхронизируется под старым паролем, затем сервер
     *    меняет пароль (и отзывает все токены), и vault публикуется заново — уже под
     *    новым. Иначе следующий вход с новым паролем не прочитал бы ни одного ключа.
     */
    async changePassword() {
        if (this._changePasswordBusy) return;
        const current = String(document.getElementById('inputCurrentPassword')?.value || '');
        const next = String(document.getElementById('inputNewPassword')?.value || '');
        const repeat = String(document.getElementById('inputNewPasswordRepeat')?.value || '');
        if (!this.S.session?.token) {
            this.setChangePasswordStatus('Сначала войдите в аккаунт.', 'error');
            return;
        }
        if (!current || !next) {
            this.setChangePasswordStatus('Введите текущий и новый пароль.', 'error');
            return;
        }
        if (next !== repeat) {
            this.setChangePasswordStatus('Новый пароль и повтор не совпадают.', 'error');
            return;
        }
        const policyError = this.localPasswordPolicyError(this.myName(), next);
        if (policyError) {
            this.setChangePasswordStatus(`${policyError}.`, 'error');
            return;
        }
        if (next === current) {
            this.setChangePasswordStatus('Новый пароль совпадает с текущим.', 'error');
            return;
        }
        this._changePasswordBusy = true;
        const btn = document.getElementById('changePasswordBtn');
        if (btn) btn.disabled = true;
        this.setChangePasswordStatus('Меняем пароль…');
        let republished = true;
        try {
            // Переведённый аккаунт (account_keys.js): на сервер уходят ключи входа из
            // старого и нового пароля, новая соль и DEK, перезавёрнутый новым ключом
            // хранилища. Vault ключей переписок живёт под секретом из DEK и не меняется.
            const derived = await this.buildDerivedPasswordChange(current, next);
            if (derived) {
                const res = await this.apiFetch(this.apiRoutes.auth.password, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(derived.body),
                    interactive: true,
                });
                if (!res.ok) {
                    const text = await res.text();
                    throw new Error(res.status === 403 ? 'Неверный текущий пароль' : (text || 'Не удалось сменить пароль'));
                }
                const data = await res.json();
                this.applySession({ username: data.username || this.myName(), token: data.token, guest: false });
                this.rememberAuthKdf(this.myName(), derived.params);
                // Состояние — из связки на сервере (DEK, открытый текущим паролем):
                // локальная копия могла устареть после ротации на другом устройстве.
                this.saveAccountState(derived.state);
                this.S.accountKeyStale = false;
                this.S.accountKeyLocked = false;
                // Парольная фраза vault та же (секрет из DEK), но applySession на новом
                // токене её сбросил, а запечатана она токеном — вернуть и перезапечатать.
                const vaultPassphrase = await this.accountVaultSecret(this.loadAccountState());
                if (vaultPassphrase) this.S.auth.vaultPassphrase = vaultPassphrase;
                await this.saveVaultUnlockSecret(this.S.auth.vaultPassphrase, data.token);
                this._authProofMemo = null;
            } else {
                // 1. Свежий vault под старым паролем: ключи, которые есть только на
                // сервере (или только здесь), не должны потеряться при перешифровании.
                if (this.isVaultCloudSyncEnabled() && this.S.auth?.vaultPassphrase) {
                    await this.syncCloudVaultPackage({ reason: 'pre-password-change' });
                }
                // 2. Сервер сверяет текущий пароль, меняет его и выдаёт новый токен.
                const res = await this.apiFetch(this.apiRoutes.auth.password, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ currentPassword: current, newPassword: next }),
                    interactive: true,
                });
                if (!res.ok) {
                    throw new Error((await res.text()) || 'Не удалось сменить пароль');
                }
                const data = await res.json();
                this.applySession({
                    username: data.username || this.myName(),
                    token: data.token,
                    guest: false,
                });
                // 3. Новый пароль = новая парольная фраза: запечатать её новым токеном
                // и опубликовать vault заново (force — старые события ему не читаются).
                this.S.auth.vaultPassphrase = next;
                await this.saveVaultUnlockSecret(next, data.token);
                if (this.isVaultCloudSyncEnabled()) {
                    republished = await this.syncCloudVaultPackage({ passphrase: next, reason: 'password-change', force: true });
                    if (!republished) this.scheduleCloudVaultSync?.(3000);
                }
            }
            for (const id of ['inputCurrentPassword', 'inputNewPassword', 'inputNewPasswordRepeat']) {
                const input = document.getElementById(id);
                if (input) input.value = '';
            }
            this.addLogEntry({ type: 'SUCCESS', msg: 'Пароль изменён, остальные устройства потребуют вход заново', ts: new Date().toLocaleTimeString() });
            this.setChangePasswordStatus(
                republished
                    ? 'Пароль изменён. На других устройствах потребуется войти заново.'
                    : 'Пароль изменён, но ключи ещё не обновлены в облаке — не выходите из аккаунта, синхронизация повторится сама.',
                republished ? 'success' : 'warn',
            );
        } catch (e) {
            this.setChangePasswordStatus(String(e?.message || 'Не удалось сменить пароль'), 'error');
        } finally {
            this._changePasswordBusy = false;
            if (btn) btn.disabled = false;
        }
    }

    continueAsGuest() {
        this.S.auth.dismissed = true;
        this.S.auth.error = '';
        this.clearAuthInputs();
        this.S.auth.fieldsCleared = true;
        this.applySession({ username: '', token: null, guest: true }, { persist: false });
        this.loadContacts();
        this.updateAuthView();
    }

    // `askQuickLogin` — кнопка «Выйти» в настройках. Раньше выход оставлял 7-дневный
    // токен в «Недавних аккаунтах» молча, и следующий за этим устройством входил без
    // пароля; нативный шелл токен тоже не забывал и после перезапуска вписывал его
    // назад (аудит 2026-11-18). Теперь быстрый вход остаётся только по явному выбору.
    async logout({ askQuickLogin = false, forgetQuickLogin = true } = {}) {
        const leaving = { username: this.S.session?.username || '', token: this.S.session?.token || '' };
        if (askQuickLogin && leaving.token && !this.S.session?.guest) {
            const forget = await this.confirmAction({
                title: 'Выйти из аккаунта',
                message: `Оставить быстрый вход в ${leaving.username} на этом устройстве? Тогда любой, кто откроет здесь приложение, войдёт без пароля.`,
                confirmLabel: 'Выйти и забыть вход',
                cancelLabel: 'Оставить быстрый вход',
                danger: false,
            });
            forgetQuickLogin = !!forget;
        }
        // До стирания токена: отписке нужен Authorization (заголовки она берёт синхронно).
        // Сеть не должна держать выход дольше 3 с — не успела, и подписка этого браузера
        // перейдёт к следующему вошедшему, когда он оформит свою.
        await Promise.race([
            Promise.all([this.unsubscribeWebPush(), this.unregisterNativePushDevice()]),
            new Promise(resolve => setTimeout(resolve, 3000)),
        ]);
        this.S.auth.dismissed = false;
        this.S.auth.error = '';
        this.S.auth.flow = null;
        this.S.accountEmail = null;
        this.setAuthMode('login', { clearInputs: true, focus: false });
        this.clearStoredSession();
        // Запасная копия сессии тоже: bootstrapSession берёт её кандидатом наравне
        // с основной, и без этого перезагрузка после «Выйти» снова входила в аккаунт
        // (аудит 2026-11-19). Быстрый вход по явному выбору живёт в «Недавних».
        this.clearLastStoredSession();
        if (forgetQuickLogin && leaving.token) this.forgetRecentAccountEntry(leaving.username, leaving.token);
        // syncNative: шелл обязан забыть токен, иначе держит WS старого аккаунта и
        // подставляет его при следующем запуске (__ZALI_SAVED_SESSION).
        this.applySession({ username: '', token: null, guest: true }, { persist: false, syncNative: true, connectVoiceSocket: false });
        // Выход: отложенные повторы чужих сообщений отменяем, blob-ссылки вложений освобождаем.
        this.cancelBrowserMessageRetries();
        this.revokeBrowserAttachmentUrls();
        // Незаконченное досыпание байтов из хранилища оболочки бросается (restoreNativeAttachmentBytes).
        this._nativeAtt = null;
        // Карта: чужие точки из памяти, слежка за геопозицией — стоп (geo.js).
        this.geoReset?.();
        this.S.contacts = [];
        this.S.users = [];
        this.S.current = null;
        this.S.unread = {};
        this.S.channelUnread = {};
        this.syncTaskbarBadge();
        this.resetVoiceState({ preserveInvite: false });
        this.disconnectBrowserVoiceSocket();
        // Выход: оболочка перестаёт опрашивать процессы, чужие статусы забываются.
        this.syncGameDetector();
        this.publishGameActivity();
        // A rotating TURN credential encodes the account it was issued to, so the
        // next person to sign in on this device must not inherit it.
        this._voiceTurnCredentials = null;
        this._voiceTurnFetchInFlight = null;
        this.renderContacts();
        this.scheduleRenderMessages();
        this.updateAuthView();
        this.addLogEntry({ type: 'WARN', msg: 'Сеанс завершён', ts: new Date().toLocaleTimeString() });
    }

    async addContactFromInput(usernameOverride = null) {
        if (!this.S.session?.token) {
            const msg = 'Сначала войдите в аккаунт, чтобы добавлять контакты';
            this.addLogEntry({ type: 'WARN', msg, ts: new Date().toLocaleTimeString() });
            this.S.auth.error = msg;
            this.setContactStatus(msg, 'error');
            this.updateAuthView();
            return;
        }

        const input = document.getElementById('searchInput');
        const rawUsername = (usernameOverride ?? input?.value ?? '').trim();
        if (!rawUsername) {
            const msg = 'Введите логин контакта';
            this.setContactStatus(msg);
            if (input) {
                input.focus();
                input.select?.();
            }
            this.renderContactSuggestions(true);
            return;
        }

        this.setContactStatus('');
        const lowerRawUsername = rawUsername.toLowerCase();
        const exactInCache = Array.isArray(this.S.users)
            ? this.S.users.some(user => String(user || '').trim().toLowerCase() === lowerRawUsername)
            : false;
        let username = this.resolveContactInputUsername(rawUsername);

        if (!exactInCache && rawUsername.length >= 3) {
            await this.loadUsers(rawUsername, { interactive: true });
            const exactAfterLoad = Array.isArray(this.S.users)
                ? this.S.users.find(user => String(user || '').trim().toLowerCase() === lowerRawUsername)
                : null;
            if (exactAfterLoad) {
                username = String(exactAfterLoad).trim();
            } else {
                const suggestions = this.getContactSuggestions(rawUsername);
                if (suggestions.length === 1) {
                    username = String(suggestions[0]).trim();
                } else if (suggestions.length > 1) {
                    const msg = 'Выберите контакт из списка';
                    this.setContactStatus(msg, 'error');
                    this.renderContactSuggestions(true);
                    if (input) input.focus();
                    return;
                }
            }
        }

        if (!username) {
            const msg = 'Введите логин контакта';
            this.setContactStatus(msg);
            if (input) input.focus();
            return;
        }

        if (this.S.contacts?.some?.(u => String(u || '').trim().toLowerCase() === username.toLowerCase())) {
            const msg = `Контакт уже добавлен: ${username}`;
            this.setContactStatus(msg, 'success');
            this.addLogEntry({ type: 'INFO', msg, ts: new Date().toLocaleTimeString() });
            if (input) {
                input.value = '';
                input.focus();
            }
            this.updateContactAddButtonState();
            this.hideContactSuggestions();
            return;
        }

        this.unhideContact(username);
        try {
            if (this.isWindowsNativeAuth()) {
                const payload = await this.requestNativeAction({
                    type: NativeMessageTypes.ADD_CONTACT_REQUEST,
                    username,
                });
                this.setContacts(Array.isArray(payload?.data?.contacts) ? payload.data.contacts : []);
                if (input) input.value = '';
                this.updateContactAddButtonState();
                this.hideContactSuggestions();
                this.setContactStatus(`Контакт добавлен: ${username}`, 'success');
                this.addLogEntry({ type: 'SUCCESS', msg: `Контакт добавлен: ${username}`, ts: new Date().toLocaleTimeString() });
                return;
            }
            const requestAddContact = async () => {
                return await this.apiFetch(this.apiRoutes.contacts.list, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username }),
                    interactive: true,
                });
            };

            let res = null;
            let lastError = null;
            for (let attempt = 0; attempt < 2; attempt += 1) {
                try {
                    res = await requestAddContact();
                    lastError = null;
                    break;
                } catch (err) {
                    lastError = err;
                    const msg = String(err?.message || err || '');
                    if (!/load failed|failed to fetch|network error|abort/i.test(msg) || attempt === 1) {
                        break;
                    }
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
            }
            if (!res) {
                throw lastError || new Error('Не удалось добавить контакт');
            }
            if (!res.ok) {
                const text = await res.text();
                throw new Error(text || 'Не удалось добавить контакт');
            }
            const data = await res.json();
            this.setContacts(Array.isArray(data?.contacts) ? data.contacts : []);
            if (input) input.value = '';
            this.updateContactAddButtonState();
            this.hideContactSuggestions();
            this.setContactStatus(`Контакт добавлен: ${username}`, 'success');
            this.addLogEntry({ type: 'SUCCESS', msg: `Контакт добавлен: ${username}`, ts: new Date().toLocaleTimeString() });
        } catch (e) {
            const apiBase = this.getApiBaseUrl();
            const rawMessage = String(e?.message || 'Не удалось добавить контакт');
            const message = NETWORK_FAILURE_TEXT_RE.test(rawMessage)
                ? `Не удалось добавить контакт на ${apiBase}. Проверь адрес сервера и попробуй ещё раз.`
                : rawMessage;
            this.setContactStatus(message, 'error');
            if (/пользователь не найден/i.test(message)) {
                this.renderContactSuggestions(true);
            }
            this.addLogEntry({ type: 'ERROR', msg: message, ts: new Date().toLocaleTimeString() });
        }
    }

    async removeContact(username) {
        if (!this.S.session?.token) {
            this.addLogEntry({ type: 'WARN', msg: 'Удаление контактов доступно только после входа', ts: new Date().toLocaleTimeString() });
            return;
        }
        try {
            if (this.isWindowsNativeAuth()) {
                const payload = await this.requestNativeAction({
                    type: NativeMessageTypes.REMOVE_CONTACT_REQUEST,
                    username,
                });
                this.dropContactLocally(username, payload?.data?.contacts);
                return;
            }
            const res = await this.apiFetch(this.apiRoutes.contacts.byUsername(username), { method: 'DELETE', interactive: true });
            if (!res.ok) {
                const text = await res.text();
                throw new Error(text || 'Не удалось удалить контакт');
            }
            const data = await res.json();
            this.dropContactLocally(username, data?.contacts);
        } catch (e) {
            this.addLogEntry({ type: 'ERROR', msg: e.message || 'Не удалось удалить контакт', ts: new Date().toLocaleTimeString() });
        }
    }

    /** Убирает чат вместе с контактом: из списка, из открытого окна и из памяти «текущего». */
    dropContactLocally(username, contacts) {
        this.hideContact(username);
        this.S.unread[username] = 0;
        if (this.loadStoredCurrentContact() === username) this.saveStoredCurrentContact(null);
        if (this.S.current === username) this.S.current = null;
        this.setContacts(Array.isArray(contacts) ? contacts : []);
        this.renderContacts();
        this.scheduleRenderMessages();
    }

    // ── Экран ошибки входа ───────────────────────────────────────────────
    // Тот же #authOverlay, другая витрина и другое наполнение: сообщение, повтор и
    // смена сервера авторизации. Состояние — S.auth.failure; пока оно есть и сессии
    // нет, оверлей несёт класс is-error (см. updateAuthView).

    classifyAuthFailure(error, mode = 'login') {
        const raw = String(error?.message || error || '').trim();
        const status = Number(error?.status || 0);
        const timedOut = /timed out|timeout|время ожидания/i.test(raw);
        const offline = NETWORK_FAILURE_TEXT_RE.test(raw) || /connection|offline/i.test(raw);
        const server = status >= 500;
        const registering = mode === 'register';
        if (offline || timedOut || server) {
            const api = (() => { try { return this.loadNetworkConfig().apiBaseUrl || ''; } catch (e) { return ''; } })();
            const message = server
                ? 'Сервер авторизации ответил ошибкой. Попробуйте ещё раз чуть позже.'
                : (timedOut ? 'Сервер авторизации не ответил вовремя.' : 'Не удалось связаться с сервером авторизации.');
            const detailParts = [];
            if (api) detailParts.push(api);
            if (server) detailParts.push(`HTTP ${status}`);
            else if (raw && !/не удалось связаться/i.test(raw)) detailParts.push(raw);
            return {
                kind: 'connection',
                title: 'Нет связи с сервером',
                hint: 'Дело не в логине и пароле: до сервера авторизации не удалось достучаться.',
                message,
                detail: detailParts.join(' · ').slice(0, 220),
            };
        }
        return {
            kind: 'rejected',
            title: registering ? 'Не удалось создать аккаунт' : 'Не удалось войти',
            hint: registering ? 'Измените данные и попробуйте ещё раз.' : 'Проверьте логин и пароль и попробуйте ещё раз.',
            message: raw || 'Сервер отклонил запрос.',
            detail: '',
        };
    }

    showAuthFailure({ error, mode = 'login', retry = null } = {}) {
        const info = this.classifyAuthFailure(error, mode);
        this.S.auth.failure = { ...info, mode, retry, retrying: false };
        this.updateAuthView();
        requestAnimationFrame(() => {
            document.getElementById('authRetryBtn')?.focus({ preventScroll: true });
        });
    }

    dismissAuthFailure({ focus = true } = {}) {
        if (!this.S.auth.failure) return;
        this.S.auth.failure = null;
        this.updateAuthView();
        if (focus) {
            const username = document.getElementById('authUsername');
            const password = document.getElementById('authPassword');
            const target = String(username?.value || '').trim() ? password : username;
            requestAnimationFrame(() => target?.focus({ preventScroll: true }));
        }
    }

    // Связь пропала — повторяем тот же вход; отказ сервера — возвращаем к форме с
    // уже введённым логином, повторять тот же пароль незачем.
    async retryAuthFailure() {
        const failure = this.S.auth.failure;
        if (!failure || this.S.auth.loading) return;
        if (failure.kind === 'connection' && typeof failure.retry === 'function') {
            failure.retrying = true;
            this.updateAuthView();
            try {
                await failure.retry();
            } catch (e) {
                this.trace(`authRetry error=${e?.message || e}`);
            }
            if (this.S.auth.failure === failure) {
                failure.retrying = false;
                this.updateAuthView();
            }
            return;
        }
        this.dismissAuthFailure({ focus: true });
    }

    syncAuthFailServerInput({ force = false } = {}) {
        const input = document.getElementById('authFailApiBaseUrl');
        if (!input) return;
        let apiBaseUrl = '';
        try { apiBaseUrl = this.loadNetworkConfig().apiBaseUrl || ''; } catch (e) {}
        const typing = document.activeElement === input;
        if (force || (!typing && input.dataset.dirty !== '1')) input.value = apiBaseUrl;
    }

    async changeAuthServerFromFailure() {
        const input = document.getElementById('authFailApiBaseUrl');
        const note = document.getElementById('authFailServerNote');
        const setNote = (text, isError = false) => {
            if (!note) return;
            note.textContent = text;
            note.classList.toggle('is-error', !!isError);
        };
        const apiBaseUrl = String(input?.value || '').trim();
        if (!apiBaseUrl) {
            setNote('Укажите адрес сервера, например https://msgs.zalikus.org', true);
            input?.focus({ preventScroll: true });
            return;
        }
        try {
            const current = this.loadNetworkConfig();
            this.setNetworkConfig({
                apiBaseUrl,
                wsBaseUrl: this.deriveWsBaseUrl(apiBaseUrl),
                iceServers: current.iceServers,
            });
        } catch (e) {
            setNote(e?.message || 'Не удалось сохранить адрес сервера', true);
            return;
        }
        if (input) input.dataset.dirty = '0';
        this.addLogEntry({ type: 'SUCCESS', msg: `Адрес сервера обновлён: ${apiBaseUrl}`, ts: new Date().toLocaleTimeString() });
        setNote('');
        const failure = this.S.auth.failure;
        if (failure?.kind === 'connection' && typeof failure.retry === 'function') {
            await this.retryAuthFailure();
        } else {
            this.dismissAuthFailure({ focus: true });
        }
    }

    renderAuthFailure() {
        const el = document.getElementById('authFail');
        if (!el) return;
        const failure = this.S.session?.token ? null : this.S.auth.failure;
        if (this.S.session?.token) this.S.auth.failure = null;
        document.getElementById('authOverlay')?.classList.toggle('is-error', !!failure);
        el.hidden = !failure;
        if (!failure) return;
        const set = (id, text) => {
            const node = document.getElementById(id);
            if (node && node.textContent !== text) node.textContent = text;
        };
        set('authFailTitle', failure.title);
        set('authFailHint', failure.hint);
        set('authFailMsgText', failure.message);
        const detail = document.getElementById('authFailMsgDetail');
        if (detail) {
            detail.hidden = !failure.detail;
            set('authFailMsgDetail', failure.detail || '');
        }
        const busy = !!(failure.retrying || this.S.auth.loading);
        const retryBtn = document.getElementById('authRetryBtn');
        if (retryBtn) {
            retryBtn.disabled = busy;
            set('authRetryBtn', failure.retrying ? 'Подключаемся…' : 'Повторить попытку');
        }
        const back = document.getElementById('authFailBackBtn');
        if (back) {
            // Отказ сервера и так возвращает к форме кнопкой «Повторить попытку».
            back.hidden = failure.kind !== 'connection';
            back.disabled = busy;
        }
        const serverBtn = document.getElementById('authFailServerBtn');
        if (serverBtn) serverBtn.disabled = busy;
        this.syncAuthFailServerInput();
    }

    updateAuthView() {
        // Ссылка …/server/<код> или …/profile/<имя>, с которой открыли страницу,
        // отрабатывается, как только есть сессия (см. deep_links.js).
        this.scheduleDeepLinkConsume?.();
        const overlay = document.getElementById('authOverlay');
        if (overlay) {
            // Шаг с почтой после регистрации идёт уже с сессией — экран входа держится,
            // пока шаг не закончен (account_email.js).
            const shouldShow = (!this.S.session?.token && !this.S.auth.dismissed) || !!this.S.auth.flow;
            // Скрытый экран входа уходил только в opacity: 0 + visibility: hidden и
            // оставался в раскладке со всей картинкой (127 узлов SVG) и её бесконечными
            // анимациями (auth-art-*). Chromium невидимое не обсчитывает, WebKit (macOS)
            // гоняет такие анимации каждый кадр, всё время работы приложения — фон под
            // любой прокруткой. После затухания — display: none (hidden), перед показом
            // снимаем и даём браузеру кадр, чтобы появление осталось плавным.
            clearTimeout(this._authOverlayHideTimer);
            if (shouldShow) {
                if (overlay.hidden) {
                    overlay.hidden = false;
                    void overlay.offsetWidth;
                }
                overlay.classList.add('visible');
            } else {
                overlay.classList.remove('visible');
                if (!overlay.hidden) {
                    this._authOverlayHideTimer = setTimeout(() => {
                        if (!overlay.classList.contains('visible')) overlay.hidden = true;
                    }, 320);
                }
            }
            // Пока нет сессии, в заголовке окна не показываем чужое состояние
            // (имя чата, индикатор соединения): см. body.auth-open в style.css.
            document.body.classList.toggle('auth-open', shouldShow);
            // The overlay covers whichever view is active underneath, so a
            // native bottom bar must come back while it is up and re-hide once
            // it closes onto the chat screen (notifyNativeMobileNav reads it).
            if (!shouldShow) this.landMobileOnListIfEmpty?.();
            // Приветствие, прерванное перезагрузкой, встаёт снова (флаг — welcome_tour.js).
            if (!shouldShow) this.maybeShowWelcomeTour?.();
            this.syncNativeMobileNav();
        }

        const authTitle = document.getElementById('authTitle');
        const authHint = document.getElementById('authHint');
        const authError = document.getElementById('authError');
        const loginBtn = document.getElementById('authLoginBtn');
        const regBtn = document.getElementById('authRegisterBtn');
        const guestBtn = document.getElementById('authGuestBtn');
        const vaultSyncNote = document.getElementById('authVaultSyncNote');
        // Менеджеры паролей различают вход и регистрацию по autocomplete.
        const registering = this.S.auth.mode === 'register';
        document.getElementById('authPassword')?.setAttribute('autocomplete', registering ? 'new-password' : 'current-password');
        // Поля регистрации (почта, повтор пароля) и «Забыли пароль?» у входа. Почта —
        // только если сервер умеет её отправлять (/api/auth/email/config).
        if (this.S.emailConfig === undefined || this.S.emailConfig?.unknown) void this.loadEmailConfig?.();
        const mailOn = this.emailEnabled();
        const repeatInput = document.getElementById('authPasswordRepeat');
        if (repeatInput) repeatInput.hidden = !registering;
        const emailInput = document.getElementById('authEmail');
        if (emailInput) emailInput.hidden = !(registering && mailOn);
        const forgotBtn = document.getElementById('authForgotBtn');
        if (forgotBtn) forgotBtn.hidden = registering || !mailOn || !!this.S.session?.token;
        this.renderAuthFlow();
        if (authTitle) authTitle.textContent = this.S.auth.mode === 'register' ? 'Создание аккаунта' : 'Вход в аккаунт';
        if (authHint) authHint.textContent = this.S.auth.mode === 'register'
            ? 'Зарегистрируйтесь, чтобы сохранить контакты и историю.'
            : 'Войдите, чтобы синхронизировать сообщения и контакты.';
        if (vaultSyncNote) {
            vaultSyncNote.textContent = this.isVaultCloudSyncEnabled()
                ? 'Ключи переписки будут подгружены из облака при входе.'
                : 'Ключи переписки останутся только на этом устройстве.';
        }
        if (authError) authError.textContent = this.S.auth.error || '';
        if (loginBtn) loginBtn.textContent = this.S.auth.loading
            ? 'Входим...'
            : (this.S.auth.mode === 'register' ? 'Создать аккаунт' : 'Войти');
        if (regBtn) regBtn.textContent = this.S.auth.mode === 'register' ? 'Уже есть аккаунт' : 'Создать аккаунт';
        if (loginBtn) loginBtn.disabled = this.S.auth.loading;
        if (regBtn) regBtn.disabled = this.S.auth.loading;
        if (guestBtn) guestBtn.disabled = this.S.auth.loading;
        this.syncAuthNetworkInput();
        this.renderAuthRulesControls();
        this.renderAuthFailure();
        this.renderVaultCloudSyncControls();
        if (!this.S.session?.token && overlay && overlay.classList.contains('visible') && !this.S.auth.fieldsCleared && !this.S.auth.loading) {
            this.clearAuthInputs();
            this.S.auth.fieldsCleared = true;
        }
        this.renderSidebarProfile();
    }

    initChat(name) { 
        if (!this.S.chats[name]) this.S.chats[name] = []; 
    }

    ensureContact(name, timestamp = null) {
        if (!name || name === this.myName()) return;
        // Старая история удалённого чата складывается в S.chats, но в список не возвращает.
        if (!this.S.contacts.includes(name) && !this.isContactHidden(name, timestamp)) {
            this.S.contacts = [name, ...this.S.contacts];
        }
        this.initChat(name);
    }
});
