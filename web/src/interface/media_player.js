// --- ZaliInterface: свои плееры видео и аудио в ленте. ---
// Вложения-видео (не GIF-ролики) и аудио рисуются без системных controls: панель у
// каждой оболочки своя (WebKit, WebView2, Android) — серая капсула поверх лаймового
// облачка или кадра. Видео — в языке просмотра на весь экран (media_viewer.js):
// плавающая тёмная плашка снизу, большая круглая кнопка по центру, белые ползунки
// .mv-range. Аудио — плитка файла: слева крупный play без подложки, справа имя,
// перемотка, время и скорость.
//
// Разметку дают renderVideoPlayer()/renderAudioPlayer() (их зовёт
// renderAttachmentPreview), поведение — один набор слушателей на документе: строки
// ленты пересобираются (patchListRows), и привязка к элементам терялась бы. Медиа-
// события не всплывают — они ловятся на фазе перехвата.
//
// Состояние — классами на корне `[data-mp]`: is-started, is-playing, is-waiting,
// is-ended, is-muted, is-error, is-active (недавнее движение — плашка видна у видео),
// is-seeking (тянут ползунок).
ZaliMixin(ZaliInterface, class {

    mediaPlayerIcon(name) {
        const solid = {
            play: '<path d="M8 5.2v13.6a.6.6 0 0 0 .92.5l10.6-6.8a.6.6 0 0 0 0-1L8.92 4.7A.6.6 0 0 0 8 5.2z" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
            pause: '<rect x="6.5" y="5" width="4" height="14" rx="1.3" fill="currentColor"/><rect x="13.5" y="5" width="4" height="14" rx="1.3" fill="currentColor"/>',
        };
        const line = {
            volume: '<path d="M4 9.5v5h3.5l4.5 4v-13l-4.5 4z"/><path d="M15.6 9.2a4 4 0 0 1 0 5.6M18.3 6.6a7.8 7.8 0 0 1 0 10.8"/>',
            muted: '<path d="M4 9.5v5h3.5l4.5 4v-13l-4.5 4z"/><path d="M16 9.6l4.6 4.8M20.6 9.6 16 14.4"/>',
            expand: '<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>',
        };
        if (solid[name]) return `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${solid[name]}</svg>`;
        return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${line[name] || ''}</svg>`;
    }

    renderVideoPlayer({ src, name, shellClass, shellStyle, videoClass, videoAttrs, posterSrc = '' }) {
        const ic = (n) => this.mediaPlayerIcon(n);
        const fileName = name || 'video';
        return `<div class="${this.esc(shellClass)} vp" data-mp="video"${shellStyle}>
                <video class="${this.esc(videoClass)}${posterSrc ? ' is-lq' : ''}" data-gif-like="0" data-name="${this.esc(fileName)}" src="${this.esc(src)}"${posterSrc ? ` poster="${this.esc(posterSrc)}"` : ''}${videoAttrs} playsinline preload="metadata"></video>
                <button type="button" class="vp-big" data-mp-toggle aria-label="Воспроизвести">${ic('play')}</button>
                <span class="vp-spinner" aria-hidden="true"></span>
                <span class="vp-badge" data-mp-badge aria-hidden="true"></span>
                <div class="vp-dock" role="toolbar" aria-label="Плеер">
                    <button type="button" class="mp-btn" data-mp-toggle aria-label="Воспроизвести"><span class="mp-ic-play">${ic('play')}</span><span class="mp-ic-pause">${ic('pause')}</span></button>
                    <span class="mp-time mp-time-cur" data-mp-cur>0:00</span>
                    <input type="range" class="mv-range mp-seek" min="0" max="1000" step="1" value="0" aria-label="Перемотка">
                    <span class="mp-time mp-time-dur" data-mp-dur>0:00</span>
                    <span class="vp-sep vp-sep-vol" aria-hidden="true"></span>
                    <button type="button" class="mp-btn" data-mp-mute aria-label="Выключить звук"><span class="mp-ic-vol">${ic('volume')}</span><span class="mp-ic-muted">${ic('muted')}</span></button>
                    <input type="range" class="mv-range mp-vol" min="0" max="100" step="1" value="100" aria-label="Громкость">
                    <button type="button" class="mp-btn" data-media-expand aria-label="Открыть в просмотре" title="Открыть в просмотре">${ic('expand')}</button>
                </div>
            </div>`;
    }

    renderAudioPlayer({ src, name, size }) {
        const ic = (n) => this.mediaPlayerIcon(n);
        return `<div class="media-audio ap" data-mp="audio">
                <audio class="media-audio-player" preload="metadata" src="${this.esc(src)}"></audio>
                <button type="button" class="ap-play" data-mp-toggle aria-label="Воспроизвести"><span class="mp-ic-play">${ic('play')}</span><span class="mp-ic-pause">${ic('pause')}</span></button>
                <div class="ap-body">
                    <div class="ap-head">
                        <span class="media-audio-name">${this.esc(name || 'audio')}</span>
                        <span class="media-audio-size">${this.esc(size || '')}</span>
                        <button type="button" class="ap-rate" data-mp-rate aria-label="Скорость воспроизведения">1×</button>
                    </div>
                    <div class="ap-row">
                        <span class="mp-time ap-time ap-time-cur" data-mp-cur>0:00</span>
                        <input type="range" class="ap-seek mp-seek" min="0" max="1000" step="1" value="0" aria-label="Перемотка">
                        <span class="mp-time ap-time ap-time-dur" data-mp-dur>0:00</span>
                    </div>
                </div>
            </div>`;
    }

    formatMediaTime(seconds) {
        const total = Math.max(0, Math.floor(Number(seconds) || 0));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = String(total % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
    }

    setupMediaPlayer() {
        if (this._mediaPlayerReady) return;
        this._mediaPlayerReady = true;
        const rootOf = (el) => el?.closest?.('[data-mp]') || null;
        const mediaOf = (root) => root?.querySelector(':scope > video, :scope > audio') || null;
        const fill = (range, value) => {
            const max = Number(range.max) || 1;
            range.style.setProperty('--p', `${Math.min(100, Math.max(0, (value / max) * 100)).toFixed(2)}%`);
        };

        const paintTime = (root, media) => {
            const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
            const current = media.currentTime || 0;
            const cur = root.querySelector('[data-mp-cur]');
            const dur = root.querySelector('[data-mp-dur]');
            const curLabel = this.formatMediaTime(current);
            const durLabel = this.formatMediaTime(duration);
            if (cur && cur.textContent !== curLabel) cur.textContent = curLabel;
            if (dur && dur.textContent !== durLabel) dur.textContent = durLabel;
            const badge = root.querySelector('[data-mp-badge]');
            const badgeLabel = duration ? durLabel : '';
            if (badge && badge.textContent !== badgeLabel) badge.textContent = badgeLabel;
            const seek = root.querySelector('.mp-seek');
            if (seek && !root.classList.contains('is-seeking')) {
                const value = duration ? Math.round((current / duration) * 1000) : 0;
                if (seek.value !== String(value)) seek.value = String(value);
                fill(seek, value);
                seek.setAttribute('aria-valuetext', `${curLabel} из ${durLabel}`);
            }
        };
        const paintState = (root, media) => {
            const playing = !media.paused && !media.ended;
            root.classList.toggle('is-playing', playing);
            root.classList.toggle('is-ended', !!media.ended);
            const muted = !!media.muted || media.volume === 0;
            root.classList.toggle('is-muted', muted);
            const label = playing ? 'Пауза' : 'Воспроизвести';
            root.querySelectorAll('[data-mp-toggle]').forEach(btn => btn.setAttribute('aria-label', label));
            const mute = root.querySelector('[data-mp-mute]');
            if (mute) mute.setAttribute('aria-label', muted ? 'Включить звук' : 'Выключить звук');
            const vol = root.querySelector('.mp-vol');
            if (vol) {
                const value = Math.round((media.muted ? 0 : media.volume) * 100);
                vol.value = String(value);
                fill(vol, value);
            }
            const rate = root.querySelector('[data-mp-rate]');
            if (rate) rate.textContent = `${String(media.playbackRate || 1).replace('.', ',')}×`;
        };
        // Плавная полоса: timeupdate — 4 раза в секунду, для перемотки мало.
        const frames = new WeakMap();
        const tick = (root, media) => {
            if (media.paused || media.ended || !media.isConnected) {
                frames.delete(media);
                return;
            }
            paintTime(root, media);
            frames.set(media, requestAnimationFrame(() => tick(root, media)));
        };
        // Плашка видео прячется через 2,5 с без движения, пока ролик играет.
        const hideTimers = new WeakMap();
        const poke = (root) => {
            if (root.dataset.mp !== 'video') return;
            root.classList.add('is-active');
            clearTimeout(hideTimers.get(root));
            hideTimers.set(root, setTimeout(() => {
                if (!root.classList.contains('is-seeking')) root.classList.remove('is-active');
            }, 2500));
        };

        const onMediaEvent = (event) => {
            const media = event.target;
            if (!(media instanceof HTMLMediaElement)) return;
            const root = rootOf(media);
            if (!root || mediaOf(root) !== media) return;
            switch (event.type) {
                case 'loadedmetadata':
                    // webm из MediaRecorder (запись в браузере) приходит без длительности:
                    // duration = Infinity, перемотка не работает. Прыжок за конец заставляет
                    // браузер дочитать файл и узнать длительность; затем — в начало.
                    if (media.duration === Infinity && !media.dataset.mpProbe) {
                        media.dataset.mpProbe = '1';
                        try { media.currentTime = 1e101; } catch (e) {}
                    }
                    break;
                case 'durationchange':
                    if (media.dataset.mpProbe === '1' && Number.isFinite(media.duration)) {
                        media.dataset.mpProbe = 'done';
                        try { media.currentTime = 0; } catch (e) {}
                    }
                    break;
                case 'play':
                    // Один звук за раз: запуск ставит на паузу остальные плееры ленты.
                    document.querySelectorAll('[data-mp] > video, [data-mp] > audio').forEach(other => {
                        if (other !== media && !other.paused) other.pause();
                    });
                    root.classList.add('is-started');
                    root.classList.remove('is-error');
                    poke(root);
                    if (!frames.has(media)) tick(root, media);
                    break;
                case 'waiting':
                    root.classList.add('is-waiting');
                    break;
                case 'playing':
                case 'canplay':
                case 'seeked':
                    root.classList.remove('is-waiting');
                    break;
                case 'error':
                    root.classList.add('is-error');
                    root.classList.remove('is-waiting');
                    break;
                default:
                    break;
            }
            paintState(root, media);
            paintTime(root, media);
        };
        ['loadedmetadata', 'durationchange', 'timeupdate', 'play', 'pause', 'ended',
            'volumechange', 'ratechange', 'waiting', 'playing', 'canplay', 'seeked', 'error']
            .forEach(type => document.addEventListener(type, onMediaEvent, true));

        const toggle = (media) => {
            if (media.paused || media.ended) {
                if (media.ended) media.currentTime = 0;
                const run = media.play();
                if (run?.catch) run.catch(() => {});
            } else {
                media.pause();
            }
        };

        document.addEventListener('click', (event) => {
            const target = event.target;
            const root = rootOf(target);
            if (!root || !root.closest('#msgs')) return;
            const media = mediaOf(root);
            if (!media || root.closest('.is-reporting')) return;
            if (target.closest('[data-media-expand]') || target.closest('input[type="range"]')) return;
            poke(root);
            if (target.closest('[data-mp-mute]')) {
                if (!media.muted && media.volume === 0) media.volume = 0.6;
                else media.muted = !media.muted;
                if (!media.muted && media.volume === 0) media.volume = 0.6;
            } else if (target.closest('[data-mp-rate]')) {
                const rates = [1, 1.5, 2, 0.5];
                media.playbackRate = rates[(rates.indexOf(media.playbackRate) + 1) % rates.length] || 1;
            } else if (target.closest('[data-mp-toggle]') || target === media) {
                // Касание по кадру, пока плашка спрятана, сначала только показывает её.
                if (target === media && event.pointerType === 'touch' && root.classList.contains('is-playing') && !root.dataset.mpWasActive) return;
                toggle(media);
            } else {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
        });

        // Ползунки — обычные <input type="range"> (клавиатура, доступность, касание даром).
        document.addEventListener('input', (event) => {
            const range = event.target;
            if (!(range instanceof HTMLInputElement) || range.type !== 'range') return;
            const root = rootOf(range);
            const media = mediaOf(root);
            if (!media) return;
            poke(root);
            if (range.classList.contains('mp-seek')) {
                root.classList.add('is-seeking');
                fill(range, Number(range.value));
                if (Number.isFinite(media.duration) && media.duration > 0) {
                    media.currentTime = (Number(range.value) / 1000) * media.duration;
                    const cur = root.querySelector('[data-mp-cur]');
                    if (cur) cur.textContent = this.formatMediaTime(media.currentTime);
                }
            } else if (range.classList.contains('mp-vol')) {
                const v = Number(range.value) / 100;
                media.volume = v;
                media.muted = v === 0;
                fill(range, Number(range.value));
            }
        });
        document.addEventListener('change', (event) => {
            const range = event.target;
            if (!(range instanceof HTMLInputElement) || !range.classList.contains('mp-seek')) return;
            const root = rootOf(range);
            const media = mediaOf(root);
            if (!root || !media) return;
            root.classList.remove('is-seeking');
            paintTime(root, media);
        });

        document.addEventListener('pointerdown', (event) => {
            const root = rootOf(event.target);
            if (!root) return;
            if (root.classList.contains('is-active')) root.dataset.mpWasActive = '1';
            else delete root.dataset.mpWasActive;
            poke(root);
        });
        document.addEventListener('pointermove', (event) => {
            if (event.pointerType === 'touch') return;
            const root = rootOf(event.target);
            if (root) poke(root);
        }, { passive: true });

        // Ползунки и кнопки плеера не отдают стрелки и пробел ленте (выбор сообщения).
        document.addEventListener('keydown', (event) => {
            const root = rootOf(event.target);
            if (!root || !event.target.matches?.('input[type="range"], button')) return;
            if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End' || event.key === ' ') {
                event.stopPropagation();
                poke(root);
            }
        }, true);
    }
});
