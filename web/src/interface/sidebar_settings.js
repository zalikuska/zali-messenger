// --- ZaliInterface: категории настроек — в левой панели, на месте списка чатов. ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Пока открыты настройки (приложения или сервера), список диалогов слева
// заменяется списком категорий, а справа показывается только выбранная. Так
// «куда я попал» и «куда ещё можно» всегда на виду, а длинная простыня карточек
// не прокручивается целиком.
//
// На телефоне левой панели нет: там настройки — меню разделов (#settingsMenu), раздел
// въезжает поверх него, а в шапке — путь (#settingsPath).
//
// Панель — один общий механизм: syncSidebarPanel() решает по состоянию, что
// показывать (настройки сервера важнее настроек приложения), и перерисовывает
// только при изменении. Вызывается из open*View(), открытия/закрытия окна
// сервера и перерисовки окна сервера.

const ZALI_SETTINGS_CAT_KEY = 'zali_settings_category_v1';

ZaliMixin(ZaliInterface, class {

    /** Категории настроек приложения → карточки (data-settings-section). */
    settingsCategories() {
        const ico = (path) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${path}</svg>`;
        // «Трансляция» (screen_privacy.js) — только там, где есть что показать: в оболочках
        // macOS/Windows и пояснение на Android. В браузере обе карточки скрыты.
        const streamCat = this.nativeSupports?.('nativeScreenPrivacy') || this.nativeSupports?.('nativeHotkeys')
            || window.__ZALI_NATIVE_PLATFORM === 'android';
        return [
            { id: 'profile', label: 'Профиль', hint: 'Аватар, игровой статус', sections: ['profile', 'game-activity', 'game-focus'],
              icon: ico('<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20c.6-3.8 3.6-6 7.5-6s6.9 2.2 7.5 6"/>') },
            { id: 'appearance', label: 'Оформление', hint: 'Тема, стиль, навигация и Хаб', sections: ['theme', 'design', 'navigation'],
              icon: ico('<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.8-.9 1.5-1.9-.3-1 .4-2.1 1.5-2.1H17a4 4 0 0 0 4-4c0-5-4-10-9-10z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7" r="1"/><circle cx="15" cy="7.5" r="1"/>') },
            { id: 'sound', label: 'Звук и звонки', hint: 'Микрофон, обработка голоса, рингтон', sections: ['audio', 'voice-fx', 'notify-sound'],
              icon: ico('<path d="M4 10v4h4l5 4V6l-5 4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>') },
            { id: 'stream', label: 'Трансляция', hint: 'Скрытые приложения, горячие клавиши', sections: ['screen-privacy', 'hotkeys'],
              icon: ico('<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20h7M12 16.5V20"/><path d="M9 10.5h6"/>') },
            { id: 'account', label: 'Аккаунт', hint: 'Почта, ключи, синхронизация, сеанс', sections: ['email', 'oauth', 'account-keys', 'session', 'settings-sync', 'crypto'],
              icon: ico('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>') },
            { id: 'app', label: 'Приложение', hint: 'Обновления, загрузки, кеш', sections: ['updates', 'autostart', 'downloads', 'cache'],
              icon: ico('<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M9 12h6M12 9v6"/>') },
            { id: 'components', label: 'Компоненты', hint: 'Удалённое управление', sections: ['remote-control'],
              icon: ico('<path d="M9 4h4v2.5a1.5 1.5 0 0 0 3 0V4h4v6h-2.5a1.5 1.5 0 0 0 0 3H20v7h-6v-2.5a1.5 1.5 0 0 0-3 0V20H4v-7h2.5a1.5 1.5 0 0 0 0-3H4V4z"/>') },
            { id: 'dev', label: 'Для разработчиков', hint: 'Свои приложения, журнал', sections: ['oauth-apps', 'perf', 'voice-trace', 'control', 'logs'],
              icon: ico('<path d="m8 8-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/>') },
        ].filter(cat => cat.id !== 'stream' || streamCat);
    }

    settingsActiveCategory() {
        const cats = this.settingsCategories();
        let id = '';
        try { id = localStorage.getItem(ZALI_SETTINGS_CAT_KEY) || ''; } catch (e) { /* без хранилища */ }
        return cats.some(c => c.id === id) ? id : cats[0].id;
    }

    setSettingsCategory(id) {
        const cats = this.settingsCategories();
        const next = cats.some(c => c.id === id) ? id : cats[0].id;
        try { localStorage.setItem(ZALI_SETTINGS_CAT_KEY, next); } catch (e) { /* не критично */ }
        // Телефон: раздел въезжает поверх меню — тем же слоем, что экраны из Хаба (mobile_push.js).
        const enter = this.isMobileLayout() && this.settingsPage() === 'menu';
        this.setSettingsPage('section');
        this.applySettingsCategory();
        if (enter) this.mobileHubMarkEnter?.(document.getElementById('settingsBody'));
        this.syncSidebarPanel({ force: true });
    }

    // ── Телефон: меню разделов → раздел ─────────────────────────────────
    // Левой панели там нет, поэтому настройки открываются списком разделов, а раздел —
    // экраном поверх него. Что показано — атрибут data-settings-page ('menu' | 'section')
    // на #viewSettings; на компьютере CSS его не читает: там меню — левая панель.

    settingsPage() {
        return document.getElementById('viewSettings')?.getAttribute('data-settings-page') === 'section' ? 'section' : 'menu';
    }

    setSettingsPage(page) {
        const view = document.getElementById('viewSettings');
        if (!view) return;
        view.setAttribute('data-settings-page', page === 'section' ? 'section' : 'menu');
        // Меню остаётся под разделом (его видно при свайпе «назад»), но фокус и чтение
        // с экрана в него не попадают.
        const menu = document.getElementById('settingsMenu');
        if (menu) menu.inert = page === 'section';
        this.renderSettingsPath();
    }

    /** Раздел сейчас на экране (на телефоне меню — ещё не раздел). */
    isSettingsSectionShown(id) {
        const view = document.getElementById('viewSettings');
        return !!view && view.offsetParent !== null && this.settingsActiveCategory() === id
            && (!this.isMobileLayout() || this.settingsPage() === 'section');
    }

    /** Путь в шапке: «Хаб › Настройки › Раздел»; всё, кроме последнего, нажимается. */
    renderSettingsPath(page = this.settingsPage()) {
        const box = document.getElementById('settingsPath');
        if (!box) return;
        const crumbs = [{ to: 'hub', label: 'Хаб' }, { to: 'menu', label: 'Настройки' }];
        if (page === 'section') {
            const active = this.settingsActiveCategory();
            crumbs.push({ to: '', label: this.settingsCategories().find(c => c.id === active)?.label || '' });
        }
        this.setHTMLIfChanged(box, crumbs.map((crumb, i) => (i === crumbs.length - 1
            ? `<span class="settings-crumb is-current" aria-current="page">${this.esc(crumb.label)}</span>`
            : `<button type="button" class="settings-crumb" data-settings-crumb="${this.esc(crumb.to)}">${this.esc(crumb.label)}</button>`)).join(''));
    }

    /** Шаг назад по пути (телефон): 'menu' — к списку разделов, 'hub' — из настроек. */
    settingsGoTo(to) {
        const layer = this.mobileHubTopLayer?.();
        if (to === 'menu') {
            if (layer?.kind !== 'section' || !this.mobileHubClose(layer)) this.setSettingsPage('menu');
            return;
        }
        const view = document.getElementById('viewSettings');
        if (view?.classList.contains('is-push') && this.mobileHubClose({ el: view, kind: 'settings' })) return;
        this.openHubView();
    }

    /** Показывает карточки выбранной категории; остальные скрыты. */
    applySettingsCategory() {
        const view = document.getElementById('viewSettings');
        if (!view) return;
        const active = this.settingsActiveCategory();
        const cats = this.settingsCategories();
        const bySection = new Map();
        cats.forEach(cat => cat.sections.forEach(section => bySection.set(section, cat.id)));
        view.setAttribute('data-settings-cat', active);
        view.querySelectorAll('[data-settings-section]').forEach((card) => {
            const section = card.getAttribute('data-settings-section');
            // Карточка, которой нет в карте, не должна пропасть: она в «Приложении».
            card.setAttribute('data-settings-cat', bySection.get(section) || 'app');
        });
        // «Для разработчиков» раньше раскрывалось заголовком; теперь выбор
        // категории и есть намерение — карточки показываются сами.
        view.querySelector('.settings-shell')?.classList.toggle('dev-open', active === 'dev');
        const scroller = view.querySelector('.settings-scroll');
        if (scroller) scroller.scrollTop = 0;
        this.renderSettingsMenu();
        this.renderSettingsPath();
    }

    /** Меню разделов в самом экране настроек — для телефона, где нет левой панели. */
    renderSettingsMenu() {
        const menu = document.getElementById('settingsMenu');
        if (!menu) return;
        this.setHTMLIfChanged(menu, this.settingsCategories().map(cat => `<button type="button" class="settings-menu-item" data-settings-cat-btn="${this.esc(cat.id)}">
            <span class="settings-menu-ico">${cat.icon}</span>
            <span class="settings-menu-text"><strong>${this.esc(cat.label)}</strong><span>${this.esc(cat.hint)}</span></span>
            <svg class="settings-menu-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m9 6 6 6-6 6"/></svg>
        </button>`).join(''));
    }

    /** Экран настроек открывают заново: на телефоне — с меню, прокрученного к началу. */
    resetSettingsPage() {
        this.renderSettingsMenu();
        this.setSettingsPage('menu');
        const menu = document.getElementById('settingsMenu');
        if (menu && this.isMobileLayout()) menu.scrollTop = 0;
    }

    /** Что должна показывать левая панель сейчас: { kind, title, items, active, footer } | null. */
    sidebarPanelConfig() {
        const overlay = document.getElementById('serverOverlay');
        const modal = this.S.serverModal || {};
        const serverOpen = !!overlay && !overlay.hidden && overlay.classList.contains('visible') && modal.mode === 'edit';
        if (serverOpen) {
            const server = (this.S.servers || []).find(s => s.id === modal.serverId) || this.currentServer();
            const ico = (path) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${path}</svg>`;
            const labels = {
                overview: ['Обзор', ico('<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>')],
                channels: ['Каналы', ico('<path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16"/>')],
                roles: ['Роли', ico('<path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6z"/><path d="m9 12 2 2 4-4"/>')],
                members: ['Участники', ico('<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 5.2a3.2 3.2 0 0 1 0 5.6M18 14.4c1.8.8 3 2.7 3 5.6"/>')],
            };
            return {
                kind: 'server',
                title: String(server?.name || 'Настройки сервера'),
                caption: 'Настройки сервера',
                items: this.serverModalSectionsForMode('edit').map(id => ({
                    id,
                    label: labels[id][0],
                    icon: labels[id][1],
                })),
                active: this.serverModalActiveSection('edit'),
                footer: { id: 'close-server', label: 'Закрыть настройки' },
            };
        }
        if (document.getElementById('viewSettings')?.classList.contains('active')) {
            return {
                kind: 'settings',
                title: 'Настройки',
                caption: '',
                items: this.settingsCategories().map(({ id, label, icon }) => ({ id, label, icon })),
                active: this.settingsActiveCategory(),
                footer: null,
            };
        }
        return null;
    }

    syncSidebarPanel({ force = false } = {}) {
        const box = document.getElementById('sidebarSettings');
        if (!box) return;
        const cfg = this.sidebarPanelConfig();
        const signature = cfg ? JSON.stringify([cfg.kind, cfg.title, cfg.items.map(i => i.id), cfg.active]) : '';
        if (!force && this._sidebarPanelSig === signature) return;
        this._sidebarPanelSig = signature;
        if (!cfg) {
            box.hidden = true;
            box.innerHTML = '';
            document.body.removeAttribute('data-sidebar-panel');
            return;
        }
        box.hidden = false;
        document.body.setAttribute('data-sidebar-panel', cfg.kind);
        box.setAttribute('data-panel-kind', cfg.kind);
        box.innerHTML = `
            <div class="sidebar-settings-head">
                ${cfg.caption ? `<span class="sidebar-settings-caption">${this.esc(cfg.caption)}</span>` : ''}
                <strong class="sidebar-settings-title">${this.esc(cfg.title)}</strong>
            </div>
            <nav class="sidebar-settings-nav" aria-label="${this.esc(cfg.caption || cfg.title)}">
                ${cfg.items.map(item => `<button type="button" class="sidebar-settings-item${item.id === cfg.active ? ' is-active' : ''}" data-sidebar-item="${this.esc(item.id)}"${item.id === cfg.active ? ' aria-current="page"' : ''}>
                    <span class="sidebar-settings-ico">${item.icon || ''}</span>
                    <span class="sidebar-settings-label">${this.esc(item.label)}</span>
                </button>`).join('')}
            </nav>
            ${cfg.footer ? `<button type="button" class="sidebar-settings-foot" data-sidebar-footer="${this.esc(cfg.footer.id)}">${this.esc(cfg.footer.label)}</button>` : ''}`;
    }

    bindSidebarSettingsEvents() {
        const box = document.getElementById('sidebarSettings');
        if (box && !box.__bound) {
            box.__bound = true;
            box.addEventListener('click', (e) => {
                const item = e.target.closest('[data-sidebar-item]');
                if (item) {
                    const id = item.getAttribute('data-sidebar-item');
                    if (box.getAttribute('data-panel-kind') === 'server') this.setServerModalSection(id);
                    else this.setSettingsCategory(id);
                    return;
                }
                if (e.target.closest('[data-sidebar-footer="close-server"]')) this.closeServerOverlay();
            });
        }
        const menu = document.getElementById('settingsMenu');
        if (menu && !menu.__bound) {
            menu.__bound = true;
            menu.addEventListener('click', (e) => {
                const btn = e.target.closest('[data-settings-cat-btn]');
                if (btn) this.setSettingsCategory(btn.getAttribute('data-settings-cat-btn'));
            });
        }
        const path = document.getElementById('settingsPath');
        if (path && !path.__bound) {
            path.__bound = true;
            path.addEventListener('click', (e) => {
                const crumb = e.target.closest('[data-settings-crumb]');
                if (crumb) this.settingsGoTo(crumb.getAttribute('data-settings-crumb'));
            });
        }
        this.setSettingsPage('menu');
        this.applySettingsCategory();
    }
});
