//! Есть ли у звонка эхо вообще: собеседник слышен в микрофоне (колонки) или нет (наушники).
//!
//! AEC3 узнаёт про наушники сам, но поздно (больше 6 с громкого звука), и всё это время
//! его подавитель вместе с несуществующим эхом срезает ближнюю речь. А пока играет хоть
//! что-то (игра, голос собеседника), шумодав и затвор работают в осторожном режиме «под
//! эхом» и теряют тихие согласные. Стенд 2026-12-22, речь −28 дБFS поверх голоса собеседника
//! в наушниках: пропадало 4.4 % кадров речи, с этим детектором — меньше 1 %.
//!
//! Признак эха — взаимная корреляция ОТБЕЛЁННЫХ сигналов: предсказание по LPC убирает из
//! обоих окраску голоса, и пик от настоящего эха виден, даже когда оно на 15 дБ тише
//! ближней речи (стенд: эхо −20 дБ под речью — z 7…27, без эха — 3…5). Просто уровнем
//! («микрофон не громче шума») не обойтись: ровное эхо игры неотличимо от шума комнаты.
//! ERLE самого AEC3 тоже не годится: под непрерывной ближней речью фильтр сходится
//! десятки секунд, и всё это время ERLE показывает «эха нет».
//!
//! Тот же пик говорит, НАСКОЛЬКО эхо позже опорного сигнала. Метки у драйверов Windows и
//! CoreAudio значат не то, на что мы рассчитываем (метка loopback — «отдан на вывод»,
//! микрофона — «записан», а между ними буфера десятков мс), и тогда эхо оказывается РАНЬШЕ
//! опорного: AEC3 ищет его только позже и не находит (стенд: метки микрофона на 40 мс
//! раньше — ERLE 6 дБ, `delay_ms=0`; живой Windows 2026-11-28: ERLE ≈ 4 дБ, `delay_ms=0`).
//! До 2026-12-22 сдвиг мерился отдельно, по неотбелённому звуку: у голоса такой пик шириной
//! в несколько мс, и ошибка в 5 мс на ровном месте пересобирала AEC3 посреди разговора.
//!
//! Считается по кускам, `LAGS_PER_FRAME` сдвигов за кадр: одним куском это 5 млн умножений
//! в потоке микрофона.

use super::{FAR_ACTIVE_POWER, FRAME, SAMPLE_RATE};

/// Замер идёт на 4 кГц: в каждом кадре 40 отсчётов.
const DIV: usize = 12;
const RING: usize = 16384;
const MS_PER_SAMPLE: f64 = 1e3 * DIV as f64 / SAMPLE_RATE as f64;
/// Фильтр перед прореживанием. Без него верх голоса складывается в полосу замера с фазой,
/// зависящей от доли отсчёта: пик от настоящего эха проседал в 1.3 раза.
const LOWPASS_TAPS: usize = 96;
const LOWPASS_HZ: f64 = 1700.0;

/// Окно замера: 1 с на 4 кГц.
const WINDOW: usize = 4000;
/// Сдвиги (4 кГц): эхо от 200 мс раньше опорного до 250 мс позже.
const LAG_MIN: i64 = -800;
const LAGS: usize = 1800;
const LAGS_PER_FRAME: usize = 60;
/// Новый замер — раз в 0.5 с.
const EVERY_FRAMES: u32 = 50;
const LPC_ORDER: usize = 12;
/// Пик, который бывает только от эха, — хватает одного замера.
const Z_SURE: f32 = 11.0;
/// Пик, которому нужно подтверждение на той же задержке: у двух голосов периодичность
/// изредка даёт z до 9, но каждый раз на другой задержке.
const Z_LIKELY: f32 = 6.0;
const Z_REMEMBER: f32 = 5.0;
const SAME_LAG: i32 = 3;
/// Эхо тише этого уровня в микрофоне не слышно и под шумом комнаты (утечка наушников).
const AUDIBLE_DB: f32 = -62.0;
/// Подряд замеров без эха, чтобы отпустить AEC: 1.5 с, а если его фильтр эхо уже
/// находил (`ERLE_SEEN_DB`) — 3 с. Пока фильтр вычитает заметно (`ERLE_WORKS_DB`), эхо
/// есть, что бы ни показала корреляция: под громкой ближней речью она изредка теряет пик
/// на 3–4 с подряд, и эхо уходило в звонок (стенд: −24 дБFS) — тогда нужны 15 с.
const CLEAN_NEEDED: u32 = 3;
const CLEAN_NEEDED_AFTER_ECHO: u32 = 6;
const CLEAN_NEEDED_UNDER_ERLE: u32 = 30;
const ERLE_SEEN_DB: f64 = 1.5;
const ERLE_WORKS_DB: f64 = 5.0;
const NO_LAG: i32 = i32::MAX / 2;
/// Значение посередине между отсчётами по четырём соседям с каждой стороны (sinc с окном).
const HALF_SINC: [f32; 4] = [0.6171, -0.1591, 0.0526, -0.0106];
/// Замеров подряд на одной задержке, чтобы по ней сдвигать опорный сигнал.
const STEADY: u32 = 3;

/// Прореженный поток: кольцо отсчётов на 4 кГц по номерам, общим для обоих потоков.
struct Track {
    ring: Vec<f32>,
    /// Номер отсчёта за последним записанным; None — потока ещё не было.
    end: Option<i64>,
    /// Хвост прошлого кадра под фильтр и сам кадр.
    tail: Vec<f32>,
}

impl Track {
    fn new() -> Self {
        Self { ring: vec![0.0; RING], end: None, tail: vec![0.0; LOWPASS_TAPS + FRAME] }
    }

    fn write(&mut self, start: i64, frame: &[f32], lowpass: &[f32]) {
        self.tail.copy_within(FRAME.., 0);
        self.tail[LOWPASS_TAPS..].copy_from_slice(frame);
        for k in 0..FRAME / DIV {
            let from = (k + 1) * DIV;
            self.ring[(start + k as i64).rem_euclid(RING as i64) as usize] = dot(&self.tail[from..from + LOWPASS_TAPS], lowpass);
        }
        self.end = Some(self.end.unwrap_or(i64::MIN).max(start + (FRAME / DIV) as i64));
    }

    fn at(&self, i: i64) -> f32 {
        self.ring[i.rem_euclid(RING as i64) as usize]
    }
}

pub(super) struct EchoProbe {
    mic_track: Track,
    render_track: Track,
    lowpass: Vec<f32>,
    /// Начало окна текущего замера.
    begin: i64,
    /// Последний достоверный пик: на сколько мс эхо позже опорного и насколько похоже на
    /// него (корреляция неотбелённых сигналов на этой задержке, 0…1).
    pub(super) lag_ms: Option<f64>,
    pub(super) corr: Option<f64>,
    /// Подряд достоверных пиков на одной задержке.
    steady: u32,
    mic: Vec<f32>,
    render: Vec<f32>,
    /// Префиксные суммы квадратов `render` — энергия под любым сдвигом.
    prefix: Vec<f64>,
    curve: Vec<f32>,
    mic_energy: f32,
    mic_db: f32,
    /// Следующий сдвиг текущего замера; None — замер не идёт.
    next: Option<usize>,
    wait: u32,
    clean: u32,
    /// Задержки последних трёх замеров с заметным пиком, старейший первый.
    lags: [i32; 3],
    /// Эха нет: микрофон можно отдавать мимо подавителя AEC3.
    pub(super) clear: bool,
    /// Острота последнего пика (для статистики); 0 — замеров ещё не было.
    pub(super) z: f32,
}

impl EchoProbe {
    pub(super) fn new() -> Self {
        let lowpass = (0..LOWPASS_TAPS)
            .map(|i| {
                let x = i as f64 - (LOWPASS_TAPS as f64 - 1.0) / 2.0;
                let w = 2.0 * std::f64::consts::PI * LOWPASS_HZ / SAMPLE_RATE as f64;
                let hann = 0.5 + 0.5 * (2.0 * std::f64::consts::PI * x / LOWPASS_TAPS as f64).cos();
                ((w * x).sin() / (std::f64::consts::PI * x) * hann) as f32
            })
            .collect();
        Self {
            mic_track: Track::new(),
            render_track: Track::new(),
            lowpass,
            begin: 0,
            lag_ms: None,
            corr: None,
            steady: 0,
            mic: Vec::with_capacity(WINDOW),
            render: Vec::with_capacity(WINDOW + LAGS),
            prefix: Vec::with_capacity(WINDOW + LAGS + 1),
            curve: Vec::with_capacity(LAGS),
            mic_energy: 0.0,
            mic_db: -120.0,
            next: None,
            wait: 0,
            clean: 0,
            lags: [NO_LAG; 3],
            clear: false,
            z: 0.0,
        }
    }

    /// Эхо стоит на одной задержке три достоверных замера подряд — ей можно верить.
    pub(super) fn steady_lag_ms(&self) -> Option<f64> {
        self.lag_ms.filter(|_| self.steady >= STEADY)
    }

    /// Кадр микрофона, начинающийся с отсчёта номер `index`, и опорный под него, взятый на
    /// `bias_ns` раньше. `erle_db` — оценка AEC3.
    pub(super) fn push(&mut self, index: i64, mic: &[f32], render: &[f32], bias_ns: i64, erle_db: f64) {
        let at = index.div_euclid(DIV as i64);
        self.mic_track.write(at, mic, &self.lowpass);
        self.render_track.write(at + (bias_ns as f64 / 1e6 / MS_PER_SAMPLE).round() as i64, render, &self.lowpass);
        self.wait += 1;
        let from = match self.next {
            Some(lag) => lag,
            None if self.wait >= EVERY_FRAMES => {
                self.wait = 0;
                if !self.start() {
                    return;
                }
                0
            }
            None => return,
        };
        let to = (from + LAGS_PER_FRAME).min(LAGS);
        for off in from..to {
            let energy = (self.prefix[off + WINDOW] - self.prefix[off]) as f32;
            let c = dot(&self.mic, &self.render[off..off + WINDOW]) / (self.mic_energy * energy).max(1e-20).sqrt();
            self.curve.push(c);
        }
        if to < LAGS {
            self.next = Some(to);
        } else {
            self.next = None;
            self.finish(erle_db);
        }
    }

    /// Снимает окно и отбеливает. false — мерить нечего (собеседник молчит, данных мало):
    /// прежнее решение остаётся в силе.
    fn start(&mut self) -> bool {
        let (Some(mic_end), Some(render_end)) = (self.mic_track.end, self.render_track.end) else { return false };
        let lag_max = LAG_MIN + LAGS as i64 - 1;
        let end = mic_end.min(render_end + LAG_MIN);
        let begin = end - WINDOW as i64;
        let ring = RING as i64 - 8;
        if mic_end - begin >= ring || render_end - (begin - lag_max) >= ring {
            return false;
        }
        self.begin = begin;
        self.render.clear();
        self.render.extend((0..(WINDOW + LAGS) as i64).map(|i| self.render_track.at(begin - lag_max + i)));
        let power = self.render.iter().map(|&v| v as f64 * v as f64).sum::<f64>() / self.render.len() as f64;
        if power < FAR_ACTIVE_POWER {
            return false;
        }
        self.mic.clear();
        self.mic.extend((0..WINDOW as i64).map(|i| self.mic_track.at(begin + i)));
        self.mic_db = 10.0 * (dot(&self.mic, &self.mic) / WINDOW as f32).max(1e-12).log10();
        whiten(&mut self.mic);
        whiten(&mut self.render);
        self.mic_energy = dot(&self.mic, &self.mic);
        self.prefix.clear();
        self.prefix.push(0.0);
        let mut sum = 0.0f64;
        for &v in &self.render {
            sum += v as f64 * v as f64;
            self.prefix.push(sum);
        }
        self.curve.clear();
        true
    }

    fn finish(&mut self, erle_db: f64) {
        let mut best = (0, 0.0f32);
        for (i, &c) in self.curve.iter().enumerate() {
            // Настоящая задержка попадает между отсчётами 4 кГц, и пик проседает до 1.5 раза:
            // середины между ними достраиваются по соседям.
            let mid = match self.curve.get(i.wrapping_sub(HALF_SINC.len() - 1)..i + HALF_SINC.len() + 1) {
                Some(near) => (0..HALF_SINC.len()).map(|k| HALF_SINC[k] * (near[HALF_SINC.len() - 1 - k] + near[HALF_SINC.len() + k])).sum::<f32>(),
                None => 0.0,
            };
            let c = c.abs().max(mid.abs());
            if c > best.1 {
                best = (i, c);
            }
        }
        let (at, peak) = best;
        let (mut sum, mut n) = (0.0f64, 0u32);
        for (i, &c) in self.curve.iter().enumerate() {
            if i.abs_diff(at) > 60 {
                sum += c as f64 * c as f64;
                n += 1;
            }
        }
        let rms = (sum / n.max(1) as f64).sqrt() as f32;
        self.z = peak / rms.max(1e-6);
        let lag = at as i32;
        let audible = self.mic_db + 20.0 * peak.max(1e-6).log10() > AUDIBLE_DB;
        // Соседний замер перекрывается с этим наполовину, и случайный пик в нём повторился
        // бы сам собой — подтверждает только тот, что был раньше.
        let confirmed = self.lags[..2].iter().any(|&l| (l - lag).abs() <= SAME_LAG);
        self.lags.rotate_left(1);
        self.lags[2] = if self.z >= Z_REMEMBER { lag } else { NO_LAG };
        if audible && (self.z >= Z_SURE || (self.z >= Z_LIKELY && confirmed)) {
            self.clean = 0;
            self.clear = false;
            let samples = LAG_MIN + LAGS as i64 - 1 - lag as i64;
            let ms = samples as f64 * MS_PER_SAMPLE;
            let same = self.lag_ms.is_some_and(|prev| (prev - ms).abs() <= SAME_LAG as f64 * MS_PER_SAMPLE);
            self.steady = if same { self.steady + 1 } else { 1 };
            self.lag_ms = Some(ms);
            self.corr = Some(self.raw_corr(samples));
            return;
        }
        self.steady = 0;
        self.clean += 1;
        let needed = match erle_db {
            e if e >= ERLE_WORKS_DB => CLEAN_NEEDED_UNDER_ERLE,
            e if e >= ERLE_SEEN_DB => CLEAN_NEEDED_AFTER_ECHO,
            _ => CLEAN_NEEDED,
        };
        if self.clean >= needed {
            self.clear = true;
            self.lag_ms = None;
            self.corr = None;
        }
    }

    /// Корреляция исходных сигналов окна при сдвиге `lag` отсчётов.
    fn raw_corr(&self, lag: i64) -> f64 {
        let (mut mm, mut rr, mut mr) = (1e-12f64, 1e-12f64, 0.0f64);
        for i in self.begin..self.begin + WINDOW as i64 {
            let (m, r) = (self.mic_track.at(i) as f64, self.render_track.at(i - lag) as f64);
            mm += m * m;
            rr += r * r;
            mr += m * r;
        }
        (mr / (mm * rr).sqrt()).abs()
    }
}

/// Скалярное произведение по 16 дорожек: обычный `sum()` компилятор не векторизует
/// (порядок сложения f32 — часть результата), а это в 8 раз медленнее.
fn dot(a: &[f32], b: &[f32]) -> f32 {
    let mut acc = [0.0f32; 16];
    let (ac, bc) = (a.chunks_exact(16), b.chunks_exact(16));
    let tail: f32 = ac.remainder().iter().zip(bc.remainder()).map(|(x, y)| x * y).sum();
    for (x, y) in ac.zip(bc) {
        for i in 0..16 {
            acc[i] += x[i] * y[i];
        }
    }
    acc.iter().sum::<f32>() + tail
}

/// Отбеливание на месте: ошибка линейного предсказания (автокорреляция, Левинсон — Дурбин).
fn whiten(x: &mut [f32]) {
    let n = x.len();
    let mut r = [0.0f64; LPC_ORDER + 1];
    for (k, v) in r.iter_mut().enumerate() {
        *v = dot(&x[k..], &x[..n - k]) as f64;
    }
    r[0] = r[0] * 1.0001 + 1e-9;
    let mut a = [0.0f64; LPC_ORDER + 1];
    a[0] = 1.0;
    let mut err = r[0];
    for i in 1..=LPC_ORDER {
        let k = -(r[i] + (1..i).map(|j| a[j] * r[i - j]).sum::<f64>()) / err;
        let mut next = a;
        for j in 1..i {
            next[j] = a[j] + k * a[i - j];
        }
        next[i] = k;
        a = next;
        err *= 1.0 - k * k;
    }
    // С конца: каждому отсчёту нужны ещё не тронутые предыдущие.
    for i in (0..n).rev() {
        let mut v = x[i] as f64;
        for j in 1..=LPC_ORDER.min(i) {
            v += a[j] * x[i - j] as f64;
        }
        x[i] = v as f32;
    }
}
