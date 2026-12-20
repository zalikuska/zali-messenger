// --- Argon2id (RFC 9106) и BLAKE2b (RFC 7693) на чистом JS. ---
//
// Нужен для входа без пароля на сервере (docs/ACCOUNT_KEYS_PLAN.md, auth.js):
// из пароля на устройстве выводится master = Argon2id(пароль, соль), из него HKDF
// даёт ключ входа (уходит на сервер) и ключ хранилища (не покидает устройство).
// Argon2id, а не PBKDF2: связка ключей аккаунта лежит на сервере, и тот, кто её
// унёс, перебирает пароли офлайн — память-ёмкая функция делает перебор на GPU
// в разы дороже.
//
// Основной путь — argon2idAsync(): Rust (RustCrypto argon2) в wasm32, встроенный в
// бандл base64'ом (pq_kdf_wasm.js, scripts/build_kdf_wasm.py) — работает в каждой
// оболочке, а не только во вкладке, как web/wasm-pkg. JS ниже — запасной путь там,
// где WebAssembly нет: тот же результат, но в ~25 раз медленнее (746 мс против 29 мс
// при m=19 МиБ, t=2 на Mac; замер 2026-12-04).
//
// Новый экземпляр модуля на каждый вывод: память WASM только растёт, и 84 МиБ после
// входа остались бы висеть в процессе до перезапуска. Модуль компилируется один раз.
//
// Обе реализации проверены против OpenSSL (Node crypto.argon2Sync) байт в байт и по
// вектору RFC 9106 — scripts/crypto_doctor/check_login_kdf.mjs.
//
// 64-битные слова — пары (lo, hi) uint32, младшее первым (как в памяти Argon2).
const ZaliKdf = (() => {
    'use strict';

    // ---- BLAKE2b ---------------------------------------------------------------
    const B2B_IV = new Uint32Array([
        0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
        0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19,
    ]);
    const SIGMA = [
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
        14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
        11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
        7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
        9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
        2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
        12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
        13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
        6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
        10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
    ].map((x) => x * 2);
    const bv = new Uint32Array(32);
    const bm = new Uint32Array(32);

    function add64(a, b) {
        const lo = bv[a] + bv[b];
        bv[a + 1] = bv[a + 1] + bv[b + 1] + (lo >= 0x100000000 ? 1 : 0);
        bv[a] = lo;
    }
    function add64c(a, l, h) {
        const lo = bv[a] + l;
        bv[a + 1] = bv[a + 1] + h + (lo >= 0x100000000 ? 1 : 0);
        bv[a] = lo;
    }
    function b2bG(a, b, c, d, ix, iy) {
        add64(a, b);
        add64c(a, bm[ix], bm[ix + 1]);
        let x0 = bv[d] ^ bv[a], x1 = bv[d + 1] ^ bv[a + 1];
        bv[d] = x1; bv[d + 1] = x0;
        add64(c, d);
        x0 = bv[b] ^ bv[c]; x1 = bv[b + 1] ^ bv[c + 1];
        bv[b] = (x0 >>> 24) ^ (x1 << 8); bv[b + 1] = (x1 >>> 24) ^ (x0 << 8);
        add64(a, b);
        add64c(a, bm[iy], bm[iy + 1]);
        x0 = bv[d] ^ bv[a]; x1 = bv[d + 1] ^ bv[a + 1];
        bv[d] = (x0 >>> 16) ^ (x1 << 16); bv[d + 1] = (x1 >>> 16) ^ (x0 << 16);
        add64(c, d);
        x0 = bv[b] ^ bv[c]; x1 = bv[b + 1] ^ bv[c + 1];
        bv[b] = (x1 >>> 31) ^ (x0 << 1); bv[b + 1] = (x0 >>> 31) ^ (x1 << 1);
    }
    function b2bCompress(h, block, offset, counter, last) {
        for (let i = 0; i < 32; i++) {
            const j = offset + i * 4;
            bm[i] = block[j] | (block[j + 1] << 8) | (block[j + 2] << 16) | (block[j + 3] << 24);
        }
        for (let i = 0; i < 16; i++) { bv[i] = h[i]; bv[i + 16] = B2B_IV[i]; }
        bv[24] ^= counter >>> 0;
        bv[25] ^= Math.floor(counter / 0x100000000);
        if (last) { bv[28] = ~bv[28]; bv[29] = ~bv[29]; }
        for (let r = 0; r < 12; r++) {
            const s = ((r % 10) * 16);
            b2bG(0, 8, 16, 24, SIGMA[s], SIGMA[s + 1]);
            b2bG(2, 10, 18, 26, SIGMA[s + 2], SIGMA[s + 3]);
            b2bG(4, 12, 20, 28, SIGMA[s + 4], SIGMA[s + 5]);
            b2bG(6, 14, 22, 30, SIGMA[s + 6], SIGMA[s + 7]);
            b2bG(0, 10, 20, 30, SIGMA[s + 8], SIGMA[s + 9]);
            b2bG(2, 12, 22, 24, SIGMA[s + 10], SIGMA[s + 11]);
            b2bG(4, 14, 16, 26, SIGMA[s + 12], SIGMA[s + 13]);
            b2bG(6, 8, 18, 28, SIGMA[s + 14], SIGMA[s + 15]);
        }
        for (let i = 0; i < 16; i++) h[i] ^= bv[i] ^ bv[i + 16];
    }

    // Однопроходный BLAKE2b без ключа: outLen 1..64 байт.
    function blake2b(data, outLen = 64) {
        if (!(outLen >= 1 && outLen <= 64)) throw new Error('blake2b: outLen');
        const input = data instanceof Uint8Array ? data : new Uint8Array(data);
        const h = new Uint32Array(B2B_IV);
        h[0] ^= 0x01010000 ^ outLen;
        const pad = new Uint8Array(128);
        let off = 0;
        while (input.length - off > 128) {
            b2bCompress(h, input, off, off + 128, false);
            off += 128;
        }
        pad.set(input.subarray(off));
        b2bCompress(h, pad, 0, input.length, true);
        const out = new Uint8Array(outLen);
        for (let i = 0; i < outLen; i++) out[i] = h[i >> 2] >>> (8 * (i & 3));
        return out;
    }

    function le32(n) {
        return new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);
    }
    function concat(parts) {
        let len = 0;
        for (const p of parts) len += p.length;
        const out = new Uint8Array(len);
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
    }

    // H' из RFC 9106 §3.3 — хэш переменной длины.
    function hPrime(outLen, input) {
        const x = concat([le32(outLen), input]);
        if (outLen <= 64) return blake2b(x, outLen);
        const r = Math.ceil(outLen / 32) - 2;
        const out = new Uint8Array(outLen);
        let v = blake2b(x, 64);
        out.set(v.subarray(0, 32), 0);
        for (let i = 1; i < r; i++) {
            v = blake2b(v, 64);
            out.set(v.subarray(0, 32), i * 32);
        }
        out.set(blake2b(v, outLen - 32 * r), r * 32);
        return out;
    }

    // ---- Перестановка блока Argon2 (BlaMka) -------------------------------------
    // R — рабочий блок, 128 слов по 64 бита = 256 uint32.
    const R = new Uint32Array(256);
    const T = new Uint32Array(256);
    // 16 вызовов P: 8 по строкам, 8 по столбцам; в каждом 16 индексов слов (×2 → uint32).
    const ROUND_IDX = new Uint16Array(16 * 16);
    for (let i = 0; i < 8; i++) {
        for (let k = 0; k < 16; k++) ROUND_IDX[i * 16 + k] = (16 * i + k) * 2;
        for (let k = 0; k < 8; k++) {
            ROUND_IDX[(8 + i) * 16 + 2 * k] = (2 * i + 16 * k) * 2;
            ROUND_IDX[(8 + i) * 16 + 2 * k + 1] = (2 * i + 16 * k + 1) * 2;
        }
    }

    // x + y + 2·lo32(x)·lo32(y) по модулю 2^64; результат — в mixLo/mixHi.
    let mixLo = 0;
    let mixHi = 0;
    function blamka(xl, xh, yl, yh) {
        const x0 = xl & 0xffff, x1 = xl >>> 16, y0 = yl & 0xffff, y1 = yl >>> 16;
        const p00 = x0 * y0, p01 = x0 * y1, p10 = x1 * y0, p11 = x1 * y1;
        const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
        const pl = ((mid << 16) | (p00 & 0xffff)) >>> 0;
        const ph = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) >>> 0;
        const dl = (pl << 1) >>> 0;
        const dh = ((ph << 1) | (pl >>> 31)) >>> 0;
        const lo = (xl >>> 0) + (yl >>> 0) + dl;
        mixLo = lo >>> 0;
        mixHi = (xh + yh + dh + ((lo / 0x100000000) | 0)) >>> 0;
    }

    function gb(a, b, c, d) {
        let al = R[a], ah = R[a + 1], bl = R[b], bh = R[b + 1];
        let cl = R[c], ch = R[c + 1], dl = R[d], dh = R[d + 1];
        let tl, th;
        blamka(al, ah, bl, bh); al = mixLo; ah = mixHi;
        tl = dl ^ al; th = dh ^ ah; dl = th; dh = tl;                                   // >>> 32
        blamka(cl, ch, dl, dh); cl = mixLo; ch = mixHi;
        tl = bl ^ cl; th = bh ^ ch; bl = (tl >>> 24) | (th << 8); bh = (th >>> 24) | (tl << 8);   // >>> 24
        blamka(al, ah, bl, bh); al = mixLo; ah = mixHi;
        tl = dl ^ al; th = dh ^ ah; dl = (tl >>> 16) | (th << 16); dh = (th >>> 16) | (tl << 16); // >>> 16
        blamka(cl, ch, dl, dh); cl = mixLo; ch = mixHi;
        tl = bl ^ cl; th = bh ^ ch; bl = (tl << 1) | (th >>> 31); bh = (th << 1) | (tl >>> 31);   // >>> 63
        R[a] = al; R[a + 1] = ah; R[b] = bl; R[b + 1] = bh;
        R[c] = cl; R[c + 1] = ch; R[d] = dl; R[d + 1] = dh;
    }

    function permute() {
        for (let r = 0; r < 16; r++) {
            const o = r * 16;
            const I = ROUND_IDX;
            gb(I[o], I[o + 4], I[o + 8], I[o + 12]);
            gb(I[o + 1], I[o + 5], I[o + 9], I[o + 13]);
            gb(I[o + 2], I[o + 6], I[o + 10], I[o + 14]);
            gb(I[o + 3], I[o + 7], I[o + 11], I[o + 15]);
            gb(I[o], I[o + 5], I[o + 10], I[o + 15]);
            gb(I[o + 1], I[o + 6], I[o + 11], I[o + 12]);
            gb(I[o + 2], I[o + 7], I[o + 8], I[o + 13]);
            gb(I[o + 3], I[o + 4], I[o + 9], I[o + 14]);
        }
    }

    // dest = G(X, Y) (или G(X, Y) ⊕ dest при withXor — Argon2 v1.3 на проходах > 0).
    function fillBlock(xa, xo, ya, yo, da, dof, withXor) {
        for (let k = 0; k < 256; k++) R[k] = xa[xo + k] ^ ya[yo + k];
        if (withXor) for (let k = 0; k < 256; k++) T[k] = R[k] ^ da[dof + k];
        else T.set(R);
        permute();
        for (let k = 0; k < 256; k++) da[dof + k] = T[k] ^ R[k];
    }

    // floor(a·b / 2^32) для a < 2^32, b < 2^32 без потери точности double.
    function mulHi32(a, b) {
        const bh = b >>> 16, bl = b & 0xffff;
        return Math.floor((a * bh + Math.floor((a * bl) / 0x10000)) / 0x10000);
    }

    const ARGON2_VERSION = 0x13;
    const ARGON2ID = 2;

    function toBytes(v) {
        if (v instanceof Uint8Array) return v;
        if (typeof v === 'string') return new TextEncoder().encode(v);
        if (v == null) return new Uint8Array(0);
        return new Uint8Array(v);
    }

    // Argon2id v1.3. m — память в КиБ (= числу блоков), t — проходы, p — дорожки
    // (исполняются по очереди: потоков в WebView нет, результат от этого не меняется).
    function argon2id(password, salt, { t, m, p = 1, dkLen = 32, secret, ad } = {}) {
        const pw = toBytes(password);
        const s = toBytes(salt);
        const k = toBytes(secret);
        const x = toBytes(ad);
        if (!(Number.isInteger(t) && t >= 1)) throw new Error('argon2id: t');
        if (!(Number.isInteger(p) && p >= 1 && p <= 0xffffff)) throw new Error('argon2id: p');
        if (!(Number.isInteger(m) && m >= 8 * p)) throw new Error('argon2id: m');
        if (!(Number.isInteger(dkLen) && dkLen >= 4)) throw new Error('argon2id: dkLen');
        if (s.length < 8) throw new Error('argon2id: salt');

        const h0 = blake2b(concat([
            le32(p), le32(dkLen), le32(m), le32(t), le32(ARGON2_VERSION), le32(ARGON2ID),
            le32(pw.length), pw, le32(s.length), s, le32(k.length), k, le32(x.length), x,
        ]), 64);

        const blocks = 4 * p * Math.floor(m / (4 * p));
        const laneLen = blocks / p;
        const segLen = laneLen / 4;
        const mem = new Uint32Array(blocks * 256);

        const writeBlock = (index, bytes) => {
            const o = index * 256;
            for (let i = 0; i < 256; i++) {
                const j = i * 4;
                mem[o + i] = bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24);
            }
        };
        for (let lane = 0; lane < p; lane++) {
            writeBlock(lane * laneLen, hPrime(1024, concat([h0, le32(0), le32(lane)])));
            writeBlock(lane * laneLen + 1, hPrime(1024, concat([h0, le32(1), le32(lane)])));
        }

        const zero = new Uint32Array(256);
        const input = new Uint32Array(256);
        const address = new Uint32Array(256);
        const tmp = new Uint32Array(256);
        const nextAddresses = () => {
            input[12] = (input[12] + 1) >>> 0;
            fillBlock(zero, 0, input, 0, tmp, 0, false);
            fillBlock(zero, 0, tmp, 0, address, 0, false);
        };

        for (let pass = 0; pass < t; pass++) {
            for (let slice = 0; slice < 4; slice++) {
                for (let lane = 0; lane < p; lane++) {
                    const independent = pass === 0 && slice < 2;
                    if (independent) {
                        input.fill(0);
                        input[0] = pass; input[2] = lane; input[4] = slice;
                        input[6] = blocks; input[8] = t; input[10] = ARGON2ID;
                    }
                    const start = pass === 0 && slice === 0 ? 2 : 0;
                    if (independent && start === 2) nextAddresses();
                    let cur = lane * laneLen + slice * segLen + start;
                    let prev = cur % laneLen === 0 ? cur + laneLen - 1 : cur - 1;
                    for (let i = start; i < segLen; i++, cur++, prev++) {
                        if (cur % laneLen === 1) prev = cur - 1;
                        let j1, j2;
                        if (independent) {
                            if (i % 128 === 0) nextAddresses();
                            j1 = address[(i % 128) * 2];
                            j2 = address[(i % 128) * 2 + 1];
                        } else {
                            j1 = mem[prev * 256];
                            j2 = mem[prev * 256 + 1];
                        }
                        const refLane = pass === 0 && slice === 0 ? lane : j2 % p;
                        const sameLane = refLane === lane;
                        let area;
                        if (pass === 0) {
                            if (slice === 0) area = i - 1;
                            else area = slice * segLen + (sameLane ? i - 1 : (i === 0 ? -1 : 0));
                        } else {
                            area = laneLen - segLen + (sameLane ? i - 1 : (i === 0 ? -1 : 0));
                        }
                        const rel = area - 1 - mulHi32(area, mulHi32(j1, j1));
                        const startPos = pass !== 0 && slice !== 3 ? (slice + 1) * segLen : 0;
                        const refIndex = refLane * laneLen + ((startPos + rel) % laneLen);
                        fillBlock(mem, prev * 256, mem, refIndex * 256, mem, cur * 256, pass > 0);
                    }
                }
            }
        }

        const last = new Uint32Array(256);
        for (let lane = 0; lane < p; lane++) {
            const o = (lane * laneLen + laneLen - 1) * 256;
            for (let i = 0; i < 256; i++) last[i] ^= mem[o + i];
        }
        const lastBytes = new Uint8Array(1024);
        for (let i = 0; i < 256; i++) {
            const v = last[i];
            lastBytes[i * 4] = v; lastBytes[i * 4 + 1] = v >>> 8;
            lastBytes[i * 4 + 2] = v >>> 16; lastBytes[i * 4 + 3] = v >>> 24;
        }
        mem.fill(0);
        return hPrime(dkLen, lastBytes);
    }

    // ---- WASM ----------------------------------------------------------------------
    let wasmModulePromise = null;
    function wasmModule() {
        if (typeof WebAssembly !== 'object' || typeof ZALI_KDF_WASM_BASE64 !== 'string' || !ZALI_KDF_WASM_BASE64) {
            return Promise.resolve(null);
        }
        if (!wasmModulePromise) {
            wasmModulePromise = (async () => {
                const bin = atob(ZALI_KDF_WASM_BASE64);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                return WebAssembly.compile(bytes);
            })().catch(() => null);
        }
        return wasmModulePromise;
    }

    async function argon2idWasm(module, pw, salt, t, m, p, dkLen) {
        const instance = await WebAssembly.instantiate(module, {});
        const e = instance.exports;
        const put = (b) => {
            const ptr = e.zali_alloc(b.length);
            new Uint8Array(e.memory.buffer, ptr, b.length).set(b);
            return ptr;
        };
        const pp = put(pw);
        const sp = put(salt);
        const op = e.zali_alloc(dkLen);
        try {
            const rc = e.zali_argon2id(pp, pw.length, sp, salt.length, m, t, p, op, dkLen);
            if (rc !== 0) throw new Error(`argon2id wasm: ${rc}`);
            return new Uint8Array(e.memory.buffer, op, dkLen).slice();
        } finally {
            e.zali_free(pp, pw.length);
            e.zali_free(sp, salt.length);
            e.zali_free(op, dkLen);
        }
    }

    // Тот же вывод в одноразовом воркере: Argon2id на 64+ МиБ держит главный поток
    // сотни миллисекунд (на слабом телефоне — секунды), и всё это время вход не
    // отрисовывает даже крутилку. Скомпилированный модуль клонируется в воркер как есть
    // (WebAssembly.Module передаётся через postMessage), пароль и соль уходят копиями с
    // переносом буфера, а сам воркер завершается после ответа — его память освобождается.
    // Не поднялся (запрет blob: в CSP, старый движок) — вывод идёт в главном потоке, как раньше.
    const KDF_WORKER_SOURCE = `
        self.onmessage = async (event) => {
            const { module, pw, salt, t, m, p, dkLen } = event.data;
            try {
                const e = (await WebAssembly.instantiate(module, {})).exports;
                const put = (b) => {
                    const ptr = e.zali_alloc(b.length);
                    new Uint8Array(e.memory.buffer, ptr, b.length).set(b);
                    return ptr;
                };
                const pp = put(pw);
                const sp = put(salt);
                const op = e.zali_alloc(dkLen);
                try {
                    const rc = e.zali_argon2id(pp, pw.length, sp, salt.length, m, t, p, op, dkLen);
                    if (rc !== 0) throw new Error('argon2id wasm: ' + rc);
                    const key = new Uint8Array(e.memory.buffer, op, dkLen).slice();
                    self.postMessage({ ok: true, key }, [key.buffer]);
                } finally {
                    new Uint8Array(e.memory.buffer, pp, pw.length).fill(0);
                    e.zali_free(pp, pw.length);
                    e.zali_free(sp, salt.length);
                    e.zali_free(op, dkLen);
                }
            } catch (error) {
                self.postMessage({ ok: false, error: String((error && error.message) || error) });
            }
        };
    `;
    let kdfWorkerBroken = false;
    const workerUnavailable = () => Object.assign(new Error('argon2id worker unavailable'), { unavailable: true });

    function argon2idInWorker(module, pw, salt, t, m, p, dkLen) {
        return new Promise((resolve, reject) => {
            let worker;
            try {
                const blobUrl = URL.createObjectURL(new Blob([KDF_WORKER_SOURCE], { type: 'text/javascript' }));
                worker = new Worker(blobUrl);
                URL.revokeObjectURL(blobUrl);
            } catch (e) {
                reject(workerUnavailable());
                return;
            }
            const finish = (settle, value) => {
                worker.terminate();
                settle(value);
            };
            worker.onmessage = (event) => {
                const data = event.data || {};
                if (data.ok) finish(resolve, data.key);
                else finish(reject, new Error(data.error || 'argon2id worker'));
            };
            worker.onerror = (event) => {
                event.preventDefault?.();
                finish(reject, workerUnavailable());
            };
            const pwCopy = pw.slice();
            const saltCopy = salt.slice();
            try {
                worker.postMessage({ module, pw: pwCopy, salt: saltCopy, t, m, p, dkLen }, [pwCopy.buffer, saltCopy.buffer]);
            } catch (e) {
                pwCopy.fill(0);
                finish(reject, workerUnavailable());
            }
        });
    }

    // ML-KEM-768 из того же модуля, но в постоянном экземпляре: Argon2id получает
    // свежий на каждый вывод (его 64+ МиБ памяти иначе остались бы навсегда), а KEM
    // держит около мегабайта и зовётся синхронно на каждом конверте.
    function mlKemFromInstance(e) {
        if (typeof e.zali_mlkem768_keygen !== 'function') return null;
        const put = (b) => {
            const ptr = e.zali_alloc(b.length);
            new Uint8Array(e.memory.buffer, ptr, b.length).set(b);
            return ptr;
        };
        const take = (ptr, len) => new Uint8Array(e.memory.buffer, ptr, len).slice();
        const call = (inputs, outLens, fn) => {
            const ins = inputs.map(put);
            const outs = outLens.map((len) => e.zali_alloc(len));
            try {
                const rc = fn(...ins, ...outs);
                return rc === 0 ? outs.map((ptr, i) => take(ptr, outLens[i])) : null;
            } finally {
                ins.forEach((ptr, i) => e.zali_free(ptr, inputs[i].length));
                outs.forEach((ptr, i) => e.zali_free(ptr, outLens[i]));
            }
        };
        return {
            keyGen(seed) {
                const out = call([seed], [1184, 2400], e.zali_mlkem768_keygen);
                if (!out) throw new Error('ML-KEM wasm: keygen');
                return { publicKey: out[0], secretKey: out[1] };
            },
            encapsulate(ek, m) {
                const out = call([ek, m], [1088, 32], e.zali_mlkem768_encaps);
                return out ? { ciphertext: out[0], sharedKey: out[1] } : null;
            },
            decapsulate(dk, ct) {
                const out = call([dk, ct], [32], e.zali_mlkem768_decaps);
                return out ? out[0] : null;
            },
            publicKeyIsValid(ek) {
                const ptr = put(ek);
                try {
                    return e.zali_mlkem768_ek_check(ptr) === 0;
                } finally {
                    e.zali_free(ptr, ek.length);
                }
            },
        };
    }

    // Самопроверка перед подключением: известный сид → ключ, инкапсуляция и
    // декапсуляция сходятся с JS. Битый или чужой модуль не должен молча подменить KEM.
    function mlKemSelfTest(impl) {
        if (typeof ZaliMlKem768 !== 'object' || !ZaliMlKem768.js) return false;
        const seed = new Uint8Array(64).map((_, i) => (i * 37 + 11) & 0xff);
        const m = new Uint8Array(32).map((_, i) => (i * 101 + 3) & 0xff);
        const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
        const w = impl.keyGen(seed);
        const j = ZaliMlKem768.js.keyGenFromSeed(seed);
        if (!same(w.publicKey, j.publicKey) || !same(w.secretKey, j.secretKey)) return false;
        const we = impl.encapsulate(w.publicKey, m);
        const je = ZaliMlKem768.js.encapsulate(j.publicKey, m);
        if (!we || !same(we.ciphertext, je.ciphertext) || !same(we.sharedKey, je.sharedKey)) return false;
        const ss = impl.decapsulate(w.secretKey, je.ciphertext);
        return !!ss && same(ss, je.sharedKey);
    }

    let mlKemReady = null;
    function enableNativeMlKem() {
        if (!mlKemReady) {
            mlKemReady = wasmModule().then(async (module) => {
                if (!module || typeof ZaliMlKem768 !== 'object') return false;
                const instance = await WebAssembly.instantiate(module, {});
                const impl = mlKemFromInstance(instance.exports);
                if (!impl || !mlKemSelfTest(impl)) return false;
                ZaliMlKem768.useNative(impl);
                return true;
            }).catch(() => false);
        }
        return mlKemReady;
    }

    // Основной вход: { key, impl: 'wasm' | 'js' }. Параметры — как у argon2id().
    async function argon2idAsync(password, salt, opts = {}) {
        const pw = toBytes(password);
        const s = toBytes(salt);
        const { t, m, p = 1, dkLen = 32 } = opts;
        if (s.length < 8) throw new Error('argon2id: salt');
        const module = await wasmModule();
        if (module) {
            if (!kdfWorkerBroken && typeof Worker === 'function' && typeof URL?.createObjectURL === 'function') {
                try {
                    return { key: await argon2idInWorker(module, pw, s, t, m, p, dkLen), impl: 'wasm' };
                } catch (error) {
                    if (!error?.unavailable) {
                        if (String(error?.message || '').startsWith('argon2id wasm: 1')) throw error;
                    } else {
                        kdfWorkerBroken = true;
                    }
                }
            }
            try {
                return { key: await argon2idWasm(module, pw, s, t, m, p, dkLen), impl: 'wasm' };
            } catch (error) {
                // Нехватка памяти под WASM на слабом телефоне — пробуем JS: он берёт
                // столько же, но обычным массивом, вне линейной памяти модуля.
                if (String(error?.message || '').startsWith('argon2id wasm: 1')) throw error;
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { key: argon2id(pw, s, { t, m, p, dkLen }), impl: 'js' };
    }

    // На старте, не дожидаясь первого конверта: компиляция асинхронная и дешёвая.
    enableNativeMlKem();

    return { blake2b, argon2id, argon2idAsync, enableNativeMlKem };
})();
