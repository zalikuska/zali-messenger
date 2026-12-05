// --- ML-KEM-768 (FIPS 203) и SHA-3/SHAKE (FIPS 202) на чистом JS. ---
//
// Нужен для гибридных конвертов ключей переписки (key_resolution.js, конверт v3):
// ECDH P-256 защищает от сегодняшних атак, ML-KEM — от «собрать сейчас, вскрыть
// квантовым компьютером потом»: конверты на сервере не удаляются.
//
// Почему не WebCrypto: ML-KEM в WebCrypto есть не во всех движках, на которых живёт
// клиент (WebKit macOS/iOS, WebView2, Android WebView). Основной путь — Rust (RustCrypto
// `ml-kem`) в wasm32, встроенный в бандл (crypto/kdf_wasm → pq_kdf_wasm.js): pq_kdf.js
// компилирует модуль на старте и подключает его через `useNative()`. Быстрее в 2–5 раз
// (keygen 0,47 → 0,09 мс, decaps 0,24 → 0,13 мс на M-серии). Этот JS — запасной путь
// (WASM ещё компилируется или запрещён) и эталон: форматы байт-в-байт одинаковые.
//
// Проверено против OpenSSL 3.6 (Node crypto, ML-KEM-768) байт в байт: открытый ключ
// из того же сида, разделённый секрет в обе стороны, неявный отказ на испорченном
// шифротексте — scripts/crypto_doctor/check_pq.mjs.
//
// Не постоянного времени: JS этого не гарантирует. Для конвертов, которые
// открываются один раз на устройстве получателя, а не по запросу атакующего в
// цикле, это приемлемо; сравнение шифротекстов при неявном отказе всё равно без
// раннего выхода.
const ZaliMlKem768 = (() => {
    'use strict';

    // ---- Keccak-f[1600]: 25 дорожек по 64 бита как пары (lo, hi) uint32 --------
    const RC = new Uint32Array([
        0x00000001, 0x00000000, 0x00008082, 0x00000000, 0x0000808a, 0x80000000, 0x80008000, 0x80000000,
        0x0000808b, 0x00000000, 0x80000001, 0x00000000, 0x80008081, 0x80000000, 0x00008009, 0x80000000,
        0x0000008a, 0x00000000, 0x00000088, 0x00000000, 0x80008009, 0x00000000, 0x8000000a, 0x00000000,
        0x8000808b, 0x00000000, 0x0000008b, 0x80000000, 0x00008089, 0x80000000, 0x00008003, 0x80000000,
        0x00008002, 0x80000000, 0x00000080, 0x80000000, 0x0000800a, 0x00000000, 0x8000000a, 0x80000000,
        0x80008081, 0x80000000, 0x00008080, 0x80000000, 0x80000001, 0x00000000, 0x80008008, 0x80000000,
    ]);
    const RHO = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
    // Куда переезжает дорожка x+5y на шаге π: (x, y) → (y, 2x+3y).
    const PI = new Uint8Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) PI[x + 5 * y] = y + 5 * ((2 * x + 3 * y) % 5);

    const B = new Uint32Array(50);
    const C = new Uint32Array(10);

    function keccakF(s) {
        for (let round = 0; round < 24; round++) {
            for (let x = 0; x < 5; x++) {
                C[2 * x] = s[2 * x] ^ s[2 * x + 10] ^ s[2 * x + 20] ^ s[2 * x + 30] ^ s[2 * x + 40];
                C[2 * x + 1] = s[2 * x + 1] ^ s[2 * x + 11] ^ s[2 * x + 21] ^ s[2 * x + 31] ^ s[2 * x + 41];
            }
            for (let x = 0; x < 5; x++) {
                const p = ((x + 4) % 5) * 2;
                const n = ((x + 1) % 5) * 2;
                const dl = C[p] ^ ((C[n] << 1) | (C[n + 1] >>> 31));
                const dh = C[p + 1] ^ ((C[n + 1] << 1) | (C[n] >>> 31));
                for (let y = 0; y < 25; y += 5) {
                    s[2 * (x + y)] ^= dl;
                    s[2 * (x + y) + 1] ^= dh;
                }
            }
            for (let i = 0; i < 25; i++) {
                const lo = s[2 * i];
                const hi = s[2 * i + 1];
                const r = RHO[i];
                const t = 2 * PI[i];
                if (r === 0) {
                    B[t] = lo; B[t + 1] = hi;
                } else if (r < 32) {
                    B[t] = (lo << r) | (hi >>> (32 - r));
                    B[t + 1] = (hi << r) | (lo >>> (32 - r));
                } else if (r === 32) {
                    B[t] = hi; B[t + 1] = lo;
                } else {
                    const m = r - 32;
                    B[t] = (hi << m) | (lo >>> (32 - m));
                    B[t + 1] = (lo << m) | (hi >>> (32 - m));
                }
            }
            for (let y = 0; y < 25; y += 5) {
                for (let x = 0; x < 5; x++) {
                    const i = 2 * (x + y);
                    const a = 2 * (((x + 1) % 5) + y);
                    const b = 2 * (((x + 2) % 5) + y);
                    s[i] = B[i] ^ (~B[a] & B[b]);
                    s[i + 1] = B[i + 1] ^ (~B[a + 1] & B[b + 1]);
                }
            }
            s[0] ^= RC[2 * round];
            s[1] ^= RC[2 * round + 1];
        }
    }

    // Губка: впитать всё сразу, отжимать сколько угодно (SHAKE128 в SampleNTT
    // читается кусками до набора 256 коэффициентов).
    class Sponge {
        constructor(rate, domain, input) {
            this.rate = rate;
            this.s = new Uint32Array(50);
            this.pos = rate;
            const block = new Uint8Array(rate);
            let off = 0;
            for (;;) {
                const take = Math.min(rate, input.length - off);
                block.fill(0);
                block.set(input.subarray(off, off + take));
                off += take;
                if (take < rate) {
                    block[take] ^= domain;
                    block[rate - 1] ^= 0x80;
                    this.absorbBlock(block);
                    break;
                }
                this.absorbBlock(block);
            }
            this.out = new Uint8Array(rate);
        }

        absorbBlock(block) {
            const s = this.s;
            for (let i = 0; i < this.rate; i += 4) {
                s[i >> 2] ^= block[i] | (block[i + 1] << 8) | (block[i + 2] << 16) | (block[i + 3] << 24);
            }
            keccakF(s);
        }

        squeeze(len) {
            const result = new Uint8Array(len);
            for (let i = 0; i < len; i++) {
                if (this.pos === this.rate) {
                    if (this.started) keccakF(this.s);
                    this.started = true;
                    for (let j = 0; j < this.rate; j += 4) {
                        const w = this.s[j >> 2];
                        this.out[j] = w & 0xff;
                        this.out[j + 1] = (w >>> 8) & 0xff;
                        this.out[j + 2] = (w >>> 16) & 0xff;
                        this.out[j + 3] = (w >>> 24) & 0xff;
                    }
                    this.pos = 0;
                }
                result[i] = this.out[this.pos++];
            }
            return result;
        }
    }

    const sha3_256 = (data) => new Sponge(136, 0x06, data).squeeze(32);
    const sha3_512 = (data) => new Sponge(72, 0x06, data).squeeze(64);
    const shake128 = (data, len) => new Sponge(168, 0x1f, data).squeeze(len);
    const shake256 = (data, len) => new Sponge(136, 0x1f, data).squeeze(len);

    // ---- ML-KEM-768 --------------------------------------------------------
    const N = 256;
    const Q = 3329;
    const K = 3;
    const ETA1 = 2;
    const ETA2 = 2;
    const DU = 10;
    const DV = 4;
    const EK_BYTES = 384 * K + 32;          // 1184
    const DK_BYTES = 768 * K + 96;          // 2400
    const CT_BYTES = 32 * (DU * K + DV);    // 1088

    const modq = (x) => ((x % Q) + Q) % Q;
    const bitRev7 = (i) => {
        let r = 0;
        for (let b = 0; b < 7; b++) r |= ((i >> b) & 1) << (6 - b);
        return r;
    };
    const powq = (base, exp) => {
        let r = 1;
        let b = base % Q;
        let e = exp;
        while (e > 0) {
            if (e & 1) r = (r * b) % Q;
            b = (b * b) % Q;
            e >>= 1;
        }
        return r;
    };
    const ZETAS = new Int32Array(128);
    const GAMMAS = new Int32Array(128);
    for (let i = 0; i < 128; i++) {
        ZETAS[i] = powq(17, bitRev7(i));
        GAMMAS[i] = powq(17, 2 * bitRev7(i) + 1);
    }

    function ntt(f) {
        let i = 1;
        for (let len = 128; len >= 2; len >>= 1) {
            for (let start = 0; start < N; start += 2 * len) {
                const zeta = ZETAS[i++];
                for (let j = start; j < start + len; j++) {
                    const t = (zeta * f[j + len]) % Q;
                    f[j + len] = (f[j] - t + Q) % Q;
                    f[j] = (f[j] + t) % Q;
                }
            }
        }
        return f;
    }

    function nttInverse(f) {
        let i = 127;
        for (let len = 2; len <= 128; len <<= 1) {
            for (let start = 0; start < N; start += 2 * len) {
                const zeta = ZETAS[i--];
                for (let j = start; j < start + len; j++) {
                    const t = f[j];
                    f[j] = (t + f[j + len]) % Q;
                    f[j + len] = (zeta * ((f[j + len] - t + Q) % Q)) % Q;
                }
            }
        }
        for (let j = 0; j < N; j++) f[j] = (f[j] * 3303) % Q;
        return f;
    }

    // acc += f ∘ g (умножение в NTT-представлении).
    function multiplyNttsAdd(acc, f, g) {
        for (let i = 0; i < 128; i++) {
            const a0 = f[2 * i], a1 = f[2 * i + 1];
            const b0 = g[2 * i], b1 = g[2 * i + 1];
            const c0 = (a0 * b0 + ((a1 * b1) % Q) * GAMMAS[i]) % Q;
            const c1 = (a0 * b1 + a1 * b0) % Q;
            acc[2 * i] = (acc[2 * i] + c0) % Q;
            acc[2 * i + 1] = (acc[2 * i + 1] + c1) % Q;
        }
        return acc;
    }

    function sampleNtt(rho, j, i) {
        const seed = new Uint8Array(34);
        seed.set(rho);
        seed[32] = j;
        seed[33] = i;
        const xof = new Sponge(168, 0x1f, seed);
        const a = new Int32Array(N);
        let n = 0;
        while (n < N) {
            const c = xof.squeeze(3);
            const d1 = c[0] + 256 * (c[1] & 0x0f);
            const d2 = (c[1] >> 4) + 16 * c[2];
            if (d1 < Q) a[n++] = d1;
            if (d2 < Q && n < N) a[n++] = d2;
        }
        return a;
    }

    function samplePolyCbd(bytes, eta) {
        const f = new Int32Array(N);
        for (let i = 0; i < N; i++) {
            let x = 0;
            let y = 0;
            for (let j = 0; j < eta; j++) {
                const bx = 2 * i * eta + j;
                const by = 2 * i * eta + eta + j;
                x += (bytes[bx >> 3] >> (bx & 7)) & 1;
                y += (bytes[by >> 3] >> (by & 7)) & 1;
            }
            f[i] = modq(x - y);
        }
        return f;
    }

    function prf(eta, s, b) {
        const input = new Uint8Array(33);
        input.set(s);
        input[32] = b;
        return shake256(input, 64 * eta);
    }

    function byteEncode(f, d, out, offset) {
        let acc = 0;
        let bits = 0;
        let o = offset;
        for (let i = 0; i < N; i++) {
            acc |= f[i] << bits;
            bits += d;
            while (bits >= 8) {
                out[o++] = acc & 0xff;
                acc >>>= 8;
                bits -= 8;
            }
        }
        return o;
    }

    function byteDecode(bytes, d, offset) {
        const f = new Int32Array(N);
        const mask = (1 << d) - 1;
        let acc = 0;
        let bits = 0;
        let o = offset;
        for (let i = 0; i < N; i++) {
            while (bits < d) {
                acc |= bytes[o++] << bits;
                bits += 8;
            }
            f[i] = acc & mask;
            acc >>>= d;
            bits -= d;
        }
        return f;
    }

    // round(2^d·x / q) mod 2^d и round(q·y / 2^d) — целочисленно, без float.
    const compress = (x, d) => Math.floor(((x << (d + 1)) + Q) / (2 * Q)) & ((1 << d) - 1);
    const decompress = (y, d) => (Q * y + (1 << (d - 1))) >> d;

    function expandMatrix(rho) {
        const a = [];
        for (let i = 0; i < K; i++) {
            a.push([]);
            for (let j = 0; j < K; j++) a[i].push(sampleNtt(rho, j, i));
        }
        return a;
    }

    function concat(...parts) {
        const total = parts.reduce((n, p) => n + p.length, 0);
        const out = new Uint8Array(total);
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
    }

    function pkeKeyGen(d) {
        const g = sha3_512(concat(d, Uint8Array.of(K)));
        const rho = g.subarray(0, 32);
        const sigma = g.subarray(32, 64);
        const a = expandMatrix(rho);
        let counter = 0;
        const s = [];
        const e = [];
        for (let i = 0; i < K; i++) s.push(ntt(samplePolyCbd(prf(ETA1, sigma, counter++), ETA1)));
        for (let i = 0; i < K; i++) e.push(ntt(samplePolyCbd(prf(ETA1, sigma, counter++), ETA1)));
        const ek = new Uint8Array(EK_BYTES);
        const dk = new Uint8Array(384 * K);
        for (let i = 0; i < K; i++) {
            const t = Int32Array.from(e[i]);
            for (let j = 0; j < K; j++) multiplyNttsAdd(t, a[i][j], s[j]);
            byteEncode(t, 12, ek, 384 * i);
            byteEncode(s[i], 12, dk, 384 * i);
        }
        ek.set(rho, 384 * K);
        return { ek, dk };
    }

    // Разобранный открытый ключ (t̂ и матрица Â) — почти половина цены шифрования.
    // Рассылка ключей шифрует на одно и то же устройство по каждой переписке
    // подряд, а распаковка перешифровывает своим же ключом — поэтому несколько
    // последних ключей держим разобранными. Совпадение — по всем байтам ключа.
    const expandedKeys = new Map();
    function expandPublicKey(ek) {
        let id = '';
        for (let i = 384 * K; i < 384 * K + 32; i++) id += String.fromCharCode(ek[i]);
        const hit = expandedKeys.get(id);
        if (hit && hit.ek.length === ek.length && hit.ek.every((b, i) => b === ek[i])) return hit;
        const t = [];
        for (let i = 0; i < K; i++) t.push(byteDecode(ek, 12, 384 * i));
        const entry = { ek: Uint8Array.from(ek), t, a: expandMatrix(ek.subarray(384 * K, 384 * K + 32)) };
        expandedKeys.set(id, entry);
        if (expandedKeys.size > 16) expandedKeys.delete(expandedKeys.keys().next().value);
        return entry;
    }

    function pkeEncrypt(ek, m, r) {
        const { t, a } = expandPublicKey(ek);
        let counter = 0;
        const y = [];
        for (let i = 0; i < K; i++) y.push(ntt(samplePolyCbd(prf(ETA1, r, counter++), ETA1)));
        const e1 = [];
        for (let i = 0; i < K; i++) e1.push(samplePolyCbd(prf(ETA2, r, counter++), ETA2));
        const e2 = samplePolyCbd(prf(ETA2, r, counter), ETA2);
        const ct = new Uint8Array(CT_BYTES);
        let o = 0;
        for (let i = 0; i < K; i++) {
            const u = new Int32Array(N);
            for (let j = 0; j < K; j++) multiplyNttsAdd(u, a[j][i], y[j]);
            nttInverse(u);
            for (let n = 0; n < N; n++) u[n] = compress((u[n] + e1[i][n]) % Q, DU);
            o = byteEncode(u, DU, ct, o);
        }
        const mu = byteDecode(m, 1, 0);
        const v = new Int32Array(N);
        for (let j = 0; j < K; j++) multiplyNttsAdd(v, t[j], y[j]);
        nttInverse(v);
        for (let n = 0; n < N; n++) v[n] = compress((v[n] + e2[n] + decompress(mu[n], 1)) % Q, DV);
        byteEncode(v, DV, ct, o);
        return ct;
    }

    function pkeDecrypt(dkPke, ct) {
        const w = new Int32Array(N);
        for (let i = 0; i < K; i++) {
            const u = byteDecode(ct, DU, 32 * DU * i);
            for (let n = 0; n < N; n++) u[n] = decompress(u[n], DU);
            ntt(u);
            const s = byteDecode(dkPke, 12, 384 * i);
            multiplyNttsAdd(w, s, u);
        }
        nttInverse(w);
        const v = byteDecode(ct, DV, 32 * DU * K);
        const m = new Int32Array(N);
        for (let n = 0; n < N; n++) m[n] = compress(modq(decompress(v[n], DV) - w[n]), 1);
        const out = new Uint8Array(32);
        byteEncode(m, 1, out, 0);
        return out;
    }

    // Проверка модуля открытого ключа (FIPS 203, 7.2): все коэффициенты < q.
    function ekIsValid(ek) {
        if (!(ek instanceof Uint8Array) || ek.length !== EK_BYTES) return false;
        const check = new Uint8Array(384);
        for (let i = 0; i < K; i++) {
            const f = byteDecode(ek, 12, 384 * i);
            for (let n = 0; n < N; n++) if (f[n] >= Q) return false;
            byteEncode(f, 12, check, 0);
            for (let b = 0; b < 384; b++) if (check[b] !== ek[384 * i + b]) return false;
        }
        return true;
    }

    function randomBytes(len) {
        const out = new Uint8Array(len);
        crypto.getRandomValues(out);
        return out;
    }

    /** Ключи из 64-байтного сида d‖z (тот же порядок, что «raw-seed» у OpenSSL). */
    function keyGenFromSeed(seed) {
        if (!(seed instanceof Uint8Array) || seed.length !== 64) throw new Error('ML-KEM: сид должен быть 64 байта');
        const d = seed.subarray(0, 32);
        const z = seed.subarray(32, 64);
        const { ek, dk: dkPke } = pkeKeyGen(d);
        const dk = concat(dkPke, ek, sha3_256(ek), z);
        return { publicKey: ek, secretKey: dk };
    }

    // Rust/WASM-реализация (pq_kdf.js → useNative). Синхронная, как и JS: модуль
    // компилируется асинхронно на старте, до этого работает JS.
    let native = null;
    function useNative(impl) {
        native = impl && typeof impl.keyGen === 'function' ? impl : null;
    }

    function keyGenFromSeedAny(seed) {
        if (!(seed instanceof Uint8Array) || seed.length !== 64) throw new Error('ML-KEM: сид должен быть 64 байта');
        return native ? native.keyGen(seed) : keyGenFromSeed(seed);
    }

    function encapsulateAny(ek, m = randomBytes(32)) {
        if (!native) return encapsulate(ek, m);
        if (!(ek instanceof Uint8Array) || ek.length !== EK_BYTES) throw new Error('ML-KEM: некорректный открытый ключ');
        const out = native.encapsulate(ek, m);
        if (!out) throw new Error('ML-KEM: некорректный открытый ключ');
        return out;
    }

    function decapsulateAny(dk, ct) {
        if (!native) return decapsulate(dk, ct);
        if (!(dk instanceof Uint8Array) || dk.length !== DK_BYTES) throw new Error('ML-KEM: некорректный закрытый ключ');
        if (!(ct instanceof Uint8Array) || ct.length !== CT_BYTES) throw new Error('ML-KEM: некорректный шифротекст');
        const out = native.decapsulate(dk, ct);
        if (!out) throw new Error('ML-KEM: закрытый ключ не сходится с открытым');
        return out;
    }

    function ekIsValidAny(ek) {
        if (!(ek instanceof Uint8Array) || ek.length !== EK_BYTES) return false;
        return native ? native.publicKeyIsValid(ek) : ekIsValid(ek);
    }

    function encapsulate(ek, m = randomBytes(32)) {
        if (!ekIsValid(ek)) throw new Error('ML-KEM: некорректный открытый ключ');
        const g = sha3_512(concat(m, sha3_256(ek)));
        const sharedKey = g.slice(0, 32);
        const ciphertext = pkeEncrypt(ek, m, g.subarray(32, 64));
        return { sharedKey, ciphertext };
    }

    function decapsulate(dk, ct) {
        if (!(dk instanceof Uint8Array) || dk.length !== DK_BYTES) throw new Error('ML-KEM: некорректный закрытый ключ');
        if (!(ct instanceof Uint8Array) || ct.length !== CT_BYTES) throw new Error('ML-KEM: некорректный шифротекст');
        const dkPke = dk.subarray(0, 384 * K);
        const ek = dk.subarray(384 * K, 768 * K + 32);
        const h = dk.subarray(768 * K + 32, 768 * K + 64);
        const z = dk.subarray(768 * K + 64, 768 * K + 96);
        const hCheck = sha3_256(ek);
        let bad = 0;
        for (let i = 0; i < 32; i++) bad |= hCheck[i] ^ h[i];
        if (bad) throw new Error('ML-KEM: закрытый ключ не сходится с открытым');
        const m = pkeDecrypt(dkPke, ct);
        const g = sha3_512(concat(m, h));
        const reject = shake256(concat(z, ct), 32);
        const again = pkeEncrypt(ek, m, g.subarray(32, 64));
        let diff = 0;
        for (let i = 0; i < CT_BYTES; i++) diff |= again[i] ^ ct[i];
        // Неявный отказ: при несовпадении — псевдослучайный ключ из z, без ошибки.
        const mask = diff === 0 ? 0xff : 0;
        const out = new Uint8Array(32);
        for (let i = 0; i < 32; i++) out[i] = (g[i] & mask) | (reject[i] & ~mask & 0xff);
        return out;
    }

    return Object.freeze({
        name: 'ML-KEM-768',
        PUBLIC_KEY_BYTES: EK_BYTES,
        SECRET_KEY_BYTES: DK_BYTES,
        CIPHERTEXT_BYTES: CT_BYTES,
        SEED_BYTES: 64,
        keyGenFromSeed: keyGenFromSeedAny,
        keyGen: () => {
            const seed = randomBytes(64);
            return { seed, ...keyGenFromSeedAny(seed) };
        },
        encapsulate: encapsulateAny,
        decapsulate: decapsulateAny,
        publicKeyIsValid: ekIsValidAny,
        useNative,
        impl: () => (native ? 'wasm' : 'js'),
        // Чистый JS без WASM — для сверки в crypto_doctor.
        js: Object.freeze({ keyGenFromSeed, encapsulate, decapsulate, publicKeyIsValid: ekIsValid }),
        sha3_256, sha3_512, shake128, shake256,
    });
})();
