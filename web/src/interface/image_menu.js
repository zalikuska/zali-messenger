// --- ZaliInterface: контекстное меню картинки из ленты. ---
// Часть класса ZaliInterface (см. web/src/interface.js). ПКМ по фото в сообщении
// открывает это меню, а не меню реакций: копировать можно сразу, не разворачивая
// картинку. Пункты: открыть в просмотре, скопировать изображение, сохранить как.
ZaliMixin(ZaliInterface, class {

    closeImageContextMenu() {
        document.getElementById('imageContextMenu')?.remove();
        if (this._imageMenuOutside) {
            document.removeEventListener('pointerdown', this._imageMenuOutside, true);
            document.removeEventListener('contextmenu', this._imageMenuOutside, true);
            this._imageMenuOutside = null;
        }
        if (this._imageMenuKey) {
            document.removeEventListener('keydown', this._imageMenuKey, true);
            this._imageMenuKey = null;
        }
    }

    /** Картинка из ленты: `img` — элемент `img.media-img` внутри сообщения. */
    openImageContextMenu(img, x, y) {
        this.closeImageContextMenu();
        const src = img.currentSrc || img.src;
        if (!src) return;
        const name = img.getAttribute('alt') || 'image';
        const menu = document.createElement('div');
        menu.id = 'imageContextMenu';
        menu.className = 'peer-context-menu';
        menu.setAttribute('role', 'menu');
        menu.tabIndex = -1;
        menu.innerHTML = `
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="open">
                ${this.uiIcon('eye')}<span>Открыть</span>
            </button>
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="copy">
                ${this.uiIcon('copy')}<span>Копировать изображение</span>
            </button>
            <button type="button" class="peer-context-menu-item" role="menuitem" data-action="save">
                <span>Сохранить как…</span>
            </button>`;
        document.body.appendChild(menu);

        // Разворачивается от курсора и не уходит за край окна — как меню собеседника.
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        const pad = 8;
        const flipX = x + width + pad > window.innerWidth && x - width > pad;
        const flipY = y + height + pad > window.innerHeight && y - height > pad;
        const left = Math.max(pad, Math.min(flipX ? x - width : x, window.innerWidth - width - pad));
        const top = Math.max(pad, Math.min(flipY ? y - height : y, window.innerHeight - height - pad));
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;

        menu.querySelector('[data-action="open"]')?.addEventListener('click', () => {
            this.closeImageContextMenu();
            this.openMediaViewer(src, name);
        });
        menu.querySelector('[data-action="copy"]')?.addEventListener('click', () => {
            this.closeImageContextMenu();
            void this.copyImageToClipboard(src);
        });
        menu.querySelector('[data-action="save"]')?.addEventListener('click', () => {
            this.closeImageContextMenu();
            void this.downloadAttachmentFromHref?.(src, name);
        });

        this._imageMenuOutside = (event) => {
            if (!menu.contains(event.target)) this.closeImageContextMenu();
        };
        this._imageMenuKey = (event) => {
            if (event.key === 'Escape') this.closeImageContextMenu();
        };
        // Открытие того же меню тем же кликом не должно сразу его закрыть.
        setTimeout(() => {
            document.addEventListener('pointerdown', this._imageMenuOutside, true);
            document.addEventListener('contextmenu', this._imageMenuOutside, true);
            document.addEventListener('keydown', this._imageMenuKey, true);
        }, 0);
        window.addEventListener('blur', this.closeImageContextMenu.bind(this), { once: true });
        menu.querySelector('.peer-context-menu-item')?.focus?.({ preventScroll: true });
    }

    /** Копирует картинку как PNG в буфер обмена. Не получилось — пишет в журнал. */
    async copyImageToClipboard(src) {
        let ok = false;
        try {
            if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('no-clipboard-image');
            const blob = await (await fetch(src)).blob();
            let png = blob;
            if (blob.type !== 'image/png') {
                // Буфер обмена принимает PNG: перекодируем через канвас.
                const bitmap = await createImageBitmap(blob);
                const canvas = document.createElement('canvas');
                canvas.width = bitmap.width;
                canvas.height = bitmap.height;
                canvas.getContext('2d').drawImage(bitmap, 0, 0);
                png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
                bitmap.close?.();
                if (!png) throw new Error('png-encode-failed');
            }
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
            ok = true;
        } catch (e) {
            ok = false;
        }
        this.addLogEntry({
            type: ok ? 'SUCCESS' : 'WARN',
            msg: ok ? 'Изображение скопировано' : 'Не удалось скопировать изображение',
            ts: new Date().toLocaleTimeString(),
        });
        return ok;
    }
});
