// --- ZaliInterface: вход без пароля на сервере и ключ аккаунта. ---
// Часть класса ZaliInterface (см. web/src/interface.js). План и модель угроз —
// docs/ACCOUNT_KEYS_PLAN.md, сервер — server/src/account_keys.rs.
//
// Вход (схема derived-v1):
//   master   = Argon2id(пароль, соль, m, t, p)        — pq_kdf.js (WASM)
//   authKey  = HKDF(master, "zali-auth-v1")           → на сервер в поле password
//   vaultKey = HKDF(master, "zali-vault-v1")          → только здесь
// Сервер хранит bcrypt(authKey) и не может вывести из него ни пароль, ни vaultKey.
//
// Ключ аккаунта: ECDH P-256 + ML-KEM-768 + ECDSA P-256 (подпись), по версиям.
// Закрытые части всех версий — в связке AES-256-GCM под случайным DEK; DEK обёрнут
// vaultKey (и, по желанию, ключом восстановления). Связка лежит на сервере, открыть
// её может только тот, кто знает пароль или ключ восстановления.
//
// Облачный vault ключей переписок (conversation_keys.js) остаётся, но его парольная
// фраза для derived-v1 — секрет из DEK (`accountVaultSecret`), а не пароль: сервер
// его не видит, и при смене пароля vault перешифровывать не нужно.
//
// Конверт v4 — ключ переписки, запечатанный ключом АККАУНТА получателя и
// подписанный ключом аккаунта отправителя: один конверт на собеседника вместо
// одного на каждое его устройство, и устройство, которое сервер вписал сам, его
// не откроет (у него нет ключа аккаунта).
const ACCOUNT_KDF_DEFAULT = Object.freeze({ m: 65536, t: 3, p: 1 });
// Нижняя граница — та же, что на сервере (KDF_MIN_* в account_keys.rs).
const ACCOUNT_KDF_FLOOR = Object.freeze({ m: 19456, t: 2, p: 1 });
const ACCOUNT_KDF_CEIL = Object.freeze({ m: 262144, t: 10, p: 4 });
const ACCOUNT_VAULT_SECRET_PREFIX = 'zv1:';
const ACCOUNT_KEYS_CACHE_MS = 5 * 60 * 1000;
const ENVELOPE_ALG = 'ECDH-P-256+ML-KEM-768+HKDF-SHA256+A256GCM';
const ENVELOPE_SIG_ALG = 'ECDSA-P-256-SHA256';
// Те же правила, что у сервера (password_policy_error): он пароля больше не видит.
const ACCOUNT_COMMON_PASSWORDS = new Set([
    '12345678', '123456789', '1234567890', '11111111', '00000000', '87654321', 'password',
    'password1', 'password12', 'password123', 'passw0rd', 'qwerty123', 'qwertyui', 'qwertyuiop',
    '1q2w3e4r', '1q2w3e4r5t', 'iloveyou', 'abc12345', 'abcd1234', 'zaq12wsx', 'letmein1',
    'welcome1', 'admin123', 'monkey123', 'dragon123', 'football1', 'q1w2e3r4', '123qweasd',
    'qazwsxedc', '666666666', 'zalimessenger',
]);

ZaliMixin(ZaliInterface, class {

    // ---- Кодировки и примитивы ---------------------------------------------------

    b64uFromBytes(bytes) {
        return this.base64FromBytes(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    bytesFromB64u(value) {
        const s = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
        return this.bytesFromBase64(s + '='.repeat((4 - (s.length % 4)) % 4));
    }

    randomBytes(n) {
        const out = new Uint8Array(n);
        crypto.getRandomValues(out);
        return out;
    }

    async hkdfBytes(ikm, info, length = 32, salt = new Uint8Array(0)) {
        const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
        const bits = await crypto.subtle.deriveBits(
            { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode(info) },
            base,
            length * 8
        );
        return new Uint8Array(bits);
    }

    async sealBytes(keyBytes, plain, aad) {
        const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt']);
        const iv = this.randomBytes(12);
        const ct = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) }, key, plain
        );
        return JSON.stringify({ v: 1, iv: this.b64uFromBytes(iv), ct: this.b64uFromBytes(new Uint8Array(ct)) });
    }

    async openBytes(keyBytes, sealed, aad) {
        const box = typeof sealed === 'string' ? JSON.parse(sealed) : sealed;
        if (box?.v !== 1) throw new Error('Неизвестный формат обёртки');
        const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
        const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: this.bytesFromB64u(box.iv), additionalData: new TextEncoder().encode(aad) },
            key,
            this.bytesFromB64u(box.ct)
        );
        return new Uint8Array(plain);
    }

    async signWithJwk(jwk, bytes) {
        if (!this._jwkSignCache) this._jwkSignCache = new Map();
        const id = `${jwk?.x}|${jwk?.y}`;
        let key = this._jwkSignCache.get(id);
        if (!key) {
            const { key_ops: _ops, ...clean } = jwk || {};
            key = await crypto.subtle.importKey('jwk', clean, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
            this._jwkSignCache.set(id, key);
        }
        const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, bytes);
        return this.base64FromBytes(new Uint8Array(sig));
    }

    // ---- Параметры входа и вывод ключей ------------------------------------------

    authKdfMemoryStorageKey() {
        // Общий для всех аккаунтов устройства: читается до входа, когда суффикса ещё нет.
        return 'zali_auth_kdf_v1';
    }

    loadAuthKdfMemory(username) {
        try {
            const all = JSON.parse(localStorage.getItem(this.authKdfMemoryStorageKey()) || '{}');
            return all?.[String(username || '').trim().toLowerCase()] || null;
        } catch (e) {
            return null;
        }
    }

    rememberAuthKdf(username, params) {
        const user = String(username || '').trim().toLowerCase();
        if (!user || params?.scheme !== 'derived-v1') return;
        try {
            const all = JSON.parse(localStorage.getItem(this.authKdfMemoryStorageKey()) || '{}') || {};
            all[user] = { scheme: 'derived-v1', m: params.m, t: params.t, p: params.p };
            localStorage.setItem(this.authKdfMemoryStorageKey(), JSON.stringify(all));
        } catch (e) {}
    }

    async fetchAuthParams(username) {
        const res = await this.apiFetch(this.apiRoutes.auth.params(username), {
            timeoutMs: 15000,
            interactive: true,
        });
        // Сервер без новой схемы (старая версия) — вход как раньше.
        if (res.status === 404 || res.status === 405) return { scheme: 'password', legacyServer: true };
        if (!res.ok) throw new Error((await res.text().catch(() => '')) || 'Не удалось получить параметры входа');
        return await res.json();
    }

    // Отказ, если сервер предлагает то, чего честный сервер не предложил бы: вход
    // по паролю для аккаунта, который здесь уже входил ключом, или параметры
    // слабее прежних/нижней границы (так проще перебирать пароль по authKey).
    checkAuthParams(username, params) {
        const memory = this.loadAuthKdfMemory(username);
        if (params?.scheme !== 'derived-v1') {
            if (memory?.scheme === 'derived-v1') {
                throw new Error('Сервер предлагает войти по-старому, с отправкой пароля, хотя этот аккаунт уже переведён на защищённый вход. Вход отменён.');
            }
            return;
        }
        const m = Number(params.m), t = Number(params.t), p = Number(params.p);
        let salt = null;
        try { salt = this.bytesFromB64u(params.salt); } catch (e) {}
        if (params.kdf !== 'argon2id' || !salt || salt.length < 16 || salt.length > 64
            || !(m >= ACCOUNT_KDF_FLOOR.m && m <= ACCOUNT_KDF_CEIL.m)
            || !(t >= ACCOUNT_KDF_FLOOR.t && t <= ACCOUNT_KDF_CEIL.t)
            || !(p >= 1 && p <= ACCOUNT_KDF_CEIL.p)) {
            throw new Error('Сервер прислал недопустимые параметры защиты пароля. Вход отменён.');
        }
        if (memory?.scheme === 'derived-v1' && (m < memory.m || t < memory.t)) {
            throw new Error('Сервер прислал более слабые параметры защиты пароля, чем раньше. Вход отменён.');
        }
    }

    newAuthKdfParams() {
        return { scheme: 'derived-v1', kdf: 'argon2id', ...ACCOUNT_KDF_DEFAULT, salt: this.b64uFromBytes(this.randomBytes(16)) };
    }

    kdfPayload(params) {
        return { salt: params.salt, m: params.m, t: params.t, p: params.p };
    }

    async deriveLoginKeys(password, params) {
        if (typeof ZaliKdf === 'undefined') throw new Error('Argon2id недоступен');
        const started = this.nowMs ? this.nowMs() : Date.now();
        const pw = new TextEncoder().encode(String(password || '').normalize('NFC'));
        const { key: master, impl } = await ZaliKdf.argon2idAsync(pw, this.bytesFromB64u(params.salt), {
            t: Number(params.t), m: Number(params.m), p: Number(params.p), dkLen: 32,
        });
        pw.fill(0);
        const authBytes = await this.hkdfBytes(master, 'zali-auth-v1');
        const vaultKey = await this.hkdfBytes(master, 'zali-vault-v1');
        master.fill(0);
        const ms = Math.round((this.nowMs ? this.nowMs() : Date.now()) - started);
        this.trace?.(`deriveLoginKeys impl=${impl} m=${params.m} t=${params.t} ms=${ms}`);
        return { authKey: this.b64uFromBytes(authBytes), vaultKey, impl, ms };
    }

    // Политика пароля — та же, что у сервера (сервер больше её не видит).
    localPasswordPolicyError(username, password) {
        const value = String(password || '');
        if (Array.from(value).length < 8) return 'Пароль должен быть не менее 8 символов';
        if (new TextEncoder().encode(value).length > 72) return 'Пароль не должен превышать 72 байта';
        const lower = value.toLowerCase();
        if (lower === String(username || '').trim().toLowerCase()) return 'Пароль не должен совпадать с логином';
        if (ACCOUNT_COMMON_PASSWORDS.has(lower)) return 'Этот пароль слишком распространён — выберите другой';
        return '';
    }

    // ---- Локальное состояние ключа аккаунта --------------------------------------
    //
    // { owner, dek, revision, keyVersion, keys: { [version]: material } } — в
    // localStorage и копией в identity устройства (её оболочки хранят у себя: WKWebView
    // теряет localStorage чаще, чем нативный файл).

    accountStateStorageKey() {
        return `zali_account_keys_v1${this._userSuffix()}`;
    }

    loadAccountState() {
        const me = String(this.myName() || '').trim().toLowerCase();
        if (!me) return null;
        const valid = (state) => state && state.owner === me && state.dek && state.keys?.[state.keyVersion];
        try {
            const raw = localStorage.getItem(this.accountStateStorageKey());
            if (this._accountStateRaw === raw && this._accountState && raw) return this._accountState;
            const parsed = raw ? JSON.parse(raw) : null;
            if (valid(parsed)) {
                this._accountStateRaw = raw;
                this._accountState = parsed;
                return parsed;
            }
        } catch (e) {}
        const mirrored = this.loadDeviceIdentity?.()?.accountState;
        if (valid(mirrored)) {
            try { localStorage.setItem(this.accountStateStorageKey(), JSON.stringify(mirrored)); } catch (e) {}
            return mirrored;
        }
        return null;
    }

    saveAccountState(state) {
        const raw = JSON.stringify(state);
        try { localStorage.setItem(this.accountStateStorageKey(), raw); } catch (e) {}
        this._accountStateRaw = raw;
        this._accountState = state;
        this._accountVaultSecret = null;
        this.invalidateAccountKeysCache?.(state?.owner);
        const identity = this.loadDeviceIdentity?.();
        if (identity?.deviceId) {
            this.saveDeviceIdentity({ ...identity, accountState: state });
        }
    }

    clearAccountState() {
        try { localStorage.removeItem(this.accountStateStorageKey()); } catch (e) {}
        this._accountState = null;
        this._accountStateRaw = null;
        this._accountVaultSecret = null;
        const identity = this.loadDeviceIdentity?.();
        if (identity?.accountState) {
            const { accountState: _drop, ...rest } = identity;
            this.saveDeviceIdentity(rest);
        }
    }

    currentAccountMaterial(state = this.loadAccountState()) {
        return state?.keys?.[state.keyVersion] || null;
    }

    async accountVaultSecret(state = this.loadAccountState()) {
        if (!state?.dek) return '';
        if (this._accountVaultSecret?.dek === state.dek) return this._accountVaultSecret.secret;
        const bytes = await this.hkdfBytes(this.bytesFromB64u(state.dek), 'zali-conversation-vault-v1');
        const secret = ACCOUNT_VAULT_SECRET_PREFIX + this.b64uFromBytes(bytes);
        this._accountVaultSecret = { dek: state.dek, secret };
        return secret;
    }

    isAccountVaultSecret(code) {
        return String(code || '').startsWith(ACCOUNT_VAULT_SECRET_PREFIX);
    }

    // ---- Ключ аккаунта: генерация, подписи, связка -------------------------------

    accountKeySignedBytes(pub) {
        return new TextEncoder().encode(JSON.stringify([
            'zali-account-key-v1',
            String(pub.owner || '').toLowerCase(),
            Number(pub.version),
            `${pub.ecdh?.crv || ''}:${pub.ecdh?.x || ''}:${pub.ecdh?.y || ''}`,
            String(pub.mlkem || ''),
            String(pub.sig || ''),
            String(pub.createdAt || ''),
        ]));
    }

    async generateAccountKeyMaterial(owner, version, previous = null) {
        if (typeof ZaliMlKem768 === 'undefined') throw new Error('ML-KEM недоступен');
        const ecdh = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        const ecdhPrivateJwk = await crypto.subtle.exportKey('jwk', ecdh.privateKey);
        const ecdhPublicJwk = await crypto.subtle.exportKey('jwk', ecdh.publicKey);
        const sig = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const sigPrivateJwk = await crypto.subtle.exportKey('jwk', sig.privateKey);
        const sigPublic = this.base64FromBytes(new Uint8Array(await crypto.subtle.exportKey('raw', sig.publicKey)));
        const kem = ZaliMlKem768.keyGen();
        const pub = {
            kind: 'zali-account-key',
            alg: { ecdh: 'P-256', kem: 'ML-KEM-768', sig: ENVELOPE_SIG_ALG },
            owner: String(owner || '').trim().toLowerCase(),
            version: Number(version),
            ecdh: { kty: 'EC', crv: 'P-256', x: ecdhPublicJwk.x, y: ecdhPublicJwk.y },
            mlkem: this.base64FromBytes(kem.publicKey),
            sig: sigPublic,
            createdAt: new Date().toISOString(),
        };
        const bytes = this.accountKeySignedBytes(pub);
        pub.selfSig = await this.signWithJwk(sigPrivateJwk, bytes);
        // Непрерывность: прежняя версия ручается за новую. Без неё (сброс пароля без
        // ключа восстановления) собеседники увидят «ключ сменился» и спросят человека.
        pub.prevSig = previous?.sigPrivateJwk ? await this.signWithJwk(previous.sigPrivateJwk, bytes) : null;
        return {
            version: Number(version),
            ecdhPrivateJwk,
            pqSeed: this.base64FromBytes(kem.seed),
            sigPrivateJwk,
            public: pub,
        };
    }

    async sealAccountBundle(dek, owner, keys) {
        const plain = new TextEncoder().encode(JSON.stringify({ owner, keys: Object.values(keys) }));
        return this.sealBytes(dek, plain, `zali-account-bundle-v1|${owner}`);
    }

    async openAccountBundle(dek, owner, sealed) {
        const plain = await this.openBytes(dek, sealed, `zali-account-bundle-v1|${owner}`);
        const parsed = JSON.parse(new TextDecoder().decode(plain));
        if (parsed?.owner !== owner || !Array.isArray(parsed.keys)) throw new Error('Связка ключей повреждена');
        const keys = {};
        for (const material of parsed.keys) {
            if (material?.version && material?.public) keys[material.version] = material;
        }
        return keys;
    }

    async wrapDek(kekBytes, dek, owner, label) {
        return this.sealBytes(kekBytes, dek, `zali-dek-${label}-v1|${owner}`);
    }

    async unwrapDek(kekBytes, sealed, owner, label) {
        return this.openBytes(kekBytes, sealed, `zali-dek-${label}-v1|${owner}`);
    }

    // Новая версия ключа аккаунта (регистрация, переход, ротация, сброс без ключа
    // восстановления). `previous` — локальное состояние: тогда новая версия подписана
    // прежней, DEK и старые версии сохраняются (по ним открываются старые конверты).
    async buildAccountKeyUpdate({ owner, vaultKey, previous = null, version = null, expectedRevision = 0, recoveryKey = null }) {
        const me = String(owner || '').trim().toLowerCase();
        const nextVersion = Number(version || (previous ? previous.keyVersion + 1 : 1));
        const prevMaterial = previous ? previous.keys?.[previous.keyVersion] : null;
        const material = await this.generateAccountKeyMaterial(me, nextVersion, prevMaterial);
        const keys = { ...(previous?.keys || {}), [nextVersion]: material };
        const dek = previous?.dek ? this.bytesFromB64u(previous.dek) : this.randomBytes(32);
        const payload = {
            publicKey: material.public,
            bundle: await this.sealAccountBundle(dek, me, keys),
            expectedRevision,
        };
        if (vaultKey) payload.wrapVault = await this.wrapDek(vaultKey, dek, me, 'vault');
        if (recoveryKey) payload.wrapRecovery = await this.wrapDek(await this.recoveryKek(recoveryKey), dek, me, 'recovery');
        const state = {
            owner: me,
            dek: this.b64uFromBytes(dek),
            revision: expectedRevision + 1,
            keyVersion: nextVersion,
            keys,
            recovery: !!recoveryKey || !!previous?.recovery,
        };
        return { payload, state };
    }

    async fetchOwnAccountBundle() {
        const res = await this.apiFetch(this.apiRoutes.account.keyBundle, { timeoutMs: 20000, interactive: true });
        if (!res.ok) throw new Error((await res.text().catch(() => '')) || 'Не удалось загрузить связку ключей');
        return res.json();
    }

    async putAccountBundle(payload) {
        const res = await this.apiFetch(this.apiRoutes.account.keyBundle, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            timeoutMs: 20000,
            interactive: true,
        });
        if (res.status === 409) {
            const error = new Error('Связку ключей только что изменило другое устройство');
            error.code = 'bundle_revision_conflict';
            throw error;
        }
        if (!res.ok) throw new Error((await res.text().catch(() => '')) || 'Не удалось сохранить связку ключей');
        return res.json();
    }

    // Открыть связку после входа ключом. null — связки нет (её ещё не создали).
    async unlockAccountBundle(vaultKey) {
        const me = String(this.myName() || '').trim().toLowerCase();
        const remote = await this.fetchOwnAccountBundle();
        if (!remote?.revision) return null;
        let dek;
        try {
            dek = await this.unwrapDek(vaultKey, remote.wrapVault, me, 'vault');
        } catch (e) {
            const error = new Error('Связка ключей аккаунта не открывается этим паролем');
            error.code = 'bundle_locked';
            error.remote = remote;
            throw error;
        }
        const keys = await this.openAccountBundle(dek, me, remote.bundle);
        if (!keys[remote.keyVersion]) throw new Error('В связке нет текущей версии ключа аккаунта');
        const state = {
            owner: me,
            dek: this.b64uFromBytes(dek),
            revision: remote.revision,
            keyVersion: remote.keyVersion,
            keys,
            recovery: !!remote.wrapRecovery,
        };
        this.saveAccountState(state);
        return state;
    }

    // ---- Подготовка запроса входа ------------------------------------------------
    //
    // Возвращает тело запроса (пароля в нём нет, кроме входа в аккаунт старой схемы)
    // и то, что понадобится после ответа сервера.
    async prepareAuthRequest(mode, username, password) {
        const user = String(username || '').trim();
        if (mode === 'register') {
            const policy = this.localPasswordPolicyError(user, password);
            if (policy) throw new Error(policy);
            const params = this.newAuthKdfParams();
            const { authKey, vaultKey } = await this.deriveLoginKeys(password, params);
            const { payload, state } = await this.buildAccountKeyUpdate({ owner: user, vaultKey, expectedRevision: 0 });
            return {
                scheme: 'derived-v1',
                params,
                vaultKey,
                newState: state,
                body: {
                    username: user,
                    password: authKey,
                    authScheme: 'derived-v1',
                    kdf: this.kdfPayload(params),
                    account: payload,
                },
            };
        }
        const params = await this.fetchAuthParams(user);
        this.checkAuthParams(user, params);
        if (params.scheme !== 'derived-v1') {
            return { scheme: 'password', params, body: { username: user, password } };
        }
        const { authKey, vaultKey } = await this.deriveLoginKeys(password, params);
        return {
            scheme: 'derived-v1',
            params,
            vaultKey,
            body: { username: user, password: authKey, authScheme: 'derived-v1' },
        };
    }

    // После успешного ответа сервера: поднять ключ аккаунта и вернуть парольную
    // фразу облачного vault. Для аккаунта старой схемы — перевод (сервер видит
    // пароль последний раз); vault переезжает под секрет из DEK в postAuthSetup
    // (accountVaultMigrationFrom).
    async completeAccountLogin(prepared, password) {
        const me = String(this.myName() || '').trim();
        if (prepared.scheme === 'derived-v1') {
            this.rememberAuthKdf(me, prepared.params);
            let state = prepared.newState || null;
            if (state) {
                this.saveAccountState(state);
            } else {
                try {
                    state = await this.unlockAccountBundle(prepared.vaultKey);
                    if (!state) state = await this.createMissingAccountKey(prepared.vaultKey);
                } catch (e) {
                    if (e?.code !== 'bundle_locked') throw e;
                    // Сервер принял ключ входа, а связка им не открывается: пароль
                    // сбрасывали, и связку не перезавернули. Молча выпускать новый ключ
                    // нельзя — это стёрло бы связку, которую ещё может открыть ключ
                    // восстановления (и так её заставил бы стереть подменивший обёртку
                    // сервер). Решает человек — после входа, когда виден интерфейс.
                    this.deferLockedAccountBundle(prepared.vaultKey, e.remote);
                    return { vaultPassphrase: '', state: null, locked: true };
                }
            }
            return { vaultPassphrase: await this.accountVaultSecret(state), state };
        }
        // Схема password: пароль ещё и парольная фраза старого vault.
        return { vaultPassphrase: String(password || '').trim(), state: null, upgradeFrom: password };
    }

    async createMissingAccountKey(vaultKey) {
        const me = String(this.myName() || '').trim().toLowerCase();
        const { payload, state } = await this.buildAccountKeyUpdate({ owner: me, vaultKey, expectedRevision: 0 });
        const saved = await this.putAccountBundle(payload);
        state.revision = saved.revision;
        this.saveAccountState(state);
        return state;
    }

    async replaceLockedAccountKey(vaultKey, remote) {
        const me = String(this.myName() || '').trim().toLowerCase();
        const { payload, state } = await this.buildAccountKeyUpdate({
            owner: me,
            vaultKey,
            version: Number(remote?.keyVersion || 0) + 1,
            expectedRevision: Number(remote?.revision || 0),
        });
        // Прежняя обёртка ключом восстановления оборачивает прежний DEK — с новой
        // связкой она ничего не откроет, а интерфейс считал бы ключ восстановления живым.
        if (remote?.revision) payload.wrapRecovery = '-';
        state.recovery = false;
        const saved = await this.putAccountBundle(payload);
        state.revision = saved.revision;
        this.saveAccountState(state);
        this.addLogEntry({
            type: 'WARN',
            msg: 'Ключ аккаунта выпущен заново: прежний не открывается этим паролем. Собеседники увидят, что ключ сменился.',
            ts: new Date().toLocaleTimeString(),
        });
        return state;
    }

    // ---- Запертая связка (пароль сбрасывали) -------------------------------------
    //
    // Связка заперта прежним паролем. Открыть её может только ключ восстановления;
    // выпустить новый ключ аккаунта — значит стереть её насовсем. Поэтому решает
    // человек, и не на экране входа (там диалог не виден), а после него:
    // postAuthSetup → ensureAccountKeysForSession → resolvePendingLockedBundle.

    deferLockedAccountBundle(vaultKey, remote, { recoveryKey = '' } = {}) {
        this._pendingLockedBundle = {
            owner: String(this.myName() || '').trim().toLowerCase(),
            vaultKey,
            remote,
            recoveryKey: String(recoveryKey || '').trim(),
        };
    }

    async resolvePendingLockedBundle({ reason = 'locked-bundle' } = {}) {
        const pending = this._pendingLockedBundle;
        const me = String(this.myName() || '').trim().toLowerCase();
        if (!pending || pending.owner !== me) return null;
        if (this._lockedBundleInFlight) return this._lockedBundleInFlight;
        this._lockedBundleInFlight = (async () => {
            try {
                const { state, restored } = await this.resolveLockedAccountBundle(pending.vaultKey, pending.remote, {
                    recoveryKey: pending.recoveryKey,
                });
                this._pendingLockedBundle = null;
                await this.afterAccountStateReplaced(state, { reason: `${reason}:${restored ? 'recovered' : 'new-key'}` });
                this.showToast?.({
                    title: restored ? 'Ключи аккаунта восстановлены' : 'Выпущены новые ключи аккаунта',
                    text: restored
                        ? 'Ключ восстановления подошёл — ключ аккаунта и переписка сохранены.'
                        : 'Собеседники увидят, что ключ сменился. Создайте ключ восстановления в настройках.',
                    tone: 'success',
                    timeoutMs: 9000,
                });
                return state;
            } catch (e) {
                if (e?.code === 'bundle_locked_deferred') {
                    // Отложено человеком — vaultKey в памяти не держим; открыть ключи
                    // можно из Настройки → Аккаунт → «Ключи аккаунта» (нужен пароль).
                    this._pendingLockedBundle = null;
                    this.S.accountKeyLocked = true;
                    this.renderAccountKeySettings?.();
                    return null;
                }
                this.addLogEntry({ type: 'WARN', msg: `Ключи аккаунта не открыты: ${e?.message || e}`, ts: new Date().toLocaleTimeString() });
                return null;
            } finally {
                this._lockedBundleInFlight = null;
            }
        })();
        return this._lockedBundleInFlight;
    }

    async restoreBundleWithRecovery(vaultKey, remote, recoveryKey) {
        const me = String(this.myName() || '').trim().toLowerCase();
        let dek;
        try {
            dek = await this.unwrapDek(await this.recoveryKek(recoveryKey), remote.wrapRecovery, me, 'recovery');
        } catch (e) {
            throw new Error(e?.message?.startsWith('Ключ восстановления') ? e.message : 'Ключ восстановления не подходит');
        }
        const keys = await this.openAccountBundle(dek, me, remote.bundle);
        if (!keys[remote.keyVersion]) throw new Error('В связке нет текущей версии ключа аккаунта');
        const saved = await this.putAccountBundle({
            wrapVault: await this.wrapDek(vaultKey, dek, me, 'vault'),
            expectedRevision: Number(remote.revision),
        });
        const state = {
            owner: me,
            dek: this.b64uFromBytes(dek),
            revision: saved.revision,
            keyVersion: Number(remote.keyVersion),
            keys,
            recovery: true,
        };
        this.saveAccountState(state);
        return state;
    }

    // Ключ восстановления (если связка его знает) или — только с согласия — новый
    // ключ аккаунта. Отказ → ошибка `bundle_locked_deferred`, связка остаётся как есть.
    async resolveLockedAccountBundle(vaultKey, remote, { recoveryKey = '' } = {}) {
        let attempt = String(recoveryKey || '').trim();
        if (remote?.wrapRecovery) {
            let problem = '';
            for (let i = 0; i < 5; i++) {
                if (!attempt) {
                    attempt = String(await this.promptAction?.({
                        title: 'Ключ восстановления',
                        message: `${problem ? `${problem}. ` : ''}Ключи аккаунта заперты прежним паролем. Введите ключ восстановления — тогда сохранятся ключ аккаунта и старая переписка.`,
                        placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX',
                        inputType: 'text',
                        confirmLabel: 'Открыть',
                        cancelLabel: 'Без ключа',
                    }) || '').trim();
                }
                if (!attempt) break;
                try {
                    return { state: await this.restoreBundleWithRecovery(vaultKey, remote, attempt), restored: true };
                } catch (e) {
                    if (e?.code === 'bundle_revision_conflict') throw e;
                    problem = e?.message || 'Ключ восстановления не подходит';
                    attempt = '';
                }
            }
        }
        const ok = await this.confirmAction?.({
            title: 'Выпустить новые ключи аккаунта?',
            message: remote?.wrapRecovery
                ? 'Без ключа восстановления прежние ключи аккаунта не открыть. Новые заменят их насовсем: старая переписка на этом и новых устройствах не откроется, собеседники увидят, что ключ сменился.'
                : 'Прежние ключи аккаунта заперты старым паролем — его сбрасывали. Новые ключи заменят их: собеседники увидят, что ключ сменился, старую переписку вернут другие устройства или собеседники.',
            confirmLabel: 'Выпустить новые',
            cancelLabel: 'Не сейчас',
            danger: true,
        });
        if (!ok) {
            const error = new Error('Ключи аккаунта не открыты — решение отложено');
            error.code = 'bundle_locked_deferred';
            throw error;
        }
        return { state: await this.replaceLockedAccountKey(vaultKey, remote), restored: false };
    }

    // Пароль сверяет сервер: из открытия связки этого не понять (заперта прежним
    // паролем она или пароль неверный — снаружи одинаково). Токен из ответа не нужен.
    async verifyAuthKeyWithServer(authKey) {
        const res = await this.apiFetch(this.apiRoutes.auth.login, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: String(this.myName() || '').trim(), password: authKey, authScheme: 'derived-v1' }),
            timeoutMs: 20000,
            interactive: true,
        });
        if (res.status === 401 || res.status === 403) throw new Error('Неверный пароль');
        if (!res.ok) throw new Error((await res.text().catch(() => '')) || 'Не удалось проверить пароль');
    }

    // Открыть ключи аккаунта паролем посреди сеанса: их сменило другое устройство
    // (ротация), или после сброса решение отложили, или их на устройстве не было.
    async unlockAccountKeysWithPassword({ message = 'Введите пароль, чтобы открыть ключи аккаунта', reason = 'unlock' } = {}) {
        const password = await this.promptAccountPassword(message);
        if (!password) return null;
        const me = String(this.myName() || '').trim();
        const params = await this.fetchAuthParams(me);
        this.checkAuthParams(me, params);
        if (params.scheme !== 'derived-v1') throw new Error('Аккаунт не переведён на защищённый вход — войдите заново');
        const keys = await this.deriveLoginKeys(password, params);
        await this.verifyAuthKeyWithServer(keys.authKey);
        this.rememberAuthKdf(me, params);
        let state;
        try {
            state = await this.unlockAccountBundle(keys.vaultKey);
            if (!state) state = await this.createMissingAccountKey(keys.vaultKey);
        } catch (e) {
            if (e?.code !== 'bundle_locked') throw e;
            state = (await this.resolveLockedAccountBundle(keys.vaultKey, e.remote)).state;
        }
        this.S.accountKeyLocked = false;
        await this.afterAccountStateReplaced(state, { reason });
        return state;
    }

    // Ключ аккаунта на устройстве сменился посреди сеанса: vault переезжает под новый
    // секрет, устройство заново подписывается, конверты разбираются и рассылаются.
    async afterAccountStateReplaced(state, { reason = 'account-state' } = {}) {
        if (!state) return;
        this.S.accountKeyStale = false;
        this.S.accountKeyLocked = false;
        this.invalidateAccountKeysCache(this.myName());
        const secret = await this.accountVaultSecret(state);
        const old = String(this.S.auth?.vaultPassphrase || '');
        if (old && old !== secret) {
            await this.migrateCloudVaultToAccountSecret(old, secret, { reason }).catch((e) => {
                this.trace(`afterAccountStateReplaced migrate failed error=${e?.message || e}`);
            });
        }
        this.S.auth.vaultPassphrase = secret;
        await this.saveVaultUnlockSecret?.(secret, this.S.session?.token);
        if (!old && this.isVaultCloudSyncEnabled?.()) void this.syncCloudVaultPackage?.({ reason });
        const identity = await this.ensureDeviceAccountSignature(this.loadDeviceIdentity?.());
        if (identity) void this.bootstrapDeviceTrust?.();
        void this.syncIncomingKeyEnvelopes?.({ reason, force: true });
        this.renderAccountKeySettings?.();
    }

    // Сверка локального ключа аккаунта со связкой на сервере. Версия та же — меняются
    // только ревизия и ключ восстановления. Версия новее — ключ сменило другое
    // устройство (ротация меняет и DEK): старой копией не открыть ни новую связку, ни
    // конверты на новую версию, нужен пароль.
    async refreshOwnAccountState({ reason = 'auto', interactive = false, force = false } = {}) {
        const state = this.loadAccountState();
        if (!state || !this.S.session?.token) return state;
        const now = Date.now();
        if (!force && this._accountRefreshAt && now - this._accountRefreshAt < 60000 && !this.S.accountKeyStale) return state;
        if (this._accountRefreshInFlight) return this._accountRefreshInFlight;
        this._accountRefreshAt = now;
        this._accountRefreshInFlight = (async () => {
            let remote;
            try {
                remote = await this.fetchOwnAccountBundle();
            } catch (e) {
                return state;
            }
            const remoteVersion = Number(remote?.keyVersion || 0);
            if (!remote?.revision || remoteVersion < state.keyVersion) return state;
            if (remoteVersion === state.keyVersion) {
                const recovery = !!remote.wrapRecovery;
                if (Number(remote.revision) !== state.revision || recovery !== !!state.recovery) {
                    this.saveAccountState({ ...state, revision: Number(remote.revision), recovery });
                }
                this.S.accountKeyStale = false;
                return this.loadAccountState();
            }
            if (!this.S.accountKeyStale) {
                this.addLogEntry({
                    type: 'WARN',
                    msg: `Ключ аккаунта сменили на другом устройстве (v${state.keyVersion} → v${remoteVersion}) — нужен пароль, чтобы получить новый`,
                    ts: new Date().toLocaleTimeString(),
                });
            }
            this.S.accountKeyStale = true;
            this.renderAccountKeySettings?.();
            if (interactive && !this._accountStalePrompted) {
                this._accountStalePrompted = true;
                try {
                    return await this.unlockAccountKeysWithPassword({
                        message: 'Ключи аккаунта сменили на другом устройстве. Введите пароль, чтобы получить новые — без них новые переписки здесь не откроются.',
                        reason: `stale:${reason}`,
                    }) || state;
                } catch (e) {
                    this.showToast?.({ title: 'Ключи аккаунта не обновлены', text: e?.message || String(e), tone: 'error' });
                }
            }
            return state;
        })();
        try {
            return await this._accountRefreshInFlight;
        } finally {
            this._accountRefreshInFlight = null;
        }
    }

    // Перед записью в связку: локальный DEK должен быть тем, что на сервере, иначе
    // новая обёртка завернула бы старый DEK и связка перестала бы открываться.
    async freshAccountStateForWrite() {
        const state = this.loadAccountState();
        if (!state) throw new Error('На этом устройстве нет ключа аккаунта');
        const remote = await this.fetchOwnAccountBundle();
        if (!remote?.revision || Number(remote.keyVersion) !== state.keyVersion) {
            this.S.accountKeyStale = true;
            const error = new Error('Ключи аккаунта сменили на другом устройстве — сначала обновите их паролем');
            error.code = 'account_state_stale';
            throw error;
        }
        return { state, remote };
    }

    // Перевод аккаунта старой схемы. Вызывается, когда пароль на руках (вход или
    // сохранённая раньше парольная фраза vault — она и есть пароль).
    async upgradeAccountToDerived(password, { reason = 'login' } = {}) {
        if (this._accountUpgradeInFlight) return this._accountUpgradeInFlight;
        this._accountUpgradeInFlight = (async () => {
            const me = String(this.myName() || '').trim();
            const params = this.newAuthKdfParams();
            const { authKey, vaultKey } = await this.deriveLoginKeys(password, params);
            const { payload, state } = await this.buildAccountKeyUpdate({ owner: me, vaultKey, expectedRevision: 0 });
            const res = await this.apiFetch(this.apiRoutes.auth.upgrade, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password, authKey, kdf: this.kdfPayload(params), account: payload }),
                timeoutMs: 30000,
                interactive: true,
            });
            if (res.status === 409) {
                // Перевело другое устройство: тот же пароль, его соль.
                const current = await this.fetchAuthParams(me);
                this.checkAuthParams(me, current);
                if (current.scheme !== 'derived-v1') throw new Error('Перевод аккаунта не удался');
                const keys = await this.deriveLoginKeys(password, current);
                this.rememberAuthKdf(me, current);
                const unlocked = await this.unlockAccountBundle(keys.vaultKey);
                if (!unlocked) throw new Error('Связка ключей аккаунта не найдена');
                return unlocked;
            }
            if (!res.ok) throw new Error((await res.text().catch(() => '')) || 'Не удалось перевести аккаунт на защищённый вход');
            this.rememberAuthKdf(me, params);
            this.saveAccountState(state);
            this.addLogEntry({
                type: 'SUCCESS',
                msg: `Аккаунт переведён на защищённый вход: сервер больше не получает пароль (${reason})`,
                ts: new Date().toLocaleTimeString(),
            });
            return state;
        })();
        try {
            return await this._accountUpgradeInFlight;
        } finally {
            this._accountUpgradeInFlight = null;
        }
    }

    // postAuthSetup: ключ аккаунта для текущей сессии. `code` — парольная фраза
    // vault, какая есть (пароль для старой схемы, секрет из DEK — для новой).
    // Возвращает парольную фразу, под которой vault должен жить дальше, и
    // `migrateFrom` — прежнюю, если vault надо переложить под новую.
    async ensureAccountKeysForSession(code) {
        if (!this.S.session?.token || this.S.session?.guest) return { code, migrateFrom: '' };
        const me = String(this.myName() || '').trim();
        // Связка заперта прежним паролем — спросить человека (не блокируя разбор чатов).
        if (this._pendingLockedBundle) {
            void this.resolvePendingLockedBundle({ reason: 'post-auth' });
            return { code, migrateFrom: '' };
        }
        const existing = this.loadAccountState();
        if (existing) {
            // Другое устройство могло сменить ключ аккаунта, пока этого не было в сети.
            void this.refreshOwnAccountState({ reason: 'session', interactive: true, force: true });
            const secret = await this.accountVaultSecret(existing);
            return { code: secret, migrateFrom: code && code !== secret && !this.isAccountVaultSecret(code) ? code : '' };
        }
        if (!code || this.isAccountVaultSecret(code)) return { code, migrateFrom: '' };
        // Сохранённая парольная фраза — это пароль (старая схема хранила его).
        let params;
        try {
            params = await this.fetchAuthParams(me);
            this.checkAuthParams(me, params);
        } catch (e) {
            this.trace(`ensureAccountKeysForSession params failed error=${e?.message || e}`);
            return { code, migrateFrom: '' };
        }
        if (params.legacyServer) return { code, migrateFrom: '' };
        try {
            let state;
            if (params.scheme === 'derived-v1') {
                const keys = await this.deriveLoginKeys(code, params);
                this.rememberAuthKdf(me, params);
                state = await this.unlockAccountBundle(keys.vaultKey);
            } else {
                state = await this.upgradeAccountToDerived(code, { reason: 'session' });
            }
            if (!state) return { code, migrateFrom: '' };
            return { code: await this.accountVaultSecret(state), migrateFrom: code };
        } catch (e) {
            this.trace(`ensureAccountKeysForSession failed error=${e?.message || e}`);
            return { code, migrateFrom: '' };
        }
    }

    // Облачный vault переезжает с пароля на секрет из DEK: прочитать под старой
    // фразой всё, что там есть, и опубликовать под новой (force — старые события
    // новой фразой не читаются).
    async migrateCloudVaultToAccountSecret(fromCode, toCode, { reason = 'account-keys' } = {}) {
        if (!fromCode || !toCode || fromCode === toCode || !this.isVaultCloudSyncEnabled?.()) return false;
        try {
            await this.syncCloudVaultPackage({ passphrase: fromCode, reason: `${reason}:read-old` });
        } catch (e) {
            this.trace(`migrateCloudVault read-old failed error=${e?.message || e}`);
        }
        this.S.auth.vaultPassphrase = toCode;
        await this.saveVaultUnlockSecret(toCode, this.S.session?.token);
        const ok = await this.syncCloudVaultPackage({ passphrase: toCode, reason: `${reason}:publish`, force: true });
        this.trace(`migrateCloudVault published=${ok}`);
        return ok;
    }

    // ---- Подпись устройства ключом аккаунта --------------------------------------
    //
    // keyPackage.account = { owner, version, sig } — ключ аккаунта ручается за ключи
    // этого устройства. Устройство без неё у переведённого аккаунта — либо старый
    // клиент, либо вписанное сервером; новых таких конверты не получают.

    deviceAccountBindingBytes(owner, version, deviceBindingBytes) {
        return new TextEncoder().encode(JSON.stringify([
            'zali-device-account-v1',
            String(owner || '').toLowerCase(),
            Number(version),
            new TextDecoder().decode(deviceBindingBytes),
        ]));
    }

    async ensureDeviceAccountSignature(identity) {
        const state = this.loadAccountState();
        const material = this.currentAccountMaterial(state);
        const kp = identity?.keyPackage;
        const ecdhJwk = kp?.e2ee?.publicJwk;
        if (!material || !identity?.deviceId || !ecdhJwk || !kp?.pq?.publicKey || !kp?.sig?.publicKey) return identity;
        const owner = state.owner;
        const bindingBytes = this.deviceKeyBindingBytes(owner, identity.deviceId, ecdhJwk, kp.pq.publicKey, kp.sig.publicKey);
        const bytes = this.deviceAccountBindingBytes(owner, state.keyVersion, bindingBytes);
        const marker = `${state.keyVersion}|${new TextDecoder().decode(bindingBytes)}`;
        if (kp.account?.sig && identity.accountBoundTo === marker) return identity;
        const next = {
            ...identity,
            accountBoundTo: marker,
            keyPackage: {
                ...kp,
                account: { owner, version: state.keyVersion, sig: await this.signWithJwk(material.sigPrivateJwk, bytes) },
            },
        };
        this.saveDeviceIdentity(next);
        if (this.S.deviceTrust) this.S.deviceTrust.current = next;
        return next;
    }

    // Подписано ли устройство `owner` его ключом аккаунта (одной из доверенных версий).
    async deviceSignedByAccount(owner, device, accountInfo) {
        const kp = device?.keyPackage;
        const ecdhJwk = this.devicePublicJwk(device);
        if (!kp?.account?.sig || !ecdhJwk || !kp?.pq?.publicKey || !kp?.sig?.publicKey) return false;
        const version = accountInfo?.versions?.find(v => v.version === Number(kp.account.version));
        if (!version || !this.accountKeyVersionTrusted(accountInfo, version.version)) return false;
        const bindingBytes = this.deviceKeyBindingBytes(owner, device.deviceId, ecdhJwk, kp.pq.publicKey, kp.sig.publicKey);
        return this.verifyDeviceSignature(version.publicKey.sig, kp.account.sig,
            this.deviceAccountBindingBytes(owner, version.version, bindingBytes));
    }

    // ---- Справочник ключей аккаунтов и закрепление -------------------------------

    accountKeyPinsStorageKey() {
        return `zali_account_key_pins_v1${this._userSuffix()}`;
    }

    loadAccountKeyPins() {
        try {
            const raw = localStorage.getItem(this.accountKeyPinsStorageKey());
            if (this._accountPinsRaw === raw && this._accountPins) return this._accountPins;
            const parsed = raw ? JSON.parse(raw) : {};
            this._accountPinsRaw = raw;
            this._accountPins = parsed && typeof parsed === 'object' ? parsed : {};
            return this._accountPins;
        } catch (e) {
            return {};
        }
    }

    saveAccountKeyPin(user, pin) {
        const key = String(user || '').trim().toLowerCase();
        const pins = { ...this.loadAccountKeyPins() };
        if (pin) pins[key] = pin;
        else delete pins[key];
        try {
            const raw = JSON.stringify(pins);
            localStorage.setItem(this.accountKeyPinsStorageKey(), raw);
            this._accountPinsRaw = raw;
            this._accountPins = pins;
        } catch (e) {}
    }

    // Кэш — по паре (кто смотрит, чей ключ): статус зависит от закреплений
    // смотрящего, а на одном устройстве аккаунты сменяют друг друга.
    accountKeysCacheKey(owner) {
        return `${String(this.myName() || '').trim().toLowerCase()}|${owner}`;
    }

    invalidateAccountKeysCache(user = null) {
        if (!this._accountKeysCache) return;
        if (!user) {
            this._accountKeysCache.clear();
            return;
        }
        const owner = String(user).trim().toLowerCase();
        for (const key of Array.from(this._accountKeysCache.keys())) {
            if (key.endsWith(`|${owner}`)) this._accountKeysCache.delete(key);
        }
    }

    // Проверенные версии ключа аккаунта `user` и их статус относительно закрепления:
    //   none     — ключа нет (старый клиент, аккаунт не переведён);
    //   ok       — закреплённый ключ или его подписанное продолжение;
    //   changed  — ключ сменился без подписи прежним (сброс пароля — или подмена):
    //              ждёт подтверждения человеком;
    //   withheld — ключ был закреплён, а сервер его больше не показывает.
    async accountKeysOf(user, { fresh = false } = {}) {
        const owner = String(user || '').trim().toLowerCase();
        if (!owner) return { status: 'none', versions: [] };
        // Свой ключ — из своей связки, а не из справочника сервера: он бы подставил
        // свой ключ при первой выборке, и ключи переписок «себе» ушли бы ему.
        if (owner === String(this.myName() || '').trim().toLowerCase()) {
            const state = this.loadAccountState();
            if (state) return this.selfAccountKeysInfo(state);
        }
        if (!this._accountKeysCache) this._accountKeysCache = new Map();
        const cacheKey = this.accountKeysCacheKey(owner);
        const cached = this._accountKeysCache.get(cacheKey);
        if (!fresh && cached && Date.now() - cached.at < ACCOUNT_KEYS_CACHE_MS) return cached.promise;
        const promise = this._loadAccountKeysOf(owner);
        this._accountKeysCache.set(cacheKey, { at: Date.now(), promise });
        promise.catch(() => {
            if (this._accountKeysCache.get(cacheKey)?.promise === promise) this._accountKeysCache.delete(cacheKey);
        });
        return promise;
    }

    selfAccountKeysInfo(state) {
        const versions = Object.values(state.keys || {})
            .filter(m => m?.public?.sig && m?.public?.mlkem)
            .map(m => ({
                version: Number(m.version),
                publicKey: m.public,
                // Все версии в своей связке — свои: доверие по цепочке тут не нужно.
                linkedToPrev: true,
                ek: this.bytesFromBase64(m.public.mlkem),
            }))
            .sort((a, b) => a.version - b.version);
        const current = versions.find(v => v.version === Number(state.keyVersion)) || versions[versions.length - 1] || null;
        return {
            owner: state.owner,
            versions,
            current,
            status: current ? 'ok' : 'none',
            pin: current ? { version: current.version, sig: current.publicKey.sig, verified: true } : null,
            capabilities: ['dm-derived-v1'], // свой клиент — этот, он умеет
        };
    }

    async _loadAccountKeysOf(owner) {
        const res = await this.apiFetch(this.apiRoutes.account.keysOf(owner));
        if (res.status === 404) return { status: 'none', versions: [] };
        if (!res.ok) throw new Error((await res.text().catch(() => '')) || 'Не удалось получить ключ аккаунта');
        const body = await res.json();
        const versions = [];
        for (const row of Array.isArray(body?.keys) ? body.keys : []) {
            const pub = row?.publicKey;
            if (!pub || Number(pub.version) !== Number(row.version) || String(pub.owner || '') !== owner) continue;
            const bytes = this.accountKeySignedBytes(pub);
            if (!(await this.verifyDeviceSignature(pub.sig, pub.selfSig, bytes))) continue;
            let ek = null;
            try { ek = this.bytesFromBase64(pub.mlkem); } catch (e) {}
            if (!ek || !ZaliMlKem768.publicKeyIsValid(ek)) continue;
            const prev = versions[versions.length - 1];
            const linked = !!(prev && prev.version === pub.version - 1 && pub.prevSig
                && await this.verifyDeviceSignature(prev.publicKey.sig, pub.prevSig, bytes));
            versions.push({ version: Number(pub.version), publicKey: pub, linkedToPrev: linked, ek });
        }
        // Флаги клиента собеседника (dm_kem.rs): без `dm-derived-v1` его клиент не
        // откроет сообщение, зашифрованное выводимым ключом лички.
        const capabilities = Array.isArray(body?.capabilities) ? body.capabilities.map(String) : [];
        const info = { owner, versions, current: versions[versions.length - 1] || null, capabilities };
        if (owner === String(this.myName() || '').trim().toLowerCase()) {
            // Свой ключ без своей связки на устройстве: проверить нечем, закреплять
            // сказанное сервером нельзя — и конверты на него не идут (нет ключа у нас).
            info.status = info.current ? 'unknown' : 'none';
            return info;
        }
        const pin = this.loadAccountKeyPins()[owner];
        if (!info.current) {
            info.status = pin ? 'withheld' : 'none';
            return info;
        }
        if (!pin) {
            // Первая встреча — доверие при первом знакомстве (сверить можно кодом безопасности).
            this.saveAccountKeyPin(owner, { version: info.current.version, sig: info.current.publicKey.sig, verified: false, at: new Date().toISOString() });
            info.status = 'ok';
            info.pin = this.loadAccountKeyPins()[owner];
            return info;
        }
        info.pin = pin;
        const pinnedIndex = versions.findIndex(v => v.publicKey.sig === pin.sig);
        const chainIntact = pinnedIndex >= 0 && versions.slice(pinnedIndex + 1).every(v => v.linkedToPrev);
        if (chainIntact) {
            if (info.current.publicKey.sig !== pin.sig) {
                // Ротация, подписанная закреплённым ключом: принимаем молча, «проверен» сохраняется.
                this.saveAccountKeyPin(owner, { ...pin, version: info.current.version, sig: info.current.publicKey.sig, at: new Date().toISOString() });
                info.pin = this.loadAccountKeyPins()[owner];
            }
            info.status = 'ok';
        } else {
            info.status = 'changed';
            this.warnAccountKeyChanged(owner, pin);
        }
        return info;
    }

    // Версия доверена, если связана подписями с закреплённой (в любую сторону):
    // старые версии нужны, чтобы открывать старые конверты.
    accountKeyVersionTrusted(info, version) {
        if (!info?.versions?.length || !info.pin) return false;
        const idx = info.versions.findIndex(v => v.version === Number(version));
        const pinIdx = info.versions.findIndex(v => v.publicKey.sig === info.pin.sig);
        if (idx < 0 || pinIdx < 0) return false;
        const [lo, hi] = idx < pinIdx ? [idx, pinIdx] : [pinIdx, idx];
        for (let i = lo + 1; i <= hi; i++) if (!info.versions[i].linkedToPrev) return false;
        return true;
    }

    warnAccountKeyChanged(owner, pin) {
        if (!this._accountKeyWarned) this._accountKeyWarned = new Set();
        if (this._accountKeyWarned.has(owner)) return;
        this._accountKeyWarned.add(owner);
        this.addLogEntry({
            type: 'WARN',
            msg: `Ключи: ключ аккаунта ${owner} сменился без подписи прежним${pin?.verified ? ' (код безопасности был сверен!)' : ''} — ключи переписок ему не отправляются, пока вы не подтвердите смену`,
            ts: new Date().toLocaleTimeString(),
        });
        this.S.accountKeyChanged = { ...(this.S.accountKeyChanged || {}), [owner]: true };
        this.updateAccountKeyNotice?.();
    }

    // Человек подтвердил смену ключа собеседника (сверил код или знает про сброс).
    async confirmAccountKeyChange(user) {
        const owner = String(user || '').trim().toLowerCase();
        this.invalidateAccountKeysCache(owner);
        const pins = this.loadAccountKeyPins();
        const stale = pins[owner];
        this.saveAccountKeyPin(owner, null);
        const info = await this.accountKeysOf(owner, { fresh: true });
        if (info.status !== 'ok') {
            if (stale) this.saveAccountKeyPin(owner, stale);
            throw new Error('Ключ собеседника не прошёл проверку');
        }
        this._accountKeyWarned?.delete(owner);
        if (this.S.accountKeyChanged) delete this.S.accountKeyChanged[owner];
        this.updateAccountKeyNotice?.();
        // Подтверждённый ключ — сразу вывести ключ переписки на него.
        if (this.S.navMode !== 'servers' && String(this.S.current || '').trim().toLowerCase() === owner) {
            void this.resolveDerivedDmKey?.(owner, { reason: 'account-key-confirmed' });
        }
        void this.refreshIncomingDmKeys?.(owner, { reason: 'account-key-confirmed', force: true });
        return info;
    }

    async markAccountKeyVerified(user, verified = true) {
        const owner = String(user || '').trim().toLowerCase();
        const info = await this.accountKeysOf(owner);
        if (info.status !== 'ok' || !info.pin) throw new Error('Ключ собеседника не закреплён');
        this.saveAccountKeyPin(owner, { ...info.pin, verified: !!verified });
        this.invalidateAccountKeysCache(owner);
        return true;
    }

    // Код безопасности: одинаков у обоих собеседников, пока у обоих те же ключи
    // аккаунта. 60 цифр группами по 5 — сверить вслух или по экрану.
    async safetyNumberWith(peer) {
        const me = String(this.myName() || '').trim().toLowerCase();
        const other = String(peer || '').trim().toLowerCase();
        const mine = this.currentAccountMaterial()?.public?.sig;
        const info = await this.accountKeysOf(other);
        const theirs = info?.current?.publicKey?.sig;
        if (!mine || !theirs) return null;
        const lines = [`${me}:${mine}`, `${other}:${theirs}`].sort();
        const digest = new Uint8Array(await crypto.subtle.digest(
            'SHA-512', new TextEncoder().encode(`zali-safety-number-v1\n${lines.join('\n')}`)
        ));
        const groups = [];
        for (let i = 0; i < 12; i++) {
            let n = 0;
            for (let j = 0; j < 5; j++) n = (n * 256 + digest[i * 5 + j]) % 100000;
            groups.push(String(n).padStart(5, '0'));
        }
        return { groups, status: info.status, verified: !!info.pin?.verified, peerVersion: info.current.version };
    }

    // ---- Конверт v4: ключ переписки → аккаунт ------------------------------------

    envelopeV4HeaderBytes(h) {
        return new TextEncoder().encode(JSON.stringify([
            h.version, h.kind, h.alg, h.sigAlg, h.scope,
            h.sender, h.senderKeyVersion, h.recipient, h.recipientKeyVersion, h.createdAt,
        ]));
    }

    envelopeV4SignedBytes(e) {
        return new TextEncoder().encode(JSON.stringify([
            'zali-key-envelope-v4', new TextDecoder().decode(this.envelopeV4HeaderBytes(e)),
            e.eph, e.kem, e.iv, e.ciphertext,
        ]));
    }

    async sealConversationKeyEnvelopeV4({ scope, key, recipient, recipientInfo }) {
        this.countStat?.('keys.env_seal_v4');
        const state = this.loadAccountState();
        const mine = this.currentAccountMaterial(state);
        const target = recipientInfo?.current;
        if (!mine || !target) throw new Error('Нет ключа аккаунта для конверта v4');
        const recipientPublic = await crypto.subtle.importKey(
            'jwk', { ...target.publicKey.ecdh, ext: true }, { name: 'ECDH', namedCurve: 'P-256' }, false, []
        );
        const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        const ecdhShared = new Uint8Array(await crypto.subtle.deriveBits(
            { name: 'ECDH', public: recipientPublic }, ephemeral.privateKey, 256
        ));
        const ephRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
        const { sharedKey, ciphertext: kemCiphertext } = ZaliMlKem768.encapsulate(target.ek);
        const header = {
            version: 4,
            kind: 'zali-conversation-key-envelope',
            alg: ENVELOPE_ALG,
            sigAlg: ENVELOPE_SIG_ALG,
            scope,
            sender: state.owner,
            senderKeyVersion: state.keyVersion,
            recipient: String(recipient || '').trim().toLowerCase(),
            recipientKeyVersion: target.version,
            createdAt: new Date().toISOString(),
        };
        const headerBytes = this.envelopeV4HeaderBytes(header);
        const aesKey = await this.deriveEnvelopeV3Key({
            kemShared: sharedKey, ecdhShared, ephRaw, kemCiphertext, recipientEk: target.ek, headerBytes,
            usages: ['encrypt'], label: 'zali-key-envelope-v4',
        });
        const iv = this.randomBytes(12);
        const plain = new TextEncoder().encode(JSON.stringify({
            scope, key, sender: state.owner, recipient: header.recipient, createdAt: header.createdAt,
        }));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: headerBytes }, aesKey, plain);
        const envelope = {
            ...header,
            eph: this.base64FromBytes(ephRaw),
            kem: this.base64FromBytes(kemCiphertext),
            iv: this.base64FromBytes(iv),
            ciphertext: this.base64FromBytes(new Uint8Array(ciphertext)),
        };
        envelope.signature = await this.signWithJwk(mine.sigPrivateJwk, this.envelopeV4SignedBytes(envelope));
        return JSON.stringify(envelope);
    }

    accountSecretKeyFor(material) {
        if (!this._accountPqCache) this._accountPqCache = new Map();
        let secretKey = this._accountPqCache.get(material.pqSeed);
        if (!secretKey) {
            secretKey = ZaliMlKem768.keyGenFromSeed(this.bytesFromBase64(material.pqSeed)).secretKey;
            this._accountPqCache.set(material.pqSeed, secretKey);
        }
        return secretKey;
    }

    async openConversationKeyEnvelopeV4(envelope, attestedSender = '') {
        if (envelope.alg !== ENVELOPE_ALG || envelope.sigAlg !== ENVELOPE_SIG_ALG) {
            throw new Error('Неподдерживаемый алгоритм key envelope v4');
        }
        const state = this.loadAccountState();
        if (!state) throw new Error('На этом устройстве нет ключа аккаунта');
        if (String(envelope.recipient || '').toLowerCase() !== state.owner) {
            throw new Error('Конверт v4 адресован другому аккаунту');
        }
        const claimed = String(envelope.sender || '').trim().toLowerCase();
        const attested = String(attestedSender || '').trim().toLowerCase();
        if (attested && claimed !== attested) throw new Error('Отправитель в конверте не совпадает с отправителем по серверу');
        const owner = attested || claimed;
        let senderPublic;
        if (owner === state.owner) {
            senderPublic = state.keys?.[envelope.senderKeyVersion]?.public;
        } else {
            const info = await this.accountKeysOf(owner);
            if (!this.accountKeyVersionTrusted(info, envelope.senderKeyVersion)) {
                throw new Error(`Ключ аккаунта ${owner} v${envelope.senderKeyVersion} не доверен (${info?.status || '?'})`);
            }
            senderPublic = info.versions.find(v => v.version === Number(envelope.senderKeyVersion))?.publicKey;
        }
        if (!senderPublic?.sig
            || !(await this.verifyDeviceSignature(senderPublic.sig, String(envelope.signature || ''), this.envelopeV4SignedBytes(envelope)))) {
            throw new Error('Подпись key envelope v4 не сходится');
        }
        const material = state.keys?.[envelope.recipientKeyVersion];
        if (!material) {
            // Конверт на версию новее нашей — ключ сменили на другом устройстве.
            if (Number(envelope.recipientKeyVersion) > Number(state.keyVersion)) {
                void this.refreshOwnAccountState({ reason: 'v4-newer-version', interactive: true });
            }
            throw new Error(`Нет закрытой части ключа аккаунта v${envelope.recipientKeyVersion}`);
        }
        const kemCiphertext = this.bytesFromBase64(envelope.kem);
        const ephRaw = this.bytesFromBase64(envelope.eph);
        const kemShared = ZaliMlKem768.decapsulate(this.accountSecretKeyFor(material), kemCiphertext);
        const { key_ops: _ops, ...ecdhJwk } = material.ecdhPrivateJwk || {};
        const privateKey = await crypto.subtle.importKey('jwk', ecdhJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
        const ephPublic = await crypto.subtle.importKey('raw', ephRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
        const ecdhShared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ephPublic }, privateKey, 256));
        const headerBytes = this.envelopeV4HeaderBytes(envelope);
        const aesKey = await this.deriveEnvelopeV3Key({
            kemShared, ecdhShared, ephRaw, kemCiphertext,
            recipientEk: this.bytesFromBase64(material.public.mlkem), headerBytes,
            usages: ['decrypt'], label: 'zali-key-envelope-v4',
        });
        const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: this.bytesFromBase64(envelope.iv), additionalData: headerBytes },
            aesKey,
            this.bytesFromBase64(envelope.ciphertext)
        );
        const payload = JSON.parse(new TextDecoder().decode(new Uint8Array(plain)));
        if (String(payload.scope || '') !== String(envelope.scope || '')
            || String(payload.recipient || '').toLowerCase() !== state.owner) {
            throw new Error('Содержимое key envelope v4 не совпадает с заголовком');
        }
        return {
            scope: String(payload.scope || '').trim(),
            key: String(payload.key || '').trim(),
            sender: owner,
            senderDeviceId: `account:${owner}`,
            version: 4,
        };
    }

    // ---- Маршрут публикации: аккаунт или устройства ------------------------------
    //
    // Для получателя с ключом аккаунта (и у нас самих он есть): один v4 на аккаунт,
    // плюс v3/v2 только тем его устройствам, что без подписи аккаунтом И известны
    // нам с тех пор, когда ключа аккаунта у него ещё не было (старые клиенты). Новое
    // неподписанное устройство переведённого аккаунта — то, что мог вписать сервер, —
    // не получает ничего.

    knownLegacyDevicesStorageKey() {
        return `zali_known_legacy_devices_v1${this._userSuffix()}`;
    }

    loadKnownLegacyDevices() {
        try {
            const raw = localStorage.getItem(this.knownLegacyDevicesStorageKey());
            if (this._knownLegacyRaw === raw && this._knownLegacy) return this._knownLegacy;
            const parsed = raw ? JSON.parse(raw) : {};
            this._knownLegacyRaw = raw;
            this._knownLegacy = parsed && typeof parsed === 'object' ? parsed : {};
            return this._knownLegacy;
        } catch (e) {
            return {};
        }
    }

    rememberLegacyDevices(owner, devices) {
        const known = this.loadKnownLegacyDevices();
        let changed = false;
        const next = { ...known };
        for (const device of devices || []) {
            const key = this.devicePinKey(owner, device?.deviceId);
            if (device?.deviceId && !next[key]) {
                next[key] = new Date().toISOString();
                changed = true;
            }
        }
        if (!changed) return;
        try {
            const raw = JSON.stringify(next);
            localStorage.setItem(this.knownLegacyDevicesStorageKey(), raw);
            this._knownLegacyRaw = raw;
            this._knownLegacy = next;
        } catch (e) {}
    }

    async accountEnvelopeRoute(recipient, devices) {
        const owner = String(recipient || '').trim().toLowerCase();
        const mine = this.loadAccountState();
        let info;
        try {
            info = await this.accountKeysOf(owner);
        } catch (e) {
            // Справочник недоступен — как раньше, по устройствам, но только известным.
            info = { status: 'unknown', versions: [] };
        }
        if (info.status === 'none') {
            this.rememberLegacyDevices(owner, devices);
            return { account: null, devices };
        }
        // Ключ сменился без подписи прежним или закреплённый ключ пропал из справочника:
        // до подтверждения человеком (account_keys_ui.js, диалог «Ключ … сменился») ключи
        // переписки не уходят никуда — и старым устройствам тоже. «Известное» устройство
        // закреплено лишь по id, без ключа: подменить его открытый ключ сервер может.
        if (info.status === 'changed' || info.status === 'withheld') {
            this.trace(`accountEnvelopeRoute hold owner=${owner} status=${info.status} devices=${(devices || []).length}`);
            return { account: null, devices: [], status: info.status };
        }
        const known = this.loadKnownLegacyDevices();
        const legacy = [];
        for (const device of devices || []) {
            if (await this.deviceSignedByAccount(owner, device, info)) continue;
            if (known[this.devicePinKey(owner, device?.deviceId)]) legacy.push(device);
            else this.trace(`accountEnvelopeRoute skip unsigned new device owner=${owner} device=${device?.deviceId}`);
        }
        const accountOk = info.status === 'ok' && !!mine;
        return { account: accountOk ? info : null, devices: legacy, status: info.status };
    }

    async publishAccountEnvelopes({ recipient, scope, secrets, keyIds, info, reason = 'auto' }) {
        const target = String(recipient || '').trim();
        const results = await Promise.allSettled(secrets.map(async (secret, i) => {
            const encryptedKey = await this.sealConversationKeyEnvelopeV4({ scope, key: secret, recipient: target, recipientInfo: info });
            const post = await this.apiFetch(this.apiRoutes.keyEnvelopes.base, {
                method: 'POST',
                includeDeviceId: true,
                body: JSON.stringify({
                    recipient: target,
                    scope,
                    recipientDeviceId: 'account',
                    senderDeviceId: 'account',
                    keyId: keyIds[i],
                    encryptedKey,
                }),
            });
            if (!post.ok) throw new Error(await post.text().catch(() => 'Не удалось сохранить key envelope v4'));
        }));
        const ok = results.filter(r => r.status === 'fulfilled').length;
        if (!ok) {
            const first = results.find(r => r.status === 'rejected')?.reason;
            this.trace(`publishAccountEnvelopes failed reason=${reason} recipient=${target} error=${first?.message || first}`);
        }
        return ok;
    }

    // ---- Смена и сброс пароля ----------------------------------------------------

    // derived-v1: новая соль и ключи, DEK перезаворачивается новым vaultKey в той же
    // транзакции на сервере. Vault ключей переписок не трогается (его фраза — из DEK).
    //
    // DEK берётся из связки на сервере (обёртка текущим паролем), а не из локальной
    // копии: если ключ сменило другое устройство, локальный DEK старый, и его новая
    // обёртка заперла бы связку для всех. Заодно обновляется и локальная копия.
    async buildDerivedPasswordChange(currentPassword, nextPassword) {
        const me = String(this.myName() || '').trim();
        const owner = me.toLowerCase();
        const params = await this.fetchAuthParams(me);
        this.checkAuthParams(me, params);
        if (params.scheme !== 'derived-v1') return null;
        const current = await this.deriveLoginKeys(currentPassword, params);
        const remote = await this.fetchOwnAccountBundle();
        if (!remote?.revision) throw new Error('Ключи аккаунта ещё не созданы — войдите заново по паролю');
        let dek;
        try {
            dek = await this.unwrapDek(current.vaultKey, remote.wrapVault, owner, 'vault');
        } catch (e) {
            throw new Error(this.S.accountKeyLocked
                ? 'Ключи аккаунта заперты прежним паролем — сначала откройте их в «Ключах аккаунта»'
                : 'Неверный текущий пароль');
        }
        const keys = await this.openAccountBundle(dek, owner, remote.bundle);
        if (!keys[remote.keyVersion]) throw new Error('В связке нет текущей версии ключа аккаунта');
        const nextParams = this.newAuthKdfParams();
        const next = await this.deriveLoginKeys(nextPassword, nextParams);
        const revision = Number(remote.revision);
        return {
            body: {
                currentPassword: current.authKey,
                newPassword: next.authKey,
                kdf: this.kdfPayload(nextParams),
                account: {
                    wrapVault: await this.wrapDek(next.vaultKey, dek, owner, 'vault'),
                    expectedRevision: revision,
                },
            },
            params: nextParams,
            revision: revision + 1,
            state: {
                owner,
                dek: this.b64uFromBytes(dek),
                revision: revision + 1,
                keyVersion: Number(remote.keyVersion),
                keys,
                recovery: !!remote.wrapRecovery,
            },
        };
    }

    // Сброс по почте: новый пароль → новые соль и ключи. Связку можно сохранить
    // только ключом восстановления; иначе после входа выпускается новая версия
    // ключа аккаунта (completeAccountLogin → replaceLockedAccountKey).
    async prepareResetCredential(username, nextPassword) {
        const policy = this.localPasswordPolicyError(username, nextPassword);
        if (policy) throw new Error(policy);
        const params = this.newAuthKdfParams();
        const keys = await this.deriveLoginKeys(nextPassword, params);
        return { params, keys, body: { newPassword: keys.authKey, kdf: this.kdfPayload(params) } };
    }

    //
    // Введённый ключ восстановления пробуется сразу. Всё остальное — ключ не подошёл,
    // его не ввели, связка его не знает — решает человек после входа
    // (resolvePendingLockedBundle): новый ключ аккаунта стирает прежнюю связку насовсем.
    async finishResetWithAccount(prepared, recoveryKey = '') {
        const me = String(this.myName() || '').trim().toLowerCase();
        this.rememberAuthKdf(me, prepared.params);
        const remote = await this.fetchOwnAccountBundle();
        // Стираем локальное состояние только после успешной выборки: при сетевом сбое
        // старая связка остаётся на месте, и повтор сброса не теряет её. Сама выборка
        // локального состояния не читает (только сеть), поэтому порядок безопасен.
        this.clearAccountState();
        if (!remote?.revision) {
            return { state: await this.createMissingAccountKey(prepared.keys.vaultKey), restored: false };
        }
        if (remote.wrapRecovery && recoveryKey) {
            try {
                return { state: await this.restoreBundleWithRecovery(prepared.keys.vaultKey, remote, recoveryKey), restored: true };
            } catch (e) {
                if (e?.code === 'bundle_revision_conflict') throw e;
                this.addLogEntry({ type: 'WARN', msg: `Сброс пароля: ${e?.message || e}`, ts: new Date().toLocaleTimeString() });
            }
        }
        this.deferLockedAccountBundle(prepared.keys.vaultKey, remote);
        return { state: null, restored: false, pending: true };
    }

    // ---- Ключ восстановления -----------------------------------------------------
    //
    // 16 случайных байт + 4 байта проверки (SHA-256), base32 Crockford, 8 групп по 4.
    // Обёртка DEK — ключом HKDF(байты, "zali-recovery-v1"). Показывается один раз.

    recoveryAlphabet() {
        return '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    }

    async generateRecoveryKey() {
        const entropy = this.randomBytes(16);
        const check = new Uint8Array(await crypto.subtle.digest('SHA-256', entropy)).subarray(0, 4);
        const bytes = new Uint8Array(20);
        bytes.set(entropy, 0);
        bytes.set(check, 16);
        const alphabet = this.recoveryAlphabet();
        let bits = 0, value = 0, out = '';
        for (const b of bytes) {
            value = (value << 8) | b;
            bits += 8;
            while (bits >= 5) {
                out += alphabet[(value >>> (bits - 5)) & 31];
                bits -= 5;
            }
        }
        return out.match(/.{4}/g).join('-');
    }

    async parseRecoveryKey(text) {
        const alphabet = this.recoveryAlphabet();
        const clean = String(text || '').toUpperCase().replace(/[^0-9A-Z]/g, '')
            .replace(/O/g, '0').replace(/[IL]/g, '1').replace(/U/g, 'V');
        if (clean.length !== 32) throw new Error('Ключ восстановления — 32 символа (8 групп по 4)');
        const bytes = new Uint8Array(20);
        let bits = 0, value = 0, idx = 0;
        for (const ch of clean) {
            const v = alphabet.indexOf(ch);
            if (v < 0) throw new Error('В ключе восстановления лишний символ');
            value = ((value << 5) | v) & 0xffff;
            bits += 5;
            if (bits >= 8) {
                bytes[idx++] = (value >>> (bits - 8)) & 0xff;
                bits -= 8;
            }
        }
        const entropy = bytes.subarray(0, 16);
        const check = new Uint8Array(await crypto.subtle.digest('SHA-256', entropy)).subarray(0, 4);
        if (!check.every((b, i) => b === bytes[16 + i])) throw new Error('Ключ восстановления введён с ошибкой');
        return entropy.slice();
    }

    async recoveryKek(recoveryKey) {
        const entropy = recoveryKey instanceof Uint8Array ? recoveryKey : await this.parseRecoveryKey(recoveryKey);
        return this.hkdfBytes(entropy, 'zali-recovery-v1');
    }

    // Новый ключ восстановления для текущей связки (прежний перестаёт действовать).
    async createRecoveryKey() {
        const { state, remote } = await this.freshAccountStateForWrite();
        const recoveryKey = await this.generateRecoveryKey();
        const saved = await this.putAccountBundle({
            wrapRecovery: await this.wrapDek(await this.recoveryKek(recoveryKey), this.bytesFromB64u(state.dek), state.owner, 'recovery'),
            expectedRevision: Number(remote?.revision || 0),
        });
        this.saveAccountState({ ...state, revision: saved.revision, recovery: true });
        return recoveryKey;
    }

    async revokeRecoveryKey() {
        const { state, remote } = await this.freshAccountStateForWrite();
        const saved = await this.putAccountBundle({ wrapRecovery: '-', expectedRevision: Number(remote?.revision || 0) });
        this.saveAccountState({ ...state, revision: saved.revision, recovery: false });
    }

    // Что сервер сверяет вместо пароля (почта, подтверждения): для переведённого
    // аккаунта — ключ входа из того же пароля. Запоминается по хэшу пароля, чтобы
    // не гонять Argon2id на каждую попытку.
    async serverPasswordProof(password) {
        const pw = String(password || '');
        if (!pw) return pw;
        const me = String(this.myName() || '').trim();
        // Ключ входа зависит от соли аккаунта — запоминается по паре (логин, пароль).
        const tag = this.base64FromBytes(new Uint8Array(await crypto.subtle.digest(
            'SHA-256', new TextEncoder().encode(`${me.toLowerCase()}\u0000${pw}`)
        )));
        if (this._authProofMemo?.tag === tag) return this._authProofMemo.proof;
        const params = await this.fetchAuthParams(me);
        this.checkAuthParams(me, params);
        const proof = params.scheme === 'derived-v1' ? (await this.deriveLoginKeys(pw, params)).authKey : pw;
        this._authProofMemo = { tag, proof };
        return proof;
    }

    async promptAccountPassword(message) {
        return this.promptAction?.({
            title: 'Пароль аккаунта',
            message,
            placeholder: 'Пароль',
            confirmLabel: 'Продолжить',
        });
    }

    // ---- Ротация (отзыв устройства) ----------------------------------------------
    //
    // Новая версия подписана прежней — собеседники принимают её молча; отозванное
    // устройство, у которого была копия связки, новую закрытую часть не получит
    // (DEK тот же, но связка новая лежит на сервере, а его сеанс отозван).
    // DEK тоже меняется: старое устройство знало его.
    async rotateAccountKey({ reason = 'revoke' } = {}) {
        const { state, remote } = await this.freshAccountStateForWrite();
        const vaultKey = await this.requestVaultKeyForRotation();
        const previous = { ...state, dek: this.b64uFromBytes(this.randomBytes(32)) };
        const { payload, state: next } = await this.buildAccountKeyUpdate({
            owner: state.owner,
            vaultKey,
            previous,
            expectedRevision: Number(remote.revision),
        });
        // Ключ восстановления оборачивал прежний DEK — после ротации его надо выдать заново.
        payload.wrapRecovery = '-';
        next.recovery = false;
        const saved = await this.putAccountBundle(payload);
        next.revision = saved.revision;
        this.saveAccountState(next);
        const secret = await this.accountVaultSecret(next);
        await this.migrateCloudVaultToAccountSecret(this.S.auth?.vaultPassphrase || '', secret, { reason: `rotate:${reason}` });
        const identity = await this.ensureDeviceAccountSignature(this.loadDeviceIdentity());
        if (identity) void this.bootstrapDeviceTrust?.();
        return next;
    }

    // Для ротации нужен vaultKey (обернуть новый DEK), а он выводится только из
    // пароля — спрашиваем пароль.
    async requestVaultKeyForRotation() {
        const me = String(this.myName() || '').trim();
        const password = await this.promptAccountPassword?.('Чтобы сменить ключи аккаунта, введите пароль');
        if (!password) throw new Error('Без пароля ключи аккаунта не сменить');
        const params = await this.fetchAuthParams(me);
        this.checkAuthParams(me, params);
        if (params.scheme !== 'derived-v1') throw new Error('Аккаунт не переведён на защищённый вход');
        const keys = await this.deriveLoginKeys(password, params);
        const remote = await this.fetchOwnAccountBundle();
        // Проверка пароля: прежняя обёртка должна открываться.
        await this.unwrapDek(keys.vaultKey, remote.wrapVault, me.toLowerCase(), 'vault').catch(() => {
            throw new Error('Неверный пароль');
        });
        return keys.vaultKey;
    }
});
