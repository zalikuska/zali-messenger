// --- ZaliInterface: Вложения, Tenor, предпросмотр медиа. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
ZaliMixin(ZaliInterface, class {

    // A .tgs is a gzipped Lottie animation (Telegram animated sticker). Peers and
    // older builds of this app label it anything from application/gzip to
    // application/octet-stream, so detection leans on the filename too — see
    // ZaliTgs.isTgsAttachment in web/src/modules/tgs.js.
    isStickerAttachment(att) {
        if (window.ZaliTgs?.isTgsAttachment) return window.ZaliTgs.isTgsAttachment(att);
        const name = String(att?.name || att?.archivePath || att?.archive_path || '');
        const mimeType = String(att?.mimeType || att?.mime_type || '').toLowerCase();
        return att?.kind === 'sticker' || mimeType === 'application/x-tgsticker' || /\.tgs$/i.test(name.trim());
    }

    attachmentKindFor(att) {
        if (this.isStickerAttachment(att)) return 'sticker';
        const mimeType = String(att?.mimeType || att?.mime_type || '');
        if (mimeType.startsWith('video/')) return 'video';
        if (mimeType === 'image/gif') return 'gif';
        if (mimeType.startsWith('image/')) return 'image';
        if (mimeType.startsWith('audio/')) return 'audio';
        return '';
    }

    // The extension shown on the generic file icon when there's no richer preview
    // for a type (a .docx, .zip, .py, ...). Capped at 4 chars so it still fits the
    // icon glyph — long "extensions" past that are usually not real extensions
    // (a dotted version number, a filename with no extension at all) anyway.
    fileExtensionLabel(name) {
        const clean = String(name || '').trim();
        const dot = clean.lastIndexOf('.');
        if (dot <= 0 || dot === clean.length - 1) return '';
        return clean.slice(dot + 1).toUpperCase().slice(0, 4);
    }

    // Категория файла по расширению — для цветной иконки (renderFileIcon). Цвет и глиф
    // у категории свои, как в файловых менеджерах: PDF красный, текст Word синий,
    // таблица зелёная — тип читается с одного взгляда, до имени файла.
    fileIconCategory(name) {
        const clean = String(name || '').trim().toLowerCase();
        const dot = clean.lastIndexOf('.');
        const ext = dot > 0 ? clean.slice(dot + 1) : '';
        if (!ext) return 'file';
        const groups = ZaliInterface.FILE_ICON_GROUPS;
        for (const key of Object.keys(groups)) {
            if (groups[key].includes(ext)) return key;
        }
        return 'file';
    }

    renderFileIcon(name) {
        const ext = this.fileExtensionLabel(name);
        const category = this.fileIconCategory(name);
        const glyph = ZaliInterface.FILE_ICON_GLYPHS[category] || ZaliInterface.FILE_ICON_GLYPHS.file;
        const nudge = ZaliInterface.FILE_ICON_NUDGE[category];
        const nudged = nudge ? `<g transform="translate(${Number(nudge[0])} ${Number(nudge[1])})">${glyph}</g>` : glyph;
        return `<span class="file-icon file-icon-${this.esc(category)}" aria-hidden="true"${ext ? ` data-ext="${this.esc(ext)}"` : ''}>`
            + `<svg class="file-icon-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" focusable="false">${nudged}</svg>`
            + '</span>';
    }

    // The URL an attachment is RENDERED with. A `data:` URL is swapped for a
    // `blob:` one once and reused from then on.
    //
    // This is not micro-tuning. The native shells hand attachments to the WebView
    // as `data:` URLs (WebView.swift makeDataURL / native/util.rs make_data_url),
    // and that value used to go straight into the message-list HTML. Measured on a
    // 60-message conversation with 6 MB of photos: the rendered string was 10.5 MB
    // for 1070 characters of text, all of it base64 — scanned five times by esc()
    // on the way in and held a second time in _lastMessagesHTML. A `blob:` URL is
    // ~40 characters, and unlike a data: URL rebuilt from scratch on each
    // innerHTML write, the browser can reuse the image it already decoded behind
    // it, so media stops flickering on unrelated re-renders. See
    // scripts/perf_doctor.
    //
    // Called from renderAttachmentPreview() and nowhere else, deliberately: doing
    // it in normalizeAttachment() would also fire from saveStoredMessageCache(),
    // which walks EVERY attachment of EVERY conversation and would then hold a
    // Blob copy of an archive most of which is not on screen and may never be.
    //
    // Keyed by the payload string rather than by the attachment object: the same
    // photo appears as several distinct objects (state, a normalised copy, an
    // outbox entry), and one decoded copy should serve all of them.
    attachmentDisplayUrl(rawUrl) {
        const value = String(rawUrl || '');
        if (!value.startsWith('data:')) return value;
        if (!this._attachmentBlobUrls) this._attachmentBlobUrls = new Map();
        if (!this._attachmentBlobPayloads) this._attachmentBlobPayloads = new Map();
        const cached = this._attachmentBlobUrls.get(value);
        if (cached) return cached;
        let size = null;
        const blob = this.dataUrlToBlob(value, {
            onBytes: (bytes, mimeType) => {
                if (/^image\//i.test(mimeType)) size = this.imageSizeFromBytes(bytes);
            },
        });
        if (!blob) return value;
        let url;
        try {
            url = URL.createObjectURL(blob);
        } catch (e) {
            return value;
        }
        this._attachmentBlobUrls.set(value, url);
        // Размер картинки известен до её загрузки: рамка (mediaShellStyle) и <img>
        // (width/height) с первой же отрисовки нужной формы. Раньше кеш размеров
        // заполнялся только после декодирования и жил в памяти — после каждого запуска
        // любая картинка сначала стояла в рамке 16:9, а потом прыгала до своей формы.
        if (size) this.rememberMediaSize(url, size.width, size.height);
        // Reverse lookup: the native download bridge needs the payload back — see
        // downloadAttachmentFromHref().
        this._attachmentBlobPayloads.set(url, value);
        return url;
    }

    normalizeAttachment(att = {}) {
        // Already normalised — hand it straight back. renderMessageBody() maps an
        // array that normalizeAttachments() has just produced, and
        // renderAttachmentPreview() normalises each element again, so every
        // attachment was rebuilt (and its sticker-detection regex re-run) one
        // extra time per bubble per frame.
        if (att && att.__zaliNormalizedShape === true) return att;
        const mimeType = att.mimeType || att.mime_type || '';
        // Stickers override an incoming `kind` on purpose: a peer that predates
        // .tgs support labels them 'file', and honouring that would render an
        // animated sticker as a download chip.
        const kind = this.isStickerAttachment(att)
            ? 'sticker'
            : (att.kind || this.attachmentKindFor(att) || 'file');
        const dataUrl = att.dataUrl || att.data_url || att.url || '';
        const normalized = {
            id: att.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            // Без bidi-переворотов и невидимых символов: имя с U+202E показало бы
            // «.exe» как «.pdf» (аудит 2026-11-19).
            // (строка ниже держит только \u-экранирование — сами символы в исходнике опасны)
            name: String(att.name || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u061C]/g, '') || 'attachment',
            mimeType,
            kind,
            size: Number(att.size || 0),
            // The payload. Sending, editing, persistence and the renderer all
            // read this one; the renderer passes it through
            // attachmentDisplayUrl() first.
            dataUrl,
            // Файл, присланный оболочке кусками (stageFileNatively): байтов в вебе нет, они лежат
            // на устройстве под этим id и подставляются при упаковке сообщения.
            stageId: att.stageId || '',
            archivePath: att.archivePath || att.archive_path || '',
            // Кадр-превью видео (data:, ~2 КБ); пустая строка — превью нет.
            poster: typeof att.poster === 'string' ? att.poster : '',
        };
        // Non-enumerable: this object is spread into the persisted cache and into
        // the native bridge payload, and the marker has no business in either.
        Object.defineProperty(normalized, '__zaliNormalizedShape', { value: true });
        return normalized;
    }

    // Memoised against the exact array it was given. Rendering one message calls
    // this three times — messageHasMedia(), messageIsGifOnly()/
    // messageIsImageCaption() and renderMessageBody() each normalise the same
    // attachments independently — so every bubble used to rebuild its attachment
    // objects and re-run the sticker-detection regex three times per frame.
    //
    // The cache is validated, not trusted: it is discarded unless every source
    // object and every payload string is still the identical reference. That
    // covers the one in-place mutation that exists (restoreAttachmentPayloads
    // filling `dataUrl` back in at load time) without needing to know about it.
    normalizeAttachments(attachments) {
        if (!Array.isArray(attachments)) return [];
        if (!attachments.length) return [];
        const cached = attachments.__zaliNormalized;
        if (cached
            && cached.raw.length === attachments.length
            && cached.raw.every((att, i) => att === attachments[i] && cached.payloads[i] === (attachments[i]?.dataUrl || attachments[i]?.data_url || attachments[i]?.url || ''))) {
            return cached.value;
        }
        const value = this.foldVideoPosters(attachments.map(att => this.normalizeAttachment(att)));
        try {
            Object.defineProperty(attachments, '__zaliNormalized', {
                value: {
                    raw: attachments.slice(),
                    payloads: attachments.map(att => att?.dataUrl || att?.data_url || att?.url || ''),
                    value,
                },
                writable: true,
                configurable: true,
                enumerable: false,
            });
        } catch (e) { /* frozen array — just skip the memo */ }
        return value;
    }

    formatFileSize(bytes) {
        const size = Number(bytes || 0);
        if (!Number.isFinite(size) || size <= 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let value = size;
        let unitIndex = 0;
        while (value >= 1024 && unitIndex < units.length - 1) {
            value /= 1024;
            unitIndex += 1;
        }
        const precision = unitIndex === 0 ? 0 : value < 10 ? 1 : 0;
        return `${value.toFixed(precision)} ${units[unitIndex]}`;
    }

    inferMimeType(file) {
        const name = (file && file.name || '').toLowerCase();
        // .tgs — раньше file.type: файловые провайдеры Android отдают его как
        // application/octet-stream или application/gzip, и стикер уходил бы файлом.
        if (name.endsWith('.tgs')) return window.ZaliTgs?.TGS_MIME || 'application/x-tgsticker';
        if (file && file.type) return file.type;
        if (name.endsWith('.png')) return 'image/png';
        if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
        if (name.endsWith('.webp')) return 'image/webp';
        if (name.endsWith('.gif')) return 'image/gif';
        if (name.endsWith('.mp4')) return 'video/mp4';
        if (name.endsWith('.webm')) return 'video/webm';
        // The OS has no mapping for .tgs, so `file.type` arrives empty and the
        // extension is the only signal. Stamping the real type here is what lets
        // the receiving side recognise the sticker without re-sniffing the name.
        if (name.endsWith('.tgs')) return window.ZaliTgs?.TGS_MIME || 'application/x-tgsticker';
        return 'application/octet-stream';
    }

    fileToDataUrl(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Не удалось прочитать файл'));
            reader.readAsDataURL(file);
        });
    }

    async fileToAttachment(file) {
        const mimeType = this.inferMimeType(file);
        const kind = this.attachmentKindFor({ name: file.name, mimeType }) || 'file';
        // Превью видео — кадр 48 px, уходит в архиве рядом с роликом (см. withVideoPosterEntries).
        const poster = kind === 'video' ? this.makeVideoPoster(file) : Promise.resolve('');
        // Крупный файл телефона идёт в оболочку кусками, а не одной data:-строкой: строка в
        // странице + её копия в JSON моста + разбор + байты — сотни МБ кучи на 50 МБ файла.
        if (this.nativeSupports('stageAttachment') && Number(file.size) > ZaliInterface.STAGE_THRESHOLD_BYTES) {
            const [stageId, posterUrl] = await Promise.all([this.stageFileNatively(file), poster]);
            return this.normalizeAttachment({ name: file.name, mimeType, kind, size: file.size, stageId, dataUrl: '', poster: posterUrl });
        }
        const [dataUrl, posterUrl] = await Promise.all([this.fileToDataUrl(file), poster]);
        return this.normalizeAttachment({
            name: file.name,
            mimeType,
            kind,
            size: file.size,
            dataUrl,
            poster: posterUrl,
        });
    }

    /**
     * Низкокачественный кадр видео для размытого превью: ~48 px по ширине, JPEG (несколько КБ).
     * Кадр берётся не с нулевой секунды — первый часто чёрный. Не вышло — пустая строка: видео
     * уходит без превью, это не ошибка отправки.
     */
    async makeVideoPoster(file) {
        if (typeof document === 'undefined' || !file || !String(file.type || '').startsWith('video/')) return '';
        const url = URL.createObjectURL(file);
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        const waitFor = (target, event, arm) => new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${event} timeout`)), 8000);
            target[`on${event}`] = () => { clearTimeout(timer); resolve(); };
            video.onerror = () => { clearTimeout(timer); reject(new Error(`${event} error`)); };
            if (arm) arm();
        });
        try {
            await waitFor(video, 'loadedmetadata', () => { video.src = url; });
            const seekTo = Math.min(0.5, (video.duration || 0) / 4);
            if (seekTo > 0) await waitFor(video, 'seeked', () => { video.currentTime = seekTo; });
            const width = 48;
            const ratio = video.videoWidth ? video.videoHeight / video.videoWidth : 9 / 16;
            const height = Math.max(1, Math.round(width * ratio));
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            canvas.getContext('2d').drawImage(video, 0, 0, width, height);
            return canvas.toDataURL('image/jpeg', 0.6);
        } catch (e) {
            this.trace(`makeVideoPoster failed name=${file.name} error=${e?.message || e}`);
            return '';
        } finally {
            video.removeAttribute('src');
            video.load();
            URL.revokeObjectURL(url);
        }
    }

    /**
     * Превью видео едет в архиве отдельным вложением `<имя>.poster.jpg` (kind `poster`): ядро
     * и оболочки пакуют любые вложения, новый формат не нужен. Старые клиенты покажут его как
     * файл — отсюда прятать его в ленте (foldVideoPosters).
     */
    withVideoPosterEntries(list) {
        const out = [];
        for (const att of Array.isArray(list) ? list : []) {
            out.push(att);
            if (att?.poster && att.kind === 'video') {
                out.push({ name: `${att.name}.poster.jpg`, mimeType: 'image/jpeg', kind: 'poster', size: 0, dataUrl: att.poster, stageId: '' });
            }
        }
        return out;
    }

    /** Обратная операция для входящих и черновых списков: постер прячется в своё видео. */
    foldVideoPosters(list) {
        if (!list.some(att => att.kind === 'poster')) return list;
        const posters = new Map(list.filter(att => att.kind === 'poster').map(att => [att.name, att.dataUrl]));
        return list.filter(att => att.kind !== 'poster').map(att => {
            if (att.kind !== 'video') return att;
            const poster = posters.get(`${att.name}.poster.jpg`);
            return poster && att.poster !== poster ? this.normalizeAttachment({ ...att, poster }) : att;
        });
    }

    async handleFiles(fileList) {
        const all = Array.from(fileList || []);
        if (all.length === 0) return;
        // Стикер .tgs — как в Telegram: уходит сразу отдельным сообщением, без
        // карточки над полем ввода и кнопки «Отправить». Остальное — в черновик.
        const isSticker = (file) => this.isStickerAttachment({ name: file?.name, mimeType: file?.type });
        const stickers = all.filter(isSticker);
        const files = all.filter(file => !isSticker(file));
        for (const file of stickers) {
            try {
                const attachment = await this.fileToAttachment(file);
                await this.sendInputMessage({ attachments: [attachment] });
            } catch (e) {
                this.addLogEntry?.({ type: 'WARN', msg: `Стикер не отправлен: ${e?.message || e}`, ts: new Date().toLocaleTimeString() });
            }
        }
        if (files.length === 0) return;
        const accepted = this.filterFilesByUploadLimit(files);
        if (accepted.length === 0) return;
        // По одному, а не Promise.all: крупные файлы режутся на куски, и два сразу — это двойной
        // расход памяти; сбой одного не должен терять остальные.
        const attachments = [];
        for (const file of accepted) {
            try {
                attachments.push(await this.fileToAttachment(file));
            } catch (e) {
                this.showToast?.({ title: 'Не удалось подготовить файл', text: `${file?.name || 'Файл'}: ${e?.message || e}`, tone: 'error' });
            }
        }
        if (attachments.length === 0) return;
        this.S.draftAttachments = this.S.draftAttachments.concat(attachments);
        this.renderDraftAttachments();
        this.updateSendButtonState();
    }

    /**
     * Сервер отбивает загрузку больше MAX_UPLOAD_BYTES пустым 400 («Error parsing
     * multipart»), и раньше человек видел лишь «не отправилось». Всё сообщение —
     * одно .zali-тело, поэтому лимит общий на черновик: берём файлы по порядку, пока
     * влезают вместе с уже прикреплённым, остальные отклоняем с понятной причиной.
     */
    filterFilesByUploadLimit(files) {
        const limit = ZaliInterface.MAX_UPLOAD_BYTES - ZaliInterface.UPLOAD_ENVELOPE_RESERVE_BYTES;
        let total = (this.S.draftAttachments || []).reduce((sum, att) => sum + Number(att?.size || 0), 0);
        const accepted = [];
        const rejected = [];
        for (const file of files) {
            const size = Number(file?.size || 0);
            if (total + size > limit) {
                rejected.push(file);
                continue;
            }
            total += size;
            accepted.push(file);
        }
        if (rejected.length) {
            const limitLabel = this.formatFileSize(ZaliInterface.MAX_UPLOAD_BYTES);
            const names = rejected.slice(0, 2).map(file => file?.name || 'файл').join(', ');
            const more = rejected.length > 2 ? ` и ещё ${rejected.length - 2}` : '';
            this.showToast?.({
                title: rejected.length === 1 ? 'Файл слишком большой' : 'Файлы слишком большие',
                text: `${names}${more} не прикреплено: в одном сообщении можно отправить до ${limitLabel}.`,
                tone: 'error',
            });
            this.addLogEntry?.({ type: 'WARN', msg: `Вложение отклонено по размеру (${rejected.length} шт., лимит ${limit} Б)`, ts: new Date().toLocaleTimeString() });
        }
        return accepted;
    }

    /** Режет файл на куски по STAGE_CHUNK_BYTES; каждый — отдельный запрос с ответом (порядок и backpressure). */
    async stageFileNatively(file) {
        const bytes = new Uint8Array(16);
        (window.crypto || window.msCrypto).getRandomValues(bytes);
        const stageId = `st_${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
        const chunk = ZaliInterface.STAGE_CHUNK_BYTES;
        if (file.size > 16 * 1024 * 1024) {
            this.showToast?.({ title: 'Готовим файл', text: `${file.name} — подождите несколько секунд.`, timeoutMs: 3000 });
        }
        try {
            for (let index = 0; index * chunk < file.size; index += 1) {
                const data = await this.blobToBase64(file.slice(index * chunk, (index + 1) * chunk));
                await this.requestNativeAction({ type: NativeMessageTypes.STAGE_ATTACHMENT, stageId, index, data }, 60 * 1000);
            }
        } catch (e) {
            void this.discardStagedAttachments([{ stageId }]);
            throw e;
        }
        return stageId;
    }

    blobToBase64(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || '').split(',', 2)[1] || '');
            reader.onerror = () => reject(reader.error || new Error('Не удалось прочитать файл'));
            reader.readAsDataURL(blob);
        });
    }

    /** Убрать из черновика — убрать и файл на устройстве. Тихо: это уборка, не действие человека. */
    async discardStagedAttachments(attachments) {
        for (const att of attachments || []) {
            if (!att?.stageId) continue;
            try {
                await this.requestNativeAction({ type: NativeMessageTypes.STAGE_ATTACHMENT, stageId: att.stageId, abort: true }, 10 * 1000);
            } catch (e) { /* оболочка сама подметёт старые файлы */ }
        }
    }

    clearDraftAttachments() {
        this.S.draftAttachments = [];
        this.renderDraftAttachments();
        this.updateSendButtonState();
    }

    renderDraftAttachments() {
        const wrap = document.getElementById('draftAttachments');
        if (!wrap) return;

        if (!this.S.draftAttachments.length) {
            wrap.innerHTML = '';
            wrap.classList.remove('has-items');
            // Reaps the sticker animation that was just detached, so its rAF loop
            // stops instead of running against an orphaned node.
            window.ZaliTgs?.hydrate(wrap);
            return;
        }

        wrap.classList.add('has-items');
        wrap.innerHTML = this.S.draftAttachments.map(att => {
            const thumb = this.renderAttachmentPreview(att, true);
            return `<div class="draft-att" data-att-id="${this.esc(att.id)}">
                <button class="draft-att-remove" type="button" data-att-id="${this.esc(att.id)}" title="Удалить вложение">×</button>
                ${thumb}
                <div class="draft-att-name">${this.esc(att.name)}</div>
            </div>`;
        }).join('');

        window.ZaliTgs?.hydrate(wrap);
    }

    // `typing: true` — вызов из обработчика ввода. Высоту нужно сбрасывать в auto,
    // только когда текст мог стать короче: сброс сжимает поле до одной строки, и
    // чтение scrollHeight следом заставляет браузер разложить колонку чата в
    // этом промежуточном состоянии — раскладка на каждое нажатие клавиши, а на
    // телефоне поле стоит в потоке и тянет за собой высоту ленты. Пока текст
    // растёт, scrollHeight и без сброса не меньше нужной высоты.
    resizeComposer({ typing = false } = {}) {
        const inp = document.getElementById('msgInput');
        if (!inp) return;
        const value = inp.value;
        const length = value.length;
        let breaks = 0;
        for (let i = value.indexOf('\n'); i !== -1; i = value.indexOf('\n', i + 1)) breaks += 1;
        // «Вырос» — стало не короче и не меньше переносов (замена выделенных
        // пустых строк текстом длиннее их самих делает поле ниже).
        // Пустое поле всегда меряется заново: иначе высота, оставшаяся от прошлого текста
        // (62 px от двух строк), держится на пустом поле — плейсхолдер уезжает вверх.
        const grew = typing && length > 0 && !!inp.style.height
            && length >= (this._composerTextLength || 0)
            && breaks >= (this._composerTextBreaks || 0);
        this._composerTextLength = length;
        this._composerTextBreaks = breaks;
        // Пустое поле — всегда одна строка по CSS (rows=1 + min-height), без
        // замера: на старте чат ещё не разложен, замер ловил плейсхолдер в две
        // строки и оставлял 62px, пока пользователь не начнёт печатать.
        if (!length) {
            inp.style.height = '';
            inp.style.overflowY = 'hidden';
            if (inp.scrollTop) inp.scrollTop = 0;
            return;
        }
        if (!grew) inp.style.height = 'auto';
        const scrollHeight = inp.scrollHeight;
        const cap = this.composerMaxHeight(inp);
        const h = Math.min(scrollHeight, cap);
        inp.style.height = `${h}px`;
        // Прокрутка только когда текст реально не влезает (иначе 1px-округление даёт лишний скролл).
        inp.style.overflowY = scrollHeight > cap + 1 ? 'auto' : 'hidden';
        this.alignComposerScroll(inp);
    }

    // Прокрутка поля: без переполнения — к началу; с переполнением — к началу строки.
    // Текст начинается после padding-top, поэтому границы строк — padTop + k·lineHeight.
    // Браузер двигает scrollTop на каретку уже после обработчика input (Backspace
    // давал 11,5 px и текст уходил вверх), поэтому выравнивание повторяется в следующем кадре.
    alignComposerScroll(inp) {
        const snap = () => {
            const max = inp.scrollHeight - inp.clientHeight;
            if (max <= 0) {
                if (inp.scrollTop) inp.scrollTop = 0;
                return;
            }
            const cs = getComputedStyle(inp);
            const lineHeight = parseFloat(cs.lineHeight);
            const padTop = parseFloat(cs.paddingTop) || 0;
            const top = Math.min(inp.scrollTop, max);
            if (lineHeight > 0) {
                const target = top < padTop ? 0 : padTop + Math.floor((top - padTop) / lineHeight) * lineHeight;
                if (target !== inp.scrollTop) inp.scrollTop = target;
            }
        };
        snap();
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(snap);
    }

    // Потолок поля — целое число строк. Жёсткие 140px при строке 22px и отступах
    // 9+9 на телефоне давали 5,5 строки: на шестой строке поле упиралось в
    // потолок с полосой прокрутки и обрезанной посередине строкой (на десктопе —
    // 6,2 строки). Стили к этому моменту уже посчитаны чтением scrollHeight,
    // так что getComputedStyle лишней раскладки не добавляет.
    composerMaxHeight(inp) {
        const fallback = 140;
        let cs;
        try { cs = getComputedStyle(inp); } catch (e) { return fallback; }
        const lineHeight = parseFloat(cs.lineHeight);
        const limit = parseFloat(cs.maxHeight) || fallback;
        if (!(lineHeight > 0)) return limit;
        const chrome = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
            + (cs.boxSizing === 'border-box'
                ? (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0)
                : 0);
        const lines = Math.max(1, Math.floor((limit - chrome + 0.5) / lineHeight));
        return chrome + lines * lineHeight;
    }

    extractUrls(text) {
        if (!text) return [];
        const re = /https?:\/\/[^\s<>()"]+/gi;
        return String(text).match(re) || [];
    }

    isTenorUrl(url) {
        try {
            const u = new URL(url);
            return /(^|\.)tenor\.com$/.test(u.hostname) || /(^|\.)media\d*\.tenor\.com$/.test(u.hostname) || /(^|\.)c\.tenor\.com$/.test(u.hostname);
        } catch (e) {
            return false;
        }
    }

    tenorCacheKey(url) {
        return `tenor:${url}`;
    }

    requestTenorResolution(url) {
        const key = this.tenorCacheKey(url);
        if (this.tenorCache.has(key) || this.tenorPending.has(key)) return;
        this.tenorPending.add(key);

        if (this.nativeSupports('tenor')) {
            this.postNativeMessage({
                type: NativeMessageTypes.RESOLVE_TENOR,
                url,
                requestId: key,
            });
        } else {
            this.tenorPending.delete(key);
        }
    }

    onTenorResolved(payload) {
        let data = payload;
        if (typeof payload === 'string') {
            try {
                data = JSON.parse(payload);
            } catch (e) {
                return;
            }
        }

        if (!data || !data.sourceUrl) return;
        const key = this.tenorCacheKey(data.sourceUrl);
        this.tenorPending.delete(key);

        if (data.mediaUrl) {
            this.tenorCache.set(key, {
                mediaUrl: data.mediaUrl,
                mimeType: data.mimeType || '',
                kind: data.kind || '',
            });
            this.scheduleRenderMessages();
            this.renderContacts();
        }
    }

    isDirectMediaUrl(url) {
        try {
            const u = new URL(url);
            return /\.(gif|png|jpe?g|webp|mp4|webm)(\?.*)?$/i.test(u.pathname);
        } catch (e) {
            return false;
        }
    }

    renderMessageText(text, msg = null) {
        // Посты канала — с разметкой Markdown (spaces.js: renderPostMarkdown).
        if (this.messageSpaceChannel?.(msg)) return this.renderPostMarkdown(text);
        const urls = this.extractUrls(text);
        if (!urls.length) {
            return this.esc(text).replace(/\n/g, '<br>');
        }

        const escaped = this.esc(text).replace(/\n/g, '<br>');
        return escaped.replace(/https?:\/\/[^\s<>()"]+/gi, (match) => {
            const rawUrl = match.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
            const safeHref = this.esc(rawUrl);
            return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${match}</a>`;
        });
    }

    /**
     * Размер картинки из заголовка файла, без декодирования: PNG, GIF, WebP, BMP и JPEG
     * (с поворотом из EXIF — браузер рисует снимок с телефона повёрнутым, и
     * naturalWidth/naturalHeight тоже уже повёрнутые). { width, height } или null.
     */
    imageSizeFromBytes(b) {
        if (!b || b.length < 24) return null;
        const ok = (w, h) => (w > 0 && h > 0 && w < 100000 && h < 100000 ? { width: w, height: h } : null);
        const u16be = (i) => (b[i] << 8) | b[i + 1];
        const u32be = (i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
        const ascii = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
        // PNG: подпись + IHDR.
        if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return ok(u32be(16), u32be(20));
        // GIF87a/89a.
        if (ascii(0, 4) === 'GIF8') return ok(b[6] | (b[7] << 8), b[8] | (b[9] << 8));
        // BMP.
        if (b[0] === 0x42 && b[1] === 0x4D) {
            const w = b[18] | (b[19] << 8) | (b[20] << 16) | (b[21] << 24);
            const h = b[22] | (b[23] << 8) | (b[24] << 16) | (b[25] << 24);
            return ok(Math.abs(w), Math.abs(h));
        }
        // WebP: VP8 / VP8L / VP8X.
        if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP' && b.length >= 30) {
            const chunk = ascii(12, 4);
            if (chunk === 'VP8 ') return ok((b[26] | (b[27] << 8)) & 0x3FFF, (b[28] | (b[29] << 8)) & 0x3FFF);
            if (chunk === 'VP8L') {
                return ok(1 + (((b[22] & 0x3F) << 8) | b[21]), 1 + (((b[24] & 0x0F) << 10) | (b[23] << 2) | ((b[22] & 0xC0) >> 6)));
            }
            if (chunk === 'VP8X') return ok(1 + (b[24] | (b[25] << 8) | (b[26] << 16)), 1 + (b[27] | (b[28] << 8) | (b[29] << 16)));
            return null;
        }
        // JPEG: идём по сегментам до SOFn, по пути читаем ориентацию из EXIF (APP1).
        if (b[0] === 0xFF && b[1] === 0xD8) {
            let i = 2;
            let orientation = 1;
            while (i + 9 < b.length) {
                if (b[i] !== 0xFF) { i += 1; continue; }
                const marker = b[i + 1];
                if (marker === 0xFF) { i += 1; continue; }
                if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
                const len = u16be(i + 2);
                if (len < 2) return null;
                if (marker === 0xE1 && ascii(i + 4, 4) === 'Exif') orientation = this.jpegExifOrientation(b, i + 10, len - 8) || orientation;
                if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                    const h = u16be(i + 5);
                    const w = u16be(i + 7);
                    return orientation >= 5 && orientation <= 8 ? ok(h, w) : ok(w, h);
                }
                if (marker === 0xDA) return null;
                i += 2 + len;
            }
        }
        return null;
    }

    /** Ориентация из TIFF-блока EXIF (тег 0x0112), начинающегося с байта start. */
    jpegExifOrientation(b, start, length) {
        const end = Math.min(b.length, start + Math.max(0, length));
        if (start + 8 > end) return 0;
        const little = b[start] === 0x49 && b[start + 1] === 0x49;
        if (!little && !(b[start] === 0x4D && b[start + 1] === 0x4D)) return 0;
        const u16 = (i) => (little ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
        const u32 = (i) => (little
            ? (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + (b[i + 3] << 24 >>> 0)
            : ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3]);
        const ifd = start + u32(start + 4);
        if (ifd + 2 > end) return 0;
        const count = u16(ifd);
        for (let k = 0; k < count; k += 1) {
            const entry = ifd + 2 + k * 12;
            if (entry + 12 > end) return 0;
            if (u16(entry) === 0x0112) return u16(entry + 8);
        }
        return 0;
    }

    // --- Размеры медиа: в памяти и на диске ---------------------------------------
    // Рамка GIF/фото/видео должна иметь нужную форму с первого кадра, иначе при
    // подгрузке строка прыгает и лента уезжает. Размер известен только после загрузки,
    // поэтому его запоминаем — и сохраняем в localStorage для http(s)-адресов (blob:/data:
    // живут одну сессию, их ключи на диск не пишем). Тогда прыжок возможен лишь при самом
    // первом показе файла на этом устройстве.
    mediaSizesStorageKey() {
        return 'zali_media_sizes_v1';
    }

    loadPersistedMediaSizes() {
        if (this._mediaSizesLoaded) return;
        this._mediaSizesLoaded = true;
        try {
            const raw = JSON.parse(localStorage.getItem(this.mediaSizesStorageKey()) || '[]');
            if (!Array.isArray(raw)) return;
            for (const item of raw) {
                if (!Array.isArray(item)) continue;
                const [url, width, height] = item;
                if (typeof url === 'string' && width > 0 && height > 0 && !this.mediaSizeCache.has(url)) {
                    this.mediaSizeCache.set(url, { width, height });
                }
            }
        } catch (e) {
            // повреждённый кеш — просто пустой
        }
    }

    knownMediaSize(src) {
        if (!src) return null;
        this.loadPersistedMediaSizes();
        return this.mediaSizeCache.get(src) || null;
    }

    rememberMediaSize(src, width, height) {
        const w = Math.round(Number(width) || 0);
        const h = Math.round(Number(height) || 0);
        if (!src || w <= 0 || h <= 0) return;
        this.loadPersistedMediaSizes();
        const prev = this.mediaSizeCache.get(src);
        if (prev && prev.width === w && prev.height === h) return;
        // Повторная вставка двигает адрес в конец Map: свежие остаются, старые вытесняются.
        this.mediaSizeCache.delete(src);
        this.mediaSizeCache.set(src, { width: w, height: h });
        if (!/^https?:/i.test(src)) return;
        if (this._mediaSizesSaveTimer) return;
        this._mediaSizesSaveTimer = setTimeout(() => {
            this._mediaSizesSaveTimer = null;
            try {
                const rows = [];
                for (const [url, size] of this.mediaSizeCache) {
                    if (/^https?:/i.test(url)) rows.push([url, size.width, size.height]);
                }
                localStorage.setItem(this.mediaSizesStorageKey(), JSON.stringify(rows.slice(-600)));
            } catch (e) {
                // хранилище недоступно — размеры останутся только в памяти
            }
        }, 1500);
    }

    mediaShellStyle(src, { gifLike = false, fallbackAspectRatio = '16 / 9' } = {}) {
        if (gifLike) return '';
        const cached = this.knownMediaSize(src);
        const width = Number(cached?.width || 0);
        const height = Number(cached?.height || 0);
        const ratio = width > 0 && height > 0 ? `${width} / ${height}` : fallbackAspectRatio;
        return ratio ? ` style="aspect-ratio: ${ratio};"` : '';
    }

    // Рамка обычного видео: своя пропорция, ширина не больше натуральной и не выше
    // 360 px по высоте (тот же предел, что у .media-video).
    videoShellCss(w, h) {
        const cap = Math.min(w, 360 * w / h, 360);
        return `aspect-ratio: ${w} / ${h}; width: ${cap.toFixed(1)}px; max-width: 100%;`;
    }

    // GIF-ролик без рамки: тот же предел, что для GIF-картинок (360 px / 72vw по ширине,
    // 340 px по высоте).
    gifVideoCss(w, h) {
        return `--gif-w: min(${w}px, 360px, 72vw, ${(340 * w / h).toFixed(1)}px); --gif-ratio: ${w} / ${h};`;
    }

    // Свой API-сервер и CDN Tenor — туда клиент и так ходит сам.
    isTrustedAttachmentHost(url) {
        try {
            const host = new URL(url, window.location.href).hostname.toLowerCase();
            if (host === window.location.hostname.toLowerCase()) return true;
            try {
                const apiHost = new URL(this.getApiBaseUrl()).hostname.toLowerCase();
                if (apiHost && host === apiHost) return true;
            } catch (e) {}
            return host === 'tenor.com' || host.endsWith('.tenor.com');
        } catch (e) {
            return false;
        }
    }

    safeAttachmentUrl(url) {
        const value = String(url || '').trim();
        if (!value) return '';
        // Видео из сообщения, открытое оболочкой (режим play): адрес отдаёт только нативный кеш.
        if (ZaliInterface.NATIVE_PLAYBACK_URL.test(value)) return value;
        if (/^(data|blob):/i.test(value)) return value;
        try {
            const parsed = new URL(value, window.location.href);
            return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : '';
        } catch (e) {
            return '';
        }
    }

    /** Обычное фото (не GIF, не стикер): то, что можно сложить в альбом. */
    isAlbumPhoto(att) {
        const a = this.normalizeAttachment(att);
        const mime = String(a.mimeType || '').toLowerCase();
        if (a.kind === 'gif' || mime === 'image/gif') return false;
        if (this.isStickerAttachment?.(a)) return false;
        return a.kind === 'image' || mime.startsWith('image/');
    }

    // Вложения сообщения: подряд идущие фото (две и больше) — альбомом, остальное как было.
    // Альбом — ряды «выровненной по высоте» сетки: ширина плитки пропорциональна её
    // соотношению сторон (flex-grow = ratio), поэтому все плитки ряда одной высоты, а
    // каждая показывает фото целиком — без обрезки.
    renderAttachmentsMarkup(attachments) {
        const list = Array.isArray(attachments) ? attachments : [];
        const out = [];
        let run = [];
        const flush = () => {
            if (run.length === 1) out.push(this.renderAttachmentPreview(run[0]));
            else if (run.length > 1) out.push(this.renderPhotoAlbum(run));
            run = [];
        };
        for (const att of list) {
            if (this.isAlbumPhoto(att)) run.push(att);
            else { flush(); out.push(this.renderAttachmentPreview(att)); }
        }
        flush();
        return out.join('');
    }

    renderPhotoAlbum(photos) {
        const tiles = photos.map(att => {
            const a = this.normalizeAttachment(att);
            const src = this.safeAttachmentUrl(this.attachmentDisplayUrl(a.dataUrl || a.url || ''));
            const known = this.knownMediaSize(src);
            const ratio = known && known.width > 0 && known.height > 0 ? known.width / known.height : 4 / 3;
            return { ratio: Math.min(Math.max(ratio, 0.4), 3), html: this.renderAttachmentPreview(att) };
        });
        // Ряды: каждый ряд занимает всю ширину альбома (так края ровные — полный
        // прямоугольник), высота ряда = (ширина − зазоры) ÷ сумма пропорций. Порядок фото
        // сохраняется; разбиение на ряды подбираем перебором (динамическое
        // программирование) так, чтобы высоты рядов были ближе всего к целевой —
        // ни полосок, ни «окон» на весь альбом, а значит и площадь минимальна.
        const W = 380;
        const GAP = 2;
        const target = W * 0.3;
        const n = tiles.length;
        const rowHeight = (a, b) => {
            let sum = 0;
            for (let k = a; k < b; k++) sum += tiles[k].ratio;
            return (W - GAP * (b - a - 1)) / sum;
        };
        const best = new Array(n + 1).fill(Infinity);
        const from = new Array(n + 1).fill(0);
        best[0] = 0;
        for (let b = 1; b <= n; b++) {
            for (let a = Math.max(0, b - 4); a < b; a++) {
                const h = rowHeight(a, b);
                // Квадрат отклонения + небольшой штраф за каждый ряд: лишние ряды — лишняя высота.
                const cost = best[a] + (h - target) ** 2 + 200;
                if (cost < best[b]) { best[b] = cost; from[b] = a; }
            }
        }
        const rows = [];
        for (let b = n; b > 0; b = from[b]) rows.unshift(tiles.slice(from[b], b));
        const rowsHtml = rows.map(r => {
            const tilesHtml = r.map(t => `<div class="media-album-tile" style="--r: ${t.ratio.toFixed(4)};">${t.html}</div>`).join('');
            return `<div class="media-album-row">${tilesHtml}</div>`;
        }).join('');
        return `<div class="media-album">${rowsHtml}</div>`;
    }

    renderAttachmentPreview(att, compact = false, options = {}) {
        const attachment = this.normalizeAttachment(att);
        // Through attachmentDisplayUrl(): the payload never belongs in the markup.
        const src = this.safeAttachmentUrl(
            this.attachmentDisplayUrl(attachment.dataUrl || attachment.url || ''),
        );
        const posterSrc = attachment.poster
            ? this.safeAttachmentUrl(this.attachmentDisplayUrl(attachment.poster))
            : '';
        const gifLike = !!options.gifLike || attachment.kind === 'gif' || attachment.mimeType === 'image/gif';
        const showControls = options.controls !== undefined ? !!options.controls : !gifLike;
        if (!src) {
            // Файл, ушедший в оболочку кусками: байтов в вебе нет — показываем, что он прикреплён.
            if (attachment.stageId) {
                return `<div class="file-message is-staged">
            ${this.renderFileIcon(attachment.name)}
            <span class="file-message-info">
                <span class="file-message-name">${this.esc(attachment.name)}</span>
                <span class="file-message-size">${this.esc(this.formatFileSize(attachment.size))}</span>
            </span>
        </div>`;
            }
            // Содержимое не приехало (крупнее лимита нативного слоя — видео, APK; либо история ещё
            // догружается): карточка, по тапу файл скачивается по id сообщения, минуя страницу
            // (downloadMessageAttachment). Без такой возможности у оболочки — только подпись.
            if (attachment.size > 0 && attachment.kind !== 'sticker' && this.nativeSupports('downloadMessageAttachment')) {
                return `<div class="file-message is-unavailable" data-attachment-unavailable="${this.esc(attachment.name)}" data-attachment-size="${this.esc(String(Number(attachment.size) || 0))}" data-attachment-path="${this.esc(attachment.archivePath || '')}" data-attachment-mime="${this.esc(attachment.mimeType || '')}" role="button" tabindex="0">
            ${posterSrc ? `<img class="file-message-lq" alt="" src="${this.esc(posterSrc)}">` : ''}
            ${this.renderFileIcon(attachment.name)}
            <span class="file-message-info">
                <span class="file-message-name">${this.esc(attachment.name)}</span>
                <span class="file-message-size">${this.esc(this.formatFileSize(attachment.size))} · нажмите, чтобы скачать</span>
            </span>
        </div>`;
            }
            return `<div class="media-unknown">${this.esc(attachment.name)}</div>`;
        }

        // Вложение из архива сообщения, указывающее на чужой http(s)-адрес, сам не
        // грузим: <img>/<video> сходили бы туда при одном показе переписки и выдали
        // отправителю IP получателя и момент прочтения. Настоящие вложения приезжают
        // внутри архива (data:/blob:). Ссылки из текста (renderUrlPreview) — отдельный
        // случай: адрес там виден в самом сообщении, они передают trustedRemote.
        if (!options.trustedRemote && /^https?:/i.test(src) && !this.isTrustedAttachmentHost(src)) {
            return `<a class="file-message" href="${this.esc(src)}" target="_blank" rel="noopener noreferrer">
            ${this.renderFileIcon(attachment.name)}
            <span class="file-message-info">
                <span class="file-message-name">${this.esc(attachment.name)}</span>
                <span class="file-message-size">${this.esc(src)}</span>
            </span>
        </a>`;
        }

        // Animated stickers are decoded and played by web/src/modules/tgs.js after
        // the message list is in the DOM — all this renders is the stage plus a
        // download link that stays hidden unless the animation fails to load.
        if (attachment.kind === 'sticker') {
            const sizeLabel = this.formatFileSize(attachment.size);
            return `<div class="media media-sticker${compact ? ' compact' : ''}" data-tgs-src="${this.esc(src)}">
                <div class="media-sticker-stage" aria-label="${this.esc(attachment.name)}" role="img"></div>
                <a class="file-chip media-sticker-fallback${compact ? ' compact' : ''}" href="${this.esc(src)}" download="${this.esc(attachment.name)}" hidden>
                    <span class="file-chip-name">${this.esc(attachment.name)}</span>
                    <span class="file-chip-size">${this.esc(sizeLabel)}</span>
                </a>
            </div>`;
        }

        if (attachment.kind === 'video' || (attachment.mimeType || '').startsWith('video/')) {
            const shellClass = `discord-media-shell discord-media-shell-video${gifLike ? ' discord-media-shell-gif' : ''}${compact ? ' compact' : ''}`;
            // Форма рамки — по запомненному размеру: обычное видео получает рамку своей
            // пропорции (раньше всегда 16:9 — вертикальное шло с чёрными полями), GIF-ролик —
            // ширину и пропорцию через переменные (у .discord-media-shell-gif video width:
            // auto !important, до метаданных там 300×150 и строка прыгала).
            const knownVideo = this.knownMediaSize(src);
            let shellStyle = this.mediaShellStyle(src, { gifLike });
            let videoSizeAttrs = '';
            if (knownVideo && !gifLike) {
                const vw = Math.round(knownVideo.width);
                const vh = Math.round(knownVideo.height);
                shellStyle = ` style="${this.esc(this.videoShellCss(vw, vh))}"`;
            } else if (knownVideo && gifLike) {
                const vw = Math.round(knownVideo.width);
                const vh = Math.round(knownVideo.height);
                videoSizeAttrs = ` data-known-size="1" style="${this.esc(this.gifVideoCss(vw, vh))}"`;
            }
            // autoplay/loop/muted belong to gif-like clips only. They used to be
            // set unconditionally, so every ordinary video message in the window
            // decoded and looped at once, forever, whether or not anyone had
            // asked it to play — and, being muted by default, an actual video
            // also started silent. A real video now waits for the play button.
            const gifPlayback = gifLike ? ' autoplay loop muted' : '';
            // Обычное видео играет на месте; в просмотр на весь экран (media_viewer.js) его
            // открывает отдельная кнопка — клик по самому ролику у него play/pause. GIF-ролик
            // без панели открывается кликом по нему, как GIF-картинка.
            // Обычное видео в ленте — свой плеер (video_player.js) вместо системной панели.
            if (!compact && !gifLike) {
                return this.renderVideoPlayer({
                    src,
                    name: attachment.name,
                    shellClass,
                    shellStyle,
                    videoClass: 'media media-video',
                    videoAttrs: videoSizeAttrs,
                    posterSrc,
                });
            }
            const expandBtn = '';
            // Пока не загрузился первый кадр, видно размытый постер (is-lq снимает events.js).
            return `<div class="${shellClass}"${shellStyle}>
                <video class="media media-video${compact ? ' compact' : ''}${gifLike ? ' media-gif-like' : ''}${posterSrc ? ' is-lq' : ''}" data-gif-like="${gifLike ? '1' : '0'}" data-name="${this.esc(attachment.name)}" src="${this.esc(src)}"${posterSrc ? ` poster="${this.esc(posterSrc)}"` : ''}${videoSizeAttrs}${showControls ? ' controls' : ''}${gifPlayback} playsinline preload="${gifLike ? 'auto' : 'metadata'}"></video>${expandBtn}
            </div>`;
        }

        if (attachment.kind === 'gif' || attachment.mimeType === 'image/gif' || (attachment.mimeType || '').startsWith('image/')) {
            const gifClass = gifLike ? ' media-gif-like' : '';
            const shellGifClass = gifLike ? ' discord-media-shell-gif' : '';
            let shellStyle = this.mediaShellStyle(src, { gifLike });
            // width/height — пропорции до загрузки: и у рамки фото, и у GIF без рамки
            // (там размер задаёт сама картинка, и до загрузки она была 0×0).
            const known = this.knownMediaSize(src);
            let sizeAttrs = '';
            if (known) {
                const w = Math.round(known.width);
                const h = Math.round(known.height);
                // Ширина задаётся явно: пузырь подстраивается под содержимое, а CSS даёт
                // картинке width: 100% от него же — до загрузки ширину брать было неоткуда,
                // строка схлопывалась в полоску (26 px вместо 640) и прыгала при загрузке.
                // Натуральная ширина + max-width: 100% дают ровно ту ширину, что и после
                // загрузки. GIF без рамки — тот же предел, что в CSS (360 px / 72vw по
                // ширине, 340 px по высоте), иначе ограничение по высоте исказило бы рамку.
                const width = gifLike
                    ? `min(${w}px, 360px, 72vw, ${(340 * w / h).toFixed(1)}px)`
                    : `${w}px`;
                if (gifLike) {
                    sizeAttrs = ` width="${this.esc(String(w))}" height="${this.esc(String(h))}" style="width: ${this.esc(width)};"`;
                } else {
                    // Ширину держит рамка, а не <img>: пузырь с длинной подписью шире
                    // фото, и рамка с aspect-ratio растягивалась на весь пузырь —
                    // картинка стояла в углу высокой пустой коробки. Картинка (CSS
                    // width:100%) заполняет рамку целиком.
                    sizeAttrs = ` width="${this.esc(String(w))}" height="${this.esc(String(h))}"`;
                    shellStyle = ` style="aspect-ratio: ${w} / ${h}; width: ${w}px; max-width: 100%;"`;
                }
            }
            // Картинка из памяти (data:/blob:) — без ленивой загрузки и пониженного
            // приоритета: качать нечего, а «лениво» значило «нарисую, когда доскроллишь» —
            // фото проявлялись уже на экране.
            const inMemory = /^(blob|data):/i.test(src);
            const loadAttrs = inMemory ? '' : ' loading="lazy" decoding="async" fetchpriority="low"';
            return `<div class="discord-media-shell discord-media-shell-image${shellGifClass}${compact ? ' compact' : ''}"${shellStyle}>
                <img class="media media-img${compact ? ' compact' : ''}${gifClass}" src="${this.esc(src)}" alt="${this.esc(attachment.name)}"${sizeAttrs}${loadAttrs}>
            </div>`;
        }

        // Audio has no visual frame to preview, but it's the one remaining kind
        // that can still play inline rather than falling back to a download link.
        if (attachment.kind === 'audio' || (attachment.mimeType || '').startsWith('audio/')) {
            const sizeLabel = this.formatFileSize(attachment.size);
            // В ленте — свой плеер (media_player.js); в черновике — системный, как был.
            if (!compact) return this.renderAudioPlayer({ src, name: attachment.name, size: sizeLabel });
            return `<div class="media-audio${compact ? ' compact' : ''}">
                <audio class="media-audio-player" controls preload="metadata" src="${this.esc(src)}"></audio>
                <div class="media-audio-meta">
                    <span class="media-audio-name">${this.esc(attachment.name)}</span>
                    <span class="media-audio-size">${this.esc(sizeLabel)}</span>
                </div>
            </div>`;
        }

        // No format-specific preview (a .pdf, .docx, .zip, ...) — a neutral icon
        // carrying the extension stands in for one, same idea as Telegram/Slack's
        // file glyphs, so the type is readable at a glance instead of only in the
        // filename text.
        // Расширение — в строке под именем, а не в иконке: «PDF · 117 KB».
        const extLabel = this.fileExtensionLabel(attachment.name);
        const sizeLabel = [extLabel, this.formatFileSize(attachment.size)].filter(Boolean).join(' · ');
        const fileIcon = this.renderFileIcon(attachment.name);
        if (compact) {
            // No name here: this is only ever used by the draft-attachment
            // thumbnail, which already prints the filename underneath
            // (.draft-att-name) — repeating it inside the chip too just wrapped
            // ugly in the narrow thumbnail.
            return `<a class="file-chip${compact ? ' compact' : ''}" href="${this.esc(src)}" download="${this.esc(attachment.name)}">
                ${fileIcon}
                <span class="file-chip-size">${this.esc(sizeLabel)}</span>
            </a>`;
        }

        return `<a class="file-message" href="${this.esc(src)}" download="${this.esc(attachment.name)}">
            ${fileIcon}
            <span class="file-message-info">
                <span class="file-message-name">${this.esc(attachment.name)}</span>
                <span class="file-message-size">${this.esc(sizeLabel)}</span>
            </span>
        </a>`;
    }
});

// Расширения по категориям иконки файла (fileIconCategory). Порядок важен только для
// расширений, которых нет в двух группах сразу, — таких нет.
ZaliInterface.FILE_ICON_GROUPS = {
    pdf: ['pdf'],
    doc: ['doc', 'docx', 'odt', 'rtf', 'pages', 'wpd'],
    sheet: ['xls', 'xlsx', 'xlsm', 'ods', 'csv', 'tsv', 'numbers'],
    slides: ['ppt', 'pptx', 'odp', 'key'],
    archive: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'lz', 'cab', 'iso'],
    audio: ['mp3', 'wav', 'ogg', 'oga', 'opus', 'flac', 'm4a', 'aac', 'wma', 'aiff', 'mid', 'midi'],
    video: ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'wmv', 'flv', '3gp', 'mpg', 'mpeg'],
    image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'bmp', 'tif', 'tiff', 'svg', 'ico', 'psd', 'ai', 'raw', 'avif', 'fig', 'sketch'],
    code: ['js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'rs', 'swift', 'kt', 'java', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'go', 'rb', 'php', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'lua', 'sql', 'json', 'xml', 'yml', 'yaml', 'toml', 'ini', 'html', 'htm', 'css', 'scss', 'vue', 'dart', 'r', 'pl', 'gradle', 'cmake', 'make', 'ipynb'],
    text: ['txt', 'md', 'log', 'nfo', 'srt', 'vtt', 'tex', 'conf', 'cfg'],
    app: ['exe', 'msi', 'apk', 'aab', 'dmg', 'pkg', 'app', 'deb', 'rpm', 'appimage', 'ipa', 'jar', 'dll', 'so', 'dylib', 'bin'],
    book: ['epub', 'fb2', 'mobi', 'azw', 'azw3', 'djvu', 'cbz', 'cbr'],
    font: ['ttf', 'otf', 'woff', 'woff2', 'eot'],
    secure: ['pem', 'crt', 'cer', 'der', 'p12', 'pfx', 'gpg', 'asc', 'sig', 'kdbx', 'ovpn', 'pub'],
    contact: ['vcf', 'ics'],
    torrent: ['torrent', 'magnet'],
    // Свой формат — знак логотипа (brand/logo), а не коробка архива: это переписка, а не просто сжатые файлы.
    zali: ['zali'],
    model: ['stl', 'obj', 'fbx', 'blend', 'gltf', 'glb', '3mf', 'step', 'stp', 'dwg', 'dxf'],
};

// Глифы иконок: сетка 24, обводка currentColor 1.8, круглые концы. Все вписаны в одно
// поле ~16×18 по центру (12, 12): документы — лист с загнутым углом, у каждого типа свой
// знак на листе или свой предмет. Расширение не рисуется в иконке — оно в строке под
// именем («PDF · 117 KB»): текст разной длины в квадрате 44 ломал компоновку.
ZaliInterface.FILE_ICON_GLYPHS = {
    file: '<path d="M14 3H7.5A1.5 1.5 0 0 0 6 4.5v15A1.5 1.5 0 0 0 7.5 21h9a1.5 1.5 0 0 0 1.5-1.5V7z"/><path d="M14 3v4h4"/>',
    pdf: '<path d="M14 3H7.5A1.5 1.5 0 0 0 6 4.5v15A1.5 1.5 0 0 0 7.5 21h9a1.5 1.5 0 0 0 1.5-1.5V7z"/><path d="M14 3v4h4"/><path d="M9.2 17.5 12 10.5l2.8 7M10.2 15.2h3.6"/>',
    doc: '<path d="M14 3H7.5A1.5 1.5 0 0 0 6 4.5v15A1.5 1.5 0 0 0 7.5 21h9a1.5 1.5 0 0 0 1.5-1.5V7z"/><path d="M14 3v4h4"/><path d="M9 11.5h6M9 14.5h6M9 17.5h3.5"/>',
    text: '<path d="M14 3H7.5A1.5 1.5 0 0 0 6 4.5v15A1.5 1.5 0 0 0 7.5 21h9a1.5 1.5 0 0 0 1.5-1.5V7z"/><path d="M14 3v4h4"/><path d="M9 12.5h6M9 15.5h4"/>',
    sheet: '<rect x="4.5" y="4.5" width="15" height="15" rx="2.5"/><path d="M4.5 9.5h15M4.5 14.5h15M10 9.5v10"/>',
    slides: '<rect x="3.5" y="4.5" width="17" height="11.5" rx="2"/><path d="M12 16v3.5M8.5 19.5h7"/><path d="M8 12.5l2.5-2.5 2 2 3.5-3.5"/>',
    archive: '<rect x="4" y="4.5" width="16" height="4.5" rx="1.2"/><path d="M5.5 9v9a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V9"/><path d="M10 13h4"/>',
    audio: '<path d="M9.5 17.5V6.5l9-2v11"/><circle cx="7.3" cy="17.5" r="2.2"/><circle cx="16.3" cy="15.5" r="2.2"/>',
    video: '<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"/><path d="M10.5 9.4v5.2l4.2-2.6z" fill="currentColor"/>',
    image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="9.5" r="1.6"/><path d="M4 17.5l4.8-4.3 3.4 3 3-2.6 4.8 4.2"/>',
    code: '<path d="M8.5 7.5 4 12l4.5 4.5M15.5 7.5 20 12l-4.5 4.5M13.3 5.5l-2.6 13"/>',
    app: '<rect x="4.5" y="4.5" width="6.2" height="6.2" rx="1.8"/><rect x="13.3" y="4.5" width="6.2" height="6.2" rx="1.8"/><rect x="4.5" y="13.3" width="6.2" height="6.2" rx="1.8"/><rect x="13.3" y="13.3" width="6.2" height="6.2" rx="1.8"/>',
    book: '<path d="M5 5.5c2.5-1.3 5-1.3 7 .5 2-1.8 4.5-1.8 7-.5v13c-2.5-1.3-5-1.3-7 .5-2-1.8-4.5-1.8-7-.5z"/><path d="M12 6v13"/>',
    font: '<path d="M4 18.5 8.5 6l4.5 12.5M5.7 14h5.6"/><path d="M19.5 11.5v7M19.5 13.5c-.4-1.3-1.4-2-2.6-2-1.6 0-2.9 1.5-2.9 3.5s1.3 3.5 2.9 3.5c1.2 0 2.2-.7 2.6-2"/>',
    secure: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5M12 14.5v2"/>',
    contact: '<rect x="4" y="4.5" width="16" height="15" rx="2.5"/><circle cx="12" cy="10.5" r="2.5"/><path d="M7.5 17c.8-1.8 2.5-2.8 4.5-2.8s3.7 1 4.5 2.8"/>',
    torrent: '<path d="M12 4v10.5M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19.5h14"/>',
    model: '<path d="M12 3.5 19.5 7.5v9L12 20.5 4.5 16.5v-9z"/><path d="M4.5 7.5 12 11.5l7.5-4M12 11.5v9"/>',
    // Свой формат: тот же лист, что у pdf/doc/text, и на нём Z логотипа — как «A» у PDF.
    zali: '<path d="M14 3H7.5A1.5 1.5 0 0 0 6 4.5v15A1.5 1.5 0 0 0 7.5 21h9a1.5 1.5 0 0 0 1.5-1.5V7z"/><path d="M14 3v4h4"/><path d="M9.3 11h5.4l-5.4 6.5h5.4"/>',
};

// Оптическая поправка значков (сетка 24): рамка каждого — по центру, но «вес» нарисованного
// у части смещён (черта под стрелкой, тяжёлый низ замка, головки нот), и на глаз они
// сидели не по центру квадрата. Сдвиг — 60 % от смещения центра масс штриха
// (полный сдвиг перекомпенсирует); меньше 0,3 — не трогаем.
ZaliInterface.FILE_ICON_NUDGE = { pdf: [0, -0.2], doc: [0, -0.2], zali: [0, -0.2], slides: [0, 0.3], archive: [0, 0.5], audio: [-0.5, -0.3], image: [0.2, -0.2], font: [0, -1.0], secure: [0, -0.8], torrent: [0, -1.3] };

// Потолок одного сообщения совпадает с MAX_UPLOAD_BYTES прода (100 МиБ). Резерв — на
// JSON-метаданные, шифрование и multipart-обвязку поверх самих байтов файлов.
ZaliInterface.MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
ZaliInterface.UPLOAD_ENVELOPE_RESERVE_BYTES = 1024 * 1024;
ZaliInterface.PHONE_INLINE_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024; // = INLINE_ATTACHMENT_MAX_BYTES в NativeBridge.kt
// Адреса видео из нативного кеша (playback.rs, MediaPlayback.swift, MediaPlayback.kt): токен — 32 hex.
// Вне этих форм ответ оболочки DOWNLOAD_MESSAGE_ATTACHMENT (mode play) не принимается.
ZaliInterface.NATIVE_PLAYBACK_URL = /^(\/media\/[0-9a-f]{32}|zali-media:\/\/media\/[0-9a-f]{32}|https:\/\/zali-media\.invalid\/[0-9a-f]{32})$/i;
// Файлы крупнее порога уходят в оболочку кусками (STAGE_ATTACHMENT); меньшие — data:-строкой, как раньше.
ZaliInterface.STAGE_THRESHOLD_BYTES = 4 * 1024 * 1024;
ZaliInterface.STAGE_CHUNK_BYTES = 1024 * 1024;
