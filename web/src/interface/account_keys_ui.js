// --- ZaliInterface: ключи аккаунта в интерфейсе (docs/ACCOUNT_KEYS_PLAN.md, фаза 5–7). ---
// Часть класса ZaliInterface (см. web/src/interface.js). Криптография — account_keys.js,
// здесь только то, что видит человек:
//   • Настройки → «Аккаунт» → «Ключи аккаунта»: версия и отпечаток, ключ восстановления
//     (создать / заменить / отозвать), смена ключей (после потери устройства);
//   • профиль собеседника: строка «Код безопасности» и окно с 60 цифрами;
//   • шапка личного чата: предупреждение, когда ключ собеседника сменился без подписи
//     прежним (сброс пароля без ключа восстановления — или подмена сервером).
ZaliMixin(ZaliInterface, class {

    // ---- Настройки ---------------------------------------------------------------

    renderAccountKeySettings() {
        const card = document.getElementById('accountKeysSettingsCard');
        const host = document.getElementById('accountKeysSettings');
        if (!card || !host) return;
        const signedIn = !!this.S.session?.token && !this.S.session?.guest;
        card.hidden = !signedIn;
        if (!signedIn) {
            this.setHTMLIfChanged(host, '');
            return;
        }
        this.bindAccountKeySettingsEvents();
        const state = this.loadAccountState?.();
        const remote = this.S.accountKeyRemote;
        const busy = this.S.accountKeyBusy || '';
        const esc = (v) => this.esc(String(v ?? ''));
        const error = this.S.accountKeyError ? `<p class="settings-help account-key-error" role="status">${esc(this.S.accountKeyError)}</p>` : '';
        const unlockBtn = (label) => `<button class="auth-btn primary email-link-btn" type="button" data-account-key-action="unlock"${busy ? ' disabled' : ''}>${busy === 'unlock' ? 'Открываю…' : label}</button>`;
        if (!state) {
            // Нет связки на устройстве: либо сервер старый (тогда и показывать нечего),
            // либо её не открыли (вход до обновления, отложенное решение после сброса).
            if (remote?.legacyServer || !remote) {
                this.setHTMLIfChanged(host, '');
                return;
            }
            const locked = !!this.S.accountKeyLocked;
            this.setHTMLIfChanged(host, `
                <div class="email-row is-missing">
                    <span class="email-row-icon is-warn">${this.zaliSign('lock')}</span>
                    <div class="email-row-text">
                        <strong>${locked ? 'Ключи аккаунта заперты прежним паролем' : 'Ключа аккаунта на этом устройстве нет'}</strong>
                        <span>${locked
                            ? 'Пароль сбрасывали. Откройте их ключом восстановления или выпустите новые.'
                            : 'Без него новые переписки здесь не откроются. Нужен пароль.'}</span>
                    </div>
                </div>
                ${unlockBtn('Открыть ключи аккаунта')}${error}`);
            return;
        }
        const staleRow = this.S.accountKeyStale
            ? `<div class="email-row is-missing">
                    <span class="email-row-icon is-warn">${this.zaliSign('lock')}</span>
                    <div class="email-row-text">
                        <strong>Ключи сменили на другом устройстве</strong>
                        <span>Здесь остались прежние — новые переписки не откроются, пока не введёте пароль.</span>
                    </div>
                </div>
                ${unlockBtn('Обновить ключи')}`
            : '';
        const material = this.currentAccountMaterial(state);
        const fingerprint = this._accountFingerprint?.sig === material?.public?.sig ? this._accountFingerprint.text : '';
        if (material?.public?.sig && !fingerprint) void this.computeAccountFingerprint(material.public.sig);
        const hasRecovery = remote && typeof remote.hasRecovery === 'boolean' ? remote.hasRecovery : !!state.recovery;
        const keyRow = `
            <div class="email-row is-linked">
                <span class="email-row-icon is-mine">${this.zaliSign('shield-check')}</span>
                <div class="email-row-text">
                    <strong>Ключ аккаунта · версия ${esc(state.keyVersion)}</strong>
                    <span class="account-key-fingerprint">${fingerprint ? esc(fingerprint) : '&nbsp;'}</span>
                </div>
                <button class="btn-flat email-btn" type="button" data-account-key-action="rotate"${busy ? ' disabled' : ''}>${busy === 'rotate' ? 'Меняю…' : 'Сменить'}</button>
            </div>`;
        const recoveryRow = hasRecovery
            ? `<div class="email-row is-linked">
                    <span class="email-row-icon">${this.zaliSign('lock')}</span>
                    <div class="email-row-text">
                        <strong>Ключ восстановления создан</strong>
                        <span>Сброс пароля по почте сохранит переписку, если ввести этот ключ.</span>
                    </div>
                    <span class="account-key-actions">
                        <button class="btn-flat email-btn" type="button" data-account-key-action="recovery-new"${busy ? ' disabled' : ''}>Новый</button>
                        <button class="btn-flat email-btn" type="button" data-account-key-action="recovery-revoke"${busy ? ' disabled' : ''}>Отозвать</button>
                    </span>
                </div>`
            : `<div class="email-row is-missing">
                    <span class="email-row-icon is-warn">${this.zaliSign('lock')}</span>
                    <div class="email-row-text">
                        <strong>Ключа восстановления нет</strong>
                        <span>Забудете пароль — после сброса по почте старая переписка не откроется.</span>
                    </div>
                </div>
                <button class="auth-btn primary email-link-btn" type="button" data-account-key-action="recovery-new"${busy ? ' disabled' : ''}>${busy === 'recovery' ? 'Создаю…' : 'Создать ключ восстановления'}</button>`;
        this.setHTMLIfChanged(host, staleRow + keyRow + recoveryRow + error);
    }

    bindAccountKeySettingsEvents() {
        const host = document.getElementById('accountKeysSettings');
        if (!host || host.dataset.bound) return;
        host.dataset.bound = '1';
        host.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-account-key-action]');
            if (!btn || btn.disabled) return;
            void this.handleAccountKeyAction(btn.dataset.accountKeyAction);
        });
    }

    // Состояние связки на сервере (ключ восстановления мог создать/отозвать другой
    // клиент) — при открытии раздела «Аккаунт».
    async refreshAccountKeySettings() {
        if (!this.S.session?.token || this.S.session?.guest) return;
        try {
            if (!this.loadAccountState?.()) {
                const params = await this.fetchAuthParams(String(this.myName() || '').trim());
                this.S.accountKeyRemote = { legacyServer: !!params.legacyServer || params.scheme !== 'derived-v1' };
            } else {
                const remote = await this.fetchOwnAccountBundle();
                this.S.accountKeyRemote = { hasRecovery: !!remote?.wrapRecovery, keyVersion: Number(remote?.keyVersion || 0) };
            }
        } catch (e) {
            // Нет связи — рисуем по локальному состоянию.
        }
        this.renderAccountKeySettings();
    }

    // Отпечаток своего ключа подписи — 4 группы по 5 цифр: сверить с тем, что видит
    // собеседник, проще по коду безопасности, а это — «тот ли у меня ключ» между устройствами.
    async computeAccountFingerprint(sig) {
        if (this._accountFingerprintPending === sig) return;
        this._accountFingerprintPending = sig;
        try {
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`zali-account-fingerprint-v1\n${sig}`)));
            const groups = [];
            for (let i = 0; i < 4; i++) {
                let n = 0;
                for (let j = 0; j < 5; j++) n = (n * 256 + digest[i * 5 + j]) % 100000;
                groups.push(String(n).padStart(5, '0'));
            }
            this._accountFingerprint = { sig, text: `Отпечаток ${groups.join(' ')}` };
        } finally {
            this._accountFingerprintPending = null;
        }
        this.renderAccountKeySettings();
    }

    async handleAccountKeyAction(action) {
        if (this.S.accountKeyBusy) return;
        this.S.accountKeyError = '';
        try {
            if (action === 'recovery-new') {
                const replacing = !!(this.S.accountKeyRemote?.hasRecovery ?? this.loadAccountState?.()?.recovery);
                if (replacing && !(await this.confirmAction({
                    title: 'Заменить ключ восстановления?',
                    message: 'Прежний ключ перестанет работать сразу. Новый покажем один раз.',
                    confirmLabel: 'Заменить',
                    danger: false,
                }))) return;
                await this.createAndShowRecoveryKey();
            } else if (action === 'recovery-revoke') {
                if (!(await this.confirmAction({
                    title: 'Отозвать ключ восстановления?',
                    message: 'Если потом забудете пароль, после сброса по почте старая переписка не откроется.',
                    confirmLabel: 'Отозвать',
                }))) return;
                this.S.accountKeyBusy = 'recovery';
                this.renderAccountKeySettings();
                await this.revokeRecoveryKey();
                this.S.accountKeyRemote = { ...(this.S.accountKeyRemote || {}), hasRecovery: false };
            } else if (action === 'unlock') {
                this.S.accountKeyBusy = 'unlock';
                this.renderAccountKeySettings();
                const state = await this.unlockAccountKeysWithPassword({
                    message: this.S.accountKeyStale
                        ? 'Ключи аккаунта сменили на другом устройстве. Введите пароль, чтобы получить новые.'
                        : 'Введите пароль, чтобы открыть ключи аккаунта',
                    reason: 'settings',
                });
                if (state) {
                    this.S.accountKeyRemote = { hasRecovery: !!state.recovery, keyVersion: state.keyVersion };
                }
            } else if (action === 'rotate') {
                if (!(await this.confirmAction({
                    title: 'Сменить ключи аккаунта?',
                    message: 'Нужно, если потеряли устройство или отозвали его. Собеседники примут новый ключ без вопросов: его подписывает прежний. Ключ восстановления после смены придётся создать заново.',
                    confirmLabel: 'Сменить',
                    danger: false,
                }))) return;
                await this.rotateAccountKeyFromUi('manual');
            }
        } catch (e) {
            this.S.accountKeyError = e?.message || String(e);
        } finally {
            this.S.accountKeyBusy = '';
            this.renderAccountKeySettings();
        }
    }

    async createAndShowRecoveryKey() {
        this.S.accountKeyBusy = 'recovery';
        this.renderAccountKeySettings();
        let recoveryKey;
        try {
            recoveryKey = await this.createRecoveryKey();
            this.S.accountKeyRemote = { ...(this.S.accountKeyRemote || {}), hasRecovery: true };
        } finally {
            this.S.accountKeyBusy = '';
            this.renderAccountKeySettings();
        }
        await this.showSecretDialog({
            title: 'Ключ восстановления',
            message: 'Запишите его и храните отдельно от пароля: больше мы его не покажем. Без него сброс пароля по почте вернёт аккаунт, но не старую переписку.',
            secret: recoveryKey,
            doneLabel: 'Я записал',
        });
    }

    async rotateAccountKeyFromUi(reason) {
        this.S.accountKeyBusy = 'rotate';
        this.renderAccountKeySettings();
        try {
            await this.rotateAccountKey({ reason });
            this.S.accountKeyRemote = { ...(this.S.accountKeyRemote || {}), hasRecovery: false };
            this.showToast?.({ title: 'Ключи аккаунта сменены', text: 'Создайте новый ключ восстановления.' });
        } finally {
            this.S.accountKeyBusy = '';
            this.renderAccountKeySettings();
        }
    }

    // Сразу после регистрации: ключ восстановления — единственный способ сохранить
    // переписку при забытом пароле, а потом о нём не вспомнят. Встаёт последним: после
    // шага с почтой и приветствия (welcome_tour.js зовёт maybeOfferRecoveryKey при
    // закрытии), иначе диалог оказался бы под ними.
    offerRecoveryKeyAfterRegistration() {
        if (!this.loadAccountState?.()) return;
        this._recoveryOfferPending = String(this.myName?.() || '').trim().toLowerCase();
        setTimeout(() => void this.maybeOfferRecoveryKey(), 900);
    }

    async maybeOfferRecoveryKey() {
        const me = String(this.myName?.() || '').trim().toLowerCase();
        if (!me || this._recoveryOfferPending !== me) return;
        if (this.S?.auth?.flow || this._welcome?.open || this.emailOnboardingPendingFor?.() === me) return;
        let welcomePending = '';
        try { welcomePending = localStorage.getItem(this.welcomeTourPendingKey?.() || '') || ''; } catch (e) {}
        if (welcomePending === me || this._welcomeQueuedFor === me) return;
        this._recoveryOfferPending = '';
        if (this.loadAccountState?.()?.recovery) return;
        const ok = await this.confirmAction({
            title: 'Создать ключ восстановления?',
            message: 'Переписка шифруется ключами, которые открывает ваш пароль. Если забудете его, ключ восстановления сохранит переписку после сброса по почте. Можно сделать позже в настройках.',
            confirmLabel: 'Создать',
            cancelLabel: 'Позже',
            danger: false,
        });
        if (!ok) return;
        try {
            await this.createAndShowRecoveryKey();
        } catch (e) {
            this.showToast?.({ title: 'Ключ восстановления не создан', text: e?.message || String(e), tone: 'error' });
        }
    }

    // Отозвали устройство — у него была копия ключей аккаунта: предложить сменить.
    async offerAccountKeyRotationAfterRevoke() {
        if (!this.loadAccountState?.()) return;
        const ok = await this.confirmAction({
            title: 'Сменить ключи аккаунта?',
            message: 'На отозванном устройстве остались ключи аккаунта. После смены оно не сможет открыть новые переписки. Понадобится пароль.',
            confirmLabel: 'Сменить',
            cancelLabel: 'Не сейчас',
            danger: false,
        });
        if (!ok) return;
        try {
            await this.rotateAccountKeyFromUi('revoke');
        } catch (e) {
            this.showToast?.({ title: 'Ключи не сменены', text: e?.message || String(e), tone: 'error' });
        }
    }

    // ---- Шапка личного чата --------------------------------------------------------

    accountKeyChangedFor(peer) {
        const owner = String(peer || '').trim().toLowerCase();
        return !!(owner && this.S.accountKeyChanged?.[owner]);
    }

    accountKeyHeaderNoticeHTML(peer) {
        if (!this.accountKeyChangedFor(peer)) return '';
        return `<button class="chat-hdr-key is-missing account-key-changed" type="button" data-account-key-peer="${this.esc(peer)}">Ключ собеседника сменился · проверить</button>`;
    }

    // Проверка ключа собеседника при открытии личного чата: закрепление сверяется
    // здесь, а не только при отправке ключа переписки (кэш — 5 минут).
    checkPeerAccountKey(peer) {
        const owner = String(peer || '').trim().toLowerCase();
        if (!owner || !this.loadAccountState?.() || !this.S.session?.token) return;
        this.accountKeysOf(owner).catch(() => {});
    }

    updateAccountKeyNotice() {
        const peer = this.S.navMode !== 'servers' ? this.S.current : null;
        if (peer) this.updateChatHeaderCryptoKey?.({ peer });
        const side = this.profileSideState?.();
        if (side?.open && side.username) void this.loadProfileSafety(side.username);
    }

    bindAccountKeyNoticeEvents() {
        if (this._accountKeyNoticeBound) return;
        const sub = document.getElementById('chatHdrSub');
        if (!sub) return;
        this._accountKeyNoticeBound = true;
        sub.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-account-key-peer]');
            if (!btn) return;
            e.stopPropagation();
            void this.openProfileSide?.(btn.getAttribute('data-account-key-peer'));
        });
    }

    // ---- Профиль собеседника ---------------------------------------------------------

    async loadProfileSafety(login) {
        const owner = String(login || '').trim().toLowerCase();
        const me = String(this.myName?.() || '').trim().toLowerCase();
        if (!owner || owner === me || !this.loadAccountState?.()) return;
        let safety = null;
        try {
            const info = await this.accountKeysOf(owner);
            safety = { status: info.status, verified: !!info.pin?.verified };
        } catch (e) {
            safety = null;
        }
        const side = this.profileSideState?.();
        if (!side?.open || String(side.username || '').toLowerCase() !== owner) return;
        const prev = side.safety;
        if (prev && safety && prev.status === safety.status && prev.verified === safety.verified) return;
        this.setProfileSideState({ safety });
    }

    profileSafetyRowHTML(state, login) {
        const safety = state.safety;
        if (!safety || safety.status === 'none') return '';
        if (safety.status === 'changed' || safety.status === 'withheld') {
            const text = safety.status === 'changed' ? 'Сменился' : 'Скрыт сервером';
            return `<div class="ps-row is-warn">
                <span class="ps-tile is-warn">${this.zaliSign('tier-warning')}</span>
                <span class="ps-row-body"><span class="ps-label">Ключ шифрования</span><span class="ps-value">${this.esc(text)}</span></span>
                ${safety.status === 'changed' ? '<button class="ps-link-btn" type="button" data-ps-action="safety">Проверить</button>' : ''}
            </div>`;
        }
        return this.profileSideRow(
            'shield-check',
            'Код безопасности',
            `<span class="ps-value${safety.verified ? '' : ' is-muted'}">${safety.verified ? 'Сверен' : 'Не сверен'}</span>`,
            '<button class="ps-link-btn" type="button" data-ps-action="safety">Показать</button>',
        );
    }

    // Окно кода безопасности. Для «ключ сменился» главная кнопка — принять новый ключ
    // (после сверки кода); иначе — отметить сверенным или снять отметку.
    async showSafetyNumberDialog(peer) {
        const owner = String(peer || '').trim().toLowerCase();
        const info = await this.accountKeysOf(owner).catch(() => null);
        const changed = info?.status === 'changed';
        let safety;
        try {
            safety = await this.safetyNumberWith(owner);
        } catch (e) {
            safety = null;
        }
        if (!safety) {
            this.showToast?.({ title: 'Код безопасности недоступен', text: 'У одного из вас ещё нет ключа аккаунта.' });
            return;
        }
        const name = this.messageSenderLabel?.(peer) || peer;
        // Открывается из колонки профиля — она на body поверх .main (свой контекст
        // наложения), поэтому окно тоже на body, иначе оказалось бы под колонкой.
        const host = document.body;
        if (this._confirmDialogDismiss) this._confirmDialogDismiss(false);
        const action = await new Promise((resolve) => {
            const previousFocus = document.activeElement;
            const overlay = document.createElement('div');
            overlay.className = 'coin-transfer-modal confirm-dialog';
            overlay.innerHTML = `
                <div class="coin-transfer-box confirm-dialog-box safety-dialog-box" role="dialog" aria-modal="true" aria-labelledby="safetyDialogTitle">
                    <div class="coin-transfer-head">
                        <h2 id="safetyDialogTitle"></h2>
                        <button class="avatar-crop-close" type="button" aria-label="Закрыть" data-safety="close">×</button>
                    </div>
                    <p class="confirm-dialog-text" data-safety-text></p>
                    <div class="safety-code" aria-label="Код безопасности">${safety.groups.map(g => `<span>${g}</span>`).join('')}</div>
                    <div class="coin-transfer-actions">
                        <button class="btn-flat" type="button" data-safety="secondary"></button>
                        <button class="auth-btn primary" type="button" data-safety="primary"></button>
                    </div>
                </div>`;
            overlay.querySelector('#safetyDialogTitle').textContent = changed ? `Ключ ${name} сменился` : `Код безопасности`;
            overlay.querySelector('[data-safety-text]').textContent = changed
                ? `Так бывает после сброса пароля — или если ключ подменили. Сверьте код с ${name} лично или по звонку и примите ключ, только если цифры совпали. До этого новые ключи переписки ему не отправляются.`
                : `Сверьте эти цифры с ${name} лично или по звонку. Совпали — между вами никто не стоит.`;
            const primary = overlay.querySelector('[data-safety="primary"]');
            const secondary = overlay.querySelector('[data-safety="secondary"]');
            primary.textContent = changed ? 'Принять ключ' : (safety.verified ? 'Готово' : 'Код совпал');
            secondary.textContent = changed ? 'Позже' : (safety.verified ? 'Снять отметку' : 'Закрыть');
            const onKey = (e) => {
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
            };
            const finish = (result) => {
                if (this._confirmDialogDismiss !== dismiss) return;
                this._confirmDialogDismiss = null;
                document.removeEventListener('keydown', onKey, true);
                overlay.remove();
                try { previousFocus?.focus?.(); } catch (e) { /* элемента уже нет */ }
                resolve(result);
            };
            const dismiss = () => finish(null);
            this._confirmDialogDismiss = dismiss;
            overlay.querySelector('[data-safety="close"]').addEventListener('click', () => finish(null));
            primary.addEventListener('click', () => finish(changed ? 'accept' : (safety.verified ? null : 'verify')));
            secondary.addEventListener('click', () => finish(!changed && safety.verified ? 'unverify' : null));
            overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(null); });
            document.addEventListener('keydown', onKey, true);
            host.appendChild(overlay);
            primary.focus();
        });
        try {
            if (action === 'accept') {
                await this.confirmAccountKeyChange(owner);
                await this.markAccountKeyVerified(owner, true);
            } else if (action === 'verify' || action === 'unverify') {
                await this.markAccountKeyVerified(owner, action === 'verify');
            }
        } catch (e) {
            this.showToast?.({ text: e?.message || String(e), tone: 'error' });
        }
        await this.loadProfileSafety(owner);
    }
});
