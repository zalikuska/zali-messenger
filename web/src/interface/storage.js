// --- ZaliInterface: Ключи localStorage, кэш сообщений, персист контактов. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    _userSuffix() {
        const u = this.S.session?.username;
        return u ? `_${u}` : '';
    }

    activeServerStorageKey() {
        return `zali_active_server_v1${this._userSuffix()}`;
    }

    activeChannelStorageKey() {
        return `zali_active_channel_v1${this._userSuffix()}`;
    }

    currentContactStorageKey() {
        return `zali_current_contact_v1${this._userSuffix()}`;
    }

    contactsStorageKey() {
        return `zali_contacts_v1${this._userSuffix()}`;
    }

    serverChatsStorageKey() {
        return `zali_server_chats_v1${this._userSuffix()}`;
    }

    mutedChatsStorageKey() {
        return `zali_muted_chats_v1${this._userSuffix()}`;
    }

    pinnedChatsStorageKey() {
        return `zali_pinned_chats_v1${this._userSuffix()}`;
    }

    // Server-side reset boundary: the production database, uploads and assets were
    // wiped at this moment, so every locally cached account, message, attachment
    // reference and E2E key from before it is dangling. Bumping this string performs
    // exactly one purge per client; clients that already purged carry the same value
    // in `zali_local_reset_v1` and skip it forever after.
    //
    // 2026-09-05: production migrated from `zms` to `ms` with no data carried over
    // (old host lost/inaccessible) — a second, unrelated reset boundary, same purge.
    // 2026-11-25: production moved to `zm` (89.108.79.206) with an empty database —
    // local histories from the previous hosts are dangling. The unsent outbox is kept
    // (see applyLocalDataResetIfNeeded).
    localResetEpoch() {
        return '2026-11-25T23:00:00Z';
    }

    localResetMarkerKey() {
        return 'zali_local_reset_v1';
    }

    // Wipes every local trace of the pre-reset world: localStorage/sessionStorage,
    // the values the native shells inject at document-start (they come from native
    // storage, not from localStorage, so clearing localStorage alone would leave the
    // old crypto key and message cache live for this session), and the native copies
    // themselves via CLEAR_LOCAL_DATA. Network settings survive on purpose — a client
    // pointed at a non-default server must not silently jump back to the default.
    applyLocalDataResetIfNeeded() {
        const epoch = this.localResetEpoch();
        const marker = this.localResetMarkerKey();
        let stored = null;
        try {
            stored = localStorage.getItem(marker);
        } catch (e) {
            return false;
        }
        if (stored === epoch) return false;

        const preserved = new Map();
        const keepKeys = ['zali_network_config_v1'];
        for (const key of keepKeys) {
            try {
                const value = localStorage.getItem(key);
                if (value !== null) preserved.set(key, value);
            } catch (e) {}
        }
        for (const store of [localStorage, sessionStorage]) {
            try {
                const doomed = [];
                for (let i = 0; i < store.length; i += 1) {
                    const key = store.key(i);
                    // Неотправленные сообщения не удаляем: они остаются как были.
                    if (key && key.startsWith('zali_') && !key.startsWith('zali_pending_outbox_v1')) doomed.push(key);
                }
                doomed.forEach(key => { try { store.removeItem(key); } catch (e) {} });
            } catch (e) {}
        }
        for (const [key, value] of preserved) {
            try { localStorage.setItem(key, value); } catch (e) {}
        }
        try { localStorage.setItem(marker, epoch); } catch (e) {}

        // Постоянный кеш ассетов живёт в IndexedDB, а не в localStorage, и
        // цикл выше его не видит — а в нём лежат аватарки и вложения, снятые
        // с сервера, которого больше нет. Удаляется целиком, вместе со схемой.
        try { this.destroyAssetCacheDatabase(); } catch (e) {}
        // Байты вложений браузера живут в своей базе (attachment_store.js) — без неё
        // фото старого аккаунта пережили бы сброс.
        try { window.ZaliAttachmentStore?.destroy?.(); } catch (e) {}
        this.revokeBrowserAttachmentUrls();

        // Injected at document-start from native storage — already in memory by now.
        try { window.__ZALI_SAVED_KEY = ''; } catch (e) {}
        try { window.__ZALI_MESSAGE_CACHE = { chats: {}, serverChats: {} }; } catch (e) {}
        try { window.__ZALI_CONVERSATION_KEYS = {}; } catch (e) {}
        try { window.__ZALI_INJECTED_DEVICE_IDENTITY = null; } catch (e) {}
        try { window.__ZALI_SAVED_SESSION = null; } catch (e) {}
        try { window.__ZALI_ACTIVE_CONVERSATION_SCOPE = null; } catch (e) {}

        try {
            if (window.__ZALI_NATIVE?.available) {
                this.postNativeMessage({ type: NativeMessageTypes.CLEAR_LOCAL_DATA, payload: {} });
            }
        } catch (e) {}

        try {
            console.log('[ZALI] local data reset applied for epoch', epoch);
        } catch (e) {}
        return true;
    }

    messageCacheStorageKey() {
        return `zali_message_cache_v1${this._userSuffix()}`;
    }

    networkConfigStorageKey() {
        return 'zali_network_config_v1';
    }

    cryptoKeyStorageKey() {
        return `zali_crypto_key_v2${this._userSuffix()}`;
    }

    deviceIdentityStorageKey() {
        return `zali_device_identity_v1${this._userSuffix()}`;
    }

    authStorageKey() {
        return 'zali_session_v1';
    }

    lastAuthStorageKey() {
        return 'zali_last_session_v1';
    }

    recentAccountsStorageKey() {
        return 'zali_recent_accounts_v1';
    }

    pendingOutboxStorageKey() {
        return `zali_pending_outbox_v1${this._userSuffix()}`;
    }

    loadStoredMessageCache() {
        try {
            // Deliberately does NOT fall back to the old unsuffixed 'zali_message_cache_v1'
            // key: that was a one-time migration for the pre-per-account-storage era, but
            // left active it means every brand-new account's first load silently adopts
            // whatever chats a DIFFERENT previous account left behind on this browser —
            // "ghost" conversations with people this account never talked to. Same reasoning
            // applies to the crypto key / conversation keys / device identity loaders below.
            let raw = localStorage.getItem(this.messageCacheStorageKey());
            if (!raw) return this.loadInjectedMessageCache();
            const parsed = JSON.parse(raw);
            const chats = parsed && typeof parsed === 'object' && parsed.chats && typeof parsed.chats === 'object'
                ? parsed.chats
                : {};
            const serverChats = parsed && typeof parsed === 'object' && parsed.serverChats && typeof parsed.serverChats === 'object'
                ? parsed.serverChats
                : {};
            if (!Object.keys(chats).length && !Object.keys(serverChats).length) {
                return this.loadInjectedMessageCache();
            }
            return this.restoreStoredAttachmentBytes(this.restoreAttachmentPayloads({
                chats: Object.fromEntries(Object.entries(chats).filter(([, msgs]) => Array.isArray(msgs)).map(([peer, msgs]) => [peer, msgs.filter(msg => msg && typeof msg === 'object')])),
                serverChats: Object.fromEntries(Object.entries(serverChats).filter(([, msgs]) => Array.isArray(msgs)).map(([peer, msgs]) => [peer, msgs.filter(msg => msg && typeof msg === 'object')])),
            }));
        } catch (e) {
            return this.loadInjectedMessageCache();
        }
    }

    // localStorage wins over the native-injected cache, so once an archive stops
    // fitting the quota and the byte keys take over (see attachmentStorageKey), the winning copy is the one WITHOUT the
    // attachment bytes — that would silently turn every photo in history into a
    // name-only placeholder on the next native launch. The native cache file has
    // no quota and still holds the payloads: fold them back in, by message id.
    //
    // No-op in a plain browser tab (nothing is injected) and no-op when nothing
    // is missing, which is the normal case — the probe below stops at the first
    // attachment that already has its payload.
    restoreAttachmentPayloads(cache) {
        const needsPayload = (store) => Object.values(store || {}).some(msgs => (msgs || []).some(
            msg => (msg?.attachments || []).some(att => att && !att.dataUrl && !att.data_url),
        ));
        if (!needsPayload(cache.chats) && !needsPayload(cache.serverChats)) return cache;

        let injected;
        try {
            injected = this.loadInjectedMessageCache();
        } catch (e) {
            return cache;
        }
        const byId = new Map();
        for (const store of [injected.chats, injected.serverChats]) {
            for (const msgs of Object.values(store || {})) {
                for (const msg of msgs || []) {
                    const id = String(msg?.id || msg?.clientId || '').trim();
                    if (id && (msg.attachments || []).length) byId.set(id, msg.attachments);
                }
            }
        }
        if (!byId.size) return cache;

        let restored = 0;
        for (const store of [cache.chats, cache.serverChats]) {
            for (const msgs of Object.values(store || {})) {
                for (const msg of msgs || []) {
                    const attachments = msg?.attachments || [];
                    if (!attachments.length) continue;
                    const source = byId.get(String(msg.id || msg.clientId || '').trim());
                    if (!source) continue;
                    attachments.forEach((att, index) => {
                        if (!att || att.dataUrl || att.data_url) return;
                        const from = source[index];
                        // Position AND name must agree: a message edited on
                        // another device can carry a different attachment set
                        // under the same id.
                        if (!from || from.name !== att.name) return;
                        const payload = from.dataUrl || from.data_url || '';
                        if (payload) { att.dataUrl = payload; restored += 1; }
                    });
                }
            }
        }
        if (restored) this.trace(`restoreAttachmentPayloads restored=${restored}`);
        return cache;
    }

    loadInjectedMessageCache() {
        try {
            const raw = window.__ZALI_MESSAGE_CACHE;
            if (!raw) return { chats: {}, serverChats: {} };
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || typeof parsed !== 'object') return { chats: {}, serverChats: {} };
            const chats = parsed.chats && typeof parsed.chats === 'object' ? parsed.chats : {};
            const serverChats = parsed.serverChats && typeof parsed.serverChats === 'object' ? parsed.serverChats : {};
            return {
                chats: Object.fromEntries(Object.entries(chats).filter(([, msgs]) => Array.isArray(msgs)).map(([peer, msgs]) => [peer, msgs.filter(msg => msg && typeof msg === 'object')])),
                serverChats: Object.fromEntries(Object.entries(serverChats).filter(([, msgs]) => Array.isArray(msgs)).map(([peer, msgs]) => [peer, msgs.filter(msg => msg && typeof msg === 'object')])),
            };
        } catch (e) {
            return { chats: {}, serverChats: {} };
        }
    }

    // Debounced wrapper for saveStoredMessageCache(). Trailing-edge coalesce: bursts
    // collapse into one save ≤400ms after the first call.
    //
    // `touched` names the chats this call changed: [['chats', peer]] or
    // [['serverChats', 'serverId:channelId']]. Hot paths (send, receive, edit, delete,
    // retry) pass it, so the save rebuilds only those chats. A call without it marks
    // EVERYTHING dirty and the save is a full pass, as it always was — a path that does
    // not know which chat it touched can never leave a stale copy behind.
    scheduleSaveStoredMessageCache(delayMs = 400, touched) {
        this.markMessageCacheTouched(touched);
        if (this._messageCacheSaveTimer) return;
        this._messageCacheSaveTimer = setTimeout(() => {
            this._messageCacheSaveTimer = null;
            this.flushMessageCacheTouched();
        }, Math.max(0, Number(delayMs) || 0));
    }

    markMessageCacheTouched(touched) {
        if (!touched) {
            this._cacheTouchAll = true;
            return;
        }
        if (this._cacheTouchAll) return;
        if (!this._cacheTouched) this._cacheTouched = new Set();
        for (const [store, key] of touched) {
            this._cacheTouched.add(`${store}\u0001${String(key || '')}`);
        }
    }

    flushMessageCacheTouched() {
        const dirty = this._cacheTouchAll ? null : (this._cacheTouched || new Set());
        this._cacheTouchAll = false;
        this._cacheTouched = null;
        this.saveStoredMessageCache(dirty);
    }

    // Flush a pending debounced save immediately (page hide, logout, account switch) so
    // the last ≤400ms of messages are never lost to a teardown racing the timer. This is
    // always a FULL pass: teardown is rare, and it must not depend on the bookkeeping.
    flushPendingMessageCacheSave() {
        if (!this._messageCacheSaveTimer) return;
        clearTimeout(this._messageCacheSaveTimer);
        this._messageCacheSaveTimer = null;
        this._cacheTouchAll = false;
        this._cacheTouched = null;
        this.saveStoredMessageCache();
    }

    // The persisted shape of an attachment. Deliberately NOT the render shape:
    // normalizeAttachment() also returns `src`, a blob: URL that is dead the
    // moment the page reloads, and writing it to disk would both waste space and
    // leave a dangling reference in the cache.
    persistableAttachment(att) {
        return {
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            kind: att.kind,
            size: att.size,
            dataUrl: att.dataUrl,
            archivePath: att.archivePath,
        };
    }

    // True when the attachment payloads are safe to leave out of the localStorage
    // copy, because something else on this platform is keeping them.
    //
    //   macOS  — declares saveMessageCache, so the full payload goes to the
    //            native cache file (no quota) and loadStoredMessageCache() folds
    //            it back in.
    //   browser— the payload is a blob: URL that is already dead on the next page
    //            load, so persisting it never achieved anything; history is
    //            repaired by the network resync instead.
    //   Windows/iOS/Android — no native cache file, so localStorage is the only
    //            copy there is. Each attachment's bytes live under their own key
    //            (attachmentStorageKey), written once; the archive itself is text.
    messageCachePayloadsHeldElsewhere() {
        if (this.nativeSupports('saveMessageCache')) return true;
        return !this.hasNativeBridge();
    }

    // Байты вложения — отдельным ключом localStorage, а не внутри архива. Архив
    // переписывается целиком на каждое сохранение; байты неизменны и весят мегабайты,
    // поэтому раньше каждое новое сообщение синхронно переписывало все фото всех чатов.
    // Теперь ключ пишется один раз и удаляется, когда вложение пропало из истории.
    // Идентичность — тот же тройной ключ, что у cache.js: id#позиция#имя.
    attachmentBytesStoredApart() {
        return !this.messageCachePayloadsHeldElsewhere();
    }

    attachmentStorageKey(msg, att, index) {
        const id = String(msg?.id || msg?.clientId || '').trim();
        if (!id) return '';
        return `${this.attachmentStoragePrefix()}${id}#${index}#${String(att?.name || '')}`;
    }

    attachmentStoragePrefix() {
        return `zali_msg_att_v1${this._userSuffix()}:`;
    }

    // Ключи вложений этого аккаунта, которые уже лежат в localStorage. Имена, не
    // значения: перечисление дешёвое, чтение мегабайт — нет.
    attachmentStoredKeys() {
        if (this._attStored) return this._attStored;
        const prefix = this.attachmentStoragePrefix();
        this._attStored = new Set();
        try {
            for (let i = 0; i < localStorage.length; i += 1) {
                const key = localStorage.key(i);
                if (key && key.startsWith(prefix)) this._attStored.add(key);
            }
        } catch (e) { /* без хранилища нечего перечислять */ }
        return this._attStored;
    }

    // Записывает байты, если их ещё нет. Неудача запоминается: повтор того же
    // мегабайтного setItem на каждом сохранении — та самая «буря повторов», которую
    // уже закрывал прежний путь записи. До перезагрузки такой ключ не пробуем.
    storeAttachmentBytes(key, dataUrl) {
        const stored = this.attachmentStoredKeys();
        if (stored.has(key)) return true;
        if (!this._attFailedKeys) this._attFailedKeys = new Set();
        if (this._attFailedKeys.has(key)) return false;
        try {
            localStorage.setItem(key, dataUrl);
            stored.add(key);
            return true;
        } catch (e) {
            this._attFailedKeys.add(key);
            if (!this._attStoreWarned) {
                this._attStoreWarned = true;
                this.trace(`storeAttachmentBytes localStorage full reason=${e?.name || e?.message || e}`);
                this.warnStorageFallback('message_cache', 'Вложения не помещаются в локальный кеш — сохраняются только тексты сообщений.');
            }
            return false;
        }
    }

    dropStoredAttachment(key) {
        const stored = this._attStored;
        if (!stored || !stored.has(key)) return;
        try { localStorage.removeItem(key); } catch (e) { /* уже нет */ }
        stored.delete(key);
    }

    // Пересобранный чат: записать новые байты и убрать ключи вложений, которых в чате
    // больше нет. Ссылка — это идентичность вложения (id#позиция#имя), а НЕ наличие
    // байтов в памяти: повторная загрузка истории без байтов не должна стереть уже
    // сохранённые фото. Возвращает ключи, на которые ссылается чат.
    syncChatAttachmentBytes(sanitized, previousKeys) {
        const keys = new Set();
        if (this.attachmentBytesStoredApart()) {
            for (const msg of sanitized) {
                (msg.attachments || []).forEach((att, index) => {
                    const key = this.attachmentStorageKey(msg, att, index);
                    if (!key) return;
                    keys.add(key);
                    const payload = att?.dataUrl || att?.data_url || '';
                    if (payload && String(payload).startsWith('data:')) this.storeAttachmentBytes(key, payload);
                });
            }
        }
        for (const key of previousKeys || []) {
            if (!keys.has(key)) this.dropStoredAttachment(key);
        }
        return keys;
    }

    // Загрузка: байты из своих ключей — только там, где в архиве их нет (архив
    // теперь текстовый). Вызывается после чтения архива, до восстановления из нативного кеша.
    restoreStoredAttachmentBytes(cache) {
        if (!this.attachmentBytesStoredApart()) return cache;
        for (const store of [cache.chats, cache.serverChats]) {
            for (const msgs of Object.values(store || {})) {
                for (const msg of msgs || []) {
                    const attachments = msg?.attachments || [];
                    attachments.forEach((att, index) => {
                        if (!att || att.dataUrl || att.data_url) return;
                        const key = this.attachmentStorageKey(msg, att, index);
                        if (!key) return;
                        let raw = null;
                        try { raw = localStorage.getItem(key); } catch (e) { raw = null; }
                        if (raw && raw.startsWith('data:')) att.dataUrl = raw;
                    });
                }
            }
        }
        return cache;
    }

    // Браузер/PWA: байты вложений лежат в IndexedDB (ZaliAttachmentStore), а не в localStorage.
    // Загрузка кэша синхронна, IndexedDB — нет, поэтому после первой отрисовки строки без байтов
    // дозаполняются blob-ссылкой, и лента перерисовывается (сигнатура сообщения учитывает
    // наличие байтов). Пока читается — фото стоит серой карточкой, как и раньше.
    async restoreBrowserAttachmentBytes() {
        if (this.hasNativeBridge() || !window.ZaliAttachmentStore) return 0;
        const pending = [];
        for (const store of [this.S.chats, this.S.serverChats]) {
            for (const msgs of Object.values(store || {})) {
                for (const msg of msgs || []) {
                    (msg?.attachments || []).forEach((att, index) => {
                        if (!att || att.dataUrl || att.data_url) return;
                        const key = this.attachmentStorageKey(msg, att, index);
                        if (key) pending.push({ att, key });
                    });
                }
            }
        }
        if (!pending.length) return 0;
        // Пакетами по 24: сотни одновременных чтений IndexedDB на большой истории
        // занимали бы транзакции и память разом.
        const gen = this._browserAttachmentGen || 0;
        let restored = 0;
        for (let offset = 0; offset < pending.length; offset += 24) {
            await Promise.all(pending.slice(offset, offset + 24).map(async ({ att, key }) => {
                const blob = await window.ZaliAttachmentStore.get(key);
                if (!blob) return;
                // Выход случился, пока читали: ссылка уже никому не нужна.
                if ((this._browserAttachmentGen || 0) !== gen) return;
                // Вложение могло получить байты, пока мы ждали (история досыпалась).
                if (att.dataUrl) return;
                const url = URL.createObjectURL(blob);
                if (!this._browserAttachmentUrls) this._browserAttachmentUrls = new Set();
                this._browserAttachmentUrls.add(url);
                att.dataUrl = url;
                restored += 1;
            }));
        }
        if (restored) {
            this.trace(`restoreBrowserAttachmentBytes restored=${restored} of=${pending.length}`);
            this.scheduleRenderMessages();
        }
        return restored;
    }

    // Освобождает blob-ссылки, которые создал restoreBrowserAttachmentBytes. Вызывается
    // только при выходе и сбросе данных: во время обычной работы ссылки нужны ленте.
    // Вложения, чьи ссылки освобождены, теряют dataUrl — следующий вход восстановит их заново.
    revokeBrowserAttachmentUrls() {
        this._browserAttachmentGen = (this._browserAttachmentGen || 0) + 1;
        const urls = this._browserAttachmentUrls;
        if (!urls || !urls.size) return;
        for (const store of [this.S?.chats, this.S?.serverChats]) {
            for (const msgs of Object.values(store || {})) {
                for (const msg of msgs || []) {
                    for (const att of msg?.attachments || []) {
                        if (att && urls.has(att.dataUrl)) att.dataUrl = '';
                    }
                }
            }
        }
        for (const url of urls) {
            try { URL.revokeObjectURL(url); } catch (e) {}
        }
        urls.clear();
    }

    // Удаляет из IndexedDB байты вложений этого аккаунта, на которые не ссылается ни один
    // кешированный чат (удалённые сообщения прошлых сеансов). Чужие аккаунты не трогаем:
    // база общая, а ключи различаются суффиксом аккаунта.
    async dropOrphanBrowserAttachments(referenced) {
        const store = window.ZaliAttachmentStore;
        if (!store?.keys || !store?.delete) return 0;
        const prefix = this.attachmentStoragePrefix();
        let dropped = 0;
        for (const key of await store.keys()) {
            if (!key.startsWith(prefix) || referenced.has(key)) continue;
            // Только что записанные байты ещё могут не иметь сообщения с этим id в ленте.
            if (store.recentlyPut?.(key)) continue;
            // Пока читали ключи, сеанс мог смениться — префикс уже чужой.
            if (this.attachmentStoragePrefix() !== prefix) return dropped;
            if (await store.delete(key)) dropped += 1;
        }
        return dropped;
    }

    // Однократная чистка локальной истории, которой нет в текущем аккаунте на
    // сервере: записи serverChats для серверов, где аккаунт уже не состоит, и
    // старый общий ключ zali_message_cache_v1 из эпохи до разделения по аккаунтам.
    // Вызывать ТОЛЬКО после успешной загрузки списка серверов: при сетевой ошибке
    // список пуст, и чистка стёрла бы всю историю серверов.
    purgeForeignServerHistory() {
        const flagKey = `zali_foreign_history_purged_v1${this._userSuffix()}`;
        try {
            if (localStorage.getItem(flagKey)) return 0;
        } catch (e) {
            return 0;
        }
        const allowed = new Set((this.S.servers || []).map(server => String(server.id)));
        let removed = 0;
        for (const key of Object.keys(this.S.serverChats || {})) {
            const serverId = key.split(':')[0];
            if (!allowed.has(serverId)) {
                delete this.S.serverChats[key];
                removed += 1;
            }
        }
        try {
            localStorage.removeItem('zali_message_cache_v1');
        } catch (e) { /* без хранилища нечего чистить */ }
        if (removed) this.saveStoredMessageCache();
        try {
            localStorage.setItem(flagKey, '1');
        } catch (e) { /* без флага чистка повторится — это безопасно */ }
        return removed;
    }

    // Writes the message cache. `dirty` is the Set of chats the caller changed (see
    // scheduleSaveStoredMessageCache); null means a full pass over every chat.
    //
    // Before this was per chat, every save rebuilt, copied and serialised the WHOLE
    // archive of every conversation — the cost grew with total history, not with what
    // changed, and on macOS the whole object (attachment base64 included) crossed the
    // bridge on every save. Now each chat keeps a memo entry:
    //   { msgs, sanitized, frag, fragFull }
    //     msgs      — the array it was built from (a replaced array rebuilds itself);
    //     sanitized — the persisted shape, attachments with payloads;
    //     frag      — its JSON with the payloads stripped: the change detector and the
    //                 localStorage copy on platforms that keep payloads elsewhere;
    //     fragFull  — its JSON with the payloads, built lazily when something needs it.
    // Only dirty or new chats are rebuilt; the documents are assembled from the fragments.
    //
    // The change detector stays the PAYLOAD-FREE serialisation: attachment bytes are
    // immutable once received, and a message whose attachments change is a different
    // message with different ids and sizes, which the stripped string does contain.
    saveStoredMessageCache(dirty = null) {
        const storageKey = this.messageCacheStorageKey();
        if (!this._cacheMemo || this._cacheMemo.key !== storageKey) {
            // First save, or the account changed: nothing in memory is trustworthy for
            // the new key, so this one is a full pass.
            this._cacheMemo = { key: storageKey, chats: new Map(), serverChats: new Map() };
            this._attStored = null;
            this._attFailedKeys = null;
            dirty = null;
        }
        const memo = this._cacheMemo;
        const full = !dirty;
        const sources = { chats: this.S.chats || {}, serverChats: this.S.serverChats || {} };
        let changed = full;

        for (const store of ['chats', 'serverChats']) {
            const entries = memo[store];
            const live = new Set();
            for (const [key, msgs] of Object.entries(sources[store])) {
                live.add(key);
                const hit = entries.get(key);
                if (!full && hit && hit.msgs === msgs && !dirty.has(`${store}\u0001${key}`)) continue;
                const sanitized = Array.isArray(msgs) ? msgs.map(msg => ({
                    ...msg,
                    attachments: this.normalizeAttachments(msg.attachments).map(att => this.persistableAttachment(att)),
                })) : [];
                // Вложения уезжают в постоянный кеш (interface/cache.js), а не в
                // localStorage (см. attachmentStorageKey). Проверка «уже лежит»
                // идёт по индексу сводок в памяти; здесь — только пересобранные чаты.
                for (const msg of sanitized) this.cacheStoreMessageAttachments(msg);
                const attKeys = this.syncChatAttachmentBytes(sanitized, hit ? hit.attKeys : null);
                entries.set(key, {
                    msgs,
                    sanitized,
                    frag: JSON.stringify(this.stripChatPayloads(sanitized)),
                    fragFull: null,
                    attKeys,
                });
                changed = true;
            }
            for (const key of [...entries.keys()]) {
                if (!live.has(key)) {
                    for (const attKey of entries.get(key).attKeys) this.dropStoredAttachment(attKey);
                    entries.delete(key);
                    changed = true;
                }
            }
        }
        // Полный проход знает все чаты, поэтому может честно убрать ключи вложений,
        // на которые больше никто не ссылается (удалённые сообщения прошлых сеансов).
        // Пустой набор чатов не трогаем: тогда архив мог просто не загрузиться.
        if (full && this.attachmentBytesStoredApart() && memo.chats.size + memo.serverChats.size > 0) {
            const referenced = new Set();
            for (const store of ['chats', 'serverChats']) {
                for (const entry of memo[store].values()) for (const attKey of entry.attKeys) referenced.add(attKey);
            }
            for (const attKey of [...this.attachmentStoredKeys()]) {
                if (!referenced.has(attKey)) this.dropStoredAttachment(attKey);
            }
        }
        // Браузер/PWA: байты лежат в IndexedDB, и блок выше их не видит. Ссылки берём из
        // тех же сообщений, что восстанавливает restoreBrowserAttachmentBytes (entry.msgs).
        if (full && !this.hasNativeBridge() && window.ZaliAttachmentStore && memo.chats.size + memo.serverChats.size > 0) {
            const referencedIdb = new Set();
            for (const store of ['chats', 'serverChats']) {
                for (const entry of memo[store].values()) {
                    (Array.isArray(entry.msgs) ? entry.msgs : []).forEach(msg => (msg?.attachments || []).forEach((att, index) => {
                        const key = this.attachmentStorageKey(msg, att, index);
                        if (key) referencedIdb.add(key);
                    }));
                }
            }
            void this.dropOrphanBrowserAttachments(referencedIdb);
        }
        // Nothing rebuilt and nothing removed: the stored copy and the injected object
        // are both still right.
        if (!changed) return;

        const compose = (store, pick) => `{${Object.keys(sources[store])
            .map(key => `${JSON.stringify(key)}:${pick(this._cacheMemo[store].get(key))}`)
            .join(',')}}`;
        const lite = `{"chats":${compose('chats', e => e.frag)},"serverChats":${compose('serverChats', e => e.frag)}}`;
        const fullOf = (e) => {
            if (e.fragFull === null) e.fragFull = JSON.stringify(e.sanitized);
            return e.fragFull;
        };
        let fullJson = null;
        const getFullJson = () => {
            if (fullJson === null) {
                fullJson = `{"chats":${compose('chats', fullOf)},"serverChats":${compose('serverChats', fullOf)}}`;
            }
            return fullJson;
        };

        // The object, not a string: loadInjectedMessageCache() accepts either, and the
        // object is assembled from the memo in O(chats), not O(messages).
        this.saveInjectedMessageCache({
            chats: Object.fromEntries([...memo.chats].map(([key, e]) => [key, e.sanitized])),
            serverChats: Object.fromEntries([...memo.serverChats].map(([key, e]) => [key, e.sanitized])),
        });
        const unchanged = this._lastSavedMessageCacheJson === lite
            && this._lastSavedMessageCacheKey === storageKey;
        if (unchanged) return;

        this.writeMessageCacheToStorage(storageKey, lite);
        if (this.nativeSupports('saveMessageCache')) {
            // A string, not the object: the bridge copies one string instead of walking
            // the whole archive graph on the main thread (see WebView.swift).
            this.postNativeMessage({
                type: NativeMessageTypes.SAVE_MESSAGE_CACHE,
                cache: getFullJson(),
            });
        }
    }

    // The payload-free copy of one chat's sanitized messages.
    stripChatPayloads(messages) {
        return messages.map(msg => (
            (msg.attachments || []).length
                ? { ...msg, attachments: msg.attachments.map(att => ({ ...att, dataUrl: '' })) }
                : msg
        ));
    }

    // Writes the archive's text. Attachment bytes never go in here: on platforms that
    // keep them in localStorage they live under their own keys (attachmentStorageKey),
    // and macOS keeps them in its native cache file. So the write stays proportional to
    // the text of the conversations, not to the photos in them.
    //
    // A failed write is recorded against the JSON it failed on, so an unchanged store is
    // not retried — a genuinely new message produces different JSON and is always tried.
    writeMessageCacheToStorage(storageKey, liteJson) {
        try {
            localStorage.setItem(storageKey, liteJson);
        } catch (e) {
            this.trace(`saveStoredMessageCache localStorage failed reason=${e?.name || e?.message || e}`);
        }
        this._lastSavedMessageCacheJson = liteJson;
        this._lastSavedMessageCacheKey = storageKey;
    }

    // Stored as the object it already is. loadInjectedMessageCache() accepts
    // either shape, and stringifying here meant a second full serialisation of
    // every attachment in the archive on every save, purely to hand the result
    // back to a JSON.parse() later in the same page.
    saveInjectedMessageCache(value) {
        try {
            window.__ZALI_MESSAGE_CACHE = value || { chats: {}, serverChats: {} };
        } catch (e) {}
    }

    normalizeDmChatStore() {
        const me = String(this.myName() || '').trim();
        if (!me) return false;

        const normalized = {};
        let changed = false;

        const pushMessage = (peer, msg, originalKey) => {
            const nextPeer = String(peer || '').trim();
            if (!nextPeer) return;
            if (!normalized[nextPeer]) normalized[nextPeer] = [];
            normalized[nextPeer].push(msg);
            if (String(originalKey || '').trim() !== nextPeer) {
                changed = true;
            }
        };

        Object.entries(this.S.chats || {}).forEach(([key, msgs]) => {
            if (!Array.isArray(msgs)) return;
            msgs.forEach(msg => {
                if (!msg || typeof msg !== 'object') return;
                const sender = String(msg.sender || '').trim();
                const receiver = String(msg.receiver || '').trim();
                const canonicalPeer = sender === me
                    ? receiver
                    : (receiver === me ? sender : '');

                if (canonicalPeer) {
                    pushMessage(canonicalPeer, msg, key);
                } else {
                    pushMessage(String(key || '').trim(), msg, key);
                }
            });
        });

        Object.keys(normalized).forEach(peer => {
            normalized[peer].sort((a, b) => this.compareMessagesByTime(a, b));
        });

        // Порядок ключей и сообщений сравнивается по ссылкам, а не через
        // JSON.stringify() обоих хранилищ: normalized собран из тех же объектов
        // сообщений, так что одинаковые ссылки в одинаковом порядке — ровно
        // «ничего не сдвинулось». Две полные сериализации истории стоили ~12 мс
        // на 22 тыс. сообщений при каждом входе и каждой синхронизации истории.
        if (!this.sameChatStoreLayout(this.S.chats || {}, normalized)) {
            this.S.chats = normalized;
            this.saveStoredMessageCache();
            this.trace(`normalizeDmChatStore changed peers=${Object.keys(normalized).length}`);
            return true;
        }

        this.S.chats = normalized;
        return changed;
    }

    sameChatStoreLayout(before, after) {
        const beforeKeys = Object.keys(before);
        const afterKeys = Object.keys(after);
        if (beforeKeys.length !== afterKeys.length) return false;
        for (let i = 0; i < beforeKeys.length; i += 1) {
            const key = beforeKeys[i];
            if (key !== afterKeys[i]) return false;
            const a = before[key];
            const b = after[key];
            if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
            for (let j = 0; j < a.length; j += 1) {
                if (a[j] !== b[j]) return false;
            }
        }
        return true;
    }

    loadStoredCurrentContact() {
        try {
            const raw = localStorage.getItem(this.currentContactStorageKey());
            const value = String(raw || '').trim();
            return value || null;
        } catch (e) {
            return null;
        }
    }

    saveStoredCurrentContact(name) {
        try {
            const value = String(name || '').trim();
            if (value) {
                localStorage.setItem(this.currentContactStorageKey(), value);
            } else {
                localStorage.removeItem(this.currentContactStorageKey());
            }
        } catch (e) {}
    }

    loadStoredContacts() {
        try {
            const raw = localStorage.getItem(this.contactsStorageKey());
            const parsed = raw ? JSON.parse(raw) : [];
            return Array.isArray(parsed)
                ? parsed.map(item => String(item || '').trim()).filter(Boolean)
                : [];
        } catch (e) {
            return [];
        }
    }

    saveStoredContacts(contacts) {
        try {
            const list = Array.isArray(contacts)
                ? contacts.map(item => String(item || '').trim()).filter(Boolean)
                : [];
            localStorage.setItem(this.contactsStorageKey(), JSON.stringify(list));
        } catch (e) {}
    }

    localConversationContacts() {
        const me = String(this.myName() || '').trim();
        const names = new Set();
        const add = (name) => {
            const value = String(name || '').trim();
            if (value && value !== me) names.add(value);
        };
        Object.entries(this.S.chats || {}).forEach(([peer, msgs]) => {
            if (Array.isArray(msgs) && msgs.length > 0) add(peer);
        });
        add(this.S.current);
        add(this.loadStoredCurrentContact());
        return Array.from(names);
    }

    loadStoredCryptoKey() {
        try {
            const scope = String(this.activeConversationScope || window.__ZALI_ACTIVE_CONVERSATION_SCOPE || '').trim();
            if (scope) {
                const scoped = this.getStoredConversationKey(scope);
                if (scoped) return scoped;
            }
            // No fallback to the legacy unsuffixed 'zali_crypto_key_v2' key — see the
            // comment in loadStoredMessageCache() for why: it would hand a brand-new
            // account a previous, unrelated account's leftover E2E key.
            let stored = (sessionStorage.getItem(this.cryptoKeyStorageKey()) || localStorage.getItem(this.cryptoKeyStorageKey()) || '').trim();
            this.trace(`loadStoredCryptoKey stored=${!!stored}`);
            if (stored) {
                try {
                    sessionStorage.setItem(this.cryptoKeyStorageKey(), stored);
                    localStorage.removeItem(this.cryptoKeyStorageKey());
                } catch (e) {}
                return stored;
            }
            return '';
        } catch (e) {
            this.trace('loadStoredCryptoKey error fallback empty');
            return '';
        }
    }
});
