// --- ZaliInterface: Отрисовка голосовой панели, плиток и развёрнутого звонка. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    // Набор иконок голосового UI. Рисуются на сетке 24×24 из целых координат,
    // обводка наследуется от <svg> (CSS подбирает толщину под размер так, чтобы на
    // экране выходило ровно 1,5 px: см. «Иконки голосового UI» в style.css).
    // «Выключено» — не «иконка + перечёркивание», а отдельная геометрия, где линии
    // фигуры обрываются у диагонали: раньше косая черта шла поверх контура, и на
    // полупрозрачном цвете места наложения выходили ярче, а тонкие линии слипались.
    voiceIcon(kind) {
        const phone = '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92Z"/>';
        // Перечёркнутые значки — тот же рисунок, что и целый, но вокруг черты (y = x)
        // вырезан зазор ±3,1 по вертикали (2,2 по нормали): обрывки посчитаны по
        // геометрии целого значка, а не нарисованы на глаз, поэтому черта не сливается
        // с контуром в комок. Маску не берём: id в разметке повторялся бы в скрытых
        // копиях (титлбар, полоса на телефоне), а маска из display:none не рисуется.
        const mic = '<rect x="9" y="2.5" width="6" height="11.5" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v3.5"/>';
        const micOff = '<path d="M3 3l18 18"/><path d="M9 5.5a3 3 0 0 1 6 0v6"/><path d="M18.5 11.5a6.5 6.5 0 0 1-.79 3.1"/><path d="M14.41 17.54A6.5 6.5 0 0 1 5.5 11.5"/><path d="M12 18v3.5"/>';
        const cam = '<rect x="2.5" y="6" width="13" height="12" rx="3"/><path d="m15.5 10.5 4.4-2.6a1 1 0 0 1 1.6.8v6.6a1 1 0 0 1-1.6.8l-4.4-2.6"/>';
        const camOff = '<path d="M3 3l18 18"/><path d="M9.11 6h3.39a3 3 0 0 1 3 3v3.39"/><path d="m15.5 10.5 4.4-2.6a1 1 0 0 1 1.6.8v6.6a1 1 0 0 1-1.6.8l-1.69-1"/><path d="M3.52 6.75A3 3 0 0 0 2.5 9v6a3 3 0 0 0 3 3h7a3 3 0 0 0 1.66-.5"/>';
        // «Показать экран» — монитор со стрелкой вверх: кнопка в покое не перечёркнута
        // (показ экрана выключен — это норма, а не проблема), «в эфире» — акцент.
        const screenShare = '<rect x="2.5" y="3.5" width="19" height="13" rx="2.5"/><path d="M8.5 20.5h7"/><path d="M12 16.5v4"/><path d="M12 13V7.5"/><path d="m9.5 10 2.5-2.5 2.5 2.5"/>';
        const screen = '<rect x="2" y="3" width="20" height="14" rx="2.5"/><path d="M8 21h8"/><path d="M12 17v4"/>';
        const screenOff = '<path d="M3 3l18 18"/><path d="M20 6.5V6a3 3 0 0 0-3-3H7"/><path d="M2 8v6a3 3 0 0 0 3 3h12"/><path d="M8 21h8"/><path d="M12 17v4"/>';
        const headphones = '<path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>';
        // Правая чашка рассечена диагональю: от неё остаются два уголка (верхний правый
        // и нижний левый) с зазором ≥ 2,2 от оси черты, дуга оголовья обрывается так же.
        // Раньше обрывки чашки сходились в комок у конца черты.
        const headphonesOff = '<path d="M3 3l18 18"/><path d="M3 12a9 9 0 0 1 1.13-4.36"/><path d="M7.64 4.13A9 9 0 0 1 21 12v5"/><path d="M21 14h-3"/><path d="M16 19a2 2 0 0 0 2 2"/><path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7"/>';
        const gamepad = '<path d="M6 11h4"/><path d="M8 9v4"/><path d="M15 12h.01"/><path d="M18 10h.01"/><path d="M17.3 5H6.7a4 4 0 0 0-4 3.6C2.6 9.4 2 14.5 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.4-1.4a2 2 0 0 1 1.4-.6h4.4a2 2 0 0 1 1.4.6L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.5-.6-6.6-.7-7.3A4 4 0 0 0 17.3 5Z"/>';
        const chevronDown = '<path d="m6 9 6 6 6-6"/>';
        const chevronUp = '<path d="m6 15 6-6 6 6"/>';
        const windowIcon = '<rect x="2" y="4" width="20" height="16" rx="2.5"/><path d="M2 9h20"/>';
        const globe = '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z"/>';
        // Положенная трубка — знак «сбросить»: горизонтальная трубка, симметричная
        // относительно x = 12 и по высоте занимающая 7,8…16,2, то есть с центром ровно
        // в центре сетки; с обводкой — x 1,4…22,6, внутри сетки. Раньше это была обычная трубка, повёрнутая на 135°: её контур
        // в сетке не центрирован, после поворота он съезжал вверх-влево и стоял с
        // наклоном — в кнопке «Завершить» выглядел кривым и мельче соседних иконок.
        const phoneDown = '<path d="M2.5 12.8c0-1.2.7-2.3 1.8-3C6.6 8.5 9.2 7.8 12 7.8s5.4.7 7.7 2c1.1.7 1.8 1.8 1.8 3v1.6a1.8 1.8 0 0 1-2 1.8l-2.7-.4a1.8 1.8 0 0 1-1.6-1.8v-1.6c-1-.4-2.1-.6-3.2-.6s-2.2.2-3.2.6v1.6a1.8 1.8 0 0 1-1.6 1.8l-2.7.4A1.8 1.8 0 0 1 2.5 14.4Z"/>';
        const icons = {
            phone,
            'phone-off': phone + '<path d="M3 3l18 18"/>',
            'phone-down': phoneDown,
            mic,
            'mic-off': micOff,
            cam,
            'cam-off': camOff,
            screen,
            'screen-off': screenOff,
            'screen-share': screenShare,
            video: cam,
            headphones,
            'headphones-off': headphonesOff,
            gamepad,
            'chevron-down': chevronDown,
            'chevron-up': chevronUp,
            window: windowIcon,
            globe,
        };
        return `<svg class="call-ctrl-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${icons[kind] || ''}</svg>`;
    }

    // short — короткая подпись под кнопкой («Микрофон», «Камера»): label
    // меняется вместе с состоянием («Выключить микрофон») и годится только
    // для подсказки, а подпись должна называть кнопку, а не действие.
    // active — «в эфире» (камера, экран, браузер): сплошной акцент. off — выключенный
    // микрофон/звук: проблема видна мягким красным, а включённые — нейтральные, как
    // в любом современном звонке. danger — «Покинуть»: сплошной красный.
    callCtrlBtn({ id, kind, label, short = '', active = false, danger = false, off = false }) {
        const cls = ['call-ctrl-btn', active ? 'active' : '', danger ? 'danger' : '', off ? 'is-off' : ''].filter(Boolean).join(' ');
        const shortAttr = short ? ` data-short="${this.esc(short)}"` : '';
        return `<button class="${cls}" type="button" id="${id}" title="${this.esc(label)}" aria-label="${this.esc(label)}"${shortAttr}>${this.voiceIcon(kind)}</button>`;
    }

    // Панель идущего звонка: сначала то, чем пользуются по ходу разговора, а
    // «Покинуть/Завершить» — последней, отдельно (CSS отодвигает её зазором): так её
    // не задевают, промахнувшись мимо микрофона, и находят не глядя — справа.
    voiceCallControlButtons(leaveLabel) {
        const v = this.voice;
        const out = [
            this.callCtrlBtn({ id: 'voiceMuteBtn', kind: v.muted ? 'mic-off' : 'mic', label: v.muted ? 'Включить микрофон' : 'Выключить микрофон', short: 'Микрофон', off: !!v.muted }),
            this.callCtrlBtn({ id: 'voiceDeafenBtn', kind: v.deafened ? 'headphones-off' : 'headphones', label: v.deafened ? 'Включить звук' : 'Выключить звук', short: 'Звук', off: !!v.deafened }),
            this.cameraCtrlSplit({ id: 'voiceCameraBtn', kind: v.cameraOn ? 'cam' : 'cam-off', label: v.cameraOn ? 'Выключить камеру' : 'Включить камеру', short: 'Камера', active: !!v.cameraOn }),
            this.callCtrlBtn({ id: 'voiceScreenShareBtn', kind: 'screen-share', label: v.screenSharing ? 'Остановить показ экрана' : 'Показать экран', short: 'Экран', active: !!v.screenSharing }),
        ];
        if (this.sharedBrowserButtonHtml) out.push(this.sharedBrowserButtonHtml());
        out.push(this.callCtrlBtn({ id: 'voiceLeaveBtn', kind: 'phone-down', label: leaveLabel, short: leaveLabel, danger: true }));
        return out;
    }

    // Кнопка камеры + «хвостик» выбора устройства (#voiceCameraPickBtn).
    cameraCtrlSplit(opts) {
        const main = this.callCtrlBtn(opts);
        const label = 'Выбрать камеру';
        return `<span class="call-ctrl-split">${main}<button class="call-ctrl-caret" type="button" id="voiceCameraPickBtn" title="${this.esc(label)}" aria-label="${this.esc(label)}">${this.voiceIcon('chevron-up')}</button></span>`;
    }

    // ── «Кто сидит в канале» в списке каналов ────────────────────────────
    // Состав комнат приходит только участникам, поэтому для каналов, в которых мы
    // не сидим, раз в несколько секунд спрашиваем сервер разом про весь сервер
    // (GET /api/servers/:id/voice); для канала, в котором мы сами, берём живые
    // данные звонка. Секундомер канала считается от входа самого раннего участника.
    // Порядок в списке: сначала те, кто в эфире (показывает экран), затем с камерой,
    // дальше — по времени входа (у всех клиентов один порядок), затем по имени.
    rankVoiceOccupants({ names, joinedAt = {}, states = {} }) {
        const key = n => String(n).toLowerCase();
        const rank = n => (states[key(n)]?.screen ? 0 : (states[key(n)]?.camera ? 1 : 2));
        return names.slice().sort((a, b) => (rank(a) - rank(b))
            || ((joinedAt[key(a)] || 0) - (joinedAt[key(b)] || 0))
            || key(a).localeCompare(key(b)));
    }

    voiceChannelOccupants(server, channel) {
        const raw = this.voiceChannelOccupantsRaw(server, channel);
        return { ...raw, names: this.rankVoiceOccupants(raw) };
    }

    voiceChannelOccupantsRaw(server, channel) {
        const roomId = this.voiceRoomKeyForChannel(server.id, channel.id);
        const inThisCall = this.voiceLiveCallType?.() === 'channel' && String(this.voice.roomId || '') === roomId;
        if (inThisCall) {
            const names = Array.isArray(this.voice.participants) ? this.voice.participants.filter(Boolean) : [];
            return { names, joinedAt: this.voice.joinedAt || {}, states: this.voice.memberStates || {} };
        }
        const live = this._serverVoicePresence?.[server.id]?.[channel.id];
        if (!live) return { names: [], joinedAt: {}, states: {} };
        // Снимок состава приходит с сервера с опозданием, а наша комната живая. Всё, что
        // живая комната говорит о людях, главнее снимка: кто сидит в нашем канале, не может
        // одновременно стоять в этом, и мы сами — тоже (иначе после своего перехода в старом
        // канале оставалась «копия» до следующего опроса).
        const inChannelCall = this.voiceLiveCallType?.() === 'channel' && String(this.voice.serverId || '') === String(server.id);
        if (!inChannelCall) return live;
        const here = new Set((Array.isArray(this.voice.participants) ? this.voice.participants : [])
            .map(name => String(name || '').trim().toLowerCase()));
        const me = String(this.myName?.() || '').trim().toLowerCase();
        if (me) here.add(me);
        const names = live.names.filter(name => !here.has(String(name).toLowerCase()));
        if (names.length === live.names.length) return live;
        return { ...live, names };
    }

    // Перечитать состав каналов скоро: серия событий (вышел → зашёл) схлопывается в один
    // запрос. Зовётся по пушу сервера (server_voice_changed) и после своего входа/выхода.
    scheduleServerVoiceRefresh(delay = 120) {
        clearTimeout(this._serverVoiceRefreshTimer);
        this._serverVoiceRefreshTimer = setTimeout(() => {
            this._serverVoiceRefreshTimer = null;
            if (this.S.navMode !== 'servers') return;
            void this.refreshServerVoicePresence();
        }, delay);
    }

    async refreshServerVoicePresence() {
        const server = this.currentServer?.();
        if (!server?.id) return;
        // Ответы приходят не по порядку (опрос, пуш и свой вход шлют запросы почти
        // одновременно): применяется только ответ на самый поздний запрос, иначе устаревший
        // снимок возвращал в список людей, которые уже перешли.
        const seq = (this._serverVoiceSeq = (this._serverVoiceSeq || 0) + 1);
        try {
            const res = await this.apiFetch(`/api/servers/${encodeURIComponent(server.id)}/voice`);
            if (!res.ok) return;
            const data = await res.json();
            if (seq !== this._serverVoiceSeq) return;
            const channels = {};
            for (const [cid, raw] of Object.entries(data.channels || {})) {
                const joinedAt = this.parseVoiceJoinedAt(raw.joinedAt);
                const names = (Array.isArray(raw.participants) ? raw.participants : [])
                    .map(name => String(name || '').trim()).filter(Boolean)
                    .sort((a, b) => ((joinedAt[a.toLowerCase()] || 0) - (joinedAt[b.toLowerCase()] || 0)) || a.localeCompare(b));
                if (names.length) channels[cid] = { names, joinedAt, states: this.parseVoiceMemberStates(raw.states) };
            }
            const before = JSON.stringify(this._serverVoicePresence?.[server.id] || {});
            if (!this._serverVoicePresence) this._serverVoicePresence = {};
            this._serverVoicePresence[server.id] = channels;
            if (JSON.stringify(channels) !== before && this.S.navMode === 'servers') this.renderServers();
        } catch (e) { /* список — удобство, не критично */ }
    }

    ensureServerVoicePoll() {
        if (this._serverVoiceTimer) return;
        let tick = 0;
        void this.refreshServerVoicePresence();
        this._serverVoiceTimer = setInterval(() => {
            if (this.S.navMode !== 'servers' || !this.currentServer?.()) {
                this.stopServerVoicePoll();
                return;
            }
            this.fillVoiceChannelTimers();
            tick += 1;
            if (tick % 5 === 0 && document.visibilityState !== 'hidden') void this.refreshServerVoicePresence();
        }, 1000);
    }

    stopServerVoicePoll() {
        if (!this._serverVoiceTimer) return;
        clearInterval(this._serverVoiceTimer);
        this._serverVoiceTimer = null;
    }

    voiceElapsedLabel(sinceMs) {
        const total = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const sec = total % 60;
        const mm = h ? String(m).padStart(2, '0') : String(m);
        return `${h ? `${h}:` : ''}${mm}:${String(sec).padStart(2, '0')}`;
    }

    // Текст секундомера не входит в разметку (она сравнивается с прошлой, и
    // тикающие секунды пересобирали бы список под курсором) — вписывается сюда.
    fillVoiceChannelTimers() {
        for (const el of document.querySelectorAll('[data-voice-since]')) {
            const since = Number(el.getAttribute('data-voice-since')) || 0;
            if (!since) continue;
            const label = this.voiceElapsedLabel(since);
            if (el.textContent !== label) el.textContent = label;
        }
    }

    // Строки участников под голосовым каналом: аватар, имя, игра («Играет в …»),
    // справа — «В ЭФИРЕ» (показывает экран), камера, выключенный микрофон/звук.
    voiceChannelMembersHTML(server, channel, occupants) {
        if (!occupants.names.length) return '';
        const me = String(this.myName?.() || '').trim().toLowerCase();
        const roomId = this.voiceRoomKeyForChannel(server.id, channel.id);
        const inThisCall = this.voiceLiveCallType?.() === 'channel' && String(this.voice.roomId || '') === roomId;
        const subOf = (name) => {
            const key = name.toLowerCase();
            // Свой подканал — из живого состояния: эхо сервера приходит позже клика.
            return inThisCall && key === me ? String(this.voice.subChannel || '') : String(occupants.states?.[key]?.sub || '');
        };
        const row = (name) => {
            const key = name.toLowerCase();
            const st = occupants.states?.[key] || {};
            const game = this.gameActivityFor?.(name);
            // Игра — только значок, слева от аватара; название в подсказке. Слот
            // занят всегда (пустой у тех, кто не играет), чтобы аватары стояли ровно.
            const activity = `<span class="svm-game"${game ? ` title="${this.esc(this.gameActivityLabel(game))}"` : ' aria-hidden="true"'}>${game ? this.gameActivityIconHTML() : ''}</span>`;
            const flags = [
                st.screen ? '<span class="svm-live">В эфире</span>' : '',
                st.camera ? `<span class="svm-flag" title="Камера включена">${this.voiceIcon('cam')}</span>` : '',
                st.deafened
                    ? `<span class="svm-flag is-off" title="Звук выключен">${this.voiceIcon('headphones-off')}</span>`
                    : (st.muted ? `<span class="svm-flag is-off" title="Микрофон выключен">${this.voiceIcon('mic-off')}</span>` : ''),
            ].join('');
            // Тянуть можно себя (быстрый переход) и, при праве сервера, других людей.
            const draggable = key === me || !!server.canMoveMembers;
            return `<div class="sidebar-voice-member" data-peer="${this.esc(key)}" data-name="${this.esc(name)}"${draggable ? ' draggable="true"' : ''}>
                ${activity}
                <span class="svm-ava">${this.renderAvatarHTML(name, 'avatar-img', name)}</span>
                <span class="svm-name">${this.esc(name)}</span>
                <span class="svm-flags">${flags}</span>
            </div>`;
        };
        // Подканалы (docs/TASKS_BACKLOG.md §4): когда они есть, люди идут группами — основной
        // канал, затем каждый подканал со счётчиком. В группу, где мы не сидим, можно перейти
        // кликом; рядом — громкость, на которой мы её слышим (ползунки — в настройках звука).
        const groups = new Map();
        for (const name of occupants.names) {
            const sub = subOf(name);
            if (!groups.has(sub)) groups.set(sub, []);
            groups.get(sub).push(name);
        }
        // Люди основного канала сидят как обычно, сразу под строкой канала (без заголовка
        // «Основной канал»); подканалы — ветки, которые отходят от иконки канала сплошной линией.
        const subs = [...groups.keys()].filter(Boolean).sort((x, y) => x.localeCompare(y));
        const main = (groups.get('') || []).map(row).join('');
        const hasSubs = subs.length > 0;
        let rows = main;
        if (hasSubs) {
            // Ствол — сплошная линия слева от иконки канала вниз: люди основного канала и все ветки,
            // кроме последней. Последняя ветка стоит ПОСЛЕ ствола и замыкает его изгибом.
            const lastSub = subs[subs.length - 1];
            const trunkBranches = subs.slice(0, -1).map(k => this.voiceSubGroupHTML(k, groups, row, inThisCall)).join('');
            const trunk = main || trunkBranches ? `<div class="svm-trunk">${main}${trunkBranches}</div>` : '';
            rows = trunk + this.voiceSubGroupHTML(lastSub, groups, row, inThisCall, { last: true, noTrunk: !trunk });
        }
        return `<div class="sidebar-voice-members${hasSubs ? ' has-subs' : ''}" data-server-id="${this.esc(server.id)}" data-channel-id="${this.esc(channel.id)}" data-channel-kind="voice">${rows}</div>`;
    }

    voiceSubGroupHTML(sub, groups, row, inThisCall, { last = false, noTrunk = false } = {}) {
        const names = groups.get(sub) || [];
        if (!names.length) return '';
        const mine = String(this.voice.subChannel || '');
        const here = inThisCall && sub === mine;
        const label = sub || 'Основной канал';
        // Громкость этой группы для нас: из основного канала подканалы слышны на `outside`,
        // из подканала всё чужое — на `inside`.
        const pct = this.zoneVolumePercent(sub);
        const chip = inThisCall && !here
            ? `<span class="svm-group-vol" title="Громкость этой группы — нажмите на название" aria-label="Громкость группы ${this.esc(label)}: ${Number(pct)}%">${pct}%</span>`
            : (here ? '<span class="svm-group-here">вы здесь</span>' : '');
        // Ветка дерева под строкой канала: заголовок с ответвлением и люди внутри, с вертикальной
        // линией слева — подканал виден именно подветкой канала, а не отдельной группой.
        return `<div class="svm-branch${last ? ' is-last' : ''}${noTrunk ? ' no-trunk' : ''}">
            <div class="svm-group${here ? ' is-here' : ''}${inThisCall ? ' is-joinable' : ''}" data-sub="${this.esc(sub)}"${inThisCall ? ' role="button" tabindex="0"' : ''}>
                <span class="svm-group-name">${this.esc(label)}</span><span class="svm-group-count">${names.length}</span>${chip}
            </div>${names.map(row).join('')}
        </div>`;
    }

    // ── Превью голосового канала ─────────────────────────────────────────
    // Комнатные voice_room_state приходят только тем, кто в комнате, поэтому
    // снаружи канал выглядел пустым. Пока открыт экран «Зайти в канал»,
    // спрашиваем сервер (GET …/channels/:id/voice) раз в несколько секунд.
    voicePresenceKey() {
        const server = this.currentServer?.();
        const channel = this.currentChannel?.();
        return server?.id && channel?.id ? `${server.id}:${channel.id}` : '';
    }

    voicePresenceNames() {
        const data = this._voicePresence;
        if (!data || data.key !== this.voicePresenceKey()) return [];
        return this.rankVoiceOccupants({ names: data.names, joinedAt: data.joinedAt, states: data.states });
    }

    voicePresenceStates() {
        const data = this._voicePresence;
        return (data && data.key === this.voicePresenceKey()) ? (data.states || {}) : {};
    }

    async refreshVoicePresence() {
        const key = this.voicePresenceKey();
        if (!key) return;
        const [serverId, channelId] = [this.currentServer().id, this.currentChannel().id];
        try {
            const res = await this.apiFetch(`/api/servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/voice`);
            if (!res.ok) return;
            const data = await res.json();
            const joinedAt = this.parseVoiceJoinedAt(data.joinedAt);
            const names = (Array.isArray(data.participants) ? data.participants : [])
                .map(name => String(name || '').trim()).filter(Boolean)
                .sort((a, b) => ((joinedAt[a.toLowerCase()] || 0) - (joinedAt[b.toLowerCase()] || 0)) || a.localeCompare(b));
            const prev = this._voicePresence;
            const states = this.parseVoiceMemberStates(data.states);
            const changed = !prev || prev.key !== key || prev.names.join('\n') !== names.join('\n')
                || JSON.stringify(prev.states) !== JSON.stringify(states);
            this._voicePresence = { key, names, joinedAt, states };
            if (changed && key === this.voicePresenceKey()) this.scheduleRenderVoicePanel(0);
        } catch (e) { /* превью — удобство, не критично */ }
    }

    ensureVoicePresencePoll() {
        if (this._voicePresenceTimer) return;
        void this.refreshVoicePresence();
        this._voicePresenceTimer = setInterval(() => {
            if (document.visibilityState === 'hidden' || !document.getElementById('viewChat')?.classList.contains('active')) return;
            void this.refreshVoicePresence();
        }, 4000);
    }

    stopVoicePresencePoll() {
        if (!this._voicePresenceTimer) return;
        clearInterval(this._voicePresenceTimer);
        this._voicePresenceTimer = null;
    }

    // Discord-style call stage: one rectangular tile per participant, avatar in
    // the middle, name badge at the bottom — the tile *is* the participant list,
    // and it's also where that participant's camera feed mounts (see
    // mountVoiceVideoElements, which fills `.voice-tile-media` by data-peer).
    // Keyed on the lowercased name because every other voice code path
    // (participants, remoteVideos, remoteAudios) normalises that way.
    // Красной карточки «Х показывает экран · В эфире» над плитками превью больше нет —
    // пользователь попросил её убрать (2026-11-11). Кто показывает экран, видно по
    // метке «В эфире» у его строки в списке канала (voiceChannelMembersHTML).
    // previewNames — превью голосового канала, в котором мы не состоим: показываем
    // только тех, кого назвал сервер (voicePresenceNames), без нас самих и без
    // медиа-карт текущего звонка.
    /** Пустой голосовой канал: иллюстрация (scripts/build_decor.py, voice_empty_svg —
     *  микрофон посреди пустой «комнаты»), заголовок и подсказка. Подпись выбирается по
     *  id канала — у канала она всегда одна и та же, а соседние каналы не выглядят
     *  копиями. Кнопка «Зайти в канал» остаётся в панели ниже (voice-join-bar). */
    voiceEmptySceneHTML() {
        const scenes = [
            { title: 'Микрофон свободен', sub: 'Зайдите первым — остальные увидят вас в списке канала и смогут присоединиться.' },
            { title: 'Здесь пока тихо', sub: 'Канал ждёт первого голоса. Зайдите — и друзья увидят, что вы на связи.' },
            { title: 'Никого в эфире', sub: 'Начните разговор: как только вы зайдёте, канал оживёт у всех участников сервера.' },
        ];
        const key = String(this.currentChannel()?.id || this.currentChannel()?.name || '');
        let hash = 0;
        for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
        const scene = scenes[hash % scenes.length];
        return `<div class="voice-empty-scene">
            <div class="voice-empty-art" aria-hidden="true"></div>
            <div class="voice-empty-title">${this.esc(scene.title)}</div>
            <div class="voice-empty-sub">${this.esc(scene.sub)}</div>
        </div>`;
    }

    renderVoiceTiles(previewNames = null, previewStates = null) {
        const seen = new Set();
        const participants = [];
        const push = name => {
            const raw = String(name || '').trim();
            if (!raw) return;
            const key = raw.toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);
            participants.push(raw);
        };
        if (Array.isArray(previewNames)) {
            for (const name of previewNames) push(name);
        } else {
            push(this.myName());
            for (const name of (Array.isArray(this.voice.participants) ? this.voice.participants : [])) push(name);
            // Someone whose media arrived before the room-state snapshot listing them
            // would otherwise have a video element with no tile to mount into.
            for (const name of this.voice.remoteVideos.keys()) push(name);
            for (const name of this.voice.remoteAudios.keys()) push(name);
        }

        if (!participants.length) {
            return Array.isArray(previewNames)
                ? this.voiceEmptySceneHTML()
                : '<div class="voice-empty">Пока никого нет</div>';
        }
        const myName = String(this.myName() || '').trim().toLowerCase();
        // Превью уже упорядочено (эфир → камера → время входа) тем же правилом, что и
        // список слева; пересортировка по живым картам звонка (их у нас нет) сбила бы его.
        const { shown, overflow } = Array.isArray(previewNames)
            ? { shown: participants.slice(0, this.voiceTileLimit()), overflow: participants.slice(this.voiceTileLimit()) }
            : this.splitVoiceParticipants(participants);
        const tiles = `<div class="voice-tiles" id="voiceTiles">` + shown.map(name => {
            const key = name.toLowerCase();
            const mine = key === myName;
            // Чужие микрофон и звук — по самоописанию участника (voice_state); клиент
            // старой версии его не шлёт, и тогда значка нет, а не догадка.
            const states = Array.isArray(previewNames) ? previewStates : this.voice.memberStates;
            const muted = mine ? !!this.voice.muted : !!states?.[key]?.muted;
            const deafened = mine ? !!this.voice.deafened : !!states?.[key]?.deafened;
            // В превью видео нет, но у человека с включённой камерой вместо аватара —
            // плейсхолдер веб-камеры: так сразу видно, кто покажется в кадре.
            const camHint = Array.isArray(previewNames) && !!states?.[key]?.camera;
            // Подканал человека (voice_state.sub): метка на плитке; у тех, кто в другой зоне,
            // плитка приглушена — слышно их по громкости зон (prefs.js, subZoneFactor).
            const tileSub = Array.isArray(previewNames) ? '' : String((mine ? this.voice.subChannel : states?.[key]?.sub) || '');
            const otherZone = !mine && !Array.isArray(previewNames) && tileSub !== String(this.voice.subChannel || '');
            return `
                <div class="voice-tile ${mine ? 'mine' : ''}${camHint ? ' cam-hint' : ''}${otherZone ? ' other-zone' : ''}" data-peer="${this.esc(key)}" data-name="${this.esc(name)}">
                    <canvas class="voice-wave-edge" aria-hidden="true"></canvas>
                    <div class="voice-tile-media"></div>
                    <div class="voice-tile-person">
                        <canvas class="voice-wave" aria-hidden="true"></canvas>
                        <div class="voice-tile-avatar">${camHint ? this.voiceIcon('cam') : this.renderAvatarHTML(name, 'voice-tile-ava', name)}</div>
                    </div>
                    <div class="voice-tile-footer">
                        ${deafened
                            ? `<span class="voice-tile-mic muted" title="Звук выключен">${this.voiceIcon('headphones-off')}</span>`
                            : (muted ? `<span class="voice-tile-mic muted" title="Микрофон выключен">${this.voiceIcon('mic-off')}</span>` : '')}
                        <span class="voice-tile-name">${this.esc(name)}</span>
                        ${tileSub ? `<span class="voice-tile-sub" title="Подканал: ${this.esc(tileSub)}">${this.esc(tileSub)}</span>` : ''}
                    </div>
                </div>
            `;
        }).join('') + `</div>`;
        if (!overflow.length) return `<div class="voice-tiles-wrap" id="voiceTilesWrap">${tiles}</div>`;
        const dots = overflow.map(name => {
            const key = name.toLowerCase();
            return `<div class="voice-dot" data-peer="${this.esc(key)}" data-name="${this.esc(name)}" title="${this.esc(name)}">${this.renderAvatarHTML(name, 'avatar-img', name)}</div>`;
        }).join('');
        return `<div class="voice-tiles-wrap" id="voiceTilesWrap">${tiles}`
            + `<div class="voice-overflow" id="voiceOverflow" role="group" aria-label="${this.esc('Ещё ' + overflow.length)}">`
            + `<span class="voice-overflow-label">Ещё ${overflow.length}</span>${dots}</div></div>`;
    }

    // Самоописание участников комнаты (voice_state): имя в нижнем регистре →
    // {muted, deafened, camera, screen}. Протокол раньше не нёс состояния собеседников,
    // поэтому чужой микрофон и камера нигде не показывались.
    parseVoiceMemberStates(raw) {
        const out = {};
        if (!raw || typeof raw !== 'object') return out;
        for (const [name, st] of Object.entries(raw)) {
            const key = String(name || '').trim().toLowerCase();
            if (!key || !st || typeof st !== 'object') continue;
            out[key] = { muted: !!st.muted, deafened: !!st.deafened, camera: !!st.camera, screen: !!st.screen, sub: typeof st.sub === 'string' ? st.sub : '' };
        }
        return out;
    }

    // Сообщает серверу, что у нас с микрофоном/звуком/камерой/экраном. Вызывается из
    // renderVoicePanel (его зовёт каждый переход состояния звонка) и с keepalive;
    // повтор того же состояния не шлётся, пока не сменилась сессия в комнате.
    syncVoiceMemberState({ force = false } = {}) {
        const roomId = String(this.voice.roomId || '').trim();
        const status = String(this.voice.status || '');
        const roomType = String(this.voice.roomType || '').trim();
        if (!roomId || (status !== 'connecting' && status !== 'connected') || (roomType !== 'channel' && roomType !== 'dm')) return;
        const me = String(this.myName() || '').trim().toLowerCase();
        const state = {
            muted: !!this.voice.muted,
            deafened: !!this.voice.deafened,
            camera: !!this.voice.cameraOn,
            screen: !!this.voice.screenSharing,
        };
        // Подканал — только у голосового канала; сервер без поля его просто не хранит.
        if (roomType === 'channel' && this.voice.subChannel) state.sub = String(this.voice.subChannel);
        // Время входа в сигнатуре: после выхода и повторного входа сервер забыл
        // состояние, и оно должно уйти заново.
        const signature = `${roomId}|${this.voice.joinedAt?.[me] || 0}|${JSON.stringify(state)}`;
        if (!force && signature === this._voiceStateSig) return;
        this._voiceStateSig = signature;
        this.sendVoiceEvent({ type: 'voice_state', roomId, roomType, ...state });
    }

    // ── Подканалы (2026-12-17, docs/TASKS_BACKLOG.md §4) ─────────────────────
    // Подканал — метка участника в голосовом канале (`voice_state.sub`): комната и mesh общие,
    // сервер ничего не маршрутизирует. Кого слышно, решает каждый у себя: основной канал →
    // подканал (`subVolumes.outside`, по умолчанию 0 %), подканал → основной канал
    // (`subVolumes.inside`, 30 %). Регулировка только локальная (prefs.js, subZoneFactor).
    // Подканал исчезает, когда в нём никого нет.
    voiceSubGroups() {
        const states = this.voice.memberStates || {};
        const me = String(this.myName() || '').trim().toLowerCase();
        const counts = new Map();
        for (const name of this.voice.participants || []) {
            const key = String(name).trim().toLowerCase();
            const sub = key === me ? String(this.voice.subChannel || '') : String(states[key]?.sub || '');
            counts.set(sub, (counts.get(sub) || 0) + 1);
        }
        if (!counts.has('')) counts.set('', 0);
        return counts;
    }

    setVoiceSubChannel(name) {
        const next = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 32);
        if (String(this.voice.subChannel || '') === next) return;
        this.voice.subChannel = next;
        this.syncVoiceMemberState({ force: true });
        this.applyAllRemoteBoost?.();
        this.renderVoicePanel?.();
        if (this.S?.navMode === 'servers') this.renderServers?.();
    }

    // «+» у голосового канала в левой колонке: имя нового подканала, создающий в него входит.
    openVoiceSubCreate() {
        if (document.getElementById('voicePickerOverlay')) return;
        if (String(this.voice.roomType || '') !== 'channel') return;
        const overlay = this.mountVoicePicker({
            title: 'Новый подканал',
            confirmLabel: 'Создать',
            bodyHtml: `<input type="text" id="voiceSubName" class="voice-sub-input" maxlength="32" placeholder="Название (необязательно)" autocomplete="off" aria-label="Название подканала">
                <p class="voice-picker-note">Вы перейдёте в него сразу. Из основного канала подканал слышен на ${this.subVolumePercent('outside')}%, основной канал из подканала — на ${this.subVolumePercent('inside')}%: громкость каждого — нажатием на канал или подканал.</p>`,
            onConfirm: (ov) => {
                const typed = String(ov.querySelector('#voiceSubName')?.value || '').replace(/\s+/g, ' ').trim();
                const taken = this.voiceSubGroups();
                let name = typed;
                if (!name) {
                    let n = 1;
                    while (taken.has(`Подканал ${n}`)) n += 1;
                    name = `Подканал ${n}`;
                }
                this.setVoiceSubChannel(name);
                return true;
            },
        });
        const input = overlay.querySelector('#voiceSubName');
        input?.focus();
        input?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); overlay.querySelector('#voicePickerConfirm')?.click(); }
        });
    }

    // Keys are lowercased so lookups match every other voice map.
    parseVoiceJoinedAt(raw) {
        const out = {};
        if (!raw || typeof raw !== 'object') return out;
        for (const [name, ms] of Object.entries(raw)) {
            const key = String(name || '').trim().toLowerCase();
            const value = Number(ms);
            if (key && Number.isFinite(value) && value > 0) out[key] = value;
        }
        return out;
    }

    // Who gets a tile, in what order. Screen shares come first, then cameras, then
    // everyone else by time spent in the room (server-stamped entry time, so every
    // client ranks the same way). Speaking is deliberately NOT a key: the grid would
    // reshuffle on every pause in a conversation, and speakers already have a ring.
    rankVoiceParticipants(participants) {
        const me = String(this.myName() || '').trim().toLowerCase();
        const sharers = new Set(Array.from(this.voice.remoteScreens.keys(), name => String(name).trim().toLowerCase()));
        if (this.voice.screenSharing) sharers.add(me);
        const cameras = new Set(Array.from(this.voice.remoteVideos.keys(), name => String(name).trim().toLowerCase()));
        if (this.voice.cameraOn) cameras.add(me);
        // Самоописание участников (voice_state) знает про экран и камеру ещё до того,
        // как дошло видео: эфир и камера поднимают человека наверх сразу.
        for (const [key, st] of Object.entries(this.voice.memberStates || {})) {
            if (st.screen) sharers.add(key);
            if (st.camera) cameras.add(key);
        }
        const joinedAt = this.voice.joinedAt || {};
        const firstSeen = this.voice.firstSeen instanceof Map ? this.voice.firstSeen : (this.voice.firstSeen = new Map());
        const now = Date.now();
        const tenure = key => {
            if (joinedAt[key]) return joinedAt[key];
            // Server did not stamp this person (older server): the first moment this
            // client saw them is the next best thing.
            if (!firstSeen.has(key)) firstSeen.set(key, now);
            return firstSeen.get(key);
        };
        const rows = participants.map(name => {
            const key = name.toLowerCase();
            return { name, key, rank: sharers.has(key) ? 0 : (cameras.has(key) ? 1 : 2), since: tenure(key) };
        });
        rows.sort((a, b) => (a.rank - b.rank) || (a.since - b.since) || a.key.localeCompare(b.key));
        return rows.map(row => row.name);
    }

    // Чужие демонстрации: имя → <video> или null. null — человек показывает экран (так
    // говорит voice_state), но данных по нему нет: в SFU экран идёт зрителю только после
    // «Смотреть» (voice_sfu_watch), до тех пор плитка — размытая заглушка.
    remoteScreenPeers() {
        const out = new Map(this.voice.remoteScreens);
        if (!this.voiceVideoViaSfu?.()) return out;
        const me = String(this.myName() || '').trim().toLowerCase();
        const have = new Set(Array.from(out.keys(), name => String(name).trim().toLowerCase()));
        for (const name of this.voice.participants || []) {
            const key = String(name || '').trim().toLowerCase();
            if (!key || key === me || have.has(key)) continue;
            if (this.voice.memberStates?.[key]?.screen) out.set(String(name).trim(), null);
        }
        return out;
    }

    voiceTileLimit() {
        const staged = !!(this.voice.screenSharing || this.remoteScreenPeers().size);
        return staged ? ZaliInterface.MAX_VOICE_TILES_WITH_STAGE : ZaliInterface.MAX_VOICE_TILES;
    }

    // Top N of the ranking get tiles, the rest become circles. Our own tile is
    // always among them: a late joiner to a full room must still see themselves.
    splitVoiceParticipants(participants) {
        const limit = this.voiceTileLimit();
        const ranked = this.rankVoiceParticipants(participants);
        if (ranked.length <= limit) return { shown: ranked, overflow: [] };
        const me = String(this.myName() || '').trim().toLowerCase();
        let shown = ranked.slice(0, limit);
        let overflow = ranked.slice(limit);
        if (me && !shown.some(name => name.toLowerCase() === me)) {
            const mine = overflow.find(name => name.toLowerCase() === me);
            if (mine) {
                overflow = overflow.filter(name => name !== mine);
                overflow.unshift(shown[shown.length - 1]);
                shown = shown.slice(0, -1).concat(mine);
            }
        }
        return { shown, overflow };
    }

    // The expanded grid shows 16:9 tiles that keep their shape and leave the rest of
    // the area empty, so the grid cannot be left to CSS auto-fit: pick the column
    // count whose tile comes out largest in the box we actually have.
    fitVoiceTiles() {
        const tiles = document.getElementById('voiceTiles');
        const host = tiles?.closest('.voice-call-expanded-grid');
        if (!tiles || !host) return;
        const panel = host.closest('.voice-panel');
        if (panel?.classList.contains('has-stage')) return;
        const count = tiles.children.length;
        const width = tiles.clientWidth;
        const height = tiles.clientHeight;
        if (!count || width <= 0 || height <= 0) return;
        // Волне по краю плитки нужен просвет на два гребня (style.css, data-voice-wave-edge).
        const gap = this._voiceWaveOnEdge ? 26 : 10;
        // Телефон: плитки не держат 16:9, а делят всю область поровну — на узком
        // экране 16:9 оставляет под и над сеткой пустые полосы. Колонок 1 для
        // 1–3 участников, 2 до восьми, дальше 3; CSS растягивает строки на 1fr.
        const phone = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 760px)').matches;
        if (phone) {
            const c = count <= 3 ? 1 : count <= 8 ? 2 : 3;
            const r = Math.ceil(count / c);
            const tw = (width - (c - 1) * gap) / c;
            const th = (height - (r - 1) * gap) / r;
            tiles.style.setProperty('--vt-cols', String(c));
            // Без карточки вокруг аватар и есть «человек на экране»: крупнее, до 180 px.
            tiles.style.setProperty('--vt-av', `${Math.max(40, Math.min(180, Math.round(Math.min(tw, th) * 0.5)))}px`);
            if (typeof ResizeObserver === 'function' && this._voiceTilesObserved !== tiles) {
                this._voiceTilesObserver?.disconnect();
                this._voiceTilesObserver = new ResizeObserver(() => this.fitVoiceTiles());
                this._voiceTilesObserver.observe(tiles);
                this._voiceTilesObserved = tiles;
            }
            return;
        }
        let best = { w: 0, c: 1 };
        for (let c = 1; c <= count; c++) {
            const r = Math.ceil(count / c);
            const byWidth = (width - (c - 1) * gap) / c;
            const byHeight = ((height - (r - 1) * gap) / r) * 16 / 9;
            const w = Math.min(byWidth, byHeight);
            if (w > best.w) best = { w, c };
        }
        const w = Math.max(96, Math.floor(best.w));
        tiles.style.setProperty('--vt-cols', String(best.c));
        tiles.style.setProperty('--vt-w', `${w}px`);
        tiles.style.setProperty('--vt-av', `${Math.max(32, Math.min(96, Math.round(w * 0.28)))}px`);
        if (typeof ResizeObserver === 'function') {
            if (this._voiceTilesObserved !== tiles) {
                this._voiceTilesObserver?.disconnect();
                this._voiceTilesObserver = new ResizeObserver(() => this.fitVoiceTiles());
                this._voiceTilesObserver.observe(tiles);
                this._voiceTilesObserved = tiles;
            }
        }
    }

    // Компактный идущий звонок: таймер, затем микрофон и звук, затем «сбросить».
    // Один и тот же фрагмент рисуется в двух местах — в титлбаре (#tbCall, на
    // стороне, противоположной кнопкам окна) и в полосе над вкладками
    // (#voiceCallStrip, видна только на телефоне, где титлбара нет), — поэтому
    // кнопки адресуются data-voice-action, а не id. Таймер — кнопка: открывает
    // полный интерфейс звонка (openActiveVoiceCall).
    // Время в разметку не входит: HTML сравнивается с прошлым, и тикающие
    // секунды пересобирали бы кнопки прямо под курсором (клик терялся).
    // Его вписывает fillVoiceCallTimers() — сразу после вставки и по таймеру.
    fillVoiceCallTimers() {
        const label = this.voiceCallClockLabel();
        for (const el of document.querySelectorAll('[data-voice-timer]')) {
            if (el.textContent !== label) el.textContent = label;
        }
    }

    renderVoiceCompactCall({ title }) {
        const muteLabel = this.voice.muted ? 'Включить микрофон' : 'Выключить микрофон';
        const deafenLabel = this.voice.deafened ? 'Включить звук' : 'Выключить звук';
        const openLabel = `${title} — открыть звонок`;
        return `
            <div class="voice-compact" role="group" aria-label="${this.esc(title)}">
                <button class="voice-compact-timer" type="button" data-voice-action="open" title="${this.esc(openLabel)}" aria-label="${this.esc(openLabel)}">
                    <span class="voice-compact-dot" aria-hidden="true"></span>
                    <span class="voice-compact-time" data-voice-timer></span>
                </button>
                <button class="voice-compact-btn${this.voice.muted ? ' is-off' : ''}" type="button" data-voice-action="mute" title="${this.esc(muteLabel)}" aria-label="${this.esc(muteLabel)}" aria-pressed="${this.voice.muted ? 'true' : 'false'}">${this.voiceIcon(this.voice.muted ? 'mic-off' : 'mic')}</button>
                <button class="voice-compact-btn${this.voice.deafened ? ' is-off' : ''}" type="button" data-voice-action="deafen" title="${this.esc(deafenLabel)}" aria-label="${this.esc(deafenLabel)}" aria-pressed="${this.voice.deafened ? 'true' : 'false'}">${this.voiceIcon(this.voice.deafened ? 'headphones-off' : 'headphones')}</button>
                <button class="voice-compact-btn is-hangup" type="button" data-voice-action="leave" title="Завершить звонок" aria-label="Завершить звонок">${this.voiceIcon('phone-down')}</button>
            </div>
        `;
    }

    // Входящий звонок — одна строка: кто звонит, «Отклонить», «Принять». Живёт
    // в полосе над вкладками и видна с любого экрана — и для обычного входящего,
    // и для звонящего поверх идущего разговора (личного или голосового канала). Кнопки со своими id: панель
    // чата может одновременно держать свои (#voiceAcceptBtn и т. п.).
    // «Принять» стоит последней — справа, под большим пальцем и там, где её
    // ищут по привычке; «Отклонить» — красная положенная трубка слева от неё.
    renderVoiceIncomingStrip(invite) {
        const from = String(invite?.from || '').trim();
        const waiting = !!invite?.waiting;
        const inChannel = waiting && this.voice.roomType === 'channel';
        const label = from ? `Входящий звонок от ${from}` : 'Входящий звонок';
        const note = !waiting ? 'звонит' : inChannel ? 'звонит · вы в канале' : 'звонит · вы в звонке';
        const acceptTitle = !waiting ? 'Принять звонок'
            : inChannel ? 'Выйти из канала и принять звонок' : 'Завершить текущий звонок и принять этот';
        const rejectTitle = !waiting ? 'Отклонить звонок'
            : inChannel ? 'Отклонить и остаться в канале' : 'Отклонить и продолжить разговор';
        return `
            <div class="voice-incoming" role="group" aria-label="${this.esc(label)}">
                <div class="voice-incoming-who">
                    <span class="voice-incoming-ava" aria-hidden="true">${from ? this.renderAvatarHTML(from, 'avatar-img', from) : ''}</span>
                    <span class="voice-incoming-name">${this.esc(from || 'Входящий звонок')}</span>
                    <span class="voice-incoming-note">${note}</span>
                </div>
                <div class="voice-incoming-actions">
                    <button class="voice-incoming-btn is-decline" type="button" id="voiceStripRejectBtn" title="${this.esc(rejectTitle)}" aria-label="${this.esc(rejectTitle)}">${this.voiceIcon('phone-down')}<span>Отклонить</span></button>
                    <button class="voice-incoming-btn is-accept" type="button" id="voiceStripAcceptBtn" title="${this.esc(acceptTitle)}" aria-label="${this.esc(acceptTitle)}">${this.voiceIcon('phone')}<span>Принять</span></button>
                </div>
            </div>
        `;
    }

    // Fullscreen (within the chat window) call view: dynamic grid of 16:9 tiles,
    // one per participant, reusing renderVoiceTiles()/mountVoiceVideoElements()
    // as-is so a participant's camera feed replaces their tile exactly like it
    // already does in the collapsed layout — nothing about tile mounting changes,
    // only where the tiles are shown.
    // `embedded` is the voice channel's own view: the call is the whole screen
    // there already, so there is nothing to collapse back to.
    renderVoiceCallExpanded({ title, actionButtons, embedded = false, preview = null }) {
        if (preview) {
            // Своей шапки у канала нет: название и тип уже в шапке чата над ним, кто
            // внутри — на плитках и под строкой канала слева.
            return `
                <div class="voice-call-expanded embedded is-preview" id="voiceCallExpanded">
                    <div class="voice-stage" id="voiceStage"></div>
                    <div class="voice-call-expanded-grid">${this.renderVoiceTiles(preview.names, preview.states)}</div>
                    <div class="voice-join-bar">${actionButtons.join('')}</div>
                </div>
            `;
        }
        // В голосовом канале шапки нет: название — в шапке чата, таймер — в строке
        // канала слева и в титлбаре; третий заголовок и третий таймер были шумом.
        const header = embedded
            ? ''
            : `<div class="voice-call-expanded-header" id="voiceCollapseBar" role="button" tabindex="0" aria-label="Свернуть звонок">
                    <button class="voice-call-collapse-btn" type="button" id="voiceCollapseBtn" title="Свернуть" aria-label="Свернуть">${this.voiceIcon('chevron-down')}</button>
                    <div class="voice-call-expanded-title">${this.esc(title)}</div>
                    <div class="voice-call-expanded-timer" id="voiceCallExpandedTimer" data-voice-timer></div>
                </div>`;
        return `
            <div class="voice-call-expanded ${embedded ? 'embedded' : ''}" id="voiceCallExpanded">
                ${header}
                ${this.renderMicAlert()}
                <div class="voice-stage" id="voiceStage"></div>
                <div class="voice-call-expanded-grid">${this.renderVoiceTiles()}</div>
                <div class="call-ctrl-bar voice-call-expanded-actions">${actionButtons.join('')}</div>
            </div>
        `;
    }

    renderMicAlert() {
        if (!this.voice.micError) return '';
        const button = this.voice.micSettings
            ? '<button class="voice-alert-btn" type="button" data-mic-settings>Открыть параметры Windows</button>'
            : '';
        return `<div class="voice-room-alert">${this.esc(this.voice.micError)}${button}</div>`;
    }

    renderVoiceRoomView() {
        const isVoice = this.isVoiceChannel(this.currentChannel());
        const me = String(this.myName() || '').trim().toLowerCase();
        const participants = Array.isArray(this.voice.participants)
            ? this.voice.participants.map(name => String(name || '').trim().toLowerCase()).filter(Boolean)
            : [];
        const participantMatch = me && participants.includes(me);
        // The server lists both sides as room "participants" the moment an invite is
        // created (voice.rs voice_call_invite handler), well before anyone accepts —
        // it models "who belongs to this ringing room", not "who is actually on the
        // call". Treating participantMatch alone as "active call" made the callee's
        // panel render as an already-connected call (only Завершить/mute, no
        // Принять/Отклонить) the instant the invite arrived, so the call could never
        // actually be accepted and the server's 60s ringing timeout later marked it
        // missed. Ringing/calling states must render as pending, not active.
        const pendingDmCall = this.voice.status === 'incoming' || this.voice.status === 'calling';
        const connectedDmRoom = this.voice.roomType === 'dm' && !!String(this.voice.roomId || '').trim() && !pendingDmCall && (this.voice.status === 'connected' || participantMatch);
        // For a voice channel, "active" means active in THIS channel's room. Being
        // in a call elsewhere used to render this channel as the live call — with
        // the other room's participants on its tiles.
        const isThisVoiceRoom = isVoice && this.isViewingVoiceCallRoom({ requireChatView: false });
        // 'connecting' counts: between the join click and the server's room state
        // the channel should already show the call, not the «Присоединиться» card.
        const activeRoom = isVoice ? isThisVoiceRoom && this.voiceLiveCallType() === 'channel' : connectedDmRoom;
        const outgoingTarget = this.voice.outgoingInvite?.target || this.voice.targetUser || '';
        const incomingFrom = this.voice.incomingInvite?.from || this.voice.inviter || '';
        const voiceHealth = this.voiceTraceEnabled ? this.getVoiceHealthSnapshot() : [];
        // Собеседник активного звонка — через voiceDmCallPeer(): после перезагрузки
        // посреди звонка outgoingInvite пуст, а inviter — это мы сами, если звонили
        // мы, и заголовок говорил «Активный звонок с <моё имя>».
        const activePeer = this.voiceDmCallPeer() || outgoingTarget || incomingFrom;
        const title = isVoice
            ? `Голосовой канал: ${this.currentChannel()?.name || 'room'}`
            : activeRoom
                ? `Активный звонок${activePeer ? ` с ${activePeer}` : ''}`
                : this.voice.status === 'incoming'
                    ? `Входящий звонок от ${incomingFrom}`
                    : this.voice.status === 'calling'
                        ? `Звонок ${outgoingTarget ? `к ${outgoingTarget}` : ''}`
                        : this.voice.status === 'connecting'
                            ? `Соединяемся${outgoingTarget || incomingFrom ? ` с ${outgoingTarget || incomingFrom}` : ''}`
                            : 'Голосовые вызовы';

        const actionButtons = [];
        if (isVoice) {
            if (activeRoom) {
                actionButtons.push(...this.voiceCallControlButtons('Покинуть'));
            } else {
                actionButtons.push(`<button class="voice-btn voice-join-big" type="button" id="voiceJoinBtn">${this.voiceIcon('phone')}<span>Зайти в канал</span></button>`);
            }
        } else if (this.S.navMode === 'dm' && this.S.current) {
            if (activeRoom) {
                actionButtons.push(...this.voiceCallControlButtons('Завершить'));
            } else if (this.voice.status === 'incoming' && this.voice.incomingInvite?.from) {
                actionButtons.push(`<button class="voice-btn" type="button" id="voiceAcceptBtn">${this.voiceIcon('phone')}<span>Принять</span></button>`);
                actionButtons.push(`<button class="voice-btn danger" type="button" id="voiceRejectBtn">${this.voiceIcon('phone-down')}<span>Отклонить</span></button>`);
            } else if (this.voice.status === 'calling') {
                actionButtons.push(`<button class="voice-btn danger" type="button" id="voiceCancelBtn">${this.voiceIcon('phone-down')}<span>Отменить</span></button>`);
            } else {
                actionButtons.push(`<button class="voice-btn" type="button" id="voiceCallBtn">${this.voiceIcon('phone')}<span>Позвонить</span></button>`);
                actionButtons.push(`<button class="voice-btn" type="button" id="voiceVideoCallBtn">${this.voiceIcon('video')}<span>Видеозвонок</span></button>`);
            }
        }
        const actionsBarClass = activeRoom ? 'voice-room-actions call-ctrl-bar' : 'voice-room-actions';

        // A live call never renders a bar here any more: the slim bar lives in
        // #voiceCallStrip above every tab (renderVoiceCallStrip). Inside its own
        // voice channel the call is the whole view; a DM call only takes over the
        // chat when the user opened the fullscreen grid.
        // The call timer is owned by renderVoiceCallStrip, which runs on every
        // renderVoicePanel — not here, where a non-call view used to stop it.
        if (activeRoom) {
            this.stopVoicePresencePoll();
            if (isVoice) return this.renderVoiceCallExpanded({ title, actionButtons, embedded: true });
            return this.voice.expanded ? this.renderVoiceCallExpanded({ title, actionButtons }) : '';
        }

        // Голосовой канал, в котором мы не состоим: превью (кто сейчас внутри) и
        // большая кнопка входа внизу — на месте панели управления звонком.
        if (isVoice) {
            this.ensureVoicePresencePoll();
            return this.renderVoiceCallExpanded({ title, actionButtons, embedded: true, preview: { names: this.voicePresenceNames(), states: this.voicePresenceStates() } });
        }
        this.stopVoicePresencePoll();

        const sub = isVoice
            ? 'Нажмите «Присоединиться», чтобы войти в канал'
            : this.voice.status === 'connected' ? 'Собеседник поднял трубку' : this.voice.status === 'incoming' ? 'Входящий звонок' : this.voice.status === 'calling' ? 'Ожидание ответа' : this.voice.status === 'connecting' ? 'Соединяемся' : 'Голос готов';
        return `
            <div class="voice-room-card ${activeRoom ? 'active' : ''} ${isVoice ? 'voice-channel' : ''}" data-voice-status="${this.esc(String(this.voice.status || 'idle'))}">
                <div class="voice-room-top">
                    <div>
                        <div class="voice-room-title">${this.esc(title)}</div>
                        <div class="voice-room-sub">${this.esc(sub)}</div>
                    </div>
                    <div class="voice-room-state">${this.esc(activeRoom ? 'В эфире' : isVoice ? 'Выбрано' : 'Ожидание')}</div>
                </div>
                ${this.renderMicAlert()}
                <div class="voice-stage" id="voiceStage"></div>
                ${isVoice ? '' : this.renderVoiceTiles()}
                <div class="${actionsBarClass}">${actionButtons.join('')}</div>
                ${voiceHealth.length ? `
                    <div class="voice-health">
                        <div class="voice-room-label">Voice health</div>
                        <div class="voice-health-grid">
                            ${voiceHealth.map(item => `
                                <div class="voice-health-card" data-tone="${this.esc(item.tone)}">
                                    <span class="voice-health-name">${this.esc(item.label)}</span>
                                    <strong class="voice-health-value">${this.esc(item.value)}</strong>
                                    <span class="voice-health-sub">${this.esc(item.sub || '')}</span>
                                </div>
                            `).join('')}
                        </div>
                    </div>
                ` : ''}
                ${Array.isArray(this.voice.traceLines) && this.voice.traceLines.length ? `
                    <div class="voice-trace">
                        <div class="voice-room-label">Трассировка</div>
                        <div class="voice-trace-list">
                            ${this.voice.traceLines.slice(-8).map(line => `
                                <div class="voice-trace-line voice-trace-${this.esc(line.level.toLowerCase())}">
                                    <span class="voice-trace-ts">[${this.esc(line.ts)}]</span>
                                    <span class="voice-trace-stage">${this.esc(line.stage)}</span>
                                </div>
                            `).join('')}
                        </div>
                    </div>
                ` : ''}
            </div>
        `;
    }

    // Coalesces bursts of voice-panel refreshes (ICE candidate storms, rapid state
    // flips) into one render per window instead of one innerHTML rebuild per event.
    scheduleRenderVoicePanel(delayMs = 100) {
        if (this._voicePanelRenderTimer) return;
        this._voicePanelRenderTimer = setTimeout(() => {
            this._voicePanelRenderTimer = null;
            this.renderVoicePanel();
        }, Math.max(0, Number(delayMs) || 0));
    }

    // Оболочке с `callService` (Android) — идёт ли звонок и включена ли камера: она
    // держит на это время сервис переднего плана, Wi‑Fi без энергосбережения и wake
    // lock (OngoingCallService.kt). Без этого погасший экран или уход в другое
    // приложение (в том числе ради демонстрации экрана) замораживал процесс: камера
    // отрезалась сразу, а через ~10 с вставал весь звонок. Шлётся только при изменении.
    // `video` — на экране есть что смотреть (камера или показ, свой или чужой): тогда
    // оболочка не гасит экран датчиком приближения. Раньше она знала только о своей камере,
    // и рука у верхнего края гасила видео собеседника.
    syncNativeCallState() {
        this.syncCallScreenWakeLock();
        if (!this.nativeSupports?.('callService')) return;
        const status = String(this.voice?.status || 'idle');
        const active = status === 'calling' || status === 'connecting' || status === 'connected';
        const camera = active && !!this.voice.cameraOn;
        const video = active && this.callHasVideo();
        const key = `${active}:${camera}:${video}`;
        if (this._nativeCallStateKey === key) return;
        this._nativeCallStateKey = key;
        this.postNativeMessage({ type: NativeMessageTypes.CALL_STATE, active, camera, video });
    }

    // Идёт ли в звонке видео: дорожки уже здесь или участник сам о нём сообщил (voice_state).
    callHasVideo() {
        const v = this.voice || {};
        if (v.cameraOn || v.screenSharing || v.remoteVideos?.size || v.remoteScreens?.size) return true;
        const me = String(this.myName?.() || '').trim().toLowerCase();
        return Object.entries(v.memberStates || {}).some(([name, st]) => name !== me && !!(st?.camera || st?.screen));
    }

    // Браузер и PWA на телефоне: автоблокировка усыпляет страницу, и звонок обрывается.
    // Пока он идёт, экран держит Screen Wake Lock. Система снимает его, когда страницу
    // прячут, — берём заново при возвращении. Оболочкам не нужно: там CALL_STATE.
    syncCallScreenWakeLock() {
        if (this.hasNativeBridge?.() || typeof navigator === 'undefined' || !navigator.wakeLock?.request) return;
        if (!this.isHandheldDevice?.()) return;
        if (!this._callWakeLockBound) {
            this._callWakeLockBound = true;
            document.addEventListener('visibilitychange', () => this.syncCallScreenWakeLock());
        }
        const wanted = () => ['calling', 'connecting', 'connected'].includes(String(this.voice?.status || ''));
        if (!wanted()) {
            const lock = this._callWakeLock;
            this._callWakeLock = null;
            lock?.release?.().catch(() => {});
            return;
        }
        if (this._callWakeLockPending || (this._callWakeLock && !this._callWakeLock.released)) return;
        if (document.visibilityState !== 'visible') return;
        this._callWakeLockPending = true;
        navigator.wakeLock.request('screen')
            .then(lock => {
                // Звонок мог закончиться, пока система отвечала.
                if (wanted()) this._callWakeLock = lock;
                else lock.release?.().catch(() => {});
            })
            .catch(error => this.voiceTrace?.('call-wake-lock-failed', { error: error?.message || String(error) }, 'WARN'))
            .finally(() => { this._callWakeLockPending = false; });
    }

    renderVoicePanel() {
        // Every voice-state transition (ringing → answered/declined/missed/ended)
        // calls renderVoicePanel(), so syncing the ringtone here — rather than at
        // each individual transition site — guarantees it always stops, including
        // paths that don't go through resetVoiceState (e.g. the caller cancelling).
        if (this.hasRingingIncomingInvite()) {
            // Android в фоне звонит уведомлением-звонком из FCM (IncomingCall.kt) —
            // вебвью, живой и в фоне, звенел бы поверх него.
            const androidInBackground = this.nativeBridge?.()?.transport === 'android'
                && typeof window !== 'undefined' && window.__zaliNativeAppFocus === false;
            if (androidInBackground) this.stopRingtone();
            else this.startRingtone();
        } else {
            this.stopRingtone();
            this.closeIncomingCallNotification();
        }
        this.syncNativeCallState();
        this.renderVoicePanelBody();
        this.syncVoiceMemberState();
        // Список каналов слева показывает, кто сидит в голосовых каналах: любое
        // изменение звонка (вход, выход, состав, значки) отражается и там.
        if (this.S.navMode === 'servers') this.renderServers?.();
        // After the panel: whether the strip shows depends on what the panel
        // just decided to cover (a voice channel's own view, a DM's fullscreen grid).
        this.renderVoiceCallStrip();
        this.renderChatHeaderCallState();
    }

    renderVoicePanelBody() {
        const panel = document.getElementById('voicePanel');
        if (!panel) return;
        const isServers = this.S.navMode === 'servers';
        const isVoiceChannel = isServers && this.isVoiceChannel(this.currentChannel());
        // A voice channel has no text chat: its view is the call (or the join
        // card), with the message list and composer hidden by this class.
        document.getElementById('viewChat')?.classList.toggle('voice-channel-view', isVoiceChannel);
        // Звонящий входящий в панели чата не рисуется: он — одна строка в полосе
        // над вкладками (renderVoiceCallStrip), видимая с любого экрана.
        // И исходящий, пока не ответили, — тоже не карточка: шапка чата или
        // строка сверху (renderChatHeaderCallState / renderVoiceCallStrip).
        const ringingDm = this.voice.status === 'incoming' || this.voice.status === 'calling';
        const hasDmCall = !ringingDm && this.voice.roomType === 'dm';
        const html = (isVoiceChannel || hasDmCall) ? this.renderVoiceRoomView() : '';
        if (!html) {
            panel.hidden = true;
            panel.innerHTML = '';
            panel.classList.remove('has-stage', 'call-bar-mode', 'call-expanded-mode', 'call-room-mode');
            this._voiceTileNodes = null;
            this._voicePanelHtml = '';
            this.stopVoicePresencePoll();
            this.syncVoiceFocusOverlay();
            return;
        }
        panel.hidden = false;
        // An active screen share needs more than the normal half-screen cap
        // (see .voice-panel.has-stage in style.css) — the stage tiles alone can
        // run well past that at their 16:9 aspect ratio.
        const hasStage = !!(this.voice.screenSharing || this.remoteScreenPeers().size);
        panel.classList.toggle('has-stage', hasStage);
        // Разметка не изменилась (переключение вкладки, повторный вызов из
        // вспомогательных обновлений): DOM уже верный, а пересборка innerHTML
        // выбрасывает каждый <video> из документа и вставляет заново — на кадр-два
        // превью камеры и демонстрации экрана гаснут, это и было «мигание».
        // Оставляем узлы как есть и лишь донастраиваем видео.
        if (this._voicePanelHtml === html && panel.firstElementChild) {
            this.mountVoiceVideoElements();
            return;
        }
        // Часы в разметку не входят (data-voice-timer, fillVoiceCallTimers): с ними HTML
        // менялся каждую секунду, и любая перерисовка шла сюда — каждый <video> камеры
        // вынимался из документа и вставлялся заново, плитка мигала чёрным.
        // Разметка изменилась (микрофон, звук, значок на плитке…): правим на месте
        // только отличия — <video> и остальные узлы остаются в документе. Полная
        // пересборка — запасной путь, когда структура разошлась.
        if (this._voicePanelHtml && panel.firstElementChild && this.patchVoiceHtml(panel, this._voicePanelHtml, html)) {
            this._voicePanelHtml = html;
        } else {
            const videos = panel.querySelectorAll('video').length;
            if (videos) this.voiceDiag?.('voice-panel-rebuild', { videos });
            this._voicePanelHtml = html;
            panel.innerHTML = html;
        }
        this.fillVoiceCallTimers();
        // The fullscreen DM grid is an overlay over the whole chat; a voice
        // channel's embedded call just fills the panel's own grid row.
        panel.classList.remove('call-bar-mode');
        panel.classList.toggle('call-expanded-mode', !!panel.querySelector('#voiceCallExpanded:not(.embedded)'));
        panel.classList.toggle('call-room-mode', !!panel.querySelector('#voiceCallExpanded.embedded'));
        this.mountVoiceVideoElements();
    }

    // Применяет к живому DOM только разницу между прошлой и новой разметкой.
    // Полная замена innerHTML выбрасывала каждый <video> из документа (кадр-два
    // чёрного), перезапускала анимацию точки в компактном звонке и сбрасывала hover
    // кнопки под курсором — это и было «мигание» при выключении микрофона/звука.
    // Сравниваются ДВЕ разметки (прошлая и новая), а не живой DOM с новой: классы
    // и стили, которые JS ставит сам (has-video, speaking, --voice-level), так
    // остаются нетронутыми. Узлы, чьё содержимое ведёт JS (видео плитки, сцена,
    // таймер), не трогаем. Возвращает false, если структура разошлась — тогда
    // вызывающий пересобирает разметку целиком.
    patchVoiceHtml(host, prevHtml, nextHtml) {
        if (!host || !prevHtml || !nextHtml || typeof document === 'undefined') return false;
        const parse = (html) => {
            const tpl = document.createElement('template');
            tpl.innerHTML = html;
            return tpl.content;
        };
        const MANAGED = '.voice-tile-media, #voiceStage, [data-voice-timer]';
        const holdsLive = (node) => node.nodeType === 1 && (node.matches(MANAGED) || !!node.querySelector(`${MANAGED}, video`));
        const sameShape = (a, b) => a.nodeType === b.nodeType && (a.nodeType !== 1 || a.localName === b.localName);
        const tokens = (value) => new Set(String(value || '').split(/\s+/).filter(Boolean));

        const syncAttrs = (live, prev, next) => {
            const names = new Set([...prev.getAttributeNames(), ...next.getAttributeNames()]);
            for (const name of names) {
                const a = prev.getAttribute(name);
                const b = next.getAttribute(name);
                if (a === b) continue;
                // Инлайновый style у разметки звонка не бывает; если появился —
                // это незнакомый случай, пусть перестроится целиком.
                if (name === 'style') return false;
                if (name === 'class') {
                    const was = tokens(a);
                    const now = tokens(b);
                    for (const t of was) if (!now.has(t)) live.classList.remove(t);
                    for (const t of now) if (!was.has(t)) live.classList.add(t);
                } else if (b === null) {
                    live.removeAttribute(name);
                } else {
                    live.setAttribute(name, b);
                }
            }
            return true;
        };

        const syncChildren = (live, prevKids, nextKids) => {
            const liveKids = live.childNodes;
            // Живых детей должно быть ровно столько, сколько их дала прошлая
            // разметка; иначе кто-то дописал DOM помимо неё.
            if (liveKids.length !== prevKids.length) return false;
            const common = Math.min(prevKids.length, nextKids.length);
            for (let i = 0; i < common; i++) {
                const liveKid = liveKids[i];
                if (sameShape(prevKids[i], nextKids[i]) && sameShape(liveKid, prevKids[i])) {
                    if (!walk(liveKid, prevKids[i], nextKids[i])) return false;
                } else {
                    if (holdsLive(liveKid)) return false;
                    live.replaceChild(document.importNode(nextKids[i], true), liveKid);
                }
            }
            for (let i = prevKids.length - 1; i >= nextKids.length; i--) {
                if (holdsLive(liveKids[i])) return false;
                live.removeChild(liveKids[i]);
            }
            for (let i = prevKids.length; i < nextKids.length; i++) {
                live.appendChild(document.importNode(nextKids[i], true));
            }
            return true;
        };

        const walk = (live, prev, next) => {
            if (prev.nodeType !== 1) {
                if (prev.nodeValue !== next.nodeValue) live.nodeValue = next.nodeValue;
                return true;
            }
            if (!syncAttrs(live, prev, next)) return false;
            if (live.matches(MANAGED)) return true;
            return syncChildren(live, prev.childNodes, next.childNodes);
        };

        try {
            return syncChildren(host, parse(prevHtml).childNodes, parse(nextHtml).childNodes);
        } catch (e) {
            return false;
        }
    }

    voiceCallClockLabel() {
        const since = Number(this.voice.activeSince || 0);
        return since ? this.formatCallClock(Date.now() - since) : '0:00';
    }

    // The call the strip stands for: 'channel' for a voice channel room we are
    // in (or joining), 'dm' for a DM call past ringing, '' for none.
    voiceLiveCallType() {
        const roomId = String(this.voice.roomId || '').trim();
        if (!roomId) return '';
        const status = String(this.voice.status || '');
        const me = String(this.myName() || '').trim().toLowerCase();
        const joined = !!me && (Array.isArray(this.voice.participants) ? this.voice.participants : [])
            .some(name => String(name || '').trim().toLowerCase() === me);
        if (this.voice.roomType === 'channel') {
            return (joined || status === 'connecting' || status === 'connected') ? 'channel' : '';
        }
        if (this.voice.roomType === 'dm') {
            if (status === 'incoming' || status === 'calling') return '';
            return (joined || status === 'connected') ? 'dm' : '';
        }
        return '';
    }

    // Whether the selected channel is the voice channel whose room we are in.
    // With requireChatView, also that the chat view (not Hub/Settings) is on screen.
    isViewingVoiceCallRoom({ requireChatView = true } = {}) {
        const roomId = String(this.voice.roomId || '').trim();
        if (!roomId || this.voice.roomType !== 'channel' || this.S.navMode !== 'servers') return false;
        const server = this.currentServer();
        const channel = this.currentChannel();
        if (!server || !channel || !this.isVoiceChannel(channel)) return false;
        if (this.voiceRoomKeyForChannel(server.id, channel.id) !== roomId) return false;
        return !requireChatView || !!document.getElementById('viewChat')?.classList.contains('active');
    }

    voiceDmCallPeer() {
        const me = String(this.myName() || '').trim().toLowerCase();
        const candidates = [
            this.voice.callTrack?.peer,
            ...(Array.isArray(this.voice.participants) ? this.voice.participants : []),
            this.voice.outgoingInvite?.target,
            this.voice.targetUser,
            this.voice.inviter,
        ];
        for (const candidate of candidates) {
            const name = String(candidate || '').trim();
            if (name && name.toLowerCase() !== me) return name;
        }
        return '';
    }

    // Named after the call's own room, not the selected channel — the strip is
    // shown precisely while the user is somewhere else.
    voiceLiveCallTitle(type) {
        if (type === 'channel') {
            const server = (this.S.servers || []).find(item => item.id === this.voice.serverId);
            const channel = (server?.channels || []).find(item => item.id === this.voice.channelId);
            return `Голосовой канал: ${channel?.name || 'room'}`;
        }
        const peer = this.voiceDmCallPeer();
        return peer ? `Звонок с ${peer}` : 'Звонок';
    }

    // The slim bar above every tab while a call is live. Hidden only where the
    // call itself is already on screen: its voice channel, or a DM's open grid.
    // Начало звонка по часам сервера (`joinedAt` из voice_room_state, Unix мс): личный
    // звонок идёт с момента, когда в комнате стали оба, — позднее из двух времён входа;
    // канал — с моего входа. 0 — сервер не прислал (старый сервер, ещё нет состояния).
    voiceServerCallStart(type) {
        const joined = this.voice.joinedAt || {};
        const me = String(this.myName() || '').trim().toLowerCase();
        const now = Date.now();
        const valid = (ms) => Number.isFinite(ms) && ms > 0 && ms <= now + 5000;
        if (type === 'channel') {
            const mine = Number(joined[me]);
            return valid(mine) ? Math.min(mine, now) : 0;
        }
        const names = (Array.isArray(this.voice.participants) ? this.voice.participants : [])
            .map(name => String(name || '').trim().toLowerCase())
            .filter(Boolean);
        if (names.length < 2) return 0;
        const times = names.map(name => Number(joined[name]));
        if (!times.every(valid)) return 0;
        return Math.min(Math.max(...times), now);
    }

    renderVoiceCallStrip() {
        this.syncNetStale?.();
        const type = this.voiceLiveCallType();
        // The sidebar marks the voice channel we are in. This runs on every
        // voice-panel render, so the list is refreshed only when that changes.
        const sidebarCallKey = type === 'channel' ? String(this.voice.roomId || '') : '';
        if (sidebarCallKey !== this._sidebarCallKey) {
            this._sidebarCallKey = sidebarCallKey;
            if (this.S.navMode === 'servers') this.renderContacts();
        }
        // The call clock lives here because this runs on every renderVoicePanel
        // whatever tab is open; the room views are not always rendered.
        if (type) {
            // Звонок, восстановленный после перезапуска приложения, не имеет callTrack —
            // счётчик начинался заново от Date.now() (2026-11-20: 82 с вместо 399).
            // Тогда начало берётся с сервера (joinedAt), он его пережил.
            const serverStart = this.voice.callTrack?.connectedAt ? 0 : this.voiceServerCallStart(type);
            if (!this.voice.activeSince || (serverStart && serverStart < this.voice.activeSince)) {
                this.voice.activeSince = Number(this.voice.callTrack?.connectedAt) || serverStart || Date.now();
            }
            this.startVoiceCallBarTimer();
        } else {
            this.voice.activeSince = 0;
            this.stopVoiceCallBarTimer();
        }
        // Компактный идущий звонок в титлбаре — всегда, пока звонок идёт: это его
        // постоянное место (таймер открывает полный интерфейс).
        const titleCall = document.getElementById('tbCall');
        if (titleCall) {
            const html = type ? this.renderVoiceCompactCall({ title: this.voiceLiveCallTitle(type) }) : '';
            if (html !== this._voiceTitleCallHtml) {
                if (!this.patchVoiceHtml(titleCall, this._voiceTitleCallHtml, html)) titleCall.innerHTML = html;
                this._voiceTitleCallHtml = html;
            }
            titleCall.hidden = !type;
        }
        if (type) this.fillVoiceCallTimers();
        const strip = document.getElementById('voiceCallStrip');
        if (!strip) return;
        const main = strip.parentElement;
        const setStrip = (kind, html) => {
            main?.classList.toggle('has-call-strip', !!kind);
            main?.classList.toggle('has-incoming-strip', kind === 'incoming');
            main?.classList.toggle('has-live-strip', kind === 'live');
            if (kind) strip.dataset.kind = kind;
            else delete strip.dataset.kind;
            if (html !== this._voiceStripHtml) {
                if (!this.patchVoiceHtml(strip, this._voiceStripHtml, html)) strip.innerHTML = html;
                this._voiceStripHtml = html;
            }
            strip.hidden = !kind;
            if (kind === 'live') this.fillVoiceCallTimers();
            // Полоса обновления делит с ней место и уступает.
            this.renderUpdateStrip?.();
        };
        // Звонящий входящий занимает полосу везде — в том числе поверх
        // голосового канала, где пользователь скорее всего и находится.
        // …но если открыт чат именно с этим человеком, звонок уже в его шапке.
        const ringing = this.voiceRingingState();
        if (ringing) {
            // Развёрнутый аддон хаба закрывает приложение целиком — входящий его сворачивает.
            if (ringing.kind === 'incoming') this.collapseAddonForIncomingCall?.(this.voice.incomingInvite);
            if (this.isRingingInChatHeader(ringing)) setStrip('', '');
            else if (ringing.kind === 'incoming') setStrip('incoming', this.renderVoiceIncomingStrip(this.voice.incomingInvite));
            else setStrip('incoming', this.renderVoiceOutgoingStrip(ringing.peer));
            return;
        }
        // Полоса идущего звонка — для телефона: там нет титлбара. На десктопе её
        // прячет CSS (#voiceCallStrip[data-kind="live"]), звонок живёт в титлбаре.
        const chatOpen = !!document.getElementById('viewChat')?.classList.contains('active');
        const coveredByCall = type === 'channel'
            ? this.isViewingVoiceCallRoom()
            : type === 'dm' && chatOpen && !!this.voice.expanded;
        if (!type || coveredByCall) {
            setStrip('', '');
            return;
        }
        setStrip('live', this.renderVoiceCompactCall({ title: this.voiceLiveCallTitle(type) }));
    }

    // Звонок, который сейчас звонит (ещё не начался): входящий или исходящий
    // личный; null — ничего не звонит.
    voiceRingingState() {
        if (this.hasRingingIncomingInvite()) {
            return { kind: 'incoming', peer: String(this.voice.incomingInvite?.from || '').trim() };
        }
        if (this.voice.status === 'calling') {
            const peer = String(this.voice.outgoingInvite?.target || this.voice.targetUser || '').trim();
            if (peer) return { kind: 'outgoing', peer };
        }
        return null;
    }

    // Открыт ли сейчас чат именно с тем, кто звонит / кому звоним, — тогда
    // звонок рисуется прямо в его шапке.
    isRingingInChatHeader(ringing = this.voiceRingingState()) {
        if (!ringing?.peer || this.S.navMode !== 'dm') return false;
        if (!document.getElementById('viewChat')?.classList.contains('active')) return false;
        return String(this.S.current || '').trim().toLowerCase() === ringing.peer.toLowerCase();
    }

    // Пока звонок звонит, шапка чата с этим человеком сама становится звонком:
    // той же высоты, аватар пульсирует, под именем — статус, на месте трубки и
    // камеры — «Отклонить / Принять» или «Отменить».
    renderChatHeaderCallState() {
        const hdr = document.getElementById('chatHdr');
        const note = document.getElementById('chatHdrCallNote');
        const ctl = document.getElementById('chatHdrCallCtl');
        if (!hdr || !note || !ctl) return;
        const ringing = this.voiceRingingState();
        const show = !!ringing && this.isRingingInChatHeader(ringing);
        const kind = show ? ringing.kind : '';
        hdr.classList.toggle('is-ringing', show);
        hdr.dataset.ringKind = kind;
        note.hidden = !show;
        ctl.hidden = !show;
        const noteText = kind === 'incoming' ? 'Входящий звонок…' : kind === 'outgoing' ? 'Вызов…' : '';
        if (note.textContent !== noteText) note.textContent = noteText;
        const html = kind === 'incoming'
            ? this.ringingButton('reject', 'Отклонить', 'phone-down') + this.ringingButton('accept', 'Принять', 'phone')
            : kind === 'outgoing'
                ? this.ringingButton('cancel', 'Отменить', 'phone-down')
                : '';
        if (ctl.innerHTML !== html) ctl.innerHTML = html;
    }

    ringingButton(action, label, icon) {
        const cls = action === 'accept' ? 'is-accept' : 'is-decline';
        return `<button class="voice-incoming-btn ${cls}" type="button" data-ring-action="${this.esc(action)}" title="${this.esc(label)}" aria-label="${this.esc(label)}">${this.voiceIcon(icon)}<span>${this.esc(label)}</span></button>`;
    }

    // Строка сверху, когда звоним мы, а открыт другой экран.
    renderVoiceOutgoingStrip(peer) {
        const label = `Вызов ${peer}`;
        return `
            <div class="voice-incoming is-outgoing" role="group" aria-label="${this.esc(label)}">
                <div class="voice-incoming-who">
                    <span class="voice-incoming-ava" aria-hidden="true">${this.renderAvatarHTML(peer, 'avatar-img', peer)}</span>
                    <span class="voice-incoming-name">${this.esc(peer)}</span>
                    <span class="voice-incoming-note">вызов…</span>
                </div>
                <div class="voice-incoming-actions">${this.ringingButton('cancel', 'Отменить', 'phone-down')}</div>
            </div>
        `;
    }

    // Смена экрана посреди звонящего звонка: шапка или строка сверху.
    syncRingingCallPlacement() {
        if (!this.voiceRingingState() && !document.getElementById('chatHdr')?.classList.contains('is-ringing')) return;
        this.renderVoiceCallStrip();
        this.renderChatHeaderCallState();
    }

    // ── Видео на весь экран ────────────────────────────────────────────────
    // Тап по плитке с камерой или по показу экрана разворачивает это видео поверх
    // всего приложения. Переезжает сам <video>, а не копия: второй элемент на тот же
    // поток удвоил бы декодирование. Пока фокус открыт, mountVoiceVideoElements этот
    // элемент в плитку/сцену не возвращает. Оверлей живёт на <body>: внутри панели
    // звонка position:fixed ломает backdrop-filter предка (становится его рамкой).
    // _voiceFocus = { kind: 'cam' | 'screen', peer, label }; peer у камеры — имя в
    // нижнем регистре (data-peer плитки), у экрана — ключ remoteScreens ('' — свой).
    openVoiceFocus(kind, peer, label = '') {
        this._voiceFocus = { kind: kind === 'screen' ? 'screen' : 'cam', peer: String(peer || ''), label: String(label || '') };
        if (!this.voiceFocusVideo()) {
            this._voiceFocus = null;
            return;
        }
        // Через mount, а не только оверлей: плитка, из которой ушло видео, должна
        // сразу вернуться к аватару, а не стоять чёрной до следующей перерисовки.
        this.mountVoiceVideoElements();
    }

    closeVoiceFocus() {
        if (!this._voiceFocus && !document.getElementById('voiceFocus')) return;
        const video = this.voiceFocusVideo();
        this._voiceFocus = null;
        document.getElementById('voiceFocus')?.remove();
        if (this._voiceFocusKeyHook) {
            document.removeEventListener('keydown', this._voiceFocusKeyHook, true);
            this._voiceFocusKeyHook = null;
        }
        // Вернуть видео в его плитку/сцену; вынутый из документа <video> мог встать на паузу.
        this.mountVoiceVideoElements();
        video?.play?.().catch(() => {});
    }

    // ── «Смотреть» чужую демонстрацию ──────────────────────────────────────
    // В SFU экран уходит зрителю только по этому нажатию (voice_sfu_watch → sfu.rs,
    // SfuCommand::Watch): без него по сети не идёт ни кадра, а плитка — размытая
    // заглушка (screen_thumb.js). В mesh поток уже идёт, и «Смотреть» только
    // разворачивает его.
    screenWatchKey(peer) {
        return String(peer || '').trim().toLowerCase();
    }

    watchRemoteScreen(peer) {
        const name = String(peer || '').trim();
        if (!name) return;
        const set = this.voice.screenWatch || (this.voice.screenWatch = new Set());
        set.add(this.screenWatchKey(name));
        const video = this.voice.remoteScreens.get(name);
        if (video) {
            video.dataset.watching = '1';
            this.applyScreenVolume(name);
            video.play?.().catch(() => {});
        }
        if (this.voiceVideoViaSfu?.()) this.sendVoiceSfuEvent('voice_sfu_watch', { target: name, on: true });
        this.mountVoiceVideoElements();
    }

    unwatchRemoteScreen(peer) {
        const name = String(peer || '').trim();
        if (!name) return;
        this.voice.screenWatch?.delete(this.screenWatchKey(name));
        const video = this.voice.remoteScreens.get(name);
        if (video) {
            delete video.dataset.watching;
            this.applyScreenVolume(name);
            video.pause?.();
        }
        if (this.voiceVideoViaSfu?.()) this.sendVoiceSfuEvent('voice_sfu_watch', { target: name, on: false });
        this.mountVoiceVideoElements();
    }

    // После (пере)входа в SFU сервер забыл подписки: повторить выбор.
    replayVoiceScreenWatch() {
        if (!this.voiceVideoViaSfu?.()) return;
        for (const key of this.voice.screenWatch || []) {
            const name = (this.voice.participants || []).find(n => this.screenWatchKey(n) === key) || key;
            this.sendVoiceSfuEvent('voice_sfu_watch', { target: name, on: true });
        }
    }

    voiceFocusVideo() {
        const focus = this._voiceFocus;
        if (!focus) return null;
        if (focus.kind === 'screen') {
            if (!focus.peer) return this.voice.screenSharing ? (this.voice.localScreenVideoEl || null) : null;
            return this.voice.remoteScreens.get(focus.peer) || null;
        }
        const me = String(this.myName() || '').trim().toLowerCase();
        if (focus.peer === me) return this.voice.cameraOn ? (this.voice.localVideoEl || null) : null;
        for (const [peer, video] of this.voice.remoteVideos.entries()) {
            if (String(peer || '').trim().toLowerCase() === focus.peer) return video;
        }
        return null;
    }

    // Приводит оверлей к _voiceFocus: видео пропало (камеру выключили, человек вышел,
    // звонок кончился) — оверлей закрывается сам.
    syncVoiceFocusOverlay() {
        const video = this.voiceFocusVideo();
        let root = document.getElementById('voiceFocus');
        if (!video) {
            if (this._voiceFocus || root) {
                this._voiceFocus = null;
                root?.remove();
                if (this._voiceFocusKeyHook) {
                    document.removeEventListener('keydown', this._voiceFocusKeyHook, true);
                    this._voiceFocusKeyHook = null;
                }
            }
            // Альбомный поворот держится только пока видео на весь экран (media_viewer.js).
            this.syncScreenRotation?.();
            return;
        }
        if (!root) {
            root = document.createElement('div');
            root.id = 'voiceFocus';
            root.className = 'voice-focus';
            root.setAttribute('role', 'dialog');
            root.setAttribute('aria-modal', 'true');
            root.innerHTML = `<div class="voice-focus-media"></div>
                <div class="voice-focus-bar">
                    <span class="voice-focus-name"></span>
                    <button type="button" class="voice-focus-close" aria-label="Свернуть видео" title="Свернуть">
                        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
                    </button>
                </div>`;
            // Любой тап по видео сворачивает его обратно — тот же жест, что открыл.
            root.addEventListener('click', () => this.closeVoiceFocus());
            this._voiceFocusKeyHook = (event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                this.closeVoiceFocus();
            };
            document.addEventListener('keydown', this._voiceFocusKeyHook, true);
            document.body.appendChild(root);
        }
        const focus = this._voiceFocus;
        const me = String(this.myName() || '').trim().toLowerCase();
        // Своя камера в плитке зеркальная (как в зеркале) — так же и крупно.
        root.classList.toggle('is-mine', focus.kind === 'cam' && focus.peer === me);
        root.classList.toggle('is-screen', focus.kind === 'screen');
        const nameEl = root.querySelector('.voice-focus-name');
        if (nameEl && nameEl.textContent !== focus.label) nameEl.textContent = focus.label;
        const media = root.querySelector('.voice-focus-media');
        if (media.firstChild !== video || media.childNodes.length !== 1) {
            media.replaceChildren(video);
            video.play?.().catch(() => {});
        }
        // Кнопка «Управлять» и захват ввода (interface/remote_control.js).
        this.syncRemoteControlFocus?.(root);
        // Панель адреса, захват ввода и курсоры «Общего браузера» (shared_browser.js).
        this.syncSharedBrowserFocus?.(root);
        this.syncScreenRotation?.();
    }

    mountVoiceVideoElements() {
        // Видео, открытое на весь экран, остаётся в оверлее — сюда его не берём.
        this.syncVoiceFocusOverlay();
        const focusVideo = this.voiceFocusVideo();
        const stage = document.getElementById('voiceStage');
        if (stage) {
            // Состав сцены: [видео, подпись, закрыто ли превью]. Если он совпадает с
            // тем, что уже смонтировано, ничего не трогаем — иначе <video> вынимается
            // из документа и вставляется заново, и кадр мигает.
            // Чужой экран изначально закрыт: размытый кадр и «Смотреть». Первые
            // секунды демонстрации идут в низком разрешении (кодек ещё набирает
            // качество), и размытие прячет это; клик открывает поток. Решение
            // хранится на самом <video> (dataset.watching): новая демонстрация —
            // новый элемент — снова закрыта, а перерисовки панели его не сбрасывают.
            const wanted = [];
            if (this.voice.localScreenVideoEl && this.voice.screenSharing) {
                wanted.push({ node: this.voice.localScreenVideoEl, text: 'Ваш экран', gated: false, loading: false, peer: '', video: this.voice.localScreenVideoEl });
            }
            // Выбор «смотреть» живёт, пока человек показывает экран: показ кончился —
            // выбор забыт, новая демонстрация снова закрыта (сервер делает то же).
            const watchSet = this.voice.screenWatch || (this.voice.screenWatch = new Set());
            for (const key of Array.from(watchSet)) {
                const st = this.voice.memberStates?.[key];
                if (st && !st.screen) {
                    watchSet.delete(key);
                    const remote = Array.from(this.voice.remoteScreens.entries()).find(([n]) => String(n).trim().toLowerCase() === key);
                    if (remote?.[1]) delete remote[1].dataset.watching;
                }
            }
            for (const [peer, video] of this.remoteScreenPeers().entries()) {
                const watching = watchSet.has(String(peer).trim().toLowerCase());
                if (video) {
                    wanted.push({ node: video, text: `Экран: ${peer}`, gated: !video.dataset.watching, loading: false, peer, video });
                } else {
                    // Заглушка: данных нет. Нажали «Смотреть» — ждём, пока сервер пришлёт поток.
                    wanted.push({ node: this.screenPlaceholderNode(peer), text: `Экран: ${peer}`, gated: !watching, loading: watching, peer, video: null });
                }
            }
            if (focusVideo) {
                const at = wanted.findIndex(entry => entry.video === focusVideo);
                if (at >= 0) wanted.splice(at, 1);
            }
            const tilesNow = Array.from(stage.children);
            const same = tilesNow.length === wanted.length && wanted.every((entry, i) => {
                const tile = tilesNow[i];
                return tile.firstElementChild === entry.node
                    && tile.querySelector('.voice-video-label')?.textContent === entry.text
                    && tile.classList.contains('is-gated') === entry.gated
                    && tile.classList.contains('is-loading') === entry.loading;
            });
            if (!same) {
                stage.replaceChildren();
                for (const { node, text, gated, loading, peer, video } of wanted) {
                    const wrap = document.createElement('div');
                    wrap.className = `voice-stage-tile${gated || loading ? ' is-gated' : ''}${loading ? ' is-loading' : ''}${video ? '' : ' is-placeholder'}`;
                    // Для тапа «на весь экран» (bindVoicePanelEvents → openVoiceFocus).
                    wrap.dataset.kind = 'screen';
                    wrap.dataset.peer = peer;
                    wrap.appendChild(node);
                    const label = document.createElement('span');
                    label.className = 'voice-video-label';
                    label.textContent = text;
                    wrap.appendChild(label);
                    if (gated) {
                        // Пока зритель не нажал «Смотреть», кадры не рисуются и (в SFU) не
                        // приходят вовсе: у чужой демонстрации — только размытая картинка.
                        video?.pause?.();
                        const watch = document.createElement('button');
                        watch.type = 'button';
                        watch.className = 'voice-screen-watch';
                        watch.setAttribute('aria-label', `Смотреть: ${text}`);
                        watch.innerHTML = `<span class="voice-screen-watch-pill">${this.voiceIcon('screen')}<span>Смотреть</span></span>`;
                        // Звук включается вместе с картинкой, не раньше; клик — это
                        // и жест пользователя, без которого браузер не даст играть.
                        watch.addEventListener('click', (event) => {
                            event.stopPropagation();
                            this.watchRemoteScreen(peer);
                        });
                        wrap.appendChild(watch);
                    } else if (loading) {
                        const note = document.createElement('div');
                        note.className = 'voice-screen-loading';
                        note.textContent = 'Подключаем…';
                        wrap.appendChild(note);
                    }
                    if (peer && (video || loading)) {
                        // Выйти из чужой демонстрации, не покидая канал: плитка снова
                        // закрыта, кадры и звук останавливаются.
                        const stop = document.createElement('button');
                        stop.type = 'button';
                        stop.className = 'voice-screen-stop';
                        stop.setAttribute('aria-label', `Перестать смотреть: ${text}`);
                        stop.title = 'Перестать смотреть';
                        stop.innerHTML = this.voiceIcon('screen');
                        stop.addEventListener('click', (event) => {
                            event.stopPropagation();
                            this.unwatchRemoteScreen(peer);
                        });
                        if (!gated) wrap.appendChild(stop);
                    }
                    // ПКМ по чужой демонстрации — громкость её звука.
                    if (peer) {
                        wrap.addEventListener('contextmenu', (event) => {
                            event.preventDefault();
                            this.openScreenContextMenu(peer, event.clientX, event.clientY);
                        });
                    }
                    stage.appendChild(wrap);
                }
            }
            // «Отдать управление» на своей демонстрации (interface/remote_control.js).
            this.syncRemoteControlStage?.(stage);
            this.syncSharedBrowserStage?.(stage);
        }
        const tiles = document.getElementById('voiceTiles');
        if (!tiles) {
            this._voiceTileNodes = null;
            return;
        }
        // Index the tiles once per panel render. The meter loop toggles the
        // speaking ring 8×/s and used to re-run querySelectorAll on every tick;
        // the tile set only ever changes when this function rebuilds it.
        const byPeer = new Map();
        const root = document.getElementById('voiceTilesWrap') || tiles;
        for (const tile of root.querySelectorAll('.voice-tile, .voice-dot')) {
            byPeer.set(tile.dataset.peer || '', tile);
        }
        this._voiceTileNodes = byPeer;
        this.applyVoiceTileTints();
        // Сначала — какое видео должно стоять в какой плитке, потом — минимальная
        // правка: уже стоящее на месте видео не трогаем (вынуть и вставить
        // <video> = мигающий кадр), лишнее убираем.
        const wantedVideo = new Map();
        const wantVideo = (peer, video) => {
            const key = String(peer || '').trim().toLowerCase();
            if (!key || !video || video === focusVideo || !byPeer.get(key)?.querySelector('.voice-tile-media')) return;
            wantedVideo.set(key, video);
        };
        if (this.voice.cameraOn) wantVideo(this.myName(), this.voice.localVideoEl);
        for (const [peer, video] of this.voice.remoteVideos.entries()) {
            wantVideo(peer, video);
        }
        for (const [key, tile] of byPeer) {
            const media = tile.querySelector('.voice-tile-media');
            if (!media) continue;
            const video = wantedVideo.get(key);
            if (!video) {
                if (media.childNodes.length) media.replaceChildren();
                tile.classList.remove('has-video');
                continue;
            }
            if (media.childNodes.length !== 1 || media.firstChild !== video) media.replaceChildren(video);
            // Аватар прячется только когда у видео есть первый кадр: раньше класс
            // ставился сразу, и до прихода кадра плитка была просто чёрной.
            const ready = video.readyState >= 2;
            tile.classList.toggle('has-video', ready);
            if (!ready && !video._readyHook) {
                video._readyHook = true;
                const onReady = () => {
                    video._readyHook = false;
                    video.closest('.voice-tile, .voice-dot')?.classList.add('has-video');
                };
                video.addEventListener('loadeddata', onReady, { once: true });
                video.addEventListener('playing', onReady, { once: true });
            }
        }
        this.applyVoiceSpeakingState();
        this.fitVoiceTiles();
    }

    // Discord's "green ring while talking". Driven straight from the meter loop
    // (updateVoiceMeters) by toggling a class on existing tiles — never by
    // re-rendering the panel, which would tear down and remount every <video>
    // element several times a second.
    applyVoiceSpeakingState(levels = this._voiceTileLevels) {
        this._voiceTileLevels = levels || {};
        const byPeer = this._voiceTileNodes;
        if (!byPeer || !byPeer.size) return;
        const SPEAKING_THRESHOLD = 12; // percent, same scale as the meters
        // Вокруг аватара громкость рисуют волны (voice_waves.js) — они читают звук сами,
        // отсюда их только будят. Рамке видео-плитки уровень идёт через --voice-level
        // 0…1 (полная яркость на ~60 % шкалы) и пишется только при заметном изменении.
        const LEVEL_FULL = 60;
        const SPEAKING_HOLD_MS = 350;
        const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        for (const [peer, tile] of byPeer) {
            const percent = Number(this._voiceTileLevels[peer] || 0);
            // Мгновенный уровень анализатора рваный (слоги, паузы, шум): рамка прыгала
            // бы на каждом замере. Рост быстрый (чтобы начало речи не запаздывало),
            // спад медленный (чтобы не дёргалась в паузах).
            const target = Math.min(1, percent / LEVEL_FULL);
            const prev = tile._voiceSmooth || 0;
            let smooth = prev + (target - prev) * (target > prev ? 0.5 : 0.16);
            if (smooth < 0.015) smooth = 0;
            tile._voiceSmooth = smooth;
            const level = Math.round(smooth * 50) / 50;
            if (tile._voiceLevel !== level && tile.classList.contains('has-video')) {
                tile._voiceLevel = level;
                tile.style.setProperty('--voice-level', String(level));
            }
            // «Говорит» держится ещё долю секунды после последнего громкого замера —
            // иначе обводка мигала на каждой паузе между словами.
            if (percent >= SPEAKING_THRESHOLD) tile._speakUntil = now + SPEAKING_HOLD_MS;
            const speaking = now < (tile._speakUntil || 0);
            // classList.toggle with an explicit force flag still writes the
            // attribute every call, which dirties style on tiles that did not
            // change. Only touch the ones whose state actually flipped.
            if (tile.classList.contains('speaking') !== speaking) {
                tile.classList.toggle('speaking', speaking);
            }
        }
        this.wakeVoiceWaves?.(this._voiceTileLevels);
    }
});
