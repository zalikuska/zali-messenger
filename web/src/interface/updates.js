// --- ZaliInterface: Встроенный апдейтер клиента. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    // --- App updates (нативные оболочки macOS/Windows/Android — см. nativeSupports('appUpdate')) ---

    updateDeclinedStorageKey() {
        return 'zali_update_declined_version';
    }

    updateInstallAttemptsStorageKey() {
        return 'zali_update_install_attempts_v1';
    }

    // An install that silently doesn't take (Windows: the new .exe cannot be copied
    // over an installation in Program Files without elevation — the old binary is
    // restarted and the reason goes to updates/install.log) leaves the client on the
    // previous version, so the very next login finds the same "newer" release and
    // opens the same modal again. That is an unbreakable loop from the user's side:
    // accepting is what triggers it. Counting attempts per version turns the second
    // failure into a visible error instead of a third prompt.
    loadUpdateInstallAttempts() {
        try {
            const parsed = JSON.parse(localStorage.getItem(this.updateInstallAttemptsStorageKey()) || '{}');
            return {
                version: String(parsed?.version || ''),
                count: Number(parsed?.count) || 0,
            };
        } catch (e) {
            return { version: '', count: 0 };
        }
    }

    recordUpdateInstallAttempt(version) {
        const target = String(version || '').trim();
        if (!target) return;
        const previous = this.loadUpdateInstallAttempts();
        const next = {
            version: target,
            count: previous.version === target ? previous.count + 1 : 1,
        };
        try {
            localStorage.setItem(this.updateInstallAttemptsStorageKey(), JSON.stringify(next));
        } catch (e) {}
    }

    // Установка не началась вовсе (Android: нет разрешения ставить приложения, и
    // открылись настройки) — такая попытка не должна приближать «установка не
    // срабатывает» после второго раза.
    forgetUpdateInstallAttempt(version) {
        const previous = this.loadUpdateInstallAttempts();
        if (previous.version !== String(version || '').trim() || previous.count <= 0) return;
        try {
            localStorage.setItem(this.updateInstallAttemptsStorageKey(), JSON.stringify({ ...previous, count: previous.count - 1 }));
        } catch (e) {}
    }

    clearUpdateInstallAttempts() {
        try { localStorage.removeItem(this.updateInstallAttemptsStorageKey()); } catch (e) {}
    }

    // --- Каналы обновлений: какие сборки разрешено предлагать и скачивать ---

    updateChannelsStorageKey() {
        return 'zali_update_channels_v1';
    }

    // 'a' | 'b' | 'r' — по схеме версии (см. parseAppVersion); числовые легаси-версии — релиз.
    updateChannelOf(version) {
        return ['a', 'b', 'r'][this.parseAppVersion(version).channel] || 'r';
    }

    // Без явного выбора: каналы не ниже того, на котором работает сама сборка
    // (бета-сборка получает беты и релизы, но не альфы); релиз разрешён всегда.
    defaultUpdateChannels() {
        const current = this.parseAppVersion(String(window.__ZALI_NATIVE_APP_VERSION || '')).channel;
        return { a: current <= 0, b: current <= 1, r: true };
    }

    loadUpdateChannels() {
        const fallback = this.defaultUpdateChannels();
        try {
            const parsed = JSON.parse(localStorage.getItem(this.updateChannelsStorageKey()) || 'null');
            if (!parsed || typeof parsed !== 'object') return fallback;
            return {
                a: typeof parsed.a === 'boolean' ? parsed.a : fallback.a,
                b: typeof parsed.b === 'boolean' ? parsed.b : fallback.b,
                r: typeof parsed.r === 'boolean' ? parsed.r : fallback.r,
            };
        } catch (e) {
            return fallback;
        }
    }

    updateChannelAllowed(version) {
        return !!this.loadUpdateChannels()[this.updateChannelOf(version)];
    }

    saveUpdateChannel(channel, enabled) {
        if (!['a', 'b', 'r'].includes(channel)) return;
        const next = { ...this.loadUpdateChannels(), [channel]: !!enabled };
        try { localStorage.setItem(this.updateChannelsStorageKey(), JSON.stringify(next)); } catch (e) {}
        this.applyUpdateChannelsUi();
        // Применить сразу: ярлык вверху появляется или исчезает без перезапуска.
        void this.checkForAppUpdate();
    }

    applyUpdateChannelsUi() {
        const channels = this.loadUpdateChannels();
        for (const [id, key] of [['inputUpdateAlpha', 'a'], ['inputUpdateBeta', 'b'], ['inputUpdateRelease', 'r']]) {
            const el = document.getElementById(id);
            if (el) el.checked = !!channels[key];
        }
    }

    // Надпись «ZaliMessenger» в заголовке окна — она же и уведомление об обновлении:
    // «Доступно обновление» (красная alpha / жёлтая beta / лаймовая release), при
    // скачивании «Загрузка… N%» тем же цветом, после — «Установить обновление».
    renderTitlebarUpdate() {
        // Экран обновления (update_screen.js) — первым: на телефоне заголовка окна может не быть.
        this.renderUpdateScreen?.();
        const el = document.getElementById('tbBrand');
        if (!el) return;
        const status = this.S.updateStatus || {};
        if (!status.available) {
            el.textContent = 'ZaliMessenger';
            el.className = 'tb-brand';
            el.removeAttribute('data-channel');
            // Без обновления клик открывает состояние соединения (connection_info.js).
            el.setAttribute('role', 'button');
            el.setAttribute('aria-haspopup', 'true');
            el.setAttribute('tabindex', '0');
            el.title = 'Состояние соединения';
            this.renderUpdateStrip();
            return;
        }
        const channel = status.critical ? 'critical' : this.updateChannelOf(status.version);
        // Критическое — своей алой надписью (update_screen.js закрывает приложение экраном).
        let text = status.critical ? 'Критически Важное Обновление' : 'Доступно обновление';
        let hint = `Версия ${status.version}: нажмите, чтобы посмотреть и обновить`;
        if (status.readyToInstall) {
            text = 'Установить обновление';
            hint = 'Загружено — нажмите, чтобы установить';
        } else if (status.downloading) {
            text = `Загрузка… ${Math.round((status.progress || 0) * 100)}%`;
            hint = `Скачиваем версию ${status.version}`;
        } else if (status.error) {
            hint = status.error;
        }
        el.className = `tb-brand is-update${status.critical ? ' is-critical' : ''}${status.downloading ? ' is-downloading' : ''}`;
        el.setAttribute('data-channel', channel);
        el.setAttribute('role', 'button');
        el.removeAttribute('aria-haspopup');
        el.setAttribute('tabindex', '0');
        el.title = hint;
        if (el.textContent !== text) el.textContent = text;
        this.renderUpdateStrip();
    }

    // Полоса обновления для телефона: титлбара там нет, и обновление было видно только
    // в хабе. Стоит в том же месте, что полоса звонка, и уступает ей — две полосы
    // подряд съели бы пол-экрана. На десктопе её прячет CSS (там ярлык в титлбаре).
    // «Доступно» можно смахнуть крестиком до перезапуска; загрузку и готовность — нельзя:
    // иначе человек не узнает, что обновление скачано.
    renderUpdateStrip() {
        const strip = document.getElementById('updateStrip');
        if (!strip) return;
        const main = strip.parentElement;
        const status = this.S.updateStatus || {};
        const callStrip = !!main?.classList.contains('has-call-strip');
        const dismissed = !!status.available && !status.downloading && !status.readyToInstall
            && !status.error && this._updateStripDismissed === status.version;
        const show = !!status.available && !callStrip && !dismissed;
        main?.classList.toggle('has-update-strip', show);
        strip.hidden = !show;
        if (!show) {
            delete strip.dataset.state;
            return;
        }
        let state = 'available';
        let text = `Обновление ${status.version}`;
        let action = 'Обновить';
        if (status.readyToInstall) {
            state = 'ready';
            text = 'Обновление загружено';
            action = 'Установить';
        } else if (status.downloading) {
            state = 'downloading';
            text = `Загрузка… ${Math.round((status.progress || 0) * 100)}%`;
            action = '';
        } else if (status.error) {
            state = 'error';
            text = 'Не удалось обновить';
            action = 'Подробнее';
        }
        strip.dataset.state = state;
        strip.style.setProperty('--update-progress', `${Math.round((status.progress || 0) * 100)}%`);
        const html = `<button type="button" class="update-strip-main" id="updateStripMain">`
            + `<span class="update-strip-text">${this.esc(text)}</span>`
            + (action ? `<span class="update-strip-action">${this.esc(action)}</span>` : '')
            + `</button>`
            + (state === 'available' ? `<button type="button" class="update-strip-close" id="updateStripClose" aria-label="Скрыть">×</button>` : '');
        if (html !== this._updateStripHtml) {
            strip.innerHTML = html;
            this._updateStripHtml = html;
        }
    }

    handleUpdateStripClick(e) {
        if (e.target.closest('#updateStripClose')) {
            this._updateStripDismissed = this.S.updateStatus?.version || '';
            this.renderUpdateStrip();
            return;
        }
        if (!e.target.closest('#updateStripMain')) return;
        // «Подробнее» при ошибке и неподписанный релиз — модалка; остальное — как клик по ярлыку.
        if (this.S.updateStatus?.error) this.openUpdateModal();
        else this.handleTitlebarUpdateClick();
    }

    // Клик по ярлыку (и по полосе на телефоне) — экран обновления.
    handleTitlebarUpdateClick() {
        const status = this.S.updateStatus || {};
        if (!status.available) return;
        // Экран обновления (update_screen.js): версия, что нового, загрузка и установка —
        // там же. Раньше клик сразу качал в фоне, и узнать, что за версия, было негде.
        this.openUpdateModal();
    }

    // App version scheme: MAJOR.MINOR{a|b|r}BUILD[.K], e.g. "0.2b9" or "0.2a48.1" (r=release >
    // b=beta > a=alpha at the same MAJOR.MINOR). Falls back to plain dotted
    // numeric versions (e.g. legacy "1.1.3") for compatibility with whatever the
    // server already has published in app_releases — those are treated as the
    // top ("release") channel so they compare purely by major.minor.patch.
    parseAppVersion(v) {
        const str = String(v || '').trim();
        const channeled = str.match(/^(\d+)\.(\d+)([abr])(\d+)(?:\.(\d+))?$/i);
        if (channeled) {
            const channelRank = { a: 0, b: 1, r: 2 };
            return {
                major: parseInt(channeled[1], 10) || 0,
                minor: parseInt(channeled[2], 10) || 0,
                channel: channelRank[channeled[3].toLowerCase()],
                build: parseInt(channeled[4], 10) || 0,
                sub: parseInt(channeled[5], 10) || 0,
            };
        }
        const parts = str.split('.').map(n => parseInt(n, 10) || 0);
        return {
            major: parts[0] || 0,
            minor: parts[1] || 0,
            channel: 2,
            build: parts[2] || 0,
            sub: 0,
        };
    }

    compareVersions(a, b) {
        const va = this.parseAppVersion(a);
        const vb = this.parseAppVersion(b);
        if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
        if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
        if (va.channel !== vb.channel) return va.channel > vb.channel ? 1 : -1;
        if (va.build !== vb.build) return va.build > vb.build ? 1 : -1;
        if (va.sub !== vb.sub) return va.sub > vb.sub ? 1 : -1;
        return 0;
    }

    isNewSchemeVersion(v) {
        return /^\d+\.\d+[abr]\d+(?:\.\d+)?$/i.test(String(v || '').trim());
    }

    // Unix-seconds cutoff for the one-time version-scheme migration: the
    // "1.1.4" release (first published 2026-07-27) exists only so pre-migration
    // clients (running the OLD compareVersions, which just splits on "." and
    // compares numbers) see a numeric bump and update — its actual bundled code
    // is build 0.2b9. Once a client is running that new code (and so already
    // understands MAJOR.MINOR{a|b|r}BUILD), a plain-numeric "latest" published
    // at or before this cutoff is that same legacy compatibility bump, not a
    // real newer release — comparing it via major-number alone (1 > 0) would
    // otherwise look newer than 0.2b9 forever and loop the update prompt.
    // Deliberately set days out (not pinned to that release's exact
    // publishedAt) — republishing "1.1.4" to fix e.g. its sha256 bumps
    // publishedAt each time, which would slip past an exact-timestamp cutoff.
    // Real post-migration releases (version matching the new scheme, or
    // published well after this date) are compared normally regardless.
    static VERSION_SCHEME_MIGRATION_CUTOFF_UNIX = 1785542400; // 2026-08-01T00:00:00Z

    /**
     * Подпись релиза. `/api/version` отдаёт ссылку и SHA-256 одним ответом, и
     * скомпрометированный сервер подменил бы оба: без независимой подписи
     * апдейтер раздавал бы чужой бинарник всем клиентам. Поэтому клиент требует
     * подпись официального ключа (публичная часть вшита в приложение) над
     * платформой, версией, SHA-256 и ссылкой — формат `release_signature_message`
     * в server/src/updates.rs и scripts/release_sign.py.
     */
    async verifyReleaseSignature({ platform, version, sha256, downloadUrl, signature }) {
        const sig = String(signature || '').trim();
        if (!sig || !downloadUrl || !sha256 || !version) return false;
        const message = `zali-release-sig:v1\n${platform}\n${version}\n${String(sha256).trim().toLowerCase()}\n${downloadUrl}`;
        return window.ZaliAddonFormat.verifyOfficialMessage(message, sig);
    }

    // Возвращает true, только если сервер дал определённый ответ о версии.
    // Любой сбой по-прежнему глотается молча — ручной проверке из настроек
    // (checkForAppUpdateFromSettings) нужно отличить его от «версия последняя».
    async checkForAppUpdate() {
        if (!this.hasNativeBridge() || !this.nativeSupports('appUpdate')) return;
        const platform = String(window.__ZALI_NATIVE_PLATFORM || '').trim();
        const currentVersion = String(window.__ZALI_NATIVE_APP_VERSION || '').trim();
        if (!platform || !currentVersion) return;
        this._lastAppUpdateCheckAt = Date.now();
        try {
            // Сервер хранит последнюю сборку КАЖДОГО канала и отдаёт самую новую среди
            // запрошенных, так что выключенная alpha не мешает получить свежий release.
            const allowed = Object.entries(this.loadUpdateChannels()).filter(([, on]) => on).map(([id]) => id);
            // Все каналы выключены — обычные обновления не предлагаются, но критическое
            // release-канала отключением не обойти: спрашиваем его и берём только критическое.
            const requested = allowed.length ? allowed : ['r'];
            const res = await this.apiFetch(`/api/version?platform=${encodeURIComponent(platform)}&channels=${requested.join(',')}`);
            // 404 — в разрешённых каналах ничего не опубликовано: это не сбой, обновления нет.
            if (res.status === 404) {
                this._appUpdateAnswered = true;
                this.clearCriticalUpdate();
                this.S.updateStatus = null;
                this.renderTitlebarUpdate();
                this.renderHub();
                return true;
            }
            if (!res.ok) return;
            const data = await res.json();
            // Определённый ответ сервера: запомненное с прошлого запуска (restoreCriticalUpdate)
            // больше не применяется, ниже статус и запись пересобираются по нему.
            this._appUpdateAnswered = true;
            const critical = !!data?.critical;
            const latestVersion = String(data?.version || '').trim();
            const publishedAt = Number(data?.publishedAt) || 0;
            const isLegacyMigrationBump = latestVersion
                && !this.isNewSchemeVersion(latestVersion)
                && publishedAt > 0
                && publishedAt <= ZaliInterface.VERSION_SCHEME_MIGRATION_CUTOFF_UNIX;
            if (isLegacyMigrationBump && this.isNewSchemeVersion(currentVersion)) {
                return true;
            }
            if (!latestVersion || this.compareVersions(latestVersion, currentVersion) <= 0) {
                // We are running it — any earlier failed-install bookkeeping is stale.
                this.clearUpdateInstallAttempts();
                this.clearCriticalUpdate();
                this.S.updateStatus = null;
                this.renderTitlebarUpdate();
                return true;
            }
            // Канал выключен в настройках — обновление не предлагается и не скачивается.
            // Критическое — исключение: блокировку нельзя снять галочкой канала.
            if (!critical && (!allowed.length || !this.updateChannelAllowed(latestVersion))) {
                this.clearCriticalUpdate();
                this.trace(`checkForAppUpdate channel disabled version=${latestVersion}`);
                this.S.updateStatus = null;
                this.renderTitlebarUpdate();
                this.renderHub();
                return true;
            }
            // Reaching here after having already installed this exact version means the
            // install did not take. Keep the update reachable from the Hub, but stop
            // reopening the modal on every login.
            const attempts = this.loadUpdateInstallAttempts();
            const installKeepsFailing = attempts.version === latestVersion && attempts.count >= 2;
            const releaseSigned = await this.verifyReleaseSignature({
                platform,
                version: latestVersion,
                sha256: String(data?.sha256 || ''),
                downloadUrl: String(data?.downloadUrl || ''),
                signature: data?.signature,
            });
            if (!releaseSigned) {
                this.trace(`checkForAppUpdate unsigned release version=${latestVersion}`);
            }
            // Блокирует только подписанный релиз: неподписанный поставить нельзя, и экран
            // без выхода стал бы вечным замком по одному слову сервера.
            const blocking = critical && releaseSigned;
            // Ниже минимальной поддерживаемой версии обновление обязательно, даже если
            // последний релиз необязательный: иначе пропустивший обязательную сборку
            // получил бы «Позже» вместо неё (сервер: app_min_supported).
            const minSupported = String(data?.minSupported || '').trim();
            const belowMin = !!minSupported && this.compareVersions(currentVersion, minSupported) < 0;
            // Патчноут (картинки, видео, текст) — экран обновления, update_screen.js.
            const patchNotes = this.sanitizePatchNotes?.(data?.patchNotes) || null;
            if (blocking) {
                this.saveCriticalUpdate({
                    platform,
                    version: latestVersion,
                    notes: String(data?.notes || ''),
                    patchNotes,
                    downloadUrl: String(data?.downloadUrl || ''),
                    sha256: String(data?.sha256 || ''),
                    signature: String(data?.signature || ''),
                });
            } else {
                if (critical) this.trace(`checkForAppUpdate critical release not signed version=${latestVersion}: not blocking`);
                this.clearCriticalUpdate();
            }
            this.S.updateStatus = {
                available: true,
                version: latestVersion,
                notes: String(data?.notes || ''),
                patchNotes,
                // Без подписи ссылка не выдаётся вовсе: acceptAppUpdate нечего качать.
                downloadUrl: releaseSigned ? String(data?.downloadUrl || '') : '',
                sha256: String(data?.sha256 || ''),
                signature: String(data?.signature || ''),
                releaseSigned,
                mandatory: !!data?.mandatory || blocking || belowMin,
                critical: blocking,
                downloading: false,
                progress: 0,
                readyToInstall: false,
                error: !releaseSigned
                    ? `Обновление ${latestVersion} не подписано разработчиками, поэтому не будет установлено автоматически. Дождитесь исправленной сборки или скачайте приложение заново с официального сайта.`
                    : installKeepsFailing
                    ? (platform === 'android'
                        ? `Обновление ${latestVersion} уже устанавливалось, но версия не сменилась. Если установщик сообщил «Приложение не установлено», APK подписан другим ключом — установите его вручную.`
                        : `Обновление ${latestVersion} уже устанавливалось, но версия не сменилась. Установите его вручную (на Windows — запустите приложение от имени администратора либо скачайте .exe по ссылке ниже).`)
                    : '',
            };
            this.renderHub();
            this.renderTitlebarUpdate();
            // Критическое: экран блокировки уже показан (renderTitlebarUpdate) — окно не нужно.
            if (blocking) return true;
            if (installKeepsFailing) {
                this.trace(`checkForAppUpdate install keeps failing version=${latestVersion} attempts=${attempts.count}`);
                return true;
            }
            // Обычное обновление — только ярлык в заголовке (без модалки). Обязательное
            // отказом не закрыть, поэтому оно по-прежнему открывается окном.
            if (this.S.updateStatus.mandatory) this.openUpdateModal();
            return true;
        } catch (e) {
            this.trace(`checkForAppUpdate failed err=${e?.message || e}`);
        }
    }

    // Событие сервера `app_release`: вышла новая сборка какой-то платформы. Подпись и
    // ссылку клиент берёт не из события, а из /api/version (checkForAppUpdate), так что
    // подделанный кадр максимум вызовет лишнюю проверку. Сдвиг до нескольких секунд —
    // чтобы тысяча клиентов не пришла за ответом в одну и ту же секунду.
    handleAppReleaseRealtime(payload) {
        if (!this.hasNativeBridge() || !this.nativeSupports('appUpdate')) return;
        if (!this.S.session?.token) return;
        const platform = String(window.__ZALI_NATIVE_PLATFORM || '').trim();
        const eventPlatform = String(payload?.platform || '').trim().toLowerCase();
        if (eventPlatform && platform && eventPlatform !== platform.toLowerCase()) return;
        this.scheduleAppUpdateCheck(Math.random() * 4000, String(payload?.version || ''));
    }

    // Переподключение сокета: не чаще раза в 10 минут — обрыв Wi-Fi не должен
    // превращаться в запрос на каждый реконнект.
    checkForAppUpdateOnReconnect() {
        if (!this.hasNativeBridge() || !this.nativeSupports('appUpdate')) return;
        if (!this.S.session?.token) return;
        const now = Date.now();
        if (now - (this._lastAppUpdateCheckAt || 0) < 10 * 60 * 1000) return;
        this.scheduleAppUpdateCheck(Math.random() * 2000);
    }

    scheduleAppUpdateCheck(delayMs, announcedVersion = '') {
        if (this._appUpdateCheckTimer) clearTimeout(this._appUpdateCheckTimer);
        this._appUpdateCheckTimer = setTimeout(() => {
            this._appUpdateCheckTimer = null;
            // Идущая загрузка не прерывается: checkForAppUpdate пересобрал бы статус заново.
            const current = this.S.updateStatus;
            if (current?.downloading) return;
            // Уже скачанная сборка не сбрасывается проверкой, если нового, чем она, нет.
            if (current?.readyToInstall && (!announcedVersion || this.compareVersions(announcedVersion, current.version) <= 0)) return;
            const had = this.S.updateStatus?.available ? String(this.S.updateStatus.version || '') : '';
            void this.checkForAppUpdate().then(() => {
                const now = this.S.updateStatus;
                if (now?.available && String(now.version || '') !== had) this.pulseTitlebarUpdate();
            });
        }, Math.max(0, delayMs || 0));
    }

    // Короткая вспышка ярлыка, когда обновление пришло, пока приложение открыто.
    pulseTitlebarUpdate() {
        const el = document.getElementById('tbBrand');
        if (!el || !el.classList.contains('is-update')) return;
        el.classList.remove('is-arrived');
        void el.offsetWidth;
        el.classList.add('is-arrived');
        setTimeout(() => el.classList.remove('is-arrived'), 2200);
    }

    // Окно обновления — экран update_screen.js (тот же, что у критического, но
    // закрываемый). Имена прежние: их зовут ярлык, хаб, полоса на телефоне и сбои загрузки.
    openUpdateModal() {
        if (!this.S.updateStatus?.available) return;
        this.openUpdateScreen();
    }

    closeUpdateModal() {
        this.closeUpdateScreen?.();
    }

    declineAppUpdate() {
        if (this.S.updateStatus?.mandatory) return;
        const version = String(this.S.updateStatus?.version || '').trim();
        if (version) {
            try { localStorage.setItem(this.updateDeclinedStorageKey(), version); } catch (e) {}
        }
        this.closeUpdateModal();
    }

    // Перерисовка ярлыка, полосы и экрана — всё из S.updateStatus (renderTitlebarUpdate).
    renderUpdateModal() {
        this.renderTitlebarUpdate();
    }

    async acceptAppUpdate() {
        const status = this.S.updateStatus || {};
        if (!status.available) return;
        if (status.readyToInstall) {
            this.recordUpdateInstallAttempt(status.version);
            this.requestNativeAction({ type: NativeMessageTypes.INSTALL_UPDATE_REQUEST }, 5000).catch(() => {});
            return;
        }
        if (status.downloading || !status.downloadUrl || !status.releaseSigned) return;
        // Подпись перепроверяется перед самой загрузкой: состояние окна могли
        // изменить между проверкой версии и нажатием «Обновить».
        const stillSigned = await this.verifyReleaseSignature({
            platform: String(window.__ZALI_NATIVE_PLATFORM || '').trim(),
            version: status.version,
            sha256: status.sha256,
            downloadUrl: status.downloadUrl,
            signature: status.signature,
        });
        if (!stillSigned) {
            this.S.updateStatus = { ...status, downloadUrl: '', releaseSigned: false, error: 'Подпись обновления не сходится — загрузка отменена.' };
            this.renderUpdateModal();
            return;
        }
        this.S.updateStatus = { ...status, downloading: true, progress: 0, error: '' };
        this.renderUpdateModal();
        this.renderHub();
        try {
            await this.requestNativeAction({
                type: NativeMessageTypes.DOWNLOAD_UPDATE_REQUEST,
                url: status.downloadUrl,
                sha256: status.sha256,
                // Оболочки macOS/Windows сверяют подпись сами: проверке в JS одной
                // верить нельзя — мост принял бы любой адрес от любого скрипта.
                version: status.version,
                signature: status.signature,
            }, 10 * 60 * 1000);
            this.S.updateStatus = { ...this.S.updateStatus, downloading: false, progress: 1, readyToInstall: true };
        } catch (e) {
            this.S.updateStatus = { ...this.S.updateStatus, downloading: false, error: String(e?.message || e) };
        }
        this.renderUpdateModal();
        this.renderHub();
        // Загрузка шла тихо, в фоне: если она сорвалась — человеку надо об этом сказать.
        if (this.S.updateStatus?.error) this.openUpdateModal();
    }

    handleUpdateEvent(payload) {
        const kind = String(payload?.kind || '');
        if (kind === 'install_error') {
            // Установщик не открылся (Android, AppUpdater.install): ответ на
            // INSTALL_UPDATE_REQUEST никто не ждёт, поэтому причина приходит событием.
            const current = this.S.updateStatus || {};
            if (!current.available) return;
            this.forgetUpdateInstallAttempt(current.version);
            this.S.updateStatus = { ...current, error: String(payload?.message || 'Не удалось начать установку.') };
            this.renderUpdateModal();
            this.renderHub();
            this.openUpdateModal();
            return;
        }
        if (kind !== 'progress') return;
        const status = this.S.updateStatus || {};
        if (!status.downloading) return;
        this.S.updateStatus = { ...status, progress: Number(payload?.progress || 0) };
        this.renderUpdateModal();
    }

    handleHubUpdateAction() {
        const status = this.S.updateStatus || {};
        if (!status.available) return;
        this.openUpdateModal();
    }
});
