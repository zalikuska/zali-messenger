// --- ZaliInterface: плашка «Возможно, это мошенники» в личке. ---
// Часть класса ZaliInterface (см. web/src/interface.js).
//
// Мошенник в личке почти всегда просит одно и то же: пароль, вход в аккаунт, код из
// СМС, «перейди в телеграм». Если среди последних входящих сообщений текущей лички
// есть такое слово — над полем ввода (`#scamWarning`, рядом с `#composerFocusNote`)
// появляется плашка с предупреждением. Слово показываем в плашке: человек видит, на что
// именно мы среагировали, а ложное срабатывание не выглядит загадкой.
//
// Только входящие сообщения и только личка (в каналах серверов собеседников десятки,
// а «пароль» там — обычное слово). Ничего не блокирует и никуда не отправляется:
// проверка целиком на устройстве, текст сообщений не покидает клиент.
//
// «Понятно» запоминает, на какое именно сообщение плашка уже сказала своё (localStorage
// по имени аккаунта: память этого устройства). Новое сообщение с таким же словом
// покажет плашку снова — один раз отмахнуться от неё и забыть было бы опаснее, чем
// показать повторно.
//
// Слова — в SCAM_WORD_PATTERN ниже, одной строкой: добавить/убрать слово — править там.
// Вызывается из _renderMessagesNow (message_list.js): цена — 20 коротких regex-проверок
// на кадр, без обращения к DOM, пока плашка не меняется (setHTMLIfChanged).
ZaliMixin(ZaliInterface, class {

    /** Сколько последних входящих сообщений проверяем. */
    static get SCAM_SCAN_LIMIT() { return 20; }

    /** Хранимых «уже показано» записей на аккаунт. */
    static get SCAM_SEEN_LIMIT() { return 200; }

    /**
     * Корни слов. Границы слов — через \p{L}: `\b` в JS не знает кириллицу.
     * Корни, а не точные формы: «пароль/пароли/пароля», «аккаунт/аккаунте».
     */
    static get SCAM_WORD_PATTERN() {
        return [
            'парол[а-яё]*',
            'акк?аунт[а-яё]*',
            'акка?',
            'телеграм[а-яё]*',
            'телег(?:а|е|у|ой|и)',
            'telegram',
            'tg',
            'тг',
            'passw(?:ord|d)',
            'account',
            'код[а-яё]*\\s+(?:из\\s+)?(?:смс|sms|подтвержден[а-яё]*)',
            '(?:сид|seed)[\\s-]*(?:фраз[а-яё]*|phrase)',
            'cv[vc]\\d?',
            'номер[а-яё]*\\s+карт[а-яё]*',
        ].join('|');
    }

    scamWordRegex() {
        if (!this._scamWordRe) {
            this._scamWordRe = new RegExp(`(?<![\\p{L}\\p{N}])(?:${ZaliInterface.SCAM_WORD_PATTERN})(?![\\p{L}\\p{N}])`, 'iu');
        }
        return this._scamWordRe;
    }

    /** Латинские буквы, неотличимые от русских на глаз: «пaроль» с латинской a. */
    static get SCAM_LOOKALIKES() {
        return { a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х', y: 'у', '@': 'а', 0: 'о' };
    }

    /**
     * Приводит текст к виду, в котором слово нельзя спрятать: «п а р о л ь», «п.а.р.о.л.ь»
     * склеиваются, а в слове с русскими буквами латинские двойники и «@»/«0» заменяются
     * русскими («п@роль», «парoль»). Чисто латинские слова не трогаем: «password», «account».
     */
    scamNormalize(text) {
        const look = ZaliInterface.SCAM_LOOKALIKES;
        return String(text)
            .toLowerCase()
            .replace(/(?<![\p{L}])(?:\p{L}[\s.\-_*]+){3,}\p{L}(?![\p{L}])/gu, (run) => run.replace(/[\s.\-_*]+/g, ''))
            .replace(/[\p{L}@0]+/gu, (token) => (/[а-яё]/.test(token)
                ? token.replace(/[a-z@0]/g, (ch) => look[ch] || ch)
                : token));
    }

    // ---- Что уже показано ----

    scamSeenKey() {
        return `zali.scamWarnSeen.${String(this.myName?.() || '').toLowerCase()}`;
    }

    scamSeenMap() {
        try {
            const raw = JSON.parse(localStorage.getItem(this.scamSeenKey()) || '{}');
            return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        } catch (e) {
            return {};
        }
    }

    scamMarkSeen(peer, key) {
        try {
            const map = this.scamSeenMap();
            delete map[peer]; // переставить в конец: вытесняются самые давние
            map[peer] = key;
            const names = Object.keys(map);
            const over = names.length - ZaliInterface.SCAM_SEEN_LIMIT;
            for (let i = 0; i < over; i++) delete map[names[i]];
            localStorage.setItem(this.scamSeenKey(), JSON.stringify(map));
        } catch (e) { /* хранилище недоступно: плашка покажется снова, не страшно */ }
    }

    // ---- Поиск слова ----

    scamMessageKey(msg) {
        return String(msg?.id || msg?.clientId || msg?.timestamp || '');
    }

    /**
     * Последнее входящее сообщение с тревожным словом среди последних SCAM_SCAN_LIMIT
     * входящих: `{ key, word }` или `null`.
     */
    findScamTrigger(msgs) {
        if (!Array.isArray(msgs) || msgs.length === 0) return null;
        const re = this.scamWordRegex();
        let seen = 0;
        for (let i = msgs.length - 1; i >= 0 && seen < ZaliInterface.SCAM_SCAN_LIMIT; i--) {
            const msg = msgs[i];
            if (!msg || msg.kind === 'call' || this.isOutgoingMessage(msg)) continue;
            seen++;
            const text = typeof msg.text === 'string' ? msg.text : '';
            if (!text || this.detectSystemNotice(text)) continue; // заглушки приложения — не слова человека
            // Лента перерисовывается на каждое событие, а текст сообщения не меняется:
            // нормализация (3 regex-прохода) и поиск считаются один раз на (объект, текст).
            const memo = this._scamHitMemo || (this._scamHitMemo = new WeakMap());
            let cached = memo.get(msg);
            if (!cached || cached.text !== text) {
                const hit = re.exec(this.scamNormalize(text.length > 2000 ? text.slice(0, 2000) : text));
                cached = { text, word: hit ? hit[0].replace(/\s+/g, ' ').toLowerCase() : '' };
                memo.set(msg, cached);
            }
            if (cached.word) {
                const key = this.scamMessageKey(msg);
                if (key) return { key, word: cached.word };
            }
        }
        return null;
    }

    // ---- Плашка ----

    /** Перерисовать плашку для открытой лички. Дёшево: зовётся на каждую отрисовку ленты. */
    renderScamWarning() {
        const box = document.getElementById('scamWarning');
        if (!box) return;
        if (!box._scamBound) {
            box._scamBound = true;
            box.addEventListener('click', (event) => {
                if (!event.target.closest?.('[data-scam-dismiss]')) return;
                const peer = box.getAttribute('data-scam-peer') || '';
                const key = box.getAttribute('data-scam-key') || '';
                if (peer && key) this.scamMarkSeen(peer, key);
                this.renderScamWarning();
            });
        }
        const peer = this.S.navMode !== 'servers' ? String(this.S.current || '').trim() : '';
        const trigger = peer ? this.findScamTrigger(this.getCurrentMessages()) : null;
        if (!trigger || this.scamSeenMap()[peer] === trigger.key) {
            this.setHTMLIfChanged(box, '');
            box.hidden = true;
            return;
        }
        box.setAttribute('data-scam-peer', peer);
        box.setAttribute('data-scam-key', trigger.key);
        this.setHTMLIfChanged(box, `
            <span class="scam-warning-icon" aria-hidden="true">
                <svg class="ui-icon" viewBox="0 0 24 24" fill="none"><path d="M12 2.8 3.2 5.9v5.6c0 4.9 3.4 8.5 8.8 9.7 5.4-1.2 8.8-4.8 8.8-9.7V5.9L12 2.8Z" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M12 8.3v4.2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="15.7" r="1.1" fill="currentColor"/></svg>
            </span>
            <span class="scam-warning-body">
                <span class="scam-warning-title">Возможно, это мошенники</span>
                <span class="scam-warning-text"><b>${this.esc(peer)}</b> пишет <span class="scam-warning-word">${this.esc(trigger.word)}</span>. Не называйте пароли и коды из СМС, не переходите по сомнительным ссылкам.</span>
            </span>
            <button type="button" class="scam-warning-btn" data-scam-dismiss>Понятно</button>
        `);
        box.hidden = false;
    }
});
