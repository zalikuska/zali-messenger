// --- ZaliInterface: Привязка DOM-событий и инерция прокрутки. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    // --- UI Event Binding ---

    bindEvents() {
        // Размытое превью видео (is-lq, attachments.js) снимается, когда загрузился первый кадр.
        // loadeddata не всплывает — слушаем в фазе перехвата.
        document.addEventListener('loadeddata', (e) => {
            if (e.target instanceof HTMLVideoElement) e.target.classList.remove('is-lq');
        }, true);
        // Метод был на 1512 строк. Разложен по назначению; порядок вызовов —
        // порядок исходных блоков, поэтому очерёдность регистрации слушателей
        // на одном и том же элементе не изменилась.
        this.bindContactListEvents();                     // списки контактов и каналов сервера
        this.bindVoicePanelEvents();                      // голосовая панель и плитки участников
        this.bindChatHeaderEvents();                      // шапка чата: звонок, видео, кнопка «назад»
        this.bindMessageListEvents();                     // список сообщений: реакции, ссылки, контекстное меню
        this.bindContactAddEvents();                      // добавление контакта и подсказки
        this.bindComposerEvents();                        // композер, вложения, перевод ZaliCoin, модалка обновления
        this.bindMessageInputEvents();                    // поле ввода: ввод, вставка, drag-and-drop
        this.bindSearchAndModeEvents();                   // поиск, переключение режима и сегментов хаба
        this.bindAuthEvents();                            // экран входа: форма, сеть, гость
        this.bindSettingsEvents();                        // настройки, сетевая конфигурация и модалка сервера
        this.bindStylerEvents();                          // выбор темы и селекторы стилизатора
        this.bindSettingsDevToggleEvents();               // «Для разработчиков» в настройках
        this.bindWindowChromeEvents();                    // перетаскивание окна, ресайз, горячие клавиши
        this.bindProfileEvents();                         // оверлей профиля: вкладки, комментарии, стена автографов
        this.bindAddonEvents();                           // аддоны хаба и «Свернуть» в верхней полосе (после кнопок окна)
        this.bindAddonStoreEvents();                      // магазин аддонов во вкладке «Аддоны»
        this.bindAddonSigningEvents();                    // вкладка «Подпись аддонов» в хабе
        this.bindAddonPackEvents();                       // вкладка «Упаковщик» в хабе (ZIP → .zali)
        this.bindUserSuggestEvents();                     // подсказки имён в полях ввода логина
        this.bindDeepLinkEvents();                        // ссылки …/server/<код> и …/profile/<имя>
        this.bindSidebarSettingsEvents();                 // категории настроек слева, на месте списка чатов
    }

    /** Кнопки пустых состояний («Создать сервер», «Найти человека»). Вызывается из bindContactListEvents(). */
    bindEmptyActionEvents() {
        document.addEventListener('click', (e) => {
            const btn = e.target.closest?.('[data-empty-action]');
            if (!btn) return;
            const action = btn.getAttribute('data-empty-action');
            if (action === 'server-create') this.openServerModal('create');
            else if (action === 'server-join') this.openJoinCodeModal();
            else if (action === 'find-person') document.getElementById('contactAddBtn')?.click();
        });
    }

    /** Списки контактов и каналов сервера. Вызывается только из bindEvents(). */
    bindContactListEvents() {
        this.bindEmptyActionEvents();
        // «Новая группа или канал» рядом с «+» (spaces.js).
        const spaceAddBtn = document.getElementById('spaceAddBtn');
        if (spaceAddBtn) {
            spaceAddBtn.innerHTML = this.uiIcon('users');
            spaceAddBtn.addEventListener('click', () => this.openSpaceCreateModal());
        }
        // 1. Click on contacts
        const contactsEl = document.getElementById('contacts');
        if (contactsEl) {
            contactsEl.addEventListener('click', (e) => {
                // Подканалы голосового канала: «+» у канала, клик по группе, значок громкости.
                if (e.target.closest('[data-voice-sub-add]')) {
                    e.stopPropagation();
                    this.openVoiceSubCreate();
                    return;
                }
                // ЛКМ по подканалу — войти в него (по своему — ничего). Громкость — только ПКМ.
                const subGroup = e.target.closest('.svm-group');
                if (subGroup) {
                    e.stopPropagation();
                    const sub = subGroup.getAttribute('data-sub') || '';
                    if (sub !== String(this.voice?.subChannel || '')) this.setVoiceSubChannel(sub);
                    return;
                }
                // ЛКМ по голосовому каналу, в звонке которого мы сидим из подканала, — вернуться в основной
                // канал. Громкость — только ПКМ (openVoiceZoneContextMenu).
                const callRow = e.target.closest('.sidebar-channel.in-call[data-channel-kind="voice"]');
                if (callRow && !e.target.closest('.contact-actions') && String(this.voice?.subChannel || '') !== '') {
                    e.stopPropagation();
                    this.setVoiceSubChannel('');
                    return;
                }
                // In servers mode the sidebar lists the selected server's channels.
                const channelRow = e.target.closest('.sidebar-channel[data-channel-id], .sidebar-voice-members[data-channel-id]');
                if (channelRow) {
                    const channelId = channelRow.getAttribute('data-channel-id');
                    if (channelId) {
                        this.closeChatPanelModals();
                        this.outsideInteraction(() => this.setActiveChannel(channelId));
                    }
                    e.stopPropagation();
                    return;
                }
                const moreBtn = e.target.closest('.contact-more');
                const spaceMore = moreBtn?.getAttribute('data-space-more');
                if (spaceMore) {
                    const rect = moreBtn.getBoundingClientRect();
                    this.openServerRailContextMenu(spaceMore, rect.right, rect.bottom + 6);
                    e.stopPropagation();
                    return;
                }
                if (moreBtn) {
                    const username = moreBtn.getAttribute('data-contact-more');
                    if (username) {
                        const rect = moreBtn.getBoundingClientRect();
                        this.openContactContextMenu(username, rect.right, rect.bottom + 6);
                    }
                    e.stopPropagation();
                    return;
                }
                const removeBtn = e.target.closest('.contact-remove');
                if (removeBtn) {
                    const username = removeBtn.getAttribute('data-remove-contact');
                    if (username) this.removeContact(username);
                    e.stopPropagation();
                    return;
                }
                // Аватарка внутри строки — вход в профиль, а не в диалог.
                // Проверяется ДО строки, иначе клик по ней просто открыл бы чат.
                const avaTarget = e.target.closest('[data-profile-open]');
                if (avaTarget) {
                    const name = avaTarget.getAttribute('data-profile-open');
                    if (name) {
                        e.stopPropagation();
                        void this.openProfile(name);
                        return;
                    }
                }
                const spaceRow = e.target.closest('.contact[data-space-id]');
                if (spaceRow) {
                    this.closeChatPanelModals();
                    const spaceId = spaceRow.dataset.spaceId;
                    this.outsideInteraction(() => this.openSpace(spaceId));
                    return;
                }
                const row = e.target.closest('.contact');
                if (row && row.dataset.name) {
                    this.closeChatPanelModals();
                    const peer = row.dataset.name;
                    this.outsideInteraction(() => this.switchChat(peer));
                }
            });
            // Двойной клик по голосовому каналу — сразу войти в него. Первый клик этого же
            // жеста уже открыл канал (setActiveChannel выше), так что currentServer/Channel
            // совпадают со строкой; ids берём из неё же, чтобы не зависеть от порядка.
            contactsEl.addEventListener('dblclick', (e) => {
                const channelRow = e.target.closest('.sidebar-channel[data-channel-id]');
                if (!channelRow || channelRow.getAttribute('data-channel-kind') !== 'voice') return;
                const serverId = channelRow.getAttribute('data-server-id');
                const channelId = channelRow.getAttribute('data-channel-id');
                if (!serverId || !channelId) return;
                e.preventDefault();
                window.getSelection?.()?.removeAllRanges();
                void this.joinVoiceChannel({ serverId, channelId });
            });
            this.bindVoiceMemberDrag(contactsEl);
            contactsEl.addEventListener('contextmenu', (e) => {
                // ПКМ по человеку в списке голосового канала — то же меню, что у контакта.
                const voiceMember = e.target.closest('.sidebar-voice-member[data-name]');
                if (voiceMember) {
                    e.preventDefault();
                    this.openContactContextMenu(voiceMember.dataset.name, e.clientX, e.clientY, { fromVoice: true });
                    return;
                }
                // ПКМ по группе подканала — ползунки громкости зон.
                const zoneGroup = e.target.closest('.svm-group');
                if (zoneGroup) {
                    e.preventDefault();
                    this.openVoiceZoneContextMenu(zoneGroup.getAttribute('data-sub') || '', zoneGroup.querySelector('.svm-group-name')?.textContent || 'Подканал', e.clientX, e.clientY);
                    return;
                }
                const channelRow = e.target.closest('.sidebar-channel[data-channel-id]');
                if (channelRow) {
                    if (channelRow.getAttribute('data-channel-kind') === 'voice') {
                        e.preventDefault();
                        this.openVoiceZoneContextMenu('', channelRow.querySelector('.contact-name')?.textContent || 'Голосовой канал', e.clientX, e.clientY);
                        return;
                    }
                    e.preventDefault();
                    const sid = channelRow.getAttribute('data-server-id');
                    const cid = channelRow.getAttribute('data-channel-id');
                    if (sid && cid) this.toggleMuteChannel(sid, cid);
                    return;
                }
                const row = e.target.closest('.contact');
                if (row?.dataset.spaceId) {
                    e.preventDefault();
                    this.openServerRailContextMenu(row.dataset.spaceId, e.clientX, e.clientY);
                    return;
                }
                if (!row || !row.dataset.name) return;
                e.preventDefault();
                this.openContactContextMenu(row.dataset.name, e.clientX, e.clientY);
            });
        }

        // Servers: avatars in the rail (header on desktop, sidebar on the phone).
        this.bindServerRailEvents();

    }

    /**
     * Перетягивание людей между голосовыми каналами в списке каналов. Свою строку можно тянуть
     * всегда (быстрый переход), чужую — только с правом «Переносить участников» (draggable
     * выставляет voiceChannelMembersHTML, а решает сервер: voice_move_member).
     */
    bindVoiceMemberDrag(container) {
        const clear = () => {
            this._voiceDrag = null;
            container.querySelectorAll('.is-dragging, .drop-target').forEach(el => el.classList.remove('is-dragging', 'drop-target'));
            // Пока тянули, перерисовки списка копились (renderServers) — выполняем одну.
            if (this._voiceRenderPending) {
                this._voiceRenderPending = false;
                this.renderServers?.();
            }
        };
        const dropTarget = (e) => {
            const drag = this._voiceDrag;
            if (!drag) return null;
            // Подканал того же канала: заголовок или ветка → этот подканал; строка самого канала → основной канал.
            const zone = e.target.closest('.svm-branch, .svm-group');
            const holder = (zone || e.target).closest?.('.sidebar-voice-members[data-channel-kind="voice"]');
            if (zone && holder && holder.getAttribute('data-channel-id') === drag.fromChannelId) {
                const head = zone.matches('.svm-group') ? zone : zone.querySelector('.svm-group');
                const sub = head?.getAttribute('data-sub') ?? '';
                if (sub === drag.fromSub) return null;
                return { row: head, sub, channelId: drag.fromChannelId };
            }
            const own = e.target.closest('.sidebar-channel[data-channel-kind="voice"]');
            if (own && own.getAttribute('data-channel-id') === drag.fromChannelId && own.getAttribute('data-server-id') === drag.serverId) {
                if (drag.fromSub === '') return null;
                return { row: own, sub: '', channelId: drag.fromChannelId };
            }
            const row = e.target.closest('.sidebar-channel[data-channel-kind="voice"], .sidebar-voice-members[data-channel-kind="voice"]');
            if (!row) return null;
            const channelId = row.getAttribute('data-channel-id');
            if (!channelId || channelId === drag.fromChannelId || row.getAttribute('data-server-id') !== drag.serverId) return null;
            return { row, channelId };
        };
        container.addEventListener('dragstart', (e) => {
            const member = e.target.closest?.('.sidebar-voice-member[draggable="true"]');
            const group = member?.closest('.sidebar-voice-members');
            if (!member || !group) return;
            this._voiceDrag = {
                name: member.getAttribute('data-name') || '',
                serverId: group.getAttribute('data-server-id') || '',
                fromChannelId: group.getAttribute('data-channel-id') || '',
                // Из какого подканала тянут: люди основного канала стоят вне `.svm-branch`.
                fromSub: member.closest('.svm-branch')?.querySelector('.svm-group')?.getAttribute('data-sub') || '',
            };
            member.classList.add('is-dragging');
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                try { e.dataTransfer.setData('text/plain', this._voiceDrag.name); } catch (err) { /* Firefox требует данные, остальным всё равно */ }
            }
        });
        container.addEventListener('dragover', (e) => {
            const target = dropTarget(e);
            container.querySelectorAll('.drop-target').forEach(el => { if (el !== target?.row) el.classList.remove('drop-target'); });
            if (!target) return;
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            target.row.classList.add('drop-target');
        });
        container.addEventListener('dragleave', (e) => {
            const row = e.target.closest?.('.drop-target');
            if (row && !row.contains(e.relatedTarget)) row.classList.remove('drop-target');
        });
        container.addEventListener('drop', (e) => {
            const target = dropTarget(e);
            const drag = this._voiceDrag;
            clear();
            if (!target || !drag) return;
            e.preventDefault();
            const me = String(this.myName?.() || '').trim().toLowerCase();
            if (typeof target.sub === 'string') {
                // Перенос между подканалами одного канала: себя — сразу, другого — просьбой серверу.
                if (drag.name.toLowerCase() === me) this.setVoiceSubChannel(target.sub);
                else this.moveVoiceMember(drag.name, drag.serverId, target.channelId, { sub: target.sub });
                return;
            }
            if (drag.name.toLowerCase() === me) {
                void this.joinVoiceChannel({ serverId: drag.serverId, channelId: target.channelId });
            } else {
                this.moveVoiceMember(drag.name, drag.serverId, target.channelId);
            }
        });
        container.addEventListener('dragend', clear);
    }

    /** Голосовая панель и плитки участников. Вызывается только из bindEvents(). */
    bindVoicePanelEvents() {
        const voicePanel = document.getElementById('voicePanel');
        if (voicePanel) {
            // ПКМ по человеку в звонке (плитка или кружок «Ещё N») — меню контакта:
            // профиль, подписка/дружба, громкость этого человека.
            voicePanel.addEventListener('contextmenu', (e) => {
                const person = e.target.closest('.voice-tile[data-name], .voice-dot[data-name]');
                if (!person) return;
                e.preventDefault();
                this.openContactContextMenu(person.dataset.name, e.clientX, e.clientY, { fromVoice: true });
            });
            voicePanel.addEventListener('click', async (e) => {
                // Тап по плитке с видео (камера) или по показу экрана — это видео на
                // весь экран (openVoiceFocus). Плитка без видео — только аватар,
                // разворачивать нечего. Закрытый чужой экран открывает «Смотреть».
                const videoTile = e.target.closest('.voice-tile.has-video[data-peer], .voice-dot.has-video[data-peer]');
                if (videoTile) {
                    this.openVoiceFocus('cam', videoTile.dataset.peer || '', videoTile.dataset.name || '');
                    return;
                }
                const stageTile = e.target.closest('.voice-stage-tile[data-kind="screen"]');
                if (stageTile && !stageTile.classList.contains('is-gated') && !e.target.closest('.voice-screen-watch')) {
                    this.openVoiceFocus('screen', stageTile.dataset.peer || '', stageTile.querySelector('.voice-video-label')?.textContent || '');
                    return;
                }
                if (e.target.closest('[data-mic-settings]')) {
                    this.openMicSystemSettings();
                    return;
                }
                const callBtn = e.target.closest('#voiceCallBtn');
                if (callBtn) {
                    await this.startDirectCall(this.S.current);
                    return;
                }
                const videoCallBtn = e.target.closest('#voiceVideoCallBtn');
                if (videoCallBtn) {
                    await this.startDirectCall(this.S.current, { video: true });
                    return;
                }
                const joinBtn = e.target.closest('#voiceJoinBtn');
                if (joinBtn) {
                    await this.joinVoiceChannel();
                    return;
                }
                const leaveBtn = e.target.closest('#voiceLeaveBtn');
                if (leaveBtn) {
                    await this.leaveVoiceRoom({ announce: true });
                    return;
                }
                const muteBtn = e.target.closest('#voiceMuteBtn');
                if (muteBtn) {
                    this.toggleVoiceMute();
                    return;
                }
                const deafenBtn = e.target.closest('#voiceDeafenBtn');
                if (deafenBtn) {
                    this.toggleVoiceDeafen();
                    return;
                }
                const collapseBtn = e.target.closest('#voiceCollapseBar');
                if (collapseBtn) {
                    this.toggleVoiceCallExpanded();
                    return;
                }
                // Bar click anywhere outside its own mute/deafen buttons expands to
                // the fullscreen grid — checked last so those two buttons (already
                // handled above) never also trigger an expand.
                const bar = e.target.closest('#voiceCallBar');
                if (bar) {
                    this.toggleVoiceCallExpanded();
                    return;
                }
                const cameraPickBtn = e.target.closest('#voiceCameraPickBtn');
                if (cameraPickBtn) {
                    await this.openVoiceCameraPicker();
                    return;
                }
                const cameraBtn = e.target.closest('#voiceCameraBtn');
                if (cameraBtn) {
                    await this.onVoiceCameraButton();
                    return;
                }
                const sharedBrowserBtn = e.target.closest('#voiceSharedBrowserBtn');
                if (sharedBrowserBtn) {
                    this.onSharedBrowserButton?.();
                    return;
                }
                const screenShareBtn = e.target.closest('#voiceScreenShareBtn');
                if (screenShareBtn) {
                    this.toggleScreenShare();
                    return;
                }
                const acceptBtn = e.target.closest('#voiceAcceptBtn');
                if (acceptBtn) {
                    await this.acceptIncomingCall();
                    return;
                }
                const rejectBtn = e.target.closest('#voiceRejectBtn');
                if (rejectBtn) {
                    await this.rejectIncomingCall();
                    return;
                }
                const cancelBtn = e.target.closest('#voiceCancelBtn');
                if (cancelBtn) {
                    this.cancelOutgoingVoiceCall();
                }
            });
            voicePanel.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                if (e.target.closest('#voiceMuteBtn, #voiceDeafenBtn')) return;
                if (e.target.closest('#voiceCallBar, #voiceCollapseBar')) {
                    e.preventDefault();
                    this.toggleVoiceCallExpanded();
                }
            });
        }

        // Компактный звонок (renderVoiceCompactCall) — в титлбаре и в полосе на
        // телефоне. Кнопки адресуются data-voice-action: фрагмент один, мест два.
        const handleCompactCallAction = (e) => {
            const btn = e.target.closest('[data-voice-action]');
            if (!btn) return false;
            const action = btn.getAttribute('data-voice-action');
            if (action === 'open') this.openActiveVoiceCall();
            else if (action === 'mute') this.toggleVoiceMute();
            else if (action === 'deafen') this.toggleVoiceDeafen();
            else if (action === 'leave') void this.leaveVoiceRoom({ announce: true });
            return true;
        };
        document.getElementById('tbCall')?.addEventListener('click', (e) => {
            handleCompactCallAction(e);
        });

        // Шапка чата в состоянии «звонит» (renderChatHeaderCallState): принять,
        // отклонить, отменить исходящий; и полоса над вкладками с тем же.
        const handleRingingAction = (e) => {
            const btn = e.target.closest('[data-ring-action]');
            if (!btn) return false;
            const action = btn.getAttribute('data-ring-action');
            if (action === 'accept') void this.acceptIncomingCall();
            else if (action === 'reject') void this.rejectIncomingCall();
            else if (action === 'cancel') this.cancelOutgoingVoiceCall();
            return true;
        };
        document.getElementById('chatHdrCallCtl')?.addEventListener('click', (e) => {
            handleRingingAction(e);
        });

        document.getElementById('updateStrip')?.addEventListener('click', (e) => this.handleUpdateStripClick(e));

        // The strip above every tab: its mute/deafen act in place, anywhere else
        // on it goes back to the call.
        const voiceCallStrip = document.getElementById('voiceCallStrip');
        if (voiceCallStrip) {
            voiceCallStrip.addEventListener('click', (e) => {
                if (handleCompactCallAction(e)) return;
                if (handleRingingAction(e)) return;
                // A DM call ringing over the voice channel we are in (renderVoiceIncomingStrip).
                if (e.target.closest('#voiceStripAcceptBtn')) {
                    void this.acceptIncomingCall();
                    return;
                }
                if (e.target.closest('#voiceStripRejectBtn')) {
                    void this.rejectIncomingCall();
                    return;
                }
                if (e.target.closest('#voiceMuteBtn')) {
                    this.toggleVoiceMute();
                    return;
                }
                if (e.target.closest('#voiceDeafenBtn')) {
                    this.toggleVoiceDeafen();
                    return;
                }
                if (e.target.closest('#voiceCallBar')) {
                    this.openActiveVoiceCall();
                }
            });
            voiceCallStrip.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                if (e.target.closest('#voiceMuteBtn, #voiceDeafenBtn')) return;
                if (e.target.closest('#voiceCallBar')) {
                    e.preventDefault();
                    this.openActiveVoiceCall();
                }
            });
        }

    }

    /** Шапка чата: звонок, видео, кнопка «назад». Вызывается только из bindEvents(). */
    bindChatHeaderEvents() {
        const chatCallBtn = document.getElementById('chatCallBtn');
        if (chatCallBtn) {
            chatCallBtn.addEventListener('click', async () => {
                if (!this.S.current) return;
                await this.startDirectCall(this.S.current);
            });
        }

        document.getElementById('spaceDiscussionBtn')?.addEventListener('click', () => this.toggleSpaceDiscussion());
        const serverMenuBtn = document.getElementById('serverMenuBtn');
        if (serverMenuBtn) {
            serverMenuBtn.addEventListener('click', () => {
                const server = this.currentServer();
                if (!server) return;
                const rect = serverMenuBtn.getBoundingClientRect();
                this.openServerRailContextMenu(server.id, rect.right, rect.bottom + 6);
            });
        }
        const chatVideoCallBtn = document.getElementById('chatVideoCallBtn');
        if (chatVideoCallBtn) {
            chatVideoCallBtn.addEventListener('click', async () => {
                if (!this.S.current) return;
                await this.startDirectCall(this.S.current, { video: true });
            });
        }

        // Аватарка в шапке — вход в профиль собеседника (в DM) или ничего
        // (в канале сервера аватарка принадлежит серверу, а не человеку).
        const chatHdrAva = document.getElementById('chatHdrAva');
        if (chatHdrAva) {
            chatHdrAva.addEventListener('click', () => {
                // Группа или канал: профиль колонкой справа, как у человека (spaces.js).
                if (this.inSpaceView?.()) { this.openSpaceProfile(this.S.activeServer); return; }
                if (this.S.navMode === 'servers') return;
                if (this.S.current) void this.openProfile(this.S.current);
            });
        }

        // Mobile chat app-bar back chevron: returns to the dialog list screen
        // via the same push-nav path a back-swipe uses.
        // Шапка группы/канала целиком (аватарка, название, число участников) — вход в профиль; кнопки в ней
        // (меню, звонок, «← К постам») работают сами по себе.
        document.getElementById('chatHdr')?.addEventListener('click', (e) => {
            if (!this.inSpaceView?.()) return;
            if (e.target.closest('[data-space-thread-close]')) { this.closeSpaceThread(); return; }
            if (e.target.closest('button') || e.target.closest('#chatHdrAva')) return;
            this.openSpaceProfile(this.S.activeServer);
        });
        const chatBackBtn = document.getElementById('chatBackBtn');
        if (chatBackBtn) {
            chatBackBtn.addEventListener('click', () => this.outsideInteraction(() => {
                // Из ветки или обсуждения — шаг внутри канала, а не сразу к списку чатов.
                if (!this.stepBackInSpace?.()) this.openChatView({ showList: true });
            }));
        }

    }

    /**
     * Полоса прокрутки переписки на десктопе — свой ползунок поверх дока.
     * Нативный скроллбар занимал отдельную колонку, в которой нет содержимого:
     * блюр под композером обрывался о неё резкой линией. Теперь нативная полоса
     * скрыта (CSS, ≥761px), лента идёт до самого края, а ползунок рисуется выше
     * блюра и не размывается. Колесо и трекпад работают как раньше — это
     * штатный скролл .msgs; ползунок только показывает позицию и тянется мышью.
     */
    bindChatScrollThumb(msgsEl) {
        const view = document.getElementById('viewChat');
        if (!view || !msgsEl || msgsEl._zaliThumb) return;
        const thumb = document.createElement('div');
        thumb.className = 'chat-scroll-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        view.appendChild(thumb);
        msgsEl._zaliThumb = thumb;
        const inset = 8;
        let raf = 0;
        const geometry = () => {
            const vr = view.getBoundingClientRect();
            const mr = msgsEl.getBoundingClientRect();
            const dock = document.querySelector('#viewChat .input-area');
            const bottom = dock ? dock.getBoundingClientRect().bottom : mr.bottom;
            const top = mr.top - vr.top + inset;
            const height = bottom - mr.top - inset * 2;
            return { top, height };
        };
        const update = () => {
            raf = 0;
            // На телефоне ползунка нет (CSS показывает его только ≥761px), а этот
            // обработчик на каждом кадре прокрутки читал три прямоугольника и писал
            // три стиля — принудительная раскладка в кадре ради невидимого элемента.
            if (this.isMobileLayout?.()) {
                if (thumb.style.display !== 'none') thumb.style.display = 'none';
                return;
            }
            const { clientHeight, scrollHeight, scrollTop } = msgsEl;
            const g = geometry();
            if (scrollHeight <= clientHeight + 1 || g.height <= 0) {
                thumb.style.display = 'none';
                return;
            }
            const h = Math.max(36, g.height * clientHeight / scrollHeight);
            const max = scrollHeight - clientHeight;
            const y = (g.height - h) * (scrollTop / max);
            thumb.style.display = 'block';
            thumb.style.height = h + 'px';
            thumb.style.transform = `translateY(${g.top + y}px)`;
        };
        const schedule = () => { if (!raf) raf = requestAnimationFrame(update); };
        msgsEl.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule);
        if (window.ResizeObserver) new ResizeObserver(schedule).observe(msgsEl);
        if (window.MutationObserver) new MutationObserver(schedule).observe(msgsEl, { childList: true, subtree: true });
        thumb.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            thumb.setPointerCapture(e.pointerId);
            thumb.classList.add('dragging');
            const startY = e.clientY;
            const startTop = msgsEl.scrollTop;
            const move = (ev) => {
                const g = geometry();
                const h = thumb.offsetHeight;
                const track = Math.max(1, g.height - h);
                msgsEl.scrollTop = startTop + (ev.clientY - startY) * (msgsEl.scrollHeight - msgsEl.clientHeight) / track;
            };
            const up = () => {
                thumb.classList.remove('dragging');
                thumb.removeEventListener('pointermove', move);
                thumb.removeEventListener('pointerup', up);
                thumb.removeEventListener('pointercancel', up);
            };
            thumb.addEventListener('pointermove', move);
            thumb.addEventListener('pointerup', up);
            thumb.addEventListener('pointercancel', up);
        });
        schedule();
    }

    /** Список сообщений: реакции, ссылки, контекстное меню. Вызывается только из bindEvents(). */
    bindMessageListEvents() {
        const msgsEl = document.getElementById('msgs');
        if (msgsEl) {
            msgsEl.addEventListener('scroll', () => this.onMessagesScroll(), { passive: true });
            this.bindChatScrollThumb(msgsEl);
            msgsEl.addEventListener('click', (e) => {
                const profileTarget = e.target.closest('[data-profile-open]');
                if (profileTarget) {
                    e.preventDefault();
                    e.stopPropagation();
                    const name = profileTarget.getAttribute('data-profile-open');
                    if (name) void this.openProfile(name);
                    return;
                }
                const unavailable = e.target.closest('[data-attachment-unavailable]');
                if (unavailable) {
                    e.preventDefault();
                    e.stopPropagation();
                    void this.downloadMessageAttachment(unavailable);
                    return;
                }
                const fileLink = e.target.closest('a.file-chip, a.file-message');
                if (fileLink) {
                    e.preventDefault();
                    e.stopPropagation();
                    const href = fileLink.getAttribute('href') || '';
                    const filename = fileLink.getAttribute('download') || fileLink.textContent || 'attachment';
                    this.downloadAttachmentFromHref(href, filename, { anchor: fileLink });
                    return;
                }
                const spaceProfile = e.target.closest('[data-space-profile]');
                if (spaceProfile) {
                    this.openSpaceProfile(spaceProfile.getAttribute('data-space-profile'));
                    return;
                }
                const commentsBtn = e.target.closest('[data-space-comments]');
                if (commentsBtn) {
                    this.openSpaceThread(commentsBtn.getAttribute('data-space-comments'));
                    return;
                }
                if (e.target.closest('[data-space-thread-close]')) {
                    this.closeSpaceThread();
                    return;
                }
                const quote = e.target.closest('.msg-quote[data-reply-target]');
                if (quote) {
                    e.stopPropagation();
                    this.scrollToMessage(quote.getAttribute('data-reply-target'));
                    return;
                }
                const giftClaimBtn = e.target.closest('[data-zc-gift-claim]');
                if (giftClaimBtn) {
                    e.preventDefault();
                    e.stopPropagation();
                    void this.claimCoinGift(giftClaimBtn.getAttribute('data-zc-gift-claim'));
                    return;
                }
                const raffleJoinBtn = e.target.closest('[data-raffle-join]');
                if (raffleJoinBtn) {
                    e.preventDefault();
                    e.stopPropagation();
                    void this.joinRaffle(raffleJoinBtn.getAttribute('data-raffle-join'));
                    return;
                }
                const raffleCancelBtn = e.target.closest('[data-raffle-cancel]');
                if (raffleCancelBtn) {
                    e.preventDefault();
                    e.stopPropagation();
                    this.onRaffleCancelClick(raffleCancelBtn.getAttribute('data-raffle-cancel'));
                    return;
                }
                const giftCancelBtn = e.target.closest('[data-zc-gift-cancel]');
                if (giftCancelBtn) {
                    e.preventDefault();
                    e.stopPropagation();
                    this.onCoinGiftCancelClick(giftCancelBtn.getAttribute('data-zc-gift-cancel'));
                    return;
                }
                const reactionBtn = e.target.closest('[data-message-reaction]');
                if (reactionBtn) {
                    const messageId = reactionBtn.getAttribute('data-message-id');
                    const emoji = reactionBtn.getAttribute('data-message-reaction');
                    if (messageId && emoji) {
                        this.addReaction(messageId, emoji);
                    }
                    e.stopPropagation();
                    return;
                }
                this.hideReactionMenu();
            });
            msgsEl.addEventListener('click', (e) => {
                const retryBtn = e.target.closest('[data-msg-retry]');
                if (retryBtn) {
                    this.retryMessageSend(retryBtn.getAttribute('data-msg-retry'));
                    return;
                }
                const discardBtn = e.target.closest('[data-msg-discard]');
                if (discardBtn) void this.deleteMessage(discardBtn.getAttribute('data-msg-discard'));
            });
            this.bindMessageKeyboardNav(msgsEl);
            msgsEl.addEventListener('contextmenu', (e) => {
                // ПКМ по аватарке или нику — меню человека (подписаться, в друзья),
                // а не меню сообщения: реакция к отправителю отношения не имеет.
                const profileTarget = e.target.closest('[data-profile-open]');
                if (profileTarget) {
                    const name = profileTarget.getAttribute('data-profile-open');
                    if (name) {
                        e.preventDefault();
                        e.stopPropagation();
                        this.openContactContextMenu(name, e.clientX, e.clientY);
                        return;
                    }
                }
                // ПКМ по фото из ленты — своё меню (копировать без разворачивания),
                // а не меню реакций.
                const photo = e.target.closest('img.media-img');
                if (photo && !photo.classList.contains('compact') && photo.closest('.msg[data-message-id]')) {
                    e.preventDefault();
                    e.stopPropagation();
                    this.openImageContextMenu(photo, e.clientX, e.clientY);
                    return;
                }
                const msgEl = e.target.closest('.msg[data-message-id]');
                if (!msgEl) return;
                const messageId = msgEl.getAttribute('data-message-id');
                if (!messageId) return;
                e.preventDefault();
                this.showReactionMenu(msgEl, messageId, e.clientX, e.clientY);
                e.stopPropagation();
            });
        }

        document.addEventListener('click', (e) => {
            const menu = document.getElementById('reactionMenu');
            if (!menu || !menu.classList.contains('visible')) return;
            if (menu.contains(e.target)) return;
            if (e.target.closest('.msg[data-message-id]')) return;
            this.hideReactionMenu();
        });
        window.addEventListener('blur', () => this.hideReactionMenu());

        // Catches every auto-linked URL in message text (renderMessageText),
        // wherever it's rendered — not scoped to #msgs, so it also covers any
        // future spot that reuses the same target="_blank" markup. No-ops (and
        // lets the default navigation happen) outside a native shell.
        document.addEventListener('click', (e) => {
            const link = e.target.closest('a[target="_blank"]');
            if (!link) return;
            const href = link.getAttribute('href') || '';
            if (this.openExternalLink(href)) {
                e.preventDefault();
            }
        });

    }

    /**
     * Лента сообщений с клавиатуры: Tab попадает в ленту, стрелки идут по
     * сообщениям, Enter / ContextMenu / Shift+F10 открывают меню действий.
     * Лента одна точка остановки Tab, а не по кнопке на каждое сообщение.
     */
    bindMessageKeyboardNav(msgsEl) {
        msgsEl.tabIndex = 0;
        msgsEl.setAttribute('aria-label', 'Сообщения. Стрелки — выбор сообщения, Enter — действия');
        const rows = () => [...msgsEl.querySelectorAll('.msg[data-message-id]:not(.notice)')];
        const focusRow = (el) => {
            if (!el) return;
            el.tabIndex = -1;
            el.focus({ preventScroll: false });
        };
        msgsEl.addEventListener('keydown', (e) => {
            if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
            const comments = e.target.closest?.('[data-space-comments]');
            if (comments && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                this.openSpaceThread(comments.getAttribute('data-space-comments'));
                return;
            }
            const msgEl = e.target.closest?.('.msg[data-message-id]');
            const onList = e.target === msgsEl;
            if (!msgEl && !onList) return;
            const list = rows();
            if (!list.length) return;
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Home' || e.key === 'End') {
                if (e.target !== msgsEl && e.target !== msgEl) return;
                e.preventDefault();
                let idx = msgEl ? list.indexOf(msgEl) : list.length;
                if (e.key === 'ArrowUp') idx -= 1;
                else if (e.key === 'ArrowDown') idx += 1;
                else idx = e.key === 'Home' ? 0 : list.length - 1;
                focusRow(list[Math.max(0, Math.min(list.length - 1, idx))]);
                return;
            }
            const opensMenu = e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)
                || ((e.key === 'Enter' || e.key === ' ') && e.target === msgEl);
            if (opensMenu && msgEl) {
                e.preventDefault();
                const rect = (msgEl.querySelector('.bwrap') || msgEl).getBoundingClientRect();
                this.showReactionMenu(msgEl, msgEl.getAttribute('data-message-id'), rect.left, rect.top, { focus: true });
            }
        });
    }

    /** Добавление контакта и подсказки. Вызывается только из bindEvents(). */
    bindContactAddEvents() {
        const contactAddBtn = document.getElementById('contactAddBtn');
        if (contactAddBtn) {
            contactAddBtn.addEventListener('click', () => {
                if (!this.S.session?.token) return;
                if (!this.S.contactAddMode) {
                    this.enterContactAddMode();
                    return;
                }
                this.addContactFromInput();
            });
        }

        const contactSuggestions = document.getElementById('contactSuggestions');
        if (contactSuggestions) {
            contactSuggestions.addEventListener('pointerdown', (e) => {
                const item = e.target.closest('.contact-suggest-item');
                if (!item) return;
                e.preventDefault();
                const username = item.getAttribute('data-username');
                if (username) {
                    this.addContactFromInput(username);
                }
            });
        }

    }

    /** Композер, вложения, перевод ZaliCoin, модалка обновления. Вызывается только из bindEvents(). */
    bindComposerEvents() {
        // 2. Click send button & keyboard listener
        const sendBtn = document.getElementById('sendBtn');
        if (sendBtn) sendBtn.addEventListener('click', () => this.sendInputMessage());

        const composerContext = document.getElementById('composerContext');
        if (composerContext) {
            composerContext.addEventListener('click', (e) => {
                if (e.target.closest('[data-composer-context-cancel]')) {
                    this.cancelComposerContext();
                }
            });
        }

        const attachBtn = document.getElementById('attachBtn');
        const attachmentInput = document.getElementById('attachmentInput');
        const anyFileInput = document.getElementById('anyFileInput');
        if (attachBtn && attachmentInput) {
            // Android — своя сетка галереи с камерой первой плиткой (media_sheet.js);
            // остальные — системный выбор любого файла.
            attachBtn.addEventListener('click', () => {
                if (this.nativeSupports('mediaGallery')) this.openMediaSheet();
                else (anyFileInput || attachmentInput).click();
            });
            attachmentInput.addEventListener('change', (e) => {
                this.handleFiles(e.target.files || []);
                e.target.value = '';
            });
            // Скрепка на десктопе и плитка «Файл» в листе галереи (media_sheet.js):
            // любой файл; .tgs из него handleFiles отправляет как стикер.
            anyFileInput?.addEventListener('change', (e) => {
                this.handleFiles(e.target.files || []);
                e.target.value = '';
            });
        }

        const coinTransferBtn = document.getElementById('coinTransferBtn');
        if (coinTransferBtn) {
            coinTransferBtn.addEventListener('click', () => {
                // In a DM the peer is the obvious recipient. In a server channel
                // there is no single peer — ZaliCoin goes out as a gift card that
                // members claim (openCoinGiftModal falls back to the wallet-style
                // modal when no text channel is open).
                if (this.currentConversationMode() === 'servers') {
                    this.openCoinGiftModal();
                    return;
                }
                this.openCoinTransferModal(this.S.current || '');
            });
        }
        const gifBtn = document.getElementById('gifBtn');
        gifBtn?.addEventListener('click', () => this.toggleGifPicker());
        // Наведение, фокус, касание — тренды KLIPY начинают грузиться до клика (gif_picker.js).
        for (const type of ['pointerenter', 'focus', 'pointerdown']) {
            gifBtn?.addEventListener(type, () => this.gifPrefetchTrending?.(), { passive: true });
        }
        // Фокус в поле ввода — соединения с KLIPY снова тёплые (браузер закрывает их
        // примерно через 10 с простоя; сам прогрев не чаще раза в 15 с).
        document.getElementById('msgInput')?.addEventListener('focus', () => {
            if (this.gifEnabled?.()) this.gifWarmConnections();
        });
        // Звёздочка «в избранное» на GIF в ленте. В фазе захвата — раньше, чем клик
        // по картинке откроет просмотр медиа.
        document.addEventListener('click', (e) => { this.onGifFavClick?.(e); }, true);
        const coinRaffleBtn = document.getElementById('coinRaffleBtn');
        if (coinRaffleBtn) {
            coinRaffleBtn.addEventListener('click', () => {
                this.closeCoinTransferModal();
                void this.openRaffleBuilder();
            });
        }
        const zaliCoinSendBtn = document.getElementById('zaliCoinSendBtn');
        if (zaliCoinSendBtn) zaliCoinSendBtn.addEventListener('click', () => this.openCoinTransferModal());
        const zaliCoinGiftsList = document.getElementById('zaliCoinGiftsList');
        if (zaliCoinGiftsList) {
            zaliCoinGiftsList.addEventListener('click', (e) => {
                const cancelBtn = e.target.closest('[data-zc-gift-cancel]');
                if (cancelBtn) this.onCoinGiftCancelClick(cancelBtn.getAttribute('data-zc-gift-cancel'));
            });
        }
        const zaliCoinView = document.getElementById('viewZaliCoin');
        if (zaliCoinView) {
            zaliCoinView.addEventListener('click', (e) => this.onZaliCoinPersonOpen(e));
            zaliCoinView.addEventListener('keydown', (e) => this.onZaliCoinPersonOpen(e));
        }
        const coinGiftClaimsField = document.getElementById('coinGiftClaimsField');
        if (coinGiftClaimsField) {
            coinGiftClaimsField.addEventListener('click', (e) => {
                const stepBtn = e.target.closest('[data-zc-step]');
                if (stepBtn) this.stepCoinGiftClaims(Number(stepBtn.getAttribute('data-zc-step')) || 0);
            });
        }
        const coinGiftClaimsInput = document.getElementById('coinGiftClaimsInput');
        if (coinGiftClaimsInput) {
            coinGiftClaimsInput.addEventListener('input', () => this.updateCoinModalSummary());
            coinGiftClaimsInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); this.submitCoinTransfer(); }
            });
        }
        const coinTransferModal = document.getElementById('coinTransferModal');
        const coinTransferCloseBtn = document.getElementById('coinTransferCloseBtn');
        const coinTransferCancelBtn = document.getElementById('coinTransferCancelBtn');
        const coinTransferSubmitBtn = document.getElementById('coinTransferSubmitBtn');
        if (coinTransferCloseBtn) coinTransferCloseBtn.addEventListener('click', () => this.closeCoinTransferModal());
        if (coinTransferCancelBtn) coinTransferCancelBtn.addEventListener('click', () => this.closeCoinTransferModal());
        if (coinTransferSubmitBtn) coinTransferSubmitBtn.addEventListener('click', () => this.submitCoinTransfer());
        if (coinTransferModal) {
            coinTransferModal.addEventListener('click', (e) => {
                if (e.target === coinTransferModal) this.closeCoinTransferModal();
            });
        }
        const coinTransferSlider = document.getElementById('coinTransferSlider');
        if (coinTransferSlider) coinTransferSlider.addEventListener('input', () => this.onCoinModalSlider());
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || e.defaultPrevented || !this.coinModalOpen()) return;
            e.preventDefault();
            this.closeCoinTransferModal();
        });
        const coinTransferAmountInput = document.getElementById('coinTransferAmountInput');
        if (coinTransferAmountInput) {
            coinTransferAmountInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); this.submitCoinTransfer(); }
            });
            // Только цифры и разделители «.» «,»: чистим на каждый ввод, включая
            // вставку и перетаскивание, и сохраняем позицию курсора.
            coinTransferAmountInput.addEventListener('input', () => {
                const el = coinTransferAmountInput;
                const cleaned = el.value.replace(/[^0-9.,]/g, '');
                if (cleaned !== el.value) {
                    const pos = el.selectionStart ?? cleaned.length;
                    const removedBefore = el.value.slice(0, pos).replace(/[0-9.,]/g, '').length;
                    el.value = cleaned;
                    try { el.setSelectionRange(pos - removedBefore, pos - removedBefore); } catch (e) { /* не критично */ }
                }
                this.updateCoinModalSummary();
            });
        }
        const coinTransferRecipientInput = document.getElementById('coinTransferRecipientInput');
        if (coinTransferRecipientInput) {
            coinTransferRecipientInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); coinTransferAmountInput?.focus(); }
            });
        }

    }

    /**
     * Enter = перенос строки: телефонная раскладка на устройстве, где основной
     * указатель — палец и нет мыши. Узкое окно на десктопе и планшет с
     * клавиатурой и трекпадом отправляют по Enter, как раньше.
     */
    enterInsertsNewline() {
        if (!this.isMobileLayout() || typeof window.matchMedia !== 'function') return false;
        if (!this._touchPrimaryQuery) {
            this._touchPrimaryQuery = window.matchMedia('(pointer: coarse) and (hover: none)');
        }
        return !!this._touchPrimaryQuery.matches;
    }

    /** Поле ввода: ввод, вставка, drag-and-drop. Вызывается только из bindEvents(). */
    bindMessageInputEvents() {
        const msgInput = document.getElementById('msgInput');
        if (msgInput) {
            msgInput.addEventListener('input', () => {
                this.resizeComposer({ typing: true });
                this.updateSendButtonState();
                this.reportTypingInput();
            });
            // Высота могла остаться от прошлого текста, если поле очистили без пересчёта:
            // при фокусе меряем заново, до первого символа.
            msgInput.addEventListener('focus', () => this.resizeComposer());
            // На старте поле меряется, пока чат ещё не разложен (узкая колонка
            // или вид за краем экрана): плейсхолдер переносится на вторую строку,
            // и в style.height остаются 62px вместо 40 — поле «кривое» до первого
            // ввода. Ширина потом меняется, а пересчёта не было. Реагируем только
            // на смену ширины — смена высоты (сам resizeComposer) цикла не даёт.
            if (typeof ResizeObserver === 'function') {
                this._composerWidthObserver?.disconnect();
                let lastWidth = 0;
                this._composerWidthObserver = new ResizeObserver((entries) => {
                    const width = Math.round(entries[entries.length - 1].contentRect.width);
                    if (width === lastWidth) return;
                    lastWidth = width;
                    if (width > 0) this.resizeComposer();
                });
                this._composerWidthObserver.observe(msgInput);
            }
            msgInput.addEventListener('keydown', (e) => {
                // Escape backs out of a reply/edit without sending anything. Only
                // when one is active, so it keeps its usual meaning otherwise.
                if (e.key === 'Escape' && (this.S.replyDraft || this.S.editDraft)) {
                    e.preventDefault();
                    this.cancelComposerContext();
                    return;
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                    // На телефоне Enter экранной клавиатуры — перенос строки, как в
                    // любом мобильном мессенджере: отправляет кнопка рядом с полем.
                    // Иначе многострочное сообщение с телефона не написать вовсе —
                    // Shift+Enter на экранной клавиатуре не нажать.
                    if (this.enterInsertsNewline()) return;
                    e.preventDefault();
                    this.sendInputMessage();
                }
            });
            msgInput.addEventListener('paste', (e) => {
                const files = Array.from(e.clipboardData?.files || []).filter(Boolean);
                if (files.length > 0) {
                    e.preventDefault();
                    this.handleFiles(files);
                }
            });
        }

        // Кнопки композера не забирают фокус у поля ввода. Нажатие на «отправить»
        // переносило фокус на кнопку — клавиатура закрывалась после КАЖДОГО
        // сообщения, лента прыгала на её высоту, а следующее сообщение начиналось
        // с тапа по полю. Фокус переводит действие по умолчанию у mousedown (в том
        // числе у синтезированного из касания), сам click при этом остаётся.
        const inputArea = document.querySelector('#viewChat .input-area');
        if (inputArea && msgInput) {
            inputArea.addEventListener('mousedown', (e) => {
                if (document.activeElement !== msgInput) return;
                if (e.target.closest('button')) e.preventDefault();
            });
        }

        const jumpBtn = document.getElementById('msgsJumpBtn');
        if (jumpBtn) {
            jumpBtn.addEventListener('mousedown', (e) => {
                if (document.activeElement === msgInput) e.preventDefault();
            });
            jumpBtn.addEventListener('click', () => this.jumpToLatestMessages());
        }
        this.setupMessagesViewportAnchor();

        const inputBar = document.getElementById('inputBar');
        if (inputBar) {
            inputBar.addEventListener('dragover', (e) => {
                e.preventDefault();
                inputBar.classList.add('drop-active');
            });
            inputBar.addEventListener('dragleave', () => {
                inputBar.classList.remove('drop-active');
            });
            inputBar.addEventListener('drop', (e) => {
                e.preventDefault();
                inputBar.classList.remove('drop-active');
                const files = Array.from(e.dataTransfer?.files || []).filter(Boolean);
                if (files.length > 0) this.handleFiles(files);
            });
        }

        const draftAttachments = document.getElementById('draftAttachments');
        if (draftAttachments) {
            draftAttachments.addEventListener('click', (e) => {
                const btn = e.target.closest('.draft-att-remove');
                if (!btn) return;
                const id = btn.getAttribute('data-att-id');
                // Файл, отправленный оболочке кусками, лежит на устройстве — убираем и его.
                void this.discardStagedAttachments(this.S.draftAttachments.filter(att => att.id === id));
                this.S.draftAttachments = this.S.draftAttachments.filter(att => att.id !== id);
                this.renderDraftAttachments();
                this.updateSendButtonState();
            });
        }

    }

    /** Поиск, переключение режима и сегментов хаба. Вызывается только из bindEvents(). */
    bindSearchAndModeEvents() {
        // 3. Search filter input (doubles as the contact-add input while contactAddMode is on)
        const searchInput = document.getElementById('searchInput');
        if (searchInput) {
            searchInput.addEventListener('input', (e) => {
                if (this.S.contactAddMode) {
                    const query = searchInput.value || '';
                    this.updateContactAddButtonState();
                    this.setContactStatus('');
                    this.renderContactSuggestions(true);
                    this.scheduleUserSearch(query, { onDone: () => this.renderContactSuggestions(true) });
                    return;
                }
                this.S.searchQ = e.target.value;
                this.renderContacts();
            });
            searchInput.addEventListener('focus', () => {
                if (!this.S.contactAddMode) return;
                const query = searchInput.value || '';
                this.setContactStatus('');
                this.renderContactSuggestions(true);
                void this.loadUsers(query).then(() => this.renderContactSuggestions(true));
            });
            searchInput.addEventListener('blur', () => {
                if (!this.S.contactAddMode) return;
                setTimeout(() => {
                    if (!this.S.contactAddMode) return;
                    if (!String(searchInput.value || '').trim()) {
                        this.exitContactAddMode();
                    } else {
                        this.hideContactSuggestions();
                    }
                }, 120);
            });
            searchInput.addEventListener('keydown', (e) => {
                if (!this.S.contactAddMode) return;
                if (e.key === 'Escape') {
                    e.preventDefault();
                    this.exitContactAddMode();
                    searchInput.blur();
                    return;
                }
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.addContactFromInput();
                }
            });
        }

        const modeDmBtn = document.getElementById('modeDmBtn');
        const modeServersBtn = document.getElementById('modeServersBtn');
        if (modeDmBtn) modeDmBtn.addEventListener('click', () => this.setNavMode('dm'));
        if (modeServersBtn) modeServersBtn.addEventListener('click', () => this.setNavMode('servers'));
        const hubSegmentNav = document.getElementById('hubSegmentNav');
        if (hubSegmentNav) {
            hubSegmentNav.addEventListener('click', (e) => {
                const btn = e.target.closest('[data-hub-segment]');
                if (!btn) return;
                this.selectHubSegment(btn.getAttribute('data-hub-segment'));
            });
        }

    }

    /** Экран входа: форма, сеть, гость. Вызывается только из bindEvents(). */
    bindAuthEvents() {
        const authForm = document.getElementById('authForm');
        const authLoginBtn = document.getElementById('authLoginBtn');
        if (authForm) {
            authForm.addEventListener('submit', (e) => {
                e.preventDefault();
                this.submitAuth(this.S.auth.mode);
            });
        }
        if (authLoginBtn) {
            authLoginBtn.addEventListener('click', (e) => {
                e.preventDefault();
                this.submitAuth(this.S.auth.mode);
            });
        }

        this.bindAuthRulesEvents();
        // Шаги почты и сброса пароля, «Забыли пароль?», карточка «Почта» в настройках.
        this.bindAccountEmailEvents();
        this.bindEmailSettingsEvents();
        const authRegisterBtn = document.getElementById('authRegisterBtn');
        if (authRegisterBtn) authRegisterBtn.addEventListener('click', () => {
            this.setAuthMode(this.S.auth.mode === 'register' ? 'login' : 'register');
        });
        const inputVaultCloudSyncEnabled = document.getElementById('inputVaultCloudSyncEnabled');
        if (inputVaultCloudSyncEnabled) {
            inputVaultCloudSyncEnabled.addEventListener('change', () => {
                this.setVaultCloudSyncEnabled(!!inputVaultCloudSyncEnabled.checked);
            });
        }

        const authNetworkSaveBtn = document.getElementById('authNetworkSaveBtn');
        const authApiBaseUrl = document.getElementById('authApiBaseUrl');
        // В оформлении «Фокус» блок адреса сервера свёрнут до одной строки —
        // нужен редко, а занимал треть формы входа.
        const authNetworkHead = document.getElementById('authNetworkHead');
        if (authNetworkHead) {
            const toggleAuthNetwork = () => {
                const box = authNetworkHead.closest('.auth-network');
                const open = !box?.classList.contains('is-open');
                box?.classList.toggle('is-open', open);
                authNetworkHead.setAttribute('aria-expanded', open ? 'true' : 'false');
                if (open) authApiBaseUrl?.focus({ preventScroll: true });
            };
            authNetworkHead.addEventListener('click', toggleAuthNetwork);
            authNetworkHead.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                toggleAuthNetwork();
            });
        }
        if (authApiBaseUrl) {
            authApiBaseUrl.addEventListener('input', () => {
                authApiBaseUrl.dataset.dirty = '1';
                const authNote = document.getElementById('authNetworkNote');
                const value = String(authApiBaseUrl.value || '').trim();
                if (authNote) {
                    authNote.textContent = value ? `Будет использован: ${value}` : 'Автоматически подставляется из настроек';
                }
            });
            authApiBaseUrl.addEventListener('blur', () => {
                this.syncAuthNetworkInput();
            });
        }
        if (authNetworkSaveBtn) {
            authNetworkSaveBtn.addEventListener('click', () => {
                const apiBaseUrl = String(authApiBaseUrl?.value || '').trim();
                if (!apiBaseUrl) {
                    this.addLogEntry({
                        type: 'ERROR',
                        msg: 'Укажите адрес API сервера',
                        ts: new Date().toLocaleTimeString(),
                    });
                    return;
                }
                const current = this.loadNetworkConfig();
                this.setNetworkConfig({
                    apiBaseUrl,
                    wsBaseUrl: this.deriveWsBaseUrl(apiBaseUrl),
                    iceServers: current.iceServers,
                });
                if (authApiBaseUrl) {
                    authApiBaseUrl.dataset.dirty = '0';
                }
                this.addLogEntry({
                    type: 'SUCCESS',
                    msg: `Адрес сервера обновлён: ${apiBaseUrl}`,
                    ts: new Date().toLocaleTimeString(),
                });
                this.updateAuthView();
            });
        }

        // Экран ошибки входа (auth.js: showAuthFailure).
        document.getElementById('authRetryBtn')?.addEventListener('click', () => { void this.retryAuthFailure(); });
        document.getElementById('authFailBackBtn')?.addEventListener('click', () => this.dismissAuthFailure({ focus: true }));
        document.getElementById('authFailServerBtn')?.addEventListener('click', () => { void this.changeAuthServerFromFailure(); });
        const authFailApiBaseUrl = document.getElementById('authFailApiBaseUrl');
        if (authFailApiBaseUrl) {
            authFailApiBaseUrl.addEventListener('input', () => {
                authFailApiBaseUrl.dataset.dirty = '1';
                const note = document.getElementById('authFailServerNote');
                if (note) { note.textContent = ''; note.classList.remove('is-error'); }
            });
            authFailApiBaseUrl.addEventListener('blur', () => this.syncAuthFailServerInput());
            authFailApiBaseUrl.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                void this.changeAuthServerFromFailure();
            });
        }

        const authGuestBtn = document.getElementById('authGuestBtn');
        if (authGuestBtn) authGuestBtn.addEventListener('click', () => this.continueAsGuest());

        const authUsername = document.getElementById('authUsername');
        const authPassword = document.getElementById('authPassword');
        if (authUsername) {
            authUsername.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.submitAuth(this.S.auth.mode);
                }
            });
        }
        if (authPassword) {
            authPassword.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.submitAuth(this.S.auth.mode);
                }
            });
        }
        if (authApiBaseUrl) {
            authApiBaseUrl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    authNetworkSaveBtn?.click();
                }
            });
        }

        this.initA2hsBanner();

        requestAnimationFrame(() => {
            this.clearAuthInputs();
            this.S.auth.fieldsCleared = true;
        });
        setTimeout(() => {
            this.clearAuthInputs();
            this.S.auth.fieldsCleared = true;
        }, 120);

    }

    /** Настройки, сетевая конфигурация и модалка сервера. Вызывается только из bindEvents(). */
    bindSettingsEvents() {
        const settingsBtn = document.getElementById('settingsBtn');
        const serverOverlay = document.getElementById('serverOverlay');
        const serverModalClose = document.getElementById('serverModalClose');
        const serverModalCancel = document.getElementById('serverModalCancel');
        const serverSaveBtn = document.getElementById('serverSaveBtn');
        const serverDeleteBtn = document.getElementById('serverDeleteBtn');
        const serverJoinLinkGenerateBtn = document.getElementById('serverJoinLinkGenerateBtn');
        const serverJoinLinkCopyBtn = document.getElementById('serverJoinLinkCopyBtn');
        const serverAvatarUploadBtn = document.getElementById('serverAvatarUploadBtn');
        const serverAvatarRemoveBtn = document.getElementById('serverAvatarRemoveBtn');
        const serverBannerUploadBtn = document.getElementById('serverBannerUploadBtn');
        const serverBannerRemoveBtn = document.getElementById('serverBannerRemoveBtn');
        const serverRoleCreateBtn = document.getElementById('serverRoleCreateBtn');
        const serverRoleNameInput = document.getElementById('serverRoleNameInput');
        const settingsLogoutBtn = document.getElementById('settingsLogoutBtn');
        const clearLogsBtn = document.getElementById('clearLogs');
        document.getElementById('sendDiagnosticsBtn')?.addEventListener('click', () => {
            void this.sendManualDiagnosticReport();
        });
        document.getElementById('bugReportBtn')?.addEventListener('click', () => this.openBugReportDialog());
        document.getElementById('bugReportSettingsBtn')?.addEventListener('click', () => this.openBugReportDialog());
        const closeSettings = document.getElementById('closeSettings');
        const resetEncryptionKeysBtn = document.getElementById('resetEncryptionKeysBtn');
        const networkConfigSaveBtn = document.getElementById('networkConfigSaveBtn');
        const networkConfigResetBtn = document.getElementById('networkConfigResetBtn');
        const networkTurnApplyBtn = document.getElementById('networkTurnApplyBtn');
        const networkTurnFillBtn = document.getElementById('networkTurnFillBtn');
        const inputApiBaseUrl = document.getElementById('inputApiBaseUrl');
        const inputWsBaseUrl = document.getElementById('inputWsBaseUrl');
        const inputIceServers = document.getElementById('inputIceServers');
        const deviceTrustRefreshBtn = document.getElementById('deviceTrustRefreshBtn');
        const deviceVaultExportBtn = document.getElementById('deviceVaultExportBtn');
        const deviceVaultImportBtn = document.getElementById('deviceVaultImportBtn');
        const deviceTrustList = document.getElementById('deviceTrustList');
        const avatarUploadBtn = document.getElementById('avatarUploadBtn');
        const avatarResetBtn = document.getElementById('avatarResetBtn');
        const meAva = document.getElementById('meAva');
        const inputUiV2Enabled = document.getElementById('inputUiV2Enabled');
        const inputDecorArt = document.getElementById('inputDecorArt');
        const designModeOptions = document.getElementById('designModeOptions');
        const cacheSettings = document.getElementById('cacheSettings');
        const inputVoiceTrace = document.getElementById('inputVoiceTrace');
        const hubSegmentSettings = document.getElementById('hubSegmentSettings');
        const recentAccounts = document.getElementById('recentAccounts');
        const inputAudioMic = document.getElementById('inputAudioMic');
        const inputAudioSpeaker = document.getElementById('inputAudioSpeaker');
        const inputMasterVolume = document.getElementById('inputMasterVolume');
        const inputNotificationVolume = document.getElementById('inputNotificationVolume');
        const checkForUpdatesBtn = document.getElementById('checkForUpdatesBtn');

        const openAvatarPicker = () => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = 'image/*';
            input.style.position = 'fixed';
            input.style.left = '-9999px';
            input.style.top = '0';
            input.style.width = '1px';
            input.style.height = '1px';
            input.style.opacity = '0';
            input.setAttribute('aria-hidden', 'true');
            document.body.appendChild(input);

            const cleanup = () => {
                input.removeEventListener('change', onChange);
                input.remove();
            };

            const onChange = async () => {
                const file = input.files && input.files[0];
                if (!file) {
                    cleanup();
                    return;
                }
                try {
                    const cropped = await this.openAvatarCropper(file);
                    if (!cropped) {
                        cleanup();
                        return;
                    }
                    await this.setProfileAvatar(cropped, this.myName());
                    this.addLogEntry({ type: 'SUCCESS', msg: `Аватар обновлён: ${this.myName()}`, ts: new Date().toLocaleTimeString() });
                } catch (err) {
                    this.addLogEntry({ type: 'ERROR', msg: err?.message || 'Не удалось обновить аватар', ts: new Date().toLocaleTimeString() });
                } finally {
                    cleanup();
                }
            };

            input.addEventListener('change', onChange, { once: true });
            input.click();
        };

        const showChatView = () => {
            this.openChatView();
        };

        const showSettingsView = () => {
            this.openSettingsView();
        };

        if (settingsBtn) settingsBtn.addEventListener('click', () => this.outsideInteraction(() => {
            this.applyNetworkConfigToInputs();
            this.renderUiV2Settings();
            this.renderAudioDeviceSettings();
            this.renderNotificationVolumeSettings();
            this.renderUpdateSettings();
            // Карточку кеша рисует openSettingsView() — там же, где остальные
            // разделы настроек. Здесь её быть не должно: в настройки попадают
            // ещё и через нижнюю панель и через сегмент Хаба, и карточка,
            // привязанная к одной этой кнопке, в тех двух путях оставалась
            // пустой.
            showSettingsView();
        }));
        if (inputAudioMic) {
            inputAudioMic.addEventListener('change', () => {
                this.pickAudioInputDevice(inputAudioMic.value);
            });
        }
        const inputVoiceProcessing = document.getElementById('inputVoiceProcessing');
        if (inputVoiceProcessing) {
            inputVoiceProcessing.addEventListener('change', () => {
                void this.setVoiceProcessing(inputVoiceProcessing.checked);
            });
        }
        for (const [id, key] of [['inputVoiceFxAec', 'aec'], ['inputVoiceFxNs', 'ns'], ['inputVoiceFxAgc', 'agc']]) {
            document.getElementById(id)?.addEventListener('change', event => {
                void this.setVoiceFlag(key, event.target.checked);
            });
        }
        document.getElementById('inputVoiceFxGate')?.addEventListener('change', event => {
            this.setVoiceFxValue('gateEnabled', event.target.checked);
            this.renderVoiceFxSettings();
        });
        document.getElementById('inputVoiceFxFocus')?.addEventListener('change', event => {
            this.setVoiceFxValue('voiceFocus', event.target.checked);
            this.renderVoiceFxSettings();
        });
        document.getElementById('voiceFxResetBtn')?.addEventListener('click', () => this.resetVoiceFx());
        document.getElementById('voiceSelfListenBtn')?.addEventListener('click', () => {
            if (this._selfListen || this._selfListenStarting) this.stopSelfListen();
            else void this.startSelfListen();
        });
        if (inputAudioSpeaker) {
            inputAudioSpeaker.addEventListener('change', () => {
                this.setAudioOutputDevice(inputAudioSpeaker.value);
            });
        }
        if (inputMasterVolume) {
            inputMasterVolume.addEventListener('input', () => {
                this.setMasterVolumePercent(inputMasterVolume.value);
            });
        }
        document.getElementById('inputSpatialVoices')?.addEventListener('change', (event) => {
            this.setSpatialVoicesEnabled(!!event.target.checked);
        });
        document.getElementById('inputDuckScreen')?.addEventListener('change', (event) => {
            this.setScreenDuckEnabled(!!event.target.checked);
        });
        document.getElementById('inputSpatialSpread')?.addEventListener('input', (event) => {
            this.setSpatialSpreadPercent(event.target.value);
        });
        if (inputNotificationVolume) {
            inputNotificationVolume.addEventListener('input', () => {
                this.setNotificationVolumePercent(inputNotificationVolume.value);
            });
        }
        if (checkForUpdatesBtn) {
            checkForUpdatesBtn.addEventListener('click', () => {
                void this.checkForAppUpdateFromSettings();
            });
        }
        this.bindGameActivitySettings();
        this.bindGameFocusSettings();
        this.bindRemoteControlSettings?.();
        this.bindScreenPrivacySettings?.();
        this.bindDownloadSettings?.();
        this.bindComposerFocusNote();
        const inputAutostart = document.getElementById('inputAutostart');
        if (inputAutostart) {
            inputAutostart.addEventListener('change', () => {
                void this.setAutostartFromSettings(inputAutostart.checked);
            });
        }
        if (navigator.mediaDevices?.addEventListener) {
            navigator.mediaDevices.addEventListener('devicechange', () => this.refreshAudioDeviceOptions());
        }
        if (inputUiV2Enabled) {
            inputUiV2Enabled.addEventListener('change', () => {
                this.saveUiV2Enabled(!!inputUiV2Enabled.checked);
            });
        }
        for (const [id, channel] of [['inputUpdateAlpha', 'a'], ['inputUpdateBeta', 'b'], ['inputUpdateRelease', 'r']]) {
            document.getElementById(id)?.addEventListener('change', (e) => this.saveUpdateChannel(channel, !!e.target.checked));
        }
        const inputSettingsSync = document.getElementById('inputSettingsSync');
        if (inputSettingsSync) {
            inputSettingsSync.addEventListener('change', () => this.setSettingsSyncEnabled(!!inputSettingsSync.checked));
        }
        document.getElementById('btnSettingsSyncNow')?.addEventListener('click', () => {
            this.setSettingsSyncStatus('Синхронизируем…');
            void this.pullSettingsSync();
        });
        const inputMsgOneSide = document.getElementById('inputMsgOneSide');
        if (inputMsgOneSide) {
            inputMsgOneSide.addEventListener('change', () => this.saveMsgOneSide(!!inputMsgOneSide.checked));
        }
        const inputVoiceTint = document.getElementById('inputVoiceTint');
        if (inputVoiceTint) {
            inputVoiceTint.addEventListener('change', () => this.saveVoiceTint(!!inputVoiceTint.checked));
        }
        const inputVoiceWaveEdge = document.getElementById('inputVoiceWaveEdge');
        if (inputVoiceWaveEdge) {
            inputVoiceWaveEdge.addEventListener('change', () => this.saveVoiceWaveEdge(!!inputVoiceWaveEdge.checked));
        }
        const inputCalmTint = document.getElementById('inputCalmTint');
        if (inputCalmTint) {
            inputCalmTint.addEventListener('change', () => this.saveCalmTint(!!inputCalmTint.checked));
        }
        if (inputDecorArt) {
            inputDecorArt.addEventListener('change', () => {
                this.saveDecorArt(!!inputDecorArt.checked);
            });
        }
        const inputWarmScreens = document.getElementById('inputWarmScreens');
        if (inputWarmScreens) {
            inputWarmScreens.addEventListener('change', () => this.saveWarmScreens(!!inputWarmScreens.checked));
        }
        const inputFpsMeter = document.getElementById('inputFpsMeter');
        if (inputFpsMeter) {
            inputFpsMeter.addEventListener('change', () => this.saveFpsMeter(!!inputFpsMeter.checked));
        }
        if (designModeOptions) {
            // Делегирование, а не слушатели на кнопках: renderDesignModeSettings()
            // переписывает контейнер через innerHTML при каждом применении режима.
            designModeOptions.addEventListener('click', (event) => {
                const btn = event.target?.closest?.('[data-design-mode]');
                if (!btn || !designModeOptions.contains(btn)) return;
                const mode = btn.getAttribute('data-design-mode');
                this.applyLookWave(event, () => this.saveDesignMode(mode));
            });
        }
        if (inputVoiceTrace) {
            inputVoiceTrace.addEventListener('change', () => {
                this.saveVoiceTraceEnabled(!!inputVoiceTrace.checked);
            });
        }
        if (cacheSettings) {
            // Делегирование по той же причине, что и у designModeOptions:
            // renderCacheSettings() переписывает контейнер целиком каждый раз,
            // когда меняется сводка, — слушатели на кнопках не пережили бы это.
            cacheSettings.addEventListener('click', (event) => {
                const modeBtn = event.target?.closest?.('[data-cache-mode]');
                if (modeBtn && cacheSettings.contains(modeBtn)) {
                    this.saveCachePrefs({ mode: modeBtn.getAttribute('data-cache-mode') });
                    return;
                }
                if (event.target?.closest?.('#cacheClearBtn')) {
                    void this.clearAssetCache();
                }
            });
            // 'input' обновляет только подпись — слайдер тащат, и запускать на
            // каждый промежуточный шаг вытеснение значило бы стереть половину
            // кеша по дороге к 16 ГБ. Запись и применение — на 'change'.
            cacheSettings.addEventListener('input', (event) => {
                const slider = event.target;
                if (!slider || slider.id !== 'inputCacheLimit') return;
                // Пока жест идёт, карточку перерисовывать нельзя — иначе
                // слайдер заменят прямо под пальцем (см. cacheLimitSliderBusy).
                this._cacheLimitDragging = true;
                const label = document.getElementById('cacheLimitValue');
                const stop = ZaliInterface.cacheLimitStops[this.normalizeCacheLimitIndex(slider.value)];
                if (label && stop) label.textContent = stop.label;
            });
            cacheSettings.addEventListener('change', (event) => {
                const slider = event.target;
                if (!slider || slider.id !== 'inputCacheLimit') return;
                this._cacheLimitDragging = false;
                this.saveCachePrefs({ limitIndex: slider.value });
            });
        }
        if (hubSegmentSettings) {
            hubSegmentSettings.addEventListener('change', () => {
                const selected = Array.from(hubSegmentSettings.querySelectorAll('input[type="checkbox"]:checked'))
                    .map(input => String(input.value || '').trim())
                    .filter(Boolean);
                if (!selected.length) {
                    const first = hubSegmentSettings.querySelector('input[type="checkbox"]');
                    if (first) {
                        first.checked = true;
                        selected.push(String(first.value || 'dm'));
                    }
                }
                this.saveUiV2Segments(selected.slice(0, 4));
            });
        }
        if (deviceTrustRefreshBtn) {
            deviceTrustRefreshBtn.addEventListener('click', () => this.refreshDeviceTrust());
        }
        if (deviceVaultExportBtn) {
            deviceVaultExportBtn.addEventListener('click', () => this.exportCurrentVaultPackage());
        }
        if (deviceVaultImportBtn) {
            deviceVaultImportBtn.addEventListener('click', () => this.importVaultPackageFromInputs());
        }
        if (deviceTrustList) {
            deviceTrustList.addEventListener('click', (e) => {
                const approveBtn = e.target.closest('[data-device-approve]');
                if (approveBtn) {
                    this.approveDeviceAndExport(approveBtn.getAttribute('data-device-approve'));
                    return;
                }
                const revokeBtn = e.target.closest('[data-device-revoke]');
                if (revokeBtn) {
                    this.revokeTrustedDevice(revokeBtn.getAttribute('data-device-revoke'));
                }
            });
        }
        if (serverOverlay) {
            serverOverlay.addEventListener('click', (e) => {
                if (e.target === serverOverlay) {
                    this.closeServerOverlay();
                }
            });
        }
        const serverModalNav = document.getElementById('serverModalNav');
        if (serverModalNav) {
            serverModalNav.addEventListener('click', (e) => {
                const btn = e.target.closest('[data-server-modal-section]');
                if (!btn || btn.hidden) return;
                const section = btn.getAttribute('data-server-modal-section');
                this.setServerModalSection(section);
            });
        }
        const serverModal = document.getElementById('serverModal');
        if (serverModal) {
            serverModal.addEventListener('click', (e) => {
                const toggle = e.target.closest('[data-color-picker-toggle]');
                if (!toggle) return;
                const key = String(toggle.getAttribute('data-color-picker-toggle') || '').trim();
                if (!key) return;
                this.toggleServerModalColorPicker(key);
            });
        }
        const serverDiscoverQuery = document.getElementById('serverDiscoverQuery');
        if (serverDiscoverQuery) {
            serverDiscoverQuery.addEventListener('input', () => this.renderPublicServersModal());
        }
        const serverDiscoverRefreshBtn = document.getElementById('serverDiscoverRefreshBtn');
        if (serverDiscoverRefreshBtn) {
            serverDiscoverRefreshBtn.addEventListener('click', () => this.loadPublicServers({ silent: true }));
        }
        if (serverModalClose) serverModalClose.addEventListener('click', () => this.closeServerOverlay());
        if (serverModalCancel) {
            serverModalCancel.addEventListener('click', () => {
                // В режиме правки это «Сбросить»: поля возвращаются к сохранённому.
                if (this.S.serverModal.mode === 'edit') {
                    this.setServerModalState({ error: '' });
                    this.renderServerModal();
                    return;
                }
                this.closeServerOverlay();
            });
        }
        // Цвет сервера пресетами и «грязная» форма → полоса сохранения.
        document.getElementById('serverColorSwatches')?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-server-color-swatch]');
            if (btn) this.applyServerColorSwatch(btn.getAttribute('data-server-color-swatch'));
        });
        const overviewPanel = document.getElementById('serverOverviewPanel');
        if (overviewPanel) {
            const onChange = () => this.updateServerSaveBar();
            overviewPanel.addEventListener('input', onChange);
            overviewPanel.addEventListener('change', onChange);
        }
        if (serverSaveBtn) serverSaveBtn.addEventListener('click', () => this.submitServerModal());
        if (serverDeleteBtn) {
            serverDeleteBtn.addEventListener('click', async () => {
                const serverId = this.S.serverModal.serverId || this.S.activeServer;
                const server = (this.S.servers || []).find(item => item.id === serverId);
                if (!server || this.normalizeMemberRole(server.myRole || server.my_role || '') !== 'owner') return;
                const confirmDelete = await this.confirmAction({
                    title: 'Удалить сервер?',
                    message: `Сервер «${server.name}» будет удалён. Это нельзя отменить.`,
                    confirmLabel: 'Удалить сервер',
                });
                if (!confirmDelete) return;
                try {
                    const res = await this.apiFetch(this.apiRoutes.servers.byId(serverId), { method: 'DELETE' });
                    if (!res.ok && res.status !== 204) {
                        throw new Error(await res.text() || 'Не удалось удалить сервер');
                    }
                    this.closeServerOverlay();
                    await this.loadServers({ silent: true });
                } catch (e) {
                    this.setServerModalState({ error: e?.message || 'Не удалось удалить сервер' });
                    this.renderServerModal();
                }
            });
        }
        document.getElementById('serverMemberInviteBtn')?.addEventListener('click', () => {
            const serverId = this.S.serverModal.serverId;
            if (serverId) void this.inviteToServer(serverId);
        });
        // Channel rows: rename and retopic in place, flip kind, delete, drag to reorder.
        this.bindServerChannelsList();
        if (serverJoinLinkGenerateBtn) {
            serverJoinLinkGenerateBtn.addEventListener('click', async () => {
                try {
                    const link = await this.generateServerJoinLink();
                    if (link) {
                        this.addLogEntry({ type: 'SUCCESS', msg: `Код сервера обновлён`, ts: new Date().toLocaleTimeString() });
                    }
                } catch (e) {
                    this.setServerModalState({ error: e?.message || 'Не удалось обновить код' });
                    this.renderServerModal();
                }
            });
        }
        if (serverJoinLinkCopyBtn) {
            serverJoinLinkCopyBtn.addEventListener('click', async () => {
                const text = this.S.serverModal.joinLink || '';
                if (!text) return;
                try {
                    await navigator.clipboard.writeText(text);
                    this.addLogEntry({ type: 'SUCCESS', msg: 'Код сервера скопирован', ts: new Date().toLocaleTimeString() });
                } catch (e) {
                    this.addLogEntry({ type: 'WARN', msg: 'Не удалось скопировать код сервера', ts: new Date().toLocaleTimeString() });
                }
            });
        }
        const serverDiscoverList = document.getElementById('serverDiscoverList');
        if (serverDiscoverList) {
            serverDiscoverList.addEventListener('click', async (e) => {
                const card = e.target.closest('[data-public-server-id]');
                if (card && card.classList.contains('server-discover-item')) {
                    const serverId = card.getAttribute('data-public-server-id');
                    if (!serverId) return;
                    const server = (this.S.publicServers || []).find(item => String(item.id || '') === serverId);
                    if (!server) return;
                    // Пустой myRole — не участник (normalizeMemberRole('') дал бы 'member').
                    if (String(server.myRole || server.my_role || '').trim()) {
                        this.closeServerOverlay();
                        this.setActiveServer(serverId);
                    } else {
                        await this.enterPublicServer(server.joinLink || server.join_link || server.id);
                    }
                    return;
                }
                const openBtn = e.target.closest('[data-public-server-open]');
                if (openBtn) {
                    const serverId = openBtn.getAttribute('data-public-server-open');
                    if (!serverId) return;
                    const server = (this.S.publicServers || []).find(item => String(item.id || '') === serverId);
                    if (!server) return;
                    if (String(server.myRole || server.my_role || '').trim()) {
                        this.closeServerOverlay();
                        this.setActiveServer(serverId);
                        return;
                    }
                    await this.enterPublicServer(server.joinLink || server.join_link || server.id);
                    return;
                }
                const joinBtn = e.target.closest('[data-public-server-join]');
                if (joinBtn) {
                    await this.enterPublicServer(joinBtn.getAttribute('data-public-server-join'));
                }
            });
        }
        if (serverRoleCreateBtn) {
            serverRoleCreateBtn.addEventListener('click', async () => {
                const roleCreateOpen = !this.S.serverModal.roleCreateOpen;
                this.setServerModalState({ roleCreateOpen });
                this.renderServerModal();
            });
        }
        const serverChannelCreateBtn = document.getElementById('serverChannelCreateBtn');
        if (serverChannelCreateBtn) {
            serverChannelCreateBtn.addEventListener('click', async () => {
                if (this.S.serverModal.mode !== 'edit') return;
                const channelCreateOpen = !this.S.serverModal.channelCreateOpen;
                this.setServerModalState({ channelCreateOpen, error: '' });
                this.renderServerModal();
            });
        }
        const serverChannelCreateSubmitBtn = document.getElementById('serverChannelCreateSubmitBtn');
        if (serverChannelCreateSubmitBtn) {
            serverChannelCreateSubmitBtn.addEventListener('click', async () => {
                try {
                    await this.createServerChannel();
                } catch (e) {
                    this.setServerModalState({ error: e?.message || 'Не удалось создать канал' });
                    this.renderServerModal();
                }
            });
        }
        const serverRoleCreateSubmitBtn = document.getElementById('serverRoleCreateSubmitBtn');
        if (serverRoleCreateSubmitBtn) {
            serverRoleCreateSubmitBtn.addEventListener('click', async () => {
                try {
                    await this.createServerRole();
                    this.addLogEntry({
                        type: 'SUCCESS',
                        msg: 'Роль создана',
                        ts: new Date().toLocaleTimeString(),
                    });
                } catch (e) {
                    this.setServerModalState({ error: e?.message || 'Не удалось создать роль' });
                    this.renderServerModal();
                }
            });
        }
        const pickServerAsset = (kind) => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = 'image/*';
            input.style.position = 'fixed';
            input.style.left = '-9999px';
            input.style.top = '0';
            document.body.appendChild(input);
            input.addEventListener('change', async () => {
                const file = input.files && input.files[0];
                if (!file) {
                    input.remove();
                    return;
                }
                try {
                    // Only the avatar renders as a circle (.server-avatar, border-radius:50%
                    // + object-fit:cover) — the banner is a wide rectangle, so there is no
                    // "wrong part got cropped" failure mode for it and it stays a plain
                    // resize. Without this, downscaleServerAssetFile only shrinks the image
                    // keeping its original aspect ratio; object-fit:cover then center-crops
                    // it to a circle with zero user control over which part survives, same
                    // class of bug the profile avatar's cropper (openAvatarPicker above)
                    // exists to avoid.
                    let toUpload = file;
                    if (kind === 'avatar') {
                        const cropped = await this.openAvatarCropper(file);
                        if (!cropped) {
                            input.remove();
                            return;
                        }
                        toUpload = cropped;
                    }
                    const result = await this.uploadServerAsset(kind, toUpload);
                    if (result === 'uploaded') {
                        this.addLogEntry({ type: 'SUCCESS', msg: `${kind === 'avatar' ? 'Аватар' : 'Баннер'} сервера обновлён`, ts: new Date().toLocaleTimeString() });
                    }
                } catch (e) {
                    this.setServerModalState({ error: e?.message || 'Не удалось обновить медиа сервера' });
                    this.renderServerModal();
                } finally {
                    input.remove();
                }
            }, { once: true });
            input.click();
        };
        if (serverAvatarUploadBtn) serverAvatarUploadBtn.addEventListener('click', () => pickServerAsset('avatar'));
        if (serverBannerUploadBtn) serverBannerUploadBtn.addEventListener('click', () => pickServerAsset('banner'));
        if (serverAvatarRemoveBtn) {
            serverAvatarRemoveBtn.addEventListener('click', async () => {
                try {
                    await this.removeServerAsset('avatar');
                } catch (e) {
                    this.setServerModalState({ error: e?.message || 'Не удалось удалить аватар' });
                    this.renderServerModal();
                }
            });
        }
        if (serverBannerRemoveBtn) {
            serverBannerRemoveBtn.addEventListener('click', async () => {
                try {
                    await this.removeServerAsset('banner');
                } catch (e) {
                    this.setServerModalState({ error: e?.message || 'Не удалось удалить баннер' });
                    this.renderServerModal();
                }
            });
        }
        if (settingsLogoutBtn) settingsLogoutBtn.addEventListener('click', () => this.logout({ askQuickLogin: true }));
        document.getElementById('changePasswordBtn')?.addEventListener('click', () => void this.changePassword());
        if (resetEncryptionKeysBtn) {
            const resetStatusEl = document.getElementById('resetEncryptionKeysStatus');
            const setResetStatus = (text, ok = true) => {
                if (!resetStatusEl) return;
                resetStatusEl.textContent = text;
                resetStatusEl.style.color = ok ? 'var(--lime)' : 'var(--red)';
                resetStatusEl.hidden = !text;
            };
            resetEncryptionKeysBtn.addEventListener('click', async () => {
                const confirmReset = await this.confirmAction({
                    title: 'Сбросить ключи шифрования?',
                    message: 'Ключи всех переписок будут удалены на этом устройстве и на сервере. Новые ключи создадутся автоматически при следующей отправке сообщения.',
                    confirmLabel: 'Сбросить ключи',
                });
                if (!confirmReset) return;
                resetEncryptionKeysBtn.disabled = true;
                resetEncryptionKeysBtn.textContent = 'Сбрасываем…';
                setResetStatus('');
                try {
                    await this.resetEncryptionKeys();
                    setResetStatus('Ключи сброшены и перевыпущены');
                    this.addLogEntry({ type: 'SUCCESS', msg: 'Ключи шифрования сброшены и перевыпущены', ts: new Date().toLocaleTimeString() });
                } catch (e) {
                    setResetStatus(`Ошибка: ${e?.message || e}`, false);
                    this.addLogEntry({ type: 'ERROR', msg: `Сброс ключей не удался: ${e?.message || e}`, ts: new Date().toLocaleTimeString() });
                } finally {
                    resetEncryptionKeysBtn.disabled = false;
                    resetEncryptionKeysBtn.textContent = 'Сбросить ключи шифрования';
                    setTimeout(() => setResetStatus(''), 6000);
                }
            });
        }
        if (recentAccounts) {
            recentAccounts.addEventListener('click', (e) => {
                const target = e.target instanceof Element ? e.target : null;
                const switchBtn = target?.closest('[data-switch-account]');
                if (switchBtn && !switchBtn.disabled) {
                    this.switchRecentAccount(switchBtn.getAttribute('data-switch-account'));
                    return;
                }
                const removeBtn = target?.closest('[data-remove-recent-account]');
                if (removeBtn) {
                    this.forgetRecentAccount(removeBtn.getAttribute('data-remove-recent-account'));
                }
            });
        }
        if (avatarUploadBtn) {
            avatarUploadBtn.addEventListener('click', () => openAvatarPicker());
        }
        if (avatarResetBtn) {
            avatarResetBtn.addEventListener('click', async () => {
                try {
                    await this.resetProfileAvatar(this.myName());
                    this.addLogEntry({ type: 'SUCCESS', msg: 'Аватар профиля удалён', ts: new Date().toLocaleTimeString() });
                } catch (err) {
                    this.addLogEntry({ type: 'ERROR', msg: err?.message || 'Не удалось удалить аватар', ts: new Date().toLocaleTimeString() });
                }
            });
        }
        // Клик по своей аватарке слева снизу открывает свой профиль в колонке справа
        // (profile_side.js): там он выглядит так, как его видят другие, и кнопка
        // «Редактировать» правит описание и ссылки, а крупная аватарка меняется кликом.
        // Без входа профиля нет — ведём в настройки, как раньше.
        const meAvaBtn = document.getElementById('meAvaBtn');
        if (meAvaBtn) {
            meAvaBtn.addEventListener('click', () => {
                if (!this.S.session?.token) {
                    this.openSettingsView?.();
                    return;
                }
                void this.openProfile(this.myName());
            });
        }
        // Открывает системный выбор файла для аватара. Замыкание объявлено
        // внутри этого метода, поэтому вешаем его на экземпляр — иначе
        // редактор профиля (profile_ui.js) до него не дотянется.
        this.openAvatarPicker = openAvatarPicker;
        if (meAva) meAva.title = 'Мой профиль';
        if (clearLogsBtn) {
            clearLogsBtn.addEventListener('click', () => {
                this._pendingLogEntries = [];
                const logBody = document.getElementById('logBody');
                if (logBody) logBody.innerHTML = '';
            });
        }
        if (closeSettings) {
            closeSettings.addEventListener('click', () => {
                // Телефон: стрелка уводит вправо верхний слой — раздел (к меню) или сами настройки (в Хаб).
                const layer = this.mobileHubTopLayer?.();
                if ((layer?.kind === 'section' || layer?.kind === 'settings') && this.mobileHubClose(layer)) return;
                // Телефон, настройки открыты не из Хаба: путь в шапке ведёт в Хаб, и стрелка тоже.
                if (this.isMobileLayout()) this.openHubView();
                else showChatView();
            });
        }
        const mobileMenuBtn = document.getElementById('mobileMenuBtn');
        if (mobileMenuBtn) {
            mobileMenuBtn.addEventListener('click', () => this.toggleMobileSidebar());
        }
        const mobileBackdrop = document.getElementById('mobileBackdrop');
        if (mobileBackdrop) {
            mobileBackdrop.addEventListener('click', () => this.closeMobileSidebar());
        }
        // Кнопки нижней панели: раздел въезжает
        // лентой (mobileSwitchSection, mobile_pager.js), а не появляется скачком.
        const switchSection = (section, doSwitch) => this.outsideInteraction(() => (this.mobileSwitchSection
            ? this.mobileSwitchSection(section, doSwitch)
            : doSwitch()));
        const mobileChatsBtn = document.getElementById('mobileChatsBtn');
        if (mobileChatsBtn) {
            mobileChatsBtn.addEventListener('click', () => switchSection('chats', () => {
                this.setNavMode('dm');
                this.openChatView({ showList: true });
            }));
        }
        const mobileServersBtn = document.getElementById('mobileServersBtn');
        if (mobileServersBtn) {
            mobileServersBtn.addEventListener('click', () => switchSection('servers', () => {
                this.setNavMode('servers');
                this.openChatView({ showList: true });
            }));
        }
        const mobileHubBtn = document.getElementById('mobileHubBtn');
        if (mobileHubBtn) {
            mobileHubBtn.addEventListener('click', () => switchSection('hub', () => this.openHubView()));
        }
        const mobileZaliCoinBtn = document.getElementById('mobileZaliCoinBtn');
        if (mobileZaliCoinBtn) {
            mobileZaliCoinBtn.addEventListener('click', () => switchSection('zalicoin', () => this.openZaliCoinView()));
        }
        const mobileMapBtn = document.getElementById('mobileMapBtn');
        if (mobileMapBtn) {
            mobileMapBtn.addEventListener('click', () => switchSection('map', () => this.openMapView()));
        }
        this.bindHubEditing();
        if (networkConfigSaveBtn) {
            networkConfigSaveBtn.addEventListener('click', () => {
                let iceServers = [];
                try {
                    iceServers = this.parseIceServersText(inputIceServers?.value || '');
                } catch (error) {
                    this.addLogEntry({
                        type: 'ERROR',
                        msg: `Не удалось сохранить network config: ${error?.message || error}`,
                        ts: new Date().toLocaleTimeString(),
                    });
                    return;
                }
                const turnUrl = String(document.getElementById('inputTurnUrl')?.value || '').trim();
                if (turnUrl) {
                    try {
                        iceServers = this.appendTurnPresetToIceServers(iceServers);
                    } catch (error) {
                        this.addLogEntry({
                            type: 'ERROR',
                            msg: `Не удалось добавить TURN: ${error?.message || error}`,
                            ts: new Date().toLocaleTimeString(),
                        });
                        return;
                    }
                }
                this.setNetworkConfig({
                    apiBaseUrl: inputApiBaseUrl?.value || '',
                    wsBaseUrl: inputWsBaseUrl?.value || '',
                    iceServers,
                });
            });
        }
        if (networkConfigResetBtn) {
            networkConfigResetBtn.addEventListener('click', () => this.resetNetworkConfig());
        }
        if (networkTurnApplyBtn) {
            networkTurnApplyBtn.addEventListener('click', () => {
                try {
                    const nextIceServers = this.appendTurnPresetToIceServers(
                        this.parseIceServersText(inputIceServers?.value || '')
                    );
                    this.setNetworkConfig({
                        apiBaseUrl: inputApiBaseUrl?.value || '',
                        wsBaseUrl: inputWsBaseUrl?.value || '',
                        iceServers: nextIceServers,
                    });
                } catch (error) {
                    this.addLogEntry({
                        type: 'ERROR',
                        msg: `Не удалось добавить TURN: ${error?.message || error}`,
                        ts: new Date().toLocaleTimeString(),
                    });
                }
            });
        }
        if (networkTurnFillBtn) {
            networkTurnFillBtn.addEventListener('click', () => {
                const turnUrlInput = document.getElementById('inputTurnUrl');
                const turnUsernameInput = document.getElementById('inputTurnUsername');
                const turnCredentialInput = document.getElementById('inputTurnCredential');
                const turnRelayOnlyInput = document.getElementById('inputTurnRelayOnly');
                if (turnUrlInput) turnUrlInput.value = 'turns:turn.example.com:5349';
                if (turnUsernameInput) turnUsernameInput.value = 'user';
                if (turnCredentialInput) turnCredentialInput.value = 'pass';
                if (turnRelayOnlyInput) turnRelayOnlyInput.checked = true;
            });
        }

        this.bindColorWheel({
            wheelId: 'serverColorWheel',
            hiddenId: 'serverColorInput',
            hexId: 'serverColorHexInput',
            initialValue: '#cbff00',
        });
        this.bindColorWheel({
            wheelId: 'serverRoleColorWheel',
            hiddenId: 'serverRoleColorInput',
            hexId: 'serverRoleColorHexInput',
            initialValue: '#cbff00',
        });

    }

    /** Выбор темы и селекторы стилизатора. Вызывается только из bindEvents(). */
    bindStylerEvents() {
        // 6. Dynamic styler selector events
        document.querySelectorAll('.btn-theme').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const themeName = e.currentTarget.getAttribute('data-theme');
                // Смена облика — волной от точки нажатия (motion.js).
                this.applyLookWave(e, () => this.bus.send('zali_styler:set_theme', themeName));
            });
        });
        document.querySelectorAll('[data-appearance-option]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const mode = e.currentTarget.getAttribute('data-appearance-option');
                this.applyLookWave(e, () => this.bus.send('zali_styler:set_appearance', mode));
            });
        });

        const serverMembersList = document.getElementById('serverMembersList');
        if (serverMembersList) {
            serverMembersList.addEventListener('change', async (e) => {
                const roleSelect = e.target.closest('select[data-member-role]');
                if (!roleSelect) return;
                const serverId = this.S.serverModal.serverId;
                const username = roleSelect.getAttribute('data-member-role');
                if (!serverId || !username) return;
                try {
                    const res = await this.apiFetch(this.apiRoutes.servers.member(serverId, username), {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ username, role: roleSelect.value }),
                    });
                    if (!res.ok) {
                        throw new Error(await res.text() || 'Не удалось изменить роль');
                    }
                    const data = await res.json();
                    this.setServerModalState({
                        members: Array.isArray(data?.members) ? data.members : this.S.serverModal.members,
                        error: '',
                    });
                    this.renderServerModal();
                    await this.loadServers({ silent: true });
                } catch (err) {
                    this.setServerModalState({ error: err?.message || 'Не удалось изменить роль' });
                    this.renderServerModal();
                }
            });

            serverMembersList.addEventListener('click', async (e) => {
                const removeBtn = e.target.closest('[data-member-remove]');
                if (!removeBtn) return;
                const serverId = this.S.serverModal.serverId;
                const username = removeBtn.getAttribute('data-member-remove');
                if (!serverId || !username) return;
                try {
                    const res = await this.apiFetch(this.apiRoutes.servers.member(serverId, username), {
                        method: 'DELETE',
                    });
                    if (!res.ok && res.status !== 204) {
                        throw new Error(await res.text() || 'Не удалось удалить участника');
                    }
                    if (res.status === 204) {
                        this.setServerModalState({
                            members: (this.S.serverModal.members || []).filter(member => String(member.username || '') !== username),
                            error: '',
                        });
                        this.renderServerModal();
                        await this.loadServers({ silent: true });
                        return;
                    }
                    const data = await res.json();
                    this.setServerModalState({
                        members: Array.isArray(data?.members) ? data.members : this.S.serverModal.members,
                        error: '',
                    });
                    this.renderServerModal();
                    await this.loadServers({ silent: true });
                } catch (err) {
                    this.setServerModalState({ error: err?.message || 'Не удалось удалить участника' });
                    this.renderServerModal();
                }
            });
        }

        const serverRolesList = document.getElementById('serverRolesList');
        if (serverRolesList) {
            serverRolesList.addEventListener('change', (e) => {
                const dd = e.target.closest('[data-role-select-dd]');
                if (!dd) return;
                this.setServerModalState({ roleSel: String(dd.value || '') });
                this.renderServerRoles();
            });
            serverRolesList.addEventListener('click', async (e) => {
                if (e.target.closest('[data-role-add]')) {
                    try {
                        await this.quickCreateServerRole();
                    } catch (err) {
                        this.setServerModalState({ error: err?.message || 'Не удалось создать роль' });
                        this.renderServerModal();
                    }
                    return;
                }
                const swatch = e.target.closest('[data-role-swatch]');
                if (swatch) {
                    const card = swatch.closest('[data-role-card]');
                    const hidden = card?.querySelector('[data-role-color]');
                    if (hidden) hidden.value = swatch.getAttribute('data-role-swatch');
                    card?.querySelectorAll('[data-role-swatch]').forEach(b => b.classList.toggle('is-active', b === swatch));
                    return;
                }
                const saveBtn = e.target.closest('[data-role-save]');
                if (saveBtn) {
                    const roleId = saveBtn.getAttribute('data-role-save');
                    try {
                        await this.saveServerRole(roleId);
                        this.addLogEntry({ type: 'SUCCESS', msg: `Роль обновлена: ${roleId}`, ts: new Date().toLocaleTimeString() });
                    } catch (err) {
                        this.setServerModalState({ error: err?.message || 'Не удалось сохранить роль' });
                        this.renderServerModal();
                    }
                    return;
                }
                const deleteBtn = e.target.closest('[data-role-delete]');
                if (deleteBtn) {
                    const roleId = deleteBtn.getAttribute('data-role-delete');
                    if (!roleId) return;
                    const role = (this.S.serverModal.roles || []).find(item => String(item.roleId || '') === roleId);
                    const confirmDelete = await this.confirmAction({
                        title: 'Удалить роль?',
                        message: `Роль «${role?.name || roleId}» будет удалена.`,
                        confirmLabel: 'Удалить роль',
                    });
                    if (!confirmDelete) return;
                    try {
                        await this.deleteServerRole(roleId);
                        this.addLogEntry({ type: 'SUCCESS', msg: `Роль удалена: ${role?.name || roleId}`, ts: new Date().toLocaleTimeString() });
                    } catch (err) {
                        this.setServerModalState({ error: err?.message || 'Не удалось удалить роль' });
                        this.renderServerModal();
                    }
                }
            });
        }

    }

    /** Переключатель «Для разработчиков» в настройках. Вызывается только из bindEvents(). */
    bindSettingsDevToggleEvents() {
        // «Для разработчиков» (журнал, трассировка звонков) свёрнуто по умолчанию.
        const devToggle = document.getElementById('settingsDevToggle');
        if (devToggle) {
            const toggleDev = () => {
                const open = !devToggle.closest('.settings-shell')?.classList.contains('dev-open');
                devToggle.closest('.settings-shell')?.classList.toggle('dev-open', open);
                devToggle.setAttribute('aria-expanded', String(open));
            };
            devToggle.addEventListener('click', toggleDev);
            devToggle.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                toggleDev();
            });
        }

    }

    /** Перетаскивание окна, ресайз, горячие клавиши. Вызывается только из bindEvents(). */
    bindWindowChromeEvents() {
        // 8. Title bar drag helper
        const titlebar = document.getElementById('titlebar');
        if (titlebar && this.nativeSupports('windowDrag')) {
            titlebar.addEventListener('mousedown', (e) => {
                if (!e.target.closest('.tb-brand') && !e.target.closest('.hdr-btn') && !e.target.closest('.win-controls') && !e.target.closest('.tb-call') && !e.target.closest('.tb-addon') && !e.target.closest('.tb-announce-close')) {
                    this.postNativeMessage({ type: NativeMessageTypes.START_DRAG });
                }
            });
        }

        // Надпись «ZaliMessenger» в заголовке: пока есть обновление — это ярлык обновления
        // (updates.js, renderTitlebarUpdate), в остальное время — попап состояния соединения
        // (connection_info.js; прежняя точка справа убрана).
        const tbBrand = document.getElementById('tbBrand');
        if (tbBrand) {
            const activate = () => {
                if (tbBrand.classList.contains('is-update')) this.handleTitlebarUpdateClick();
                else this.toggleConnectionInfo();
            };
            tbBrand.addEventListener('click', (e) => {
                e.stopPropagation();
                activate();
            });
            tbBrand.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                activate();
            });
        }

        // 8a. Server-pushed titlebar announcement — dismissible locally only
        // (see showTitlebarAnnouncement()/hideTitlebarAnnouncement() in
        // state_sync.js). Button is always in the DOM, just hidden, so a
        // single static listener is enough — no delegation needed.
        document.getElementById('tbAnnounceClose')?.addEventListener('click', () => {
            this.hideTitlebarAnnouncement();
        });

        // 8b. In-app window controls (Windows only — native OS decorations are
        // switched off there in favor of this titlebar, see
        // NativeCapabilities::window_controls in apps/windows/src/native.rs).
        if (titlebar && this.nativeSupports('windowControls')) {
            titlebar.classList.add('has-window-controls');
            // Компактный идущий звонок — на стороне, противоположной кнопкам окна:
            // на Windows они справа, звонок уходит влево. В macOS (светофор слева)
            // и в браузере он остаётся справа.
            const tbL = titlebar.querySelector('.tb-l');
            const tbCall = document.getElementById('tbCall');
            if (tbL && tbCall) {
                tbL.insertBefore(tbCall, tbL.firstChild);
            }
            document.getElementById('winMinBtn')?.addEventListener('click', () => {
                this.postNativeMessage({ type: NativeMessageTypes.MINIMIZE_WINDOW });
            });
            document.getElementById('winMaxBtn')?.addEventListener('click', () => {
                this.postNativeMessage({ type: NativeMessageTypes.MAXIMIZE_WINDOW });
            });
            document.getElementById('winCloseBtn')?.addEventListener('click', () => {
                this.postNativeMessage({ type: NativeMessageTypes.CLOSE_WINDOW });
            });
            titlebar.addEventListener('dblclick', (e) => {
                if (!e.target.closest('.tb-brand') && !e.target.closest('.hdr-btn') && !e.target.closest('.win-controls') && !e.target.closest('.tb-call') && !e.target.closest('.tb-addon') && !e.target.closest('.mobile-menu-btn') && !e.target.closest('.tb-announce-close')) {
                    this.postNativeMessage({ type: NativeMessageTypes.MAXIMIZE_WINDOW });
                }
            });
        }

        // Report app loaded
        this.addLogEntry({ type: 'INFO', msg: 'ZaliMessenger v6.0 (Rust Backend) запущен — шифрование и сетевой стек работают в Rust', ts: new Date().toLocaleTimeString() });
        this.resizeComposer();
        this.syncMobileChrome();
        this.setupMobileNavGestures();
        this.setupMobileForwardNavGesture();
        this.setupMobileHubPushGesture();
        this.setupMobileDockDrag();
        this.setupMobileKeyboardAvoidance();
        this.setupMobileTouchGestures();
        // Системное «назад» Android: оболочка вызывает это и сворачивает
        // приложение, только если вернулось false (см. handleMobileBack).
        // Windows: окно ушло в трей (закрытие крестиком) — звонок остаётся, а показ
        // экрана, общий браузер и отдача управления прекращаются.
        window.__zaliWindowHidden = () => {
            try { if (this.voice?.screenSharing) this.stopScreenShare(); } catch (e) { this.trace?.(`windowHidden stopScreenShare error=${e}`); }
            try { this.revokeRemoteControlHost?.('window-hidden'); } catch (e) { /* не отдавали */ }
            try { this.stopRemoteControlView?.(); } catch (e) { /* не смотрели */ }
        };
        window.__zaliHandleBack = () => {
            try { return !!this.handleMobileBack(); } catch (e) { return false; }
        };
        this.applyUiV2Chrome();
        this.applyDesignMode();
        this.applyDecorArt();
        this.outsideInteraction(() => {}); // слушатели касания — до первого касания
        this.applyWarmScreens();
        this.applyFpsMeter();
        this.applyCalmBg();
        this.applyMsgOneSide();
        this.applyVoiceTint();
        this.applyVoiceWaveEdge();
        this.applySettingsSyncUi();
        this.applyUpdateChannelsUi();
        this.applyVoiceTraceEnabled();
        const mobileQuery = this.mobileLayoutQuery();
        if (mobileQuery) {
            const onMobileChange = () => {
                // Телефон повёрнут ради медиа на весь экран: за ним раскладка по ширине
                // стала «настольной», но навигацию телефона не сбрасываем (media_viewer.js).
                if (this.mobileRotationHeld?.()) return;
                if (!this.isMobileLayout()) {
                    this.closeMobileSidebar();
                }
                this.syncMobileChrome();
            };
            if (typeof mobileQuery.addEventListener === 'function') {
                mobileQuery.addEventListener('change', onMobileChange);
            } else if (typeof mobileQuery.addListener === 'function') {
                mobileQuery.addListener(onMobileChange);
            }
        }
        // Resize fires continuously while a desktop window is dragged. Coalescing to
        // one frame keeps that from running the mobile-chrome sync (which reads
        // layout) dozens of times per second.
        window.addEventListener('resize', () => {
            if (this._resizeRaf) return;
            this._resizeRaf = requestAnimationFrame(() => {
                this._resizeRaf = 0;
                if (this.mobileRotationHeld?.()) return;
                if (!this.isMobileLayout()) {
                    this.closeMobileSidebar();
                }
                this.syncMobileChrome();
                this.repinMessagesAfterViewportChange();
                this.applyVoiceTileTints?.();
                this.applyVoiceWaveShape?.();
            });
        }, { passive: true });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.isMobileLayout() && document.body?.classList.contains('mobile-sidebar-open')) {
                this.closeMobileSidebar();
            }
        });
        // Колесо мыши в WebKit — плавно, трекпад не трогаем (smooth_scroll.js).
        this.setupSmoothWheel?.();
        // Фото из ленты на весь экран по тапу и альбомный поворот только для медиа.
        this.setupMediaViewer?.();
        this.setupMediaPlayer?.();
    }
});
