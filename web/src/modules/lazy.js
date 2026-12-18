// --- ZaliLazy: тяжёлый сторонний код по первой надобности. ---
// Группа "lazy" в web/src/manifest.json попадает в бандл строкой (window.__ZALI_LAZY_SRC,
// scripts/bundle_web.py): строку движок только просматривает, а не разбирает, поэтому ~1 МБ
// MapLibre не стоит ничего, пока карту не открыли. load(имя) исполняет её один раз —
// глобальным eval: код ложится в глобальную область, как обычный <script>, и UMD-сборки
// находят себе window. Отдельный файл не годится: оболочки грузят страницу одной строкой
// HTML (macOS loadHTMLString), рядом с ней нет файлов.
(function () {
    'use strict';

    const done = new Map();

    function load(name) {
        if (done.has(name)) return done.get(name);
        const promise = new Promise((resolve, reject) => {
            const src = window.__ZALI_LAZY_SRC?.[name];
            if (typeof src !== 'string') {
                reject(new Error(`ZaliLazy: в бандле нет «${name}»`));
                return;
            }
            // Отдельной задачей: разбор мегабайта — заметная пауза, пусть кадр с экраном
            // карты успеет нарисоваться до неё.
            setTimeout(() => {
                try {
                    // Под AMD/CommonJS UMD-сборка ушла бы в них, а не в window.
                    const define = window.define;
                    const module = window.module;
                    window.define = undefined;
                    window.module = undefined;
                    try {
                        (0, eval)(`${src}\n//# sourceURL=zali-lazy-${name}.js`);
                    } finally {
                        window.define = define;
                        window.module = module;
                    }
                    // Строка больше не нужна — память обратно.
                    if (window.__ZALI_LAZY_SRC) window.__ZALI_LAZY_SRC[name] = null;
                    resolve();
                } catch (e) {
                    done.delete(name);
                    reject(e);
                }
            }, 0);
        });
        done.set(name, promise);
        return promise;
    }

    window.ZaliLazy = Object.freeze({ load });
})();
