// --- ZaliInterface: Реестр ключей разговоров и облачный vault-снапшот. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    conversationKeysStorageKey() {
        return `zali_conversation_keys_v2${this._userSuffix()}`;
    }

    cloudVaultSnapshotStorageKey() {
        return `zali_cloud_vault_snapshot_v2${this._userSuffix()}`;
    }

    vaultUnlockStorageKey() {
        return `zali_vault_unlock_v2${this._userSuffix()}`;
    }

    keyMaterialEpochStorageKey() {
        return `zali_key_material_epoch${this._userSuffix()}`;
    }

    vaultResetPendingStorageKey() {
        return `zali_vault_reset_pending_v2${this._userSuffix()}`;
    }

    vaultCloudSyncEnabledStorageKey() {
        return `zali_vault_cloud_sync_enabled_v1${this._userSuffix()}`;
    }

    /// Most candidate keys one republish answer may carry. `alt:` entries accumulate
    /// for the life of a conversation and nothing prunes them, while each candidate
    /// costs an envelope POST per device of every participant — so an unbounded
    /// answer turns one request into a fan-out proportional to the whole key history.
    /// Candidates come back newest-first (active key, then alts in insertion order),
    /// which is the order a requester is most likely to need.
    static get MAX_REPUBLISH_CANDIDATES() { return 6; }

    /// Most keys tried against one archive before giving up. Every candidate that does
    /// not fit costs two PBKDF2-SHA256 passes at 210 000 iterations (the archive
    /// session key, then the body), charged per message — so an account that has
    /// accumulated dozens of `alt:` keys was spending seconds of CPU on each
    /// unreadable message, and repeating it on every refresh. Kept identical to the
    /// native shells (`Coordinator.maxDecryptCandidates`, `MAX_DECRYPT_CANDIDATES`).
    static get MAX_DECRYPT_CANDIDATES() { return 12; }

    loadVaultCloudSyncEnabled() {
        try {
            const raw = localStorage.getItem(this.vaultCloudSyncEnabledStorageKey());
            if (raw == null) return false;
            return String(raw).trim().toLowerCase() !== 'false';
        } catch (e) {
            return false;
        }
    }

    saveVaultCloudSyncEnabled(enabled) {
        try {
            localStorage.setItem(this.vaultCloudSyncEnabledStorageKey(), enabled ? 'true' : 'false');
        } catch (e) {}
    }

    applyVaultCloudSyncEnabled(enabled, { persistLocal = true } = {}) {
        const next = !!enabled;
        this.S.auth.cloudVaultSyncEnabled = next;
        if (persistLocal) {
            this.saveVaultCloudSyncEnabled(next);
        }
        this.renderVaultCloudSyncControls();
        this.updateAuthView();
    }

    isVaultCloudSyncEnabled() {
        return !!this.S.auth?.cloudVaultSyncEnabled;
    }

    async saveAccountVaultCloudSyncEnabled(enabled) {
        if (!this.S.session?.token) return false;
        try {
            const res = await this.apiFetch(this.apiRoutes.auth.me, {
                method: 'PATCH',
                body: JSON.stringify({ cloudVaultSyncEnabled: !!enabled }),
            });
            if (!res.ok) {
                throw new Error(await res.text().catch(() => 'Не удалось сохранить настройку'));
            }
            const data = await res.json().catch(() => null);
            if (data && typeof data.cloudVaultSyncEnabled !== 'undefined') {
                this.applyVaultCloudSyncEnabled(!!data.cloudVaultSyncEnabled, { persistLocal: true });
            }
            return true;
        } catch (e) {
            this.trace(`saveAccountVaultCloudSyncEnabled failed error=${e?.message || e}`);
            this.S.auth.error = e?.message || 'Не удалось сохранить настройку облачной синхронизации ключей';
            this.updateAuthView();
            return false;
        }
    }

    async setVaultCloudSyncEnabled(enabled) {
        const next = !!enabled;
        const previous = this.isVaultCloudSyncEnabled();
        this.applyVaultCloudSyncEnabled(next, { persistLocal: true });
        if (this.S.session?.token) {
            const ok = await this.saveAccountVaultCloudSyncEnabled(next);
            if (!ok) {
                this.applyVaultCloudSyncEnabled(previous, { persistLocal: true });
                return;
            }
        }
        if (this.cloudVaultSyncTimer) {
            clearTimeout(this.cloudVaultSyncTimer);
            this.cloudVaultSyncTimer = 0;
        }
        if (this.S.auth.cloudVaultSyncEnabled && this.S.session?.token && this.S.auth?.vaultPassphrase) {
            void this.syncCloudVaultPackage({ passphrase: this.S.auth.vaultPassphrase, reason: 'vault-sync-enabled' });
        }
    }

    renderVaultCloudSyncControls() {
        const checkbox = document.getElementById('inputVaultCloudSyncEnabled');
        if (checkbox) {
            checkbox.checked = this.isVaultCloudSyncEnabled();
        }
    }

    // Canonical form of a conversation scope.
    //
    // The scope string used to be built from whatever casing the caller happened
    // to hold — a contact typed by hand, a username off a message, a roster entry
    // — while the registry, the envelope table and the server's participant check
    // all compare it byte-exactly. One differently-cased character therefore
    // forked a conversation into two scopes that could never converge: separate
    // registry claims, separate envelope buckets, and a 403 from the server for
    // whichever side held the mis-cased form (its own username no longer matches
    // either participant). Production carried both `dm:pivovarca:zalikus` and
    // `dm:Pivovarca:zalikus` in the registry although only `Pivovarca` exists as
    // an account, plus scopes naming users that never existed at all.
    //
    // `server:` scopes are left alone: their ids come from the server, so every
    // participant already derives the identical string.
    canonicalConversationScope(scope) {
        const value = String(scope || '').trim();
        if (!value.startsWith('dm:')) return value;
        const parts = value.split(':');
        if (parts.length !== 3) return value;
        const a = parts[1].trim().toLowerCase();
        const b = parts[2].trim().toLowerCase();
        if (!a || !b) return value;
        // Sorted on the lowercased form, not merely lowercased after sorting:
        // `Zulu` sorts before `test` by UTF-16 code unit but after it once
        // lowercased, so sorting the original casing would leave the participant
        // order itself case-dependent.
        return `dm:${[a, b].sort().join(':')}`;
    }

    // Scopes are canonically lowercased, but the API addresses users by their real
    // casing (`users.username` is a case-sensitive primary key), so a name taken
    // back out of a scope must be mapped to the casing the server knows before it
    // can be used in a request path.
    resolveKnownUsernameCasing(username) {
        const value = String(username || '').trim();
        if (!value) return '';
        const lower = value.toLowerCase();
        const me = String(this.myName() || '').trim();
        if (me && me.toLowerCase() === lower) return me;
        for (const pool of [this.S.contacts, this.S.users]) {
            if (!Array.isArray(pool)) continue;
            const hit = pool.find(item => String(item || '').trim().toLowerCase() === lower);
            if (hit) return String(hit).trim();
        }
        return value;
    }

    conversationScopeKey(peer = null, serverId = null, channelId = null) {
        const sid = String(serverId || '').trim();
        const cid = String(channelId || '').trim();
        if (sid && cid) {
            return `server:${sid}:${cid}`;
        }
        const me = String(this.myName() || '').trim();
        const other = String(peer || this.S.current || '').trim();
        if (!me || !other) return '';
        return this.canonicalConversationScope(`dm:${me}:${other}`);
    }

    isServerChannelScope(scope) {
        return /^server:[^:]+:.+$/.test(String(scope || '').trim());
    }

    // Ключ канала сервера ВЫВОДИТСЯ из его scope, а не разыгрывается случайно.
    //
    // Раньше канал жил по той же схеме, что и личная переписка: первый открывший
    // придумывал случайный ключ и рассылал его остальным участникам конвертами
    // ECDH, по одному на устройство. Для диалога двоих это работает, для канала —
    // нет: доставка конверта зависит от того, зарегистрировано ли устройство
    // получателя, дошёл ли до него конверт и не придумал ли он тем временем свой
    // ключ. На практике читать канал могли ровно те двое, у кого обмен случайно
    // сошёлся, а остальные видели «Зашифрованное сообщение недоступно».
    //
    // Теперь ключ = SHA-256 от префикса и scope. Его одинаково и мгновенно
    // вычисляет каждый участник, локально, без сети, без конвертов, без реестра —
    // и новый участник читает всю историю канала сразу, ничего не запрашивая.
    //
    // Плата названа прямо: это НЕ сквозное шифрование. Кто знает id сервера и
    // канала — знает и ключ, а сервер их знает по определению. Шифрование здесь
    // защищает архив в покое и на транспорте, но не от самого сервера. Для личных
    // переписок (`dm:`) всё остаётся как было — там сквозной обмен ключами имеет
    // смысл и работает.
    async deriveServerChannelKey(scope) {
        const scoped = String(scope || '').trim();
        if (!this.isServerChannelScope(scoped)) return '';
        if (!this._derivedChannelKeys) this._derivedChannelKeys = new Map();
        const cached = this._derivedChannelKeys.get(scoped);
        if (cached) return cached;
        const material = new TextEncoder().encode(`zali-channel-key-v1:${scoped}`);
        const digest = await crypto.subtle.digest('SHA-256', material);
        const key = this.base64FromBytes(new Uint8Array(digest))
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
        this._derivedChannelKeys.set(scoped, key);
        return key;
    }

    // Делает выводимый ключ активным для канала. Прежний случайный ключ не
    // выбрасывается, а уезжает в кандидаты (`alt:`) — иначе история, зашифрованная
    // до перехода, стала бы нечитаемой на этом же устройстве.
    async adoptDerivedChannelKey({ scope, serverId = null, channelId = null, reason = 'auto' } = {}) {
        const scoped = String(scope || '').trim();
        const derived = await this.deriveServerChannelKey(scoped);
        if (!derived) return '';
        let changed = false;
        await this.withConversationKeysWriteLock(() => {
            const stored = this.loadStoredConversationKeys();
            if (this.setActiveConversationKey(stored, scoped, derived)) {
                this.saveStoredConversationKeys(stored);
                changed = true;
            }
        });
        if (changed) this.trace(`adoptDerivedChannelKey reason=${reason} scope=${scoped} switched=true`);
        this.setKey(derived);
        this.syncNativeConversationKeys();
        this.updateCryptoKeyDisplay({ key: derived, serverId, channelId });
        return derived;
    }

    addAltConversationKey(stored, scope, key) {
        // Store a non-active conversation key so it still appears in the candidate
        // pool used for decryption (native tries every value of the keys map), while
        // leaving stored[scope] — the active key used for sending — untouched.
        const value = String(key || '').trim();
        if (!value || !scope) return false;
        if (String(stored[scope] || '').trim() === value) return false;
        // Map key embeds the value, so re-adding the same key is idempotent.
        const altKey = `alt:${scope}:${value}`;
        if (Object.prototype.hasOwnProperty.call(stored, altKey)) return false;
        stored[altKey] = value;
        return true;
    }

    // Switches the active (sending) key for a scope while keeping the outgoing one
    // in the candidate pool.
    //
    // Every adoption site used to do this by hand as
    //     addAltConversationKey(stored, scope, current); stored[scope] = next;
    // which silently dropped `current` every single time: at that moment
    // stored[scope] IS current, so addAltConversationKey's "already the active key"
    // guard returned false without storing anything, and the next line overwrote it.
    // The device then could not decrypt its own already-sent messages — the exact
    // «перебрано ключей N (ни один не подошёл)» symptom, produced by the very code
    // meant to prevent it. Doing the demotion in one place makes the order
    // impossible to get wrong again.
    setActiveConversationKey(stored, scope, nextKey) {
        const scoped = String(scope || '').trim();
        const next = String(nextKey || '').trim();
        if (!scoped || !next) return false;
        const current = String(stored[scoped] || '').trim();
        if (current === next) return false;
        stored[scoped] = next;
        if (current) this.addAltConversationKey(stored, scoped, current);
        return true;
    }

    // ---------------------------------------------------------------------
    // Хранилище случайных ключей переписок — теперь только для чтения истории.
    //
    // Ключи личных переписок выводятся из ключей аккаунтов (dm_keys.js), ключи
    // каналов — из scope (deriveServerChannelKey). Других scope нет, поэтому
    // случайный ключ больше не генерируется, а реестр канонических ключей
    // (server/src/conversation_keys.rs: claim/lookup/takeover) клиенту не нужен —
    // он выбирал, каким из случайных ключей ОТПРАВЛЯТЬ, а отправляют теперь только
    // выводимыми. Прежние ключи (активный и `alt:`) остаются кандидатами на
    // расшифровку; добирать недостающие помогает republish (requestKeyRepublish,
    // handleKeyRepublishRequest, «восстановить историю»).
    //
    // Наружу уходит только SHA-256-отпечаток ключа (conversationKeyId).
    // ---------------------------------------------------------------------

    async conversationKeyId(key) {
        const value = String(key || '').trim();
        if (!value) return '';
        if (!this._keyIdCache) this._keyIdCache = new Map();
        const cached = this._keyIdCache.get(value);
        if (cached) return cached;
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
        const id = this.base64FromBytes(new Uint8Array(digest))
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
        this._keyIdCache.set(value, id);
        return id;
    }

    // Serializes read-modify-write cycles over the conversation-key store: callers
    // fire unawaited (channel-key adoption, envelope import), and two concurrent
    // load → mutate → save cycles would otherwise let the later save clobber the
    // earlier one's write.
    withConversationKeysWriteLock(fn) {
        const previous = this._conversationKeysWriteLock || Promise.resolve();
        const run = previous.then(fn, fn);
        this._conversationKeysWriteLock = run.catch(() => {});
        return run;
    }

    // Every key this device could decrypt with for a scope: the active one plus
    // every `alt:` candidate.
    conversationKeyCandidates(stored, scope) {
        const scoped = String(scope || '').trim();
        if (!scoped) return [];
        const out = [];
        const push = (value) => {
            const key = String(value || '').trim();
            if (key && !out.includes(key)) out.push(key);
        };
        push(stored[scoped]);
        const prefix = `alt:${scoped}:`;
        for (const [name, value] of Object.entries(stored || {})) {
            if (name.startsWith(prefix)) push(value);
        }
        return out;
    }

    async requestKeyRepublish(scope, { reason = 'auto' } = {}) {
        const scoped = String(scope || '').trim();
        if (!scoped || !this.S.session?.token) return false;
        // Личной переписке переотправка не поможет: недостающий ключ довыводится
        // (repairDmKeysForDecryptFailure), а не запрашивается у собеседника.
        if (this.isDmScope(scoped)) return false;
        try {
            const res = await this.apiFetch(this.apiRoutes.conversationKeys.republish, {
                method: 'POST',
                includeDeviceId: true,
                body: JSON.stringify({ scope: scoped }),
            });
            if (!res.ok) throw new Error(await res.text().catch(() => 'republish request failed'));
            this.trace(`requestKeyRepublish reason=${reason} scope=${scoped}`);
            return true;
        } catch (e) {
            this.trace(`requestKeyRepublish failed reason=${reason} scope=${scoped} error=${e?.message || e}`);
            return false;
        }
    }

    // Fold legacy, differently-cased scope strings onto their canonical form.
    //
    // Applied on every load rather than once: a legacy-cased scope can arrive at
    // any time from the cloud vault or from a peer still running a client that
    // predates canonicalConversationScope, and a key filed under a scope nobody
    // looks up any more is a key that has been silently lost.
    canonicalizeConversationKeyScopes(map) {
        const source = map && typeof map === 'object' ? map : {};
        const out = {};
        const demoted = [];
        for (const [rawScope, rawValue] of Object.entries(source)) {
            const value = String(rawValue || '').trim();
            if (!value) continue;
            const scope = String(rawScope || '');
            if (scope.startsWith('alt:')) {
                // `alt:<scope>:<value>`; both scope kinds are exactly 3 segments and
                // the value is base64url, so it never contributes a colon. The map
                // key embeds the value, so it is rebuilt rather than renamed.
                const parts = scope.split(':');
                const rebuilt = `alt:${this.canonicalConversationScope(parts.slice(1, 4).join(':'))}:${value}`;
                out[rebuilt] = value;
                continue;
            }
            const canonical = this.canonicalConversationScope(scope);
            if (!Object.prototype.hasOwnProperty.call(out, canonical)) {
                out[canonical] = value;
            } else if (out[canonical] !== value) {
                // Two casings of one conversation each carried a key. Neither may be
                // dropped: whichever loses the active slot still decrypts whatever
                // history was written under it, so it survives as a candidate.
                demoted.push([canonical, value]);
            }
        }
        for (const [canonical, value] of demoted) {
            this.addAltConversationKey(out, canonical, value);
        }
        return out;
    }

    loadStoredConversationKeys() {
        try {
            // No fallback to the legacy unsuffixed 'zali_conversation_keys_v2' key — see
            // the comment in loadStoredMessageCache() for why: this one is the most
            // severe case, since it would hand a brand-new account every per-DM E2E key
            // a previous, unrelated account on this browser ever had.
            // Both stores are read AND merged, never one-or-the-other. Conversation
            // keys used to live in sessionStorage with localStorage actively deleted
            // on every save, which meant every browser/PWA restart (and every native
            // shell without a key-injection bridge — iOS and Android have none) came
            // up with an empty key map. An empty map is indistinguishable from "this
            // conversation has no key yet", so the client invented a fresh random key
            // and encrypted real messages with it. Losing key material is strictly
            // worse than storing it at rest in a store the same origin already owns.
            const storageKey = this.conversationKeysStorageKey();
            const readRaw = (store) => {
                try {
                    return store.getItem(storageKey);
                } catch (e) {
                    return null;
                }
            };
            const parseRaw = (raw) => {
                try {
                    if (!raw) return null;
                    const parsed = JSON.parse(raw);
                    return parsed && typeof parsed === 'object' ? parsed : null;
                } catch (e) {
                    return null;
                }
            };
            const injectedRef = this.injectedMaterialMatchesAccount() && window.__ZALI_CONVERSATION_KEYS && typeof window.__ZALI_CONVERSATION_KEYS === 'object'
                ? window.__ZALI_CONVERSATION_KEYS
                : null;
            const injected = injectedRef || {};
            const rawLocal = readRaw(localStorage);
            const rawSession = readRaw(sessionStorage);
            // Результат запоминается против того, из чего он собран: двух сырых строк
            // хранилищ и ссылки на внедрённую шеллом карту (её только переприсваивают,
            // на месте не меняют). Совпало всё — слияние дало бы то же самое, и
            // записывать нечего. Раньше каждый из ~30 вызовов (переключение чата,
            // отрисовка шапки, отправка) заново разбирал JSON обоих хранилищ,
            // канонизировал все scope и сериализовал карту обратно для сравнения.
            // Отдаётся копия: вызывающие дописывают в карту ключи перед сохранением.
            const memo = this._conversationKeysMemo;
            if (memo
                && memo.storageKey === storageKey
                && memo.rawLocal === rawLocal
                && memo.rawSession === rawSession
                && memo.injected === injectedRef) {
                return { ...memo.value };
            }
            const remember = (value) => {
                this._conversationKeysMemo = { storageKey, rawLocal, rawSession, injected: injectedRef, value: { ...value } };
                return value;
            };
            const persisted = parseRaw(rawLocal);
            const session = parseRaw(rawSession);
            if (!persisted && !session) return remember(this.canonicalizeConversationKeyScopes(injected));
            // sessionStorage last: within one session it is the freshest writer.
            const merged = this.canonicalizeConversationKeyScopes({
                ...injected,
                ...(persisted || {}),
                ...(session || {}),
            });
            // Write back ONLY when the merge actually produced something different.
            //
            // This is a read path with ~30 call sites, several of them inside render
            // and send, and it used to serialise the whole key map and write it to both
            // stores on every single call — two synchronous localStorage writes per
            // read, for a result that is normally byte-identical to what is already
            // there. The write still has to happen when it changes something (a legacy
            // scope folded onto its canonical form, or one store ahead of the other),
            // because a key filed under a name nobody looks up is a key that is lost.
            let wrote = false;
            try {
                const encoded = JSON.stringify(merged || {});
                if (encoded !== this._lastConversationKeysEncoded) {
                    wrote = true;
                    sessionStorage.setItem(storageKey, encoded);
                    localStorage.setItem(storageKey, encoded);
                    this._lastConversationKeysEncoded = encoded;
                }
            } catch (e) {}
            const result = merged && typeof merged === 'object' ? merged : {};
            // После записи сырые строки уже другие — запоминать нечего, следующий
            // вызов соберёт карту из записанного и запомнит её.
            if (wrote) {
                this._conversationKeysMemo = null;
                return result;
            }
            return remember(result);
        } catch (e) {
            return {};
        }
    }

    getStoredConversationKey(scope) {
        const key = String(scope || '').trim();
        if (!key) return '';
        // Личная переписка шифруется только выведенным ключом (dm_keys.js); прежний
        // случайный остаётся кандидатом на расшифровку истории, но отправлять им нельзя.
        if (this.isDmScope(key)) return this.derivedDmSendKey(key);
        const stored = this.loadStoredConversationKeys();
        return String(stored[key] || '').trim();
    }

    syncNativeConversationKeys(keys = null) {
        if (!this.nativeSupports('setKey')) return;
        // Выводимые ключи личных переписок — поверх прежней карты: ключ scope
        // становится ключом отправки, остальные идут первыми `alt:`-кандидатами.
        const conversationKeys = this.dmNativeKeyOverlay(keys && typeof keys === 'object' ? keys : this.loadStoredConversationKeys());
        const scope = String(window.__ZALI_ACTIVE_CONVERSATION_SCOPE || this.activeConversationScope || '').trim();
        const key = scope
            ? String(conversationKeys[scope] || '').trim()
            : String(sessionStorage.getItem(this.cryptoKeyStorageKey()) || localStorage.getItem(this.cryptoKeyStorageKey()) || '').trim();
        let signature = '';
        try {
            signature = JSON.stringify({
                scope,
                key,
                conversationKeys: Object.keys(conversationKeys || {}).sort().reduce((acc, itemKey) => {
                    acc[itemKey] = String(conversationKeys[itemKey] || '').trim();
                    return acc;
                }, {}),
            });
        } catch (e) {
            signature = `${scope}:${key}:${Object.keys(conversationKeys || {}).length}`;
        }
        if (signature && signature === this.lastNativeConversationKeySignature) {
            return;
        }
        this.lastNativeConversationKeySignature = signature;
        this.postNativeMessage({
            type: NativeMessageTypes.SET_KEY,
            key,
            scope,
            conversationKeys,
        });
    }

    saveStoredConversationKeys(keys) {
        try {
            const encoded = JSON.stringify(keys || {});
            sessionStorage.setItem(this.conversationKeysStorageKey(), encoded);
            // Durable copy — see loadStoredConversationKeys() for why dropping this
            // was the single largest source of "сообщение зашифровано не тем ключом".
            localStorage.setItem(this.conversationKeysStorageKey(), encoded);
            // Keeps the read path's write-back guard honest about what is on disk.
            this._lastConversationKeysEncoded = encoded;
            this.syncNativeConversationKeys(keys || {});
            if (this.S.session?.token && this.S.auth?.vaultPassphrase && !this.cloudVaultSyncInFlight) {
                this.scheduleCloudVaultSync(300);
            }
        } catch (e) {}
    }

    clearLegacyKeyMaterial() {
        try {
            if (localStorage.getItem(this.keyMaterialEpochStorageKey()) === '2') return;
            [
                'zali_crypto_key_v1',
                'zali_conversation_keys_v1',
                'zali_cloud_vault_snapshot_v1',
                'zali_vault_unlock_v1',
            ].forEach(key => {
                try { localStorage.removeItem(key); } catch (e) {}
                try { sessionStorage.removeItem(key); } catch (e) {}
            });
            try { window.__ZALI_SAVED_KEY = ''; } catch (e) {}
            try { window.__ZALI_CONVERSATION_KEYS = {}; } catch (e) {}
            localStorage.setItem(this.vaultResetPendingStorageKey(), 'true');
            localStorage.setItem(this.keyMaterialEpochStorageKey(), '2');
            this.trace('clearLegacyKeyMaterial epoch=2 legacy_keys_cleared=true');
        } catch (e) {
            this.trace(`clearLegacyKeyMaterial failed error=${e?.message || e}`);
        }
    }

    async ensureServerVaultReset({ reason = 'auto' } = {}) {
        if (!this.S.session?.token) return false;
        try {
            if (localStorage.getItem(this.vaultResetPendingStorageKey()) !== 'true') return false;
            const res = await this.apiFetch(this.apiRoutes.vault.events, { method: 'DELETE' });
            if (!res.ok) {
                throw new Error(await res.text().catch(() => 'Не удалось очистить server vault'));
            }
            localStorage.removeItem(this.vaultResetPendingStorageKey());
            this.trace(`ensureServerVaultReset reason=${reason} cleared=true`);
            return true;
        } catch (e) {
            this.trace(`ensureServerVaultReset failed reason=${reason} error=${e?.message || e}`);
            return false;
        }
    }

    async encryptCloudVaultSnapshot(payload, secret) {
        const salt = new Uint8Array(16);
        const iv = new Uint8Array(12);
        crypto.getRandomValues(salt);
        crypto.getRandomValues(iv);
        const key = await this.deriveVaultAesKey(secret, salt);
        const plain = new TextEncoder().encode(JSON.stringify(payload || {}));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
        return JSON.stringify({
            v: 1,
            kdf: 'PBKDF2-SHA256',
            iterations: 210000,
            aead: 'AES-256-GCM',
            salt: this.base64FromBytes(salt),
            iv: this.base64FromBytes(iv),
            ciphertext: this.base64FromBytes(ciphertext),
        });
    }

    async decryptCloudVaultSnapshot(packageText, secret) {
        const raw = String(packageText || '').trim();
        if (!raw) return null;
        const envelope = JSON.parse(raw);
        if (envelope.v !== 1) throw new Error('Unsupported vault version');
        if (typeof envelope.iterations === 'number' && envelope.iterations < 100000) {
            throw new Error('Vault KDF iterations too low');
        }
        const salt = this.bytesFromBase64(envelope.salt);
        const iv = this.bytesFromBase64(envelope.iv);
        const ciphertext = this.bytesFromBase64(envelope.ciphertext);
        const key = await this.deriveVaultAesKey(secret, salt);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
        return JSON.parse(new TextDecoder().decode(new Uint8Array(plain)));
    }

    async saveCloudVaultSnapshot(payload, secret = null) {
        const token = String(secret || this.S.session?.token || '').trim();
        if (!token || !payload || typeof payload !== 'object') return false;
        try {
            const encrypted = await this.encryptCloudVaultSnapshot(payload, token);
            localStorage.setItem(this.cloudVaultSnapshotStorageKey(), encrypted);
            this._vaultSnapshotApplied = false; // invalidate cache so next restore re-decrypts
            return true;
        } catch (e) {
            this.trace(`saveCloudVaultSnapshot error=${e?.message || e}`);
            return false;
        }
    }

    async encryptVaultUnlockSecret(secret, token) {
        const passphrase = String(secret || '').trim();
        const guard = String(token || '').trim();
        if (!passphrase || !guard) return '';
        const salt = new Uint8Array(16);
        const iv = new Uint8Array(12);
        crypto.getRandomValues(salt);
        crypto.getRandomValues(iv);
        const key = await this.deriveVaultAesKey(guard, salt);
        const plain = new TextEncoder().encode(passphrase);
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
        return JSON.stringify({
            v: 1,
            kdf: 'PBKDF2-SHA256',
            iterations: 210000,
            aead: 'AES-256-GCM',
            salt: this.base64FromBytes(salt),
            iv: this.base64FromBytes(iv),
            ciphertext: this.base64FromBytes(ciphertext),
        });
    }

    async decryptVaultUnlockSecret(raw, token) {
        const guard = String(token || '').trim();
        const encoded = String(raw || '').trim();
        if (!guard || !encoded) return '';
        const envelope = JSON.parse(encoded);
        if (envelope.v !== 1) throw new Error('Unsupported vault version');
        if (typeof envelope.iterations === 'number' && envelope.iterations < 100000) {
            throw new Error('Vault KDF iterations too low');
        }
        const salt = this.bytesFromBase64(envelope.salt);
        const iv = this.bytesFromBase64(envelope.iv);
        const ciphertext = this.bytesFromBase64(envelope.ciphertext);
        const key = await this.deriveVaultAesKey(guard, salt);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
        return new TextDecoder().decode(new Uint8Array(plain)).trim();
    }

    async saveVaultUnlockSecret(secret, token = null) {
        const passphrase = String(secret || '').trim();
        const guard = String(token || this.S.session?.token || '').trim();
        try {
            if (!passphrase || !guard) {
                localStorage.removeItem(this.vaultUnlockStorageKey());
                return false;
            }
            const encrypted = await this.encryptVaultUnlockSecret(passphrase, guard);
            localStorage.setItem(this.vaultUnlockStorageKey(), encrypted);
            return true;
        } catch (e) {
            this.trace(`saveVaultUnlockSecret error=${e?.message || e}`);
            return false;
        }
    }

    async loadVaultUnlockSecret(token = null) {
        const guard = String(token || this.S.session?.token || '').trim();
        if (!guard) return '';
        try {
            const raw = localStorage.getItem(this.vaultUnlockStorageKey());
            if (!raw) return '';
            return await this.decryptVaultUnlockSecret(raw, guard);
        } catch (e) {
            // Both this blob and the local vault snapshot are sealed with the session
            // JWT, and a password login mints a new one — so after a re-login the
            // stored copy is undecryptable for good. It used to be retried, and fail,
            // on every launch forever, with nothing but a trace to show for it. Drop
            // it: the caller then falls back to the network, and the password login
            // path re-saves a fresh copy under the new token.
            this.trace(`loadVaultUnlockSecret error=${e?.message || e} dropped=true`);
            try { localStorage.removeItem(this.vaultUnlockStorageKey()); } catch (err) {}
            return '';
        }
    }

    async restoreCloudVaultSnapshot({ reason = 'auto' } = {}) {
        const token = String(this.S.session?.token || '').trim();
        if (!token) return false;
        // Skip if already applied this session (vault snapshot doesn't change until saveCloudVaultSnapshot)
        if (this._vaultSnapshotApplied) return false;
        // Deduplicate concurrent calls — only one PBKDF2 derivation at a time
        if (this._restoreVaultInFlight) return this._restoreVaultInFlight;
        this._restoreVaultInFlight = (async () => {
            try {
                const raw = localStorage.getItem(this.cloudVaultSnapshotStorageKey());
                if (!raw) return false;
                const payload = await this.decryptCloudVaultSnapshot(raw, token);
                const count = this.applyVaultPlainPayload(payload);
                this.trace(`restoreCloudVaultSnapshot reason=${reason} count=${count}`);
                if (count >= 0) this._vaultSnapshotApplied = true;
                return count > 0;
            } catch (e) {
                // Sealed with the session JWT, which a password login rotates — so a
                // snapshot written before the last re-login can never be opened again.
                // Silently failing left this device paying a PBKDF2 derivation on every
                // cold start for a blob that was already dead. Drop it and let the
                // network path repopulate it.
                this.trace(`restoreCloudVaultSnapshot failed reason=${reason} error=${e?.message || e} dropped=true`);
                try { localStorage.removeItem(this.cloudVaultSnapshotStorageKey()); } catch (err) {}
                return false;
            } finally {
                this._restoreVaultInFlight = null;
            }
        })();
        return this._restoreVaultInFlight;
    }
});
