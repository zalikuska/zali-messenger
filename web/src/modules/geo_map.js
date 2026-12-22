(function () {
    'use strict';

    /**
     * window.ZaliGeoMap — лёгкая «скользящая» карта для вкладки «Карта» (interface/geo_view.js).
     *
     * Своя, а не Leaflet: тайлы идут через наш API с авторизацией (`/api/geo/tiles`, server/src/geo.rs),
     * то есть не через <img src>, а через `loadTile` → blob:-адрес — так одинаково во всех четырёх
     * оболочках (в нативных запрос идёт мостом API_REQUEST). Нужно немного: веб-меркатор, тайлы
     * 256 px, дробный зум (пока зум между уровнями, тайлы ближайшего уровня растянуты), сдвиг
     * пальцем/мышью с инерцией, зум колесом, щипком, двойным щелчком и кнопками, маркеры — DOM-узлы
     * поверх карты.
     *
     * Кадр движения стоит дёшево и на слабом железе (замер — perf-скрипт в истории задачи, CPU ×6):
     *  - тайлы уровня лежат в своём слое `.gm-level` и расставлены один раз; сдвиг и дробный зум —
     *    одна запись `transform` слоя, без раскладки и перерисовки самих тайлов;
     *  - маркеры двигаются слоем `.gm-overlay` целиком; каждый переставляется, только когда сменился
     *    зум или маркер; масштаб для кругов точности (`--gm-mpp`) пишется один раз на слой;
     *  - линии (следы) рисуются на холсте с полями один раз и дальше только сдвигаются/растягиваются;
     *    перерисовка — когда жест закончился, поля кончились или данные поменялись (`invalidatePaths`);
     *  - тайлы заказываются очередью (не больше `MAX_INFLIGHT` сразу, ближние к центру первыми,
     *    ушедшие с экрана не заказываются), во время зума колесом/щипком — только после паузы;
     *    тайлы, уже лежащие в памяти (`peekTile`), ставятся сразу, мимо очереди;
     *  - новый уровень невидим, пока все его тайлы на экране не загружены и не раскодированы, и
     *    проявляется целиком одним переходом прозрачности слоя (композитор, не перерисовка) поверх
     *    прежнего; прежний убирается после перехода. Не дождались за `REVEAL_WAIT_MS` (медленная
     *    сеть) — проявляется что есть, остальные тайлы проявляются по одному;
     *  - тёмная подложка — фильтр на каждом тайле (рисуется раз, при растеризации), а не на
     *    движущемся слое (тогда его пересчитывали бы на каждом кадре).
     *
     * Пока тайлы нового уровня не пришли, под ними остаются тайлы прежнего (растянутые), а не
     * пустота: зум не «мигает».
     *
     * Векторная подложка (`options.vector`, 2026-12-19). Растровые тайлы OSM рассчитаны на обычный
     * экран: на Retina и при дробном зуме подписи мылятся. Если сервер отдаёт векторную подложку
     * (OpenFreeMap через `/api/geo/vt|glyphs|sprite`) и есть WebGL, под маркерами рисует MapLibre
     * (`.gm-vector`), а растровые уровни не заказываются вовсе. Камера, жесты, маркеры и следы —
     * по-прежнему наши: MapLibre неинтерактивен, каждый кадр получает `jumpTo` и рисует синхронно
     * (`redraw`), поэтому подложка и DOM-маркеры не расходятся ни на кадр. Масштаб MapLibre на
     * единицу меньше нашего: у него мир из тайлов 512 px. Не загрузился за `VECTOR_WAIT_MS`,
     * нет WebGL, потерян контекст — растр, как раньше.
     */
    if (typeof window === 'undefined') return;

    const TILE = 256;
    const MIN_ZOOM = 2;
    const MAX_ZOOM = 19;
    const MAX_LAT = 85.05112878;
    /** Одновременных запросов тайлов: больше — очередь (через мост оболочки каждый запрос недёшев). */
    const MAX_INFLIGHT = 6;
    /** Сколько тайлов вокруг экрана текущего уровня держать, прежде чем убрать (сдвиг туда-обратно). */
    const KEEP_TILES = 1;
    /** Зум колесом/щипком: новые тайлы заказываются после такой паузы, а не на каждом уровне по пути. */
    const ZOOM_SETTLE_MS = 160;
    /** Постоянная времени доводки зума колесом мыши: ~95 % пути за 3τ. */
    const WHEEL_EASE_MS = 70;
    /** Доводка дробного масштаба до целого после колеса/щипка. */
    const SNAP_MS = 200;
    /** Поля холста линий: на столько CSS-пикселей можно сдвинуть карту без перерисовки следов. */
    const PATH_MARGIN = 160;
    /** Сколько ждать загрузки всех тайлов нового уровня, прежде чем проявить то, что есть. */
    const REVEAL_WAIT_MS = 900;
    /** Переход прозрачности нового уровня (совпадает с `.gm-level` в style.css). */
    const REVEAL_FADE_MS = 220;
    /** Сколько ждать раскодирования тайла после загрузки: в скрытой вкладке decode() может не завершиться. */
    const DECODE_WAIT_MS = 400;
    /** Столько ждём первую отрисовку векторной подложки, потом — растр. */
    const VECTOR_WAIT_MS = 8000;
    /** Потолок пикселей холста линий (≈ 16 МБ): на телефоне с DPR 3 холст иначе весил бы сотни МБ. */
    const PATH_MAX_PIXELS = 4_000_000;

    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const now = () => performance.now();

    function project(lat, lon, zoom) {
        const size = TILE * Math.pow(2, zoom);
        const s = Math.sin(clamp(lat, -MAX_LAT, MAX_LAT) * Math.PI / 180);
        return {
            x: (lon + 180) / 360 * size,
            y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * size,
        };
    }

    function unproject(x, y, zoom) {
        const size = TILE * Math.pow(2, zoom);
        const lon = x / size * 360 - 180;
        const n = Math.PI - 2 * Math.PI * y / size;
        const lat = 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
        return { lat, lon: ((lon + 540) % 360) - 180 };
    }

    /** Расстояние в метрах (гаверсинус). */
    function distance(a, b) {
        const R = 6371000;
        const toRad = Math.PI / 180;
        const dLat = (b.lat - a.lat) * toRad;
        const dLon = (b.lon - a.lon) * toRad;
        const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2;
        return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
    }

    /** Записать стиль, только если значение другое: запись того же значения тоже инвалидирует стиль. */
    function setStyle(el, prop, value) {
        const cache = el.__gmStyle || (el.__gmStyle = {});
        if (cache[prop] === value) return;
        cache[prop] = value;
        if (prop.startsWith('--')) el.style.setProperty(prop, value);
        else el.style[prop] = value;
    }

    class GeoMap {
        /**
         * @param {HTMLElement} root  пустой контейнер карты
         * @param {{loadTile: (z:number,x:number,y:number)=>Promise<string|null>, onViewChange?: Function,
         *          onMapClick?: Function, center?: {lat:number, lon:number}, zoom?: number}} options
         */
        constructor(root, options = {}) {
            this.root = root;
            this.loadTile = options.loadTile;
            /** Синхронно: адрес тайла, если он уже в памяти, иначе null. */
            this.peekTile = options.peekTile || null;
            this.onViewChange = options.onViewChange || null;
            this.onMapClick = options.onMapClick || null;
            /** Не рисовать сейчас: 'hidden' — карту не видно, 'busy' — экран едет, '' — можно. */
            this.paused = options.paused || null;
            this.center = options.center || { lat: 55.751244, lon: 37.618423 };
            this.zoom = clamp(options.zoom ?? 11, MIN_ZOOM, MAX_ZOOM);
            this.width = 0;
            this.height = 0;
            this.levels = new Map();     // уровень → {el, ax, ay, tiles: Map(ключ → тайл)}
            this.backLevel = null;       // уровень, который держим под текущим, пока тот грузится
            this.markers = new Map();    // id → {lat, lon, el, x, y}
            this.pointers = new Map();
            this.anim = null;
            this.raf = 0;
            this.destroyed = false;
            this.queue = [];             // тайлы, ждущие запроса
            this.inflight = 0;
            this.zoomQuietAt = 0;        // до этого момента зум «в движении» (колесо, щипок)
            this.targetLevel = null;     // уровень, к которому едет анимация (его тайлы можно грузить сразу)
            this.placed = null;          // {cx, cy, zoom}: кадр, в котором расставлены маркеры
            this.markersDirty = true;
            this.rect = null;
            /** 'raster' | 'pending' (ждём векторную, растр не заказываем) | 'vector'. */
            this.basemap = 'raster';
            this.vector = null;          // {el, ml, camera}
            this.onBasemap = options.onBasemap || null;

            root.classList.add('gm-map');
            root.innerHTML = '<div class="gm-tiles" aria-hidden="true"></div><canvas class="gm-paths" aria-hidden="true" width="1" height="1"></canvas><div class="gm-overlay"></div>';
            this.tilesEl = root.firstElementChild;
            this.pathsEl = root.children[1];
            this.overlayEl = root.lastElementChild;
            /** Рисовалка линий (следы): fn({ctx, width, height, zoom, originX, originY}) → нарисовала ли что-то. */
            this.pathRenderer = null;
            this.pathFrame = null;       // {zoom, ox, oy}: в каком виде нарисован холст линий
            this.pathsInvalid = true;
            this.pathsEmpty = true;

            this._onPointerDown = (e) => this.pointerDown(e);
            this._onPointerMove = (e) => this.pointerMove(e);
            this._onPointerUp = (e) => this.pointerUp(e);
            this._onWheel = (e) => this.wheel(e);
            this._onDblClick = (e) => this.dblClick(e);
            this._onKey = (e) => this.key(e);
            this._onGesture = (e) => this.gesture(e);
            root.addEventListener('pointerdown', this._onPointerDown);
            root.addEventListener('pointermove', this._onPointerMove);
            root.addEventListener('pointerup', this._onPointerUp);
            root.addEventListener('pointercancel', this._onPointerUp);
            root.addEventListener('wheel', this._onWheel, { passive: false });
            root.addEventListener('dblclick', this._onDblClick);
            root.addEventListener('keydown', this._onKey);
            // Щипок трекпада в Safari/WKWebView (оболочка macOS) — не ctrl+колесо, а свои жесты.
            for (const type of ['gesturestart', 'gesturechange', 'gestureend']) root.addEventListener(type, this._onGesture);
            if (!root.hasAttribute('tabindex')) root.tabIndex = 0;

            this.resizeObserver = typeof ResizeObserver === 'function'
                ? new ResizeObserver(() => this.measure())
                : null;
            this.resizeObserver?.observe(root);
            this.measure();
            if (options.vector) this.startVector(options.vector);
        }

        // ---- Векторная подложка -----------------------------------------------------------

        /** `vector.load()` — MapLibre и протокол готовы (бросает, если сервер векторной не отдаёт), `vector.style()` — стиль. */
        async startVector(vector) {
            this.basemap = 'pending';
            const el = document.createElement('div');
            el.className = 'gm-vector';
            el.setAttribute('aria-hidden', 'true');
            this.root.insertBefore(el, this.root.firstChild);
            this.vector = { el, ml: null, camera: '', dirty: true };
            // Не дождались `load` (все тайлы первого вида): если стиль уже разобран и MapLibre
            // рисует, остаёмся на векторе — медленный тайл с холодного кеша сервера догрузится
            // сам (2026-12-19: на проде векторная показывалась и через 8 с сменялась растром).
            let giveUp = 0;
            const check = () => {
                if (this.destroyed) return;
                // Экран спрятан, и карта не рисует — ждать подложку начнём, когда её откроют.
                if (this.paused?.() === 'hidden') { giveUp = setTimeout(check, VECTOR_WAIT_MS); return; }
                const ml = this.vector?.ml;
                if (ml && this.basemap === 'pending' && ml.style?._loaded) this.becomeVector();
                else this.fallbackToRaster('не дождались подложки');
            };
            giveUp = setTimeout(check, VECTOR_WAIT_MS);
            try {
                await vector.load();
                if (this.destroyed || this.basemap !== 'pending') return;
                const ml = new window.maplibregl.Map({
                    container: el,
                    style: vector.style(),
                    interactive: false,
                    attributionControl: false,
                    trackResize: false,
                    renderWorldCopies: true,
                    center: [this.center.lon, this.center.lat],
                    zoom: this.zoom - 1,
                    minZoom: 0,
                    maxZoom: MAX_ZOOM - 1,
                    // Подписи проявляются коротко: длинное проявление — лишние кадры на слабом железе.
                    fadeDuration: 120,
                    // DPR 3 (телефоны) — в 2,25 раза больше пикселей на кадр, чем DPR 2, а на глаз
                    // разница в подписях почти не видна: на слабом железе кадр дороже чёткости.
                    pixelRatio: Math.min(2, window.devicePixelRatio || 1),
                    canvasContextAttributes: { antialias: false, preserveDrawingBuffer: false },
                    transformRequest: vector.transformRequest || undefined,
                });
                this.vector.ml = ml;
                // Свой цикл кадров у MapLibre выключен: просьбу перерисоваться (догрузился тайл,
                // проявляются подписи, сменилась камера) он передаёт нам, и рисует один раз в
                // нашем кадре. Иначе во время движения кадр рисовался дважды: нашим redraw и
                // его собственным rAF (замер: 237 отрисовок на 120 кадров сдвига).
                ml.triggerRepaint = () => {
                    if (!ml.style || this.destroyed) return;
                    if (this.vector) this.vector.dirty = true;
                    this.schedule();
                };
                ml.on('webglcontextlost', () => this.fallbackToRaster('потерян контекст WebGL'));
                ml.once('load', () => {
                    clearTimeout(giveUp);
                    this.becomeVector();
                });
            } catch (e) {
                clearTimeout(giveUp);
                this.fallbackToRaster(e?.message || String(e));
            }
        }

        becomeVector() {
            if (this.destroyed || this.basemap !== 'pending' || !this.vector) return;
            this.basemap = 'vector';
            this.root.classList.add('is-vector');
            for (const [z] of this.levels) this.dropLevel(z);
            this.queue = [];
            this.vector.camera = '';
            this.onBasemap?.('vector');
            this.schedule();
        }

        fallbackToRaster(reason) {
            if (this.basemap === 'raster' || this.destroyed) return;
            this.basemap = 'raster';
            this.root.classList.remove('is-vector');
            try { this.vector?.ml?.remove(); } catch (e) { /* уже снят */ }
            this.vector?.el.remove();
            this.vector = null;
            try { console.warn(`ZaliGeoMap: растровая подложка (${reason})`); } catch (e) {}
            this.onBasemap?.('raster');
            this.schedule();
        }

        /** Сменить стиль векторной подложки (светлая/тёмная тема). */
        setVectorStyle(style) {
            const ml = this.vector?.ml;
            if (!ml || !style) return;
            try { ml.setStyle(style); } catch (e) { /* старый стиль остаётся */ }
            this.vector.camera = '';
            this.schedule();
        }

        /** Кадр векторной подложки — синхронно, в том же кадре, что маркеры и следы. */
        renderVector() {
            const v = this.vector;
            if (!v?.ml) return;
            const camera = `${this.center.lat.toFixed(9)},${this.center.lon.toFixed(9)},${this.zoom.toFixed(6)},${this.width}x${this.height}`;
            if (camera !== v.camera) {
                v.camera = camera;
                v.ml.jumpTo({ center: [this.center.lon, this.center.lat], zoom: this.zoom - 1 });
                v.dirty = true;
            }
            if (!v.dirty) return;
            v.dirty = false;
            // Пока стиль грузится, тоже рисуем: так MapLibre продвигает загрузку (его цикл — наш).
            v.ml.redraw();
        }

        destroy() {
            this.destroyed = true;
            this.resizeObserver?.disconnect();
            cancelAnimationFrame(this.raf);
            clearTimeout(this._settleTimer);
            clearTimeout(this._pausedTimer);
            clearTimeout(this._notifyTimer);
            clearTimeout(this._wheelTimer);
            this.stopAnimation();
            this.queue = [];
            try { this.vector?.ml?.remove(); } catch (e) {}
            this.vector = null;
            this.root.removeEventListener('pointerdown', this._onPointerDown);
            this.root.removeEventListener('pointermove', this._onPointerMove);
            this.root.removeEventListener('pointerup', this._onPointerUp);
            this.root.removeEventListener('pointercancel', this._onPointerUp);
            this.root.removeEventListener('wheel', this._onWheel);
            this.root.removeEventListener('dblclick', this._onDblClick);
            this.root.removeEventListener('keydown', this._onKey);
            for (const type of ['gesturestart', 'gesturechange', 'gestureend']) this.root.removeEventListener(type, this._onGesture);
        }

        /** Самый мелкий масштаб: мир не ниже карты. На окне выше 1024 px это крупнее MIN_ZOOM. */
        minZoom() {
            return this.height ? Math.max(MIN_ZOOM, Math.log2(this.height / TILE)) : MIN_ZOOM;
        }

        /**
         * Камера не заезжает за верхний и нижний край мира. Векторный движок ограничивает так свою
         * камеру сам и молча: без того же правила здесь подложка стояла на месте, а маркеры ехали
         * дальше — на отдалённой карте, утащенной на север, все люди и метки оказывались в Африке.
         */
        constrain() {
            if (!this.height) return;
            this.zoom = Math.max(this.zoom, this.minZoom());
            const c = project(this.center.lat, this.center.lon, this.zoom);
            const half = this.height / 2;
            const world = TILE * Math.pow(2, this.zoom);
            const y = clamp(c.y, half, Math.max(half, world - half));
            if (Math.abs(y - c.y) > 1e-6) this.center = { lat: unproject(c.x, y, this.zoom).lat, lon: this.center.lon };
        }

        measure() {
            const w = this.root.clientWidth;
            const h = this.root.clientHeight;
            this.rect = null;
            // Экран спрятан (display:none) — размера нет. Пережимать холст WebGL в ноль и обратно значило
            // рисовать всю карту заново при каждом открытии вкладки (V2036: 16–25 потерянных кадров из 60).
            if (!w || !h) return;
            if (w === this.width && h === this.height) return;
            this.width = w;
            this.height = h;
            this.constrain();
            this.markersDirty = true;
            try { this.vector?.ml?.resize(); } catch (e) {}
            this.invalidatePaths();
        }

        // ---- Линии ----------------------------------------------------------------------

        /** Слой линий: функция рисует на холсте в координатах CSS-пикселей карты. null — убрать. */
        setPathRenderer(fn) {
            this.pathRenderer = typeof fn === 'function' ? fn : null;
            this.invalidatePaths();
        }

        /** Данные линий поменялись — перерисовать холст на ближайшем кадре. */
        invalidatePaths() {
            this.pathsInvalid = true;
            this.schedule();
        }

        interacting() {
            const t = now();
            return this.pointers.size > 0 || !!this.anim || !!this.gestureZoom || t < this.zoomQuietAt || t < (this.panQuietAt || 0);
        }

        /**
         * Холст линий: пока можно — тот же рисунок, сдвинутый и растянутый transform'ом;
         * перерисовка — по `invalidatePaths`, когда поля кончились или зум устоялся.
         */
        renderPaths(c) {
            const canvas = this.pathsEl;
            if (!this.pathRenderer) {
                if (!this.pathsEmpty) this.clearPaths();
                return;
            }
            const w = this.width;
            const h = this.height;
            const ox = c.x - w / 2;
            const oy = c.y - h / 2;
            const f = this.pathFrame;
            let redraw = this.pathsInvalid || !f;
            let tx = 0;
            let ty = 0;
            let s = 1;
            if (!redraw) {
                s = Math.pow(2, this.zoom - f.zoom);
                tx = f.ox * s - ox;
                ty = f.oy * s - oy;
                const cw = (w + 2 * PATH_MARGIN) * s;
                const ch = (h + 2 * PATH_MARGIN) * s;
                const uncovered = tx > 0.5 || ty > 0.5 || tx + cw < w - 0.5 || ty + ch < h - 0.5;
                const scaled = Math.abs(s - 1) > 1e-6;
                // Во время жеста растянутая картинка годится (до двух раз); после — рисуем чётко.
                redraw = uncovered || (scaled && (!this.interacting() || s < 0.5 || s > 2));
            }
            if (redraw) {
                this.pathsInvalid = false;
                this.drawPaths(ox, oy);
                tx = -PATH_MARGIN;
                ty = -PATH_MARGIN;
                s = 1;
            }
            if (this.pathsEmpty) return;
            setStyle(canvas, 'transform', s === 1
                ? `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px)`
                : `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${s.toFixed(5)})`);
        }

        drawPaths(ox, oy) {
            const canvas = this.pathsEl;
            const w = this.width + 2 * PATH_MARGIN;
            const h = this.height + 2 * PATH_MARGIN;
            let dpr = Math.min(2, window.devicePixelRatio || 1);
            if (w * h * dpr * dpr > PATH_MAX_PIXELS) dpr = Math.max(1, Math.sqrt(PATH_MAX_PIXELS / (w * h)));
            const pw = Math.round(w * dpr);
            const ph = Math.round(h * dpr);
            if (canvas.width !== pw || canvas.height !== ph) {
                canvas.width = pw;
                canvas.height = ph;
                setStyle(canvas, 'width', `${w}px`);
                setStyle(canvas, 'height', `${h}px`);
            }
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, pw, ph);
            ctx.setTransform(pw / w, 0, 0, ph / h, 0, 0);
            let drew = false;
            try {
                drew = this.pathRenderer({
                    ctx, width: w, height: h, zoom: this.zoom,
                    originX: ox - PATH_MARGIN, originY: oy - PATH_MARGIN,
                }) !== false;
            } catch (e) { /* рисовалка следа не должна ронять карту */ }
            this.pathFrame = { zoom: this.zoom, ox: ox - PATH_MARGIN, oy: oy - PATH_MARGIN };
            if (drew) {
                this.pathsEmpty = false;
                setStyle(canvas, 'visibility', 'visible');
            } else {
                this.clearPaths();
            }
        }

        /** Нечего рисовать — холст в 1×1: пустой полноэкранный слой тоже стоит памяти и композиции. */
        clearPaths() {
            const canvas = this.pathsEl;
            this.pathsEmpty = true;
            if (canvas.width !== 1 || canvas.height !== 1) {
                canvas.width = 1;
                canvas.height = 1;
            }
            setStyle(canvas, 'visibility', 'hidden');
        }

        // ---- Вид ---------------------------------------------------------------------

        getView() {
            return { lat: this.center.lat, lon: this.center.lon, zoom: this.zoom };
        }

        setView(lat, lon, zoom = this.zoom, { animate = false } = {}) {
            const target = { lat: clamp(lat, -MAX_LAT, MAX_LAT), lon, zoom: clamp(zoom, MIN_ZOOM, MAX_ZOOM) };
            if (!animate || !this.width) {
                this.stopAnimation();
                this.center = { lat: target.lat, lon: target.lon };
                this.zoom = target.zoom;
                this.constrain();
                this.schedule(true);
                return;
            }
            this.animateTo(target);
        }

        /**
         * Вписать точки, не ближе `maxZoom`. `padding` — число или поля по сторонам
         * `{top, right, bottom, left}`: карту может закрывать плавающая панель.
         */
        fitPoints(points, { padding = 64, maxZoom = 16, animate = true } = {}) {
            const list = (points || []).filter(p => Number.isFinite(p?.lat) && Number.isFinite(p?.lon));
            if (!list.length || !this.width) return;
            const pad = typeof padding === 'number'
                ? { top: padding, right: padding, bottom: padding, left: padding }
                : { top: 64, right: 64, bottom: 64, left: 64, ...padding };
            const boxW = Math.max(40, this.width - pad.left - pad.right);
            const boxH = Math.max(40, this.height - pad.top - pad.bottom);
            // Рамка точек считается один раз на нулевом уровне: на уровне z она в 2^z больше.
            const base = list.map(p => project(p.lat, p.lon, 0));
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const p of base) {
                if (p.x < minX) minX = p.x;
                if (p.x > maxX) maxX = p.x;
                if (p.y < minY) minY = p.y;
                if (p.y > maxY) maxY = p.y;
            }
            let zoom = list.length === 1 ? Math.max(this.zoom, Math.min(maxZoom, 15)) : maxZoom;
            if (list.length > 1) {
                for (; zoom > this.minZoom(); zoom -= 0.25) {
                    const k = Math.pow(2, zoom);
                    if ((maxX - minX) * k <= boxW && (maxY - minY) * k <= boxH) break;
                }
            }
            zoom = Math.max(zoom, this.minZoom());
            const k = Math.pow(2, zoom);
            const cx = (minX + maxX) / 2 * k;
            const cy = (minY + maxY) / 2 * k;
            // Середина свободной области смещена от центра карты — сдвигаем центр обратно.
            const c = unproject(cx - (pad.left - pad.right) / 2, cy - (pad.top - pad.bottom) / 2, zoom);
            this.setView(c.lat, c.lon, zoom, { animate });
        }

        /** Точка экрана (px от левого верхнего угла карты) → координаты. */
        pointToLatLon(px, py) {
            const c = project(this.center.lat, this.center.lon, this.zoom);
            return unproject(c.x + px - this.width / 2, c.y + py - this.height / 2, this.zoom);
        }

        latLonToPoint(lat, lon) {
            const c = project(this.center.lat, this.center.lon, this.zoom);
            const p = project(lat, lon, this.zoom);
            const world = TILE * Math.pow(2, this.zoom);
            let dx = p.x - c.x;
            // Ближайшая копия мира по долготе.
            if (dx > world / 2) dx -= world;
            if (dx < -world / 2) dx += world;
            return { x: dx + this.width / 2, y: p.y - c.y + this.height / 2 };
        }

        /** Метров в одном пикселе в центре карты. */
        metersPerPixel() {
            return 156543.03392 * Math.cos(this.center.lat * Math.PI / 180) / Math.pow(2, this.zoom);
        }

        zoomAround(px, py, newZoom) {
            const z = clamp(newZoom, this.minZoom(), MAX_ZOOM);
            if (z === this.zoom) return;
            this.zoomAnchor = { x: px, y: py };
            const anchor = this.pointToLatLon(px, py);
            this.zoom = z;
            // Точка под курсором остаётся под курсором.
            const a = project(anchor.lat, anchor.lon, z);
            const c = unproject(a.x - (px - this.width / 2), a.y - (py - this.height / 2), z);
            this.center = { lat: clamp(c.lat, -MAX_LAT, MAX_LAT), lon: c.lon };
            this.constrain();
            this.zoomQuietAt = now() + ZOOM_SETTLE_MS;
            this.schedule(true);
        }

        panBy(dx, dy) {
            const c = project(this.center.lat, this.center.lon, this.zoom);
            const n = unproject(c.x - dx, clamp(c.y - dy, 0, TILE * Math.pow(2, this.zoom)), this.zoom);
            this.center = { lat: clamp(n.lat, -MAX_LAT, MAX_LAT), lon: n.lon };
            this.constrain();
            this.schedule(true);
        }

        // ---- Анимация ---------------------------------------------------------------

        stopAnimation() {
            if (this.anim) cancelAnimationFrame(this.anim.raf);
            this.anim = null;
            this.targetLevel = null;
        }

        animateTo(target, ms = 320) {
            this.stopAnimation();
            const from = { lat: this.center.lat, lon: this.center.lon, zoom: this.zoom };
            let dLon = target.lon - from.lon;
            if (dLon > 180) dLon -= 360;
            if (dLon < -180) dLon += 360;
            const start = now();
            const ease = (t) => 1 - Math.pow(1 - t, 3);
            const step = (t0) => {
                const t = Math.min(1, (t0 - start) / ms);
                const k = ease(t);
                // Центр интерполируется в пикселях мира, а не в градусах: иначе при зуме дуга.
                const zoom = from.zoom + (target.zoom - from.zoom) * k;
                const a = project(from.lat, from.lon, zoom);
                const b = project(target.lat, from.lon + dLon, zoom);
                const c = unproject(a.x + (b.x - a.x) * k, a.y + (b.y - a.y) * k, zoom);
                this.center = { lat: c.lat, lon: c.lon };
                this.zoom = zoom;
                if (t >= 1 || !this.anim) {
                    this.anim = null;
                    this.targetLevel = null;
                }
                this.renderNow();
                if (this.anim) {
                    this.anim.raf = requestAnimationFrame(step);
                } else {
                    this.notifyView();
                }
            };
            // Промежуточные уровни по пути не заказываем — только тот, на котором остановимся.
            this.targetLevel = clamp(Math.round(target.zoom), MIN_ZOOM, MAX_ZOOM);
            this.anim = { raf: requestAnimationFrame(step) };
        }

        /** Инерция после броска: скорость в px/мс, затухает экспонентой. */
        glide(vx, vy) {
            this.stopAnimation();
            let last = now();
            const step = (t) => {
                const dt = Math.min(32, t - last);
                last = t;
                const decay = Math.pow(0.0035, dt / 1000);
                vx *= decay;
                vy *= decay;
                this.panBy(vx * dt, vy * dt);
                if (Math.hypot(vx, vy) <= 0.02 || !this.anim) this.anim = null;
                this.renderNow();
                if (this.anim) {
                    this.anim.raf = requestAnimationFrame(step);
                } else {
                    this.notifyView();
                }
            };
            this.anim = { raf: requestAnimationFrame(step) };
        }

        // ---- Ввод ---------------------------------------------------------------------

        /** Точка события в координатах карты. Рамка кешируется: чтение на каждом движении — лишняя раскладка. */
        localPoint(e, fresh = false) {
            if (fresh || !this.rect) this.rect = this.root.getBoundingClientRect();
            return { x: e.clientX - this.rect.left, y: e.clientY - this.rect.top };
        }

        pointerDown(e) {
            if (e.button !== undefined && e.button !== 0) return;
            if (e.target.closest?.('.gm-marker, .gm-ctrl, [data-gm-ignore]')) return;
            this.stopAnimation();
            try { this.root.setPointerCapture(e.pointerId); } catch (err) {}
            const p = this.localPoint(e, this.pointers.size === 0);
            const t = now();
            this.pointers.set(e.pointerId, { x: p.x, y: p.y, sx: p.x, sy: p.y, t });
            this.track = [{ x: p.x, y: p.y, t }];
            this.pinch = this.pointers.size === 2 ? this.pinchState() : null;
            this.moved = false;
            this.root.classList.add('is-dragging');
        }

        pinchState() {
            const [a, b] = [...this.pointers.values()];
            return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, zoom: this.zoom, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
        }

        pointerMove(e) {
            const prev = this.pointers.get(e.pointerId);
            if (!prev) return;
            const p = this.localPoint(e);
            if (this.pointers.size >= 2 && this.pinch) {
                prev.x = p.x;
                prev.y = p.y;
                const [a, b] = [...this.pointers.values()];
                const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
                const mx = (a.x + b.x) / 2;
                const my = (a.y + b.y) / 2;
                this.panBy(mx - this.pinch.mx, my - this.pinch.my);
                this.zoomAround(mx, my, this.pinch.zoom + Math.log2(dist / this.pinch.dist));
                this.pinch.mx = mx;
                this.pinch.my = my;
                this.moved = true;
                return;
            }
            const dx = p.x - prev.x;
            const dy = p.y - prev.y;
            prev.x = p.x;
            prev.y = p.y;
            if (!this.moved && Math.hypot(p.x - prev.sx, p.y - prev.sy) < 4) return;
            this.moved = true;
            this.panBy(dx, dy);
            const t = now();
            this.track.push({ x: p.x, y: p.y, t });
            while (this.track.length > 2 && t - this.track[0].t > 90) this.track.shift();
        }

        pointerUp(e) {
            const had = this.pointers.get(e.pointerId);
            this.pointers.delete(e.pointerId);
            try { this.root.releasePointerCapture(e.pointerId); } catch (err) {}
            if (this.pointers.size === 1) {
                // Из щипка в один палец: дальше двигаем от его текущего места, без скачка.
                this.pinch = null;
                const [rest] = this.pointers.values();
                rest.sx = rest.x;
                rest.sy = rest.y;
                this.track = [{ x: rest.x, y: rest.y, t: now() }];
                return;
            }
            if (this.pointers.size) return;
            this.root.classList.remove('is-dragging');
            // Жест кончился — холст линий и тайлы догоняют чётким видом.
            this.schedule();
            if (!had) return;
            if (!this.moved) {
                if (this.onMapClick && e.type === 'pointerup') {
                    const p = this.localPoint(e);
                    this.onMapClick({ ...this.pointToLatLon(p.x, p.y), x: p.x, y: p.y });
                }
                return;
            }
            const first = this.track[0];
            const last = this.track[this.track.length - 1];
            const dt = last.t - first.t;
            if (!this.pinch && dt > 0 && now() - last.t < 60) {
                const vx = (last.x - first.x) / dt;
                const vy = (last.y - first.y) / dt;
                if (Math.hypot(vx, vy) > 0.25 && !reducedMotion()) {
                    this.glide(vx, vy);
                    return;
                }
            }
            this.pinch = null;
            this.notifyView();
        }

        /**
         * Колесо от трекпада или от мыши. Трекпад: сдвиг двумя пальцами двигает карту, как в
         * картах macOS; мышь: колесо — зум. Решается по первому событию серии и держится до паузы:
         * инерция трекпада под конец похожа на мышь.
         */
        wheelIsTrackpad(e, fresh) {
            if (!fresh && this._wheelPad !== undefined) return this._wheelPad;
            let pad;
            if (e.deltaMode !== 0) pad = false;                 // строки/страницы — колесо мыши
            else if (e.deltaX !== 0) pad = true;                // сдвиг вбок у колеса мыши не бывает
            else if (typeof e.wheelDeltaY === 'number' && e.wheelDeltaY) pad = e.wheelDeltaY === -3 * e.deltaY; // Chrome/Safari: у трекпада ровно −3×
            else pad = !Number.isInteger(e.deltaY);             // дробный шаг — трекпад
            this._wheelPad = pad;
            return pad;
        }

        wheel(e) {
            e.preventDefault();
            if (this.gestureZoom) return; // щипок Safari уже ведёт зум
            // Доводка прошлого щелчка колеса не мешает следующему — она его подхватит.
            if (!this.anim?.wheel) this.stopAnimation();
            const t = now();
            const fresh = !this._wheelAt || t - this._wheelAt > 300;
            const p = this.localPoint(e, fresh);
            this._wheelAt = t;
            if (!e.ctrlKey && this.wheelIsTrackpad(e, fresh)) {
                let dx = e.deltaX;
                let dy0 = e.deltaY;
                if (e.shiftKey && !dx) { dx = dy0; dy0 = 0; }
                if (this.anim?.wheel) this.stopAnimation();
                this.panQuietAt = t + ZOOM_SETTLE_MS;
                this.panBy(-dx, -dy0);
                return;
            }
            let dy = e.deltaY;
            if (e.deltaMode === 1) dy *= 16;
            else if (e.deltaMode === 2) dy *= this.height || 600;
            // Щипок трекпада приходит колесом с ctrlKey — он чувствительнее.
            const k = e.ctrlKey ? 0.012 : 0.0028;
            if (e.ctrlKey) {
                if (this.anim?.wheel) this.stopAnimation();
                this.zoomAround(p.x, p.y, this.zoom - dy * k);
            } else {
                // Колесо мыши — щелчками по ~0,3 уровня: сразу прыгать на щелчок — рывок.
                // Цель копится, зум доезжает до неё экспонентой (WHEEL_EASE_MS).
                this.wheelZoomTo(p.x, p.y, (this.anim?.wheel ? this.anim.target : this.zoom) - dy * k);
            }
            clearTimeout(this._wheelTimer);
            this._wheelTimer = setTimeout(() => this.notifyView(), 180);
        }

        /** Плавная доводка зума колесом мыши к `target` вокруг точки (px, py). */
        wheelZoomTo(px, py, target) {
            target = clamp(target, this.minZoom(), MAX_ZOOM);
            if (this.anim?.wheel) {
                this.anim.target = target;
                this.anim.px = px;
                this.anim.py = py;
                return;
            }
            const anim = { wheel: true, target, px, py, last: now(), raf: 0 };
            const step = (t) => {
                if (this.anim !== anim) return;
                const dt = Math.min(48, Math.max(0, t - anim.last));
                anim.last = t;
                const diff = anim.target - this.zoom;
                const next = Math.abs(diff) < 0.002 ? anim.target : this.zoom + diff * (1 - Math.exp(-dt / WHEEL_EASE_MS));
                this.zoomAround(anim.px, anim.py, next);
                // Кадр рисуем здесь — отменить тот, что zoomAround поставил на следующий.
                if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
                if (next === anim.target) {
                    this.anim = null;
                    this.renderNow();
                    this.notifyView();
                    return;
                }
                this.renderNow();
                anim.raf = requestAnimationFrame(step);
            };
            this.anim = anim;
            anim.raf = requestAnimationFrame(step);
        }

        /** Щипок трекпада в Safari/WKWebView: `scale` от начала жеста, точка — под курсором. */
        gesture(e) {
            e.preventDefault();
            if (e.type === 'gesturestart') {
                this.stopAnimation();
                const p = this.localPoint(e, true);
                this.gestureZoom = { zoom: this.zoom, x: p.x, y: p.y };
                return;
            }
            const g = this.gestureZoom;
            if (!g) return;
            if (e.type === 'gestureend') {
                this.gestureZoom = null;
                this.schedule();
                this.notifyView();
                return;
            }
            const scale = Number(e.scale) || 1;
            this.zoomAround(g.x, g.y, g.zoom + Math.log2(scale));
        }

        dblClick(e) {
            if (e.target.closest?.('.gm-marker, .gm-ctrl, [data-gm-ignore]')) return;
            const p = this.localPoint(e);
            const anchor = this.pointToLatLon(p.x, p.y);
            const zoom = clamp(Math.round(this.zoom) + 1, MIN_ZOOM, MAX_ZOOM);
            // Точка под курсором остаётся на месте: центр, при котором она там и будет.
            const a = project(anchor.lat, anchor.lon, zoom);
            const c = unproject(a.x - (p.x - this.width / 2), a.y - (p.y - this.height / 2), zoom);
            this.animateTo({ lat: c.lat, lon: c.lon, zoom });
        }

        key(e) {
            const step = 80;
            const map = {
                ArrowLeft: () => this.panBy(step, 0),
                ArrowRight: () => this.panBy(-step, 0),
                ArrowUp: () => this.panBy(0, step),
                ArrowDown: () => this.panBy(0, -step),
                '+': () => this.zoomBy(1),
                '=': () => this.zoomBy(1),
                '-': () => this.zoomBy(-1),
            };
            const fn = map[e.key];
            if (!fn || e.target !== this.root) return;
            e.preventDefault();
            fn();
            this.notifyView();
        }

        zoomBy(delta) {
            const target = clamp(Math.round(this.zoom) + delta, MIN_ZOOM, MAX_ZOOM);
            this.animateTo({ lat: this.center.lat, lon: this.center.lon, zoom: target }, 260);
        }

        notifyView() {
            try { this.onViewChange?.(this.getView()); } catch (e) {}
        }

        // ---- Маркеры ------------------------------------------------------------------

        /** Поставить/обновить маркер. `el` — готовый узел (класс .gm-marker ставится здесь). */
        setMarker(id, lat, lon, el) {
            let m = this.markers.get(id);
            if (!m) {
                m = { lat, lon, el };
                this.markers.set(id, m);
            }
            if (m.el !== el) {
                m.el?.remove();
                m.el = el;
            }
            const moved = m.lat !== lat || m.lon !== lon || m.x === undefined;
            m.lat = lat;
            m.lon = lon;
            if (!el.classList.contains('gm-marker')) el.classList.add('gm-marker');
            if (el.parentNode !== this.overlayEl) this.overlayEl.appendChild(el);
            if (moved && this.placed) this.placeMarker(m);
        }

        removeMarker(id) {
            const m = this.markers.get(id);
            if (!m) return;
            m.el?.remove();
            this.markers.delete(id);
        }

        markerIds() {
            return [...this.markers.keys()];
        }

        /** Маркер в координатах слоя маркеров (кадр `this.placed`); пишет transform, только если сдвинулся. */
        placeMarker(m) {
            const f = this.placed;
            const p = project(m.lat, m.lon, f.zoom);
            const world = TILE * Math.pow(2, f.zoom);
            let dx = p.x - f.cx;
            if (dx > world / 2) dx -= world;
            if (dx < -world / 2) dx += world;
            // Целые пиксели: подписи маркеров на дробных координатах мылятся.
            const x = Math.round(dx + this.width / 2);
            const y = Math.round(p.y - f.cy + this.height / 2);
            if (m.x === x && m.y === y) return;
            m.x = x;
            m.y = y;
            m.el.style.transform = `translate(${x}px, ${y}px)`;
        }

        /**
         * Слой маркеров. При сдвиге без зума маркеры не трогаются — едет слой; при смене зума
         * (или далёком сдвиге: копии мира по долготе) — расставляются заново.
         */
        renderMarkers(c) {
            const f = this.placed;
            const far = f && (Math.abs(f.cx - c.x) > 4096 || Math.abs(f.cy - c.y) > 4096);
            if (!f || f.zoom !== this.zoom || this.markersDirty || far) {
                this.placed = { cx: c.x, cy: c.y, zoom: this.zoom };
                this.markersDirty = false;
                setStyle(this.overlayEl, '--gm-mpp', this.metersPerPixel().toPrecision(5));
                for (const m of this.markers.values()) this.placeMarker(m);
                setStyle(this.overlayEl, 'transform', 'translate(0px, 0px)');
                return;
            }
            const ox = f.cx - c.x;
            const oy = f.cy - c.y;
            setStyle(this.overlayEl, 'transform', this.moving
                ? `translate(${ox.toFixed(1)}px, ${oy.toFixed(1)}px)`
                : `translate(${Math.round(ox)}px, ${Math.round(oy)}px)`);
        }

        // ---- Отрисовка ----------------------------------------------------------------

        schedule(notifyLater = false) {
            if (notifyLater) {
                // Один таймер на серию движений, а не clearTimeout/setTimeout на каждое.
                this._notifyAt = now() + 250;
                if (!this._notifyTimer) this.armNotify();
            }
            if (this.destroyed || this.raf) return;
            this.raf = requestAnimationFrame(() => {
                this.raf = 0;
                this.renderNow();
            });
        }

        armNotify() {
            this._notifyTimer = setTimeout(() => {
                this._notifyTimer = 0;
                const left = this._notifyAt - now();
                if (left > 5) { this.armNotify(); return; }
                if (!this.pointers.size && !this.anim) this.notifyView();
            }, Math.max(16, this._notifyAt - now()));
        }

        renderNow() {
            if (this.destroyed || !this.width || !this.height) return;
            // Сюда приходит всё, что двигает камеру мимо panBy/zoomAround (анимации, двойной клик).
            this.constrain();
            const paused = this.paused?.();
            if (paused) {
                // 'hidden' — нарисует schedule() при открытии, опрашивать нечего.
                clearTimeout(this._pausedTimer);
                if (paused === 'busy') this._pausedTimer = setTimeout(() => this.schedule(), 120);
                return;
            }
            // Слои — отдельными слоями композиции только на время движения (style.css: .gm-map.is-moving).
            const moving = this.interacting();
            if (moving !== this.moving) {
                this.moving = moving;
                this.root.classList.toggle('is-moving', moving);
            }
            if (this.basemap === 'raster') this.renderRaster();
            else this.renderVector();
            const c = project(this.center.lat, this.center.lon, this.zoom);
            this.renderPaths(c);
            this.renderMarkers(c);
            // Зум колесом/щипком устоится — дозаказать тайлы и перерисовать линии чётко.
            const settle = Math.max(this.zoomQuietAt, this.panQuietAt || 0) - now();
            if (settle > 0) {
                clearTimeout(this._settleTimer);
                this._settleTimer = setTimeout(() => this.schedule(), settle + 4);
            } else if (this.zoomAnchor && !this.interacting()) {
                // Вектор чёток на любом масштабе — доводка до целого нужна только растру.
                if (this.basemap === 'raster') this.snapZoom();
                else this.zoomAnchor = null;
            }
        }

        /** Растровые уровни: расстановка, проявление нового, уборка прежних, очередь тайлов. */
        renderRaster() {
            const level = clamp(Math.round(this.zoom), MIN_ZOOM, MAX_ZOOM);
            const current = this.layoutLevel(level, true);
            const cur = this.levels.get(level);
            const t = now();
            // Новый уровень проявляется целиком: когда все тайлы на экране готовы (или ждать надоело).
            // Ожидание считается от первого запроса тайлов, а не от появления уровня: во время зума
            // колесом уровень есть, а запросов ещё нет.
            const waited = cur.loadStart ? t - cur.loadStart : 0;
            if (!cur.shown && (current.complete || waited > REVEAL_WAIT_MS)) {
                cur.shown = true;
                cur.shownAt = t;
                cur.el.classList.add('is-shown');
            } else if (!cur.shown && cur.loadStart) {
                this.wakeAt(cur.loadStart + REVEAL_WAIT_MS);
            }
            // Прежний уровень лежит снизу, пока текущий не догрузился и не проявился до конца.
            if (this.backLevel !== null && this.backLevel !== level) {
                const faded = cur.shown && t - cur.shownAt >= REVEAL_FADE_MS;
                if (current.complete && faded) {
                    this.dropLevel(this.backLevel);
                    this.backLevel = level;
                } else {
                    this.layoutLevel(this.backLevel, false);
                    if (current.complete && cur.shown) this.wakeAt(cur.shownAt + REVEAL_FADE_MS);
                }
            } else {
                this.backLevel = current.complete && cur.shown ? level : this.backLevel;
            }
            for (const [z] of this.levels) {
                if (z !== level && z !== this.backLevel) this.dropLevel(z);
            }
            this.pumpTiles();
        }

        /** Перерисовать к моменту `at` (конец ожидания/перехода), если других кадров не будет. */
        wakeAt(at) {
            const delay = Math.max(0, at - now()) + 4;
            if (this._wakeAt && this._wakeAt <= at) return;
            clearTimeout(this._wakeTimer);
            this._wakeAt = at;
            this._wakeTimer = setTimeout(() => {
                this._wakeAt = 0;
                this.schedule();
            }, delay);
        }

        /**
         * Колесо и щипок оставляют дробный масштаб (16,9) — тайлы растянуты и подписи мылятся.
         * Устоявшийся зум доезжает до целого, точка под курсором остаётся на месте.
         */
        snapZoom() {
            const target = clamp(Math.round(this.zoom), this.minZoom(), MAX_ZOOM);
            if (Math.abs(this.zoom - target) < 1e-6) {
                this.zoomAnchor = null;
                if (this.zoom !== target) { this.zoom = target; this.schedule(); }
                return;
            }
            const { x: px, y: py } = this.zoomAnchor;
            this.zoomAnchor = null;
            const anchor = this.pointToLatLon(px, py);
            const a = project(anchor.lat, anchor.lon, target);
            const c = unproject(a.x - (px - this.width / 2), a.y - (py - this.height / 2), target);
            this.animateTo({ lat: clamp(c.lat, -MAX_LAT, MAX_LAT), lon: c.lon, zoom: target }, SNAP_MS);
        }

        dropLevel(z) {
            const level = this.levels.get(z);
            if (!level) return;
            for (const t of level.tiles.values()) t.dropped = true;
            level.el.remove();
            this.levels.delete(z);
        }

        /** Расставить тайлы уровня `z` под текущий вид. `load` — заказывать недостающие. */
        layoutLevel(z, load) {
            const scale = Math.pow(2, this.zoom - z);
            const size = TILE * scale;
            const c = project(this.center.lat, this.center.lon, z);
            const left = c.x * scale - this.width / 2;
            const top = c.y * scale - this.height / 2;
            const n = Math.pow(2, z);
            const x0 = Math.floor(left / size);
            const x1 = Math.floor((left + this.width) / size);
            const y0 = Math.max(0, Math.floor(top / size));
            const y1 = Math.min(n - 1, Math.floor((top + this.height) / size));
            let level = this.levels.get(z);
            if (!level) {
                const el = document.createElement('div');
                el.className = 'gm-level';
                this.tilesEl.appendChild(el);
                // Якорь — тайл, с которого начался уровень: внутри слоя координаты маленькие
                // (на 19-м уровне мировые пиксели ~1e8 — для transform это уже потеря точности).
                level = { el, ax: x0, ay: y0, tiles: new Map(), shown: false, shownAt: 0, loadStart: 0 };
                // Самый первый уровень (под ним ничего нет) и без анимаций — тоже целиком, но без перехода.
                if (reducedMotion()) el.classList.add('no-fade');
                this.levels.set(z, level);
            }
            setStyle(level.el, 'zIndex', load ? '2' : '1');
            // В покое и без растяжения — целые пиксели: тайл на полупикселе мылит текст подложки.
            const lx = level.ax * size - left;
            const ly = level.ay * size - top;
            // Тайл 257 px (против щелей) — только пока уровень растянут: в покое 256 в 256, без пересчёта.
            level.el.classList.toggle('is-scaled', scale !== 1);
            setStyle(level.el, 'transform', scale === 1 && !this.moving
                ? `translate(${Math.round(lx)}px, ${Math.round(ly)}px)`
                : `translate(${lx.toFixed(2)}px, ${ly.toFixed(2)}px) scale(${scale.toFixed(5)})`);
            // Промежуточные уровни во время зума не заказываем — только после паузы
            // или тот, к которому едет анимация.
            const canLoad = load && (now() >= this.zoomQuietAt || z === this.targetLevel) && (!this.anim || z === this.targetLevel || this.targetLevel === null);
            if (canLoad && !level.loadStart) level.loadStart = now();
            let complete = true;
            for (let ty = y0; ty <= y1; ty++) {
                for (let tx = x0; tx <= x1; tx++) {
                    const key = `${tx}:${ty}`;
                    let tile = level.tiles.get(key);
                    if (!tile) {
                        if (!canLoad) { complete = false; continue; }
                        tile = this.makeTile(level, z, tx, ty, n);
                        level.tiles.set(key, tile);
                    }
                    if (!tile.ready) complete = false;
                }
            }
            // Текущий уровень держит кольцо тайлов вокруг экрана (сдвиг туда-обратно без перезаказа),
            // нижний — только видимые.
            const keep = load ? KEEP_TILES : 0;
            for (const [key, tile] of level.tiles) {
                if (tile.tx < x0 - keep || tile.tx > x1 + keep || tile.ty < y0 - keep || tile.ty > y1 + keep) {
                    tile.dropped = true;
                    tile.img.remove();
                    level.tiles.delete(key);
                }
            }
            return { complete };
        }

        makeTile(level, z, tx, ty, n) {
            const img = document.createElement('img');
            img.className = 'gm-tile';
            img.alt = '';
            img.draggable = false;
            img.decoding = 'async';
            // Место внутри слоя уровня — раз и навсегда.
            img.style.transform = `translate(${(tx - level.ax) * TILE}px, ${(ty - level.ay) * TILE}px)`;
            const tile = { img, z, tx, ty, wx: ((tx % n) + n) % n, ready: false, dropped: false, queued: true };
            level.el.appendChild(img);
            // Уже в памяти — сразу, мимо очереди: очередь пускает по шесть за раз, и тайлы из кеша
            // проявлялись бы пачками по кадрам.
            const cached = this.peekTile?.(z, tile.wx, ty);
            if (cached) {
                tile.queued = false;
                this.showTile(tile, cached);
            } else {
                this.queue.push(tile);
            }
            return tile;
        }

        /** Очередь тайлов: ближние к центру — первыми, ушедшие с экрана — не запрашиваются вовсе. */
        pumpTiles() {
            if (!this.queue.length || this.inflight >= MAX_INFLIGHT) return;
            this.queue = this.queue.filter(t => !t.dropped);
            if (!this.queue.length) return;
            const level = clamp(Math.round(this.zoom), MIN_ZOOM, MAX_ZOOM);
            const weight = (t, c) => {
                const dx = (t.tx + 0.5) * TILE - c.x;
                const dy = (t.ty + 0.5) * TILE - c.y;
                return (t.z === level ? 0 : 1e12) + dx * dx + dy * dy;
            };
            const centers = new Map();
            const centerAt = (z) => {
                let c = centers.get(z);
                if (!c) centers.set(z, (c = project(this.center.lat, this.center.lon, z)));
                return c;
            };
            for (const t of this.queue) t.w = weight(t, centerAt(t.z));
            this.queue.sort((a, b) => a.w - b.w);
            while (this.inflight < MAX_INFLIGHT && this.queue.length) {
                const tile = this.queue.shift();
                if (tile.dropped) continue;
                this.fetchTile(tile);
            }
        }

        fetchTile(tile) {
            tile.queued = false;
            this.inflight++;
            const done = () => {
                this.inflight--;
                this.pumpTiles();
            };
            Promise.resolve(this.loadTile?.(tile.z, tile.wx, tile.ty)).then((url) => {
                done();
                if (!url || tile.dropped) {
                    tile.ready = true;
                    if (!tile.dropped) this.schedule();
                    return;
                }
                this.showTile(tile, url);
            }).catch(() => {
                done();
                tile.ready = true;
                this.schedule();
            });
        }
    }

    /**
     * Готов — когда раскодирован, а не просто загружен: иначе слой проявится с пустыми квадратами,
     * которые дорисуются кадром позже.
     */
    GeoMap.prototype.showTile = function (tile, url) {
        const img = tile.img;
        const finish = () => {
            if (tile.ready || tile.dropped) return;
            tile.ready = true;
            img.classList.add('is-ready');
            this.schedule();
        };
        img.onload = () => {
            const decoding = typeof img.decode === 'function' ? img.decode() : Promise.resolve();
            Promise.race([decoding, new Promise(r => setTimeout(r, DECODE_WAIT_MS))]).then(finish, finish);
        };
        img.onerror = finish;
        img.src = url;
    };

    function reducedMotion() {
        try { return !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches; } catch (e) { return false; }
    }

    GeoMap.project = project;
    GeoMap.unproject = unproject;
    GeoMap.distance = distance;
    GeoMap.MIN_ZOOM = MIN_ZOOM;
    GeoMap.MAX_ZOOM = MAX_ZOOM;
    window.ZaliGeoMap = GeoMap;
})();
