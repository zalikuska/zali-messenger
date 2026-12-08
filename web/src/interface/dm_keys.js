// --- ZaliInterface: выводимые ключи личных переписок. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Схема и причины —
// docs/DM_DERIVED_KEYS.md, сервер — server/src/dm_kem.rs.
//
// Ключ личной переписки больше не придумывается одной стороной и не доставляется
// конвертами: каждое устройство ВЫЧИСЛЯЕТ его из ключей аккаунтов. Отсюда нет ни
// реестра «кто первый», ни конвертов на устройства, ни облачного хранилища ключей
// переписок, ни свипов переотправки, ни перебора кандидатов при расшифровке.
//
// Ключей у переписки два — по направлению. Ключ A→B (им шифрует A):
//
//   ecdh = ECDH(закрытый A[vA], открытый B[vB])          — одинаков у A и B
//   m    = HKDF(сид ML-KEM A[vA], "zali-dm-kem-m-v1|A|vA|B|vB|SHA-256(ek B)")
//   ct, ss = ML-KEM-768.Encaps(ek B[vB], m)              — детерминированно
//   K    = HKDF(ss ‖ ecdh, соль = SHA-256(ct), "zali-dm-key-v1|A|vA|B|vB")
//
// Любое устройство A воспроизводит (ct, ss) из своего сида — хранить и
// синхронизировать у себя нечего. B получает ss декапсуляцией ct, а ct лежит на
// сервере (`PUT/GET /api/dm-kem`, одна строка на пару версий; запись
// идемпотентна). Направление своё у каждой стороны, поэтому никто никого не ждёт:
// A шифрует, как только знает открытый ключ B.
//
// ECDH даёт классическую стойкость, ML-KEM — постквантовую; без закрытого
// ECDH-ключа одной из сторон ключ не вычислить, так что подмена ct сервером
// приводит только к нерасшифровываемым сообщениям.
//
// Хранение: `zali_dm_keys_v1{user}` → { [scope]: { send: {key, sv, rv},
// keys: { "<отправитель>:<sv>:<rv>": ключ } } }. Это не реестр, а кэш вычисленного:
// стереть — и он вычислится заново. В карту ключей нативных оболочек он
// подмешивается в syncNativeConversationKeys (scope → ключ отправки, кандидаты —
// `alt:<scope>:!dk:…`, «!» сортируется раньше старых `alt:`-ключей).
//
// Старые случайные ключи переписок остаются только для чтения истории: они лежат
// в прежнем хранилище (`zali_conversation_keys_v2`) и пробуются после выводимых.
const DM_KEY_INFO = 'zali-dm-key-v1';
const DM_KEM_M_INFO = 'zali-dm-kem-m-v1';
// key_version сообщения: 3 — ключ выведен по этой схеме (2 — прежний случайный).
const DM_DERIVED_KEY_VERSION = 3;
// Входящие шифротексты собеседника перечитываются не чаще раза в это время на
// собеседника, если нет явного повода (пуш, сбой расшифровки).
const DM_INCOMING_REFRESH_MS = 60 * 1000;
// Флаг клиента в справочнике ключей (`PUT /api/account/capabilities`). Клиенты
// 0.2b100–0.2b106 уже публикуют ключ аккаунта, но выводимых ключей не знают: по
// одному ключу их не отличить, а выводимым ключом им писать бесполезно.
const DM_CAPABILITY = 'dm-derived-v1';
// Блокировки, при которых и вычисленный раньше ключ отправки не годится.
const DM_HARD_BLOCKS = new Set(['peer-legacy', 'peer-key-changed']);

ZaliMixin(ZaliInterface, class {

    static get DM_DERIVED_KEY_VERSION() { return DM_DERIVED_KEY_VERSION; }
    static get DM_CAPABILITY() { return DM_CAPABILITY; }

    isDmScope(scope) {
        return /^dm:[^:]+:[^:]+$/.test(String(scope || '').trim());
    }

    // ---- Хранилище вычисленных ключей ----------------------------------------------

    dmKeysStorageKey() {
        return `zali_dm_keys_v1${this._userSuffix()}`;
    }

    loadDmKeys() {
        try {
            const raw = localStorage.getItem(this.dmKeysStorageKey());
            if (this._dmKeysRaw === raw && this._dmKeys) return this._dmKeys;
            const parsed = raw ? JSON.parse(raw) : {};
            this._dmKeysRaw = raw;
            this._dmKeys = parsed && typeof parsed === 'object' ? parsed : {};
            return this._dmKeys;
        } catch (e) {
            return {};
        }
    }

    saveDmKeys(map) {
        try {
            const raw = JSON.stringify(map || {});
            localStorage.setItem(this.dmKeysStorageKey(), raw);
            this._dmKeysRaw = raw;
            this._dmKeys = map;
        } catch (e) {}
    }

    updateDmKeyEntry(scope, mutate) {
        const all = { ...this.loadDmKeys() };
        const entry = all[scope] && typeof all[scope] === 'object'
            ? { ...all[scope], keys: { ...(all[scope].keys || {}) } }
            : { keys: {} };
        const changed = mutate(entry);
        if (!changed) return false;
        all[scope] = entry;
        this.saveDmKeys(all);
        return true;
    }

    // Ключ отправки для личной переписки — только выведенный. Старый случайный
    // ключ сюда не попадает никогда: отправить им — значит снова завязаться на
    // конверты, от которых схема и уходит.
    derivedDmSendKey(scope) {
        const entry = this.loadDmKeys()[String(scope || '').trim()];
        // Свой ключ аккаунта сменился (ротация) — прежний ключ отправки уже не тот:
        // пусть его пересчитает resolveDerivedDmKey.
        const own = Number(this.loadAccountState?.()?.keyVersion) || 0;
        if (!entry?.send?.key || (own && Number(entry.send.sv) !== own)) return '';
        // Собеседник сменил ключ без цепочки подписей или откатился на клиент без
        // выводимых ключей — прежний ключ отправки тоже не годится, пока это не снято.
        const peer = this.peerFromConversationScope?.(scope);
        if (peer && DM_HARD_BLOCKS.has(this.dmKeyBlockFor(peer))) return '';
        return String(entry.send.key).trim();
    }

    // Ключи, которыми мог шифровать `sender` в этой переписке, новые версии первыми.
    derivedDmKeysFrom(scope, sender) {
        const entry = this.loadDmKeys()[String(scope || '').trim()];
        const who = String(sender || '').trim().toLowerCase();
        if (!entry?.keys || !who) return [];
        return Object.entries(entry.keys)
            .map(([label, key]) => {
                const [from, sv, rv] = label.split(':');
                return { from, sv: Number(sv) || 0, rv: Number(rv) || 0, key: String(key || '').trim() };
            })
            .filter(item => item.from === who && item.key)
            .sort((a, b) => (b.sv - a.sv) || (b.rv - a.rv))
            .map(item => item.key);
    }

    // Добавка к карте ключей нативных оболочек (syncNativeConversationKeys). Оболочки
    // для расшифровки берут ключ scope, затем его `alt:`-ключи по алфавиту, затем
    // хвост — выводимые идут первыми, и правок в нативном коде не нужно.
    dmNativeKeyOverlay(base) {
        const out = { ...(base || {}) };
        for (const [scope, entry] of Object.entries(this.loadDmKeys())) {
            const send = String(entry?.send?.key || '').trim();
            if (send) {
                const legacy = String(out[scope] || '').trim();
                if (legacy && legacy !== send) out[`alt:${scope}:${legacy}`] = legacy;
                out[scope] = send;
            }
            for (const [label, key] of Object.entries(entry?.keys || {})) {
                const value = String(key || '').trim();
                if (value) out[`alt:${scope}:!dk:${label}`] = value;
            }
        }
        return out;
    }

    // ---- Почему ключа нет: для шапки чата и отправки -------------------------------

    setDmKeyBlock(peer, reason) {
        const owner = String(peer || '').trim().toLowerCase();
        if (!owner) return;
        const prev = this.S.dmKeyBlock?.[owner] || '';
        if (prev === (reason || '')) return;
        const next = { ...(this.S.dmKeyBlock || {}) };
        if (reason) next[owner] = reason;
        else delete next[owner];
        this.S.dmKeyBlock = next;
        this.updateAccountKeyNotice?.();
    }

    dmKeyBlockFor(peer) {
        return this.S.dmKeyBlock?.[String(peer || '').trim().toLowerCase()] || '';
    }

    dmKeyBlockText(reason, peer = '') {
        switch (reason) {
            case 'peer-legacy':
                return 'Собеседнику нужно обновить приложение — до этого сообщения не отправляются';
            case 'peer-key-changed':
                return 'Ключ собеседника сменился — подтвердите его в профиле, чтобы писать дальше';
            case 'own-key-missing':
                return 'Ключи аккаунта не открыты на этом устройстве — откройте их в настройках';
            case 'network':
                return 'Не удалось получить ключ собеседника — проверьте соединение';
            default:
                return 'Ключ переписки недоступен';
        }
    }

    // ---- Криптография ------------------------------------------------------------

    async dmSha256(bytes) {
        return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    }

    async dmEcdhShared(material, peerEcdh) {
        if (!this._dmEcdhCache) this._dmEcdhCache = new Map();
        const id = `${material.ecdhPrivateJwk?.x}|${material.ecdhPrivateJwk?.y}|${peerEcdh?.x}|${peerEcdh?.y}`;
        const cached = this._dmEcdhCache.get(id);
        if (cached) return cached;
        const { key_ops: _ops, ...jwk } = material.ecdhPrivateJwk || {};
        const privateKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
        const publicKey = await crypto.subtle.importKey(
            'jwk', { kty: 'EC', crv: 'P-256', x: peerEcdh.x, y: peerEcdh.y, ext: true },
            { name: 'ECDH', namedCurve: 'P-256' }, false, []
        );
        const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
        this._dmEcdhCache.set(id, shared);
        return shared;
    }

    async dmDirectionKey({ sender, senderVersion, recipient, recipientVersion, kemShared, kemCiphertext, ecdhShared }) {
        const ikm = new Uint8Array(kemShared.length + ecdhShared.length);
        ikm.set(kemShared, 0);
        ikm.set(ecdhShared, kemShared.length);
        const salt = await this.dmSha256(kemCiphertext);
        const info = `${DM_KEY_INFO}|${sender}|${senderVersion}|${recipient}|${recipientVersion}`;
        return this.b64uFromBytes(await this.hkdfBytes(ikm, info, 32, salt));
    }

    // Направление «я → recipient»: детерминированная инкапсуляция из своего сида.
    async dmOutgoing(material, me, recipient, target) {
        const ekHash = await this.dmSha256(target.ek);
        const m = await this.hkdfBytes(
            this.bytesFromBase64(material.pqSeed),
            `${DM_KEM_M_INFO}|${me}|${material.version}|${recipient}|${target.version}|${this.b64uFromBytes(ekHash)}`,
            32
        );
        const { sharedKey, ciphertext } = ZaliMlKem768.encapsulate(target.ek, m);
        const ecdhShared = await this.dmEcdhShared(material, target.publicKey.ecdh);
        const key = await this.dmDirectionKey({
            sender: me, senderVersion: material.version, recipient, recipientVersion: target.version,
            kemShared: sharedKey, kemCiphertext: ciphertext, ecdhShared,
        });
        this.countStat?.('keys.dm_derive_out');
        return { key, ciphertext };
    }

    // Направление «sender → я»: декапсуляция шифротекста с сервера.
    async dmIncoming(material, me, sender, senderVersionInfo, ciphertextB64) {
        const kemCiphertext = this.bytesFromBase64(ciphertextB64);
        const kemShared = ZaliMlKem768.decapsulate(this.accountSecretKeyFor(material), kemCiphertext);
        const ecdhShared = await this.dmEcdhShared(material, senderVersionInfo.publicKey.ecdh);
        this.countStat?.('keys.dm_derive_in');
        return this.dmDirectionKey({
            sender, senderVersion: senderVersionInfo.version, recipient: me, recipientVersion: material.version,
            kemShared, kemCiphertext, ecdhShared,
        });
    }

    // ---- Публикация шифротекста ----------------------------------------------------

    dmKemPublishedStorageKey() {
        return `zali_dm_kem_published_v1${this._userSuffix()}`;
    }

    dmKemPublished(label) {
        try {
            if (!this._dmKemPublished) {
                const raw = localStorage.getItem(this.dmKemPublishedStorageKey());
                this._dmKemPublished = new Set(raw ? JSON.parse(raw) : []);
            }
        } catch (e) {
            this._dmKemPublished = new Set();
        }
        return this._dmKemPublished.has(label);
    }

    rememberDmKemPublished(label) {
        this.dmKemPublished(label);
        this._dmKemPublished.add(label);
        try {
            localStorage.setItem(this.dmKemPublishedStorageKey(), JSON.stringify(Array.from(this._dmKemPublished)));
        } catch (e) {}
    }

    async publishDmKem({ recipient, senderVersion, recipientVersion, ciphertext }) {
        const label = `${recipient}:${senderVersion}:${recipientVersion}`;
        if (this.dmKemPublished(label)) return true;
        if (!this._dmKemPublishInFlight) this._dmKemPublishInFlight = new Map();
        if (this._dmKemPublishInFlight.has(label)) return this._dmKemPublishInFlight.get(label);
        const run = (async () => {
            try {
                const res = await this.apiFetch(this.apiRoutes.account.dmKem, {
                    method: 'PUT',
                    body: JSON.stringify({
                        recipient,
                        senderVersion,
                        recipientVersion,
                        ciphertext: this.base64FromBytes(ciphertext),
                    }),
                });
                if (res.ok) {
                    this.rememberDmKemPublished(label);
                    return true;
                }
                this.trace(`publishDmKem failed recipient=${recipient} v${senderVersion}/v${recipientVersion} status=${res.status}`);
                if (res.status === 409) {
                    // Не та версия (ключ сменили только что) или чужие байты на этой паре
                    // версий — обновить ключи и не долбить сервер.
                    this.invalidateAccountKeysCache?.(recipient);
                    this.addLogEntry({ type: 'WARN', msg: `Ключи: сервер отверг шифротекст для ${recipient} (v${senderVersion}/v${recipientVersion})`, ts: new Date().toLocaleTimeString() });
                }
                return false;
            } catch (e) {
                this.trace(`publishDmKem error recipient=${recipient} error=${e?.message || e}`);
                return false;
            } finally {
                this._dmKemPublishInFlight.delete(label);
            }
        })();
        this._dmKemPublishInFlight.set(label, run);
        return run;
    }

    // Сообщить справочнику, что этот клиент умеет выводимые ключи. Раз за сессию на
    // аккаунт: собеседники сверяются с флагом, прежде чем писать выводимым ключом.
    // Сервер без маршрута (старый) отвечает 404 — молча, повтор в следующую сессию.
    async publishDmCapability() {
        const me = String(this.myName() || '').trim().toLowerCase();
        if (!me || !this.S.session?.token || this.S.session?.guest || !this.loadAccountState?.()) return false;
        if (this._dmCapabilityPublished === me) return true;
        if (this._dmCapabilityInFlight) return this._dmCapabilityInFlight;
        this._dmCapabilityInFlight = (async () => {
            try {
                const res = await this.apiFetch(this.apiRoutes.account.capabilities, {
                    method: 'PUT',
                    body: JSON.stringify({ capabilities: [DM_CAPABILITY] }),
                });
                if (res.ok) this._dmCapabilityPublished = me;
                else this.trace(`publishDmCapability status=${res.status}`);
                return res.ok;
            } catch (e) {
                this.trace(`publishDmCapability error=${e?.message || e}`);
                return false;
            } finally {
                this._dmCapabilityInFlight = null;
            }
        })();
        return this._dmCapabilityInFlight;
    }

    // ---- Разрешение ключа переписки ------------------------------------------------

    async resolveDerivedDmKey(peer, { reason = 'auto', fresh = false } = {}) {
        const scope = this.conversationScopeKey(peer);
        if (!this.isDmScope(scope)) return { key: '', error: 'scope' };
        if (!this._dmResolveInFlight) this._dmResolveInFlight = new Map();
        const flightKey = `${scope}|${fresh ? 1 : 0}`;
        if (this._dmResolveInFlight.has(flightKey)) return this._dmResolveInFlight.get(flightKey);
        const run = this._resolveDerivedDmKeyImpl(peer, scope, { reason, fresh })
            .finally(() => this._dmResolveInFlight.delete(flightKey));
        this._dmResolveInFlight.set(flightKey, run);
        return run;
    }

    async _resolveDerivedDmKeyImpl(peer, scope, { reason, fresh }) {
        const me = String(this.myName() || '').trim().toLowerCase();
        const other = String(peer || '').trim().toLowerCase();
        const state = this.loadAccountState?.();
        const material = this.currentAccountMaterial?.(state);
        if (!me || !other) return { key: '', error: 'scope' };
        if (!state || !material?.pqSeed || !material?.ecdhPrivateJwk) {
            this.setDmKeyBlock(other, 'own-key-missing');
            return { key: '', error: 'own-key-missing' };
        }
        let info;
        try {
            info = await this.accountKeysOf(other, { fresh });
        } catch (e) {
            // Нет сети, но ключ уже вычислялся — он верен, пока не сменились версии.
            const cached = this.derivedDmSendKey(scope);
            if (cached) return { key: cached, error: '' };
            this.setDmKeyBlock(other, 'network');
            return { key: '', error: 'network' };
        }
        void this.publishDmCapability();
        if (!info?.current || info.status === 'none') {
            this.setDmKeyBlock(other, 'peer-legacy');
            return { key: '', error: 'peer-legacy' };
        }
        if (info.status !== 'ok') {
            this.setDmKeyBlock(other, 'peer-key-changed');
            return { key: '', error: 'peer-key-changed' };
        }
        // Ключ аккаунта есть, а флага нет — клиент 0.2b100–0.2b106: сообщение,
        // зашифрованное выводимым ключом, он не откроет.
        if (!(info.capabilities || []).includes(DM_CAPABILITY)) {
            this.setDmKeyBlock(other, 'peer-legacy');
            return { key: '', error: 'peer-legacy' };
        }
        const target = info.current;
        const sv = Number(material.version);
        const rv = Number(target.version);
        const label = `${me}:${sv}:${rv}`;
        let entry = this.loadDmKeys()[scope];
        let key = entry?.send?.sv === sv && entry?.send?.rv === rv ? String(entry.send.key || '') : '';
        let ciphertext = null;
        if (!key || (other !== me && !this.dmKemPublished(`${other}:${sv}:${rv}`))) {
            const out = await this.dmOutgoing(material, me, other, target);
            key = out.key;
            ciphertext = out.ciphertext;
            this.updateDmKeyEntry(scope, (draft) => {
                if (draft.send?.key === key && draft.keys[label] === key) return false;
                draft.send = { key, sv, rv };
                draft.keys[label] = key;
                return true;
            });
            this.trace(`resolveDerivedDmKey reason=${reason} scope=${scope} derived=v${sv}/v${rv}`);
        }
        if (ciphertext && other !== me) {
            // Ждём: без шифротекста на сервере собеседник не прочтёт первое же
            // сообщение. Повтор — при следующем разрешении (флаг не ставится).
            await this.publishDmKem({ recipient: other, senderVersion: sv, recipientVersion: rv, ciphertext });
        }
        this.setDmKeyBlock(other, '');
        // Входящее направление — в фоне: для отправки оно не нужно.
        entry = this.loadDmKeys()[scope];
        if (!entry?.keys?.[`${other}:${rv}:${sv}`]) {
            void this.refreshIncomingDmKeys(other, { reason: `resolve:${reason}` });
        }
        this.syncNativeConversationKeys();
        return { key, error: '' };
    }

    // Входящие ключи от `peer` (все пары версий, шифротексты с сервера) и свои
    // прежние ключи отправки ему — для истории на новом устройстве. Возвращает,
    // сколько ключей добавилось.
    async refreshIncomingDmKeys(peer, { reason = 'auto', rows = null, force = false } = {}) {
        const me = String(this.myName() || '').trim().toLowerCase();
        const other = String(peer || '').trim().toLowerCase();
        const state = this.loadAccountState?.();
        if (!me || !other || !state || !this.S.session?.token) return 0;
        const scope = this.conversationScopeKey(other);
        if (!this.isDmScope(scope)) return 0;
        if (!this._dmIncomingAt) this._dmIncomingAt = new Map();
        const last = Number(this._dmIncomingAt.get(other) || 0);
        if (!rows && !force && last && Date.now() - last < DM_INCOMING_REFRESH_MS) return 0;
        this._dmIncomingAt.set(other, Date.now());
        let info;
        try {
            info = await this.accountKeysOf(other, { fresh: force });
        } catch (e) {
            return 0;
        }
        if (!info?.versions?.length) return 0;
        const trusted = (version) => other === me || this.accountKeyVersionTrusted(info, version);
        let list = rows;
        if (!list && other !== me) {
            try {
                const res = await this.apiFetch(this.apiRoutes.account.dmKemFrom(other));
                if (!res.ok) throw new Error(`status ${res.status}`);
                list = (await res.json())?.items || [];
            } catch (e) {
                this.trace(`refreshIncomingDmKeys fetch failed peer=${other} error=${e?.message || e}`);
                this._dmIncomingAt.delete(other);
                return 0;
            }
        }
        const existing = this.loadDmKeys()[scope]?.keys || {};
        const found = {};
        for (const row of Array.isArray(list) ? list : []) {
            const sv = Number(row?.senderVersion);
            const rv = Number(row?.recipientVersion);
            const label = `${other}:${sv}:${rv}`;
            if (existing[label] || found[label]) continue;
            if (String(row?.sender || other).toLowerCase() !== other) continue;
            const material = state.keys?.[rv];
            const senderInfo = info.versions.find(v => v.version === sv);
            if (!material || !senderInfo || !trusted(sv)) {
                if (!material && rv > Number(state.keyVersion)) {
                    void this.refreshOwnAccountState?.({ reason: 'dm-kem-newer-version', interactive: false });
                }
                continue;
            }
            try {
                found[label] = await this.dmIncoming(material, me, other, senderInfo, String(row.ciphertext || ''));
            } catch (e) {
                this.trace(`refreshIncomingDmKeys decaps failed peer=${other} v${sv}/v${rv} error=${e?.message || e}`);
            }
        }
        // Свои ключи отправки на все пары версий: старые сообщения этого устройства
        // (или другого своего) зашифрованы ими. Вычисляются локально, без сети.
        for (const material of Object.values(state.keys || {})) {
            if (!material?.pqSeed || !material?.ecdhPrivateJwk) continue;
            for (const target of info.versions) {
                if (!trusted(target.version)) continue;
                const label = `${me}:${material.version}:${target.version}`;
                if (existing[label] || found[label]) continue;
                try {
                    found[label] = (await this.dmOutgoing(material, me, other, target)).key;
                } catch (e) {}
            }
        }
        const added = Object.keys(found).length;
        if (!added) return 0;
        this.updateDmKeyEntry(scope, (draft) => {
            Object.assign(draft.keys, found);
            return true;
        });
        this.trace(`refreshIncomingDmKeys reason=${reason} peer=${other} added=${added}`);
        this.syncNativeConversationKeys();
        return added;
    }

    // ---- События -----------------------------------------------------------------

    // Собеседник опубликовал шифротекст направления «он → я» (dm_kem.rs). Ключ
    // выводится сразу — до того, как придёт само сообщение.
    async handleDmKemAvailable(payload) {
        const sender = String(payload?.sender || '').trim().toLowerCase();
        if (!sender) return;
        const added = await this.refreshIncomingDmKeys(sender, {
            reason: 'push',
            rows: [{
                sender,
                senderVersion: payload.senderVersion,
                recipientVersion: payload.recipientVersion,
                ciphertext: payload.ciphertext,
            }],
        });
        if (added) void this.refreshAfterKey?.({ skipEnvelopes: true });
    }

    // Собеседник (или мы сами на другом устройстве) выпустил новую версию ключа
    // аккаунта: пересчитать ключ отправки и подтянуть входящие.
    async handleAccountKeyChanged(payload) {
        const owner = String(payload?.owner || '').trim().toLowerCase();
        const me = String(this.myName() || '').trim().toLowerCase();
        if (!owner) return;
        this.invalidateAccountKeysCache?.(owner);
        if (owner === me) {
            await this.refreshOwnAccountState?.({ reason: 'account_key_changed', interactive: false });
        }
        const current = String(this.S.current || '').trim().toLowerCase();
        if (owner !== me && current === owner && this.S.navMode !== 'servers') {
            await this.resolveDerivedDmKey(owner, { reason: 'account_key_changed', fresh: true });
        }
        if (owner !== me) await this.refreshIncomingDmKeys(owner, { reason: 'account_key_changed', force: true });
    }

    // Сообщение личной переписки не открылось ни одним выводимым ключом — значит,
    // не хватает пары версий (собеседник сменил ключ, шифротекст пришёл позже).
    // Лесенка 30 с → 1 → 2 → 5 мин на собеседника; новых ключей нет — ждём дальше.
    async repairDmKeysForDecryptFailure(scope) {
        const peer = this.peerFromConversationScope?.(scope);
        if (!peer) return false;
        const owner = String(peer).toLowerCase();
        if (!this._dmRepairAt) this._dmRepairAt = new Map();
        if (!this._dmRepairCount) this._dmRepairCount = new Map();
        const ladder = [30000, 60000, 120000, 300000];
        const count = Number(this._dmRepairCount.get(owner) || 0);
        const last = Number(this._dmRepairAt.get(owner) || 0);
        if (last && Date.now() - last < ladder[Math.min(count, ladder.length - 1)]) return false;
        this._dmRepairAt.set(owner, Date.now());
        this._dmRepairCount.set(owner, count + 1);
        this.invalidateAccountKeysCache?.(owner);
        const added = await this.refreshIncomingDmKeys(owner, { reason: 'decrypt_failure', force: true });
        if (added) {
            this._dmRepairCount.delete(owner);
            void this.refreshAfterKey?.({ skipEnvelopes: true });
        }
        return added > 0;
    }
});
