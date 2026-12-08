// --- ZaliInterface: удаления, пропущенные устройством. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Сервер —
// `GET /api/conversations/deleted-messages` (server/src/hash_chain.rs, list_deleted_messages).
//
// Удаление на сервере жёсткое: строки и архива больше нет, и единственным сигналом
// был живой кадр `message_deleted`. Устройство, которое в этот момент было офлайн
// (сокет лежал, приложение закрыто, телефон спал), его пропускало и хранило сообщение
// в своём кэше вечно — сверка истории только добавляет и не узнаёт, что id исчез.
// Так история на двух устройствах одного аккаунта и расходилась.
//
// Лента — надгробия из журнала переписки (событие `delete`): только id, без текста.
// Курсор (`seq` журнала) хранится по аккаунту; первый вызов смотрит на 30 дней назад
// (по умолчанию сервера). Тянется на входе и на каждом переподключении — рядом с
// отметками прочитанного (onGameActivityConnected).
//
// Второе — память удалённого на эту загрузку страницы (`_tombstonedMessageIds`):
// страница истории, скачанная за миг до удаления, приходила позже кадра удаления и
// возвращала сообщение обратно, на этот раз навсегда. loadHistory/loadServerHistory/
// receiveMessage пропускают id из этой памяти.
ZaliMixin(ZaliInterface, class {

    deletedSyncStorageKey() {
        return `zali_deleted_sync_v1:${String(this.myName?.() || '').trim().toLowerCase()}`;
    }

    loadDeletedSyncCursor() {
        try {
            const raw = JSON.parse(localStorage.getItem(this.deletedSyncStorageKey()) || 'null');
            const cursor = Number(raw?.cursor);
            return Number.isFinite(cursor) && cursor >= 0 ? cursor : null;
        } catch (_) {
            return null;
        }
    }

    saveDeletedSyncCursor(cursor) {
        const value = Number(cursor);
        if (!Number.isFinite(value) || value < 0) return;
        try {
            localStorage.setItem(this.deletedSyncStorageKey(), JSON.stringify({ cursor: value }));
        } catch (_) { /* квота: в худшем случае следующий вход пройдёт ленту ещё раз */ }
    }

    rememberTombstone(messageId) {
        const id = String(messageId || '').trim();
        if (!id) return;
        if (!this._tombstonedMessageIds) this._tombstonedMessageIds = new Set();
        this._tombstonedMessageIds.add(id);
        // Память на сеанс, но не бездонная.
        if (this._tombstonedMessageIds.size > 5000) {
            const oldest = this._tombstonedMessageIds.values().next().value;
            this._tombstonedMessageIds.delete(oldest);
        }
    }

    isTombstonedMessage(messageId) {
        const id = String(messageId || '').trim();
        return !!id && !!this._tombstonedMessageIds?.has(id);
    }

    async syncDeletedMessages() {
        if (!this.S?.session?.token || this.S.session.guest) return;
        // Старый сервер без ленты — не спрашивать до перезагрузки страницы.
        if (this._deletedSyncUnsupported) return;
        if (this._deletedSyncBusy) { this._deletedSyncAgain = true; return; }
        this._deletedSyncBusy = true;
        const account = this.deletedSyncStorageKey();
        let removed = 0;
        try {
            let cursor = this.loadDeletedSyncCursor();
            for (let page = 0; page < 20; page += 1) {
                const query = cursor === null ? '' : `?after=${encodeURIComponent(cursor)}`;
                const res = await this.apiFetch(`/api/conversations/deleted-messages${query}`);
                if (res?.status === 404) { this._deletedSyncUnsupported = true; return; }
                if (!res?.ok) throw new Error(`HTTP ${res?.status}`);
                const data = await res.json();
                // Пока ждали ответ, вошли в другой аккаунт — его курсор не трогаем.
                if (this.deletedSyncStorageKey() !== account) return;
                for (const item of Array.isArray(data?.items) ? data.items : []) {
                    if (this.removeMessageFromState(item?.id)) removed += 1;
                }
                const next = Number(data?.cursor);
                if (Number.isFinite(next)) {
                    cursor = next;
                    this.saveDeletedSyncCursor(next);
                }
                if (data?.more !== true) break;
            }
        } catch (e) {
            this.trace?.(`deletedSync failed: ${e?.message || e}`);
        } finally {
            this._deletedSyncBusy = false;
            if (removed) this.trace?.(`deletedSync removed=${removed}`);
            if (removed) this.renderContacts?.();
            if (this._deletedSyncAgain) {
                this._deletedSyncAgain = false;
                void this.syncDeletedMessages();
            }
        }
    }

    // Из onGameActivityConnected: вход и каждый реконнект.
    deletedMessagesOnConnected() {
        void this.syncDeletedMessages();
    }
});
