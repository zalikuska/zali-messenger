// @ts-check
// Обёртка над математикой «Карты» на Rust (geo/wasm → geo_wasm.js, встроен в бандл).
// Всё тяжёлое — упрощение следа за сутки, поиск стоянок, сжатие трека для отправки и
// пересчёт линии в пиксели на каждом кадре — считается там; здесь только перекладывание
// Float64Array в память модуля и обратно.
//
// Точки — плоский массив по три числа: широта, долгота, время (мс).
// Модуль поднимается один раз (`ready()`), дальше вызовы синхронные. Без WebAssembly
// (такого движка среди наших оболочек нет) функции отдают null, и след просто не рисуется.
(function() {
    'use strict';

    /** @type {any} */
    let exportsRef = null;
    /** @type {Promise<boolean>|null} */
    let readyPromise = null;

    function ready() {
        if (exportsRef) return Promise.resolve(true);
        if (!readyPromise) {
            readyPromise = (async () => {
                // @ts-ignore — константа из geo_wasm.js (тот же бандл)
                const b64 = typeof ZALI_GEO_WASM_BASE64 === 'string' ? ZALI_GEO_WASM_BASE64 : '';
                if (typeof WebAssembly !== 'object' || !b64) return false;
                const bin = atob(b64);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                const { instance } = await WebAssembly.instantiate(bytes, {});
                exportsRef = instance.exports;
                return true;
            })().catch(() => {
                readyPromise = null;
                return false;
            });
        }
        return readyPromise;
    }

    /** Положить точки в память модуля; вызвать fn(ptr, n); освободить. */
    function withPoints(points, fn) {
        const e = exportsRef;
        const src = points instanceof Float64Array ? points : Float64Array.from(points || []);
        const n = Math.floor(src.length / 3);
        const bytes = Math.max(8, n * 24);
        const ptr = e.zali_alloc(bytes);
        try {
            new Float64Array(e.memory.buffer, ptr, n * 3).set(src.subarray(0, n * 3));
            return fn(ptr, n);
        } finally {
            e.zali_free(ptr, bytes);
        }
    }

    /** Выделить буфер f64 на `count` чисел, вызвать fn(ptr) → k, вернуть копию первых k*stride. */
    function withOut(count, stride, fn) {
        const e = exportsRef;
        const bytes = Math.max(8, count * 8);
        const ptr = e.zali_alloc(bytes);
        try {
            const k = fn(ptr);
            if (k < 0) return null;
            // Память могла вырасти внутри вызова — вид берём после него.
            return new Float64Array(e.memory.buffer, ptr, k * stride).slice();
        } finally {
            e.zali_free(ptr, bytes);
        }
    }

    function simplify(points, tolMeters) {
        if (!exportsRef) return null;
        return withPoints(points, (ptr, n) =>
            withOut(n * 3, 3, out => exportsRef.zali_track_simplify(ptr, n, tolMeters, out)));
    }

    function dwells(points, radiusMeters, minMs, cap = 256) {
        if (!exportsRef) return null;
        const flat = withPoints(points, (ptr, n) =>
            withOut(cap * 5, 5, out => exportsRef.zali_track_dwells(ptr, n, radiusMeters, minMs, out, cap)));
        const list = [];
        for (let i = 0; flat && i < flat.length; i += 5) {
            list.push({ lat: flat[i], lon: flat[i + 1], start: flat[i + 2], end: flat[i + 3], count: flat[i + 4] });
        }
        return list;
    }

    function encode(points) {
        if (!exportsRef) return null;
        const e = exportsRef;
        return withPoints(points, (ptr, n) => {
            const cap = e.zali_track_encode_cap(n);
            const out = e.zali_alloc(cap);
            try {
                const len = e.zali_track_encode(ptr, n, out, cap);
                return len ? new Uint8Array(e.memory.buffer, out, len).slice() : null;
            } finally {
                e.zali_free(out, cap);
            }
        });
    }

    function decode(bytes) {
        if (!exportsRef || !bytes?.length) return null;
        const e = exportsRef;
        const len = bytes.length;
        const ptr = e.zali_alloc(len);
        try {
            new Uint8Array(e.memory.buffer, ptr, len).set(bytes);
            const n = e.zali_track_decode_count(ptr, len);
            if (n < 0) return null;
            return withOut(n * 3, 3, out => e.zali_track_decode(ptr, len, out, n));
        } finally {
            e.zali_free(ptr, len);
        }
    }

    /** Линия в пикселях экрана относительно (ox, oy) мировых пикселей уровня `zoom`. */
    function project(points, zoom, ox, oy, minPx = 1.5) {
        if (!exportsRef) return null;
        return withPoints(points, (ptr, n) =>
            withOut(n * 3, 3, out => exportsRef.zali_track_project(ptr, n, zoom, ox, oy, minPx, out)));
    }

    /**
     * Линия для рисовалки следа за один заход в модуль: точки в пикселях (как `project`) и
     * ломаные по ступеням остывания — `runs` по три числа (ступень, a, b): точки `a-1..b`.
     */
    function projectRuns(points, zoom, ox, oy, minPx, now, dayMs, steps) {
        if (!exportsRef) return null;
        const e = exportsRef;
        return withPoints(points, (ptr, n) => {
            const bytes = Math.max(8, n * 24);
            const xyPtr = e.zali_alloc(bytes);
            try {
                const k = e.zali_track_project(ptr, n, zoom, ox, oy, minPx, xyPtr);
                const runsCap = Math.max(1, k);
                const runs = withOut(runsCap * 3, 3, out => e.zali_track_age_runs(xyPtr, k, now, dayMs, steps, out, runsCap));
                const xy = new Float64Array(e.memory.buffer, xyPtr, k * 3).slice();
                return { xy, runs: runs || new Float64Array(0) };
            } finally {
                e.zali_free(xyPtr, bytes);
            }
        });
    }

    function distance(a, b) {
        if (!exportsRef) return null;
        return exportsRef.zali_geo_distance(a.lat, a.lon, b.lat, b.lon);
    }

    // @ts-ignore
    window.ZaliGeoCore = Object.freeze({
        ready,
        isReady: () => !!exportsRef,
        simplify,
        dwells,
        encode,
        decode,
        project,
        projectRuns,
        distance,
    });
})();
