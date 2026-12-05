// --- ZaliInterface: экран обновления приложения — обычного и критического. ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Один экран на весь экран, устроенный как экран приостановки аккаунта
// (moderation_notice.js): плитка-значение с версией и шкалой загрузки, группы тоном,
// панель кнопок внизу (каркас .mn). Два режима:
//
//   • обычное обновление — по клику на ярлык в заголовке/хабе, по сбою загрузки, у
//     обязательного — сам. Акцентный цвет; «Позже» и Escape закрывают. У обязательного
//     (`mandatory`) отказа нет, как и раньше, — только «Скрыть» до следующей проверки:
//     запирает приложение лишь критическое;
//   • критическое (`critical`: server/src/updates.rs, `release_sign.py --critical`) —
//     открывается само и не закрывается, пока обновление не установлено. Алый цвет
//     (--critical-rgb): знак, заголовок, точки «нельзя», шкала, главная кнопка.
//
// Пока экран открыт, остальное приложение под `inert`, клавиши мимо слоя гасятся.
// Критический режим ещё и завершает идущий звонок, входящие отклоняются сразу
// (voice_signal.js), а релиз запоминается на устройстве (CRITICAL_UPDATE_STORAGE_KEY):
// перезапуск без сети блокирует так же, а не открывает приложение до ответа сервера.
//
// Блокирует только релиз с действующей подписью разработчиков: неподписанный поставить
// нельзя, и экран без выхода превратился бы в вечный замок от одного ответа сервера.
// Сам флаг `critical` подписью не покрыт — сервер может лишь заставить поставить
// настоящую сборку разработчиков новее текущей, не чужую.
// Браузер/PWA этот экран не видит: там нет апдейтера, веб-клиент всегда свежий.
ZaliMixin(ZaliInterface, class {

    static get CRITICAL_UPDATE_STORAGE_KEY() { return 'zali_critical_update_v1'; }

    // ---- Память устройства (критическое) ----

    saveCriticalUpdate(release) {
        try {
            localStorage.setItem(ZaliInterface.CRITICAL_UPDATE_STORAGE_KEY, JSON.stringify(release));
        } catch (e) { /* хранилище недоступно: блокировка держится до перезапуска */ }
    }

    clearCriticalUpdate() {
        try { localStorage.removeItem(ZaliInterface.CRITICAL_UPDATE_STORAGE_KEY); } catch (e) {}
    }

    /**
     * При запуске: критическое обновление, запомненное прошлым сеансом, блокирует сразу,
     * не дожидаясь сети. Подпись проверяется заново — запись в localStorage не доверена.
     * Живой ответ сервера (checkForAppUpdate) всегда главнее: если он уже пришёл, запись
     * не применяется.
     */
    async restoreCriticalUpdate() {
        if (!this.hasNativeBridge() || !this.nativeSupports('appUpdate')) return false;
        if (this._appUpdateAnswered) return false;
        let saved = null;
        try {
            saved = JSON.parse(localStorage.getItem(ZaliInterface.CRITICAL_UPDATE_STORAGE_KEY) || 'null');
        } catch (e) {
            saved = null;
        }
        if (!saved || typeof saved !== 'object') return false;
        const platform = String(window.__ZALI_NATIVE_PLATFORM || '').trim();
        const current = String(window.__ZALI_NATIVE_APP_VERSION || '').trim();
        const version = String(saved.version || '').trim();
        if (!platform || !current || saved.platform !== platform || !version
            || this.compareVersions(version, current) <= 0) {
            // Уже обновились (или запись с другой платформы) — блокировать нечего.
            this.clearCriticalUpdate();
            return false;
        }
        const release = {
            platform,
            version,
            sha256: String(saved.sha256 || ''),
            downloadUrl: String(saved.downloadUrl || ''),
            signature: String(saved.signature || ''),
        };
        if (!(await this.verifyReleaseSignature(release))) {
            this.clearCriticalUpdate();
            return false;
        }
        if (this._appUpdateAnswered || this.S.updateStatus?.available) return false;
        this.trace(`restoreCriticalUpdate version=${version} current=${current}`);
        this.S.updateStatus = {
            available: true,
            version,
            notes: String(saved.notes || ''),
            patchNotes: this.sanitizePatchNotes(saved.patchNotes),
            downloadUrl: release.downloadUrl,
            sha256: release.sha256,
            signature: release.signature,
            releaseSigned: true,
            mandatory: true,
            critical: true,
            downloading: false,
            progress: 0,
            readyToInstall: false,
            error: '',
        };
        this.renderTitlebarUpdate();
        this.renderHub?.();
        return true;
    }

    criticalUpdateGateActive() {
        return this._updateScreen?.mode === 'critical';
    }

    updateScreenOpen() {
        return !!this._updateScreen;
    }

    // ---- Открыть / закрыть (обычное) ----

    // Вызывается из openUpdateModal: ярлык в заголовке, плитка хаба, сбой загрузки.
    openUpdateScreen() {
        if (!this.S.updateStatus?.available) return;
        this._updateScreenWanted = true;
        this.renderUpdateScreen();
    }

    // «Скрыть» без отказа: загрузка (если идёт) продолжается, ярлык в заголовке остаётся.
    closeUpdateScreen() {
        this._updateScreenWanted = false;
        this.renderUpdateScreen();
    }

    // ---- Вызывается из renderTitlebarUpdate: каждое изменение S.updateStatus ----

    renderUpdateScreen() {
        const status = this.S.updateStatus || {};
        if (!status.available) this._updateScreenWanted = false;
        const mode = status.available && status.critical ? 'critical'
            : (status.available && this._updateScreenWanted ? 'regular' : '');
        if (!mode) {
            this.dismountUpdateScreen();
            return;
        }
        if (!this._updateScreen) this.mountUpdateScreen();
        this.setUpdateScreenMode(mode);
        this.paintUpdateScreen();
    }

    // ---- Содержимое ----

    updateScreenNotes(notes, critical) {
        const lines = String(notes || '').split(/\r?\n/)
            .map(line => line.replace(/^\s*[-•*]\s*/, '').trim())
            .filter(Boolean)
            .slice(0, 8);
        if (lines.length) return lines;
        return [critical
            ? 'Исправление, без которого работать на этой версии небезопасно'
            : 'Исправления и улучшения'];
    }

    /**
     * Патчноут из ответа /api/version → только известные блоки и поля. Сервер уже
     * проверил (updates.rs::normalize_patch_notes), но патчноут не подписан: клиент
     * сам решает, что показывать — текст через esc(), медиа только по имени файла
     * со своего сервера (/release-notes/<имя>), никаких адресов из ответа.
     */
    sanitizePatchNotes(raw) {
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.blocks)) return null;
        const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
        const file = (v, exts) => {
            const name = str(v, 128);
            if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name)) return '';
            return exts.test(name) ? name : '';
        };
        const IMG = /\.(png|jpe?g|webp|gif)$/i;
        const VID = /\.(mp4|webm)$/i;
        const blocks = [];
        for (const b of raw.blocks.slice(0, 80)) {
            const type = b?.type;
            if (type === 'heading' || type === 'text') {
                const text = str(b.text, type === 'heading' ? 200 : 4000);
                if (text) blocks.push({ type, text });
            } else if (type === 'list') {
                const items = (Array.isArray(b.items) ? b.items : []).map(i => str(i, 500)).filter(Boolean).slice(0, 30);
                if (items.length) blocks.push({ type, items });
            } else if (type === 'image') {
                const src = file(b.src, IMG);
                if (src) blocks.push({ type, src, caption: str(b.caption, 300) });
            } else if (type === 'video') {
                const src = file(b.src, VID);
                if (src) blocks.push({ type, src, poster: file(b.poster, IMG), caption: str(b.caption, 300) });
            }
        }
        return blocks.length ? { title: str(raw.title, 160), blocks } : null;
    }

    patchNoteMediaUrl(name) {
        return this.apiUrl(`/release-notes/${encodeURIComponent(name)}`);
    }

    // Текст абзаца: экранирование, переносы строк и **жирное** — больше разметки нет.
    patchNoteInline(text) {
        return this.esc(text)
            .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
            .replace(/\n/g, '<br>');
    }

    patchNoteHTML(patch, version) {
        const caption = (text) => (text ? `<figcaption>${this.esc(text)}</figcaption>` : '');
        const blocks = patch.blocks.map((b) => {
            if (b.type === 'heading') return `<h3>${this.esc(b.text)}</h3>`;
            if (b.type === 'text') return `<p>${this.patchNoteInline(b.text)}</p>`;
            if (b.type === 'list') return `<ul>${b.items.map(i => `<li>${this.patchNoteInline(i)}</li>`).join('')}</ul>`;
            if (b.type === 'image') {
                return `<figure class="cu-patch-media"><img src="${this.esc(this.patchNoteMediaUrl(b.src))}" alt="${this.esc(b.caption || '')}" loading="lazy" decoding="async">${caption(b.caption)}</figure>`;
            }
            if (b.type === 'video') {
                const poster = b.poster ? ` poster="${this.esc(this.patchNoteMediaUrl(b.poster))}"` : '';
                return `<figure class="cu-patch-media"><video src="${this.esc(this.patchNoteMediaUrl(b.src))}"${poster} controls playsinline preload="metadata"></video>${caption(b.caption)}</figure>`;
            }
            return '';
        }).join('');
        return `
                    <article class="cu-patch" aria-label="Патчноут">
                        <h2>${this.esc(patch.title || `Что нового в ${version}`)}</h2>
                        ${blocks}
                    </article>`;
    }

    // Каркас экрана: заголовок, группы, патчноут. Перестраивается только при смене
    // режима или содержимого релиза — иначе каждый шаг загрузки пересоздавал бы видео
    // патчноута и сбрасывал его посреди просмотра. Живые части — в data-us-* (ниже).
    updateScreenSkeleton(status, mode) {
        const critical = mode === 'critical';
        const current = String(window.__ZALI_NATIVE_APP_VERSION || '').trim();
        const patch = status.patchNotes || null;
        const title = critical ? 'Критически Важное Обновление' : 'Доступно обновление';
        const lede = critical
            ? `В версии ${current || 'на этом устройстве'} найдена проблема, с которой работать небезопасно. Пока обновление не установлено, приложение заблокировано.`
            : (status.mandatory
                ? `Версия ${status.version} обязательна: без неё приложение может работать неправильно.`
                : `Версия ${status.version} готова. Она скачается в фоне — переписку можно продолжать, установка займёт перезапуск.`);
        const blocked = [
            'Читать и отправлять сообщения',
            'Звонить и заходить в голосовые каналы',
            'Открывать Хаб, настройки и аддоны',
        ];
        // Короткий список — когда он есть или когда патчноута нет вовсе; иначе статья
        // ниже и есть «что нового».
        const showNotes = !!String(status.notes || '').trim() || !patch;
        const side = (showNotes ? this.modNoticeListHTML(critical ? 'Что исправлено' : 'Что нового', this.updateScreenNotes(status.notes, critical), 'allowed') : '')
            + (critical ? this.modNoticeListHTML('До обновления нельзя', blocked, 'blocked') : '');
        const note = critical
            ? 'Обновление подписано разработчиками и проверяется перед установкой.'
            : (status.releaseSigned
                ? 'Подписано разработчиками. Ярлык обновления остаётся в заголовке окна.'
                : 'Установить можно только сборку, подписанную разработчиками.');
        return `
            <div class="mn-scroll">
                <div class="mn-wrap">
                    <header class="mn-hero">
                        <span class="sup-tile sup-tile--hero mn-sign cu-sign" aria-hidden="true">${this.zaliSign(critical ? 'update-critical' : 'update')}</span>
                        <div class="mn-hero-copy">
                            <h1 id="updateScreenTitle">${this.esc(title)}</h1>
                            <p id="updateScreenLede">${this.esc(lede)}</p>
                        </div>
                    </header>
                    <div class="mn-grid${side ? '' : ' is-single'}">
                        <div class="mn-col">
                            <section class="mn-term" aria-label="Новая версия" data-us-term></section>
                            <div class="cu-error-slot" data-us-error></div>
                        </div>
                        ${side ? `<div class="mn-col">${side}</div>` : ''}
                    </div>
                    ${patch ? this.patchNoteHTML(patch, status.version || '') : ''}
                </div>
            </div>
            <footer class="mn-bar">
                <div class="mn-bar-inner">
                    <p class="mn-bar-note">${this.esc(note)}</p>
                    <div class="mn-actions" data-us-actions></div>
                </div>
            </footer>`;
    }

    updateScreenTermHTML(status, mode) {
        const current = String(window.__ZALI_NATIVE_APP_VERSION || '').trim();
        const progress = Math.round((status.progress || 0) * 100);
        let state = mode === 'critical' ? 'Нужно установить' : 'Готово к загрузке';
        if (status.readyToInstall) state = 'Загружено — осталось установить';
        else if (status.downloading) state = `Загружается — ${progress}%`;
        const showMeter = status.downloading || status.readyToInstall;
        return `
                                <span class="mn-term-label">Новая версия</span>
                                <strong class="mn-term-value">${this.esc(status.version || '')}</strong>
                                <span class="mn-term-meta">${this.esc(current ? `Сейчас установлена ${current}` : 'Подписана разработчиками ZaliMessenger')}</span>
                                <div class="cu-meter${showMeter ? '' : ' is-idle'}" role="progressbar" aria-label="Загрузка обновления" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${this.esc(String(progress))}">
                                    <i style="width:${this.esc(String(status.readyToInstall ? 100 : progress))}%"></i>
                                </div>
                                <span class="cu-state">${this.esc(state)}</span>`;
    }

    updateScreenErrorHTML(status) {
        if (!status.error) return '';
        return `
                            <section class="cu-error" role="alert">
                                <strong>Не получилось</strong>
                                <span>${this.esc(status.error)}</span>
                            </section>`;
    }

    updateScreenActionsHTML(status, mode) {
        const critical = mode === 'critical';
        const progress = Math.round((status.progress || 0) * 100);
        let primary = 'Обновить';
        let primaryDisabled = false;
        if (status.readyToInstall) {
            primary = 'Перезапустить и установить';
        } else if (status.downloading) {
            primary = `Загрузка… ${progress}%`;
            primaryDisabled = true;
        } else if (status.error) {
            primary = 'Повторить';
        }
        // Неподписанный релиз (только обычный режим) поставить нельзя — главной кнопки нет.
        if (!status.releaseSigned && !status.readyToInstall) primary = '';
        // Ручная загрузка — выход, когда автоматическая установка не удаётся: иначе
        // критический экран без кнопки закрытия стал бы тупиком.
        const manual = !!status.error && !!status.downloadUrl && this.nativeSupports('openExternalUrl');
        // Закрыть можно только обычный: «Позже» — отказ от этой версии; «Скрыть» — без
        // отказа: у обязательного и когда загрузка уже идёт или готова (она не отменяется).
        let dismiss = '';
        if (!critical) {
            dismiss = status.mandatory || status.downloading || status.readyToInstall ? 'Скрыть' : 'Позже';
        }
        return (dismiss ? `<button class="btn-flat" type="button" data-update-dismiss>${this.esc(dismiss)}</button>` : '')
            + (manual ? '<button class="btn-flat" type="button" data-update-manual>Скачать вручную</button>' : '')
            + (primary ? `<button class="auth-btn primary" type="button" data-update-primary${primaryDisabled ? ' disabled' : ''}>${this.esc(primary)}</button>` : '');
    }

    // ---- Слой ----

    mountUpdateScreen() {
        const host = document.body;
        if (!host || this._updateScreen) return;
        const layer = document.createElement('div');
        layer.className = 'mn cu';
        layer.setAttribute('role', 'alertdialog');
        layer.setAttribute('aria-modal', 'true');
        layer.setAttribute('aria-labelledby', 'updateScreenTitle');
        layer.setAttribute('aria-describedby', 'updateScreenLede');

        const screen = { layer, mode: '', inerted: [], previousFocus: document.activeElement };
        // Слой ловит клавиши раньше всех (window, фаза захвата): горячие клавиши
        // приложения под ним не срабатывают. Escape закрывает только то, что можно закрыть.
        screen.onKey = (e) => {
            if (e.key === 'Tab') {
                const order = [...layer.querySelectorAll('video[controls], button:not([disabled])')];
                e.preventDefault();
                e.stopPropagation();
                if (!order.length) return;
                const idx = order.indexOf(document.activeElement);
                order[(idx + (e.shiftKey ? order.length - 1 : 1)) % order.length].focus();
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (this.updateScreenDismissible()) this.dismissUpdateScreen();
                return;
            }
            if (!layer.contains(e.target)) {
                e.preventDefault();
                e.stopPropagation();
            }
        };
        layer.addEventListener('click', (e) => {
            if (e.target.closest('[data-update-dismiss]')) {
                this.dismissUpdateScreen();
                return;
            }
            if (e.target.closest('[data-update-manual]')) {
                this.openExternalLink(this.S.updateStatus?.downloadUrl || '');
                return;
            }
            if (!e.target.closest('[data-update-primary]')) return;
            if (this.S.updateStatus?.downloading) return;
            // «Повторить» после сбоя загрузки: acceptAppUpdate сам сбросит ошибку.
            void this.acceptAppUpdate();
        });
        window.addEventListener('keydown', screen.onKey, true);
        // Картинка или видео патчноута не загрузились (нет сети, файл убрали) — прячем
        // рамку целиком, а не оставляем значок битой картинки. `error` не всплывает.
        layer.addEventListener('error', (e) => {
            e.target?.closest?.('.cu-patch-media')?.classList.add('is-broken');
        }, true);

        // Всё остальное — недоступно и для мыши, и для фокуса, и для чтения с экрана.
        for (const el of [...host.children]) {
            if (el === layer || el.inert) continue;
            el.inert = true;
            screen.inerted.push(el);
        }
        this._updateScreen = screen;
        host.appendChild(layer);
    }

    setUpdateScreenMode(mode) {
        const screen = this._updateScreen;
        if (!screen || screen.mode === mode) return;
        screen.mode = mode;
        screen.layer.dataset.mode = mode;
        this.trace(`updateScreen mode=${mode} version=${this.S.updateStatus?.version || ''}`);
        if (mode !== 'critical') return;
        // Идущий звонок завершается: под замком его не положить и не увидеть.
        if (String(this.voice?.roomId || '').trim()) {
            void this.leaveVoiceRoom?.({ outcome: 'completed' })?.catch?.(() => {});
        }
    }

    updateScreenDismissible() {
        return this._updateScreen?.mode === 'regular';
    }

    // «Позже» — отказ от этой версии (declineAppUpdate); «Скрыть» — просто закрыть.
    dismissUpdateScreen() {
        if (!this.updateScreenDismissible()) return;
        const status = this.S.updateStatus || {};
        if (status.mandatory || status.downloading || status.readyToInstall) this.closeUpdateScreen();
        else this.declineAppUpdate();
    }

    paintUpdateScreen() {
        const screen = this._updateScreen;
        if (!screen) return;
        const status = this.S.updateStatus || {};
        const hadFocus = screen.layer.contains(document.activeElement);
        const key = JSON.stringify([screen.mode, status.version, !!status.mandatory, !!status.releaseSigned,
            String(status.notes || ''), status.patchNotes || null]);
        if (screen.skeletonKey !== key) {
            screen.skeletonKey = key;
            screen.layer.innerHTML = this.updateScreenSkeleton(status, screen.mode);
        }
        const q = (sel) => screen.layer.querySelector(sel);
        this.setHTMLIfChanged(q('[data-us-term]'), this.updateScreenTermHTML(status, screen.mode));
        this.setHTMLIfChanged(q('[data-us-error]'), this.updateScreenErrorHTML(status));
        this.setHTMLIfChanged(q('[data-us-actions]'), this.updateScreenActionsHTML(status, screen.mode));
        // Перерисовка заменяет кнопки — фокус возвращается на главную (или первую).
        if (!hadFocus || !screen.layer.contains(document.activeElement)) {
            (q('[data-update-primary]:not([disabled])') || q('.mn-actions button'))?.focus({ preventScroll: true });
        }
    }

    dismountUpdateScreen() {
        const screen = this._updateScreen;
        if (!screen) return;
        this._updateScreen = null;
        window.removeEventListener('keydown', screen.onKey, true);
        for (const el of screen.inerted) el.inert = false;
        screen.layer.remove();
        try { screen.previousFocus?.focus?.(); } catch (e) { /* элемента уже нет */ }
        this.trace('updateScreen closed');
    }
});
