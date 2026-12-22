// --- ZaliInterface: «Прочитано» на всех устройствах аккаунта. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Сервер — server/src/read_marks.rs
// (`/api/read-marks`, слияние по максимуму, событие `read_marks`).
//
// Локальная отметка «прочитано до» живёт в notifications.js (advanceReadMark). Здесь она
// ездит на сервер и обратно:
//  - любое продвижение отметки на этом устройстве уходит на сервер пачкой (дебаунс);
//  - при входе и каждом реконнекте отметки подтягиваются, а то, что у нас новее, уходит
//    на сервер (так же переезжают отметки, накопленные до появления синхронизации);
//  - событие `read_marks` приносит чужие продвижения сразу.
// Применённая чужая отметка гасит счётчик непрочитанного в этой переписке — тем же
// способом, каким его гасит открытие чата. Отметка только растёт, поэтому гонок
// «прочитал там — прочитал тут» нет: побеждает самая поздняя.
ZaliMixin(ZaliInterface, class {

    // Продвинули отметку здесь — запомнить для отправки. Зовёт advanceReadMark.
    queueReadMarkPush(key, value) {
        if (this._readMarksApplyingRemote) return;
        const k = String(key || '').trim();
        const v = Number(value) || 0;
        if (!k || v <= 0) return;
        this._readMarksPending = this._readMarksPending || {};
        if (v <= Number(this._readMarksPending[k] || 0)) return;
        this._readMarksPending[k] = v;
        if (this._readMarksPushTimer) return;
        this._readMarksPushTimer = setTimeout(() => {
            this._readMarksPushTimer = null;
            void this.flushReadMarks();
        }, 800);
    }

    async flushReadMarks() {
        if (!this.S?.session?.token) return;
        const pending = this._readMarksPending || {};
        const keys = Object.keys(pending);
        if (!keys.length) return;
        if (this._readMarksPushBusy) { this._readMarksPushAgain = true; return; }
        this._readMarksPushBusy = true;
        // Уходит пачка, а то, что появится за время запроса, ляжет в новый _readMarksPending.
        const batch = {};
        for (const k of keys.slice(0, 500)) batch[k] = pending[k];
        try {
            const res = await this.apiFetch('/api/read-marks', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ marks: batch }),
            });
            if (!res?.ok) throw new Error(`HTTP ${res?.status}`);
            for (const k of Object.keys(batch)) {
                if (this._readMarksPending[k] === batch[k]) delete this._readMarksPending[k];
            }
            // Сервер мог знать больше — поднимем свои до серверных.
            this.mergeRemoteReadMarks((await res.json())?.marks);
        } catch (e) {
            // Останется в очереди: уйдёт со следующей отметкой или при реконнекте.
            this.trace?.(`readMarks push failed: ${e?.message || e}`);
        } finally {
            this._readMarksPushBusy = false;
            if (this._readMarksPushAgain) {
                this._readMarksPushAgain = false;
                void this.flushReadMarks();
            }
        }
    }

    // Подтянуть отметки, применить чужие, отправить свои, которых на сервере нет или они старее.
    async pullReadMarks() {
        if (!this.S?.session?.token) return;
        if (this._readMarksPullBusy) { this._readMarksPullAgain = true; return; }
        this._readMarksPullBusy = true;
        try {
            const res = await this.apiFetch('/api/read-marks');
            if (!res?.ok) throw new Error(`HTTP ${res?.status}`);
            const remote = (await res.json())?.marks || {};
            this.mergeRemoteReadMarks(remote);
            const local = this.loadReadMarks();
            for (const [key, value] of Object.entries(local)) {
                if (Number(value) > Number(remote[key] || 0)) this.queueReadMarkPush(key, value);
            }
        } catch (e) {
            this.trace?.(`readMarks pull failed: ${e?.message || e}`);
        } finally {
            this._readMarksPullBusy = false;
            if (this._readMarksPullAgain) {
                this._readMarksPullAgain = false;
                void this.pullReadMarks();
            }
        }
    }

    // Применяет отметки с сервера/другого устройства. Эхо не отправляется обратно.
    mergeRemoteReadMarks(remote) {
        if (!remote || typeof remote !== 'object') return;
        const marks = this.loadReadMarks();
        const advanced = [];
        this._readMarksApplyingRemote = true;
        try {
            for (const [key, raw] of Object.entries(remote)) {
                const value = Number(raw) || 0;
                if (!key || value <= Number(marks[key] || 0)) continue;
                this.advanceReadMark(key, value);
                advanced.push(key);
            }
        } finally {
            this._readMarksApplyingRemote = false;
        }
        if (advanced.length) this.reconcileUnreadWithMarks(advanced);
    }

    // Счётчик — это «сколько чужих сообщений новее отметки». Считаем по тому, что есть в списке:
    // если новее ничего нет, переписка прочитана целиком; если есть — счётчик не больше их числа.
    reconcileUnreadWithMarks(keys) {
        const me = String(this.myName?.() || '').trim().toLowerCase();
        let changed = false;
        let serversChanged = false;
        for (const key of keys) {
            // Отметка ветки комментариев (`<сервер>:<канал>#<пост>`): счётчик — у канала целиком.
            const hash = key.indexOf('#');
            if (hash > 0) {
                const channelKey = key.slice(0, hash);
                if (Number(this.S.channelUnread?.[channelKey] || 0) > 0 && this.clearChannelUnread(channelKey)) {
                    changed = true;
                    serversChanged = true;
                }
                continue;
            }
            const mark = this.readMarkFor(key);
            const isDm = key.startsWith('dm:');
            const bucket = isDm ? this.S.unread : this.S.channelUnread;
            if (!bucket) continue;
            // Ключ счётчика у личек — собеседник в исходном регистре.
            let counterKey = key;
            if (isDm) {
                const low = key.slice(3);
                counterKey = Object.keys(this.S.unread || {}).find(name => name.toLowerCase() === low) || '';
            }
            const current = Number(bucket[counterKey] || 0);
            if (!counterKey || current <= 0) continue;
            const list = isDm ? this.S.chats?.[counterKey] : this.S.serverChats?.[key];
            let newer = 0;
            if (Array.isArray(list)) {
                for (let i = list.length - 1; i >= 0; i -= 1) {
                    const msg = list[i];
                    if (!msg) continue;
                    const at = this.messageTimestampValue(msg.timestamp);
                    if (at > 0 && at <= mark) break;
                    if (String(msg.sender || '').trim().toLowerCase() === me) continue;
                    newer += 1;
                }
            }
            const next = Math.min(current, newer);
            if (next === current) continue;
            bucket[counterKey] = next;
            changed = true;
            if (!isDm) serversChanged = true;
        }
        if (!changed) return;
        this.syncTaskbarBadge?.();
        this.renderContacts?.();
        if (serversChanged || this.S.navMode === 'servers') this.renderServerInterface?.();
    }

    // Из onGameActivityConnected: вход и каждый реконнект.
    readMarksOnConnected() {
        void this.pullReadMarks();
        void this.flushReadMarks();
    }

    handleReadMarksRealtime(payload) {
        this.mergeRemoteReadMarks(payload?.marks);
    }
});
