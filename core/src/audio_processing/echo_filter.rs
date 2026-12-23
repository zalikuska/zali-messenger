//! Вычитание эха: учит путь «колонки → комната → микрофон» и убирает его из микрофона ДО AEC3.
//!
//! Зачем своё перед AEC3: его фильтр линейный, 120 мс, и на громких колонках снимает 10–15 дБ,
//! а остальное добирает подавитель — вместе с речью, которая звучит поверх. Поэтому, пока
//! говорили оба или играла музыка, пропадало до 60 % кадров ближней речи, а любое послабление
//! подавителя возвращало эхо (0.2b129, «огромное эхо», 2026-12-23).
//!
//! Фильтр Калмана в частотной области, по частям (partitioned-block): `PARTS` спектров по 10 мс
//! на каждый вход. У каждого коэффициента — своя неуверенность `p`, и шаг обучения равен
//! `p / (всё, что в этой полосе не объяснено)`. Отсюда два свойства, ради которых он выбран:
//! сразу после начала звонка он учится быстро, а когда поверх эха заговаривает человек (или
//! гудит комната), сам замедляется — без детектора «говорят оба», который бы ошибался.
//!
//! Входов четыре: середина и разность стерео (почти независимы — учатся быстрее, чем левый и
//! правый) и две искажённые копии середины, `m·|m|` и `m²`: динамик ноутбука на громкости
//! хрипит, а линейным фильтром гармоники не вычесть.
//!
//! Задержки не добавляет: кадр 10 мс считается по окну из прошлого и текущего кадра.
//!
//! Заодно говорит, СКОЛЬКО эха могло остаться (`over_db`): доля остатка в каждой полосе
//! меряется на ходу. Звук заметно громче этого — ближняя речь (см. `EchoGuard`).
//!
//! Стенд 2026-12-23 (эхо слышно, пока говорит только собеседник | пропало ближней речи, пока
//! говорят оба), 0.2b128 → с фильтром: громкие колонки 0.0 → 0.0 % | 22 → 8 %, хрипят
//! 0.0 → 0.0 | 43 → 19, гулкая комната 1.1 → 0.0 | 30 → 11, громкая музыка 0.0 → 0.0 | 60 → 17.

use super::FRAME;
use realfft::num_complex::Complex32;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use std::sync::Arc;

const FFT: usize = 2 * FRAME;
const BINS: usize = FRAME + 1;
/// Длина фильтра, кадров по 10 мс: 300 мс. Длиннее (450) — гулкая комната чище, но дольше
/// учится, и эхо проходит в первые секунды.
const PARTS: usize = 30;
/// Искажения живут в прямом звуке и первых отражениях.
const DISTORTED_PARTS: usize = 8;
/// Начальная неуверенность: насколько большим может оказаться коэффициент. Искажённым копиям
/// веры меньше — иначе они перетягивают на себя обычное эхо.
const INIT: f32 = 0.1;
const INIT_SIDE: f32 = 0.03;
const INIT_DISTORTED: f32 = 0.003;
/// Дальние части пути тише ближних: во столько раз неуверенность меньше с каждой частью.
const INIT_DECAY: f32 = 0.8;
/// Забывание: путь понемногу меняется всегда.
const KEEP: f32 = 0.9998;
/// Сглаживание того, что фильтр не объясняет (речь, шум).
const REST_SMOOTH: f32 = 0.8;
/// Частей за кадр, у которых обрезается ответ длиннее кадра (по кругу). Половина от всех —
/// качество то же, что у полного обрезания каждый кадр, а преобразований вдвое меньше.
const TRIMS: usize = 38;
/// Кадров подряд, где вычитание сделало громче, — путь сменился: снова учиться быстро.
const WORSE_FRAMES: u32 = 5;
/// Энергия кадра, тише которой о смене пути не судят (≈ −67 дБFS).
const RELEARN_ENERGY: f64 = 1e-4;
/// Во сколько поднять неуверенность тогда (доля начальной).
const RELEARN: f32 = 0.3;
/// Опорный тише этого (средний квадрат) — тишина: вычитать нечего.
const SILENT_POWER: f32 = 1e-11;

/// Полос оценки остатка: уже внизу, шире вверху.
const BANDS: usize = 32;
/// Скорость оценки доли остатка. Быстрее — в неё попадает и сама ближняя речь.
const LEAK_RATE: f32 = 0.01;
const LEAK_MIN: f32 = 0.003;
/// Спад хвоста комнаты за кадр (мощность): гулкая комната, RT60 ≈ 1 с.
const TAIL: f32 = 0.88;
/// Вычтенного меньше этого (сумма по полосам) — судить об остатке не по чему.
const ECHO_PRESENT: f32 = 1e-3;

struct Path {
    parts: usize,
    /// Спектры последних кадров, кольцо `parts` × `BINS`.
    x: Vec<Complex32>,
    w: Vec<Complex32>,
    /// Неуверенность в каждом коэффициенте.
    p: Vec<f32>,
    prev: Vec<f32>,
    init: f32,
}

impl Path {
    fn new(parts: usize, init: f32) -> Self {
        let n = parts * BINS;
        let mut path = Self { parts, x: vec![Complex32::default(); n], w: vec![Complex32::default(); n], p: vec![0.0; n], prev: vec![0.0; FRAME], init };
        path.unsure(1.0, 0);
        path
    }

    /// Неуверенность — не ниже доли `share` от начальной; больше всего её там, где приходит
    /// прямой звук колонок (часть `direct`).
    fn unsure(&mut self, share: f32, direct: usize) {
        for (q, part) in self.p.chunks_exact_mut(BINS).enumerate() {
            let floor = self.init * share * INIT_DECAY.powi(q.abs_diff(direct) as i32);
            part.iter_mut().for_each(|p| *p = p.max(floor));
        }
    }

    /// Спектр кадра, который был `q` кадров назад (`head` — номер новейшего).
    fn past(&self, head: usize, q: usize) -> std::ops::Range<usize> {
        let slot = (head + self.parts - q) % self.parts;
        slot * BINS..(slot + 1) * BINS
    }
}

/// Сколько от вычтенного эха осталось в сигнале, по полосам.
struct Residual {
    band: Vec<u8>,
    width: [f32; BANDS],
    mean_e: [f32; BANDS],
    mean_y: [f32; BANDS],
    ey: [f32; BANDS],
    yy: [f32; BANDS],
    /// Вычтенное с хвостом комнаты: фильтр короче неё.
    tail: [f32; BANDS],
}

impl Residual {
    fn new() -> Self {
        let bark = |k: usize| 7.0 * (k as f32 * 50.0 / 650.0).asinh();
        let top = bark(BINS);
        let band: Vec<u8> = (0..BINS).map(|k| (bark(k) / top * BANDS as f32) as u8).collect();
        let mut width = [0.0f32; BANDS];
        band.iter().for_each(|&b| width[b as usize] += 1.0);
        Self { band, width, mean_e: [0.0; BANDS], mean_y: [0.0; BANDS], ey: [0.0; BANDS], yy: [0.0; BANDS], tail: [0.0; BANDS] }
    }

    fn power(&self, x: &[Complex32]) -> [f32; BANDS] {
        let mut out = [0.0f32; BANDS];
        for (v, &b) in x.iter().zip(&self.band) {
            out[b as usize] += v.norm_sqr();
        }
        for (v, w) in out.iter_mut().zip(&self.width) {
            *v /= w.max(1.0);
        }
        out
    }

    /// `e` — после вычитания, `y` — вычтенное. На сколько дБ `e` громче ожидаемого остатка.
    fn over_db(&mut self, e: &[Complex32], y: &[Complex32]) -> Option<f32> {
        let (e, y) = (self.power(e), self.power(y));
        let present = y.iter().sum::<f32>() > ECHO_PRESENT;
        let (mut got, mut expected) = (0.0f32, 0.0f32);
        for b in 0..BANDS {
            // Доля остатка — наклон `e` по `y`: то, что от эха не зависит (речь, шум), меняется
            // само по себе и наклона не даёт. Кадры, где речь громче эха, почти не учатся.
            let (de, dy) = (e[b] - self.mean_e[b], y[b] - self.mean_y[b]);
            self.mean_e[b] += 0.1 * de;
            self.mean_y[b] += 0.1 * dy;
            if present {
                let rate = LEAK_RATE * (y[b] / (e[b] + 1e-9)).min(1.0);
                self.ey[b] += rate * (de * dy - self.ey[b]);
                self.yy[b] += rate * (dy * dy - self.yy[b]);
            }
            let leak = if self.yy[b] > 1e-12 { (self.ey[b] / self.yy[b]).clamp(LEAK_MIN, 1.0) } else { 1.0 };
            self.tail[b] = y[b].max(self.tail[b] * TAIL);
            got += e[b] * self.width[b];
            expected += leak * self.tail[b] * self.width[b];
        }
        (present && expected > 0.0).then(|| 10.0 * (got / expected).max(1e-6).log10())
    }
}

pub(super) struct EchoFilter {
    forward: Arc<dyn RealToComplex<f32>>,
    inverse: Arc<dyn ComplexToReal<f32>>,
    scratch_f: Vec<Complex32>,
    scratch_i: Vec<Complex32>,
    paths: [Path; 4],
    /// Часть, в которую приходит прямой звук колонок.
    direct: usize,
    /// Номер новейшего кадра опорного.
    head: usize,
    /// Следующая часть под обрезание.
    trim: usize,
    /// Кадров тишины в опорном подряд; фильтр пуст, когда их не меньше `PARTS`.
    silent: usize,
    /// Опорный под следующий кадр микрофона уже пришёл.
    fed: bool,
    /// Мощность необъяснённого, по частотам.
    rest: Vec<f32>,
    step: Vec<f32>,
    time: Vec<f32>,
    echo: Vec<f32>,
    echo_spec: Vec<Complex32>,
    error_spec: Vec<Complex32>,
    /// Доля вычитания в конце прошлого кадра (0 — путь сменился, микрофон идёт как есть).
    mix: f32,
    worse: u32,
    residual: Residual,
    mic_power: f64,
    out_power: f64,
    /// Лучший недавний выигрыш, дБ.
    learned_db: f64,
    /// На сколько дБ последний кадр громче ожидаемого остатка эха; None — вычитать было нечего.
    pub(super) over_db: Option<f32>,
}

impl EchoFilter {
    pub(super) fn new() -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        let (forward, inverse) = (planner.plan_fft_forward(FFT), planner.plan_fft_inverse(FFT));
        Self {
            scratch_f: forward.make_scratch_vec(),
            scratch_i: inverse.make_scratch_vec(),
            forward,
            inverse,
            paths: [
                Path::new(PARTS, INIT),
                Path::new(PARTS, INIT_SIDE),
                Path::new(DISTORTED_PARTS, INIT_DISTORTED),
                Path::new(DISTORTED_PARTS, INIT_DISTORTED),
            ],
            direct: 0,
            head: 0,
            trim: 0,
            silent: PARTS,
            fed: false,
            rest: vec![1e-6; BINS],
            step: vec![0.0; BINS],
            time: vec![0.0; FFT],
            echo: vec![0.0; FFT],
            echo_spec: vec![Complex32::default(); BINS],
            error_spec: vec![Complex32::default(); BINS],
            mix: 0.0,
            worse: 0,
            residual: Residual::new(),
            mic_power: 0.0,
            out_power: 0.0,
            learned_db: 0.0,
            over_db: None,
        }
    }

    /// Кадр опорного под следующий кадр микрофона.
    pub(super) fn render(&mut self, left: &[f32], right: &[f32]) {
        self.head += 1;
        let power = left.iter().chain(right).map(|v| v * v).sum::<f32>() / (2 * FRAME) as f32;
        self.silent = if power > SILENT_POWER { 0 } else { self.silent.saturating_add(1) };
        self.fed = true;
        for (c, path) in self.paths.iter_mut().enumerate() {
            self.time[..FRAME].copy_from_slice(&path.prev);
            for ((v, l), r) in self.time[FRAME..].iter_mut().zip(left).zip(right) {
                let (mid, side) = (0.5 * (l + r), 0.5 * (l - r));
                *v = match c {
                    0 => mid,
                    1 => side,
                    2 => 4.0 * mid * mid.abs(),
                    _ => 4.0 * mid * mid,
                };
            }
            path.prev.copy_from_slice(&self.time[FRAME..]);
            let at = path.past(self.head, 0);
            let _ = self.forward.process_with_scratch(&mut self.time, &mut path.x[at], &mut self.scratch_f);
        }
    }

    /// Измеренная задержка эха (`EchoProbe`). Без неё фильтр ждёт сильное эхо сразу, и путь
    /// в 100 мс и больше (Bluetooth, буферы драйвера) учил бы в разы дольше.
    pub(super) fn expect_lag(&mut self, lag_ms: f64) {
        let direct = ((lag_ms / 10.0).max(0.0) as usize).min(PARTS - 1);
        if direct.abs_diff(self.direct) > 1 {
            self.direct = direct;
            self.paths.iter_mut().for_each(|path| path.unsure(1.0, direct));
        }
    }

    /// Вычитает эхо из кадра микрофона на месте. Без опорного кадр не меняется.
    pub(super) fn process(&mut self, mic: &mut [f32]) {
        self.over_db = None;
        // `PARTS + 1`: окно спектра захватывает и предыдущий кадр.
        if !std::mem::take(&mut self.fed) || self.silent > PARTS {
            self.mix = 0.0;
            return;
        }
        if !self.subtract(mic) {
            // Битый кадр от драйвера (NaN) остался бы в коэффициентах навсегда.
            *self = Self::new();
            return;
        }
        self.over_db = self.residual.over_db(&self.error_spec, &self.echo_spec);
        self.learn();
    }

    /// Насколько хорошо выучен путь, дБ: лучший недавний выигрыш, спадает на 1 дБ/с.
    pub(super) fn learned_db(&self) -> f64 {
        self.learned_db
    }

    /// Сколько вычтено сейчас, дБ.
    pub(super) fn gain_db(&self) -> f64 {
        if self.mic_power < 1e-9 { 0.0 } else { 10.0 * (self.mic_power / self.out_power.max(1e-12)).log10() }
    }

    /// false — в кадре не числа, микрофон не тронут.
    fn subtract(&mut self, mic: &mut [f32]) -> bool {
        self.echo_spec.fill(Complex32::default());
        for path in &self.paths {
            for (q, w) in path.w.chunks_exact(BINS).enumerate() {
                for ((y, x), w) in self.echo_spec.iter_mut().zip(&path.x[path.past(self.head, q)]).zip(w) {
                    *y += x * w;
                }
            }
        }
        real_edges(&mut self.echo_spec);
        let _ = self.inverse.process_with_scratch(&mut self.echo_spec, &mut self.echo, &mut self.scratch_i);
        self.echo[..FRAME].fill(0.0);
        self.time[..FRAME].fill(0.0);
        let (mut mic_sum, mut out_sum) = (0.0f64, 0.0f64);
        for ((e, y), m) in self.time[FRAME..].iter_mut().zip(&mut self.echo[FRAME..]).zip(mic.iter()) {
            *y /= FFT as f32;
            *e = m - *y;
            mic_sum += (m * m) as f64;
            out_sum += (*e * *e) as f64;
        }
        if !out_sum.is_finite() {
            return false;
        }
        let echo_heard = self.echo[FRAME..].iter().map(|y| y * y).sum::<f32>() > 1e-6 * FRAME as f32;
        self.mic_power += 0.05 * (mic_sum - self.mic_power);
        self.out_power += 0.05 * (out_sum - self.out_power);
        if echo_heard {
            self.learned_db = self.gain_db().max(self.learned_db - 0.01);
        }
        // Вычитание сделало громче — кадр уходит как был, переход без щелчка. В тихом кадре это
        // конец слова или комната, в громком — путь сменился.
        let worse = out_sum > mic_sum;
        self.worse = if worse && mic_sum > RELEARN_ENERGY { self.worse + 1 } else { self.worse.saturating_sub(1) };
        let (from, to) = (self.mix, if worse { 0.0 } else { 1.0 });
        self.mix = to;
        for (i, (m, e)) in mic.iter_mut().zip(&self.time[FRAME..]).enumerate() {
            let k = from + (to - from) * ((i + 1) as f32 / (FRAME / 4) as f32).min(1.0);
            *m += k * (e - *m);
        }
        let _ = self.forward.process_with_scratch(&mut self.time, &mut self.error_spec, &mut self.scratch_f);
        let _ = self.forward.process_with_scratch(&mut self.echo, &mut self.echo_spec, &mut self.scratch_f);
        true
    }

    fn learn(&mut self) {
        for ((rest, e), step) in self.rest.iter_mut().zip(&self.error_spec).zip(&mut self.step) {
            *rest = REST_SMOOTH * *rest + (1.0 - REST_SMOOTH) * e.norm_sqr();
            *step = 1e-4 + *rest;
        }
        // 0.5: в кадре видна половина окна.
        for path in &self.paths {
            for (q, p) in path.p.chunks_exact(BINS).enumerate() {
                for ((step, x), p) in self.step.iter_mut().zip(&path.x[path.past(self.head, q)]).zip(p) {
                    *step += 0.5 * x.norm_sqr() * p;
                }
            }
        }
        for path in &mut self.paths {
            for q in 0..path.parts {
                let at = path.past(self.head, q);
                let part = q * BINS..(q + 1) * BINS;
                let (x, w, p) = (&path.x[at], &mut path.w[part.clone()], &mut path.p[part]);
                for ((((x, w), p), e), step) in x.iter().zip(w).zip(p).zip(&self.error_spec).zip(&self.step) {
                    let gain = *p / step;
                    *w += x.conj() * e * gain;
                    *p = KEEP * (1.0 - 0.5 * gain * x.norm_sqr()).max(0.0) * *p + (1.0 - KEEP) * (w.norm_sqr() + 1e-7);
                }
            }
        }
        if self.worse >= WORSE_FRAMES {
            self.worse = 0;
            self.paths.iter_mut().for_each(|path| path.unsure(RELEARN, self.direct));
        }
        self.trim_responses();
    }

    /// Часть описывает ответ не длиннее кадра; всё дальше — ошибка свёртки по кругу.
    fn trim_responses(&mut self) {
        let total: usize = self.paths.iter().map(|p| p.parts).sum();
        for _ in 0..TRIMS {
            let mut n = self.trim;
            self.trim = (self.trim + 1) % total;
            for path in &mut self.paths {
                if n >= path.parts {
                    n -= path.parts;
                    continue;
                }
                let w = &mut path.w[n * BINS..(n + 1) * BINS];
                real_edges(w);
                let _ = self.inverse.process_with_scratch(w, &mut self.time, &mut self.scratch_i);
                self.time[FRAME..].fill(0.0);
                self.time[..FRAME].iter_mut().for_each(|v| *v /= FFT as f32);
                let _ = self.forward.process_with_scratch(&mut self.time, w, &mut self.scratch_f);
                break;
            }
        }
    }
}

/// У вещественного сигнала крайние частоты вещественны; `realfft` иначе отказывается считать.
fn real_edges(spec: &mut [Complex32]) {
    spec[0].im = 0.0;
    spec[BINS - 1].im = 0.0;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Псевдослучайный шум: спектр ровный, путь учится за секунду.
    fn noise(seed: &mut u64) -> f32 {
        *seed ^= *seed << 13;
        *seed ^= *seed >> 7;
        *seed ^= *seed << 17;
        ((*seed >> 40) as f32 / (1u64 << 24) as f32) * 0.4 - 0.2
    }

    /// Гоняет стерео через два разных пути; `near` добавляется к микрофону. Возвращает выход.
    fn run(filter: &mut EchoFilter, frames: usize, gain: f32, near: impl Fn(usize) -> f32) -> (f64, f64) {
        let (mut a, mut b) = (0x1234_5678_9abc_def1u64, 0x9e37_79b9_7f4a_7c15u64);
        let mut history = vec![(0.0f32, 0.0f32); 4096];
        let (mut echo, mut left) = (0.0f64, 0.0f64);
        for f in 0..frames {
            let l: Vec<f32> = (0..FRAME).map(|_| noise(&mut a)).collect();
            let r: Vec<f32> = (0..FRAME).map(|_| noise(&mut b)).collect();
            let mut mic = vec![0.0f32; FRAME];
            for i in 0..FRAME {
                let n = f * FRAME + i;
                history[n % 4096] = (l[i], r[i]);
                let past = |d: usize| if n >= d { history[(n - d) % 4096] } else { (0.0, 0.0) };
                mic[i] = gain * (0.5 * past(700).0 + 0.3 * past(730).1 - 0.2 * past(2500).0) + near(n);
            }
            let before = mic.clone();
            filter.render(&l, &r);
            filter.process(&mut mic);
            if f >= frames * 3 / 4 {
                for i in 0..FRAME {
                    let voice = near(f * FRAME + i);
                    echo += ((before[i] - voice) as f64).powi(2);
                    left += ((mic[i] - voice) as f64).powi(2);
                }
            }
        }
        (echo, left)
    }

    #[test]
    fn stereo_echo_is_subtracted_not_gated() {
        let (echo, left) = run(&mut EchoFilter::new(), 400, 1.0, |_| 0.0);
        let db = 10.0 * (echo / left).log10();
        assert!(db > 25.0, "вычтено {db:.1} дБ");
    }

    #[test]
    fn near_sound_survives_the_subtraction() {
        // Тон — «ближняя речь» поверх эха: эхо уходит, тон остаётся отсчёт в отсчёт.
        let near = |n: usize| 0.05 * (n as f32 * 0.05).sin();
        let (echo, left) = run(&mut EchoFilter::new(), 600, 1.0, near);
        let db = 10.0 * (echo / left).log10();
        assert!(db > 15.0, "вычтено {db:.1} дБ");
    }

    #[test]
    fn without_a_reference_the_mic_is_untouched() {
        let mut filter = EchoFilter::new();
        let mut seed = 7u64;
        for fed in [false, true] {
            for _ in 0..50 {
                let mic: Vec<f32> = (0..FRAME).map(|_| noise(&mut seed)).collect();
                let mut out = mic.clone();
                if fed {
                    filter.render(&[0.0; FRAME], &[0.0; FRAME]);
                }
                filter.process(&mut out);
                assert_eq!(mic, out);
                assert!(filter.over_db.is_none());
            }
        }
    }

    #[test]
    fn a_broken_frame_does_not_poison_the_filter() {
        let mut filter = EchoFilter::new();
        run(&mut filter, 100, 1.0, |_| 0.0);
        filter.render(&[f32::NAN; FRAME], &[0.1; FRAME]);
        filter.process(&mut [0.1; FRAME]);
        let (echo, left) = run(&mut filter, 400, 1.0, |_| 0.0);
        assert!(echo / left > 100.0, "{echo} {left}");
    }
}
