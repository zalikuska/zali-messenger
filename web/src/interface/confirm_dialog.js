// --- ZaliInterface: подтверждение опасных действий внутри приложения. ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Заменяет window.confirm(): WKWebView без runJavaScriptConfirmPanel отвечает
// на confirm() молча и сразу `false` (macOS/iOS-шеллы его не реализуют), а в
// WebView2 и Android WebView системный диалог выглядит у каждой платформы по-своему.
// Свой диалог одинаков везде, а кнопка называется действием, не «ОК».
ZaliMixin(ZaliInterface, class {

    /**
     * @param {{title: string, message?: string, confirmLabel?: string,
     *          cancelLabel?: string, danger?: boolean}} options
     * @returns {Promise<boolean>} true, если пользователь подтвердил.
     */
    confirmAction({ title, message = '', confirmLabel = 'Подтвердить', cancelLabel = 'Отмена', danger = true } = {}) {
        // Развёрнутый аддон перекрывает .main (см. openAddonDialog): подтверждение,
        // которое он вызвал, показывается над его сценой.
        const stage = document.getElementById('addonStage');
        const overStage = !!(stage && !stage.hidden && stage.parentElement);
        const host = overStage ? stage.parentElement : (document.querySelector('.main') || document.body);
        if (!host) return Promise.resolve(false);
        // Один диалог за раз: повторный вызов закрывает предыдущий как «Отмена».
        if (this._confirmDialogDismiss) this._confirmDialogDismiss(false);

        return new Promise((resolve) => {
            const previousFocus = document.activeElement;
            const overlay = document.createElement('div');
            overlay.className = `coin-transfer-modal confirm-dialog${overStage ? ' is-over-stage' : ''}`;
            overlay.innerHTML = `
                <div class="coin-transfer-box confirm-dialog-box" role="alertdialog" aria-modal="true"
                     aria-labelledby="confirmDialogTitle" aria-describedby="confirmDialogText">
                    <div class="coin-transfer-head"><h2 id="confirmDialogTitle"></h2></div>
                    <p class="confirm-dialog-text" id="confirmDialogText"></p>
                    <div class="coin-transfer-actions">
                        <button class="btn-flat" type="button" data-confirm-cancel></button>
                        <button class="auth-btn primary${danger ? ' is-danger' : ''}" type="button" data-confirm-ok></button>
                    </div>
                </div>`;
            overlay.querySelector('#confirmDialogTitle').textContent = title || '';
            const textEl = overlay.querySelector('#confirmDialogText');
            textEl.textContent = message;
            textEl.hidden = !message;
            const cancelBtn = overlay.querySelector('[data-confirm-cancel]');
            const okBtn = overlay.querySelector('[data-confirm-ok]');
            cancelBtn.textContent = cancelLabel;
            okBtn.textContent = confirmLabel;

            const onKey = (e) => {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    finish(false);
                    return;
                }
                if (e.key === 'Tab') {
                    // Фокус не уходит за диалог.
                    const order = [cancelBtn, okBtn];
                    const idx = order.indexOf(document.activeElement);
                    e.preventDefault();
                    order[(idx + (e.shiftKey ? order.length - 1 : 1)) % order.length].focus();
                }
            };
            const finish = (result) => {
                if (this._confirmDialogDismiss !== finish) return;
                this._confirmDialogDismiss = null;
                document.removeEventListener('keydown', onKey, true);
                overlay.remove();
                try { previousFocus?.focus?.(); } catch (e) { /* элемента уже нет */ }
                resolve(result);
            };
            this._confirmDialogDismiss = finish;

            cancelBtn.addEventListener('click', () => finish(false));
            okBtn.addEventListener('click', () => finish(true));
            overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(false); });
            document.addEventListener('keydown', onKey, true);
            host.appendChild(overlay);
            // По умолчанию в фокусе безопасная кнопка: случайный Enter ничего не удалит.
            cancelBtn.focus();
        });
    }

    /**
     * Диалог с полем ввода (пароль перед сменой ключей аккаунта — account_keys.js).
     * @returns {Promise<string|null>} введённое значение или null при отмене.
     */
    promptAction({ title, message = '', placeholder = '', inputType = 'password', confirmLabel = 'Продолжить', cancelLabel = 'Отмена' } = {}) {
        const host = document.querySelector('.main') || document.body;
        if (!host) return Promise.resolve(null);
        if (this._confirmDialogDismiss) this._confirmDialogDismiss(false);
        return new Promise((resolve) => {
            const previousFocus = document.activeElement;
            const overlay = document.createElement('div');
            overlay.className = 'coin-transfer-modal confirm-dialog';
            overlay.innerHTML = `
                <form class="coin-transfer-box confirm-dialog-box" role="dialog" aria-modal="true" novalidate
                      aria-labelledby="promptDialogTitle">
                    <div class="coin-transfer-head"><h2 id="promptDialogTitle"></h2></div>
                    <p class="confirm-dialog-text" data-prompt-text></p>
                    <input class="settings-input confirm-dialog-input" data-prompt-input autocomplete="current-password" maxlength="128">
                    <div class="coin-transfer-actions">
                        <button class="btn-flat" type="button" data-confirm-cancel></button>
                        <button class="auth-btn primary" type="submit" data-confirm-ok></button>
                    </div>
                </form>`;
            overlay.querySelector('#promptDialogTitle').textContent = title || '';
            const textEl = overlay.querySelector('[data-prompt-text]');
            textEl.textContent = message;
            textEl.hidden = !message;
            const input = overlay.querySelector('[data-prompt-input]');
            input.type = inputType;
            input.placeholder = placeholder;
            input.setAttribute('aria-label', placeholder || title || '');
            overlay.querySelector('[data-confirm-cancel]').textContent = cancelLabel;
            overlay.querySelector('[data-confirm-ok]').textContent = confirmLabel;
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
            overlay.querySelector('[data-confirm-cancel]').addEventListener('click', () => finish(null));
            overlay.querySelector('form').addEventListener('submit', (e) => {
                e.preventDefault();
                finish(String(input.value || ''));
            });
            overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(null); });
            document.addEventListener('keydown', onKey, true);
            host.appendChild(overlay);
            this.focusSheetField(input);
        });
    }

    /**
     * Показать секрет один раз (ключ восстановления): крупно, с копированием.
     * @returns {Promise<void>} после «Я сохранил».
     */
    showSecretDialog({ title, message = '', secret = '', doneLabel = 'Я сохранил' } = {}) {
        const host = document.querySelector('.main') || document.body;
        if (!host) return Promise.resolve();
        if (this._confirmDialogDismiss) this._confirmDialogDismiss(false);
        return new Promise((resolve) => {
            const previousFocus = document.activeElement;
            const overlay = document.createElement('div');
            overlay.className = 'coin-transfer-modal confirm-dialog';
            overlay.innerHTML = `
                <div class="coin-transfer-box confirm-dialog-box secret-dialog-box" role="dialog" aria-modal="true"
                     aria-labelledby="secretDialogTitle">
                    <div class="coin-transfer-head"><h2 id="secretDialogTitle"></h2></div>
                    <p class="confirm-dialog-text" data-secret-text></p>
                    <code class="secret-dialog-code" data-secret-code></code>
                    <div class="coin-transfer-actions">
                        <button class="btn-flat" type="button" data-secret-copy>Скопировать</button>
                        <button class="auth-btn primary" type="button" data-secret-done></button>
                    </div>
                </div>`;
            overlay.querySelector('#secretDialogTitle').textContent = title || '';
            const textEl = overlay.querySelector('[data-secret-text]');
            textEl.textContent = message;
            textEl.hidden = !message;
            overlay.querySelector('[data-secret-code]').textContent = secret;
            const copyBtn = overlay.querySelector('[data-secret-copy]');
            const doneBtn = overlay.querySelector('[data-secret-done]');
            doneBtn.textContent = doneLabel;
            const finish = () => {
                if (this._confirmDialogDismiss !== finish) return;
                this._confirmDialogDismiss = null;
                overlay.remove();
                try { previousFocus?.focus?.(); } catch (e) { /* элемента уже нет */ }
                resolve();
            };
            this._confirmDialogDismiss = finish;
            copyBtn.addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(secret);
                    copyBtn.textContent = 'Скопировано';
                } catch (e) {
                    copyBtn.textContent = 'Не удалось — перепишите вручную';
                }
            });
            doneBtn.addEventListener('click', finish);
            host.appendChild(overlay);
            doneBtn.focus();
        });
    }
});
