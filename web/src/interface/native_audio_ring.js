/*
 * Буфер между оболочкой и WebRTC для нативного звука (микрофон, звук системы) на macOS.
 *
 * Кадры микрофона приходят по 10 мс через ГЛАВНЫЙ поток страницы (WebSocket → postMessage),
 * а аудиопоток забирает по 128 отсчётов строго по часам. Любая заминка страницы (перерисовка,
 * открытие чата) — дыра в голосе. Прежнее кольцо в такой момент отдавало жёсткую тишину, а
 * когда задержанное приходило пачкой, выбрасывало всё сверх 80 мс — слоги пропадали насовсем
 * (жалоба «небольшие проглатывания звука», 2026-12-22).
 *
 * Увести приём в воркер нельзя: в WebKit сообщения из воркера в AudioWorklet тоже идут через
 * главный поток (проверено на WebKit 2388: пауза страницы 300 мс — разрыв 304 мс), а
 * SharedArrayBuffer без cross-origin isolation недоступен.
 *
 * Поэтому буфер эластичный, как NetEq у приёмника WebRTC:
 *  - данных нет — продолжает последний период голоса с затуханием, а не обрывает его;
 *  - пришла пачка — ничего не выбрасывает, а догоняет: вырезает по целому периоду голоса
 *    (с перекрёстным переходом), то есть чуть ускоряет речь без смены высоты;
 *  - запас растёт после заминок и сам уменьшается, когда их нет;
 *  - расхождение часов микрофона и вывода гасится теми же вставками и вырезами.
 */
class ZaliElasticRing {
    constructor() {
        this.buf = new Float32Array(48000);
        this.read = 0;
        this.size = 0;
        // Запас: столько отсчётов должно оставаться прямо перед приходом следующего блока.
        this.reserve = ZaliElasticRing.RESERVE_MIN;
        this.playing = false;
        // Меньшее из наполнений за окно — настоящий запас (само наполнение скачет на блок).
        this.low = Infinity;
        this.lowAge = 0;
        this.sinceEdit = 0;
        this.calm = 0;
        // Продолжение голоса на недоборе: период и сколько отсчётов уже выдано.
        this.period = 0;
        this.concealed = 0;
        this.tail = new Float32Array(1200);
        this.fadeIn = 0;
        this.stats = { underruns: 0, concealed: 0, skipped: 0, stretched: 0, dropped: 0, stallMax: 0 };
    }

    at(i) {
        const n = this.buf.length;
        return this.buf[(((this.read + i) % n) + n) % n];
    }

    set(i, v) {
        const n = this.buf.length;
        this.buf[(((this.read + i) % n) + n) % n] = v;
    }

    push(pcm) {
        const R = ZaliElasticRing;
        if (this.size + pcm.length > R.KEEP_MAX) {
            // Страница стояла дольше полусекунды: догонять речью уже нечего, остаётся свежее.
            const keep = Math.max(0, Math.min(this.size, this.reserve));
            const drop = this.size - keep;
            this.read = (this.read + drop) % this.buf.length;
            this.size = keep;
            this.stats.dropped += drop;
            this.fadeIn = R.FADE;
        }
        for (let i = 0; i < pcm.length; i++) this.set(this.size + i, pcm[i]);
        this.size += pcm.length;
    }

    pull(out) {
        const R = ZaliElasticRing;
        const n = out.length;
        if (!this.playing) {
            if (this.size < this.reserve + R.BLOCK) {
                this.conceal(out, 0);
                return;
            }
            this.playing = true;
            this.fadeIn = R.FADE;
            this.low = Infinity;
            this.lowAge = 0;
            if (this.concealed) {
                this.stats.stallMax = Math.max(this.stats.stallMax, this.concealed);
                // Одна долгая остановка (300 мс) не повод держать такой запас весь звонок.
                this.reserve = Math.min(R.RESERVE_MAX, this.reserve + Math.max(240, Math.min(this.concealed, 960)));
            }
        }
        this.balance(n);
        const have = Math.min(n, this.size);
        for (let i = 0; i < have; i++) out[i] = this.at(i);
        this.read = (this.read + have) % this.buf.length;
        this.size -= have;
        if (this.fadeIn > 0) {
            // Вход после недобора: продолжение прежнего голоса переходит в новый.
            for (let i = 0; i < have && this.fadeIn > 0; i++, this.fadeIn--) {
                const w = 1 - this.fadeIn / R.FADE;
                out[i] = out[i] * w + this.concealSample() * (1 - w);
            }
            if (this.fadeIn === 0) this.concealed = 0;
        }
        this.remember(out, have);
        if (have < n) {
            this.playing = false;
            this.stats.underruns += 1;
            this.calm = 0;
            this.concealed = 0;
            this.fadeIn = 0;
            this.period = this.findPeriod();
            this.conceal(out, have);
            return;
        }
        this.calm += n;
        if (this.calm >= 48000) {
            this.calm = 0;
            this.reserve = Math.max(R.RESERVE_MIN, this.reserve - 48);
        }
        if (this.lowAge >= R.LOW_WINDOW) { this.low = this.size; this.lowAge = 0; }
        this.low = Math.min(this.low, this.size);
        this.lowAge += n;
        this.sinceEdit += n;
    }

    /** Держит запас: вырезает или повторяет целый период голоса. */
    balance(n) {
        const R = ZaliElasticRing;
        if (!Number.isFinite(this.low) || this.lowAge < R.LOW_WINDOW / 2) return;
        const excess = this.low - this.reserve;
        if (excess > R.BLOCK) {
            // Чем больше накопилось, тем чаще: 20–50 мс между вырезами.
            if (this.sinceEdit < (excess > 2880 ? 960 : 2400)) return;
            const max = Math.min(R.PERIOD_MAX, excess, this.size - R.WINDOW - n);
            const cut = max >= R.PERIOD_MIN ? this.matchLag(1, max) : null;
            if (!cut || (cut.score < 0.5 && excess < 4800)) return;
            for (let k = 0; k < R.WINDOW; k++) {
                const w = (k + 0.5) / R.WINDOW;
                this.set(cut.lag + k, this.at(k) * (1 - w) + this.at(cut.lag + k) * w);
            }
            this.read = (this.read + cut.lag) % this.buf.length;
            this.size -= cut.lag;
            this.low -= cut.lag;
            this.stats.skipped += cut.lag;
            this.sinceEdit = 0;
        } else if (this.low < R.RESERVE_MIN / 4 && this.size >= R.WINDOW + n && this.sinceEdit >= 2400) {
            // Часы вывода быстрее часов микрофона: запас тает — повторить один период.
            const add = this.matchLag(-1, R.PERIOD_MAX);
            if (!add || add.score < 0.5) return;
            const mixed = new Float32Array(R.WINDOW);
            for (let k = 0; k < R.WINDOW; k++) {
                const w = (k + 0.5) / R.WINDOW;
                mixed[k] = this.at(k) * (1 - w) + this.at(k - add.lag) * w;
            }
            this.read = (this.read - add.lag + this.buf.length) % this.buf.length;
            this.size += add.lag;
            for (let k = 0; k < R.WINDOW; k++) this.set(k, mixed[k]);
            this.low += add.lag;
            this.stats.stretched += add.lag;
            this.sinceEdit = 0;
        }
    }

    /** Сдвиг (вперёд 1 или назад −1), на котором звук больше всего похож на сам себя. */
    matchLag(sign, max) {
        const R = ZaliElasticRing;
        const score = (lag, step) => {
            let dot = 0;
            let a = 1e-9;
            let b = 1e-9;
            for (let k = 0; k < R.WINDOW; k += step) {
                const x = this.at(k);
                const y = this.at(k + sign * lag);
                dot += x * y;
                a += x * x;
                b += y * y;
            }
            // Тишина: любой вырез не слышен.
            if (a / (R.WINDOW / step) < 1e-7 && b / (R.WINDOW / step) < 1e-7) return 1;
            return dot / Math.sqrt(a * b);
        };
        let best = { lag: 0, score: -2 };
        for (let lag = R.PERIOD_MIN; lag <= max; lag += 6) {
            const s = score(lag, 4);
            if (s > best.score) best = { lag, score: s };
        }
        const around = best.lag;
        best.score = -2;
        for (let lag = Math.max(R.PERIOD_MIN, around - 5); lag <= Math.min(max, around + 5); lag++) {
            const s = score(lag, 2);
            if (s > best.score) best = { lag, score: s };
        }
        return best.lag ? best : null;
    }

    remember(out, have) {
        const keep = this.tail.length;
        if (have >= keep) { this.tail.set(out.subarray(have - keep, have)); return; }
        this.tail.copyWithin(0, have);
        for (let i = 0; i < have; i++) this.tail[keep - have + i] = out[i];
    }

    /** Период последнего выданного звука. */
    findPeriod() {
        const t = this.tail;
        const end = t.length;
        const w = 480;
        let best = 240;
        let top = -2;
        for (let lag = 120; lag <= end - w; lag += 3) {
            let dot = 0;
            let b = 1e-9;
            for (let k = 0; k < w; k += 3) {
                const x = t[end - w + k];
                const y = t[end - w + k - lag];
                dot += x * y;
                b += y * y;
            }
            const s = dot / Math.sqrt(b);
            if (s > top) { top = s; best = lag; }
        }
        return best;
    }

    concealSample() {
        const R = ZaliElasticRing;
        const k = this.concealed;
        this.concealed += 1;
        if (!this.period || k >= R.CONCEAL) return 0;
        return this.tail[this.tail.length - this.period + (k % this.period)] * (1 - k / R.CONCEAL);
    }

    conceal(out, from) {
        for (let i = from; i < out.length; i++) out[i] = this.concealSample();
        // До первого звука это не дыра, а ожидание начала.
        if (this.stats.underruns) this.stats.concealed += out.length - from;
    }
}
// Отсчёты на 48 кГц.
ZaliElasticRing.BLOCK = 480;
// Меньше 20 мс — дыра на каждой перерисовке страницы (обычные заминки — 15–30 мс).
ZaliElasticRing.RESERVE_MIN = 960;
ZaliElasticRing.RESERVE_MAX = 3360;
ZaliElasticRing.KEEP_MAX = 24000;
ZaliElasticRing.FADE = 240;
ZaliElasticRing.WINDOW = 480;
ZaliElasticRing.PERIOD_MIN = 120;
ZaliElasticRing.PERIOD_MAX = 960;
ZaliElasticRing.LOW_WINDOW = 4800;
ZaliElasticRing.CONCEAL = 1440;

/** Исходник AudioWorklet: класс выше (текстом) и обёртка процессора. */
function zaliAudioRingWorkletSource() {
    const constants = Object.entries(ZaliElasticRing).map(([key, value]) => `Ring[${JSON.stringify(key)}] = ${Number(value)};`).join('\n');
    return `
const Ring = ${ZaliElasticRing.toString()};
const ZaliElasticRing = Ring;
${constants}
class ZaliNativeAudioRing extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new Ring();
    this.reportAt = 0;
    this.port.onmessage = (e) => { if (e.data instanceof Float32Array) this.ring.push(e.data); };
  }
  process(inputs, outputs) {
    const out = outputs[0][0];
    if (!out) return true;
    this.ring.pull(out);
    if (currentTime >= this.reportAt) {
      this.reportAt = currentTime + 5;
      this.port.postMessage({ stats: { ...this.ring.stats, reserve: this.ring.reserve } });
    }
    return true;
  }
}
registerProcessor('zali-native-audio-ring', ZaliNativeAudioRing);
`;
}
