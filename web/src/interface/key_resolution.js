// --- ZaliInterface: Разрешение ключа разговора, идентичность устройства, крипто-примитивы конвертов и vault. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    async resolveConversationCryptoKey({ peer = null, serverId = null, channelId = null, reason = 'auto' } = {}) {
        const scope = this.conversationScopeKey(peer, serverId, channelId);
        if (!scope) return '';
        if (!this._resolveKeyInFlight) this._resolveKeyInFlight = new Map();
        if (this._resolveKeyInFlight.has(scope)) return this._resolveKeyInFlight.get(scope);
        const promise = this._resolveConversationCryptoKeyImpl({ peer, serverId, channelId, reason });
        this._resolveKeyInFlight.set(scope, promise);
        try { return await promise; } finally { this._resolveKeyInFlight.delete(scope); }
    }

    async _resolveConversationCryptoKeyImpl({ peer = null, serverId = null, channelId = null, reason = 'auto' } = {}) {
        const scope = this.conversationScopeKey(peer, serverId, channelId);
        if (!scope) return '';
        this.activeConversationScope = scope;
        try {
            window.__ZALI_ACTIVE_CONVERSATION_SCOPE = scope;
        } catch (e) {}

        // Канал сервера не проходит ничего из того, что ниже: ни реестр, ни конверты,
        // ни ожидание чужого ключа, ни генерацию случайного. Его ключ выводится из
        // scope и потому уже есть у каждого участника (см. deriveServerChannelKey).
        if (this.isServerChannelScope(scope)) {
            return await this.adoptDerivedChannelKey({ scope, serverId, channelId, reason });
        }

        // Личная переписка — тоже без реестра, конвертов и ожидания: ключ выводится
        // из ключей аккаунтов обеих сторон (dm_keys.js). Нет ключа — значит, его
        // нельзя вычислить (старый клиент у собеседника, ключ сменился, ключи
        // аккаунта не открыты); случайный ключ взамен не придумывается.
        if (this.isDmScope(scope)) {
            const target = peer || this.peerFromConversationScope(scope);
            const before = this.derivedDmSendKey(scope);
            const { key } = await this.resolveDerivedDmKey(target, { reason });
            if (key) {
                this.setKey(key);
                this.updateCryptoKeyDisplay({ key, peer: target });
                if (key !== before) this.updateAccountKeyNotice?.();
            }
            return key;
        }

        const existing = this.getStoredConversationKey(scope);
        if (existing) {
            this.syncNativeConversationKeys();
            this.updateCryptoKeyDisplay({
                key: existing,
                peer,
                serverId,
                channelId,
            });
            // Reconcile with the server registry in the background: a key that is
            // present locally can still be a fork invented by this device before
            // the real one arrived. Not awaited — a stale-but-working key must not
            // delay opening the chat.
            void this.reconcileConversationKey(scope, existing, { reason: `existing:${reason}` });
            return existing;
        }

        if (this.S.session?.token) {
            const recoveredVaultPassphrase = this.S.auth?.vaultPassphrase || await this.loadVaultUnlockSecret(this.S.session.token);
            if (recoveredVaultPassphrase) {
                this.S.auth.vaultPassphrase = recoveredVaultPassphrase;
                await this.restoreCloudVaultSnapshot({ reason: `resolveConversationCryptoKey:${reason}` });
                // restoreCloudVaultSnapshot читает только локальный кэш — на свежем
                // устройстве он пуст, а фоновый sync из postAuthSetup ещё не успел
                // сходить в облако. Без этого await ключ генерировался временным,
                // хотя настоящий уже лежал в cloud vault (гонка на ~1 секунду).
                if (!this.getStoredConversationKey(scope) && !this._cloudVaultResolveFetchDone) {
                    this._cloudVaultResolveFetchDone = true;
                    await this.syncCloudVaultPackage({ passphrase: recoveredVaultPassphrase, reason: `resolveConversationCryptoKey:${reason}` });
                }
            }
            await this.syncIncomingKeyEnvelopes({ reason: `resolveConversationCryptoKey:${reason}`, triggerRefresh: false, force: true });

            // A timed-out/dropped vault or envelope fetch above looks identical to "this
            // conversation genuinely has no key yet" — both just leave the scope unresolved.
            // That distinction matters a lot here: inventing a local key below is NOT
            // reversible — it gets published to the peer as the new canonical key, silently
            // orphaning the real key (and all history encrypted under it) that a slower
            // network round-trip would have found. So retry a couple of times with backoff
            // before giving up, instead of inventing on the very first empty result.
            // Does a canonical key already exist for this scope? If so, inventing
            // one here would be strictly wrong — the answer is to make the holders
            // republish an envelope for this device, not to fork the conversation.
            await this.fetchCanonicalKeyIds([scope]);
            const knownCanonical = this.canonicalKeyIdCache().get(scope) || '';
            if (knownCanonical) {
                const promoted = await this.promoteCanonicalConversationKey(scope, knownCanonical, { reason });
                if (!promoted) await this.requestKeyRepublish(scope, { reason });
            }

            // Wait only when there is something to wait FOR.
            //
            // This used to sleep 1.5 s and then 3 s unconditionally, with a vault sync
            // and an envelope sync inside each round — up to 4.5 s of dead time plus
            // six round trips, awaited on the path that opens a chat and on the path
            // that sends a message. The reason for waiting at all is sound and stays:
            // inventing a key here is irreversible, it gets published as the scope's
            // key, and doing that because a slow round trip had not landed yet orphans
            // the real key along with every message under it.
            //
            // But that risk only exists when a key we do not have might be out there.
            // The registry answers exactly that question, and it has already been asked
            // above: `knownCanonical` set means somebody holds a key for this scope, so
            // waiting is warranted. Empty means the lookup succeeded and found no claim
            // — nothing to lose the race to — and the retries were pure latency.
            //
            // A FAILED lookup is not "no claim": fetchCanonicalKeyIds returns its cache
            // on error and an absent entry means "unknown". That case is treated as
            // worth waiting for, same as a known claim.
            //
            // Which is why this asks canonicalLookupSucceeded() rather than looking at
            // the cache: an absent cache entry is produced BOTH by "the registry has no
            // claim" and by "we never got an answer", so testing the cache would have
            // reported "unknown" every single time and this whole branch would have
            // waited exactly as long as before while looking like it did not.
            const worthWaiting = !!knownCanonical || !this.canonicalLookupSucceeded(scope);
            if (worthWaiting) {
                for (let attempt = 0; attempt < 2 && !this.getStoredConversationKey(scope); attempt += 1) {
                    this.trace(`resolveConversationCryptoKey reason=${reason} scope=${scope} retry=${attempt} canonical=${knownCanonical ? 'known' : 'unknown'}`);
                    await new Promise(resolve => setTimeout(resolve, 600 + attempt * 1200));
                    if (recoveredVaultPassphrase) {
                        await this.syncCloudVaultPackage({ passphrase: recoveredVaultPassphrase, reason: `resolveConversationCryptoKey:${reason}:retry${attempt}` });
                    }
                    await this.syncIncomingKeyEnvelopes({ reason: `resolveConversationCryptoKey:${reason}:retry${attempt}`, triggerRefresh: false, force: true });
                    if (knownCanonical && !this.getStoredConversationKey(scope)) {
                        await this.promoteCanonicalConversationKey(scope, knownCanonical, { reason: `${reason}:retry${attempt}` });
                    }
                }
            } else {
                this.trace(`resolveConversationCryptoKey reason=${reason} scope=${scope} no_wait=true registry_empty=true`);
            }
        }

        const restored = this.getStoredConversationKey(scope);
        if (restored) {
            this.syncNativeConversationKeys();
            this.updateCryptoKeyDisplay({
                key: restored,
                peer,
                serverId,
                channelId,
            });
            void this.reconcileConversationKey(scope, restored, { reason: `restored:${reason}` });
            return restored;
        }

        const localKey = this.randomBase64(32).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
        // Through the same write lock promoteCanonicalConversationKey uses below —
        // this scope's first write must not race a concurrent background
        // reconcile/promote running for a different scope at the same time.
        await this.withConversationKeysWriteLock(() => {
            const stored = this.loadStoredConversationKeys();
            stored[scope] = localKey;
            this.saveStoredConversationKeys(stored);
        });
        this.setKey(localKey);
        this.trace(`resolveConversationCryptoKey reason=${reason} scope=${scope} generated=true`);

        // Register the new key as this scope's canonical one. First-write-wins, so
        // if another device already claimed the scope while we were generating,
        // reconcileConversationKey adopts the winner (from a candidate we already
        // hold, or by asking the holders to republish) instead of leaving two live
        // keys behind. This is the step that makes divergence self-correcting
        // rather than permanent.
        const reconciled = await this.reconcileConversationKey(scope, localKey, { reason: `generated:${reason}` });
        if (reconciled && reconciled !== localKey) {
            this.updateCryptoKeyDisplay({ key: reconciled, peer, serverId, channelId });
            return reconciled;
        }

        const owner = this.dmScopeOwner(scope);
        const meName = String(this.myName() || '').trim().toLowerCase();
        const isChannelScope = !!(serverId && channelId);
        if (owner && meName && owner !== meName) {
            // Non-owner had to invent a key because the owner's envelope was not
            // available/decryptable yet — incoming messages from the peer will stay
            // unreadable until the owner's key is adopted.
            this.addLogEntry({ type: 'WARN', msg: `Ключ диалога не получен от собеседника, сгенерирован временный (scope=${scope})`, ts: new Date().toLocaleTimeString() });
        } else if (isChannelScope) {
            this.addLogEntry({ type: 'INFO', msg: `Сгенерирован новый ключ канала (scope=${scope})`, ts: new Date().toLocaleTimeString() });
        } else {
            this.addLogEntry({ type: 'INFO', msg: `Сгенерирован новый ключ диалога (scope=${scope})`, ts: new Date().toLocaleTimeString() });
        }
        this.updateCryptoKeyDisplay({ key: localKey, peer, serverId, channelId });

        // Own devices first, and for every scope kind: a channel key is just as
        // unreachable for our other devices as a DM key is, and they have no other
        // way back to it once the cloud vault lags.
        void this.publishConversationKeyToOwnDevices({ scope, key: localKey, reason });

        const requiresPeerEnvelope = !!(peer && !serverId && !channelId && String(peer).trim() !== this.myName());
        if (requiresPeerEnvelope) {
            void this.publishConversationKeyToPeer({ peer, scope, key: localKey, reason }).then((published) => {
                if (published === true) {
                    if (!this._publishedKeyScopes) this._publishedKeyScopes = new Set();
                    this._publishedKeyScopes.add(scope);
                } else {
                    // 'no_devices' included: the peer has no registered devices yet, so
                    // nothing was delivered — keep the scope unmarked so the next send
                    // retries once the peer's device appears.
                    this.trace(`resolveConversationCryptoKey reason=${reason} scope=${scope} publish_pending=true result=${published}`);
                }
            });
        } else if (isChannelScope) {
            // Channel keys used to only ever be generated locally and never handed
            // to the rest of the server — every member who opened the channel before
            // anyone else's envelope arrived invented their own random key, so only
            // members who happened to share crypto material some other way (e.g.
            // multi-device vault sync) could read each other. Fan the new key out to
            // every other current server member the same way DM keys are published.
            void this.publishConversationKeyToServerMembers({ serverId, channelId, scope, key: localKey, reason });
        }
        return localKey;
    }

    ensureConversationCryptoKey({ peer = null, serverId = null, channelId = null, reason = 'auto' } = {}) {
        const scope = this.conversationScopeKey(peer, serverId, channelId);
        if (!scope) return '';
        const stored = this.getStoredConversationKey(scope);
        if (stored) {
            this.activeConversationScope = scope;
            try {
                window.__ZALI_ACTIVE_CONVERSATION_SCOPE = scope;
            } catch (e) {}
            // На устройстве может лежать ещё старый, случайный ключ канала — один раз
            // за сессию переключаемся на выводимый (старый остаётся кандидатом на
            // расшифровку). Один раз, а не на каждый рендер шапки: этот метод зовут
            // и оттуда тоже.
            // Выводимый ключ личной переписки сверяется с текущими версиями ключей
            // аккаунтов раз за сессию (собеседник мог сменить ключ, пока нас не было).
            if (this.isServerChannelScope(scope) || this.isDmScope(scope)) {
                if (!this._derivedChannelScopesChecked) this._derivedChannelScopesChecked = new Set();
                if (!this._derivedChannelScopesChecked.has(scope)) {
                    this._derivedChannelScopesChecked.add(scope);
                    void this.resolveConversationCryptoKey({ peer, serverId, channelId, reason });
                }
            }
            this.syncNativeConversationKeys();
            this.updateCryptoKeyDisplay({
                key: stored,
                peer,
                serverId,
                channelId,
            });
            return stored;
        }

        this.trace(`ensureConversationCryptoKey reason=${reason} scope=${scope} missing`);
        void this.resolveConversationCryptoKey({ peer, serverId, channelId, reason });
        this.updateCryptoKeyDisplay({
            key: '',
            peer,
            serverId,
            channelId,
        });
        return '';
    }

    updateCryptoKeyDisplay({ key = null, peer = null, serverId = null, channelId = null } = {}) {
        const valueEl = document.getElementById('currentCryptoKeyValue');
        const metaEl = document.getElementById('currentCryptoKeyMeta');
        const currentKey = String(key || this.loadStoredCryptoKey() || '').trim();
        if (valueEl) valueEl.textContent = currentKey ? `задан (${currentKey.length} символов)` : 'не задан';
        if (metaEl) {
            if (serverId && channelId) {
                // Без идентификаторов: пользователю они ничего не говорят, а канал он
                // и так видит в шапке чата по имени.
                metaEl.textContent = 'Контекст: канал сервера';
            } else if (peer) {
                metaEl.textContent = `Контекст: диалог с ${peer}`;
            } else {
                metaEl.textContent = 'Контекст: общий ключ';
            }
        }
    }

    base64FromBytes(bytes) {
        const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
        let binary = '';
        for (let i = 0; i < arr.length; i += 0x8000) {
            binary += String.fromCharCode(...arr.subarray(i, i + 0x8000));
        }
        return btoa(binary);
    }

    bytesFromBase64(value) {
        const binary = atob(String(value || ''));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }

    randomBase64(size = 32) {
        const bytes = new Uint8Array(size);
        if (window.crypto?.getRandomValues) {
            window.crypto.getRandomValues(bytes);
        } else {
            throw new Error('Secure random unavailable: window.crypto.getRandomValues is required');
        }
        return this.base64FromBytes(bytes);
    }

    defaultDeviceLabel() {
        const platform = navigator.userAgentData?.platform || navigator.platform || 'Web';
        const agent = /Windows/i.test(navigator.userAgent) ? 'Windows'
            : /Mac/i.test(navigator.userAgent) ? 'Mac'
                : /iPhone|iPad/i.test(navigator.userAgent) ? 'iOS'
                    : /Android/i.test(navigator.userAgent) ? 'Android'
                        : 'Browser';
        return `${agent} ${platform}`.trim();
    }

    loadDeviceIdentity() {
        try {
            const raw = localStorage.getItem(this.deviceIdentityStorageKey());
            const parsed = raw ? JSON.parse(raw) : null;
            if (parsed?.deviceId && parsed?.publicKey) return parsed;
            // Deliberately no fallback to the legacy unsuffixed 'zali_device_identity_v1'
            // key here — see the comment in loadStoredMessageCache() for why: it would
            // hand a brand-new account a previous, unrelated account's device identity
            // (and with it, that account's approved-device status on the server).
            // This WKWebView's own storage has no identity yet — before generating a
            // fresh one (which the server would treat as a brand-new, unapproved
            // device with no key envelopes), check for an identity exported by another
            // shell on the same machine (see native.rs's injected_device_identity).
            // После отказа сервера (отозвано / чужой секрет) нативная копия
            // identity — тот же негодный deviceId, её не подхватываем.
            const injected = this._deviceIdentityReminted ? null : this.loadInjectedDeviceIdentity();
            if (injected?.deviceId && injected?.publicKey) {
                try { localStorage.setItem(this.deviceIdentityStorageKey(), JSON.stringify(injected)); } catch (e) {}
                this.trace(`loadDeviceIdentity adopted injected identity deviceId=${injected.deviceId}`);
                return injected;
            }
        } catch (e) {}
        const identity = {
            deviceId: `dev_${this.randomBase64(18).replace(/[+/=]/g, '').slice(0, 24)}`,
            label: this.defaultDeviceLabel(),
            publicKey: this.randomBase64(32),
            signingKey: this.randomBase64(32),
            deviceSecret: this.newDeviceSecret(),
            keyPackage: {
                version: 1,
                kind: 'zali-device-key-package',
                createdAt: new Date().toISOString(),
            },
        };
        try {
            localStorage.setItem(this.deviceIdentityStorageKey(), JSON.stringify(identity));
        } catch (e) {}
        return identity;
    }

    saveDeviceIdentity(identity) {
        try {
            localStorage.setItem(this.deviceIdentityStorageKey(), JSON.stringify(identity || {}));
        } catch (e) {}
        // Mirror the identity to the native shell so it survives a WebView storage wipe
        // (rebuild / restart / cleared data dir). Without this the Rust/Windows shell had
        // no persistence beyond localStorage — every wipe minted a fresh device_id, which
        // orphaned all previously-published key envelopes (they are addressed to a specific
        // recipient_device_id) and broke key convergence. See persistDeviceIdentityToNative.
        this.persistDeviceIdentityToNative(identity);
    }

    // Push the full device identity (incl. privateKeyJwk + e2ee keyPackage) to the native
    // shell, which writes shared_device_identity_{username}.json and re-injects it on the
    // next launch via window.__ZALI_INJECTED_DEVICE_IDENTITY. Mirrors what the macOS Swift
    // client already does; makes the identity stable per (machine, account) on all shells.
    persistDeviceIdentityToNative(identity) {
        try {
            if (!this.hasNativeBridge()) return;
            const username = String(this.myName() || '').trim();
            const deviceId = String(identity?.deviceId || '').trim();
            // No username yet (pre-auth) → we cannot name the per-user file; a later
            // post-auth save (bootstrapDeviceTrust) will persist it once the user is known.
            if (!username || !deviceId) return;
            this.postNativeMessage({
                type: NativeMessageTypes.PERSIST_DEVICE_IDENTITY,
                username,
                identity: JSON.stringify(identity),
            });
        } catch (e) {}
    }

    // Whose account the native shell's document-start injection belongs to.
    //
    // macOS, Windows and Android all inject the LAST logged-in user's device
    // identity and conversation keys before the page script runs, and nothing
    // cleared them when a different account signed in — the globals live for the
    // lifetime of the document, while applySession only swaps the in-page session.
    // So logging in as B on a device that last ran as A merged A's conversation keys
    // into B's key store (from there into B's cloud vault) and, when B had no local
    // identity yet, handed B A's device identity including its private ECDH key.
    // The localStorage legacy fallbacks two functions below were removed for exactly
    // this hazard; the injected channel had no such guard.
    //
    // Shells that stamp `__ZALI_INJECTED_FOR_USER` get checked against it. Older
    // shells do not set it at all, and for them the pre-existing behaviour stands —
    // wrong only on the account-switch path, which is what the stamp fixes going
    // forward. An empty myName() means we are still booting and do not yet know who
    // we are; adopting is right there, and it is the normal single-account path.
    injectedMaterialMatchesAccount() {
        try {
            const stamped = String(window.__ZALI_INJECTED_FOR_USER || '').trim().toLowerCase();
            if (!stamped) return true;
            const me = String(this.myName() || '').trim().toLowerCase();
            if (!me) return true;
            return me === stamped;
        } catch (e) {
            return true;
        }
    }

    loadInjectedDeviceIdentity() {
        try {
            if (!this.injectedMaterialMatchesAccount()) return null;
            const raw = window.__ZALI_INJECTED_DEVICE_IDENTITY;
            if (!raw) return null;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return (parsed && typeof parsed === 'object') ? parsed : null;
        } catch (e) {
            return null;
        }
    }

    currentDeviceId() {
        return String(this.S.deviceTrust?.current?.deviceId || this.loadDeviceIdentity()?.deviceId || '').trim();
    }

    /** Секрет устройства — только из локальной identity (ответ сервера его не содержит). */
    currentDeviceSecret() {
        const identity = this.loadDeviceIdentity();
        if (!identity?.deviceId || identity.deviceId !== this.currentDeviceId()) return '';
        return String(identity.deviceSecret || '').trim();
    }

    newDeviceSecret() {
        return this.randomBase64(32).replace(/[+/=]/g, '');
    }

    // Один вывод на всех: ключи устройства создаются при первом обращении, а
    // обращаются сюда параллельно (рассылка конвертов, их приём, регистрация).
    // Две одновременные генерации дали бы две разные пары, и одна из них
    // разошлась бы по серверу без закрытой половины на устройстве.
    async ensureDeviceCryptoIdentity() {
        if (this._deviceIdentityInFlight) return this._deviceIdentityInFlight;
        this._deviceIdentityInFlight = this._ensureDeviceCryptoIdentityImpl();
        try {
            return await this._deviceIdentityInFlight;
        } finally {
            this._deviceIdentityInFlight = null;
        }
    }

    async _ensureDeviceCryptoIdentityImpl() {
        let identity = this.loadDeviceIdentity();
        if (identity?.deviceId && !identity.deviceSecret) {
            // Устройства, заведённые до появления секрета: сервер закрепит его при
            // первом предъявлении (verify_device_secret, TOFU).
            identity = { ...identity, deviceSecret: this.newDeviceSecret() };
            this.saveDeviceIdentity(identity);
        }
        const e2ee = identity?.keyPackage?.e2ee;
        if (e2ee?.publicJwk && identity?.privateKeyJwk && e2ee?.alg === 'ECDH-P-256+A256GCM') {
            return await this.ensureDevicePqKeys(identity);
        }
        if (!window.crypto?.subtle) {
            throw new Error('WebCrypto недоступен для E2E ключей устройства');
        }
        const keyPair = await crypto.subtle.generateKey(
            { name: 'ECDH', namedCurve: 'P-256' },
            true,
            ['deriveKey']
        );
        const publicJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
        const privateJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
        const next = {
            ...identity,
            publicKey: JSON.stringify(publicJwk),
            privateKeyJwk: privateJwk,
            keyPackage: {
                ...(identity.keyPackage && typeof identity.keyPackage === 'object' ? identity.keyPackage : {}),
                version: 2,
                kind: 'zali-device-key-package',
                createdAt: identity.keyPackage?.createdAt || new Date().toISOString(),
                e2ee: {
                    alg: 'ECDH-P-256+A256GCM',
                    publicJwk,
                    createdAt: new Date().toISOString(),
                },
            },
        };
        this.saveDeviceIdentity(next);
        this.S.deviceTrust.current = next;
        return await this.ensureDevicePqKeys(next);
    }

    devicePublicJwk(device) {
        const kp = device?.keyPackage && typeof device.keyPackage === 'object' ? device.keyPackage : {};
        if (kp?.e2ee?.alg === 'ECDH-P-256+A256GCM' && kp?.e2ee?.publicJwk) {
            return kp.e2ee.publicJwk;
        }
        try {
            const parsed = JSON.parse(String(device?.publicKey || ''));
            if (parsed?.kty === 'EC' && parsed?.crv === 'P-256') return parsed;
        } catch (e) {}
        return null;
    }

    async importEcdhPublicKey(jwk) {
        return await crypto.subtle.importKey(
            'jwk',
            jwk,
            { name: 'ECDH', namedCurve: 'P-256' },
            false,
            []
        );
    }

    async importEcdhPrivateKey(jwk) {
        return await crypto.subtle.importKey(
            'jwk',
            jwk,
            { name: 'ECDH', namedCurve: 'P-256' },
            false,
            ['deriveKey']
        );
    }

    async deriveEnvelopeAesKey(privateKey, publicKey, usages) {
        return await crypto.subtle.deriveKey(
            { name: 'ECDH', public: publicKey },
            privateKey,
            { name: 'AES-GCM', length: 256 },
            false,
            usages
        );
    }

    // Конверты v2 (только ECDH, без подписи) — совместимость с клиентами до
    // пост-квантовых ключей. Окно закрывается датой, а не версией: см. константу ниже.
    //
    // Дату сверяем по времени СЕРВЕРА (GET /api/time): часы устройства переводятся,
    // и окно продлевалось бы простым переводом часов назад. Часы устройства могут окно
    // только закрыть раньше, но не продлить — иначе его держал бы открытым сервер, а
    // неподписанный v2 с чужим ключом подложить может как раз он. Окно открыто, лишь
    // пока ОБА времени до даты. Время сервера неизвестно (нет сети, старый сервер без
    // маршрута) — окно считается закрытым: отказ безопаснее отката на v2.
    async legacyEnvelopesAllowed() {
        const cutoff = ZaliInterface.LEGACY_ENVELOPE_V2_UNTIL_MS;
        if (Date.now() >= cutoff) return false;
        const serverNow = await this.serverNowMs().catch(() => null);
        return Number.isFinite(serverNow) && serverNow < cutoff;
    }

    // Время сервера: опорная точка из /api/time плюс прошедшее по монотонным часам
    // (performance.now — их не переводят, в отличие от Date.now). Опора живёт
    // SERVER_CLOCK_TTL_MS, параллельные вызовы делят один запрос.
    async serverNowMs() {
        const mono = () => performance.now();
        const clock = this._serverClock;
        if (clock && mono() - clock.mono < ZaliInterface.SERVER_CLOCK_TTL_MS) {
            return clock.server + (mono() - clock.mono);
        }
        if (this._serverClockInFlight) return this._serverClockInFlight;
        this._serverClockInFlight = (async () => {
            const sentAt = mono();
            const res = await this.apiFetch(this.apiRoutes.time, { timeoutMs: 10000 });
            if (!res.ok) throw new Error(`время сервера: HTTP ${res.status}`);
            const now = Number((await res.json())?.now);
            if (!Number.isFinite(now) || now <= 0) throw new Error('время сервера: нет поля now');
            // Ответ сформирован где-то посреди запроса — середина точнее любого края.
            const at = (sentAt + mono()) / 2;
            this._serverClock = { server: now, mono: at };
            return now + (mono() - at);
        })();
        try {
            return await this._serverClockInFlight;
        } finally {
            this._serverClockInFlight = null;
        }
    }

    // Один раз за сеанс на устройство: кому ключ не ушёл, потому что тот не обновился.
    noteRecipientNeedsUpdate(owner, device) {
        const who = String(owner || '').trim();
        const deviceId = String(device?.deviceId || '');
        if (!this._needsUpdateWarned) this._needsUpdateWarned = new Set();
        const mark = `${who.toLowerCase()}|${deviceId}`;
        if (this._needsUpdateWarned.has(mark)) return;
        this._needsUpdateWarned.add(mark);
        this.trace(`encryptConversationKeyEnvelope refused=v2 peer=${who} device=${deviceId || '?'} reason=needs_update`);
        const own = who.toLowerCase() === String(this.myName() || '').trim().toLowerCase();
        const label = String(device?.label || '').trim();
        this.showToast?.(own
            ? {
                title: 'Устройство нужно обновить',
                text: `${label ? `«${label}»` : 'Одно из ваших устройств'} на старой версии ZaliMessenger и не получит ключи новых переписок, пока его не обновят.`,
                tone: 'warning',
            }
            : {
                title: `${who} нужно обновить приложение`,
                text: `У ${who} старая версия ZaliMessenger — новые сообщения будут недоступны, пока приложение не обновят.`,
                tone: 'warning',
            });
    }

    async encryptConversationKeyEnvelope({ scope, key, recipientDevice, peer }) {
        const identity = await this.ensureDeviceCryptoIdentity();
        // Гибридный конверт v3 — всем, кто опубликовал ML-KEM и подпись (и подпись
        // сходится); v2 — только устройствам без них, и только пока такое устройство
        // не было замечено с ключом подписи (иначе это откат, его отвергаем).
        const owner = String(peer || '').trim();
        const pq = await this.verifiedDevicePqKeys(owner, recipientDevice);
        if (pq === 'invalid') {
            throw new Error(`Ключи устройства ${recipientDevice?.deviceId || '?'} (${owner}) не подписаны его же ключом`);
        }
        const pin = this.checkAndPinDevice(owner, recipientDevice?.deviceId, pq ? pq.signingKey : '');
        if (!pin.ok) {
            this.warnDevicePinMismatch(owner, recipientDevice?.deviceId, pin.reason);
            throw new Error(`Устройство ${recipientDevice?.deviceId || '?'} (${owner}) отвергнуто: ${pin.reason}`);
        }
        if (pq && identity?.keyPackage?.sig?.publicKey && identity?.signingPrivateJwk) {
            this.countStat?.('keys.env_seal_v3');
            return await this.sealConversationKeyEnvelopeV3({ scope, key, recipientDevice, peer: owner, pq, identity });
        }
        // После LEGACY_ENVELOPE_V2_UNTIL_MS v2 не запечатывается совсем: устройство без
        // PQ-ключей — это либо необновлённый клиент, либо сервер, вырезавший ключи из
        // keyPackage, чтобы конверт ушёл без пост-квантовой защиты. Отличить нельзя,
        // поэтому ключ не уходит, а отправитель видит, кому нужно обновиться.
        if (!(await this.legacyEnvelopesAllowed())) {
            this.countStat?.('keys.env_seal_refused_v2');
            this.noteRecipientNeedsUpdate(owner, recipientDevice);
            const err = new Error(`Устройство ${recipientDevice?.deviceId || '?'} (${owner}) без пост-квантовых ключей — нужна новая версия приложения`);
            err.code = 'needs_update';
            throw err;
        }
        // До даты откат на v2 (только ECDH) — намеренный: у старых клиентов нет PQ-ключей,
        // и отказ сломал бы им переписку. Пишем его в диагностику один раз на устройство
        // за сеанс, чтобы было видно, у кого конверт идёт без пост-квантовой защиты.
        if (!pq) {
            const downgradeKey = `${owner}|${recipientDevice?.deviceId || ''}`;
            if (!this._pqDowngradeTraced) this._pqDowngradeTraced = new Set();
            if (!this._pqDowngradeTraced.has(downgradeKey)) {
                this._pqDowngradeTraced.add(downgradeKey);
                this.trace(`encryptConversationKeyEnvelope downgrade=v2 peer=${owner} device=${recipientDevice?.deviceId || '?'} reason=no_pq_keys`);
            }
        }
        const recipientJwk = this.devicePublicJwk(recipientDevice);
        if (!recipientJwk) throw new Error('Устройство получателя без E2E public key');
        this.countStat?.('keys.env_seal_v2');
        const recipientPublicKey = await this.importEcdhPublicKey(recipientJwk);
        const ephemeral = await crypto.subtle.generateKey(
            { name: 'ECDH', namedCurve: 'P-256' },
            true,
            ['deriveKey']
        );
        const aesKey = await this.deriveEnvelopeAesKey(ephemeral.privateKey, recipientPublicKey, ['encrypt']);
        const iv = new Uint8Array(12);
        crypto.getRandomValues(iv);
        const plain = new TextEncoder().encode(JSON.stringify({
            scope,
            key,
            sender: this.myName(),
            peer,
            senderDeviceId: identity.deviceId,
            recipientDeviceId: recipientDevice.deviceId,
            createdAt: new Date().toISOString(),
        }));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plain);
        const ephemeralPublicJwk = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
        return JSON.stringify({
            version: 2,
            kind: 'zali-conversation-key-envelope',
            alg: 'ECDH-P-256+A256GCM',
            scope,
            sender: this.myName(),
            senderDeviceId: identity.deviceId,
            recipientDeviceId: recipientDevice.deviceId,
            ephemeralPublicJwk,
            iv: this.base64FromBytes(iv),
            ciphertext: this.base64FromBytes(ciphertext),
        });
    }

    // `attestedSender` — отправитель по записи сервера (кто POST'ил конверт), а не
    // по содержимому. Без него (проверки примитивов) берётся поле конверта.
    // `pins` — снимок закреплений на начало синхронизации: закрепление, появившееся
    // посреди пачки (v3-строка того же устройства раньше в списке), не должно
    // превращать его же старые v2-строки в «откат».
    // Счёт вскрытых конвертов по версиям и причинам отказа — в минутную сводку
    // `stats keys env_open_v3=… env_open_v2_fail_needs_update=…` (native_bridge.js
    // countStat): видно, сколько ещё ходит v2 и чем кончаются неудачи.
    async decryptConversationKeyEnvelope(encryptedKey, options = {}) {
        let version = '?';
        try { version = JSON.parse(String(encryptedKey || ''))?.version ?? '?'; } catch (e) { /* разберёт и отвергнет тело ниже */ }
        try {
            const payload = await this.openConversationKeyEnvelopeAnyVersion(encryptedKey, options);
            this.countStat?.(`keys.env_open_v${version}`);
            return payload;
        } catch (e) {
            this.countStat?.(`keys.env_open_v${version}_fail${e?.code ? `_${e.code}` : ''}`);
            throw e;
        }
    }

    async openConversationKeyEnvelopeAnyVersion(encryptedKey, { attestedSender = '', pins = null } = {}) {
        const envelope = JSON.parse(String(encryptedKey || ''));
        if (envelope?.kind !== 'zali-conversation-key-envelope' || ![2, 3, 4].includes(envelope?.version)) {
            throw new Error('Неподдерживаемый key envelope');
        }
        // v4 адресован аккаунту, а не устройству (account_keys.js).
        if (envelope.version === 4) {
            return await this.openConversationKeyEnvelopeV4(envelope, attestedSender);
        }
        const identity = await this.ensureDeviceCryptoIdentity();
        if (String(envelope.recipientDeviceId || '') !== String(identity.deviceId || '')) {
            throw new Error('Envelope предназначен другому устройству');
        }
        if (envelope.version === 3) {
            return await this.openConversationKeyEnvelopeV3(envelope, identity, attestedSender);
        }
        // После даты v2 не вскрывается, даже старый: дату ЗАПИСИ конверта сервер может
        // поставить любую, а неподписанный v2 с чужим ключом сделает кто угодно. Дата
        // сверяется по времени сервера и часам устройства вместе (legacyEnvelopesAllowed).
        // Невскрытый ключ вернётся иначе: сбой расшифровки
        // просит переотправку (key_republish_request), и обновлённый отправитель шлёт v3.
        if (!(await this.legacyEnvelopesAllowed())) {
            const err = new Error('Конверт v2 больше не принимается — отправителю нужна новая версия приложения');
            err.code = 'needs_update';
            throw err;
        }
        // v2 без подписи от устройства, которое уже подписывало конверты. Отвергать
        // сразу нельзя: сервер конверты не удаляет, и законные v2 того же устройства,
        // отправленные до его обновления, лежат там навсегда. Поэтому только помечаем —
        // syncIncomingKeyEnvelopes примет такой конверт, лишь если ключ в нём уже
        // известен (то есть он ничего не меняет). Новый ключ через v2 от подписывающего
        // устройства не принимается: так его мог бы подложить только сервер.
        const v2Owner = String(attestedSender || envelope.sender || '').trim();
        const v2Pins = pins || this.loadDevicePins();
        const downgraded = !!v2Pins[this.devicePinKey(v2Owner, envelope.senderDeviceId)]?.sig;
        const privateKey = await this.importEcdhPrivateKey(identity.privateKeyJwk);
        const ephemeralPublicKey = await this.importEcdhPublicKey(envelope.ephemeralPublicJwk);
        const aesKey = await this.deriveEnvelopeAesKey(privateKey, ephemeralPublicKey, ['decrypt']);
        const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: this.bytesFromBase64(envelope.iv) },
            aesKey,
            this.bytesFromBase64(envelope.ciphertext)
        );
        const payload = JSON.parse(new TextDecoder().decode(new Uint8Array(plain)));
        return {
            scope: String(payload.scope || envelope.scope || '').trim(),
            key: String(payload.key || '').trim(),
            sender: String(payload.sender || envelope.sender || '').trim(),
            senderDeviceId: String(envelope.senderDeviceId || ''),
            version: 2,
            downgraded,
        };
    }

    // ---- Постквантовые конверты (v3) и подписи устройств -------------------
    //
    // Устройство держит, кроме ECDH P-256:
    //   * ML-KEM-768 (pq_kem.js) — закрытая часть как 64-байтный сид `pqSeed`;
    //   * ECDSA P-256 для подписи — `signingPrivateJwk`.
    // Открытые части едут в keyPackage (pq, sig) вместе с `binding` — подписью
    // ключом устройства над (владелец, deviceId, ECDH, ML-KEM, ключ подписи).
    // В keyPackage, а не в publicKey/signingKey: смену тех полей сервер считает
    // подменой ключей и снимает с устройства одобрение (server/src/devices.rs).
    //
    // Конверт v3: общий секрет = HKDF-SHA256(ML-KEM ‖ ECDH, соль = хэш
    // всего обмена) → AES-256-GCM, заголовок — AAD, весь конверт подписан ключом
    // устройства-отправителя. Взлом одного из двух обменов ключ не открывает.
    //
    // Ключ подписи каждого чужого устройства закрепляется при первой встрече
    // (devicePins). Смена ключа подписи у того же deviceId и неподписанный v2 от
    // устройства, которое уже подписывало, — отвергаются. Чего это НЕ закрывает:
    // новое устройство собеседника, которого мы ещё не видели, принимается на веру
    // (TOFU) — подтвердить его мог бы только перекрёстная подпись его же старыми
    // устройствами, её нет.

    devicePinsStorageKey() {
        return `zali_device_key_pins_v1${this._userSuffix()}`;
    }

    devicePinKey(owner, deviceId) {
        return `${String(owner || '').trim().toLowerCase()}\u0001${String(deviceId || '').trim()}`;
    }

    loadDevicePins() {
        try {
            const raw = localStorage.getItem(this.devicePinsStorageKey());
            if (this._devicePinsRaw === raw && this._devicePins) return this._devicePins;
            const parsed = raw ? JSON.parse(raw) : {};
            this._devicePinsRaw = raw;
            this._devicePins = parsed && typeof parsed === 'object' ? parsed : {};
            return this._devicePins;
        } catch (e) {
            return {};
        }
    }

    // Синхронно от чтения до записи — без await посередине, поэтому параллельные
    // проверки не теряют закрепления друг друга.
    checkAndPinDevice(owner, deviceId, signingKey) {
        const id = String(deviceId || '').trim();
        if (!String(owner || '').trim() || !id) return { ok: true, pinned: false };
        const pins = this.loadDevicePins();
        const pinKey = this.devicePinKey(owner, id);
        const pin = pins[pinKey];
        const sig = String(signingKey || '').trim();
        if (!sig) return pin?.sig ? { ok: false, reason: 'downgrade' } : { ok: true, pinned: false };
        if (pin?.sig) return pin.sig === sig ? { ok: true, pinned: true } : { ok: false, reason: 'signing_key_changed' };
        const next = { ...pins, [pinKey]: { sig, at: new Date().toISOString() } };
        try {
            const raw = JSON.stringify(next);
            localStorage.setItem(this.devicePinsStorageKey(), raw);
            this._devicePinsRaw = raw;
            this._devicePins = next;
        } catch (e) {}
        return { ok: true, pinned: true };
    }

    warnDevicePinMismatch(owner, deviceId, reason) {
        const mark = `${this.devicePinKey(owner, deviceId)}|${reason}`;
        if (!this._devicePinWarned) this._devicePinWarned = new Set();
        if (this._devicePinWarned.has(mark)) return;
        this._devicePinWarned.add(mark);
        const what = reason === 'downgrade'
            ? 'прислало конверт без подписи, хотя раньше подписывало'
            : 'сменило ключ подписи';
        this.addLogEntry({
            type: 'WARN',
            msg: `Ключи: устройство ${String(deviceId || '').slice(0, 16)} пользователя ${owner} ${what} — его ключи не принимаются`,
            ts: new Date().toLocaleTimeString(),
        });
        this.trace(`devicePin mismatch owner=${owner} device=${deviceId} reason=${reason}`);
    }

    deviceKeyBindingBytes(owner, deviceId, ecdhJwk, pqPublicKey, signingKey) {
        return new TextEncoder().encode(JSON.stringify([
            'zali-device-keys-v1',
            String(owner || '').trim().toLowerCase(),
            String(deviceId || '').trim(),
            `${ecdhJwk?.crv || ''}:${ecdhJwk?.x || ''}:${ecdhJwk?.y || ''}`,
            String(pqPublicKey || ''),
            String(signingKey || ''),
        ]));
    }

    async importSigningPublicKey(base64) {
        return await crypto.subtle.importKey(
            'raw', this.bytesFromBase64(base64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
        );
    }

    async signWithDeviceKey(identity, bytes) {
        if (!this._signingKeyCache || this._signingKeyCache.jwk !== identity.signingPrivateJwk) {
            const key = await crypto.subtle.importKey(
                'jwk', identity.signingPrivateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
            );
            this._signingKeyCache = { jwk: identity.signingPrivateJwk, key };
        }
        const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this._signingKeyCache.key, bytes);
        return this.base64FromBytes(new Uint8Array(sig));
    }

    async verifyDeviceSignature(signingKey, signature, bytes) {
        try {
            const key = await this.importSigningPublicKey(signingKey);
            return await crypto.subtle.verify(
                { name: 'ECDSA', hash: 'SHA-256' }, key, this.bytesFromBase64(signature), bytes
            );
        } catch (e) {
            return false;
        }
    }

    // Дополняет identity ключом ML-KEM и ключом подписи. Нужен владелец (он входит в
    // подпись привязки), поэтому до входа ничего не делает. Ключ подписи не
    // меняется никогда — даже при сбросе ключей шифрования: по нему собеседники
    // узнают это устройство, и новый ключ под тем же deviceId они отвергли бы.
    async ensureDevicePqKeys(identity) {
        const owner = String(this.myName() || '').trim().toLowerCase();
        const ecdhJwk = identity?.keyPackage?.e2ee?.publicJwk;
        if (!owner || !identity?.deviceId || !ecdhJwk) return identity;
        if (typeof ZaliMlKem768 === 'undefined' || !crypto?.subtle) return identity;
        const kp = identity.keyPackage || {};
        const bindingFor = this.deviceKeyBindingBytes(owner, identity.deviceId, ecdhJwk, kp.pq?.publicKey, kp.sig?.publicKey);
        const bindingId = new TextDecoder().decode(bindingFor);
        if (identity.pqSeed && identity.signingPrivateJwk && kp.binding && identity.pqBoundTo === bindingId) {
            return identity;
        }
        let signingPrivateJwk = identity.signingPrivateJwk;
        let signingKey = kp.sig?.publicKey;
        if (!signingPrivateJwk || !signingKey) {
            const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
            signingPrivateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
            signingKey = this.base64FromBytes(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
        }
        let pqSeed = identity.pqSeed;
        let pqPublicKey = kp.pq?.publicKey;
        if (!pqSeed || !pqPublicKey) {
            const pair = ZaliMlKem768.keyGen();
            pqSeed = this.base64FromBytes(pair.seed);
            pqPublicKey = this.base64FromBytes(pair.publicKey);
        }
        const bytes = this.deviceKeyBindingBytes(owner, identity.deviceId, ecdhJwk, pqPublicKey, signingKey);
        const next = {
            ...identity,
            pqSeed,
            signingPrivateJwk,
            pqBoundTo: new TextDecoder().decode(bytes),
            keyPackage: {
                ...kp,
                version: 3,
                pq: { alg: 'ML-KEM-768', publicKey: pqPublicKey },
                sig: { alg: 'ECDSA-P-256-SHA256', publicKey: signingKey },
                binding: '',
            },
        };
        next.keyPackage.binding = await this.signWithDeviceKey(next, bytes);
        this.saveDeviceIdentity(next);
        if (this.S.deviceTrust) this.S.deviceTrust.current = next;
        this.trace(`ensureDevicePqKeys device=${identity.deviceId} upgraded=true`);
        return next;
    }

    devicePqSecretKey(identity) {
        const seed = String(identity?.pqSeed || '');
        if (!seed) return null;
        if (this._pqSecretCache?.seed !== seed) {
            this._pqSecretCache = { seed, secretKey: ZaliMlKem768.keyGenFromSeed(this.bytesFromBase64(seed)).secretKey };
        }
        return this._pqSecretCache.secretKey;
    }

    // null — устройство без постквантовых ключей (старый клиент); 'invalid' — ключи
    // есть, но подпись привязки не сходится (подмена или порча — не откатываться на
    // v2 молча). Проверка запоминается: рассылка идёт на одно устройство по всем
    // перепискам подряд.
    async verifiedDevicePqKeys(owner, device) {
        const kp = device?.keyPackage && typeof device.keyPackage === 'object' ? device.keyPackage : {};
        if (!kp.pq && !kp.sig && !kp.binding) return null;
        if (typeof ZaliMlKem768 === 'undefined') return null;
        const ecdhJwk = this.devicePublicJwk(device);
        if (kp.pq?.alg !== 'ML-KEM-768' || kp.sig?.alg !== 'ECDSA-P-256-SHA256'
            || !kp.pq?.publicKey || !kp.sig?.publicKey || !kp.binding || !ecdhJwk) {
            return 'invalid';
        }
        const bytes = this.deviceKeyBindingBytes(owner, device.deviceId, ecdhJwk, kp.pq.publicKey, kp.sig.publicKey);
        const memoKey = `${new TextDecoder().decode(bytes)}|${kp.binding}`;
        if (!this._devicePqVerified) this._devicePqVerified = new Map();
        const memo = this._devicePqVerified.get(memoKey);
        if (memo) return memo;
        let result = 'invalid';
        try {
            const ek = this.bytesFromBase64(kp.pq.publicKey);
            if (ZaliMlKem768.publicKeyIsValid(ek)
                && await this.verifyDeviceSignature(kp.sig.publicKey, kp.binding, bytes)) {
                result = { ek, ecdhJwk, signingKey: kp.sig.publicKey };
            }
        } catch (e) {}
        this._devicePqVerified.set(memoKey, result);
        if (this._devicePqVerified.size > 512) this._devicePqVerified.delete(this._devicePqVerified.keys().next().value);
        return result;
    }

    envelopeV3HeaderBytes(h) {
        return new TextEncoder().encode(JSON.stringify([
            h.version, h.kind, h.alg, h.sigAlg, h.scope, h.sender, h.senderDeviceId, h.recipientDeviceId, h.createdAt,
        ]));
    }

    envelopeV3SignedBytes(e) {
        return new TextEncoder().encode(JSON.stringify([
            'zali-key-envelope-v3', new TextDecoder().decode(this.envelopeV3HeaderBytes(e)),
            e.eph, e.kem, e.iv, e.ciphertext, e.senderSigningKey,
        ]));
    }

    // `label` — 20 байт ASCII: 'zali-key-envelope-v3' или '-v4' (конверт аккаунту,
    // account_keys.js) — разные версии не дают одинаковых ключей из одного обмена.
    async deriveEnvelopeV3Key({ kemShared, ecdhShared, ephRaw, kemCiphertext, recipientEk, headerBytes, usages, label = 'zali-key-envelope-v3' }) {
        const ikm = new Uint8Array(64);
        ikm.set(kemShared, 0);
        ikm.set(ecdhShared, 32);
        const labelBytes = new TextEncoder().encode(label);
        if (labelBytes.length !== 20) throw new Error('label конверта — 20 байт');
        const transcript = new Uint8Array(20 + ephRaw.length + kemCiphertext.length + 32);
        transcript.set(labelBytes, 0);
        transcript.set(ephRaw, 20);
        transcript.set(kemCiphertext, 20 + ephRaw.length);
        transcript.set(ZaliMlKem768.sha3_256(recipientEk), 20 + ephRaw.length + kemCiphertext.length);
        const salt = new Uint8Array(await crypto.subtle.digest('SHA-256', transcript));
        const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
        return await crypto.subtle.deriveKey(
            { name: 'HKDF', hash: 'SHA-256', salt, info: headerBytes },
            base,
            { name: 'AES-GCM', length: 256 },
            false,
            usages
        );
    }

    async sealConversationKeyEnvelopeV3({ scope, key, recipientDevice, peer, pq, identity }) {
        const recipientPublicKey = await this.importEcdhPublicKey(pq.ecdhJwk);
        const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        const ecdhShared = new Uint8Array(await crypto.subtle.deriveBits(
            { name: 'ECDH', public: recipientPublicKey }, ephemeral.privateKey, 256
        ));
        const ephRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
        const { sharedKey, ciphertext: kemCiphertext } = ZaliMlKem768.encapsulate(pq.ek);
        const header = {
            version: 3,
            kind: 'zali-conversation-key-envelope',
            alg: 'ECDH-P-256+ML-KEM-768+HKDF-SHA256+A256GCM',
            sigAlg: 'ECDSA-P-256-SHA256',
            scope,
            sender: this.myName(),
            senderDeviceId: identity.deviceId,
            recipientDeviceId: recipientDevice.deviceId,
            createdAt: new Date().toISOString(),
        };
        const headerBytes = this.envelopeV3HeaderBytes(header);
        const aesKey = await this.deriveEnvelopeV3Key({
            kemShared: sharedKey, ecdhShared, ephRaw, kemCiphertext, recipientEk: pq.ek, headerBytes, usages: ['encrypt'],
        });
        const iv = new Uint8Array(12);
        crypto.getRandomValues(iv);
        const plain = new TextEncoder().encode(JSON.stringify({
            scope,
            key,
            sender: this.myName(),
            peer,
            senderDeviceId: identity.deviceId,
            recipientDeviceId: recipientDevice.deviceId,
            createdAt: header.createdAt,
        }));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: headerBytes }, aesKey, plain);
        const envelope = {
            ...header,
            eph: this.base64FromBytes(ephRaw),
            kem: this.base64FromBytes(kemCiphertext),
            iv: this.base64FromBytes(iv),
            ciphertext: this.base64FromBytes(new Uint8Array(ciphertext)),
            senderSigningKey: identity.keyPackage.sig.publicKey,
        };
        envelope.signature = await this.signWithDeviceKey(identity, this.envelopeV3SignedBytes(envelope));
        return JSON.stringify(envelope);
    }

    async openConversationKeyEnvelopeV3(envelope, identity, attestedSender = '') {
        if (envelope.alg !== 'ECDH-P-256+ML-KEM-768+HKDF-SHA256+A256GCM' || envelope.sigAlg !== 'ECDSA-P-256-SHA256') {
            throw new Error('Неподдерживаемый алгоритм key envelope v3');
        }
        const claimed = String(envelope.sender || '').trim();
        const attested = String(attestedSender || '').trim();
        if (attested && claimed.toLowerCase() !== attested.toLowerCase()) {
            throw new Error('Отправитель в конверте не совпадает с отправителем по серверу');
        }
        const owner = attested || claimed;
        const signingKey = String(envelope.senderSigningKey || '');
        if (!(await this.verifyDeviceSignature(signingKey, String(envelope.signature || ''), this.envelopeV3SignedBytes(envelope)))) {
            throw new Error('Подпись key envelope не сходится');
        }
        const pin = this.checkAndPinDevice(owner, envelope.senderDeviceId, signingKey);
        if (!pin.ok) {
            this.warnDevicePinMismatch(owner, envelope.senderDeviceId, pin.reason);
            throw new Error(`Конверт от устройства с другим ключом подписи (${pin.reason})`);
        }
        const secretKey = this.devicePqSecretKey(identity);
        const ownEk = identity?.keyPackage?.pq?.publicKey;
        if (!secretKey || !ownEk) throw new Error('У этого устройства нет ключа ML-KEM');
        const kemCiphertext = this.bytesFromBase64(envelope.kem);
        const ephRaw = this.bytesFromBase64(envelope.eph);
        const kemShared = ZaliMlKem768.decapsulate(secretKey, kemCiphertext);
        // Ключ сохранён с key_ops ["deriveKey"] (так его создавал v2), а WebCrypto
        // сверяет key_ops с запрошенным использованием — для v3 нужен deriveBits.
        const { key_ops: _ops, ...ecdhJwk } = identity.privateKeyJwk || {};
        const privateKey = await crypto.subtle.importKey(
            'jwk', ecdhJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']
        );
        const ephPublic = await crypto.subtle.importKey('raw', ephRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
        const ecdhShared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ephPublic }, privateKey, 256));
        const headerBytes = this.envelopeV3HeaderBytes(envelope);
        const aesKey = await this.deriveEnvelopeV3Key({
            kemShared, ecdhShared, ephRaw, kemCiphertext, recipientEk: this.bytesFromBase64(ownEk), headerBytes, usages: ['decrypt'],
        });
        const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: this.bytesFromBase64(envelope.iv), additionalData: headerBytes },
            aesKey,
            this.bytesFromBase64(envelope.ciphertext)
        );
        const payload = JSON.parse(new TextDecoder().decode(new Uint8Array(plain)));
        if (String(payload.scope || '') !== String(envelope.scope || '')
            || String(payload.recipientDeviceId || '') !== String(identity.deviceId || '')) {
            throw new Error('Содержимое key envelope не совпадает с заголовком');
        }
        return {
            scope: String(payload.scope || '').trim(),
            key: String(payload.key || '').trim(),
            sender: owner,
            senderDeviceId: String(envelope.senderDeviceId || ''),
            version: 3,
        };
    }


    async deriveVaultAesKey(code, saltBytes) {
        const passphrase = String(code || '').trim();
        if (!passphrase) throw new Error('Введите одноразовый код vault');
        if (!window.crypto?.subtle) throw new Error('WebCrypto недоступен');
        const material = await crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(passphrase),
            'PBKDF2',
            false,
            ['deriveKey']
        );
        return crypto.subtle.deriveKey(
            {
                name: 'PBKDF2',
                salt: saltBytes,
                iterations: 210000,
                hash: 'SHA-256',
            },
            material,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );
    }

    async encryptVaultPackage(payload, code) {
        const salt = new Uint8Array(16);
        const iv = new Uint8Array(12);
        crypto.getRandomValues(salt);
        crypto.getRandomValues(iv);
        const key = await this.deriveVaultAesKey(code, salt);
        const plain = new TextEncoder().encode(JSON.stringify(payload));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
        return `zali-vault:${this.base64FromBytes(new TextEncoder().encode(JSON.stringify({
            v: 1,
            kdf: 'PBKDF2-SHA256',
            iterations: 210000,
            aead: 'AES-256-GCM',
            salt: this.base64FromBytes(salt),
            iv: this.base64FromBytes(iv),
            ciphertext: this.base64FromBytes(ciphertext),
        })))}`;
    }

    async decryptVaultPackage(packageText, code) {
        const raw = String(packageText || '').trim();
        const encoded = raw.startsWith('zali-vault:') ? raw.slice('zali-vault:'.length) : raw;
        const envelope = JSON.parse(new TextDecoder().decode(this.bytesFromBase64(encoded)));
        const salt = this.bytesFromBase64(envelope.salt);
        const iv = this.bytesFromBase64(envelope.iv);
        const ciphertext = this.bytesFromBase64(envelope.ciphertext);
        const key = await this.deriveVaultAesKey(code, salt);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
        return JSON.parse(new TextDecoder().decode(new Uint8Array(plain)));
    }

    buildVaultPlainPayload(targetDeviceId = '') {
        const stored = this.loadStoredConversationKeys();
        const scopedKeys = {};
        for (const [scope, value] of Object.entries(stored)) {
            const key = String(value || '').trim();
            if (!key) continue;
            scopedKeys[scope] = key;
        }
        // Every scope goes into the cloud package, including DM keys whose
        // lexicographic "owner" is the peer.
        //
        // Those used to be excluded, on the theory that the owner's envelopes
        // deliver them canonically and a locally invented temporary key must not
        // spread. In practice that made the cloud vault useless exactly where it
        // was needed most: for an account whose username sorts late (`zalikus` vs
        // `GRIBOED`/`Pivovarca`/`test67`), the peer owns *every* DM, so a second
        // device of that account could never recover a single conversation key and
        // invented a fresh one for each chat instead. Spreading a provisional key
        // is now harmless: applyVaultPlainPayload keeps the previous key as a
        // decryption candidate, and the server registry — not whoever wrote last —
        // decides which key is canonical.
        return {
            version: 2,
            keyEpoch: 2,
            kind: 'zali-account-vault-bootstrap',
            accountId: this.myName(),
            issuedByDevice: this.currentDeviceId(),
            issuedToDevice: String(targetDeviceId || '').trim(),
            vaultEpoch: Date.now(),
            allowedHistoryPolicy: '30_days',
            createdAt: new Date().toISOString(),
            conversationKeys: scopedKeys,
        };
    }

    applyVaultPlainPayload(payload) {
        if (!payload || typeof payload !== 'object' || payload.kind !== 'zali-account-vault-bootstrap') {
            throw new Error('Это не Zali vault package');
        }
        if (Number(payload.version || 0) !== 2 || Number(payload.keyEpoch || 0) !== 2) {
            throw new Error('Vault package создан старой схемой ключей');
        }
        const accountId = String(payload.accountId || '').trim();
        if (accountId && accountId !== this.myName()) {
            throw new Error(`Vault предназначен для аккаунта ${accountId}`);
        }
        const nextKeys = this.loadStoredConversationKeys();
        const incomingKeys = payload.conversationKeys && typeof payload.conversationKeys === 'object'
            ? payload.conversationKeys
            : {};
        for (const [rawScope, value] of Object.entries(incomingKeys)) {
            // A vault package written by an older device carries legacy-cased scopes.
            const scope = this.canonicalConversationScope(String(rawScope || ''));
            const current = String(nextKeys[scope] || '').trim();
            const next = String(value || '').trim();
            if (!next) continue;
            // Ключ канала выводится из scope и активным остаётся всегда он. Снимок
            // облака (в том числе старый, снятый до перехода) кладём только в
            // кандидаты: иначе он перебивал активный, refreshAfterKey тут же
            // возвращал выводимый обратно — и канал ходил по кругу, флипая ключ на
            // каждой синхронизации хранилища.
            if (this.isServerChannelScope(scope)) {
                this.addAltConversationKey(nextKeys, scope, next);
                continue;
            }
            if (current && current !== next) {
                // Облачный ключ замещает локальный, но локальный сохраняется как
                // кандидат расшифровки: если в облако попал не тот ключ (например,
                // временный с нового устройства), история, зашифрованная прежним,
                // не должна стать нечитаемой.
                this.addAltConversationKey(nextKeys, scope, current);
            }
            nextKeys[scope] = next;
        }
        this.saveStoredConversationKeys(nextKeys);
        const displayKey = String(Object.values(nextKeys)[0] || '').trim();
        this.updateCryptoKeyDisplay({ key: displayKey });
        this.refreshAfterKey();
        // The vault merge above is last-writer-wins on the active key (the previous
        // one is kept as a decryption candidate, so nothing becomes unreadable).
        // That is fine as an interim state, but the registry has the final say —
        // reconcile in the background so the active/sending key converges on the
        // canonical one instead of on whichever device synced most recently.
        void this.reconcileVaultScopes(
            Object.keys(incomingKeys).map(scope => this.canonicalConversationScope(scope))
        );
        return Object.keys(nextKeys).length;
    }

    // Align the active key of each freshly merged vault scope with the server
    // registry. Runs off the critical path; a failure just leaves the interim
    // (still decryptable) state in place until the next sync.
    async reconcileVaultScopes(scopes = []) {
        const list = (Array.isArray(scopes) ? scopes : [])
            .map(scope => String(scope || '').trim())
            // `server:` намеренно исключён: у каналов канонического ключа в реестре
            // нет, он выводится из scope (deriveServerChannelKey).
            .filter(scope => scope.startsWith('dm:'))
            .slice(0, 200);
        if (!list.length || !this.S.session?.token) return 0;
        const canonical = await this.fetchCanonicalKeyIds(list);
        let promoted = 0;
        for (const scope of list) {
            const wanted = String(canonical.get(scope) || '').trim();
            if (!wanted) continue;
            if (await this.promoteCanonicalConversationKey(scope, wanted, { reason: 'vault' })) promoted += 1;
        }
        if (promoted) this.trace(`reconcileVaultScopes promoted=${promoted}`);
        return promoted;
    }

    // Does the vault event we just read already contain every key this device holds?
    //
    // Compared entry by entry over the whole stored map, `alt:` candidates included:
    // those are exactly the historical keys a second device needs in order to read
    // anything written before the conversation converged, and they are the ones the
    // republish sweep deliberately never sends (see retryPublishConversationKeys), so
    // the vault is their only route between an account's own devices.
    //
    // Note that `payload` is read BEFORE applyVaultPlainPayload merges it, or the
    // comparison would be against a map that just absorbed it and always match.
    vaultPayloadCoversLocalKeys(payload) {
        const remote = payload?.conversationKeys && typeof payload.conversationKeys === 'object'
            ? payload.conversationKeys
            : {};
        const local = this.loadStoredConversationKeys();
        for (const [scope, value] of Object.entries(local)) {
            const key = String(value || '').trim();
            if (!key) continue;
            if (String(remote[scope] || '').trim() !== key) return false;
        }
        return true;
    }

    scheduleCloudVaultSync(delayMs = 300) {
        if (!this.S.session?.token || !this.S.auth?.vaultPassphrase || !this.isVaultCloudSyncEnabled()) return;
        if (this.cloudVaultSyncTimer) {
            clearTimeout(this.cloudVaultSyncTimer);
        }
        this.cloudVaultSyncTimer = window.setTimeout(() => {
            this.cloudVaultSyncTimer = 0;
            void this.syncCloudVaultPackage({ reason: 'scheduled' });
        }, Math.max(0, Number(delayMs) || 0));
    }

    /**
     * `force` — публиковать, даже если последние события на сервере не читаются этой
     * парольной фразой. Нужен смене пароля на ЭТОМ устройстве: прежние события
     * зашифрованы старым паролем, и без принудительной публикации vault остался бы
     * нечитаемым для любого нового входа.
     */
    // `daily` — проход при входе: не чаще раза в сутки на устройство. Хранилище держит
    // только старые случайные ключи (личные ключи теперь выводятся, ключи каналов — из
    // scope), новые в нём появляются лишь от старых клиентов, а каждый вход скачивал весь
    // пакет событий и расшифровывал его. Явные поводы (смена пароля, включение
    // синхронизации, ротация ключа аккаунта) идут без этого ограничения.
    async syncCloudVaultPackage({ passphrase = null, reason = 'auto', force = false, daily = false } = {}) {
        if (!this.S.session?.token) return false;
        if (!this.isVaultCloudSyncEnabled()) {
            this.trace(`syncCloudVaultPackage skipped reason=${reason} disabled=true`);
            return false;
        }
        const dailyKey = `zali_vault_daily_v1${this._userSuffix()}`;
        if (daily && !force) {
            const last = Number(localStorage.getItem(dailyKey) || 0);
            if (last && Date.now() - last < 24 * 60 * 60 * 1000) {
                this.trace(`syncCloudVaultPackage skipped reason=${reason} daily=true`);
                return false;
            }
        }
        const code = String(passphrase || this.S.auth?.vaultPassphrase || '').trim();
        if (!code) return false;
        if (this.cloudVaultSyncInFlight) return false;

        this.cloudVaultSyncInFlight = true;
        try {
            this.S.auth.vaultPassphrase = code;
            await this.ensureServerVaultReset({ reason: `syncCloudVaultPackage:${reason}` });

            let imported = false;
            let sawCompatibleServerEvents = false;
            let serverAlreadyHasEverything = false;
            let undecryptableServerEvents = false;
            try {
                const res = await this.apiFetch(this.apiRoutes.vault.events);
                if (res.ok) {
                    // Любой успешный проход считается суточным (см. `daily`).
                    try { localStorage.setItem(dailyKey, String(Date.now())); } catch (e) {}
                    const events = await res.json();
                    if (Array.isArray(events) && events.length > 0) {
                        // Scan backward for the newest event THIS passphrase can decrypt,
                        // instead of only ever looking at events[events.length-1]. The vault
                        // event stream is shared with one-time-code exports
                        // (approveDeviceAndExport/exportCurrentVaultPackage) that are never
                        // encrypted with the account passphrase — those used to permanently
                        // "poison" auto-sync the moment one landed after a real event, because
                        // the old code gave up for good the first time the single newest row
                        // failed to decrypt. Scanning a bounded window back makes this
                        // self-healing: any account already stuck on this recovers
                        // automatically once this ships, no server/data change needed.
                        const SCAN_WINDOW = 8;
                        const scanStart = Math.max(0, events.length - SCAN_WINDOW);
                        let matchIndex = -1;
                        let payload = null;
                        let anyDecryptAttempted = false;
                        for (let i = events.length - 1; i >= scanStart; i -= 1) {
                            const encrypted = String(events[i]?.encryptedVaultEvent || '').trim();
                            if (!encrypted) continue;
                            anyDecryptAttempted = true;
                            try {
                                payload = await this.decryptVaultPackage(encrypted, code);
                                matchIndex = i;
                                break;
                            } catch (e) {
                                this.trace(`syncCloudVaultPackage decrypt failed reason=${reason} index=${i} error=${e?.message || e}`);
                            }
                        }
                        if (payload) {
                            try {
                                // Measured against the key map as it stands BEFORE the merge:
                                // applyVaultPlainPayload folds this very payload into it, so
                                // asking afterwards would compare the server against a copy of
                                // itself for every scope it happened to carry.
                                const covers = this.vaultPayloadCoversLocalKeys(payload);
                                this.applyVaultPlainPayload(payload);
                                await this.saveCloudVaultSnapshot(payload, this.S.session?.token);
                                imported = true;
                                // Only skip republishing when the newest event itself was the
                                // match — an older match means newer, undecryptable rows
                                // (foreign-code exports) sit on top of it; falling through to
                                // publish below pushes "latest" back to something every device
                                // can read again instead of leaving it stuck behind them.
                                sawCompatibleServerEvents = matchIndex === events.length - 1;
                                // ...and only when that newest event actually carries everything
                                // this device holds. Position alone used to decide it, which
                                // froze the vault after its very first publish: from then on the
                                // newest event was always ours and always decryptable, so this
                                // returned before the publish below every single time, and no
                                // key created afterwards ever reached the cloud. A second device
                                // of the account then recovered the key set as it stood on day
                                // one and invented fresh keys for every conversation opened
                                // since. It only ever unstuck itself by accident, when a
                                // one-time-code export (approveDeviceAndExport) landed on top
                                // and pushed the match off the end of the stream.
                                serverAlreadyHasEverything = covers;
                                this.trace(`syncCloudVaultPackage imported reason=${reason} events=${events.length} matchIndex=${matchIndex} covers=${serverAlreadyHasEverything}`);
                            } catch (e) {
                                // Расшифровалось, но пакет старой схемы — публикация ниже
                                // выступает как upgrade до v2, это допустимо.
                                this.trace(`syncCloudVaultPackage import failed reason=${reason} error=${e?.message || e}`);
                            }
                        } else if (anyDecryptAttempted) {
                            undecryptableServerEvents = true;
                        }
                    }
                }
            } catch (e) {
                this.trace(`syncCloudVaultPackage fetch failed reason=${reason} error=${e?.message || e}`);
            }

            if (!this.isVaultCloudSyncEnabled()) {
                this.trace(`syncCloudVaultPackage aborted reason=${reason} disabled_after_fetch=true`);
                return imported;
            }

            if (sawCompatibleServerEvents && serverAlreadyHasEverything) {
                return imported;
            }

            if (undecryptableServerEvents && !force) {
                // Ни одно из последних SCAN_WINDOW событий не расшифровалось этой
                // passphrase — похоже на реальную смену пароля на другом устройстве, а
                // не на one-time-code экспорт. Публиковать поверх нельзя: локальные
                // ключи здесь могут быть свежесгенерированными временными.
                this.trace(`syncCloudVaultPackage publish skipped reason=${reason} undecryptable_server_events=true`);
                this.addLogEntry({ type: 'WARN', msg: 'Cloud vault: события на сервере не расшифровались текущей passphrase, публикация ключей пропущена', ts: new Date().toLocaleTimeString() });
                return false;
            }

            const payload = this.buildVaultPlainPayload('');
            const hasKeys = Object.keys(payload.conversationKeys || {}).length > 0;
            if (!hasKeys) {
                return imported;
            }

            const encryptedVaultEvent = await this.encryptVaultPackage(payload, code);
            const vaultRes = await this.apiFetch(this.apiRoutes.vault.events, {
                method: 'POST',
                body: JSON.stringify({
                    issuedToDeviceId: null,
                    vaultEpoch: payload.vaultEpoch,
                    encryptedVaultEvent,
                }),
            });
            if (!vaultRes.ok) {
                throw new Error(await vaultRes.text().catch(() => 'Не удалось сохранить cloud vault event'));
            }
            await this.saveCloudVaultSnapshot(payload, this.S.session?.token);
            this.trace(`syncCloudVaultPackage published reason=${reason} imported=${imported}`);
            return true;
        } catch (e) {
            this.trace(`syncCloudVaultPackage error reason=${reason} error=${e?.message || e}`);
            return false;
        } finally {
            this.cloudVaultSyncInFlight = false;
        }
    }
});

// Последний момент, когда конверт ключа v2 (без пост-квантовой защиты и подписи)
// ещё запечатывается и вскрывается. После него — только v3/v4: старые клиенты
// (до пост-квантовых ключей) ключей новых переписок не получают и просят обновиться.
// Сдвигать только вперёд и только до релиза, в котором окно задумано; после даты —
// удалить ветки v2 целиком (encryptConversationKeyEnvelope, decryptConversationKeyEnvelope).
ZaliInterface.LEGACY_ENVELOPE_V2_UNTIL_MS = Date.UTC(2027, 0, 15);
// Сколько живёт опорная точка времени сервера (serverNowMs).
ZaliInterface.SERVER_CLOCK_TTL_MS = 10 * 60 * 1000;
