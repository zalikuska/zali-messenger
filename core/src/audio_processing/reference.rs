//! Опорный сигнал в часах микрофона.
//!
//! AEC3 ищет эхо только ПОЗЖЕ опорного сигнала и считает, что задержка между ними не
//! меняется. В приложении оба потока приходят от разных устройств: со своими метками
//! времени (у драйверов они дрожат на доли миллисекунды и больше) и со своими кварцами
//! (колонки монитора и USB-микрофон расходятся на 50–300 миллионных). Раньше опорный
//! подбирался по меткам целыми кадрами: дрожание меток и расхождение часов превращались
//! в скачки по 10 мс, фильтр каждый раз учился заново, а детектор эха (`EchoProbe`) терял
//! пик и решал, что эха нет.
//!
//! Поэтому у каждого потока — сглаженные часы (`StreamClock`: номер отсчёта → время), а
//! кадр опорного сигнала пересчитывается дробным пересэмплированием ровно в те моменты,
//! когда микрофон снимал свои отсчёты. На кадр микрофона всегда приходится один кадр
//! опорного — без вставленных и выброшенных.
//!
//! Метки — время устройства одних часов (host time / QPC) в нс.

use super::{FRAME, FRAME_NS, MAX_LEAD_NS, NS_PER_SAMPLE, STALL_NS};

/// Метка дальше этого от сглаженных часов — не дрожание, а сбой: одиночная не учитывается,
/// `GLITCH_RUN` согласных подряд — разрыв потока.
const GLITCH_NS: f64 = 4e6;
const GLITCH_AGREE_NS: f64 = 3e6;
const GLITCH_RUN: u32 = 3;
/// Разрыв длиннее этого сомнений не вызывает (пауза WASAPI loopback, новое устройство).
const BREAK_NS: f64 = 100e6;
/// Разброс меток (СКО) и начальная неуверенность в частоте устройства.
const TS_NOISE_NS: f64 = 0.5e6;
const RATE_PRIOR: f64 = 100e-6;
/// Уход частоты и фазы за 1 нс (дисперсия): кварц греется, но медленно. С этими числами
/// часы усредняют метки за десяток секунд.
const RATE_WALK: f64 = 0.2e-6 * 0.2e-6 / 1e9;
const PHASE_WALK: f64 = 2e3 * 2e3 / 1e9;
/// Больше не бывает у исправного устройства.
const RATE_LIMIT: f64 = 1000e-6;

/// Номер отсчёта потока → время: фильтр Калмана по меткам блоков (фаза и частота).
struct StreamClock {
    /// Отсчёт и его время, нс от начала шкалы (`Reference::origin`).
    index: i64,
    time: f64,
    /// Отклонение длительности отсчёта от номинала, доли.
    rate: f64,
    p: [f64; 3],
    started: bool,
    glitches: u32,
    last_err: f64,
    /// Сглаженный |метка − часы|, нс.
    jitter: f64,
}

/// Поток прервался: метка отличается от ожидаемой на столько нс.
struct Break(f64);

impl StreamClock {
    fn new() -> Self {
        Self { index: 0, time: 0.0, rate: 0.0, p: [0.0; 3], started: false, glitches: 0, last_err: 0.0, jitter: 0.0 }
    }

    fn time_of(&self, index: f64) -> f64 {
        self.time + (index - self.index as f64) * NS_PER_SAMPLE * (1.0 + self.rate)
    }

    fn index_of(&self, time: f64) -> f64 {
        self.index as f64 + (time - self.time) / (NS_PER_SAMPLE * (1.0 + self.rate))
    }

    /// Начать фазу заново с метки; частота устройства остаётся.
    fn anchor(&mut self, index: i64, time: f64) {
        self.index = index;
        self.time = time;
        self.p = [TS_NOISE_NS * TS_NOISE_NS, 0.0, if self.started { self.p[2] } else { RATE_PRIOR * RATE_PRIOR }];
        self.started = true;
        self.glitches = 0;
    }

    /// Метка `time` первого отсчёта блока, который начинается с номера `index`.
    fn update(&mut self, index: i64, time: f64) -> Result<(), Break> {
        if !self.started {
            self.anchor(index, time);
            return Ok(());
        }
        let dt = (index - self.index) as f64 * NS_PER_SAMPLE;
        self.time = self.time_of(index as f64);
        self.index = index;
        let [a, b, c] = self.p;
        self.p = [a + 2.0 * dt * b + dt * dt * c + PHASE_WALK * dt, b + dt * c, c + RATE_WALK * dt];
        let err = time - self.time;
        if err.abs() > GLITCH_NS {
            self.glitches = if self.glitches > 0 && (err - self.last_err).abs() < GLITCH_AGREE_NS { self.glitches + 1 } else { 1 };
            self.last_err = err;
            return if self.glitches >= GLITCH_RUN || err.abs() > BREAK_NS { Err(Break(err)) } else { Ok(()) };
        }
        self.glitches = 0;
        self.jitter += 0.01 * (err.abs() - self.jitter);
        let [a, b, c] = self.p;
        let s = a + TS_NOISE_NS * TS_NOISE_NS;
        let (kt, kr) = (a / s, b / s);
        self.time += kt * err;
        self.rate = (self.rate + kr * err).clamp(-RATE_LIMIT, RATE_LIMIT);
        self.p = [a - kt * a, b - kt * b, c - kr * b];
        Ok(())
    }
}

const RING: usize = 1 << 15;
const TAPS: usize = 16;
const HALF: i64 = TAPS as i64 / 2;
const PHASES: usize = 512;
/// Расхождение позиции чтения с часами, которое ещё догоняется плавно, отсчётов (2 мс).
const GLIDE: f64 = 96.0;

/// Готов ли кадр опорного сигнала.
#[derive(PartialEq, Eq, Debug, Clone, Copy)]
pub(super) enum Ready {
    /// Кадр собран.
    Yes,
    /// Вывод молчит (или потока нет) — кадр из нулей, ждать нечего.
    Silent,
    /// Опорный за это время ещё в пути.
    Wait,
}

/// Когда источник опорного сигнала замолчал. WASAPI loopback, пока ничего не играет, не шлёт
/// пакетов вовсе, и по меткам это неотличимо от опоздания: микрофон ждал `STALL_NS`, отдавал
/// накопленные 120 мс пачкой, и так на каждой паузе — у собеседника микрообрыв. Поток захвата
/// же видит, что очередь устройства пуста, — значит, звука за это время не было.
///
/// Насколько пакеты вообще отстают от своих меток, у каждого устройства своё, поэтому
/// отсчитывается от худшего недавнего отставания.
#[derive(Default)]
pub struct RenderIdle {
    /// (когда пришёл последний пакет, худшее отставание конца пакета от прихода), нс.
    seen: Option<(i64, i64)>,
}

impl RenderIdle {
    /// Пакеты идут по 10 мс и дрожат; пустая очередь дольше этого — вывод замолчал.
    const IDLE_AFTER_NS: i64 = 30_000_000;
    const MARGIN_NS: i64 = 10_000_000;
    /// Отставание забывается на 1 мс за секунду пакетов.
    const FORGET_NS: i64 = 10_000;

    /// Пакет, который кончается в `end_ns`, пришёл в `now_ns` (те же часы).
    pub fn packet(&mut self, end_ns: i64, now_ns: i64) {
        let lag = now_ns - end_ns;
        self.seen = Some((now_ns, self.seen.map_or(lag, |(_, worst)| (worst - Self::FORGET_NS).max(lag))));
    }

    /// Очередь пуста в `now_ns`: до какого времени вывод точно молчал (`VoiceProcessor::render_quiet_until`).
    pub fn empty(&self, now_ns: i64) -> Option<i64> {
        let (at, lag) = self.seen?;
        (now_ns - at >= Self::IDLE_AFTER_NS).then_some(now_ns - lag - Self::MARGIN_NS)
    }
}

/// Опорный сигнал: кольцо отсчётов вывода и чтение из него в часах микрофона.
pub(super) struct Reference {
    /// Начало шкалы времени: f64 не хватает точности на абсолютные наносекунды.
    origin: Option<i64>,
    out: StreamClock,
    mic: StreamClock,
    ring: [Vec<f32>; 2],
    /// Номера отсчётов в кольце: [begin, end).
    begin: i64,
    end: i64,
    /// До этого времени вывод точно молчал, хотя отсчётов за него нет (`RenderIdle`), нс.
    quiet: f64,
    /// Откуда читать следующий кадр (номер отсчёта вывода, дробный).
    read: Option<f64>,
    kernel: Vec<[f32; TAPS]>,
    /// Кадр опорного под текущий кадр микрофона, левый и правый.
    pub(super) frame: [Vec<f32>; 2],
    /// На сколько опорный подаётся раньше, чем по меткам (см. `EchoProbe`).
    pub(super) bias_ns: i64,
    pub(super) zero_frames: u64,
    /// Кадров, пропущенных или повторённых при разрывах потока.
    pub(super) jumped: u64,
}

impl Reference {
    pub(super) fn new() -> Self {
        // Окно Кайзера не нужно: полоса звонка кончается на 20 кГц, хватает косинусного.
        let kernel = (0..=PHASES)
            .map(|p| {
                let frac = p as f64 / PHASES as f64;
                let mut k = [0.0f32; TAPS];
                let mut sum = 0.0;
                let mut v = [0.0f64; TAPS];
                for (j, v) in v.iter_mut().enumerate() {
                    let x = std::f64::consts::PI * (j as f64 - (HALF - 1) as f64 - frac);
                    let sinc = if x.abs() < 1e-9 { 1.0 } else { x.sin() / x };
                    *v = sinc * (0.5 + 0.5 * (x / (HALF as f64 + 0.5)).cos());
                    sum += *v;
                }
                for (k, v) in k.iter_mut().zip(v) {
                    *k = (v / sum) as f32;
                }
                k
            })
            .collect();
        Self {
            origin: None,
            out: StreamClock::new(),
            mic: StreamClock::new(),
            ring: [vec![0.0; RING], vec![0.0; RING]],
            begin: 0,
            end: 0,
            quiet: f64::NEG_INFINITY,
            read: None,
            kernel,
            frame: [vec![0.0; FRAME], vec![0.0; FRAME]],
            bias_ns: 0,
            zero_frames: 0,
            jumped: 0,
        }
    }

    fn relative(&mut self, ts_ns: i64) -> f64 {
        (ts_ns - *self.origin.get_or_insert(ts_ns)) as f64
    }

    /// Блок вывода (чередующиеся каналы); `ts_ns` — время его первого отсчёта.
    pub(super) fn push(&mut self, samples: &[f32], channels: usize, ts_ns: i64) {
        let time = self.relative(ts_ns);
        if let Err(Break(gap)) = self.out.update(self.end, time) {
            let missing = (gap / NS_PER_SAMPLE).round() as i64;
            if gap > 0.0 && gap < MAX_LEAD_NS as f64 {
                // Дыра: вывод молчал или блоки потерялись — там тишина.
                for _ in 0..missing {
                    self.put(0.0, 0.0);
                }
            } else {
                self.begin = self.end;
                self.read = None;
            }
            self.jumped += missing.unsigned_abs() / FRAME as u64;
            self.out.anchor(self.end, time);
        }
        match channels {
            0 | 1 => samples.iter().for_each(|&v| self.put(v, v)),
            _ => samples.chunks_exact(channels).for_each(|f| self.put(f[0], f[1])),
        }
        self.begin = self.begin.max(self.end - (MAX_LEAD_NS as f64 / NS_PER_SAMPLE) as i64);
    }

    /// До `ts_ns` вывод молчал: ждать отсчётов за это время не нужно, там тишина.
    pub(super) fn quiet_until(&mut self, ts_ns: i64) {
        if self.out.started {
            self.quiet = self.quiet.max(self.relative(ts_ns));
        }
    }

    fn put(&mut self, l: f32, r: f32) {
        let i = self.end as usize & (RING - 1);
        self.ring[0][i] = l;
        self.ring[1][i] = r;
        self.end += 1;
    }

    /// Метка блока микрофона, который начинается с отсчёта номер `index`.
    pub(super) fn mic_block(&mut self, index: i64, ts_ns: i64) {
        let time = self.relative(ts_ns);
        if self.mic.update(index, time).is_err() {
            self.mic.anchor(index, time);
        }
    }

    /// На сколько мс последний отсчёт опорного старше отсчёта микрофона `mic_end`.
    /// None — вывод молчит.
    pub(super) fn lag_ms(&self, mic_end: i64) -> Option<f64> {
        let lag = self.mic.time_of(mic_end as f64) - self.out.time_of(self.end as f64);
        (self.out.started && lag < STALL_NS as f64).then_some((lag / 1e6).max(0.0))
    }

    /// Собирает в `frame` опорный сигнал под кадр микрофона, начинающийся с отсчёта
    /// `index`. `force` — больше не ждать: чего нет, то тишина.
    pub(super) fn take(&mut self, index: i64, force: bool) -> Ready {
        let start = self.mic.time_of(index as f64);
        let silent = !self.out.started || start - self.out.time_of(self.end as f64) > STALL_NS as f64;
        // Ядро заглядывает вперёд на `HALF` отсчётов: опорный сдвинут на них позже (0.17 мс),
        // чтобы микрофон не ждал из-за этого лишний блок.
        let at = |reference: &Self, i: i64| {
            reference.out.index_of(reference.mic.time_of(i as f64) + reference.bias_ns as f64) - HALF as f64
        };
        let (from, to) = (at(self, index), at(self, index + FRAME as i64));
        // Последнему отсчёту кадра (на один раньше `to`) нужно ещё `HALF` отсчётов вперёд.
        let known = self.end.max(self.out.index_of(self.quiet).floor() as i64);
        if !silent && !force && (to - 1.0 + 1e-3).floor() as i64 + HALF >= known {
            return Ready::Wait;
        }
        if silent {
            self.frame.iter_mut().for_each(|f| f.fill(0.0));
            self.read = None;
            self.zero_frames += 1;
            return Ready::Silent;
        }
        let from = match self.read {
            Some(read) if (read - from).abs() < GLIDE => read,
            Some(read) => {
                self.jumped += ((read - from).abs() / FRAME as f64).ceil() as u64;
                from
            }
            None => from,
        };
        let step = (to - from) / FRAME as f64;
        for i in 0..FRAME {
            let pos = from + step * i as f64;
            let base = pos.floor();
            let kernel = &self.kernel[((pos - base) * PHASES as f64).round() as usize];
            let first = base as i64 - (HALF - 1);
            for (ring, out) in self.ring.iter().zip(self.frame.iter_mut()) {
                let mut sum = 0.0f32;
                if first >= self.begin && first + TAPS as i64 <= self.end {
                    let at = first as usize & (RING - 1);
                    if at + TAPS <= RING {
                        let window: &[f32; TAPS] = ring[at..at + TAPS].try_into().expect("окно");
                        let mut acc = [0.0f32; TAPS];
                        for (a, (x, k)) in acc.iter_mut().zip(window.iter().zip(kernel)) {
                            *a = x * k;
                        }
                        sum = acc.iter().sum();
                    } else {
                        for (j, k) in kernel.iter().enumerate() {
                            sum += ring[(at + j) & (RING - 1)] * k;
                        }
                    }
                } else {
                    for (j, k) in kernel.iter().enumerate() {
                        let at = first + j as i64;
                        if at >= self.begin && at < self.end {
                            sum += ring[at as usize & (RING - 1)] * k;
                        }
                    }
                }
                out[i] = sum;
            }
        }
        self.read = Some(to);
        Ready::Yes
    }

    /// Время от конца кадра микрофона `index` до метки `newest` (конец последнего блока), нс.
    pub(super) fn waited_ns(&self, index: i64, newest: i64) -> i64 {
        (self.mic.time_of(newest as f64) - self.mic.time_of(index as f64)) as i64 - FRAME_NS
    }

    /// Насколько часы вывода быстрее часов микрофона, миллионных.
    pub(super) fn drift_ppm(&self) -> f64 {
        (self.mic.rate - self.out.rate) * 1e6
    }

    /// Дрожание меток, мс (худший из двух потоков).
    pub(super) fn jitter_ms(&self) -> f64 {
        self.out.jitter.max(self.mic.jitter) / 1e6
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Часы сходятся к настоящей частоте и фазе, хотя метки дрожат на ±1.5 мс.
    #[test]
    fn clock_averages_out_timestamp_jitter() {
        let mut c = StreamClock::new();
        let mut x = 1u32;
        let true_rate = 120e-6;
        let mut worst = 0.0f64;
        for k in 0..6000i64 {
            x = x.wrapping_mul(1664525).wrapping_add(1013904223);
            let noise = ((x >> 8) as f64 / (1u32 << 24) as f64 * 2.0 - 1.0) * 1.5e6;
            let t = k as f64 * 480.0 * NS_PER_SAMPLE * (1.0 + true_rate);
            assert!(c.update(k * 480, t + noise).is_ok());
            if k > 3000 {
                worst = worst.max((c.time - t).abs());
            }
        }
        assert!((c.rate - true_rate).abs() < 8e-6, "частота {:.1} ppm", c.rate * 1e6);
        assert!(worst < 120e3, "фаза уходила на {:.0} мкс", worst / 1e3);
    }

    /// Одиночная кривая метка не сдвигает часы, настоящий разрыв — сдвигает.
    #[test]
    fn clock_ignores_one_bad_stamp_and_follows_a_real_gap() {
        let mut c = StreamClock::new();
        for k in 0..500i64 {
            let _ = c.update(k * 480, k as f64 * 10e6);
        }
        assert!(c.update(500 * 480, 5000e6 + 30e6).is_ok());
        assert!((c.time - 5000e6).abs() < 1e3);
        let mut broke = false;
        for k in 501..505i64 {
            broke |= c.update(k * 480, k as f64 * 10e6 + 20e6).is_err();
        }
        assert!(broke);
    }
}
