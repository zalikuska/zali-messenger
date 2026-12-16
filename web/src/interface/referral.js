// --- ZaliInterface: реферальная программа ZaliCoin (server/src/referral.rs). ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Ссылка — msg.zalikus.org/web/?ref=<ник>. Ник из неё запоминается до входа и
// отправляется серверу один раз; в нативных клиентах ник вводят руками в разделе
// ZaliCoin. Все условия (новый аккаунт, баллы, фонд) проверяет сервер.

const ZALI_PENDING_REF_KEY = 'zali_pending_ref_v1';

ZaliMixin(ZaliInterface, class {

    referralLink() {
        return `${ZALI_LINK_BASE}/web/?ref=${encodeURIComponent(this.myName())}`;
    }

    /** `?ref=<ник>` в адресе: запоминаем (переживает регистрацию) и чистим адрес. */
    captureReferralRef() {
        try {
            if (!/^https?:$/i.test(location.protocol)) return;
            const params = new URLSearchParams(location.search);
            const code = String(params.get('ref') || '').trim().slice(0, 64);
            if (!code) return;
            localStorage.setItem(ZALI_PENDING_REF_KEY, code);
            params.delete('ref');
            const query = params.toString();
            history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}`);
        } catch (e) { /* без хранилища приглашение вводят вручную */ }
    }

    scheduleReferralClaim() {
        if (!this.S.session?.token || this._referralClaimTimer) return;
        let code = '';
        try { code = localStorage.getItem(ZALI_PENDING_REF_KEY) || ''; } catch (e) { return; }
        if (!code) return;
        this._referralClaimTimer = setTimeout(async () => {
            const result = await this.sendReferralClaim(code);
            this._referralClaimTimer = 0;
            // Сеть или 5xx — оставляем до следующего раза; любой ответ по существу окончателен.
            if (result.retry) return;
            try { localStorage.removeItem(ZALI_PENDING_REF_KEY); } catch (e) { /* не критично */ }
            if (result.ok) {
                this.addLogEntry({ type: 'SUCCESS', msg: `Вас пригласил ${code} — это учтено`, ts: new Date().toLocaleTimeString() });
            }
        }, 900);
    }

    async sendReferralClaim(code) {
        try {
            const res = await this.apiFetch(this.apiRoutes.referral.claim, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code }),
            });
            if (res.ok) {
                this.S.referral = await res.json();
                return { ok: true };
            }
            const retry = res.status >= 500 || res.status === 401 || res.status === 429;
            return { ok: false, retry, message: (await res.text()) || 'Не удалось указать пригласившего' };
        } catch (e) {
            this.trace(`sendReferralClaim error=${e}`);
            return { ok: false, retry: true, message: 'Нет связи с сервером' };
        }
    }

    async loadReferral() {
        try {
            const res = await this.apiFetch(this.apiRoutes.referral.overview, { interactive: true });
            if (!res.ok) return;
            this.S.referral = await res.json();
        } catch (e) {
            this.trace(`loadReferral error=${e}`);
        }
    }

    renderReferralCard() {
        const card = document.getElementById('zaliCoinReferralCard');
        const list = document.getElementById('zaliCoinReferralList');
        if (!card || !list) return;
        this.bindReferralEvents();
        const data = this.S.referral;
        // Пока ответа нет (или сервер старый) раздела нет вовсе.
        card.hidden = !data;
        if (!data) return;
        const reward = this.formatCoinAmount(data.reward);
        const earned = document.getElementById('zaliCoinReferralEarned');
        if (earned) earned.textContent = data.earned > 0 ? `+${this.formatCoinAmount(data.earned)} ZC` : '';

        const rows = [`<div class="zc-payout-row">
            <span class="zc-tile-sign">${this.zaliSign('gift')}</span>
            <div class="zc-gift-row-main">
                <span class="zc-payout-server">${reward} ZC</span>
                <span class="zc-gift-row-meta">За друга по вашей ссылке</span>
            </div>
            <button type="button" class="zc-card-btn zc-gift-row-btn is-primary" data-zc-ref-copy>${this._referralCopied ? 'Скопировано' : 'Копировать'}</button>
        </div>`];

        const entryRow = (entry, caption) => {
            const points = Math.min(Number(entry.points) || 0, data.threshold);
            const pct = data.threshold > 0 ? Math.round(points / data.threshold * 100) : 0;
            const paid = entry.status === 'paid';
            const meta = paid ? 'Порог набран, монеты выплачены'
                : entry.status === 'blocked' ? 'Не засчитано: общее устройство'
                : `${points} из ${data.threshold} баллов`;
            return `<div class="zc-payout-row zc-person-row"${this.profileOpenAttrs(entry.username)} role="button" tabindex="0">
                ${this.zaliCoinPersonTileHTML(entry.username)}
                <div class="zc-gift-row-main">
                    <span class="zc-payout-server">${caption}${this.esc(entry.username)}</span>
                    <span class="zc-gift-row-meta">${meta}</span>
                    ${entry.status === 'pending' ? `<span class="zc-ref-progress" aria-hidden="true"><i style="width:${this.esc(pct)}%"></i></span>` : ''}
                </div>
                ${paid && !caption ? `<span class="zc-payout-amount">+${this.formatCoinAmount(entry.reward)}<em>ZC</em></span>` : '<span></span>'}
            </div>`;
        };
        if (data.invitedBy) rows.push(entryRow(data.invitedBy, 'Вас пригласил '));
        (data.invited || []).forEach(entry => rows.push(entryRow(entry, '')));
        this.setHTMLIfChanged(list, rows.join(''));

        // Форма — статичная разметка: перерисовка списка не стирает набранный ник.
        const form = document.getElementById('zaliCoinReferralForm');
        if (form) form.hidden = !data.canClaim;
        const note = document.getElementById('zaliCoinReferralNote');
        if (note) {
            const rules = `Баллы: ${data.dayBonus} за каждый день общения и 1 за сообщение, до ${data.dailyCap} в день. Переписка с пригласившим не считается.`;
            const pool = data.poolLeft >= data.reward
                ? `В фонде ${this.formatCoinAmount(data.poolLeft)} ZC.`
                : 'Фонд программы закончился.';
            note.textContent = `${rules} ${pool}`;
        }
    }

    bindReferralEvents() {
        if (this._referralBound) return;
        const card = document.getElementById('zaliCoinReferralCard');
        if (!card) return;
        this._referralBound = true;
        card.addEventListener('click', async (e) => {
            if (!e.target.closest('[data-zc-ref-copy]')) return;
            const link = this.referralLink();
            try {
                await navigator.clipboard.writeText(link);
            } catch (err) {
                // Буфер недоступен — показываем ссылку, чтобы её скопировали руками.
                this.setReferralStatus(link);
                return;
            }
            this._referralCopied = true;
            this.renderReferralCard();
            clearTimeout(this._referralCopiedTimer);
            this._referralCopiedTimer = setTimeout(() => {
                this._referralCopied = false;
                this.renderReferralCard();
            }, 1600);
        });
        document.getElementById('zaliCoinReferralForm')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const input = document.getElementById('zaliCoinReferralInput');
            const code = String(input?.value || '').trim();
            if (!code || this._referralSubmitting) return;
            this._referralSubmitting = true;
            this.setReferralStatus('');
            const result = await this.sendReferralClaim(code);
            this._referralSubmitting = false;
            if (result.ok) {
                if (input) input.value = '';
                this.renderReferralCard();
            } else {
                this.setReferralStatus(result.message);
            }
        });
    }

    setReferralStatus(text) {
        const el = document.getElementById('zaliCoinReferralStatus');
        if (!el) return;
        el.textContent = text;
        el.hidden = !text;
    }

    handleReferralPaidRealtime(payload) {
        const referee = String(payload?.referee || '');
        if (!referee) return;
        this.addLogEntry({
            type: 'SUCCESS',
            msg: `+${this.formatCoinAmount(payload.amount)} ZaliCoin за приглашение ${referee}`,
            ts: new Date().toLocaleTimeString(),
        });
        if (this.isZaliCoinViewActive()) void this.refreshZaliCoinView();
    }
});
