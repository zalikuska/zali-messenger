//! Обработка голоса для нативного захвата микрофона (macOS и Windows).
//!
//! Зачем своя: WebKit на macOS захватывает микрофон только через системный
//! VoiceProcessingIO, а он на каждый вход в звонок приглушает звук всех остальных
//! приложений (до −15 дБ) и пересобирает аудиоустройство — звук во всей системе
//! заикается. Поэтому оболочки захватывают микрофон сами, обычным HAL-вводом, и
//! эхо/шум/громкость обрабатывают здесь — одним кодом на обеих платформах.
//!
//! Конвейер (AEC3 выбран по стенду качества 2026-11-12, шумодав — 2026-11-25, см.
//! tests/apm_quality.rs):
//!
//! ```text
//!  опорный сигнал (что играет) ──→ ┐
//!  микрофон → [вычитание эха] → [ФВЧ + AEC3 (sonora)] → [DeepFilterNet3] → [чей голос]
//!          → [AGC2 адаптивный (sonora)] → [затвор по SNR] → [уровень речи] → [разборчивость + компрессор + ограничитель] → выход
//! ```
//!
//! * Вычитание эха (`EchoFilter`) — свой адаптивный фильтр: убирает звук колонок, не трогая
//!   речь поверх него. AEC3 после него добирает остаток, а `EchoGuard` — обрывки.
//! * AEC3 — чистый Rust-порт эхоподавителя WebRTC (`sonora`). На стенде не хуже
//!   C++-оригинала из Chromium: ERLE 53 против 47 дБ, речь в паузах дальней стороны
//!   проседает на 0.5 против 2.0 дБ.
//! * Шумодав — нейросеть DeepFilterNet3 (форк `zalikuska/dfn3_rs` с NEON-ядрами, git-зависимость).
//!   До неё стоял RNNoise: ровный шум он снимал (19–30 дБ), а щелчки клавиатуры и мыши,
//!   стук — почти нет (1–9 дБ в паузах, поверх речи 0–4 дБ), и живые звонки 2026-11
//!   «слышно все клики». DFN3 снимает их в паузах на 28–74 дБ (поверх речи клавиатуру —
//!   на ~4 дБ, как RNNoise, мышь — целиком, см. стенд), ровный
//!   шум — на 29–36 дБ. Цена — задержка 30 мс вместо 10 и 5 МБ весов; по времени
//!   ~65 мкс на кадр на M-серии (как RNNoise). Каждый кадр обрабатывается целиком — без
//!   пропусков по SNR, на которых голос звучал «компьютерно» (`new_denoiser`).
//! * Чей голос (`VoiceFocus`) — телевизор и разговор в глубине комнаты для шумодава тоже речь;
//!   глушатся, когда доказано, что голосов два. Здесь же короткие тихие звуки (кряхтение).
//! * AGC2 стоит после шумодава, отдельным экземпляром: иначе он поднимал бы шум до того,
//!   как его уберёт шумодав.
//! * Затвор (`SpeechGate`) — после всего: глушит паузы между фразами до −40 дБ по оценке
//!   SNR от DFN3 (`lsnr`), чтобы AGC не поднимал остатки шума в паузах.
//! * Перед шумодавом — нормализатор уровня (`InputLevel`): DFN3 зависит от абсолютного
//!   уровня, речь тише ~−42 дБFS он целиком принимает за шум и вырезает (стенд: речь на
//!   −47 дБFS — минус 46 дБ на выходе), а встроенный микрофон MacBook даёт речь на
//!   −30…−45 дБFS (живые звонки 2026-11). Поэтому вход поднимается до уровня, на котором
//!   DFN3 работает лучше всего, а выход того же кадра делится обратно.
//! * Последний каскад (`VoiceDynamics`, только с AGC) — то, чем голос в Discord «не теряется»
//!   на фоне игры: мягкий подъём 2–4 кГц (разборчивость), компрессор 3:1 над уровнем речи
//!   (громкие слоги не выпрыгивают, тихие концы слов не тонут) и ограничитель пиков на
//!   −1 дБFS вместо жёсткого среза. Цель уровня по умолчанию — −18 дБFS (было −24: на столько
//!   же тише звука игр и Discord, жалоба 2026-12-14).
//! * Эха нет (наушники, `EchoProbe`) — микрофон идёт мимо подавителя AEC3, а шумодав и затвор
//!   выходят из осторожного режима «собеседник говорит»: иначе всё, что играет в наушниках,
//!   прореживало бы ближнюю речь.
//! * Вырезанное шумодавом из сырого входа не возвращается НИКОГДА, даже «тихие согласные рядом
//!   с голосом». Так сделала 0.2b128 (кадр громче шума на 6 дБ, рядом голос — подмешать вход на
//!   70 %), и в тот же день люди «заговорили с жужжанием и микрообрывами»: шорохи, дыхание и
//!   эхо комнаты проходят по тем же признакам, что «с» и «ш». На стенде — 35–47 включений в
//!   минуту кусками по 10–30 мс, до 20 дБ громче очищенного звука
//!   (`raw_room_noise_does_not_come_back_next_to_the_voice`).
//! * Там, где шумодав или AEC3 обрывает слово в тишину, оно не проваливается, а затухает на
//!   −40 дБ за 130 мс (`SoftTail`): хвост — из уже очищенного голоса, не из сырого входа.
//! * Предел ослабления шумодава — по тому, насколько речь громче ровного шума: в тихой
//!   комнате без предела (щелчки снимаются целиком), под сильным шумом 30 дБ — без
//!   предела DFN3 вместе с шумом съедает тихие куски речи (сходство на белом шуме при
//!   SNR 5 дБ 0.71 против 0.90).
//!
//! Формат: 48 кГц, моно, f32 в [-1, 1], кадры по 10 мс (480 отсчётов). Блоки любой
//! длины нарезаются внутри; шумодав добавляет задержку в `NS_DELAY_FRAMES` кадра.
//! Опорный сигнал и микрофон приходят из разных потоков — снаружи нужен мьютекс
//! (его держит FFI-обёртка `ZaliApm`).

use sonora::config::{AdaptiveDigital, EchoCanceller, EchoCanceller3Config, GainController2, HighPassFilter};
use sonora::{AudioProcessing, Config, StreamConfig};

mod echo_filter;
mod echo_guard;
mod echo_probe;
mod reference;
mod soft_tail;
mod voice_focus;
use echo_filter::EchoFilter;
use echo_guard::EchoGuard;
use echo_probe::EchoProbe;
pub use reference::RenderIdle;
use reference::{Ready, Reference};
use soft_tail::SoftTail;
use voice_focus::{Heard, VoiceFocus};

pub const SAMPLE_RATE: u32 = 48_000;
pub const FRAME: usize = 480;
/// Задержка шумодава в кадрах (30 мс: перекрытие окон STFT + 2 кадра заглядывания вперёд).
pub const NS_DELAY_FRAMES: usize = dfn3_rs::ALGORITHM_DELAY / FRAME;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VoiceProcessingConfig {
    pub echo_cancellation: bool,
    pub noise_suppression: bool,
    pub auto_gain: bool,
}

impl VoiceProcessingConfig {
    pub const ALL: Self = Self { echo_cancellation: true, noise_suppression: true, auto_gain: true };
    pub const NONE: Self = Self { echo_cancellation: false, noise_suppression: false, auto_gain: false };
}

/// Тонкая настройка обработки (настройки «Звук» → «Тонкая настройка»). Значения по
/// умолчанию дают ровно то поведение, которое выбрано стендом: константы шапки модуля.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VoiceTuning {
    /// Сила шумодава, 0…100 %. 100 — без ограничений; ниже — потолок ослабления шумодава
    /// (`strength × 0.6` дБ: 50 % — не глубже 30 дБ, 0 — шумодав ничего не снимает).
    pub ns_strength: u8,
    /// Затвор («отсечение»): глушит паузы между фразами.
    pub gate_enabled: bool,
    /// Чувствительность затвора, 0…100 %: чем выше, тем тише звук он ещё считает речью
    /// (порог оценки SNR от 12 дБ при 0 до 0 дБ при 100; 50 — стендовые 6 дБ).
    pub gate_sensitivity: u8,
    /// Сколько держать затвор открытым после речи, мс (хвосты слов, паузы между словами).
    pub gate_hold_ms: u16,
    /// Насколько глубоко затвор глушит паузы, дБ (0…60). Под сильным шумом глубина всё равно
    /// уменьшается сама (см. `SpeechGate::depth`).
    pub gate_depth_db: u8,
    /// Уровень, к которому сводится громкость речи после AGC, дБFS (−36…−12).
    pub agc_target_dbfs: i8,
    /// Сжатие голоса, 0…100 % (`VoiceDynamics`): 100 — компрессор 3:1 и подъём 3 кГц на +3 дБ
    /// (ровно и разборчиво на фоне игры), 0 — без сжатия и подъёма, только ограничитель пиков
    /// (живее и выразительнее).
    pub compression: u8,
    /// Только голос у микрофона (`VoiceFocus`): телевизор и разговор в глубине комнаты глушатся.
    pub voice_focus: bool,
}

impl VoiceTuning {
    pub const DEFAULT: Self = Self {
        ns_strength: 100,
        gate_enabled: true,
        gate_sensitivity: 50,
        gate_hold_ms: 300,
        gate_depth_db: 40,
        agc_target_dbfs: -18,
        compression: 100,
        voice_focus: true,
    };

    /// Приводит значения к допустимым диапазонам (значения приходят со страницы).
    pub fn clamped(self) -> Self {
        Self {
            ns_strength: self.ns_strength.min(100),
            gate_enabled: self.gate_enabled,
            gate_sensitivity: self.gate_sensitivity.min(100),
            gate_hold_ms: self.gate_hold_ms.min(2000),
            gate_depth_db: self.gate_depth_db.min(60),
            agc_target_dbfs: self.agc_target_dbfs.clamp(-36, -12),
            compression: self.compression.min(100),
            voice_focus: self.voice_focus,
        }
    }

    /// Потолок ослабления шумодава, дБ (100 — без потолка).
    fn ns_cap_db(&self) -> f32 {
        if self.ns_strength >= 100 { 100.0 } else { (self.ns_strength as f32 * 0.6).round() }
    }

    /// Порог оценки SNR, с которого кадр — речь, дБ. Целочисленно, чтобы 50 % давало ровно 6.0.
    fn gate_open_lsnr(&self) -> f32 {
        (1200 - 12 * self.gate_sensitivity.min(100) as i32) as f32 / 100.0
    }

    fn gate_hangover_frames(&self) -> u32 {
        (self.gate_hold_ms as u32).div_ceil(10)
    }
}

impl Default for VoiceTuning {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Сводка для диагностики звонка (журнал `voiceDiag`).
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct VoiceProcessingStats {
    /// Сколько эха убрано вычитанием (`EchoFilter`) и AEC3 вместе.
    pub erle_db: Option<f64>,
    pub echo_return_loss_db: Option<f64>,
    pub delay_ms: Option<i32>,
    pub residual_echo_likelihood: Option<f64>,
    pub render_frames: u64,
    pub capture_frames: u64,
    /// Уровни за последние ~5 с (скользящее среднее мощности), dBFS: микрофон до
    /// обработки и то, что уходит собеседникам.
    pub input_dbfs: Option<f64>,
    pub output_dbfs: Option<f64>,
    /// Шум (кадры, где шумодав не слышит голоса: его оценка SNR ниже `NOISE_LSNR`) до и
    /// после шумодава, и разница — сколько он реально срезает. None — шумодав выключен
    /// или шумовых кадров не было.
    pub noise_in_dbfs: Option<f64>,
    pub noise_out_dbfs: Option<f64>,
    pub ns_attenuation_db: Option<f64>,
    /// Те же шумовые кадры на самом выходе (после AGC): если он поднимает шум в паузах,
    /// это видно как `noise_final_dbfs` заметно выше `noise_out_dbfs`.
    pub noise_final_dbfs: Option<f64>,
    /// Затвор шумодава (`SpeechGate`): доля кадров за ~5 с, когда он закрыт (глушит
    /// больше 20 дБ), и его текущая глубина — 0 под сильным шумом, −40 в тихой комнате.
    pub gate_closed_ratio: Option<f64>,
    pub gate_depth_db: Option<f64>,
    /// Усиление нормализатора перед шумодавом сейчас, дБ (`InputLevel`): 0 — вход и так
    /// громкий, до 30 — тихий микрофон или тишина.
    pub ns_input_gain_db: Option<f64>,
    /// Доля кадров с голосом (оценка SNR шумодава ≥ `SpeechGate::OPEN_LSNR`) за ~5 с.
    pub speech_ratio: Option<f64>,
    /// Кадров с отсчётом на пределе (|x| ≥ 0.999) на выходе — с начала потока.
    pub clipped_frames: u64,
    /// Склейка по меткам времени (`*_at`): насколько опорный сигнал приходит позже
    /// микрофона и сколько микрофон из-за этого ждёт (среднее за ~5 с), мс. None —
    /// метки не подаются или AEC выключен.
    pub ref_lag_ms: Option<f64>,
    pub hold_ms: Option<f64>,
    /// С начала потока: кадров тишины вместо опорного сигнала (вывод молчал), кадров
    /// микрофона, обработанных без дождавшегося опорного (он опоздал больше `MAX_HOLD`),
    /// кадров опорного, пропущенных или повторённых при разрывах потока.
    pub ref_zero_frames: u64,
    pub ref_forced_frames: u64,
    pub ref_late_dropped: u64,
    /// Насколько часы вывода быстрее часов микрофона (миллионных) и как дрожат метки
    /// драйверов (мс) — всё это выравнивает `Reference`.
    pub ref_drift_ppm: f64,
    pub ref_jitter_ms: f64,
    /// Замер `EchoProbe`: на сколько мс эхо в микрофоне позже опорного сигнала по меткам
    /// времени (минус — раньше: метки врут, AEC3 такого эха не находит), и насколько оно
    /// похоже на опорный (0…1). None — опорный молчит или эха не слышно.
    pub echo_lag_ms: Option<f64>,
    pub echo_corr: Option<f64>,
    /// Эха нет (наушники): микрофон идёт мимо подавителя AEC3 (`EchoProbe`), и острота
    /// последнего пика корреляции — с эхом от ~7, без него 3…5; 0 — замеров ещё не было.
    pub echo_free: bool,
    pub echo_z: f64,
    /// Кадров с начала потока, где после AEC3 остался только обрывок эха (`EchoGuard`).
    pub echo_residual_frames: u64,
    /// Кадров, где обрыв шумодава закрыт затухающим хвостом (`SoftTail`).
    pub tail_frames: u64,
    /// `VoiceFocus`: выученная громкость своего голоса и порог, ниже которого голос считается фоном
    /// (телевизор, разговор в комнате), дБFS. None — ещё не выучена / фона нет.
    pub voice_dbfs: Option<f64>,
    pub background_cut_dbfs: Option<f64>,
    /// Кадров с начала потока, приглушённых как чужой голос и как короткий звук (кряхтение).
    pub background_frames: u64,
    pub burst_frames: u64,
    /// Поправка, на которую микрофон отстаёт от меток (мс): опорный подаётся в AEC раньше.
    pub ref_bias_ms: f64,
}

/// Скользящие уровни для статистики (обновляются на каждом кадре, читаются раз в 10 с).
#[derive(Default)]
struct Levels {
    // (среднее, сколько кадров вошло)
    input: (Option<f64>, u32),
    output: (Option<f64>, u32),
    noise_in: (Option<f64>, u32),
    noise_out: (Option<f64>, u32),
    noise_final: (Option<f64>, u32),
    gate_closed: (Option<f64>, u32),
    speech: (Option<f64>, u32),
    clipped_frames: u64,
}

impl Levels {
    /// ~5 с при кадрах по 10 мс.
    const ALPHA: f64 = 0.002;

    fn ema(slot: &mut (Option<f64>, u32), value: f64) {
        // Первые 1/ALPHA кадров — обычное среднее: иначе первое значение (шумодав ещё
        // не подстроился) весило бы в статистике десятки секунд.
        slot.1 = slot.1.saturating_add(1);
        let alpha = Self::ALPHA.max(1.0 / slot.1 as f64);
        slot.0 = Some(match slot.0 {
            Some(prev) => prev + alpha * (value - prev),
            None => value,
        });
    }

    fn power(frame: &[f32]) -> f64 {
        frame.iter().map(|&v| (v as f64) * (v as f64)).sum::<f64>() / frame.len().max(1) as f64
    }

    fn dbfs(power: Option<f64>) -> Option<f64> {
        power.map(|p| 10.0 * p.max(1e-12).log10())
    }
}

/// Длительность одного отсчёта и кадра в наносекундах.
const NS_PER_SAMPLE: f64 = 1e9 / SAMPLE_RATE as f64;
const FRAME_NS: i64 = 10_000_000;
/// Дольше этого микрофон опорного сигнала не ждёт — обрабатывается без него (опорный
/// поток завис или опаздывает на сотни мс: лучше эхо, чем задержка голоса).
const MAX_HOLD_NS: i64 = 120_000_000;
/// Опорный сигнал не приходил дольше этого (по меткам) — вывод молчит: WASAPI loopback
/// в тишине пакетов не шлёт. Тогда вместо него в AEC идут нули, микрофон не ждёт. Раньше
/// это узнаётся от самого потока захвата (`RenderIdle`).
const STALL_NS: i64 = 120_000_000;
/// Опорный сигнал старше этого относительно микрофона — устарел, догонять не нужно.
const MAX_LEAD_NS: i64 = 400_000_000;

/// Эхо раньше опорного или впритык (меньше, мс) — AEC3 его не находит (честный путь
/// динамик → микрофон даёт 3–10 мс и работает), тогда опорный подаётся раньше.
const ACT_BELOW_ECHO_LAG_MS: f64 = 2.0;
/// Куда сдвигается эхо относительно опорного после поправки, мс: запас AEC3 на фильтр.
const TARGET_ECHO_LAG_MS: f64 = 12.0;
/// Потолок поправки, мс: дальше голос в звонке запаздывал бы заметно.
const MAX_BIAS_NS: i64 = 150_000_000;

/// Опорный сигнал и микрофон по меткам времени (`push_render_at` / `process_capture_at`).
///
/// AEC3 ищет эхо только ПОЗЖЕ опорного сигнала. В приложении опорный сигнал приходит из
/// другого потока (process tap на macOS, WASAPI loopback на Windows) и легко опаздывает
/// к обработчику на 10–40 мс относительно микрофона — тогда эхоподавитель его не находит
/// вовсе: на стенде опоздание 5 мс роняет ERLE с 52 до 25 дБ, 40 мс — до 6 дБ (так и было
/// в живых звонках 2026-11: 4–9 дБ, `delay_ms=0` на Windows). Поэтому кадр микрофона
/// уходит в AEC3 только когда опорный за то же время уже здесь (`Reference`).
#[derive(Default)]
struct Aligner {
    /// None — опорного с метками ещё не было.
    reference: Option<Reference>,
    /// Номер первого отсчёта в `capture_fifo`.
    capture_index: i64,
    forced_frames: u64,
    lag: (Option<f64>, u32),
    hold: (Option<f64>, u32),
}

pub struct VoiceProcessor {
    config: VoiceProcessingConfig,
    tuning: VoiceTuning,
    align: Aligner,
    front: AudioProcessing,
    agc: AudioProcessing,
    denoise: Box<dfn3_rs::Denoiser>,
    /// Кадры внутри шумодава (вход и его оценка SNR): выходит из него вход
    /// `NS_DELAY_FRAMES` кадров назад, и затвор со статистикой смотрят на тот же кадр.
    inflight: std::collections::VecDeque<InFlight>,
    input_level: InputLevel,
    highpass: Highpass,
    gate: SpeechGate,
    output_level: OutputLevel,
    dynamics: VoiceDynamics,
    render_fifo: Vec<f32>,
    capture_fifo: Vec<f32>,
    scratch_render: [Vec<f32>; 2],
    scratch_a: Vec<f32>,
    scratch_b: Vec<f32>,
    render_frames: u64,
    capture_frames: u64,
    levels: Levels,
    /// Предел ослабления шумодава сейчас, дБ (100 — без предела).
    atten_lim_db: f32,
    /// Сколько ещё кадров микрофона считать, что собеседник говорит (см. `note_render`).
    far_hold: u32,
    /// Есть ли эхо вообще; пока нет — звук идёт мимо подавителя AEC3 (`EchoBypass`).
    echo: EchoProbe,
    direct: EchoBypass,
    filter: EchoFilter,
    guard: EchoGuard,
    tail: SoftTail,
    focus: VoiceFocus,
}

/// Микрофон мимо AEC3, когда эха нет (`EchoProbe::clear`). Сам AEC3 при этом продолжает
/// работать: включились колонки — его фильтр уже подстраивается.
struct EchoBypass {
    highpass: Highpass,
    /// Прямой сигнал задержан на столько же, сколько AEC3 (банк полос): переход между ними
    /// — плавная смена за кадр, без повтора и без дыры.
    delay: Vec<f32>,
    /// Доля прямого сигнала в прошлом кадре.
    mix: f32,
}

impl EchoBypass {
    /// Задержка `sonora` с AEC3 на 48 кГц, отсчётов (измерено корреляцией на белом шуме).
    const AEC_DELAY: usize = 430;

    fn new() -> Self {
        Self { highpass: Highpass::new(100.0), delay: vec![0.0; Self::AEC_DELAY + FRAME], mix: 0.0 }
    }

    /// До AEC3: запоминает кадр микрофона.
    fn push(&mut self, frame: &[f32]) {
        self.delay.copy_within(FRAME.., 0);
        let tail = &mut self.delay[Self::AEC_DELAY..];
        tail.copy_from_slice(frame);
        self.highpass.process(tail);
    }

    /// После AEC3: заменяет его выход прямым сигналом, если эха нет.
    fn apply(&mut self, clear: bool, frame: &mut [f32]) {
        let (from, to) = (self.mix, if clear { 1.0 } else { 0.0 });
        self.mix = to;
        if from == 0.0 && to == 0.0 {
            return;
        }
        for (i, v) in frame.iter_mut().enumerate() {
            let k = from + (to - from) * (i as f32 + 1.0) / FRAME as f32;
            *v += (self.delay[i] - *v) * k;
        }
    }
}

/// Шумодав оставил кадр почти целиком (тише входа не больше чем на `KEPT_DB`), он громче ровного
/// шума и тянется дольше кадра — это голос, хотя оценка SNR ещё молчит: затвор его не глушит.
/// Щелчки DFN3 давит на 20 дБ и больше. Нужнее всего под эхом (двойной разговор на стенде:
/// сходство речи 0.65 против 0.58 без этого). Сам звук здесь не меняется.
fn denoiser_kept(out: &InFlight, next: Option<&InFlight>, floor_db: f32, denoised_db: f32) -> bool {
    const OVER_FLOOR_DB: f32 = 6.0;
    const KEPT_DB: f32 = 12.0;
    let loud = |stat: &FrameStat, over_db: f32| !stat.impulsive && stat.db > floor_db + over_db;
    loud(&out.stat, OVER_FLOOR_DB) && next.is_some_and(|f| loud(&f.stat, OVER_FLOOR_DB - 1.0)) && denoised_db > out.stat.db - KEPT_DB
}

/// Кадр внутри шумодава: уровень входа (до нормализатора), усиление нормализатора на нём
/// (от и до — линейно по кадру) и оценка SNR, которую шумодав дал на нём.
struct InFlight {
    stat: FrameStat,
    /// Уровень микрофона до эхоподавителя, дБFS (`SoftTail`).
    mic_db: f32,
    power: f64,
    gain: (f32, f32),
    lsnr: f32,
}

impl InFlight {
    const NONE: Self = Self { stat: FrameStat::SILENT, mic_db: -120.0, power: 0.0, gain: (1.0, 1.0), lsnr: SpeechGate::OPEN_LSNR };
}

/// Нормализатор уровня перед шумодавом: усиление, при котором громкие кадры входа
/// (95-й перцентиль уровней за 10 с) оказываются на `TARGET_DB` — уровне, на котором DFN3
/// лучше всего работает (запись речи на стенде: −17.6). Только поднимает, не больше
/// `MAX_DB`; выход шумодава делится на то же усиление того же кадра, так что уровень на
/// выходе не меняется. Перцентиль, а не детектор речи: детектор — сам DFN3, а он тихую
/// речь и не слышит.
///
/// Окно длинное и подъём медленный: паузы между фразами усиление не двигают (5 % окна —
/// полсекунды речи за 10 с). Скачок уровня на входе DFN3 сбивает его собственную нормировку
/// (подстраивается ~1 с): с окном 2 с каждое начало фразы после паузы приходило на +30 дБ,
/// и сходство речи падало на 0.02. Вниз — быстро: громкий голос после долгой тишины.
///
/// Цель выше уровня записи на стенде: DFN3 тем лучше, чем громче вход (сходство тихой речи
/// с усилением +36 дБ — 0.97, с +12 — 0.80), но с целью −10 речь при громком эхе
/// проседала (0.946 против 0.971 с −15).
struct InputLevel {
    /// Уровни кадров окна (ячейки гистограммы по 1 дБ) и сама гистограмма.
    ring: std::collections::VecDeque<u8>,
    counts: [u16; Self::BINS],
    gain_db: f32,
}

impl InputLevel {
    const TARGET_DB: f32 = -15.0;
    const MAX_DB: f32 = 36.0;
    const WINDOW: usize = 1000;
    /// Ячейка `i` — уровень кадра от `i − 120` до `i − 119` дБFS.
    const BINS: usize = 128;
    /// Скорость изменения усиления: вверх 5 дБ/с, вниз 100 дБ/с. Быстрый подъём (30 дБ/с)
    /// гонял усиление по фразам и ронял сходство речи на 0.02–0.06 (стенд); но если
    /// усиление ниже цели больше чем на `FAR_BELOW_DB` (тихий микрофон в начале звонка —
    /// речь пока вырезается целиком), идёт вверх быстро. Только пока собеседник молчит:
    /// когда говорит он, AEC вычищает эхо, выход тихий, и усиление взлетало к максимуму —
    /// ближняя речь начиналась со спуска на 30 дБ (стенд, громкое эхо: 0.938 против 0.951).
    const UP_DB_PER_FRAME: f32 = 0.05;
    const FAST_UP_DB_PER_FRAME: f32 = 0.3;
    const FAR_BELOW_DB: f32 = 12.0;
    const DOWN_DB_PER_FRAME: f32 = 1.0;

    fn new() -> Self {
        Self { ring: std::collections::VecDeque::with_capacity(Self::WINDOW), counts: [0; Self::BINS], gain_db: 0.0 }
    }

    /// Кадр без ближнего звука (остаток эха): уровень микрофона по нему не учится.
    fn hold(&self) -> (f32, f32) {
        let gain = SpeechGate::db_to_lin(self.gain_db);
        (gain, gain)
    }

    /// Уровень нового кадра → усиление (линейное) в начале и в конце этого кадра.
    /// `fast_up` — можно подниматься быстро (собеседник молчит, см. `FAR_BELOW_DB`).
    fn next(&mut self, frame_db: f32, fast_up: bool) -> (f32, f32) {
        if self.ring.len() == Self::WINDOW {
            if let Some(old) = self.ring.pop_front() {
                self.counts[old as usize] -= 1;
            }
        }
        let bin = (frame_db + 120.0).clamp(0.0, (Self::BINS - 1) as f32) as u8;
        self.ring.push_back(bin);
        self.counts[bin as usize] += 1;
        // 95-й перцентиль: сверху набирается 5 % кадров окна.
        let mut above = 0usize;
        let mut loud = 0usize;
        for (i, &c) in self.counts.iter().enumerate().rev() {
            above += c as usize;
            if above * 20 >= self.ring.len() {
                loud = i;
                break;
            }
        }
        let target = (Self::TARGET_DB - (loud as f32 - 120.0 + 0.5)).clamp(0.0, Self::MAX_DB);
        let from = self.gain_db;
        let up = if fast_up && target - from > Self::FAR_BELOW_DB { Self::FAST_UP_DB_PER_FRAME } else { Self::UP_DB_PER_FRAME };
        self.gain_db = if target > from { (from + up).min(target) } else { (from - Self::DOWN_DB_PER_FRAME).max(target) };
        (SpeechGate::db_to_lin(from), SpeechGate::db_to_lin(self.gain_db))
    }
}

/// Умножает кадр на усиление, линейно меняющееся по нему от `gain.0` до `gain.1`
/// (`inverse` — делит на него).
fn apply_ramp(frame: &mut [f32], gain: (f32, f32), inverse: bool) {
    if gain == (1.0, 1.0) {
        return;
    }
    let n = frame.len() as f32;
    for (i, v) in frame.iter_mut().enumerate() {
        let g = gain.0 + (gain.1 - gain.0) * (i as f32 + 1.0) / n;
        if inverse {
            *v /= g;
        } else {
            *v *= g;
        }
    }
}

/// Ниже этой оценки SNR (дБ) кадр — шум без голоса (для статистики). У ровного шума
/// DFN3 даёт −15…−10, у речи в тихой комнате 13–35.
const NOISE_LSNR: f32 = -5.0;
/// Предел ослабления шумодава под сильным ровным шумом (речь громче шума ≤ 10 дБ), дБ.
const ATTEN_LIM_NOISY_DB: f32 = 30.0;
/// Предел ослабления шумодава, пока говорит собеседник (есть эхо), дБ.
const ECHO_ATTEN_LIM_DB: f32 = 18.0;
/// Собеседник говорит: мощность кадра того, что играет, выше −55 дБFS.
const FAR_ACTIVE_POWER: f64 = 3.2e-6;
/// И ещё 1 с после: хвост эха в комнате и подавитель AEC3, который ещё отпускает (стенд,
/// громкое эхо: речь сразу после реплики собеседника 0.944 с 0.5 с, 0.947 с 1 с).
const FAR_HOLD_FRAMES: u32 = 100;

/// DFN3 с обработкой каждого кадра целиком. По умолчанию крейт, как реалтайм-обвязка
/// DeepFilterNet, экономит по оценке SNR кадра: выше 30 дБ — кадр без обработки, 20–30 дБ —
/// только маска по 32 полосам ERB, без deep filter. На обычной речи в комнате (речь на
/// 20–30 дБ громче шума) кадры прыгали между тремя режимами, а после пропущенного
/// `df_decode` фильтр возвращался со старым состоянием — голос периодически звучал
/// «компьютерно». Стенд (`speech_survives_moderate_room_noise`, речь −28 дБFS): белый шум
/// −50 дБFS — сходство 0.33 и −7.8 дБ речи с пропусками, 0.98 и −0.3 дБ без них; −55 —
/// 0.65 → 0.98, −65 — 0.84 → 0.99. Эталонное качество DFN3 (Python `enhance`) — тоже без
/// пропусков. Нижний порог (−10 дБ: кадр — чистый шум, глушится) — как в DeepFilterNet.
fn new_denoiser() -> Box<dfn3_rs::Denoiser> {
    let mut denoiser = Box::new(dfn3_rs::Denoiser::new());
    denoiser.set_thresholds(-10.0, f32::INFINITY, f32::INFINITY);
    denoiser
}

fn mono() -> StreamConfig {
    StreamConfig::new(SAMPLE_RATE, 1)
}

/// Длина основного фильтра AEC3, блоков по 4 мс (см. `aec3_config`).
const AEC_FILTER_BLOCKS: usize = 30;

/// Подавитель AEC3 — мягче к ближней речи, когда она явно громче остатка эха: раньше
/// признаёт её (24 мс вместо 48, остаток до половины, а не до четверти), дольше держит
/// (400 мс вместо 200 — паузы между слогами) и меньше режет верх. Без этого при разговоре
/// через колонки пропадали тихие слоги (стенд 2026-12-22, эхо −20 дБ:
/// голос 7.5 → 6.8 % кадров речи, игра 8.7 → 7.7 %); эхо в паузах не изменилось —
/// `normal_tuning` прежний.
///
/// Основной фильтр — 30 блоков (120 мс) вместо 13 (52 мс): эхо комнаты и стола длиннее, чем
/// видел фильтр, и остаток глушился вместе с речью. Теневой (`coarse`) остаётся коротким:
/// он нужен, чтобы быстро догнать смену громкости и места, длинный этого не успевает.
/// `erle.max_*` — сколько подавитель верит замеренному выигрышу фильтра: с потолком 4/1.5
/// (6 и 2 дБ) он считал остаток эха в разы громче настоящего (фильтр даёт 11–16 дБ). Выше
/// 6/2 речи пропадает ещё на 1–2 % меньше, но после громких слов собеседника прорываются
/// обрывки эха. Стенд 2026-12-22, пропавшая ближняя речь, эхо −10 дБ: голос 12.3 → 8.2 %,
/// игра 17.1 → 10.3 %; эхо −5 дБ (динамики на полную) 31 → 19 %.
fn aec3_config() -> EchoCanceller3Config {
    let mut c = EchoCanceller3Config::default();
    c.filter.refined.length_blocks = AEC_FILTER_BLOCKS;
    c.erle.max_l = 6.0;
    c.erle.max_h = 2.0;
    let d = &mut c.suppressor.dominant_nearend_detection;
    d.trigger_threshold = 6;
    d.hold_duration = 100;
    d.enr_threshold = 0.5;
    let hf = &mut c.suppressor.nearend_tuning.mask_hf;
    hf.enr_transparent = 0.3;
    hf.enr_suppress = 0.6;
    c
}

/// AEC3 с нашими настройками. Опорный — стерео: левый и правый динамики доходят до
/// микрофона разными путями, из смеси «в моно» различия каналов не вычесть.
fn new_front(config: VoiceProcessingConfig) -> AudioProcessing {
    AudioProcessing::builder()
        .config(front_config(config))
        .echo_canceller3_config(aec3_config())
        .capture_config(mono())
        .render_config(StreamConfig::new(SAMPLE_RATE, 2))
        .build()
}

fn front_config(c: VoiceProcessingConfig) -> Config {
    Config {
        // Только вместе с AEC3. Без него ФВЧ sonora гонит звук через банк полос и портит
        // речь перед шумодавом (стенд с RNNoise: сходство на белом шуме 0.78 против 0.87) — там стоит свой
        // биквад (`Highpass`), см. process_frame.
        high_pass_filter: if c.echo_cancellation { Some(HighPassFilter::default()) } else { None },
        echo_canceller: if c.echo_cancellation { Some(EchoCanceller::default()) } else { None },
        ..Default::default()
    }
}

fn agc_config(c: VoiceProcessingConfig) -> Config {
    Config {
        gain_controller2: if c.auto_gain {
            Some(GainController2 { adaptive_digital: Some(AdaptiveDigital::default()), ..Default::default() })
        } else {
            None
        },
        ..Default::default()
    }
}

impl VoiceProcessor {
    pub fn new(config: VoiceProcessingConfig) -> Self {
        let front = new_front(config);
        let agc = AudioProcessing::builder().config(agc_config(config)).capture_config(mono()).render_config(mono()).build();
        Self {
            config,
            tuning: VoiceTuning::DEFAULT,
            align: Aligner::default(),
            front,
            agc,
            denoise: new_denoiser(),
            inflight: std::collections::VecDeque::with_capacity(NS_DELAY_FRAMES + 2),
            input_level: InputLevel::new(),
            highpass: Highpass::new(100.0),
            gate: SpeechGate::new(),
            output_level: OutputLevel::new(),
            dynamics: VoiceDynamics::new(),
            render_fifo: Vec::with_capacity(FRAME * 4),
            capture_fifo: Vec::with_capacity(FRAME * 4),
            scratch_render: [vec![0.0; FRAME], vec![0.0; FRAME]],
            scratch_a: vec![0.0; FRAME],
            scratch_b: vec![0.0; FRAME],
            render_frames: 0,
            capture_frames: 0,
            levels: Levels::default(),
            atten_lim_db: 100.0,
            far_hold: 0,
            echo: EchoProbe::new(),
            direct: EchoBypass::new(),
            filter: EchoFilter::new(),
            guard: EchoGuard::new(),
            tail: SoftTail::new(),
            focus: VoiceFocus::new(),
        }
    }

    pub fn config(&self) -> VoiceProcessingConfig {
        self.config
    }

    pub fn tuning(&self) -> VoiceTuning {
        self.tuning
    }

    /// Меняет тонкую настройку на лету (состояние шумодава и AEC не сбрасывается).
    pub fn set_tuning(&mut self, tuning: VoiceTuning) {
        let tuning = tuning.clamped();
        if tuning == self.tuning {
            return;
        }
        self.tuning = tuning;
        self.gate.apply_tuning(&tuning);
        self.focus.set_enabled(tuning.voice_focus);
        self.output_level.target_db = tuning.agc_target_dbfs as f32;
        self.dynamics.target_db = tuning.agc_target_dbfs as f32;
        self.dynamics.set_strength(tuning.compression);
    }

    /// Меняет набор обработок на лету. Состояние AEC сохраняется, если он остаётся включённым.
    pub fn set_config(&mut self, config: VoiceProcessingConfig) {
        if config == self.config {
            return;
        }
        self.front.apply_config(front_config(config));
        if !config.echo_cancellation {
            // Опорный копится только при AEC; при повторном включении — шкала заново.
            self.align = Aligner::default();
            self.echo = EchoProbe::new();
            self.direct = EchoBypass::new();
            self.filter = EchoFilter::new();
            self.guard = EchoGuard::new();
        }
        self.agc.apply_config(agc_config(config));
        if Self::dynamics_on(config) && !Self::dynamics_on(self.config) {
            self.dynamics = VoiceDynamics::new();
            self.dynamics.target_db = self.tuning.agc_target_dbfs as f32;
            self.dynamics.set_strength(self.tuning.compression);
        }
        if config.noise_suppression && !self.config.noise_suppression {
            self.atten_lim_db = 100.0;
            self.denoise.set_attenuation_limit(100.0);
            self.denoise.reset();
            self.inflight.clear();
            self.input_level = InputLevel::new();
            self.gate = SpeechGate::new();
            self.tail = SoftTail::new();
            self.focus = VoiceFocus::new();
            self.focus.set_enabled(self.tuning.voice_focus);
            self.output_level = OutputLevel::new();
            self.gate.apply_tuning(&self.tuning);
            self.output_level.target_db = self.tuning.agc_target_dbfs as f32;
        }
        if config.noise_suppression != self.config.noise_suppression {
            // Замеры шумодава — только за время, пока он включён.
            self.levels.noise_in = (None, 0);
            self.levels.noise_out = (None, 0);
            self.levels.noise_final = (None, 0);
            self.levels.gate_closed = (None, 0);
            self.levels.speech = (None, 0);
        }
        self.config = config;
    }

    /// `VoiceDynamics` настроен на выход `OutputLevel` (компенсация вернёт речь к цели), а
    /// тот работает только вместе с шумодавом (ему нужна оценка речи затвора). Без шумодава
    /// компенсация +5 дБ легла бы на голос, который никто не свёл к цели.
    fn dynamics_on(c: VoiceProcessingConfig) -> bool {
        c.auto_gain && c.noise_suppression
    }

    fn bypass(&self) -> bool {
        self.config == VoiceProcessingConfig::NONE
    }

    /// Опорный сигнал с меткой времени первого отсчёта (нс, те же часы, что у
    /// `process_capture_at`). Только копится: в AEC он уходит вместе с кадрами микрофона,
    /// по меткам (см. `Reference`). Стерео остаётся стерео.
    pub fn push_render_at(&mut self, samples: &[f32], channels: usize, ts_ns: i64) {
        if !self.config.echo_cancellation {
            return;
        }
        self.align.reference.get_or_insert_with(Reference::new).push(samples, channels, ts_ns);
    }

    /// Вывод молчал до `ts_ns`, хотя блоков за это время не было (см. `RenderIdle`).
    pub fn render_quiet_until(&mut self, ts_ns: i64) {
        if let Some(r) = self.align.reference.as_mut() {
            r.quiet_until(ts_ns);
        }
    }

    /// Микрофон с меткой времени первого отсчёта (нс). Как `process_capture`, но кадр
    /// уходит в обработку только когда опорный сигнал за то же время уже пришёл (не
    /// дольше `MAX_HOLD_NS`) — остальное ждёт следующего вызова.
    pub fn process_capture_at(&mut self, samples: &[f32], ts_ns: i64, out: &mut Vec<f32>) -> usize {
        if self.bypass() || !self.config.echo_cancellation || self.align.reference.is_none() {
            return self.process_capture(samples, out);
        }
        let newest = self.align.capture_index + (self.capture_fifo.len() + samples.len()) as i64;
        if let (Some(r), false) = (self.align.reference.as_mut(), samples.is_empty()) {
            r.mic_block(self.align.capture_index + self.capture_fifo.len() as i64, ts_ns);
        }
        self.capture_fifo.extend_from_slice(samples);
        let before = out.len();
        let mut offset = 0;
        while self.capture_fifo.len() - offset >= FRAME {
            let index = self.align.capture_index + offset as i64;
            let Some(r) = self.align.reference.as_mut() else { break };
            // Сколько уже ждёт самый старый кадр: от его конца до последней метки.
            let waited = r.waited_ns(index, newest);
            let force = waited >= MAX_HOLD_NS + r.bias_ns;
            let ready = r.take(index, force);
            if ready == Ready::Wait {
                break;
            }
            if let Some(lag) = r.lag_ms(newest) {
                if force {
                    self.align.forced_frames += 1;
                } else {
                    Levels::ema(&mut self.align.lag, lag);
                }
            }
            Levels::ema(&mut self.align.hold, waited.max(0) as f64 / 1e6);
            self.scratch_a.copy_from_slice(&self.capture_fifo[offset..offset + FRAME]);
            self.feed_reference(index);
            self.process_frame();
            out.extend_from_slice(&self.scratch_a);
            self.capture_frames += 1;
            offset += FRAME;
        }
        self.capture_fifo.drain(..offset);
        self.align.capture_index += offset as i64;
        out.len() - before
    }

    /// Опорный кадр из `Reference` — в AEC3 и в замер сдвига (по сырому микрофону в `scratch_a`).
    fn feed_reference(&mut self, index: i64) {
        let Some(r) = self.align.reference.as_mut() else { return };
        for ((m, l), r) in self.scratch_b.iter_mut().zip(&r.frame[0]).zip(&r.frame[1]) {
            *m = 0.5 * (l + r);
        }
        let erle = self.front.statistics().echo_return_loss_enhancement.unwrap_or(0.0).max(self.filter.learned_db());
        self.echo.push(index, &self.scratch_a, &self.scratch_b, r.bias_ns, erle);
        if let Some(lag_ms) = self.echo.steady_lag_ms().filter(|&l| l < ACT_BELOW_ECHO_LAG_MS) {
            // Эхо не позже опорного — подаём опорный раньше. Только вверх: опорный нельзя
            // «отозвать» из AEC3 без разрыва.
            let want = (((TARGET_ECHO_LAG_MS - lag_ms) * 1e6) as i64).clamp(0, MAX_BIAS_NS);
            if want > r.bias_ns + 4_000_000 {
                r.bias_ns = want;
                // Фильтр AEC3 до сих пор учился на эхе, которого не видел (и его оценка
                // задержки застряла на нуле) — начинаем с чистого листа: на стенде это
                // 1–2 с вместо рывков ERLE десятками секунд.
                self.front = new_front(self.config);
                self.filter = EchoFilter::new();
            }
        }
        let power = r.frame.iter().map(|f| Levels::power(f)).sum::<f64>() / 2.0;
        let _ = self.front.process_render_f32(&[&r.frame[0], &r.frame[1]], &mut self.scratch_render.iter_mut().map(|v| &mut v[..]).collect::<Vec<_>>());
        self.render_frames += 1;
        if let Some(lag_ms) = self.echo.steady_lag_ms() {
            self.filter.expect_lag(lag_ms);
        }
        self.filter.render(&r.frame[0], &r.frame[1]);
        self.guard.render(power);
        self.note_render(power);
    }

    /// Собеседник говорит (то, что играет, громче `FAR_ACTIVE_POWER`) — держать `far_hold`.
    fn note_render(&mut self, power: f64) {
        if power > FAR_ACTIVE_POWER {
            self.far_hold = FAR_HOLD_FRAMES;
        }
    }

    /// Опорный сигнал — то, что сейчас играет из динамиков. `channels` = 1 или 2
    /// (чередующиеся отсчёты); стерео сводится в моно.
    pub fn push_render(&mut self, samples: &[f32], channels: usize) {
        if !self.config.echo_cancellation {
            return;
        }
        let ch = channels.max(1);
        if ch == 1 {
            self.render_fifo.extend_from_slice(samples);
        } else {
            self.render_fifo
                .extend(samples.chunks_exact(ch).map(|f| f.iter().sum::<f32>() / ch as f32));
        }
        let mut offset = 0;
        while self.render_fifo.len() - offset >= FRAME {
            let frame = &self.render_fifo[offset..offset + FRAME];
            let power = Levels::power(frame);
            let _ = self.front.process_render_f32(&[frame, frame], &mut self.scratch_render.iter_mut().map(|v| &mut v[..]).collect::<Vec<_>>());
            self.render_frames += 1;
            self.note_render(power);
            offset += FRAME;
        }
        self.render_fifo.drain(..offset);
        // Опорный сигнал без захвата (микрофон выключен) не должен копиться бесконечно.
        if self.render_fifo.len() > FRAME * 8 {
            let excess = self.render_fifo.len() - FRAME;
            self.render_fifo.drain(..excess);
        }
    }

    /// Микрофон (моно). Дописывает в `out` все готовые обработанные отсчёты
    /// (кратно кадру) и возвращает их число.
    pub fn process_capture(&mut self, samples: &[f32], out: &mut Vec<f32>) -> usize {
        if self.bypass() {
            out.extend_from_slice(samples);
            return samples.len();
        }
        self.capture_fifo.extend_from_slice(samples);
        let before = out.len();
        let mut offset = 0;
        while self.capture_fifo.len() - offset >= FRAME {
            self.scratch_a.copy_from_slice(&self.capture_fifo[offset..offset + FRAME]);
            self.process_frame();
            out.extend_from_slice(&self.scratch_a);
            self.capture_frames += 1;
            offset += FRAME;
        }
        self.capture_fifo.drain(..offset);
        out.len() - before
    }

    /// Один кадр в `scratch_a` → результат в `scratch_a`.
    fn process_frame(&mut self) {
        Levels::ema(&mut self.levels.input, Levels::power(&self.scratch_a));
        let mut echo_only = false;
        if self.config.echo_cancellation {
            self.direct.push(&self.scratch_a);
            self.filter.process(&mut self.scratch_a);
            let _ = self.front.process_capture_f32(&[&self.scratch_a[..]], &mut [&mut self.scratch_b[..]]);
            std::mem::swap(&mut self.scratch_a, &mut self.scratch_b);
            self.direct.apply(self.echo.clear, &mut self.scratch_a);
            if self.echo.clear {
                // Эха нет — осторожный режим «собеседник говорит» не нужен.
                self.far_hold = 0;
            }
            echo_only = self.guard.process(&self.direct.delay[..FRAME], &mut self.scratch_a, self.far_hold > 0, self.echo.lag_ms, &self.filter);
        }
        // Шумодав: вход кадра, который из него вышел (`NS_DELAY_FRAMES` кадров назад), и
        // кадра после него, оценка SNR новейшего кадра, уровень выхода до AGC, шум ли это.
        let mut denoised: Option<(FrameStat, FrameStat, f32, f32, bool)> = None;
        if self.config.noise_suppression {
            // Без AEC фильтр высоких частот — свой: сетевой гул и гул вентилятора
            // (100–240 Гц) ФВЧ на 100 Гц добирает, не трогая голос.
            if !self.config.echo_cancellation {
                self.highpass.process(&mut self.scratch_a);
            }
            let stat = FrameStat::of(&self.scratch_a);
            let gain = if echo_only || self.focus.is_background(stat.db) { self.input_level.hold() } else { self.input_level.next(stat.db, self.far_hold == 0) };
            let mic_db = if self.config.echo_cancellation { FrameStat::of(&self.direct.delay[..FRAME]).db } else { stat.db };
            let entry = InFlight { stat, mic_db, power: Levels::power(&self.scratch_a), gain, lsnr: 0.0 };
            apply_ramp(&mut self.scratch_a, entry.gain, false);
            let input: &[f32; FRAME] = self.scratch_a[..].try_into().expect("кадр");
            let output: &mut [f32; FRAME] = (&mut self.scratch_b[..]).try_into().expect("кадр");
            let lsnr = self.denoise.process(input, output);
            std::mem::swap(&mut self.scratch_a, &mut self.scratch_b);
            self.inflight.push_back(InFlight { lsnr, ..entry });
            Levels::ema(&mut self.levels.speech, if lsnr >= self.gate.open_lsnr { 1.0 } else { 0.0 });
            let out = if self.inflight.len() > NS_DELAY_FRAMES { self.inflight.pop_front() } else { None }.unwrap_or(InFlight::NONE);
            // Выход — вход `NS_DELAY_FRAMES` кадров назад отсчёт в отсчёт: делится на его усиление.
            apply_ramp(&mut self.scratch_a, out.gain, true);
            let next = self.inflight.front().map_or(FrameStat::SILENT, |f| f.stat);
            // Отсчёты кадра покрывают два окна анализа — его и следующее.
            let next_lsnr = self.inflight.front().map_or(out.lsnr, |f| f.lsnr);
            let noise = out.lsnr.max(next_lsnr) < NOISE_LSNR;
            if noise {
                Levels::ema(&mut self.levels.noise_in, out.power);
                Levels::ema(&mut self.levels.noise_out, Levels::power(&self.scratch_a));
            }
            let denoised_db = FrameStat::of(&self.scratch_a).db;
            self.gate.keep = denoiser_kept(&out, self.inflight.front(), self.gate.in_floor_db, denoised_db);
            // После всех оценок: хвост не держит затвор открытым и не портит замеры шумодава.
            self.tail.process(out.lsnr >= SpeechGate::OPEN_LSNR || self.gate.keep, out.mic_db, &mut self.scratch_a);
            let mut ahead = [FrameStat::SILENT; NS_DELAY_FRAMES];
            for (a, f) in ahead.iter_mut().zip(&self.inflight) {
                *a = f.stat;
            }
            let heard = Heard { db: denoised_db, removed_db: out.stat.db - denoised_db, lsnr: out.lsnr, raw_db: out.stat.db, far: self.far_hold > 0, ahead: &ahead };
            self.gate.mine = self.focus.process(heard, &mut self.scratch_a);
            denoised = Some((out.stat, next, lsnr, denoised_db, noise));
        }
        if self.config.auto_gain {
            let _ = self.agc.process_capture_f32(&[&self.scratch_a[..]], &mut [&mut self.scratch_b[..]]);
            std::mem::swap(&mut self.scratch_a, &mut self.scratch_b);
        }
        let mut noise_frame = false;
        if let Some((cur, next, lsnr, denoised_db, noise)) = denoised {
            noise_frame = noise;
            self.gate.process(lsnr, cur, next, denoised_db, &mut self.scratch_a);
            if self.config.auto_gain {
                self.output_level.process(self.gate.speech, &mut self.scratch_a);
            }
            Levels::ema(&mut self.levels.gate_closed, if self.gate.gain_db < -20.0 { 1.0 } else { 0.0 });
            // Предел ослабления шумодава — по тому, насколько речь громче ровного шума (см.
            // шапку модуля). Шаг 1 дБ, переход за кадр — без щелчков на смене.
            self.far_hold = self.far_hold.saturating_sub(1);
            let lim = (ATTEN_LIM_NOISY_DB + (100.0 - ATTEN_LIM_NOISY_DB) * self.gate.depth).round();
            // Пока говорит собеседник — не глубже `ECHO_ATTEN_LIM_DB`: под остатком эха DFN3
            // подрезает и ближнюю речь (стенд, двойной разговор: 0.60 против 0.71 у RNNoise;
            // с пределом 18 дБ — 0.65). Щелчки в паузах при этом глушит затвор.
            let lim = if self.far_hold > 0 { lim.min(ECHO_ATTEN_LIM_DB) } else { lim };
            // Потолок «Сила шумодава» из настроек: не глубже, чем выбрал человек.
            let lim = lim.min(self.tuning.ns_cap_db());
            if lim != self.atten_lim_db {
                self.atten_lim_db = lim;
                self.denoise.set_attenuation_limit_smooth(lim, std::time::Duration::from_millis(10));
            }
        }
        if Self::dynamics_on(self.config) {
            self.dynamics.process(&mut self.scratch_a);
        }
        // Страховка: ограничитель уже держит пики ниже −1 дБFS, без AGC и шумодава его нет.
        for v in self.scratch_a.iter_mut() {
            *v = v.clamp(-1.0, 1.0);
        }
        Levels::ema(&mut self.levels.output, Levels::power(&self.scratch_a));
        if noise_frame {
            Levels::ema(&mut self.levels.noise_final, Levels::power(&self.scratch_a));
        }
        if self.scratch_a.iter().any(|v| v.abs() >= 0.999) {
            self.levels.clipped_frames += 1;
        }
    }

    pub fn stats(&self) -> VoiceProcessingStats {
        let s = self.front.statistics();
        VoiceProcessingStats {
            erle_db: s.echo_return_loss_enhancement.map(|db| db + self.filter.gain_db().max(0.0)),
            echo_return_loss_db: s.echo_return_loss,
            delay_ms: s.delay_ms,
            residual_echo_likelihood: s.residual_echo_likelihood,
            render_frames: self.render_frames,
            capture_frames: self.capture_frames,
            input_dbfs: Levels::dbfs(self.levels.input.0),
            output_dbfs: Levels::dbfs(self.levels.output.0),
            noise_in_dbfs: Levels::dbfs(self.levels.noise_in.0),
            noise_out_dbfs: Levels::dbfs(self.levels.noise_out.0),
            ns_attenuation_db: match (self.levels.noise_in.0, self.levels.noise_out.0) {
                (Some(i), Some(o)) => Some(10.0 * (i.max(1e-12) / o.max(1e-12)).log10()),
                _ => None,
            },
            noise_final_dbfs: Levels::dbfs(self.levels.noise_final.0),
            gate_closed_ratio: self.levels.gate_closed.0,
            gate_depth_db: self.config.noise_suppression.then(|| self.gate.depth_db as f64),
            ns_input_gain_db: self.config.noise_suppression.then(|| self.input_level.gain_db as f64),
            speech_ratio: self.levels.speech.0,
            clipped_frames: self.levels.clipped_frames,
            ref_lag_ms: self.align.lag.0,
            hold_ms: self.align.hold.0,
            ref_zero_frames: self.align.reference.as_ref().map_or(0, |r| r.zero_frames),
            ref_forced_frames: self.align.forced_frames,
            ref_late_dropped: self.align.reference.as_ref().map_or(0, |r| r.jumped),
            ref_drift_ppm: self.align.reference.as_ref().map_or(0.0, |r| r.drift_ppm()),
            ref_jitter_ms: self.align.reference.as_ref().map_or(0.0, |r| r.jitter_ms()),
            echo_lag_ms: self.echo.lag_ms,
            echo_corr: self.echo.corr,
            echo_free: self.echo.clear,
            echo_z: self.echo.z as f64,
            echo_residual_frames: self.guard.caught,
            tail_frames: self.tail.filled,
            voice_dbfs: self.focus.voice_db.map(f64::from),
            background_cut_dbfs: self.focus.background_db().map(f64::from),
            background_frames: self.focus.background_frames,
            burst_frames: self.focus.burst_frames,
            ref_bias_ms: self.align.reference.as_ref().map_or(0.0, |r| r.bias_ns as f64 / 1e6),
        }
    }
}

/// Затвор по оценке SNR шумодава — стоит последним, после AGC.
///
/// Шумодав оставляет от шума остатки (DFN3: щелчки −22…−37 дБ), а AGC при тихой речи
/// поднимает их вместе с голосом — в паузах это снова слышно (живые звонки 2026-11 с
/// RNNoise: шумовые кадры после AGC на 10 дБ громче входа). Поэтому вне речи выход
/// глушится до `FLOOR_DB`.
///
/// * Речь — оценка SNR (`lsnr`) DFN3 не ниже `OPEN_LSNR` два кадра подряд (щелчок даёт
///   одиночный всплеск) или не ниже `OPEN_LSNR_SURE` в одном. `lsnr` считается по
///   новейшему кадру, а из шумодава выходит кадр на `NS_DELAY_FRAMES` раньше — это
///   покрывает отставание самой оценки на начале фразы.
/// * Под шумом и под остатком эха оценка растёт на начале фразы медленнее, поэтому затвор
///   открывается и по скачку уровня над шумом (`ONSET_DB`) на `PROVISIONAL` кадров, если
///   оценка уже не ниже `ONSET_MIN_LSNR`; не подтвердилась — закрывается (без этого
///   правила двойной разговор на стенде 0.55 против 0.65). Щелчок так не откроет: у него
///   энергия собрана в 1–5 мс кадра (`impulsive`), у голоса — размазана.
/// * Держится `HANGOVER` кадров после речи — хвосты слов и паузы между ними не рвутся.
/// * Глубина — по тому, насколько речь громче ровного шума (`depth`); по ней же ставится
///   предел ослабления шумодава.
struct SpeechGate {
    /// Текущая скорость закрывания, дБ за кадр.
    release_db: f32,
    /// Этот кадр — голос по другому признаку (`denoiser_kept`): открыть, даже если оценка SNR молчит.
    keep: bool,
    /// Голос свой, а не из глубины комнаты (`VoiceFocus`): чужой затвор не открывает.
    mine: bool,
    gain_db: f32,
    /// В последнем кадре была речь (по оценке SNR, без удержания).
    speech: bool,
    hangover: u32,
    provisional: u32,
    prev_lsnr: f32,
    floor_db: f32,
    history: std::collections::VecDeque<f32>,
    in_floor_db: f32,
    in_history: std::collections::VecDeque<f32>,
    /// Уровень речи на входе шумодава (скользящее среднее по кадрам с речью, ~1 с).
    speech_db: f32,
    /// Насколько речь громче ровного шума, 0…1: 0 — на ≤ 10 дБ, 1 — на ≥ 20 дБ.
    depth: f32,
    /// Текущая глубина в дБ (для статистики).
    depth_db: f32,
    // Тонкая настройка (`VoiceTuning`); по умолчанию — константы ниже.
    enabled: bool,
    open_lsnr: f32,
    hangover_frames: u32,
    max_depth_db: f32,
}

#[derive(Clone, Copy)]
struct FrameStat {
    db: f32,
    impulsive: bool,
}

impl FrameStat {
    const SILENT: Self = Self { db: -120.0, impulsive: false };

    fn of(frame: &[f32]) -> Self {
        // Четверти по 2.5 мс: у щелчка почти вся энергия в одной (стенд: медиана 0.83),
        // у голоса размазана (низкий мужской — 0.52, женский — 0.36).
        let quarter = (frame.len() / 4).max(1);
        let mut max = 0.0f64;
        let mut sum = 0.0f64;
        for chunk in frame.chunks(quarter) {
            let e = chunk.iter().map(|&v| v as f64 * v as f64).sum::<f64>();
            max = max.max(e);
            sum += e;
        }
        let db = (10.0 * (sum / frame.len().max(1) as f64).max(1e-12).log10()) as f32;
        Self { db, impulsive: sum > 0.0 && max / sum > SpeechGate::IMPULSE_SHARE }
    }
}

impl SpeechGate {
    /// Речь в кадре — оценка SNR DFN3 от этого уровня, дБ (стенд: речь p5 13–16, щелчки
    /// p50 −13…−15, тихая речь на 20 дБ тише — p50 20).
    const OPEN_LSNR: f32 = 6.0;
    /// С этого уровня хватает одного кадра: на начале фразы оценка отстаёт от речи на 2–3
    /// кадра и съедает запас заглядывания, а лишний кадр ожидания гасил первый слог.
    /// Щелчок так открывает затвор редко (стенд: у 1–5 % кадров щелчков), и то впустую —
    /// DFN3 его уже вырезал.
    const OPEN_LSNR_SURE: f32 = 20.0;
    const HANGOVER: u32 = 30; // 300 мс
    const PROVISIONAL: u32 = 4; // 40 мс на подтверждение
    const ONSET_DB: f32 = 12.0;
    const ONSET_MIN_LSNR: f32 = 0.0;
    const ONSET_INPUT_DB: f32 = 4.0;
    const IMPULSE_SHARE: f64 = 0.7;
    /// Окно оценки уровня шума: 1.5 с.
    const FLOOR_WINDOW: usize = 150;
    const FLOOR_DB: f32 = -40.0;
    const DEPTH_FROM_SNR_DB: f32 = 10.0;
    const DEPTH_FULL_SNR_DB: f32 = 20.0;
    /// Закрывается плавно: спад разгоняется с нуля и держит 1.6 дБ за кадр, −40 дБ за ~300 мс.
    /// Было ровно 2.7 дБ за кадр (150 мс) — «отсечением зануляет резко» (2026-12-23).
    const RELEASE_DB_PER_FRAME: f32 = 1.6;
    const RELEASE_EASE_DB: f32 = 0.15;

    fn new() -> Self {
        Self {
            release_db: 0.0,
            keep: false,
            mine: true,
            gain_db: 0.0,
            speech: false,
            hangover: Self::HANGOVER,
            provisional: 0,
            prev_lsnr: 35.0,
            floor_db: -60.0,
            history: std::collections::VecDeque::with_capacity(Self::FLOOR_WINDOW),
            in_floor_db: -60.0,
            in_history: std::collections::VecDeque::with_capacity(Self::FLOOR_WINDOW),
            speech_db: -30.0,
            depth: 1.0,
            depth_db: Self::FLOOR_DB,
            enabled: true,
            open_lsnr: Self::OPEN_LSNR,
            hangover_frames: Self::HANGOVER,
            max_depth_db: -Self::FLOOR_DB,
        }
    }

    fn apply_tuning(&mut self, t: &VoiceTuning) {
        self.enabled = t.gate_enabled;
        self.open_lsnr = t.gate_open_lsnr();
        self.hangover_frames = t.gate_hangover_frames();
        self.max_depth_db = t.gate_depth_db as f32;
    }

    /// Уровень шума — 20-й перцентиль уровней кадров за 1.5 с: шум после шумодава скачет
    /// на 10 дБ от кадра к кадру, и минимум лежал бы на 10 дБ ниже обычного шума.
    fn percentile(history: &std::collections::VecDeque<f32>) -> f32 {
        let mut v: Vec<f32> = history.iter().copied().collect();
        if v.is_empty() {
            return -60.0;
        }
        let k = v.len() / 5;
        let (_, x, _) = v.select_nth_unstable_by(k, |a, b| a.total_cmp(b));
        *x
    }

    fn db_to_lin(db: f32) -> f32 {
        10f32.powf(db / 20.0)
    }

    /// `lsnr` — оценка SNR новейшего кадра; `cur` и `next` — вход шумодава у кадра, который
    /// сейчас на выходе (`frame`), и у следующего за ним; `denoised_db` — уровень `frame`
    /// после шумодава, до AGC.
    fn process(&mut self, lsnr: f32, cur: FrameStat, next: FrameStat, denoised_db: f32, frame: &mut [f32]) {
        // Уровень над шумом — по выходу шумодава: под ровным шумом начало фразы на входе
        // тонет (на 1–4 дБ громче шума), а после шумодава шума почти нет и голос виден.
        if self.history.len() == Self::FLOOR_WINDOW {
            self.history.pop_front();
        }
        self.history.push_back(denoised_db);
        self.floor_db = Self::percentile(&self.history);
        if self.in_history.len() == Self::FLOOR_WINDOW {
            self.in_history.pop_front();
        }
        self.in_history.push_back(cur.db);
        self.in_floor_db = Self::percentile(&self.in_history);
        let speech = self.mine && (lsnr.min(self.prev_lsnr) >= self.open_lsnr || lsnr >= Self::OPEN_LSNR_SURE.max(self.open_lsnr));
        self.prev_lsnr = lsnr;
        self.speech = speech;
        // Начало голоса: уровень над шумом и держится в следующем кадре (не тише чем на
        // 3 дБ). Щелчок за 10 мс затухает на 10+ дБ, а пришедший в конце кадра — резкий.
        let rising = next.db >= cur.db - 3.0 && !cur.impulsive && !next.impulsive;
        // И на входе хоть немного над шумом: после шумодава в паузах почти цифровая
        // тишина, и «+12 дБ» там дал бы любой хвост щелчка.
        let over_input = cur.db > self.in_floor_db + Self::ONSET_INPUT_DB && next.db > self.in_floor_db + Self::ONSET_INPUT_DB;
        // И DFN3 хоть немного слышит голос: удар по столу и хвост щелчка в комнате тоже
        // «нарастают», но оценка у них −8…−15 (стенд: клавиатура в паузах −47 → −51 дБ).
        let onset = !speech && rising && denoised_db > self.floor_db + Self::ONSET_DB && over_input && lsnr >= Self::ONSET_MIN_LSNR;
        // Голос, начавшийся к концу кадра: энергия собрана в последней четверти, и кадр
        // выглядит «щелчком» (`impulsive`), но следующий не тише, а DFN3 уже слышит речь.
        // Без этого правила затвор съедал первые 10 мс каждой фразы после паузы — начальные
        // согласные (стенд 2026-11-26: первый кадр фразы −30 дБ). Щелчок за кадр затухает.
        let voice_onset = !speech && lsnr >= self.open_lsnr && next.db >= cur.db && over_input;
        let onset = self.mine && (onset || voice_onset || self.keep);
        let open = if speech {
            self.hangover = self.hangover_frames;
            self.provisional = 0;
            true
        } else if onset {
            self.provisional = Self::PROVISIONAL;
            true
        } else if self.provisional > 0 {
            self.provisional -= 1;
            true
        } else if self.hangover > 0 {
            self.hangover -= 1;
            true
        } else {
            false
        };
        if speech && cur.db > self.in_floor_db {
            self.speech_db += 0.01 * (cur.db - self.speech_db);
        }
        // Глубина — по тому, насколько речь громче шума. Под сильным ровным шумом (речь
        // громче на ≤ 10 дБ) начало слов едва выходит из шума, и жёсткий затвор резал бы
        // их (стенд, белый шум при SNR 5 дБ); там шум снимает шумодав, а остатки щелчков
        // шум и так маскирует. В тихой комнате (≥ 20 дБ) — полная глубина.
        self.depth = ((self.speech_db - self.in_floor_db - Self::DEPTH_FROM_SNR_DB) / (Self::DEPTH_FULL_SNR_DB - Self::DEPTH_FROM_SNR_DB))
            .clamp(0.0, 1.0);
        let floor = -self.max_depth_db * self.depth;
        self.depth_db = floor;
        let target = if open || !self.enabled {
            self.release_db = 0.0;
            0.0
        } else {
            self.release_db = (self.release_db + Self::RELEASE_EASE_DB).min(Self::RELEASE_DB_PER_FRAME);
            (self.gain_db - self.release_db).max(floor)
        };
        let (from, to) = (Self::db_to_lin(self.gain_db), Self::db_to_lin(target));
        self.gain_db = target;
        if from == 1.0 && to == 1.0 {
            return;
        }
        // Без ступеньки на границе: открывается за 1 мс (иначе съедал бы начало слова,
        // пришедшего в этом кадре), закрывается плавно через весь кадр.
        let ramp = if to > from { (frame.len() / 10).max(1) } else { frame.len().max(1) } as f32;
        for (i, v) in frame.iter_mut().enumerate() {
            *v *= from + (to - from) * ((i as f32 + 1.0) / ramp).min(1.0);
        }
    }
}

/// Выравнивание громкости речи — после AGC2 и затвора.
///
/// AGC2 (adaptive digital) только поднимает тихий голос, а громкий оставляет как есть:
/// на стенде речь −45…−28 дБFS выходила на −24, а −18 и −10 — на −19 и −11, то есть
/// громкий микрофон звучал у собеседников на 8–13 дБ громче остальных. В начале звонка
/// AGC2 ещё и стартует с большим усилением: первая фраза шла на +9 дБ громче следующих.
/// Здесь уровень речи (только кадры, где затвор слышит голос) сводится к `TARGET_DB`,
/// если он отличается больше чем на `DEADBAND_DB` (вниз до −24 дБ, вверх до +18).
struct OutputLevel {
    level_db: f32,
    gain_db: f32,
    seen: u32,
    /// Целевой уровень речи, дБFS (`VoiceTuning::agc_target_dbfs`).
    target_db: f32,
}

impl OutputLevel {
    const TARGET_DB: f32 = -18.0;
    const DEADBAND_DB: f32 = 2.0;
    const MIN_GAIN_DB: f32 = -24.0;
    /// Вверх — добор там, где AGC2 не дотягивает: очень тихий микрофон (−65 дБFS) он
    /// выводил на −32, на 8 дБ тише остальных — «его вообще не слышно» (стенд 2026-11-26).
    /// Паузы при этом не поднимаются: затвор стоит раньше и глушит их до −40 дБ.
    const MAX_GAIN_DB: f32 = 18.0;
    /// Вниз 20 дБ/с (громкий старт звонка убирается за полфразы), вверх 3 дБ/с.
    const DOWN_DB_PER_FRAME: f32 = 0.2;
    const UP_DB_PER_FRAME: f32 = 0.03;
    /// Первые 2 с речи — вверх 20 дБ/с: тихий микрофон (−42…−48 дБFS, обычный для ноутбука) иначе
    /// отдавал первую фразу на 6–12 дБ тише остальных, пока разгонялся AGC2 (стенд 2026-12-23).
    const YOUNG_FRAMES: u32 = 200;
    const YOUNG_UP_DB_PER_FRAME: f32 = 0.2;

    fn new() -> Self {
        Self { level_db: Self::TARGET_DB, gain_db: 0.0, seen: 0, target_db: Self::TARGET_DB }
    }

    fn process(&mut self, speech: bool, frame: &mut [f32]) {
        if speech {
            let db = FrameStat::of(frame).db;
            if db > -70.0 {
                // Кадр ещё не усилен этим каскадом — уровень его входа. Среднее — по мощности,
                // а не по дБ кадров: у речи среднее дБ на 3–4 дБ ниже её громкости.
                self.seen = self.seen.saturating_add(1);
                // Первые 0.3 с речи — быстро (иначе первая фраза проходит громкой), дальше ~1 с.
                let alpha = if self.seen < 30 { 0.15 } else { 0.03 };
                let pow = 10f32.powf(self.level_db / 10.0);
                self.level_db = 10.0 * (pow + alpha * (10f32.powf(db / 10.0) - pow)).max(1e-12).log10();
            }
        }
        let over = self.level_db - self.target_db;
        let target = if over.abs() > Self::DEADBAND_DB { (-over).clamp(Self::MIN_GAIN_DB, Self::MAX_GAIN_DB) } else { 0.0 };
        let from = self.gain_db;
        let up = if self.seen < Self::YOUNG_FRAMES { Self::YOUNG_UP_DB_PER_FRAME } else { Self::UP_DB_PER_FRAME };
        self.gain_db = if target < from { (from - Self::DOWN_DB_PER_FRAME).max(target) } else { (from + up).min(target) };
        apply_ramp(frame, (SpeechGate::db_to_lin(from), SpeechGate::db_to_lin(self.gain_db)), false);
    }
}

/// Последний каскад голоса (AGC вместе с шумодавом): разборчивость, компрессор, ограничитель.
///
/// Уровень речи `OutputLevel` выравнивает медленно (секунды) и держит весь динамический
/// диапазон фразы: громкие слоги на 10–15 дБ выше тихих концов слов, и на фоне звука игры
/// тихое пропадает — «неотчётливо», хотя в среднем голос на месте. Discord на этом месте
/// сжимает голос (AGC WebRTC с цифровой компрессией) — поэтому там «слышно хорошо».
///
/// * Подъём 3 кГц (+3 дБ, широкий колокол) — согласные, по которым разбирают слова; именно
///   эту полосу закрывает музыка и звук игр.
/// * Компрессор 3:1 по огибающей мощности (атака 5 мс, отпускание 120 мс) с порогом на
///   `THRESHOLD_OVER_DB` выше цели и мягким коленом; компенсация `MAKEUP_DB` возвращает
///   средний уровень речи к цели.
/// * Сила (`VoiceTuning::compression`, 0…1 здесь) ведёт всё сразу: степень 1 + 2·s (до 3:1),
///   подъём 3·s дБ, компенсация — пропорционально тому, сколько срезает компрессор. 0 —
///   голос как после `OutputLevel`, только с ограничителем.
/// * Ограничитель пиков на `CEILING` без задержки: усиление сразу вниз до пика, обратно —
///   за ~60 мс. Раньше пики за ±1 просто срезались (слышимый хрип на громкой цели).
struct VoiceDynamics {
    presence: Biquad,
    env_pow: f32,
    comp_gain_db: f32,
    lim_gain: f32,
    /// Цель уровня речи, дБFS (`VoiceTuning::agc_target_dbfs`).
    target_db: f32,
    /// Сила 0…1 (`VoiceTuning::compression` / 100) и выведенные из неё параметры.
    strength: f32,
    ratio: f32,
    makeup: f32,
}

impl VoiceDynamics {
    const PRESENCE_HZ: f32 = 3000.0;
    const PRESENCE_Q: f32 = 0.8;
    const PRESENCE_DB: f32 = 3.0;
    const THRESHOLD_OVER_DB: f32 = 3.0;
    /// Степень при полной силе.
    const RATIO: f32 = 3.0;
    const KNEE_DB: f32 = 6.0;
    /// Компенсация при полной силе: средний уровень речи остаётся на цели (тест
    /// `agc_target_moves_the_speech_level`).
    const MAKEUP_DB: f32 = 5.0;
    const ATTACK_S: f32 = 0.005;
    const RELEASE_S: f32 = 0.12;
    /// −1 дБFS.
    const CEILING: f32 = 0.891;
    const LIMITER_RELEASE_S: f32 = 0.06;

    fn new() -> Self {
        let mut d = Self {
            presence: Biquad::peaking(Self::PRESENCE_HZ, Self::PRESENCE_Q, Self::PRESENCE_DB),
            env_pow: 0.0,
            comp_gain_db: 0.0,
            lim_gain: 1.0,
            target_db: VoiceTuning::DEFAULT.agc_target_dbfs as f32,
            strength: -1.0,
            ratio: Self::RATIO,
            makeup: 1.0,
        };
        d.set_strength(VoiceTuning::DEFAULT.compression);
        d
    }

    /// Сила из настройки (0…100 %). Состояние огибающей и фильтра сохраняется — без щелчка.
    fn set_strength(&mut self, percent: u8) {
        let s = percent.min(100) as f32 / 100.0;
        if s == self.strength {
            return;
        }
        self.strength = s;
        self.ratio = 1.0 + (Self::RATIO - 1.0) * s;
        let full = 1.0 - 1.0 / Self::RATIO;
        self.makeup = SpeechGate::db_to_lin(Self::MAKEUP_DB * (1.0 - 1.0 / self.ratio) / full);
        self.presence.set_peaking(Self::PRESENCE_HZ, Self::PRESENCE_Q, Self::PRESENCE_DB * s);
    }

    fn coef(seconds: f32) -> f32 {
        (-1.0 / (seconds * SAMPLE_RATE as f32)).exp()
    }

    /// Снижение усиления компрессора, дБ (≤ 0), для уровня `db` — с мягким коленом.
    fn reduction_db(&self, db: f32) -> f32 {
        let over = db - (self.target_db + Self::THRESHOLD_OVER_DB);
        let slope = 1.0 / self.ratio - 1.0;
        if slope == 0.0 {
            return 0.0;
        }
        let half = Self::KNEE_DB / 2.0;
        if over <= -half {
            0.0
        } else if over >= half {
            slope * over
        } else {
            slope * (over + half) * (over + half) / (2.0 * Self::KNEE_DB)
        }
    }

    fn process(&mut self, frame: &mut [f32]) {
        let (att, rel) = (Self::coef(Self::ATTACK_S), Self::coef(Self::RELEASE_S));
        let lim_rel = Self::coef(Self::LIMITER_RELEASE_S);
        let makeup = self.makeup;
        for v in frame.iter_mut() {
            let x = self.presence.process(*v);
            let p = x * x;
            let c = if p > self.env_pow { att } else { rel };
            self.env_pow = p + c * (self.env_pow - p);
            // Огибающая мощности синуса — половина пика: +3 дБ, чтобы порог был в дБFS RMS.
            let level_db = 10.0 * (self.env_pow * 2.0).max(1e-12).log10();
            self.comp_gain_db = self.reduction_db(level_db);
            let y = x * SpeechGate::db_to_lin(self.comp_gain_db) * makeup;
            let need = if y.abs() * self.lim_gain > Self::CEILING { Self::CEILING / y.abs() } else { 1.0 };
            self.lim_gain = if need < self.lim_gain { need } else { 1.0 + lim_rel * (self.lim_gain - 1.0) };
            *v = y * self.lim_gain;
        }
    }
}

/// Биквад RBJ (колокол), состояние между кадрами.
struct Biquad {
    b: [f32; 3],
    a: [f32; 2],
    x: [f32; 2],
    y: [f32; 2],
}

impl Biquad {
    fn peaking(f0: f32, q: f32, gain_db: f32) -> Self {
        let mut f = Self { b: [1.0, 0.0, 0.0], a: [0.0, 0.0], x: [0.0; 2], y: [0.0; 2] };
        f.set_peaking(f0, q, gain_db);
        f
    }

    /// Новые коэффициенты, состояние то же (смена на лету без щелчка; 0 дБ — ровно проход).
    fn set_peaking(&mut self, f0: f32, q: f32, gain_db: f32) {
        let a_lin = 10f32.powf(gain_db / 40.0);
        let w0 = 2.0 * std::f32::consts::PI * f0 / SAMPLE_RATE as f32;
        let alpha = w0.sin() / (2.0 * q);
        let cos = w0.cos();
        let a0 = 1.0 + alpha / a_lin;
        self.b = [(1.0 + alpha * a_lin) / a0, -2.0 * cos / a0, (1.0 - alpha * a_lin) / a0];
        self.a = [-2.0 * cos / a0, (1.0 - alpha / a_lin) / a0];
    }

    fn process(&mut self, x0: f32) -> f32 {
        let y0 = self.b[0] * x0 + self.b[1] * self.x[0] + self.b[2] * self.x[1] - self.a[0] * self.y[0] - self.a[1] * self.y[1];
        self.x = [x0, self.x[0]];
        self.y = [y0, self.y[0]];
        y0
    }
}

/// ФВЧ Баттерворта 2-го порядка (RBJ), состояние между кадрами.
struct Highpass {
    b: [f32; 3],
    a: [f32; 2],
    x: [f32; 2],
    y: [f32; 2],
}

impl Highpass {
    fn new(cutoff_hz: f32) -> Self {
        let w0 = 2.0 * std::f32::consts::PI * cutoff_hz / SAMPLE_RATE as f32;
        let alpha = w0.sin() / (2.0 * std::f32::consts::FRAC_1_SQRT_2);
        let cos = w0.cos();
        let a0 = 1.0 + alpha;
        Self {
            b: [(1.0 + cos) / 2.0 / a0, -(1.0 + cos) / a0, (1.0 + cos) / 2.0 / a0],
            a: [-2.0 * cos / a0, (1.0 - alpha) / a0],
            x: [0.0; 2],
            y: [0.0; 2],
        }
    }

    fn process(&mut self, frame: &mut [f32]) {
        for v in frame.iter_mut() {
            let x0 = *v;
            let y0 = self.b[0] * x0 + self.b[1] * self.x[0] + self.b[2] * self.x[1] - self.a[0] * self.y[0] - self.a[1] * self.y[1];
            self.x = [x0, self.x[0]];
            self.y = [y0, self.y[0]];
            *v = y0;
        }
    }
}

// ─── C ABI для macOS (Swift через CoreBridge.h) ───────────────────────────────
//
// Опорный сигнал (поток process tap) и микрофон (поток AUHAL) вызывают из разных
// потоков, поэтому обработчик лежит за мьютексом. Кадр — 10 мс, ожидание на мьютексе
// ничтожно по сравнению с бюджетом реального времени.

pub struct ZaliApm {
    inner: std::sync::Mutex<VoiceProcessor>,
    out: std::sync::Mutex<Vec<f32>>,
}

/// Создаёт обработчик. Освобождать — `zali_apm_free`.
#[no_mangle]
pub extern "C" fn zali_apm_new(aec: bool, ns: bool, agc: bool) -> *mut ZaliApm {
    let config = VoiceProcessingConfig { echo_cancellation: aec, noise_suppression: ns, auto_gain: agc };
    Box::into_raw(Box::new(ZaliApm {
        inner: std::sync::Mutex::new(VoiceProcessor::new(config)),
        out: std::sync::Mutex::new(Vec::with_capacity(FRAME * 4)),
    }))
}

/// Тонкая настройка на лету (см. `VoiceTuning`); значения обрезаются до допустимых.
///
/// # Safety
/// `apm` — указатель из `zali_apm_new`.
#[no_mangle]
pub unsafe extern "C" fn zali_apm_set_tuning(
    apm: *mut ZaliApm,
    ns_strength: u32,
    gate_enabled: bool,
    gate_sensitivity: u32,
    gate_hold_ms: u32,
    gate_depth_db: u32,
    agc_target_dbfs: i32,
    compression: u32,
    voice_focus: bool,
) {
    if apm.is_null() {
        return;
    }
    let tuning = VoiceTuning {
        ns_strength: ns_strength.min(100) as u8,
        gate_enabled,
        gate_sensitivity: gate_sensitivity.min(100) as u8,
        gate_hold_ms: gate_hold_ms.min(2000) as u16,
        gate_depth_db: gate_depth_db.min(60) as u8,
        agc_target_dbfs: agc_target_dbfs.clamp(-36, -12) as i8,
        compression: compression.min(100) as u8,
        voice_focus,
    };
    if let Ok(mut inner) = (*apm).inner.lock() {
        inner.set_tuning(tuning);
    }
}

/// # Safety
/// `apm` — указатель из `zali_apm_new`, после вызова не используется.
#[no_mangle]
pub unsafe extern "C" fn zali_apm_free(apm: *mut ZaliApm) {
    if !apm.is_null() {
        drop(Box::from_raw(apm));
    }
}

/// # Safety
/// `apm` — живой указатель из `zali_apm_new`.
#[no_mangle]
pub unsafe extern "C" fn zali_apm_set_config(apm: *mut ZaliApm, aec: bool, ns: bool, agc: bool) {
    let Some(apm) = apm.as_ref() else { return };
    if let Ok(mut p) = apm.inner.lock() {
        p.set_config(VoiceProcessingConfig { echo_cancellation: aec, noise_suppression: ns, auto_gain: agc });
    }
}

/// Опорный сигнал: `frames` кадров по `channels` чередующихся f32.
///
/// # Safety
/// `apm` — живой указатель; `samples` указывает на `frames * channels` f32.
#[no_mangle]
pub unsafe extern "C" fn zali_apm_push_render(apm: *mut ZaliApm, samples: *const f32, frames: usize, channels: u32) {
    let Some(apm) = apm.as_ref() else { return };
    if samples.is_null() || frames == 0 {
        return;
    }
    let ch = channels.max(1) as usize;
    let data = std::slice::from_raw_parts(samples, frames * ch);
    if let Ok(mut p) = apm.inner.lock() {
        p.push_render(data, ch);
    }
}

/// Микрофон: `frames` моно-отсчётов f32 на вход; в `out` (ёмкость `out_cap`)
/// пишутся готовые обработанные отсчёты, возвращается их число. Не поместившееся
/// остаётся до следующего вызова.
///
/// # Safety
/// `apm` — живой указатель; `input` — `frames` f32; `out` — `out_cap` f32.
#[no_mangle]
pub unsafe extern "C" fn zali_apm_process_capture(
    apm: *mut ZaliApm,
    input: *const f32,
    frames: usize,
    out: *mut f32,
    out_cap: usize,
) -> usize {
    let Some(apm) = apm.as_ref() else { return 0 };
    let (Ok(mut p), Ok(mut pending)) = (apm.inner.lock(), apm.out.lock()) else { return 0 };
    if !input.is_null() && frames > 0 {
        let data = std::slice::from_raw_parts(input, frames);
        p.process_capture(data, &mut pending);
    }
    if out.is_null() || out_cap == 0 {
        return 0;
    }
    let n = pending.len().min(out_cap);
    std::ptr::copy_nonoverlapping(pending.as_ptr(), out, n);
    pending.drain(..n);
    n
}

/// Опорный сигнал с меткой времени первого отсчёта `ts_ns` (host time в нс — те же
/// часы, что у `zali_apm_process_capture_at`).
///
/// # Safety
/// Как у `zali_apm_push_render`.
#[no_mangle]
pub unsafe extern "C" fn zali_apm_push_render_at(apm: *mut ZaliApm, samples: *const f32, frames: usize, channels: u32, ts_ns: i64) {
    let Some(apm) = apm.as_ref() else { return };
    if samples.is_null() || frames == 0 {
        return;
    }
    let ch = channels.max(1) as usize;
    let data = std::slice::from_raw_parts(samples, frames * ch);
    if let Ok(mut p) = apm.inner.lock() {
        p.push_render_at(data, ch, ts_ns);
    }
}

/// Микрофон с меткой времени первого отсчёта `ts_ns`; иначе как
/// `zali_apm_process_capture` (кадры, ждущие опорный сигнал, выйдут в следующих вызовах).
///
/// # Safety
/// Как у `zali_apm_process_capture`.
#[no_mangle]
pub unsafe extern "C" fn zali_apm_process_capture_at(
    apm: *mut ZaliApm,
    input: *const f32,
    frames: usize,
    ts_ns: i64,
    out: *mut f32,
    out_cap: usize,
) -> usize {
    let Some(apm) = apm.as_ref() else { return 0 };
    let (Ok(mut p), Ok(mut pending)) = (apm.inner.lock(), apm.out.lock()) else { return 0 };
    if !input.is_null() && frames > 0 {
        let data = std::slice::from_raw_parts(input, frames);
        p.process_capture_at(data, ts_ns, &mut pending);
    }
    if out.is_null() || out_cap == 0 {
        return 0;
    }
    let n = pending.len().min(out_cap);
    std::ptr::copy_nonoverlapping(pending.as_ptr(), out, n);
    pending.drain(..n);
    n
}

/// Статистика в JSON; освобождать — `zali_bus_free_string`.
///
/// # Safety
/// `apm` — живой указатель.
#[no_mangle]
pub unsafe extern "C" fn zali_apm_stats_json(apm: *mut ZaliApm) -> *mut std::os::raw::c_char {
    let json = apm
        .as_ref()
        .and_then(|a| a.inner.lock().ok().map(|p| serde_json::to_string(&p.stats()).unwrap_or_default()))
        .unwrap_or_else(|| "{}".to_string());
    std::ffi::CString::new(json).map(|c| c.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gate_closes_gradually() {
        // «Отсечением зануляет резко» (2026-12-23): было ровно 2.7 дБ за кадр с первого же кадра.
        let loud = FrameStat { db: -28.0, impulsive: false };
        let quiet = FrameStat { db: -70.0, impulsive: false };
        for hold in [0u16, 300] {
            let mut gate = SpeechGate::new();
            gate.apply_tuning(&VoiceTuning { gate_hold_ms: hold, ..VoiceTuning::DEFAULT });
            for i in 0..600 {
                // Голос с паузами: затвору нужны и уровень речи, и шум комнаты.
                let (lsnr, stat) = if i % 50 < 30 { (35.0, loud) } else { (-15.0, quiet) };
                gate.process(lsnr, stat, stat, stat.db, &mut [0.01; FRAME]);
            }
            for _ in 0..10 {
                gate.process(35.0, loud, loud, loud.db, &mut [0.01; FRAME]);
            }
            assert_eq!(gate.gain_db, 0.0);
            let mut curve = vec![0.0f32];
            for _ in 0..120 {
                gate.process(-15.0, quiet, quiet, quiet.db, &mut [0.01; FRAME]);
                curve.push(gate.gain_db);
            }
            let start = curve.iter().position(|&g| g < 0.0).expect("затвор не закрывается");
            let closed = curve.iter().position(|&g| g <= -39.9).expect("затвор не закрылся до конца");
            let steps: Vec<f32> = curve.windows(2).map(|w| w[0] - w[1]).collect();
            assert!(curve[start] > -0.5, "удержание {hold}: первый шаг {} дБ", curve[start]);
            assert!(steps.iter().all(|&s| s <= 1.7), "удержание {hold}: рывок в спаде");
            assert!((25..=40).contains(&(closed - start)), "удержание {hold}: закрылся за {} кадров", closed - start);
        }
    }
}
