// --- ZaliInterface: экран «Вы получили нарушение / аккаунт приостановлен». ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Показывается один раз на устройстве для каждой действующей меры, которую человек
// ещё не видел: при входе (moderationOnConnected → loadModerationStanding) и сразу,
// если мера выдана, пока он в сети (WS moderation_standing). Данные — те же, что у
// страницы «Поддержка» (GET /api/moderation/standing), второго запроса нет.
//
// Слой на весь экран поверх приложения (как приветствие, welcome_tour.js): мера
// меняет, что человеку можно делать, и маленькое окно легко смахнуть не читая.
// Собран по docs/UI_GUIDELINES.md §4: крупная плитка-значение (срок) со шкалой
// состояния, плитки-группы тоном, одна главная кнопка. Цвет тяжести — только у знака,
// у ячеек шкалы и у точек списка (§2 п. 1, «цвет без пятна»).
//
// «Увиден» хранится в localStorage по имени аккаунта: это память этого устройства,
// не состояние на сервере. На новом устройстве окно покажется ещё раз — для меры,
// которая меняет, что можно делать, это безопаснее, чем промолчать.
ZaliMixin(ZaliInterface, class {

    static get MOD_NOTICE_SEEN_LIMIT() { return 60; }

    static get MOD_NOTICE_RANK() { return { serious: 3, violation: 2, warning: 1 }; }

    // ---- Что уже показано ----

    modNoticeSeenKey() {
        return `zali.modNoticeSeen.${String(this.myName?.() || '').toLowerCase()}`;
    }

    modNoticeSeenIds() {
        try {
            const raw = JSON.parse(localStorage.getItem(this.modNoticeSeenKey()) || '[]');
            return new Set(Array.isArray(raw) ? raw.map(String) : []);
        } catch (e) {
            return new Set();
        }
    }

    modNoticeMarkSeen(ids) {
        try {
            const all = [...this.modNoticeSeenIds(), ...ids.map(String)];
            const limit = ZaliInterface.MOD_NOTICE_SEEN_LIMIT;
            localStorage.setItem(this.modNoticeSeenKey(), JSON.stringify(all.slice(-limit)));
        } catch (e) { /* хранилище недоступно: окно покажется снова, не страшно */ }
    }

    /** Действующие, не снятые меры, которых человек ещё не видел: тяжёлые — первыми. */
    modNoticePending(standing) {
        const seen = this.modNoticeSeenIds();
        const rank = ZaliInterface.MOD_NOTICE_RANK;
        return (Array.isArray(standing?.violations) ? standing.violations : [])
            .filter(v => v && v.active && !v.revoked && v.id && !seen.has(String(v.id)))
            .sort((a, b) => (rank[b.tier] || 0) - (rank[a.tier] || 0)
                || String(b.createdAt).localeCompare(String(a.createdAt)));
    }

    // ---- Вызывается из loadModerationStanding ----

    maybeShowModerationNotice() {
        if (this._modNoticeDismiss) {
            // Экран уже открыт: состояние пришло заново — обновим счётчик «1 из N».
            this._modNoticeRefresh?.();
            return;
        }
        if (!this.S.session?.token) return;
        if (document.getElementById('authOverlay')?.classList.contains('visible')) return;
        const pending = this.modNoticePending(this.supportState().standing);
        if (!pending.length) return;
        this.showModerationNotice();
    }

    // ---- Содержимое ----

    /** Что значит мера для аккаунта: тексты зависят от тяжести и общего состояния. */
    modNoticeModel(v, s) {
        const level = String(s?.level || 'ok');
        const maxCounted = Number(s?.maxCounted || 3);
        const counted = Math.min(maxCounted, Number(s?.counted || 0));
        const until = s?.until ? this.supportFormatDate(s.until, { time: true }) : '';
        const model = { term: this.supportCardValue(v), blocked: [], allowed: [], filled: 0 };

        if (v.tier === 'serious') {
            model.title = 'Аккаунт приостановлен';
            // Защитная приостановка антифрода (server/src/antifraud.rs) — не нарушение правил:
            // повод — поведение аккаунта и устройства, и сказать это надо прямо.
            if (v.referralFarm) {
                model.title = 'Аккаунт заблокирован';
                model.lede = 'Этот аккаунт заведён для накрутки реферальной программы: он зарегистрирован с того же устройства или из той же сети, что и пригласивший. Аккаунт заблокирован без срока, награда за него не начислена.';
            } else model.lede = v.antifraud
                ? 'Мы приостановили аккаунт: в его работе замечены признаки массовой рассылки незнакомым людям или входа с устройства и адреса уже заблокированного аккаунта. Пока мера действует, аккаунт работает только на чтение.'
                : 'Мы приостановили ваш аккаунт из-за серьёзного нарушения правил. Пока мера действует, аккаунт работает только на чтение.';
            model.filled = 4;
            model.blocked = [
                'Писать сообщения и ставить реакции',
                'Звонить и заходить в голосовые каналы',
                'Загружать файлы и менять профиль',
                'Переводить ZaliCoin, создавать серверы и приглашения',
            ];
            model.allowed = [
                'Читать свои переписки',
                'Удалять свои сообщения и выходить с серверов',
                'Управлять безопасностью: ключи, устройства, пароль',
            ];
        } else if (v.tier === 'violation') {
            model.title = 'Вы получили нарушение';
            model.lede = 'Нарушение действует и засчитывается в шкалу состояния аккаунта. Три действующих нарушения — временные ограничения.';
            // Основной аккаунт накрутки рефералки: подставные заблокированы, ему — обычное нарушение.
            if (v.referralFarm) {
                model.lede = 'Приглашённые вами аккаунты оказались вашими собственными: они зарегистрированы с вашего устройства или из вашей сети. Мы заблокировали их без срока и не начислили награду. Накрутка реферальной программы запрещена: нарушение засчитывается в шкалу состояния аккаунта, а при повторе приостановлен может быть и этот аккаунт.';
            }
            if (level === 'suspended') {
                // Приостановка — другая, более тяжёлая мера: она описана на своём экране.
                model.filled = 4;
                model.allowed = [`Аккаунт приостановлен ${until ? `до ${until}` : 'бессрочно'} другой мерой — она важнее этой`];
            } else if (level === 'restricted') {
                model.filled = 3;
                model.blocked = Array.isArray(s?.blocked)
                    ? s.blocked.map(t => String(t).replace(/^./, c => c.toUpperCase()))
                    : [];
                model.allowed = ['Читать переписки и звонить'];
                if (until) model.lede = `Нарушений набралось на ограничения: до ${until} аккаунт ограничен.`;
            } else {
                const left = Math.max(0, maxCounted - counted);
                model.filled = counted;
                model.allowed = [
                    'Всё работает, как раньше',
                    `Ещё ${left} ${this.ruPlural(left, 'нарушение', 'нарушения', 'нарушений')} — и отправка сообщений будет ограничена`,
                ];
            }
        } else {
            model.title = 'Вы получили предупреждение';
            model.lede = 'Это предупреждение: на аккаунт оно не влияет. При повторе мера будет строже.';
            model.allowed = ['Всё работает, как раньше', 'Предупреждение не идёт в шкалу и сгорает через месяц'];
        }

        if (v.appealStatus === 'pending') {
            model.appeal = { title: 'Возражение отправлено', text: 'Администрация его рассмотрит. Статус виден в «Подробностях».' };
        } else if (v.reviewPending) {
            model.appeal = { title: 'Решение проверит администрация', text: 'До проверки мера уже действует. Если вы не согласны, напишите возражение в «Подробностях».' };
        } else {
            model.appeal = v.referralFarm
                ? { title: 'Это ошибка?', text: 'Например, вы с приглашённым или пригласившим живёте вместе и пользуетесь одним устройством или сетью. Откройте «Подробности» и напишите возражение — его прочитает администрация.' }
                : v.antifraud
                ? { title: 'Это ошибка?', text: 'Например, устройство или сеть общие с другим человеком. Откройте «Подробности» и напишите возражение — его прочитает администрация.' }
                : { title: 'Не согласны с решением?', text: 'Откройте «Подробности» и напишите возражение — его прочитает администрация.' };
        }
        return model;
    }

    /** Шкала состояния — те же ячейки, что на странице «Поддержка». */
    modNoticeMeterHTML(filled) {
        const labels = [['1 нарушение', '1'], ['2 нарушения', '2'], ['Ограничения', 'Ограничения'], ['Приостановка', 'Приостановка']];
        const cells = labels.map(([full, short], i) => `
            <span class="sup-meter-cell${i < filled ? ' is-on' : ''}${i === 3 ? ' is-last' : ''}">
                <i></i><span><span class="sup-meter-full">${this.esc(full)}</span><span class="sup-meter-short">${this.esc(short)}</span></span>
            </span>`).join('');
        return `<div class="sup-meter mn-meter" role="meter" aria-label="Нарушения на шкале" aria-valuemin="0" aria-valuemax="4" aria-valuenow="${this.esc(String(filled))}">${cells}</div>`;
    }

    modNoticeListHTML(title, items, kind) {
        if (!items.length) return '';
        return `
            <section class="mn-group" data-kind="${this.esc(kind)}">
                <h3>${this.esc(title)}</h3>
                <ul>${items.map(text => `<li>${this.esc(text)}</li>`).join('')}</ul>
            </section>`;
    }

    modNoticeHTML(v, s, index, total) {
        const m = this.modNoticeModel(v, s);
        const sign = ZaliInterface.SUPPORT_TIER_SIGN[v.tier] || 'tier-violation';
        const reason = v.rule ? `${v.rule} · ${v.title}` : v.title;
        const place = String(v.placeLabel || '').trim();
        const issued = this.supportFormatDate(v.createdAt, { year: true, time: true });
        const counter = total > 1 ? `<span class="sm-count hub-count mn-counter">${index + 1} из ${total}</span>` : '';
        return `
            <div class="mn-scroll">
                <div class="mn-wrap">
                    <header class="mn-hero">
                        ${this.supportTile(sign, 'hero', 'mn-sign')}
                        <div class="mn-hero-copy">
                            <h1 id="modNoticeTitle">${this.esc(m.title)}</h1>
                            <p id="modNoticeLede">${this.esc(m.lede)}</p>
                        </div>
                        ${counter}
                    </header>
                    <div class="mn-grid">
                        <div class="mn-col">
                            <section class="mn-term" aria-label="Срок меры">
                                <span class="mn-term-label">Действует</span>
                                <strong class="mn-term-value">${this.esc(m.term.value)}</strong>
                                <span class="mn-term-meta">${this.esc(m.term.meta)}</span>
                                ${v.tier === 'warning'
                                    ? '<span class="mn-term-note">На шкалу нарушений не идёт и на аккаунт не влияет</span>'
                                    : this.modNoticeMeterHTML(m.filled)}
                            </section>
                            <dl class="mn-facts">
                                <div><dt>Причина</dt><dd>${this.esc(reason)}</dd></div>
                                ${place ? `<div><dt>Где</dt><dd>${this.esc(place)}</dd></div>` : ''}
                                <div><dt>Мера</dt><dd>${this.esc(v.tierTitle || '')}</dd></div>
                                <div><dt>Выдана</dt><dd>${this.esc(issued)}</dd></div>
                            </dl>
                        </div>
                        <div class="mn-col">
                            ${this.modNoticeListHTML('Сейчас нельзя', m.blocked, 'blocked')}
                            ${this.modNoticeListHTML(m.blocked.length ? 'Остаётся доступным' : 'Что это значит', m.allowed, 'allowed')}
                            <section class="mn-appeal">
                                ${this.supportTile('pen', 'row')}
                                <div>
                                    <strong>${this.esc(m.appeal.title)}</strong>
                                    <span>${this.esc(m.appeal.text)}</span>
                                </div>
                            </section>
                        </div>
                    </div>
                </div>
            </div>
            <footer class="mn-bar">
                <div class="mn-bar-inner">
                    <p class="mn-bar-note">Состояние аккаунта всегда видно в Хабе → Поддержка.</p>
                    <div class="mn-actions">
                        <button class="btn-flat" type="button" data-notice-details>Подробности</button>
                        <button class="auth-btn primary" type="button" data-notice-ok>Понятно</button>
                    </div>
                </div>
            </footer>`;
    }

    // ---- Экран ----

    showModerationNotice() {
        const host = document.body;
        if (!host || this._modNoticeDismiss) return;
        const previousFocus = document.activeElement;
        const layer = document.createElement('div');
        layer.className = 'mn';
        layer.setAttribute('role', 'alertdialog');
        layer.setAttribute('aria-modal', 'true');
        layer.setAttribute('aria-labelledby', 'modNoticeTitle');
        layer.setAttribute('aria-describedby', 'modNoticeLede');

        // Показывается всегда самая тяжёлая из ещё не виденных; число пересчитывается.
        let shown = null;
        let totalAtOpen = 0;
        let seenHere = 0;
        const paint = () => {
            const pending = this.modNoticePending(this.supportState().standing);
            if (!pending.length) return false;
            shown = pending[0];
            totalAtOpen = Math.max(totalAtOpen, seenHere + pending.length);
            layer.dataset.tier = shown.tier;
            this.setHTMLIfChanged(layer, this.modNoticeHTML(shown, this.supportState().standing, seenHere, totalAtOpen));
            return true;
        };

        const onKey = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                acknowledge(false);
                return;
            }
            if (e.key === 'Tab') {
                const order = [...layer.querySelectorAll('button')];
                if (!order.length) return;
                e.preventDefault();
                const idx = order.indexOf(document.activeElement);
                order[(idx + (e.shiftKey ? order.length - 1 : 1)) % order.length].focus();
            }
        };

        // «Понятно»: мера отмечена увиденной; если есть ещё не виденные — следующая.
        const acknowledge = (openDetails) => {
            if (!shown) { finish(false); return; }
            const id = shown.id;
            if (openDetails) {
                // Человек идёт на страницу «Поддержка», где перечислены все меры: остальные
                // не должны выскочить поверх неё следующим экраном.
                this.modNoticeMarkSeen(this.modNoticePending(this.supportState().standing).map(m => m.id));
                finish(true);
                this.openSupportHub?.();
                this.openViolation?.(id);
                return;
            }
            this.modNoticeMarkSeen([id]);
            seenHere += 1;
            if (paint()) {
                layer.querySelector('.mn-scroll')?.scrollTo?.(0, 0);
                layer.querySelector('[data-notice-ok]')?.focus();
            } else {
                finish(false);
            }
        };

        const finish = (keepFocus) => {
            if (this._modNoticeDismiss !== finish) return;
            this._modNoticeDismiss = null;
            this._modNoticeRefresh = null;
            document.removeEventListener('keydown', onKey, true);
            layer.classList.add('is-closing');
            const remove = () => layer.remove();
            // Уход — короткое затухание; в окне без кадров (скрытая вкладка) — страховка.
            layer.addEventListener('transitionend', remove, { once: true });
            setTimeout(remove, 400);
            if (!keepFocus) {
                try { previousFocus?.focus?.(); } catch (e) { /* элемента уже нет */ }
            }
        };
        this._modNoticeDismiss = finish;
        // Мера могла быть снята или добавлена, пока экран открыт.
        this._modNoticeRefresh = () => { if (!paint()) finish(false); };

        layer.addEventListener('click', (e) => {
            if (e.target.closest('[data-notice-ok]')) acknowledge(false);
            else if (e.target.closest('[data-notice-details]')) acknowledge(true);
        });
        document.addEventListener('keydown', onKey, true);
        if (!paint()) { finish(false); return; }
        host.appendChild(layer);
        layer.querySelector('[data-notice-ok]')?.focus();
    }
});
