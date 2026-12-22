// --- ZaliInterface: управление группой и каналом ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Своё окно, а не окно настроек сервера: у группы и канала нет ни каталога, ни ролей, ни каналов внутри,
// зато есть то, чего у сервера нет, — администраторы канала, которых подписчики не видят, и подписчики,
// которых можно убрать. Три раздела: «Основное» (оформление, адрес, удаление), «Администраторы», «Подписчики»
// (в группе — «Участники»). Тот же слой оформления (.server-overlay, .sm-*), что у окна сервера; своё —
// только .sa-*. Открывается из профиля группы/канала (spaces.js) и из меню строки.
ZaliMixin(ZaliInterface, class {

    spaceAdminServer() {
        const id = this.S.spaceAdmin?.serverId;
        return (this.S.servers || []).find(s => s.id === id && s.space) || null;
    }

    /** Роль участника сведена к owner | admin | member: любая своя роль с правом управления — тоже «admin». */
    spaceAdminRole(member) {
        const role = this.memberRoleId(member?.role);
        if (role === 'owner' || role === 'admin') return role;
        return 'member';
    }

    async openSpaceAdmin(serverId, section = 'main') {
        const server = (this.S.servers || []).find(s => s.id === serverId && s.space);
        if (!server || !this.canManageServer(server)) return;
        this.closeSpaceAdmin();
        // Колонка профиля лежала бы поверх окна управления.
        this.closeProfileSide?.();
        this.S.spaceAdmin = {
            serverId: server.id,
            section: ['main', 'admins', 'members'].includes(section) ? section : 'main',
            members: [],
            loading: true,
            filter: '',
            error: '',
            saving: false,
            draft: {
                name: String(server.name || ''),
                description: String(server.description || ''),
                color: this.normalizeColorValue(server.color || '#cbff00'),
            },
        };
        const host = document.querySelector('.main') || document.body;
        const overlay = document.createElement('div');
        overlay.className = 'server-overlay sa-overlay visible';
        overlay.id = 'spaceAdminOverlay';
        overlay.innerHTML = '<div class="server-modal sa-modal" role="dialog" aria-modal="true" aria-labelledby="saTitle"></div>';
        host.appendChild(overlay);
        this.bindSpaceAdmin(overlay);
        this.renderSpaceAdmin();
        try {
            const members = await this.loadServerMembers(server.id);
            if (this.S.spaceAdmin?.serverId === server.id) {
                this.S.spaceAdmin.members = members;
                this.S.spaceAdmin.loading = false;
                this.renderSpaceAdmin();
            }
        } catch (e) {
            if (this.S.spaceAdmin?.serverId === server.id) {
                this.S.spaceAdmin.loading = false;
                this.S.spaceAdmin.error = e?.message || 'Не удалось загрузить список';
                this.renderSpaceAdmin();
            }
        }
    }

    closeSpaceAdmin() {
        document.getElementById('spaceAdminOverlay')?.remove();
        if (this._spaceAdminKey) document.removeEventListener('keydown', this._spaceAdminKey, true);
        this._spaceAdminKey = null;
        this.S.spaceAdmin = null;
    }

    bindSpaceAdmin(overlay) {
        this._spaceAdminKey = (e) => {
            if (e.key === 'Escape' && !document.querySelector('.confirm-dialog')) {
                e.preventDefault();
                this.closeSpaceAdmin();
            }
        };
        document.addEventListener('keydown', this._spaceAdminKey, true);
        overlay.addEventListener('mousedown', (e) => {
            if (e.target === overlay) this.closeSpaceAdmin();
        });
        overlay.addEventListener('click', (e) => {
            const el = e.target.closest('[data-sa]');
            if (el) void this.handleSpaceAdminAction(el.getAttribute('data-sa'), el);
        });
        overlay.addEventListener('input', (e) => {
            const state = this.S.spaceAdmin;
            if (!state) return;
            const field = e.target.getAttribute?.('data-sa-field');
            if (field === 'name' || field === 'description') {
                state.draft[field] = e.target.value;
                this.updateSpaceAdminSaveBar();
            } else if (field === 'filter') {
                state.filter = e.target.value;
                // Перерисовывается только список: поле поиска остаётся в фокусе.
                const list = overlay.querySelector('[data-sa-list]');
                if (list) list.innerHTML = this.spaceAdminListHTML(state.section);
            }
        });
        overlay.addEventListener('change', (e) => {
            if (e.target.matches?.('[data-sa-file]')) {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void this.spaceAdminSetAvatar(file);
            }
        });
    }

    spaceAdminWords(server) {
        const channel = server?.space?.kind === 'channel';
        return {
            channel,
            title: channel ? 'Управление каналом' : 'Управление группой',
            members: channel ? 'Подписчики' : 'Участники',
            one: channel ? 'канал' : 'группа',
        };
    }

    spaceAdminSections(server) {
        const w = this.spaceAdminWords(server);
        return [
            ['main', 'Основное'],
            ['admins', 'Администраторы'],
            ['members', w.members],
        ];
    }

    renderSpaceAdmin() {
        const state = this.S.spaceAdmin;
        const server = this.spaceAdminServer();
        const modal = document.querySelector('#spaceAdminOverlay .sa-modal');
        if (!state || !server || !modal) return;
        const w = this.spaceAdminWords(server);
        const scrollTop = modal.querySelector('.sa-body')?.scrollTop || 0;
        const focused = document.activeElement;
        const focusField = focused?.getAttribute?.('data-sa-field') || '';
        const caret = focusField && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd] : null;
        const tabs = this.spaceAdminSections(server).map(([id, label]) => `
            <button type="button" class="sa-tab${state.section === id ? ' is-active' : ''}" data-sa="tab" data-sa-id="${this.esc(id)}" role="tab" aria-selected="${state.section === id ? 'true' : 'false'}">
                <span>${this.esc(label)}</span>${id === 'members' && state.members.length ? `<em class="sm-count">${state.members.length}</em>` : ''}
            </button>`).join('');
        modal.innerHTML = `
            <header class="sm-head">
                <span class="sm-avatar sa-avatar" aria-hidden="true">${this.renderServerAvatarHTML(server, 'avatar-img')}</span>
                <div class="sm-head-copy">
                    <h2 id="saTitle">${this.esc(w.title)}</h2>
                    <p>${this.esc(server.name || '')}</p>
                </div>
                <button class="server-modal-close" type="button" data-sa="close" aria-label="Закрыть">×</button>
            </header>
            <nav class="sa-tabs" role="tablist" aria-label="Разделы управления">${tabs}</nav>
            <div class="sa-body">
                ${state.error ? `<div class="sa-error" role="alert">${this.esc(state.error)}</div>` : ''}
                ${this.spaceAdminSectionHTML(server, state.section)}
            </div>`;
        const body = modal.querySelector('.sa-body');
        if (body) body.scrollTop = scrollTop;
        const field = focusField ? modal.querySelector(`[data-sa-field="${focusField}"]`) : null;
        field?.focus({ preventScroll: true });
        // Состав мог смениться, пока человек печатает: курсор остаётся на месте.
        if (field && caret) try { field.setSelectionRange(caret[0], caret[1]); } catch (e) { /* поле без выделения */ }
        this.updateSpaceAdminSaveBar();
    }

    spaceAdminSectionHTML(server, section) {
        if (section === 'admins') return this.spaceAdminAdminsHTML(server);
        if (section === 'members') return this.spaceAdminMembersHTML(server);
        return this.spaceAdminMainHTML(server);
    }

    // ---- Основное ----

    spaceAdminMainHTML(server) {
        const state = this.S.spaceAdmin;
        const w = this.spaceAdminWords(server);
        const isOwner = this.normalizeMemberRole(server.myRole || server.my_role || '') === 'owner';
        const handle = server.space?.handle || '';
        const swatches = ['#cbff00', '#3ddc97', '#38bdf8', '#818cf8', '#c084fc', '#f472b6', '#fb7185', '#fb923c', '#facc15', '#94a3b8']
            .map(hex => `<button type="button" class="sm-swatch${state.draft.color === hex ? ' is-active' : ''}" data-sa="color" data-sa-id="${this.esc(hex)}" style="--sw:${this.esc(hex)}" aria-label="Цвет ${this.esc(hex)}"></button>`).join('');
        const address = handle
            ? `<button type="button" class="sa-handle" data-sa="copy-link"><span>@${this.esc(handle)}</span><small>${state.copied ? 'Ссылка скопирована' : 'Нажмите, чтобы скопировать ссылку'}</small></button>`
            : `<p class="sm-note">${w.channel ? 'Закрытый канал' : 'Закрытая группа'}: войти можно только по приглашению.</p>
                <button type="button" class="btn-flat sa-invite" data-sa="invite">Пригласить</button>`;
        return `
            <section class="sm-group">
                <h3 class="sm-group-title">Оформление</h3>
                <div class="sa-avatar-row">
                    <span class="sa-avatar-big" aria-hidden="true">${this.renderServerAvatarHTML(server, 'avatar-img')}</span>
                    <div class="sa-avatar-actions">
                        <label class="btn-flat sa-file">Загрузить картинку<input type="file" accept="image/*" data-sa-file hidden></label>
                        <button type="button" class="btn-flat" data-sa="avatar-remove">Убрать</button>
                    </div>
                </div>
                <label class="sm-field">
                    <span>Название</span>
                    <input class="settings-input" type="text" maxlength="64" data-sa-field="name" value="${this.esc(state.draft.name)}" placeholder="${w.channel ? 'Название канала' : 'Название группы'}">
                </label>
                <label class="sm-field">
                    <span>Описание</span>
                    <textarea class="settings-textarea" rows="3" maxlength="240" data-sa-field="description" placeholder="${w.channel ? 'О чём этот канал' : 'О чём эта группа'}">${this.esc(state.draft.description)}</textarea>
                </label>
                <div class="sm-field">
                    <span>Цвет</span>
                    <div class="sm-swatches" role="group" aria-label="Цвет">${swatches}</div>
                </div>
                <div class="sa-savebar">
                    <button type="button" class="auth-btn primary" data-sa="save" data-sa-save>${state.saving ? 'Сохранение…' : 'Сохранить'}</button>
                </div>
            </section>
            <section class="sm-group">
                <h3 class="sm-group-title">Адрес</h3>
                ${address}
            </section>
            <section class="sm-group sm-danger">
                <div class="sm-danger-copy">
                    <strong>${isOwner ? `Удалить ${w.one === 'канал' ? 'канал' : 'группу'}` : `Покинуть ${w.one === 'канал' ? 'канал' : 'группу'}`}</strong>
                    <span>${isOwner ? 'Все сообщения и участники исчезнут без возможности восстановления.' : 'Вы перестанете быть администратором и выйдете.'}</span>
                </div>
                <button type="button" class="btn-flat server-delete-btn" data-sa="${isOwner ? 'delete' : 'leave'}">${isOwner ? 'Удалить' : 'Покинуть'}</button>
            </section>`;
    }

    spaceAdminDirty() {
        const state = this.S.spaceAdmin;
        const server = this.spaceAdminServer();
        if (!state || !server) return false;
        return state.draft.name.trim() !== String(server.name || '')
            || state.draft.description.trim() !== String(server.description || '')
            || state.draft.color !== this.normalizeColorValue(server.color || '#cbff00');
    }

    updateSpaceAdminSaveBar() {
        const btn = document.querySelector('#spaceAdminOverlay [data-sa-save]');
        if (!btn) return;
        const state = this.S.spaceAdmin;
        btn.disabled = !!state?.saving || !state?.draft.name.trim() || !this.spaceAdminDirty();
    }

    // ---- Администраторы ----

    spaceAdminAdminsHTML(server) {
        const state = this.S.spaceAdmin;
        const w = this.spaceAdminWords(server);
        const isOwner = this.normalizeMemberRole(server.myRole || server.my_role || '') === 'owner';
        const staff = state.members.filter(m => this.spaceAdminRole(m) !== 'member');
        const note = w.channel
            ? 'Администраторы публикуют посты и управляют каналом. Подписчики их не видят: посты выходят от имени канала.'
            : 'Администраторы управляют группой: меняют оформление и убирают участников.';
        const rows = staff.length
            ? staff.map(m => this.spaceAdminRowHTML(m, isOwner && this.spaceAdminRole(m) === 'admin'
                ? `<button type="button" class="btn-flat" data-sa="demote" data-sa-id="${this.esc(m.username)}">Снять</button>` : '')).join('')
            : '<div class="sa-empty">Список загружается…</div>';
        const picker = isOwner ? `
            <section class="sm-group">
                <h3 class="sm-group-title">Назначить администратора</h3>
                <input class="settings-input" type="search" data-sa-field="filter" value="${this.esc(state.filter)}" placeholder="Найти среди ${this.esc(w.members.toLowerCase())}" autocomplete="off">
                <div class="sa-list" data-sa-list>${this.spaceAdminListHTML('admins')}</div>
            </section>` : `<p class="sm-note">Назначать и снимать администраторов может только владелец.</p>`;
        return `
            <section class="sm-group">
                <div class="sm-card-head"><h3 class="sm-group-title">Администраторы</h3><span class="sm-count">${staff.length}</span></div>
                <p class="sm-note">${this.esc(note)}</p>
                <div class="sa-list">${rows}</div>
            </section>
            ${picker}`;
    }

    // ---- Подписчики / участники ----

    spaceAdminMembersHTML(server) {
        const state = this.S.spaceAdmin;
        const w = this.spaceAdminWords(server);
        return `
            <section class="sm-group">
                <div class="sm-card-head"><h3 class="sm-group-title">${this.esc(w.members)}</h3><span class="sm-count">${state.members.length}</span></div>
                <input class="settings-input" type="search" data-sa-field="filter" value="${this.esc(state.filter)}" placeholder="Поиск по имени" autocomplete="off">
                <div class="sa-list" data-sa-list>${this.spaceAdminListHTML('members')}</div>
            </section>`;
    }

    /** Строки списка выбранного раздела: в «Администраторах» — кого можно назначить, в «Подписчиках» — кого можно убрать. */
    spaceAdminListHTML(section) {
        const state = this.S.spaceAdmin;
        const server = this.spaceAdminServer();
        if (!state || !server) return '';
        const q = String(state.filter || '').trim().toLowerCase();
        if (state.loading) return '<div class="sa-empty">Загрузка…</div>';
        let list = state.members.filter(m => !q || String(m.username || '').toLowerCase().includes(q));
        if (section === 'admins') list = list.filter(m => this.spaceAdminRole(m) === 'member');
        if (!list.length) {
            return `<div class="sa-empty">${q ? 'Никого не нашлось' : (section === 'admins' ? 'Все уже администраторы' : 'Пока никого')}</div>`;
        }
        const me = String(this.myName() || '').toLowerCase();
        return list.slice(0, 200).map(m => {
            let action = '';
            if (section === 'admins') {
                action = `<button type="button" class="btn-flat" data-sa="promote" data-sa-id="${this.esc(m.username)}">Назначить</button>`;
            } else if (String(m.username || '').toLowerCase() !== me && this.spaceAdminRole(m) !== 'owner') {
                action = `<button type="button" class="server-member-remove" data-sa="remove" data-sa-id="${this.esc(m.username)}" title="Убрать" aria-label="Убрать ${this.esc(m.username)}">×</button>`;
            }
            return this.spaceAdminRowHTML(m, action);
        }).join('');
    }

    spaceAdminRowHTML(member, actionHTML = '') {
        const role = this.spaceAdminRole(member);
        const roleLabel = role === 'owner' ? 'Владелец' : role === 'admin' ? 'Администратор' : '';
        const joined = member.joinedAt ? (this.fmtDate(member.joinedAt) || '') : '';
        const meta = [roleLabel, joined ? `вступил ${joined.toLowerCase()}` : ''].filter(Boolean).join(' · ');
        return `<div class="sa-row">
            ${this.presenceAvatarSlotHTML(member.username, `<span class="sm-member-ava" aria-hidden="true">${this.esc(String(member.username || '?').trim().charAt(0).toUpperCase() || '?')}</span>`)}
            <div class="sa-row-info">
                <div class="sa-row-name">${this.esc(member.username)}</div>
                ${meta ? `<div class="sa-row-meta">${this.esc(meta)}</div>` : ''}
            </div>
            ${actionHTML}
        </div>`;
    }

    // ---- Действия ----

    async handleSpaceAdminAction(action, el) {
        const state = this.S.spaceAdmin;
        const server = this.spaceAdminServer();
        if (!state || !server) return;
        const id = el.getAttribute('data-sa-id') || '';
        if (action === 'close') return this.closeSpaceAdmin();
        if (action === 'tab') {
            state.section = id;
            state.filter = '';
            state.error = '';
            return this.renderSpaceAdmin();
        }
        if (action === 'color') {
            state.draft.color = this.normalizeColorValue(id);
            return this.renderSpaceAdmin();
        }
        if (action === 'copy-link') {
            try {
                await navigator.clipboard.writeText(String(server.joinLink || ''));
                state.copied = true;
                this.renderSpaceAdmin();
                setTimeout(() => {
                    if (this.S.spaceAdmin) { this.S.spaceAdmin.copied = false; this.renderSpaceAdmin(); }
                }, 1400);
            } catch (e) { /* буфер недоступен — ссылка остаётся у пригласителя */ }
            return;
        }
        if (action === 'invite') return this.inviteToServer(server.id);
        if (action === 'save') return this.spaceAdminSave();
        if (action === 'avatar-remove') return this.spaceAdminRemoveAvatar();
        if (action === 'promote') return this.spaceAdminSetRole(id, 'admin');
        if (action === 'demote') return this.spaceAdminSetRole(id, 'member');
        if (action === 'remove') return this.spaceAdminRemoveMember(id);
        if (action === 'delete') return this.spaceAdminDelete(server);
        if (action === 'leave') return this.spaceAdminLeave(server);
    }

    spaceAdminFail(e, fallback) {
        if (!this.S.spaceAdmin) return;
        this.S.spaceAdmin.error = e?.message || fallback;
        this.renderSpaceAdmin();
    }

    async spaceAdminSave() {
        const state = this.S.spaceAdmin;
        const server = this.spaceAdminServer();
        if (!state || !server || state.saving || !state.draft.name.trim()) return;
        state.saving = true;
        state.error = '';
        this.renderSpaceAdmin();
        try {
            const res = await this.apiFetch(this.apiRoutes.servers.byId(server.id), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: state.draft.name.trim(),
                    description: state.draft.description.trim(),
                    icon: String(server.icon || ''),
                    color: state.draft.color,
                }),
            });
            if (!res.ok) throw new Error(await this.responseErrorText(res, 'Не удалось сохранить'));
            await this.loadServers({ silent: true });
            this.scheduleServerAssetRefresh();
        } catch (e) {
            state.saving = false;
            return this.spaceAdminFail(e, 'Не удалось сохранить');
        }
        if (this.S.spaceAdmin) {
            this.S.spaceAdmin.saving = false;
            this.renderSpaceAdmin();
        }
    }

    async spaceAdminSetAvatar(file) {
        const server = this.spaceAdminServer();
        if (!server) return;
        try {
            await this.putServerAsset(server.id, 'avatar', file);
            await this.loadServers({ silent: true });
            this.scheduleServerAssetRefresh();
            this.renderSpaceAdmin();
        } catch (e) {
            this.spaceAdminFail(e, 'Не удалось загрузить картинку');
        }
    }

    async spaceAdminRemoveAvatar() {
        const server = this.spaceAdminServer();
        if (!server) return;
        try {
            const res = await this.apiFetch(this.apiRoutes.servers.assets(server.id, 'avatar'), { method: 'DELETE' });
            if (!res.ok && res.status !== 204) throw new Error(await this.responseErrorText(res, 'Не удалось убрать картинку'));
            this.clearServerAssetCache(server.id, 'avatar');
            await this.loadServers({ silent: true });
            this.scheduleServerAssetRefresh();
            this.renderSpaceAdmin();
        } catch (e) {
            this.spaceAdminFail(e, 'Не удалось убрать картинку');
        }
    }

    async spaceAdminReloadMembers() {
        const state = this.S.spaceAdmin;
        if (!state) return;
        try {
            state.members = await this.loadServerMembers(state.serverId);
        } catch (e) { /* прежний список остаётся */ }
        await this.loadServers({ silent: true });
        this.renderSpaceAdmin();
    }

    async spaceAdminSetRole(username, role) {
        const state = this.S.spaceAdmin;
        if (!state || !username) return;
        state.error = '';
        try {
            const res = await this.apiFetch(this.apiRoutes.servers.member(state.serverId, username), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, role }),
            });
            if (!res.ok) throw new Error(await this.responseErrorText(res, 'Не удалось изменить роль'));
            await this.spaceAdminReloadMembers();
        } catch (e) {
            this.spaceAdminFail(e, 'Не удалось изменить роль');
        }
    }

    async spaceAdminRemoveMember(username) {
        const state = this.S.spaceAdmin;
        const server = this.spaceAdminServer();
        if (!state || !server || !username) return;
        const w = this.spaceAdminWords(server);
        const ok = await this.confirmAction({
            title: `Убрать ${username}?`,
            message: `${username} перестанет получать сообщения ${w.channel ? 'канала' : 'группы'}. Вернуться можно по ссылке.`,
            confirmLabel: 'Убрать',
        });
        if (!ok) return;
        try {
            const res = await this.apiFetch(this.apiRoutes.servers.member(state.serverId, username), { method: 'DELETE' });
            if (!res.ok && res.status !== 204) throw new Error(await this.responseErrorText(res, 'Не удалось убрать'));
            await this.spaceAdminReloadMembers();
        } catch (e) {
            this.spaceAdminFail(e, 'Не удалось убрать');
        }
    }

    async spaceAdminDelete(server) {
        const w = this.spaceAdminWords(server);
        const ok = await this.confirmAction({
            title: `Удалить ${w.channel ? 'канал' : 'группу'}?`,
            message: `«${server.name}» будет удалён${w.channel ? '' : 'а'} вместе со всеми сообщениями. Это нельзя отменить.`,
            confirmLabel: 'Удалить',
        });
        if (!ok) return;
        this._leavingSpaceId = server.id;
        try {
            const res = await this.apiFetch(this.apiRoutes.servers.byId(server.id), { method: 'DELETE' });
            if (!res.ok && res.status !== 204) throw new Error(await this.responseErrorText(res, 'Не удалось удалить'));
            this.closeSpaceAdmin();
            await this.loadServers({ silent: true });
        } catch (e) {
            this.spaceAdminFail(e, 'Не удалось удалить');
        } finally {
            this._leavingSpaceId = '';
        }
    }

    async spaceAdminLeave(server) {
        const w = this.spaceAdminWords(server);
        const ok = await this.confirmAction({
            title: `Покинуть ${w.channel ? 'канал' : 'группу'}?`,
            message: `Вы выйдете из «${server.name}».`,
            confirmLabel: 'Покинуть',
        });
        if (!ok) return;
        try {
            await this.leaveServerMembership(server);
            this.closeSpaceAdmin();
        } catch (e) {
            this.spaceAdminFail(e, 'Не удалось выйти');
        }
    }
});
