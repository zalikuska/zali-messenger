// --- ZaliInterface: событие хаба без обновления приложения. ---
// Часть класса ZaliInterface (см. web/src/interface.js, порядок — web/src/manifest.json).
//
// Сервер объявляет пакет (GET /api/hub → event.pack): обычный `.zali` аддона с
// официальной подписью, внутри — интерфейс, звуки и код. Приложение само
// скачивает его, проверяет, ставит без вопросов и открывает с плитки события;
// событие сняли или оно кончилось — удаляет. Сеть участников (`zali.event`) —
// server/src/event_live.rs. Выложить — scripts/hub_tiles.py publish-pack.

/**
 * Что выдаётся без диалога установки: ничего повышенного, без микрофона, файлов
 * и облака. Тот же список — EVENT_PERMISSIONS в server/src/addon_store.rs.
 */
const ZALI_HUB_PACK_PERMISSIONS = ['cache', 'notifications', 'clipboard', 'network', 'coins', 'event'];
const ZALI_HUB_PACK_MAX_BYTES = 12 * 1024 * 1024;
/** Участник считается в событии минуту — напоминаем о себе чаще. */
const ZALI_HUB_EVENT_BEAT_MS = 25000;

ZaliMixin(ZaliInterface, class {

    /** Объявленный пакет идущего или предстоящего события. */
    hubPackAnnounced() {
        const event = this.hubRemote().event;
        return event?.pack && Date.parse(event.until) > Date.now() ? event.pack : null;
    }

    /**
     * Можно ли поставить файл молча. Бросает с причиной: этим же ключом
     * подписываются релизы, поэтому совпасть должно всё.
     */
    hubPackGate(info, pack) {
        const manifest = info?.manifest;
        const signature = info?.signature || {};
        if (signature.state !== 'official') throw new Error('нет официальной подписи');
        if (signature.digest !== pack.digest) throw new Error('это не тот файл, что объявлен в событии');
        if (manifest.id !== pack.id || manifest.version !== pack.version) throw new Error('id или версия не совпадают с событием');
        const extra = manifest.permissions.filter(permission => !ZALI_HUB_PACK_PERMISSIONS.includes(permission));
        if (extra.length) throw new Error(`событию нельзя просить: ${extra.join(', ')}`);
    }

    hubPackStatusText(event) {
        if (Date.parse(event.from || '') > Date.now()) return '';
        const state = this._hubPack?.digest === event.pack.digest ? this._hubPack.status : '';
        if (state === 'loading') return 'Загружается…';
        if (state === 'failed') return 'Не загрузилось — нажмите ещё раз';
        return state === 'ready' ? 'Идёт сейчас — открыть' : '';
    }

    setHubPackState(digest, status, error = '') {
        this._hubPack = digest ? { digest, status, error } : null;
        if (this.isHubViewActive()) this.renderHub();
    }

    /** Привести установленное в соответствие с объявленным. Вызовы идут по очереди. */
    syncHubPack() {
        this._hubPackQueue = (this._hubPackQueue || Promise.resolve())
            .then(() => this.syncHubPackNow())
            .catch(error => this.trace(`syncHubPack error=${error?.message || error}`));
        return this._hubPackQueue;
    }

    async syncHubPackNow() {
        if (!this.S.session?.token || !this.addonsAvailable?.() || !this.addonsSandboxAvailable()) return;
        const pack = this.hubPackAnnounced();
        const installed = await this.addonStoreList();
        // Снятое удаляем только по свежему ответу этого сервера: без сети и по
        // старому кэшу ничего не стираем.
        if (this._hubRemoteFresh === this.apiUrl('/api/hub')) {
            const stale = installed.filter(meta => meta?.eventPack && meta.eventPack !== pack?.digest);
            for (const meta of stale) {
                this.stopAddon(meta.id);
                await this.addonStoreRemove(meta.id);
                this.trace(`hub pack removed id=${meta.id}`);
            }
            if (stale.length) await this.refreshAddonsList();
        }
        this.scheduleHubPackExpiry();
        if (!pack) {
            this.setHubPackState('', '');
            return;
        }
        const current = installed.find(meta => meta?.id === pack.id);
        if (current?.eventPack === pack.digest) {
            if (!(this._addonsList || []).some(meta => meta.id === pack.id)) await this.refreshAddonsList();
            this.setHubPackState(pack.digest, 'ready');
            return;
        }
        try {
            // Поставленный человеком аддон с таким же id не перетираем.
            if (current && !current.eventPack) throw new Error(`аддон «${pack.id}» уже установлен вручную — удалите его`);
            this.setHubPackState(pack.digest, 'loading');
            const res = await this.apiFetch(this.apiRoutes.hub.pack(pack.digest));
            if (!res.ok) throw new Error(`сервер ответил ${res.status}`);
            const bytes = this.addonBase64ToBytes(String((await res.json()).fileBase64 || ''));
            if (!bytes.length || bytes.length > ZALI_HUB_PACK_MAX_BYTES) throw new Error('неверный размер пакета');
            const info = await this.addonInspect(bytes);
            this.hubPackGate(info, pack);
            const missing = info.manifest.permissions.find(p => !this.addonPermissionSupported(p, info.manifest));
            if (missing) throw new Error(`здесь нет разрешения «${missing}»`);
            if (this.addonInstances().has(pack.id)) {
                this.stopAddon(pack.id);
                this.showToast({ title: this.hubRemote().event.title, text: 'Событие обновилось — откройте его снова.' });
            }
            const meta = await this.addonInstallMeta(info);
            meta.eventPack = pack.digest;
            await this.addonStorePut(meta, info.bytes);
            // Монетам нужен id в реестре — как после обычной установки официального аддона.
            if (info.manifest.permissions.includes('coins')) void this.addonRegisterOfficial?.(pack.id);
            await this.refreshAddonsList();
            this.setHubPackState(pack.digest, 'ready');
            this.trace(`hub pack ready id=${pack.id} version=${pack.version} size=${bytes.length}`);
        } catch (error) {
            this.setHubPackState(pack.digest, 'failed', error?.message || String(error));
            this.addLogEntry?.({ type: 'WARN', msg: `Событие не загрузилось: ${error?.message || error}`, ts: new Date().toLocaleTimeString() });
        }
    }

    /** В час окончания перечитать настройку: сервер её уже не отдаст, пакет удалится. */
    scheduleHubPackExpiry() {
        clearTimeout(this._hubPackExpiry);
        const until = Date.parse(this.hubRemote().event?.until || '');
        const left = until - Date.now();
        if (!(left > 0)) return;
        this._hubPackExpiry = setTimeout(() => this.hubEventOnConnected(), Math.min(left + 1000, 2147000000));
    }

    /** Нажали плитку события. */
    async openHubEvent() {
        const event = this.hubRemote().event;
        const pack = this.hubPackAnnounced();
        if (!pack) return;
        const say = (text) => this.showToast({ title: event.title, text });
        if (!this.S.session?.token) return say('Войдите в аккаунт, чтобы участвовать.');
        if (Date.parse(event.from || '') > Date.now()) return say(`Начнётся ${this.hubWhenText(event.from)}.`);
        if (!this.addonsAvailable() || !this.addonsSandboxAvailable()) return say('В этой версии приложения событие не открыть.');
        await this.syncHubPack();
        if (this._hubPack?.status !== 'ready') return say(`Не удалось загрузить: ${this._hubPack?.error || 'нет связи с сервером'}`);
        await this.openAddonFromHub(pack.id);
        return undefined;
    }

    /** Вход и каждое переподключение: настройка и пакет подтягиваются заранее. */
    hubEventOnConnected() {
        void this.loadHubRemote({ force: true }).then(() => {
            if (this.isHubViewActive()) this.renderHub();
        });
    }

    handleHubEventRealtime(payload) {
        if (payload.type === 'hub_updated') {
            this.hubEventOnConnected();
            return;
        }
        const instance = this.addonInstances().get(String(payload.eventId || ''));
        if (!instance?.manifest.permissions.includes('event')) return;
        if (payload.type === 'event_message') {
            this.emitAddonEvent(instance, 'event-message', { from: payload.from ?? null, data: payload.data ?? null });
            return;
        }
        this.emitAddonEvent(instance, 'event-state', {
            counters: payload.counters || {},
            online: Number(payload.online) || 0,
            now: Number(payload.now) || Date.now(),
            until: Number(payload.until) || 0,
        });
    }

    async hubEventCall(route, body) {
        const res = await this.apiFetch(route, body === undefined ? {} : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw this.addonError(String(data.code || 'offline'), String(data.message || `Сервер ответил ${res.status}`));
        return data;
    }

    /** Пока событие открыто, сервер считает человека участником и шлёт ему чужие сообщения. */
    keepInHubEvent(instance) {
        if (instance.eventBeat) return;
        instance.eventBeat = setInterval(() => {
            if (this.addonInstances().get(instance.id) !== instance) {
                clearInterval(instance.eventBeat);
                return;
            }
            void this.hubEventCall(this.apiRoutes.events.join(instance.id), {}).catch(() => {});
        }, ZALI_HUB_EVENT_BEAT_MS);
    }

    addonRpcEventMethods() {
        const events = () => this.apiRoutes.events;
        return {
            'event.join': {
                permission: 'event',
                run: async (instance) => {
                    const snapshot = await this.hubEventCall(events().join(instance.id), {});
                    this.keepInHubEvent(instance);
                    return snapshot;
                },
            },
            'event.state': { permission: 'event', run: (i, p) => this.hubEventCall(events().state(i.id, String(p.top || ''))) },
            'event.add': { permission: 'event', run: (i, p) => this.hubEventCall(events().add(i.id), { key: String(p.key || ''), n: Math.trunc(Number(p.n)) }) },
            'event.send': { permission: 'event', run: (i, p) => this.hubEventCall(events().send(i.id), { data: p.data ?? null }) },
        };
    }
});
