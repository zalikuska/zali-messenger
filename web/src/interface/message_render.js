// --- ZaliInterface: Отрисовка тела сообщения, реакции, статусы. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    sanitizeDecryptionErrorText(text) {
        const value = String(text || '').trim();
        if (!value) return '';
        if (/^(?:🚨\s*)?\[Ошибка расшифрования:[^\]]*\]$/.test(value)) {
            return '';
        }
        return text;
    }

    // Текст записи истории поверх того, что уже лежит на устройстве.
    //
    // Заглушка «не расшифровалось» (🔒/🔑/⚠️, формулировка Windows) не затирает читаемый
    // текст. Иначе сообщение «пропадало»: оболочка после перезапуска без своего кэша
    // расшифровки, ключа на устройстве на этот момент нет (ещё не пришёл, или потерян) —
    // и прочитанное раньше превращалось в серую плашку, а при сохранении кэша терялось
    // навсегда. Раньше отбрасывалась только старая форма «[Ошибка расшифрования: …]».
    mergeHistoryText(incoming, prev) {
        const next = this.sanitizeDecryptionErrorText(incoming);
        const prevText = String(prev || '');
        if (!String(next || '').trim()) return prevText;
        if (prevText.trim()
            && this.detectSystemNotice(next) === 'decrypt-error'
            && this.detectSystemNotice(prevText) !== 'decrypt-error') return prevText;
        return next;
    }

    // Recognizes the fixed-format strings the app itself generates for a message
    // body — a ZaliCoin transfer notice (submitCoinTransfer) or a native-layer
    // decryption/download placeholder (WebView.swift / native.rs) — so they can be
    // rendered as a distinct system pill instead of a normal chat bubble. This is a
    // *display-only* affordance, not an authenticity guarantee: it matches on exact
    // wording, so a peer could type the identical string and see the same styling.
    // Good enough to tell "the app posted this" apart from an ordinary message at a
    // glance, not to prove provenance.
    detectSystemNotice(text) {
        const value = String(text || '').trim();
        if (!value) return null;
        // Accepts both the current "💰 <name> перевёл(а) N ZaliCoin" wording and the
        // older nameless one (submitCoinTransfer used to omit the sender), so a
        // transfer notice sent before that changed still renders as a pill instead
        // of reverting to a plain bubble.
        if (/^💰\s*(?:\S+\s+)?[Пп]еревёл\(а\)\s+\d+(?:[.,]\d+)?\s+ZaliCoin$/.test(value)) return 'transfer';
        if (
            /^🔒\s*Сообщение зашифровано другим ключом$/.test(value) ||
            /^🔑\s*Получение ключа…?$/.test(value) ||
            /^📦\s*Файл сообщения превышает допустимый размер$/.test(value) ||
            /^⚠️\s*Не удалось загрузить сообщение$/.test(value) ||
            // The Windows/Rust shell writes its own wording (native/messages.rs's
            // undecryptable_placeholder) and carries no emoji marker. It was missing
            // from this list entirely, so on Windows a message that would not decrypt
            // rendered as an ordinary chat bubble and — far worse — never reached
            // queueDecryptFailureReport, which is what asks the holders to republish.
            // The one mechanism that repairs an unreadable conversation was therefore
            // unreachable on that platform, exactly as it was on Android before the
            // key_republish_request routing was split out.
            /^Не удалось расшифровать сообщение:/.test(value) ||
            /^(?:🚨\s*)?\[Ошибка расшифрования:[^\]]*\]$/.test(value)
        ) return 'decrypt-error';
        return null;
    }

    // Maps a decrypt-error placeholder to a short, stable slug for
    // reportDecryptFailure()'s `reason` field — grouping reports by cause
    // instead of leaving the server to parse (and re-translate) free text.
    decryptFailureReasonSlug(text) {
        const value = String(text || '');
        if (/зашифровано другим ключом/.test(value)) return 'wrong-key';
        if (/Получение ключа/.test(value)) return 'awaiting-key';
        if (/превышает допустимый размер/.test(value)) return 'oversized';
        if (/Не удалось загрузить/.test(value)) return 'download-failed';
        // Windows shell wording; the cause is the same as 'wrong-key' — no key this
        // device holds opened the archive.
        if (/Не удалось расшифровать сообщение/.test(value)) return 'wrong-key';
        if (/Ошибка расшифрования/.test(value)) return 'legacy-decrypt-error';
        return 'unknown';
    }

    // Phones home with everything locally available that could explain a
    // decryption failure — added while chasing "переписки пропадают, растёт
    // число ошибок расшифровки" (2026-07-31). Deliberately best-effort: never
    // throws, never blocks rendering, and is skipped entirely while logged
    // out (the server can't attribute an unauthenticated report to anyone).
    // Only a SHA-256 fingerprint of any key is ever sent — see
    // conversationKeyId() — never the key itself.
    // Render-loop entry point for a decryption failure.
    //
    // _renderMessagesNow() hits one of these per undecryptable message, so a
    // screenful of unreadable history used to fire, from inside the render
    // frame, one POST per message (plus, back then, a registry lookup each) and
    // a DOM read of the log panel for each. The reports are worth keeping; doing
    // them during the frame is not — so they are deferred out of it and batched.
    queueDecryptFailureReport(details = {}) {
        // Сюда приходит каждая перерисовка заглушки — в журнал только впервые за сеанс
        // на сообщение: в сводку `keys.placeholder_<причина>`, строкой — раз в минуту
        // на разговор (какой разговор и почему не читается).
        const seenId = String(details.messageId || details.clientId || '');
        const seen = this._decryptFailureSeen || (this._decryptFailureSeen = new Set());
        if (seenId && !seen.has(seenId)) {
            if (seen.size > 5000) seen.clear();
            seen.add(seenId);
            const reason = this.decryptFailureReasonSlug(details.placeholderText || '');
            this.countStat?.(`keys.placeholder_${reason}`);
            const peer = details.sender === this.myName() ? details.receiver : details.sender;
            const where = details.channelId ? `server=${details.serverId || ''} channel=${details.channelId}` : `peer=${peer || ''}`;
            const skipped = this.logEvery?.(`decrypt-placeholder:${where}`, 60000);
            if (skipped !== null && skipped !== undefined) {
                this.trace(`decrypt placeholder failed reason=${reason} ${where} msg=${seenId}${skipped ? ` (+${skipped} в этом разговоре за минуту)` : ''}`);
            }
        }
        if (!this._decryptFailureQueue) this._decryptFailureQueue = [];
        // Bounded: a very long unreadable history should cost a fixed amount of
        // telemetry, not one request per row.
        if (this._decryptFailureQueue.length >= 50) return;
        this._decryptFailureQueue.push(details);
        if (this._decryptFailureFlushTimer) return;
        this._decryptFailureFlushTimer = setTimeout(() => {
            this._decryptFailureFlushTimer = 0;
            void this.flushDecryptFailureReports();
        }, 300);
    }

    async flushDecryptFailureReports() {
        const batch = this._decryptFailureQueue || [];
        this._decryptFailureQueue = [];
        if (!batch.length) return;
        for (const details of batch) {
            await this.reportDecryptFailure(details);
        }
    }

    async reportDecryptFailure(details = {}) {
        if (!this.S.session?.token) return;
        const key = [
            details.messageId || details.clientId || '',
            details.sender || '',
            details.receiver || '',
            details.serverId || '',
            details.channelId || '',
        ].join('|');
        if (!this._reportedDecryptFailures) this._reportedDecryptFailures = new Set();
        // The report is sent once per message, but asking the holders to republish is
        // NOT: the request is a live push (server/src/conversation_keys.rs), so one
        // sent while the peer was offline is simply lost. With the ask hanging off
        // the first report only, a message stuck on «🔑 Получение ключа…» was never
        // asked about again until the app was restarted. The ask has its own
        // per-scope backoff (requestKeyRepublishForDecryptFailure), so it is safe to
        // repeat on every failed render.
        const askHolders = () => {
            const askScope = details.scope || this.conversationScopeKey(
                details.sender === this.myName() ? details.receiver : details.sender,
                details.serverId,
                details.channelId,
            );
            if (!askScope) return;
            // Личная переписка: ключи не у собеседника, их надо довывести (dm_keys.js).
            if (this.isDmScope(askScope)) {
                this.repairDmKeysForDecryptFailure(askScope)
                    .catch(err => this.trace(`repairDmKeysForDecryptFailure failed error=${err?.message || err}`));
                return;
            }
            this.requestKeyRepublishForDecryptFailure(askScope)
                .catch(err => this.trace(`requestKeyRepublishForDecryptFailure failed error=${err?.message || err}`));
        };
        if (key && this._reportedDecryptFailures.has(key)) {
            askHolders();
            return;
        }
        if (key) {
            this._reportedDecryptFailures.add(key);
            // Bounded so a long-lived tab doesn't grow this forever.
            if (this._reportedDecryptFailures.size > 500) {
                this._reportedDecryptFailures.delete(this._reportedDecryptFailures.values().next().value);
            }
        }
        try {
            const scope = details.scope || this.conversationScopeKey(
                details.sender === this.myName() ? details.receiver : details.sender,
                details.serverId,
                details.channelId,
            );
            const localKey = scope ? this.getStoredConversationKey(scope) : '';
            const localKeyId = localKey ? await this.conversationKeyId(localKey) : '';
            this.flushLogEntries();
            const logBody = document.getElementById('logBody');
            const recentLog = logBody
                ? Array.from(logBody.children).slice(-30).map(el => String(el.textContent || '').slice(0, 300))
                : [];
            const payload = {
                reason: details.reason || this.decryptFailureReasonSlug(details.placeholderText || ''),
                placeholderText: String(details.placeholderText || '').slice(0, 200),
                clientError: String(details.clientError || '').slice(0, 500),
                messageId: details.messageId || '',
                clientId: details.clientId || '',
                sender: details.sender || '',
                receiver: details.receiver || '',
                serverId: details.serverId || '',
                channelId: details.channelId || '',
                scope,
                messageTimestamp: details.messageTimestamp || '',
                hasLocalKey: !!localKey,
                localKeyId,
                // Реестра канонических ключей у клиента больше нет; поля остаются
                // пустыми ради формы отчёта, которую читает сервер.
                canonicalKeyId: '',
                keyMatches: null,
                deviceId: this.currentDeviceId(),
                platform: this.hasNativeBridge() ? 'native' : 'browser',
                userAgent: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
                recentLog,
                reportedAt: new Date().toISOString(),
            };
            await this.apiFetch(this.apiRoutes.diagnostics.decryptFailure, {
                method: 'POST',
                body: JSON.stringify(payload),
            });
            // Telemetry alone changed nothing for the user: this reported that a
            // message was unreadable and then stopped, while the one mechanism that
            // could fix it — asking the holders to republish — was only ever
            // triggered when a scope had NO key at all. A message that fails to
            // decrypt while we do hold a key for the scope is the exact signal that
            // we are missing some OTHER key of that scope, so ask.
            // Explicitly caught: every helper it calls swallows its own errors today,
            // but this is fire-and-forget from a render path — one future throw in
            // that chain would surface as an unhandled rejection instead of a trace.
            askHolders();
        } catch (e) {
            this.trace(`reportDecryptFailure failed error=${e?.message || e}`);
            // A telemetry timeout must not also cancel the recovery it was meant to
            // accompany (the cooldown absorbs a second call if the first one ran).
            askHolders();
        }
    }

    // Rate-limited per scope: a screenful of undecryptable history would otherwise
    // fire one request per message, and every request fans out to every device of
    // every participant.
    //
    // Backs off 1 → 2 → 5 → 10 min per scope while the messages stay unreadable
    // (the count resets when a sync imports new key material), and schedules a
    // re-check so a chat left open on the placeholder asks again by itself.
    async requestKeyRepublishForDecryptFailure(scope, { cooldownMs = null } = {}) {
        const scoped = this.canonicalConversationScope(String(scope || '').trim());
        if (!scoped) return false;
        if (!this._republishAskedAt) this._republishAskedAt = new Map();
        if (!this._republishAskCount) this._republishAskCount = new Map();
        const ladder = [60000, 120000, 300000, 600000];
        const asked = Number(this._republishAskCount.get(scoped) || 0);
        const wait = cooldownMs ?? ladder[Math.min(asked, ladder.length - 1)];
        const last = Number(this._republishAskedAt.get(scoped) || 0);
        if (last && Date.now() - last < wait) return false;
        this._republishAskedAt.set(scoped, Date.now());
        this._republishAskCount.set(scoped, asked + 1);
        this.scheduleKeyRepublishRetry(scoped, ladder[Math.min(asked + 1, ladder.length - 1)]);
        const ok = await this.requestKeyRepublish(scoped, { reason: 'decrypt_failure' });
        if (ok) {
            // The answer arrives as envelopes; pick them up without waiting for the
            // next scheduled sync, then re-render so the message stops being a
            // placeholder.
            await this.syncIncomingKeyEnvelopes({ reason: 'decrypt_failure', triggerRefresh: true, force: true });
        }
        return ok;
    }

    // Nothing re-renders an idle chat, so without this the placeholder would sit
    // there until the user touched something. When the timer fires and the chat is
    // still the one that is unreadable, refreshAfterKey() pulls envelopes and, if
    // placeholders remain, reloads history — which fails to decrypt again and
    // re-enters the backoff above, now past its cooldown. One timer per scope; a
    // hidden window skips it (the next visible render asks instead).
    scheduleKeyRepublishRetry(scoped, delayMs) {
        if (!this._republishRetryTimers) this._republishRetryTimers = new Map();
        if (this._republishRetryTimers.has(scoped)) return;
        const timer = setTimeout(() => {
            this._republishRetryTimers.delete(scoped);
            if (!this.S.session?.token) return;
            if (typeof document !== 'undefined' && document.hidden) return;
            const current = this.S.navMode === 'servers'
                ? this.conversationScopeKey(null, this.S.activeServer, this.S.activeChannel)
                : this.conversationScopeKey(this.S.current, null, null);
            if (!current || this.canonicalConversationScope(String(current).trim()) !== scoped) return;
            this.trace(`keyRepublishRetry scope=${scoped}`);
            void this.refreshAfterKey();
        }, delayMs + 2000);
        timer?.unref?.();
        this._republishRetryTimers.set(scoped, timer);
    }

    hydrateGifMedia(root = document) {
        // Animated stickers need the same treatment as GIF-like videos — they can
        // only be booted once their node is in the document — so they piggyback on
        // the single post-render hook every message list already calls.
        window.ZaliTgs?.hydrate(root);
        // Строки ленты кешируются целиком — звёздочка «в избранное» на GIF из KLIPY
        // могла остаться с прошлым состоянием (gif_picker.js).
        this.syncGifFavStars?.(root);

        const videos = root.querySelectorAll?.('video.media-gif-like[data-gif-like="1"]') || [];
        videos.forEach(video => {
            if (!(video instanceof HTMLMediaElement)) return;
            if (video.dataset.gifBound === '1') return;

            video.dataset.gifBound = '1';
            video.loop = true;
            video.muted = true;
            video.playsInline = true;
            video.preload = 'auto';
            video.style.backgroundColor = 'transparent';
            video.style.objectFit = 'contain';
            video.style.width = '100%';
            video.style.height = '100%';
            video.style.removeProperty('aspect-ratio');

            const shell = video.closest('.discord-media-shell');
            const src = video.currentSrc || video.src || video.getAttribute('src') || '';
            const cacheSize = (width, height) => {
                if (!src || !width || !height) return;
                this.rememberMediaSize(src, width, height);
                // Первый показ файла: размер узнали только сейчас — ставим форму в уже
                // нарисованный ролик, чтобы следующие перерисовки не двигали строку.
                if (!video.dataset.knownSize) {
                    video.dataset.knownSize = '1';
                    video.setAttribute('data-known-size', '1');
                    video.style.cssText += this.gifVideoCss(Math.round(width), Math.round(height));
                }
            };

            const ensurePlaying = () => {
                if (video.dataset.userPaused === '1' || video.dataset.offscreen === '1') return;
                if (video.paused) {
                    video.play?.().catch(() => {});
                }
            };

            const syncFromMetadata = () => {
                const width = Number(video.videoWidth || 0);
                const height = Number(video.videoHeight || 0);
                cacheSize(width, height);
                ensurePlaying();
            };

            video.addEventListener('loadedmetadata', syncFromMetadata, { once: true });
            video.addEventListener('loadeddata', syncFromMetadata, { once: true });

            if (window.IntersectionObserver) {
                const observer = new IntersectionObserver((entries) => {
                    const entry = entries[0];
                    if (!entry) return;
                    video.dataset.offscreen = entry.isIntersecting ? '0' : '1';
                    if (video.dataset.userPaused === '1') return;
                    if (entry.isIntersecting) {
                        ensurePlaying();
                        return;
                    }
                    // Symmetric pause. Without it this observer could only ever
                    // start playback, so a looping clip scrolled out of the
                    // window kept decoding frames for the rest of the session —
                    // in a media-heavy chat, several of them at once. Animated
                    // stickers already do exactly this (modules/tgs.js); a
                    // paused element keeps its current frame, so nothing about
                    // the picture changes, only the work behind it.
                    // Звать и на ещё не начавшемся: наблюдатель срабатывает раньше, чем ролик загрузится, и
                    // без этого autoplay запускал его за экраном навсегда — пять гифок в спрятанном чате
                    // держали ~50% ядра и декодер в простое (V2036, 2026-12-22). pause() снимает и autoplay.
                    video.pause?.();
                    // Запас — только по вертикали: чат, стоящий за правым краем телефона, — не «рядом».
                }, { root: null, threshold: 0.15, rootMargin: '160px 0px' });
                observer.observe(video);
                video.dataset.gifObserver = '1';
                return;
            }

            ensurePlaying();
        });

        // Обычные видео (не GIF-ролики): запоминаем настоящий размер и ставим рамке её
        // пропорцию — без этого рамка всегда 16:9, а вертикальное видео шло с полями.
        const plainVideos = root.querySelectorAll?.('video.media-video[data-gif-like="0"]:not([data-size-bound="1"])') || [];
        plainVideos.forEach(video => {
            if (!(video instanceof HTMLMediaElement)) return;
            video.dataset.sizeBound = '1';
            const shell = video.closest('.discord-media-shell');
            const src = video.currentSrc || video.src || video.getAttribute('src') || '';
            const sync = () => {
                const width = Number(video.videoWidth || 0);
                const height = Number(video.videoHeight || 0);
                if (!src || !width || !height) return;
                this.rememberMediaSize(src, width, height);
                if (shell) shell.style.cssText = this.videoShellCss(Math.round(width), Math.round(height));
            };
            if (video.readyState >= 1) sync();
            else video.addEventListener('loadedmetadata', sync, { once: true });
        });

        // Covers every message-attachment image (not just gif-like ones): the shell's
        // box-shaping aspect-ratio is set from mediaSizeCache at render time, but on
        // first render nothing is cached yet, so it falls back to a hardcoded 16:9 box.
        // If the real photo isn't 16:9, its actual (height:auto) box disagrees with that
        // fallback and the shell's `overflow:hidden` crops it. Once the image decodes we
        // know its true size — cache it AND correct the already-rendered shell in place
        // so the crop clears immediately instead of waiting for an unrelated re-render.
        const images = root.querySelectorAll?.('img.media-img:not([data-size-bound="1"])') || [];
        images.forEach(img => {
            if (!(img instanceof HTMLImageElement)) return;
            img.dataset.sizeBound = '1';
            const shell = img.closest('.discord-media-shell');
            const src = img.currentSrc || img.src || img.getAttribute('src') || '';
            const syncFromImage = () => {
                const width = Number(img.naturalWidth || 0);
                const height = Number(img.naturalHeight || 0);
                if (!src || !width || !height) return;
                this.rememberMediaSize(src, width, height);
                const tile = img.closest('.media-album-tile');
                if (tile) tile.style.setProperty('--r', String(Math.min(Math.max(width / height, 0.4), 3)));
                if (shell && !img.classList.contains('media-gif-like')) {
                    shell.style.aspectRatio = `${width} / ${height}`;
                    shell.style.width = `${width}px`;
                    shell.style.maxWidth = '100%';
                }
            };
            if (img.complete) {
                syncFromImage();
            } else {
                img.addEventListener('load', syncFromImage, { once: true });
            }
        });
    }

    renderUrlPreview(url) {
        if (!url) return '';
        let path = '';
        try {
            path = new URL(url).pathname.toLowerCase();
        } catch (e) {
            path = url.toLowerCase();
        }

        if (this.isTenorUrl(url)) {
            // Звёздочка «в избранное» (gifAddFavStar, gif_picker.js) — на любой GIF по ссылке.
            if (this.isDirectMediaUrl(url)) {
                const media = this.renderAttachmentPreview({
                    name: 'Tenor',
                    mimeType: path.endsWith('.mp4') ? 'video/mp4' : path.endsWith('.webm') ? 'video/webm' : 'image/gif',
                    kind: path.endsWith('.mp4') || path.endsWith('.webm') ? 'video' : 'gif',
                    dataUrl: url
                }, false, { gifLike: true, trustedRemote: true });
                return this.gifAddFavStar?.(media, url) ?? media;
            }

            const cached = this.tenorCache.get(this.tenorCacheKey(url));
            if (cached?.mediaUrl) {
                const mimeType = cached.mimeType || (path.endsWith('.mp4') ? 'video/mp4' : 'image/gif');
                const kind = cached.kind || (mimeType.startsWith('video/') ? 'video' : 'gif');
                const media = this.renderAttachmentPreview({
                    name: 'Tenor',
                    mimeType,
                    kind,
                    dataUrl: cached.mediaUrl
                }, false, { gifLike: true, trustedRemote: true });
                // В избранное уходит разрешённый файл, а не страница Tenor: так его
                // можно отправить и нарисовать без повторного разрешения ссылки.
                return this.gifAddFavStar?.(media, cached.mediaUrl) ?? media;
            }

            this.requestTenorResolution(url);
            return `<div class="media media-tenor media-tenor-pending">
                <div class="tenor-badge">Tenor GIF</div>
                <div class="tenor-hint">Загружаем анимацию...</div>
            </div>`;
        }

        // Ссылка на страницу GIF в KLIPY (klipy.com/gifs/<слаг>) — разрешается в файл
        // через API (gif_picker.js, resolveKlipyPage); пока не разрешилась — просто ссылка.
        if (this.klipyPageSlug?.(url)) {
            const file = this.resolveKlipyPage(url);
            return file ? this.renderUrlPreview(file) : '';
        }

        // GIF из выбора в поле ввода (gif_picker.js) — без рамки, как GIF из Tenor.
        if (this.isKlipyUrl?.(url) && this.isDirectMediaUrl(url)) {
            const video = path.endsWith('.mp4') || path.endsWith('.webm');
            const media = this.renderAttachmentPreview({
                name: 'GIF',
                mimeType: video ? (path.endsWith('.mp4') ? 'video/mp4' : 'video/webm') : (path.endsWith('.webp') ? 'image/webp' : 'image/gif'),
                kind: video ? 'video' : 'gif',
                dataUrl: url
            }, false, { gifLike: true, trustedRemote: true });
            // Звёздочка «в избранное» — внутрь рамки GIF, последним ребёнком. Состояние
            // после перерисовки из кеша строк поправляет syncGifFavStars (hydrateGifMedia).
            return this.gifAddFavStar?.(media, url) ?? media;
        }

        if (this.isDirectMediaUrl(url)) {
            const media = this.renderAttachmentPreview({
                name: url.split('/').pop() || 'media',
                mimeType: path.endsWith('.mp4') ? 'video/mp4' : path.endsWith('.webm') ? 'video/webm' : path.endsWith('.gif') ? 'image/gif' : 'image/*',
                kind: path.endsWith('.mp4') || path.endsWith('.webm') ? 'video' : 'image',
                dataUrl: url
            }, false, { trustedRemote: true });
            // Прямой .gif с любого https-хоста тоже можно отметить (gifFavoritable);
            // для png/jpg/mp4 звёздочка не добавляется.
            return this.gifAddFavStar?.(media, url) ?? media;
        }

        return '';
    }

    // Ник над пузырём. Логин всегда есть в msg.sender; отображаемое имя
    // подставляется, только если профиль уже открывали или сохраняли на этом
    // устройстве — отдельный запрос на каждое сообщение в ленте не делается.
    messageSenderLabel(username) {
        const name = String(username || '').trim();
        if (!name) return '';
        // Автор поста — сам канал: служебную подпись «@channel» человеку не показываем (spaces.js).
        if (name === ZaliInterface.SPACE_ANON_SENDER) {
            const server = this.currentServer?.();
            return (server?.space?.kind === 'channel' && String(server.name || '').trim()) || 'Канал';
        }
        const mapped = this._senderDisplayNames?.get(name.toLowerCase());
        return this.localNickname(name) || mapped || name;
    }

    rememberSenderDisplayName(username, displayName) {
        const name = String(username || '').trim();
        if (!name) return false;
        this._senderDisplayNames = this._senderDisplayNames || new Map();
        const key = name.toLowerCase();
        const label = String(displayName || '').trim();
        const next = label && label !== name ? label : '';
        const prev = this._senderDisplayNames.get(key) || '';
        if (next) this._senderDisplayNames.set(key, next);
        else this._senderDisplayNames.delete(key);
        return prev !== next;
    }

    shouldShowMessageSender(msg, { isOut = false, isCall = false, isNotice = false, groupPos = 'single', isServers = false } = {}) {
        if (isCall) return false;
        const sender = String(msg?.sender || '').trim();
        if (!sender) return false;
        if (isNotice) return true;
        if (groupPos !== 'single' && groupPos !== 'start') return false;
        if (isOut && !isServers) return false;
        return true;
    }

    /** Аватарка слева от сообщения; в постах канала — аватарка канала, а не автора (spaces.js). */
    messageAvatarBlock(msg) {
        const anon = this.messageSpaceChannel?.(msg);
        if (anon) return `<div class="msg-ava" data-space-profile="${this.esc(anon.id)}" role="button">${this.renderServerAvatarHTML(anon, 'avatar-img')}</div>`;
        return `<div class="msg-ava"${this.profileOpenAttrs(msg.sender)}>${this.renderAvatarHTML(msg.sender, 'avatar-img', msg.sender)}</div>`;
    }

    renderMessageSenderLabel(msg) {
        const sender = String(msg?.sender || '').trim();
        if (!sender) return '';
        const anon = this.messageSpaceChannel?.(msg);
        if (anon) return `<button type="button" class="msg-sender" data-space-profile="${this.esc(anon.id)}">${this.esc(anon.name || 'Канал')}</button>`;
        const label = this.messageSenderLabel(sender);
        const title = label === sender ? `Профиль: ${sender}` : `${label} (@${sender})`;
        return `<button type="button" class="msg-sender" data-profile-open="${this.esc(sender)}" title="${this.esc(title)}">${this.esc(label)}${this.badgeHTML('user', sender)}</button>`;
    }

    renderMessageBody(msg) {
        if (msg?.kind === 'call') {
            return this.renderCallMessage(msg);
        }
        const attachments = this.normalizeAttachments(msg.attachments);
        const urls = this.extractUrls(msg.text);
        const isOnlyUrl = (msg.text || '').trim() && urls.length === 1 && (msg.text || '').trim() === urls[0];
        const previewBlocks = urls.map(url => this.renderUrlPreview(url)).filter(Boolean);
        const bodyParts = [];

        // Always first in the bubble — the quote is context for everything below it.
        const quoteBlock = this.renderReplyQuote(msg);
        if (quoteBlock) bodyParts.push(quoteBlock);

        if (!isOnlyUrl || previewBlocks.length === 0 || (msg.text || '').trim() !== urls[0]) {
            if (msg.text) {
                bodyParts.push(`<div class="msg-text">${this.renderMessageText(msg.text, msg)}</div>`);
            }
        }

        if (attachments.length) {
            bodyParts.push(`<div class="msg-attachments">${this.renderAttachmentsMarkup(attachments)}</div>`);
        }

        if (previewBlocks.length) {
            bodyParts.push(`<div class="msg-attachments msg-link-previews">${previewBlocks.join('')}</div>`);
        }

        return bodyParts.join('');
    }

    renderCallMessage(msg) {
        const call = msg?.call || {};
        const direction = String(call.direction || '').trim() || (this.isOutgoingMessage(msg) ? 'outgoing' : 'incoming');
        const outcome = String(call.outcome || '').trim() || 'completed';
        const peer = String(call.peer || msg.receiver || msg.sender || '').trim();
        const startedAt = call.connectedAt || call.startedAt || msg.timestamp;
        const endedAt = call.endedAt || msg.timestamp;
        const durationMs = Number(call.durationMs || 0) || 0;
        const whenLabel = this.fmtDate(startedAt);
        const timeLabel = this.fmtTime(startedAt || endedAt);
        const durationLabel = this.formatDuration(durationMs);
        const title = outcome === 'missed'
            ? (direction === 'outgoing' ? 'Без ответа' : 'Пропущенный звонок')
            : outcome === 'rejected'
                ? 'Звонок отклонён'
                : outcome === 'cancelled'
                    ? 'Звонок отменён'
                    // The client gave up on a call it could no longer recover — see
                    // concludeDeadVoiceCallIfNeeded. Without this it read as an
                    // ordinary completed call, which is the one thing it was not.
                    : outcome === 'failed'
                        ? 'Звонок прерван'
                        : 'Звонок';
        // Карточка — одна строка; подробности всплывают при наведении на её части
        // (data-tip, см. .call-card в style.css): иконка — кто и куда, заголовок —
        // когда, длительность — что за цифра. aria-label несёт всё сразу.
        const whoTip = direction === 'outgoing'
            ? `Исходящий · ${peer || 'контакту'}`
            : `Входящий · от ${peer || 'контакта'}`;
        const whenTip = whenLabel ? `${whenLabel}, ${timeLabel}` : timeLabel;
        const failed = outcome !== 'completed';
        const showDuration = !failed && durationMs > 0;
        const label = [title, whoTip, whenTip, showDuration ? `длительность ${durationLabel}` : '']
            .filter(Boolean).join(', ');
        return `<div class="call-card ${this.esc(outcome)} ${this.esc(direction)}${failed ? ' is-failed' : ''}" role="group" aria-label="${this.esc(label)}">`
            + `<span class="call-card-icon" data-tip="${this.esc(whoTip)}">${this.voiceIcon(failed ? 'phone-down' : 'phone')}</span>`
            + `<span class="call-card-title" data-tip="${this.esc(whenTip)}">${this.esc(title)}</span>`
            + (showDuration ? `<span class="call-card-dur" data-tip="Длительность разговора">${this.esc(durationLabel)}</span>` : '')
            + '</div>';
    }

    messageHasMedia(msg) {
        const attachments = this.normalizeAttachments(msg.attachments);
        if (attachments.some(att => att.kind === 'image' || att.kind === 'video' || att.kind === 'gif' || att.kind === 'sticker' || (att.mimeType || '').startsWith('image/') || (att.mimeType || '').startsWith('video/'))) {
            return true;
        }
        const urls = this.extractUrls(msg.text);
        return urls.some(url => this.isTenorUrl(url) || this.isDirectMediaUrl(url) || !!this.klipyPageSlug?.(url));
    }

    messageIsGifOnly(msg) {
        const text = (msg.text || '').trim();

        // Любое вложение — фото, видео, аудио, файл без предпросмотра — стоит само по
        // себе, плиткой без пузыря (`media-only`), как фото. Раньше так шли только
        // картинки, а видео и файлы оставались в пузыре-карточке: серой, если в
        // сообщении есть медиа, или цвета обычного пузыря у одних файлов — с подписью
        // над вложением вместо под ним (см. messageIsImageCaption).
        const attachments = this.normalizeAttachments(msg.attachments);
        if (attachments.length > 0) return !text;

        // Сообщение — одна ссылка на GIF (Tenor, KLIPY из выбора GIF, прямой .gif).
        // Раньше сюда не доходили: проверка `if (text)` выше отсекала любой текст,
        // и GIF-ссылка рисовалась в рамке пузыря.
        const urls = this.extractUrls(msg.text);
        if (urls.length !== 1 || text !== urls[0]) return false;

        const url = urls[0];
        // Страница KLIPY — GIF-сообщение только после разрешения, до тех пор обычный пузырь.
        if (this.klipyPageSlug?.(url)) return !!this._klipyPages?.get(this.klipyPageSlug(url));
        if (!this.isTenorUrl(url) && !this.isDirectMediaUrl(url)) return false;
        const path = (() => {
            try { return new URL(url).pathname.toLowerCase(); }
            catch (e) { return url.toLowerCase(); }
        })();
        return path.endsWith('.gif') || this.isTenorUrl(url) || !!this.isKlipyUrl?.(url);
    }

    // Вложения с подписью: плитки вложений сверху, подпись — отдельный пузырь под
    // ними той же ширины (тот же тест, что messageIsGifOnly(), но с текстом).
    messageIsImageCaption(msg) {
        const text = (msg.text || '').trim();
        if (!text) return false;
        return this.normalizeAttachments(msg.attachments).length > 0;
    }

    messageSummary(msg) {
        if (msg?.kind === 'call') {
            const call = msg.call || {};
            const direction = String(call.direction || '').trim();
            const outcome = String(call.outcome || '').trim();
            const peer = String(call.peer || msg.receiver || msg.sender || '').trim();
            const duration = this.formatDuration(call.durationMs || 0);
            if (outcome === 'missed') return `Пропущенный звонок${peer ? ` · ${peer}` : ''}`;
            if (outcome === 'rejected') return `Отклонённый звонок${peer ? ` · ${peer}` : ''}`;
            if (outcome === 'cancelled') return `Отменённый звонок${peer ? ` · ${peer}` : ''}`;
            return `Звонок${peer ? ` · ${peer}` : ''}${duration ? ` · ${duration}` : ''}`;
        }
        // Без этого превью показывало бы служебную строку с id операции.
        const coinSummary = this.coinCardSummary(msg?.text);
        if (coinSummary) return coinSummary;
        const attachments = this.normalizeAttachments(msg.attachments);
        if (attachments.length) {
            const first = attachments[0];
            if (first.kind === 'sticker') return 'Стикер';
            if (first.kind === 'video' || first.mimeType.startsWith('video/')) return 'Видео';
            if (first.kind === 'gif' || first.mimeType === 'image/gif') return 'GIF';
            if (first.mimeType.startsWith('image/')) return 'Фото';
            if (first.kind === 'audio' || first.mimeType.startsWith('audio/')) return 'Аудио';
            return 'Файл';
        }

        const urls = this.extractUrls(msg.text);
        if (urls.some(url => this.isTenorUrl(url))) {
            return 'Tenor GIF';
        }
        if (urls.length === 1 && (msg.text || '').trim() === urls[0] && this.isKlipyUrl?.(urls[0])) {
            return 'GIF';
        }

        const text = (msg.text || '').trim();
        if (!text) return 'Сообщение';
        return text.length > 32 ? `${text.slice(0, 32)}…` : text;
    }

    messageRenderKey(msg) {
        if (!msg || typeof msg !== 'object') return '';
        if (msg.clientId) return `cid:${msg.clientId}`;
        if (msg.id) return `id:${msg.id}`;
        const attachments = this.normalizeAttachments(msg.attachments);
        const attachmentKey = attachments
            .map(att => `${att.name}:${att.kind}:${att.size}:${att.mimeType}`)
            .join('|');
        const call = msg.kind === 'call' ? msg.call || {} : {};
        return [
            msg.kind || '',
            msg.sender || '',
            msg.receiver || '',
            msg.timestamp || '',
            msg.text || '',
            call.roomId || '',
            call.direction || '',
            call.outcome || '',
            call.peer || '',
            call.durationMs || '',
            attachmentKey,
        ].join('::');
    }

    normalizeReactions(reactions) {
        if (!reactions) return [];
        const list = Array.isArray(reactions)
            ? reactions
            : Object.entries(reactions).map(([emoji, count]) => ({ emoji, count }));
        return list
            .map(item => ({
                emoji: String(item?.emoji || '').trim(),
                count: Number(item?.count || 0) || 0,
            }))
            .filter(item => item.emoji && item.count > 0)
            .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
    }

    // A user can react to a message with several distinct emoji at once
    // (Discord-style) — myReactions is a set, not a single slot.
    normalizeMyReactions(value) {
        const list = Array.isArray(value) ? value : (value ? [value] : []);
        return Array.from(new Set(list.map(v => String(v || '').trim()).filter(Boolean)));
    }

    findMessageById(messageId) {
        const id = String(messageId || '').trim();
        if (!id) return null;
        for (const [peer, msgs] of Object.entries(this.S.chats)) {
            const index = msgs.findIndex(msg => String(msg.id || '').trim() === id || String(msg.clientId || '').trim() === id);
            if (index >= 0) {
                return { peer, msg: msgs[index], index };
            }
        }
        for (const [key, msgs] of Object.entries(this.S.serverChats || {})) {
            const index = msgs.findIndex(msg => String(msg.id || '').trim() === id || String(msg.clientId || '').trim() === id);
            if (index >= 0) {
                return { peer: key, msg: msgs[index], index, serverKey: key };
            }
        }
        return null;
    }

    renderMessageReactions(msg) {
        const messageId = String(msg?.id || '').trim();
        if (!messageId) return '';

        const reactions = this.normalizeReactions(msg.reactions);
        const myReactions = this.normalizeMyReactions(msg.myReactions);
        return reactions.length
            ? `<div class="reaction-row">
                ${reactions.map(reaction => {
                    const mine = myReactions.includes(reaction.emoji) ? ' mine' : '';
                    return `<span class="reaction-chip${mine}" title="${this.esc(reaction.emoji)}" data-message-id="${this.esc(messageId)}" data-message-reaction="${this.esc(reaction.emoji)}">
                        <span class="reaction-emoji">${this.esc(reaction.emoji)}</span>
                        <span class="reaction-count">${reaction.count}</span>
                    </span>`;
                }).join('')}
            </div>`
            : '';
    }

    ensureReactionMenu() {
        let menu = document.getElementById('reactionMenu');
        if (menu) return menu;
        menu = document.createElement('div');
        menu.id = 'reactionMenu';
        menu.className = 'reaction-menu';
        menu.setAttribute('aria-hidden', 'true');
        menu.setAttribute('role', 'group');
        menu.setAttribute('aria-label', 'Действия с сообщением');
        // Два ряда: реакции (эмодзи говорят сами за себя) и действия с текстовой
        // подписью — раньше это были две иконки без слов (↩ и корзина).
        // Иконки — общего набора (uiIcon), а не глифы ↩ ✎ 🗑: последние
        // рисуются шрифтом ОС и выглядели по-разному на macOS, Windows и Android.
        menu.innerHTML = `<div class="reaction-menu-row">${this.reactionOptions.map(emoji => (
            `<button class="reaction-btn" type="button" data-menu-reaction="${this.esc(emoji)}" aria-label="${this.esc(emoji)}"><span class="reaction-btn-emoji">${this.esc(emoji)}</span></button>`
        )).join('')}</div>`
            + `<div class="reaction-menu-actions">`
            + `<button class="reaction-menu-action" type="button" data-menu-reply>${this.uiIcon('reply')}<span>Ответить</span></button>`
            + `<button class="reaction-menu-action" type="button" data-menu-copy hidden>${this.uiIcon('copy')}<span>Копировать</span></button>`
            + `<button class="reaction-menu-action" type="button" data-menu-forward hidden>${this.uiIcon('forward')}<span>Переслать</span></button>`
            + `<button class="reaction-menu-action" type="button" data-menu-edit hidden>${this.uiIcon('pencil')}<span>Изменить</span></button>`
            + `<button class="reaction-menu-action is-danger" type="button" data-menu-delete hidden>${this.uiIcon('trash')}<span>Удалить</span></button>`
            + `<button class="reaction-menu-action" type="button" data-menu-report hidden>${this.uiIcon('flag')}<span>Пожаловаться</span></button>`
            + `</div>`;
        document.body.appendChild(menu);

        menu.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                this.hideReactionMenu({ restoreFocus: true });
                return;
            }
            const items = [...menu.querySelectorAll('button:not([hidden])')];
            if (!items.length) return;
            const idx = items.indexOf(document.activeElement);
            if (e.key === 'Tab') {
                // Меню небольшое: фокус не уходит из него в ленту, пока оно открыто.
                e.preventDefault();
                items[(idx + (e.shiftKey ? items.length - 1 : 1)) % items.length].focus();
                return;
            }
            const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
            if (step && idx >= 0) {
                e.preventDefault();
                items[(idx + step + items.length) % items.length].focus();
            }
        });

        menu.addEventListener('click', (e) => {
            const replyBtn = e.target.closest('[data-menu-reply]');
            if (replyBtn) {
                const messageId = menu.getAttribute('data-message-id');
                this.hideReactionMenu();
                if (messageId) this.startReplyToMessage(messageId);
                return;
            }
            const copyBtn = e.target.closest('[data-menu-copy]');
            if (copyBtn) {
                const messageId = menu.getAttribute('data-message-id');
                this.hideReactionMenu();
                if (messageId) void this.copyMessageText(messageId);
                return;
            }
            const forwardBtn = e.target.closest('[data-menu-forward]');
            if (forwardBtn) {
                const messageId = menu.getAttribute('data-message-id');
                this.hideReactionMenu();
                if (messageId) this.openForwardDialog(messageId);
                return;
            }
            const editBtn = e.target.closest('[data-menu-edit]');
            if (editBtn) {
                const messageId = menu.getAttribute('data-message-id');
                this.hideReactionMenu();
                if (messageId) this.startEditMessage(messageId);
                return;
            }
            const reportBtn = e.target.closest('[data-menu-report]');
            if (reportBtn) {
                const messageId = menu.getAttribute('data-message-id');
                this.hideReactionMenu();
                if (messageId) this.openReportDialog(messageId);
                return;
            }
            const deleteBtn = e.target.closest('[data-menu-delete]');
            if (deleteBtn) {
                const messageId = menu.getAttribute('data-message-id');
                this.hideReactionMenu();
                if (messageId) {
                    void this.deleteMessage(messageId);
                }
                return;
            }
            const btn = e.target.closest('[data-menu-reaction]');
            if (!btn) return;
            const emoji = btn.getAttribute('data-menu-reaction');
            const messageId = menu.getAttribute('data-message-id');
            if (messageId && emoji) {
                this.addReaction(messageId, emoji);
            }
            this.hideReactionMenu();
        });

        return menu;
    }

    showReactionMenu(messageEl, messageId, x, y, { focus = false } = {}) {
        // В режиме жалобы нажатие на сообщение двигает зону (moderation_report.js),
        // а долгое нажатие на телефоне не должно поверх открывать меню.
        if (this._report) return;
        const menu = this.ensureReactionMenu();
        if (!menu || !messageEl) return;
        this._reactionMenuOpener = focus ? document.activeElement : null;
        menu.setAttribute('data-message-id', messageId);
        const found = this.findMessageById(messageId);
        const deleteBtn = menu.querySelector('[data-menu-delete]');
        if (deleteBtn) {
            deleteBtn.hidden = !this.canDeleteMessage(found?.msg);
        }
        const editBtn = menu.querySelector('[data-menu-edit]');
        if (editBtn) {
            editBtn.hidden = !this.canEditMessage(found?.msg);
        }
        const replyBtn = menu.querySelector('[data-menu-reply]');
        if (replyBtn) {
            // A call record is not something you can quote meaningfully, and a
            // message still in the outbox has no id for the quote to point at.
            replyBtn.hidden = !found?.msg || found.msg.kind === 'call';
        }
        const copyBtn = menu.querySelector('[data-menu-copy]');
        if (copyBtn) copyBtn.hidden = !this.messageCopyableText(found?.msg);
        const forwardBtn = menu.querySelector('[data-menu-forward]');
        if (forwardBtn) forwardBtn.hidden = !this.canForwardMessage(found?.msg);
        const reportBtn = menu.querySelector('[data-menu-report]');
        if (reportBtn) {
            // Только чужое и уже записанное сервером: жалоба ссылается на id сообщения.
            reportBtn.hidden = !this.canReportMessage?.(found?.msg);
        }
        menu.classList.add('visible');
        menu.setAttribute('aria-hidden', 'false');
        menu.style.left = '0px';
        menu.style.top = '0px';
        // Размер берём из layout-бокса, а не из getBoundingClientRect():
        // у скрытого состояния меню есть transform: scale(...), и
        // прямоугольник в момент показа возвращает уменьшенную копию —
        // погрешность уходит прямо в расчёт края экрана.
        const menuRect = { width: menu.offsetWidth, height: menu.offsetHeight };
        const anchor = messageEl.querySelector('.bwrap') || messageEl;
        const anchorRect = anchor.getBoundingClientRect();
        const pad = 12;
        const gap = 10;
        const maxLeft = window.innerWidth - menuRect.width - pad;
        const maxTop = zaliUsableViewportHeight() - menuRect.height - pad;
        const preferredLeft = anchorRect.left + (anchorRect.width - menuRect.width) / 2;
        const fallbackLeft = Number.isFinite(x) ? x - menuRect.width / 2 : preferredLeft;
        const left = Math.max(pad, Math.min(Number.isFinite(preferredLeft) ? preferredLeft : fallbackLeft, maxLeft));
        // On mobile the chat app-bar is sticky over the message list, so the
        // menu must never be placed under it — clamp to just below its bottom
        // edge instead of the plain viewport padding.
        const headerBottom = this.isMobileLayout()
            ? (document.querySelector('#viewChat .chat-hdr')?.getBoundingClientRect().bottom || 0) + 8
            : 0;
        const topInset = Math.max(pad, headerBottom);
        const topAbove = anchorRect.top - menuRect.height - gap;
        const topBelow = anchorRect.bottom + gap;
        const preferredTop = topAbove >= topInset ? topAbove : topBelow;
        const fallbackTop = Number.isFinite(y) ? y - menuRect.height - gap : preferredTop;
        const top = Math.max(topInset, Math.min(Number.isFinite(preferredTop) ? preferredTop : fallbackTop, maxTop));
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        // С клавиатуры фокус переходит в меню (на первую реакцию).
        if (focus) menu.querySelector('button:not([hidden])')?.focus();
    }

    hideReactionMenu({ restoreFocus = false } = {}) {
        const menu = document.getElementById('reactionMenu');
        if (!menu) return;
        const opener = this._reactionMenuOpener;
        this._reactionMenuOpener = null;
        const hadFocus = menu.contains(document.activeElement);
        menu.classList.remove('visible');
        menu.setAttribute('aria-hidden', 'true');
        menu.removeAttribute('data-message-id');
        if ((restoreFocus || hadFocus) && opener && document.contains(opener)) {
            try { opener.focus(); } catch (e) { /* элемента уже нет */ }
        }
    }

    markMessageSeen(msg) {
        const key = this.messageRenderKey(msg);
        if (key) this.messageAnimSeen.add(key);
    }

    dmSidebarSignature() {
        const q = String(this.S.searchQ || '').toLowerCase();
        const me = this.myName();
        return (this.S.contacts || [])
            .filter(contact => contact !== me && (!q || String(contact || '').toLowerCase().includes(q)))
            .map((contact, index) => ({
                name: contact,
                lastMessageAt: this.conversationLastMessageAt(contact),
                unread: Number(this.S.unread?.[contact] || 0),
                lastKey: this.messageRenderKey((this.S.chats?.[contact] || []).slice(-1)[0] || {}),
                active: contact === this.S.current ? 1 : 0,
                index,
            }))
            .sort((a, b) => b.lastMessageAt - a.lastMessageAt || this.compareContactNames(a.name, b.name) || a.index - b.index)
            .map(item => `${item.name}:${item.lastMessageAt}:${item.unread}:${item.lastKey}:${item.active}`)
            .join('|');
    }

    messageStableSignature(msg = {}) {
        if (!msg || typeof msg !== 'object') return '';
        const reactions = Array.isArray(msg.reactions) ? msg.reactions.length : 0;
        const attachments = Array.isArray(msg.attachments) ? msg.attachments.length : 0;
        // Байты вложения доезжают асинхронно (IndexedDB, restoreBrowserAttachmentBytes):
        // без этого счётчика сообщение с дозаполненным фото считалось бы неизменившимся.
        const attachmentsWithBytes = Array.isArray(msg.attachments)
            ? msg.attachments.reduce((n, att) => n + (att && (att.dataUrl || att.data_url) ? 1 : 0), 0)
            : 0;
        return [
            this.messageRenderKey(msg),
            String(msg.status || ''),
            msg.stalled ? 'stalled' : '',
            msg.error ? 'error' : '',
            String(msg.text || '').length,
            // messageRenderKey collapses to `id:<id>` once a message is stored and
            // the text is only sampled by LENGTH above, so an edit that keeps the
            // length would otherwise render as no change at all.
            Number(msg.editRev || 0),
            String(msg.reply || '').length,
            reactions,
            attachments,
            attachmentsWithBytes,
            this.normalizeMyReactions(msg.myReactions).slice().sort().join(','),
        ].join(':');
    }

    activeMessagesSignature() {
        if (this.S.navMode === 'servers') {
            const key = this.currentServerChatKey();
            return (this.S.serverChats?.[key] || []).map(msg => this.messageStableSignature(msg)).join('|');
        }
        const peer = this.S.current;
        return (this.S.chats?.[peer] || []).map(msg => this.messageStableSignature(msg)).join('|');
    }

    markMessageStatus(clientId, status) {
        if (!clientId) return;
        let updated = false;
        for (const peer of Object.keys(this.S.chats)) {
            const msgs = this.S.chats[peer];
            for (let i = msgs.length - 1; i >= 0; i--) {
                if (msgs[i].clientId === clientId) {
                    msgs[i].status = status;
                    if (status === 'error') msgs[i].error = true;
                    updated = true;
                    break;
                }
            }
            if (updated) break;
        }
        if (!updated) {
            for (const key of Object.keys(this.S.serverChats || {})) {
                const msgs = this.S.serverChats[key];
                for (let i = msgs.length - 1; i >= 0; i--) {
                    if (msgs[i].clientId === clientId) {
                        msgs[i].status = status;
                        if (status === 'error') msgs[i].error = true;
                        updated = true;
                        break;
                    }
                }
                if (updated) break;
            }
        }
        // «Не отправлено» видно в пузыре (renderMessageState), поэтому ошибка
        // перерисовывает список; остальные статусы по-прежнему тихие.
        if (updated && status === 'error') this.scheduleRenderMessages();
    }

    /** Сообщение, которое уходит уже несколько попыток подряд: показываем «нет связи» вместо молчаливого «отправляется». */
    markMessageStalled(clientId, stalled = true) {
        const pendingId = String(clientId || '').trim();
        if (!pendingId) return false;
        const lists = [
            ...Object.values(this.S.chats || {}),
            ...Object.values(this.S.serverChats || {}),
        ];
        for (const msgs of lists) {
            if (!Array.isArray(msgs)) continue;
            for (let i = msgs.length - 1; i >= 0; i--) {
                if (String(msgs[i].clientId || '').trim() !== pendingId) continue;
                if (!!msgs[i].stalled === !!stalled) return false;
                if (stalled) msgs[i].stalled = true; else delete msgs[i].stalled;
                this.scheduleRenderMessages();
                return true;
            }
        }
        return false;
    }

    /**
     * Строка состояния под своим пузырём: «Отправляется…» (появляется, только если
     * отправка заняла больше секунды), «Нет связи» (несколько неудачных попыток,
     * повтор идёт сам) и «Не отправлено» (попытки кончились или пропали вложения).
     */
    renderMessageState(msg, isOut) {
        if (!isOut || !msg || msg.kind === 'call') return '';
        const id = String(msg.clientId || msg.id || '');
        if (msg.status === 'error' || msg.error) {
            return `<div class="msg-state is-error" role="status">Не отправлено`
                + `<button type="button" class="msg-state-btn" data-msg-retry="${this.esc(id)}">Повторить</button>`
                + `<button type="button" class="msg-state-btn is-quiet" data-msg-discard="${this.esc(id)}">Удалить</button></div>`;
        }
        if (msg.status === 'sending') {
            if (msg.stalled) {
                return `<div class="msg-state is-warn" role="status">Нет связи, отправим сами`
                    + `<button type="button" class="msg-state-btn" data-msg-retry="${this.esc(id)}">Повторить сейчас</button></div>`;
            }
            const percent = Number.isFinite(msg.uploadProgress) ? ` ${Math.round(msg.uploadProgress * 100)}%` : '';
            return `<div class="msg-state is-pending" role="status">Отправляется…${percent}</div>`;
        }
        return '';
    }

    /** «Повторить»: возвращает сообщение в очередь отправки с чистого листа. */
    retryMessageSend(clientId) {
        const pendingId = String(clientId || '').trim();
        const found = pendingId ? this.findMessageById(pendingId) : null;
        if (!found || !found.msg) return false;
        const msg = found.msg;
        msg.status = 'sending';
        delete msg.error;
        delete msg.stalled;
        const patch = { attemptCount: 0, nextRetryAt: 0, inFlight: false };
        if (!this.updatePendingOutboxItem(pendingId, patch)) {
            // Очередь уже выбросила запись (кончились попытки): собираем заново.
            this.enqueuePendingOutbox({ ...msg, clientId: pendingId, key: '', ...patch });
        }
        this.scheduleSaveStoredMessageCache(undefined, found.serverKey ? [['serverChats', found.serverKey]] : [['chats', found.peer]]);
        this.scheduleRenderMessages();
        this.scheduleFlushPendingOutbox(0);
        return true;
    }

    finalizePendingMessage(clientId, messageId, { render = true, timestamp = '', peerHint = '' } = {}) {
        const pendingId = String(clientId || '').trim();
        if (!pendingId) return false;
        const serverId = String(messageId || '').trim();
        // Время сервера для своего сообщения. Локальное эхо стоит по часам устройства и на
        // момент нажатия: часы врут, а сообщение из очереди офлайн уходит позже. У собеседника
        // и в истории оно стоит по времени сервера — без этого своё сообщение навсегда
        // оставалось в другом месте ленты, чем у получателя (ответ выше вопроса), а его
        // время сдвигало отметку «прочитано». Меньше секунды разницы — не повод трогать.
        const serverTs = this.normalizeMessageTimestamp?.(timestamp) || '';
        const serverTsValue = serverTs ? this.messageTimestampValue(serverTs) : 0;
        // Объект заменяется, а не правится: мемо сайдбара (conversationLastMessageAt)
        // сверяет хвост переписки по ссылкам. Порядок ленты чинится, только если нарушен.
        const adoptServerTime = (msgs, index) => {
            if (!serverTsValue) return false;
            const msg = msgs[index];
            if (Math.abs(this.messageTimestampValue(msg.timestamp) - serverTsValue) < 1000) return false;
            msgs[index] = { ...msg, timestamp: serverTs };
            const before = msgs[index - 1];
            const after = msgs[index + 1];
            if ((before && this.messageTimestampValue(before.timestamp) > serverTsValue)
                || (after && this.messageTimestampValue(after.timestamp) < serverTsValue)) {
                msgs.sort((a, b) => this.compareMessagesByTime(a, b));
            }
            return true;
        };
        let updated = false;
        // Найдено ≠ изменилось. После загрузки истории clientId есть у любого своего
        // сообщения, и каждое повторно доставленное (переподключение, запуск) снова
        // попадало сюда: перерисовка ленты на каждое, хотя запись давно подтверждена.
        // На 108 таких сообщениях после входа — перерисовка ленты в каждом кадре
        // (замер 2026-11-15). Возвращаемое значение прежнее («найдено»: дубль не
        // добавлять), а «изменилось» — в this._finalizeChanged.
        let changed = false;
        const mark = (msg) => {
            // Видно в ленте только «отправляется» / «не отправлено» (renderMessageState):
            // запись из истории без статуса → 'sent' — не изменение.
            const was = msg.status === 'sending' || msg.status === 'error' || !!msg.error || !!msg.stalled
                || (serverId && String(msg.id || '') !== serverId);
            // Задержка отправки «нажал → сервер подтвердил»: в сводку `perf send=…`,
            // строкой — если дольше 3 с (с пометкой, были ли повторы).
            if (msg.status === 'sending' || msg.status === 'error' || msg.stalled) {
                const created = this.messageTimestampValue?.(msg.timestamp) || 0;
                const ms = created > 0 ? Date.now() - created : -1;
                if (ms >= 0 && ms < 24 * 3600 * 1000) {
                    this.noteDuration?.('send', ms);
                    if (ms >= 3000) this.trace(`perf slow send ms=${ms} retried=${msg.status !== 'sending' || !!msg.stalled} client=${pendingId}`);
                }
            }
            msg.status = 'sent';
            delete msg.error;
            delete msg.stalled;
            if (serverId) msg.id = serverId;
            return !!was;
        };
        let foundIn = null;
        // Сначала — переписка, к которой запись относится: история зовёт это на каждую свою
        // строку, и поиск по всем чатам подряд стоил строк×сообщений (54 мс на пачку, V2036).
        const peers = Object.keys(this.S.chats);
        if (peerHint && this.S.chats[peerHint]) peers.unshift(peerHint);
        for (const peer of peers) {
            const msgs = this.S.chats[peer];
            for (let i = msgs.length - 1; i >= 0; i--) {
                if (String(msgs[i].clientId || '').trim() === pendingId) {
                    foundIn = msgs;
                    changed = mark(msgs[i]);
                    if (adoptServerTime(msgs, i)) changed = true;
                    updated = true;
                    break;
                }
            }
            if (updated) break;
        }
        if (!updated) {
            for (const key of Object.keys(this.S.serverChats || {})) {
                const msgs = this.S.serverChats[key];
                for (let i = msgs.length - 1; i >= 0; i--) {
                    if (String(msgs[i].clientId || '').trim() === pendingId) {
                        foundIn = msgs;
                        changed = mark(msgs[i]);
                        if (adoptServerTime(msgs, i)) changed = true;
                        updated = true;
                        break;
                    }
                }
                if (updated) break;
            }
        }
        // Эхо сервера могло прийти раньше подтверждения отправки и без метки clientId (старая
        // оболочка Android её не передавала): тогда оно легло отдельным сообщением с тем же id,
        // а после подтверждения в ленте стало два одинаковых. Оставляем запись со статусом.
        if (updated && serverId) {
            const dropTwin = (msgs, keep) => {
                let removed = false;
                for (let j = msgs.length - 1; j >= 0; j--) {
                    if (msgs[j] !== keep && String(msgs[j].id || '').trim() === serverId) {
                        msgs.splice(j, 1);
                        removed = true;
                    }
                }
                return removed;
            };
            // Дубль ложится в ту же переписку, где найдена запись, — остальные не обходим.
            const keep = foundIn.find(m => String(m.clientId || '').trim() === pendingId);
            if (keep && dropTwin(foundIn, keep)) changed = true;
        }
        this._finalizeChanged = updated && changed;
        if (updated && changed && render) {
            this.scheduleRenderMessages();
        }
        return updated;
    }

    applyLocalReaction(found, emoji) {
        if (!found || !found.msg) return;
        const message = found.msg;
        const mine = new Set(this.normalizeMyReactions(message.myReactions));
        const wasMine = mine.has(emoji);
        const map = new Map(this.normalizeReactions(message.reactions).map(item => [item.emoji, item.count]));

        if (wasMine) {
            mine.delete(emoji);
            const nextCount = (map.get(emoji) || 0) - 1;
            if (nextCount > 0) map.set(emoji, nextCount);
            else map.delete(emoji);
        } else {
            mine.add(emoji);
            map.set(emoji, (map.get(emoji) || 0) + 1);
        }

        message.myReactions = Array.from(mine);
        message.reactions = Array.from(map.entries())
            .map(([reactionEmoji, count]) => ({ emoji: reactionEmoji, count }))
            .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));

        const shouldRender = found.serverKey
            ? (found.serverKey === this.currentServerChatKey() || !!this.spaceDiscussionShowsPosts?.(found.serverKey))
            : found.peer === this.S.current;
        if (shouldRender) {
            this.scheduleRenderMessages();
        }
    }

    // Toggles a single emoji for the current user on a message — it stacks
    // alongside any other emoji they've already reacted with, rather than
    // replacing them (Discord-style, not a single reaction slot per user).
    async addReaction(messageId, emoji) {
        const id = String(messageId || '').trim();
        const reaction = String(emoji || '').trim();
        if (!id || !reaction) return;

        const found = this.findMessageById(id);
        if (!found) return;

        const hasRealServerId = !!found.msg.id && (!found.msg.clientId || String(found.msg.id) !== String(found.msg.clientId));
        if (!hasRealServerId) {
            this.applyLocalReaction(found, reaction);
            return;
        }

        if (this.nativeSupports('setReaction')) {
            const sent = this.postNativeMessage({
                type: NativeMessageTypes.SET_MESSAGE_REACTION,
                messageId: found.msg.id,
                emoji: reaction,
            });
            if (sent) {
                return;
            }
        }

        try {
            const res = await this.apiFetch(this.apiRoutes.messages.reaction(found.msg.id), {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ emoji: reaction }),
            });

            if (!res.ok) {
                throw new Error(await res.text() || 'Не удалось поставить реакцию');
            }

            const payload = await res.json();
            this.onReactionUpdated(payload);
        } catch (e) {
            this.addLogEntry({ type: 'ERROR', msg: `Реакция не отправлена: ${e.message || e}`, ts: new Date().toLocaleTimeString() });
            this.applyLocalReaction(found, reaction);
        }
    }
});
