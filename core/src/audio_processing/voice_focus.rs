//! Чей это голос: человека у микрофона или из глубины комнаты (телевизор, разговор за спиной).
//!
//! Для DFN3 диктор в телевизоре — такая же речь, и он её оставляет. А в паузах человека
//! автоусиление ещё и подтягивало её к громкости разговора: телевизор, который в микрофоне на
//! 14 дБ тише голоса, у собеседника звучал всего на 5 дБ тише (стенд 2026-12-23).
//!
//! Различаются они громкостью слогов: микрофон рядом с человеком, и голос из глубины комнаты
//! всегда тише. Порог не задан заранее — он выучивается за разговор:
//!
//! * Уровни слогов (максимум за `SYLLABLE` кадров) копятся в гистограмме. Говорит один человек —
//!   горб один, и узел ничего не делает. Два отдельных горба — верхний свой, нижний фон.
//! * Горбов бывает и три (тихие места самого телевизора, своя речь вполголоса): две впадины — две
//!   догадки (`Guess`), и каждая доказывает себя отдельно. Правило «самый громкий горб — свой» без
//!   доказательства срезало на стенде половину сказанного шёпотом.
//! * Порог — чуть выше того, что бывает у фона, а не чуть ниже своего голоса: сказанное вполголоса
//!   проходит, пока оно громче телевизора.
//! * Двух горбов мало: человек и сам говорит то громко, то вполголоса, а после крика в игре его
//!   обычная речь на те же 10 дБ тише. Поэтому нужно доказательство, что голосов два: фон звучит
//!   вплотную к своей фразе — сразу после неё и прямо перед ней (`Edges`). Один человек двумя
//!   голосами сразу не говорит, у него между криком и обычной речью пауза. Ещё фон должен хоть раз
//!   прозвучать сам по себе и быть другого тембра: тот, кто сбавляет голос посреди фразы, — один человек.
//! * У каждого горба свой запас памяти: сколько бы человек ни молчал под телевизор, его громкость
//!   не забывается.
//! * Фон не только глушится, по нему не учится ничего вокруг: ни нормализатор перед шумодавом,
//!   ни автоусиление, ни затвор.
//!
//! * Человек отодвинулся или убавил микрофон — и его голос стал как телевизор по громкости. Глушить
//!   его молча нельзя: тембр (`Timbre`) своего голоса и фона выучен, и если приглушённый голос несколько
//!   секунд больше похож на свой, счёт обнуляется, и всё доказывается заново.
//!
//! Здесь же — короткие тихие звуки в тишине (кряхтение, хрип, «м»): они похожи на голос, но тише
//! обычного и тут же кончаются. Пока такой звук не дорос до громкости голоса или не продлился
//! дольше `CONFIRM`, он приглушён. Строже нельзя: при `BURST_UNDER_DB` 6 вместо 9 начало проседало у каждой
//! девятой фразы после паузы (сейчас у шестнадцатой, и это сказанное тише обычного).

use super::{FrameStat, SpeechGate, FRAME};
use realfft::num_complex::Complex;
use realfft::{RealFftPlanner, RealToComplex};
use std::sync::Arc;
use std::collections::VecDeque;

/// Слог: столько кадров держится его уровень (речь внутри слова проваливается на 10–20 дБ).
const SYLLABLE: usize = 20;
/// Столько кадров после последнего громкого звука голос ещё считается своим: концы слов.
const HOLD: usize = 12;
const BINS: usize = 100;
/// Больше стольких кадров на горб не копится: новое вытесняет старое (~20 с речи).
const MASS_CAP: f32 = 2000.0;
/// Меньше стольких кадров — горба ещё нет.
const MASS_MIN: f32 = 100.0;
/// Свой голос и фон различимы: средние разнесены на столько дБ и на столько своих разбросов.
/// Один ровный горб, разрезанный пополам, даёт разнос 2.6 разброса.
const APART_DB: f32 = 7.0;
const APART_SIGMA: f32 = 3.3;
/// Порог выше фона (95-й перцентиль) на столько и ниже своего голоса хотя бы на столько, дБ.
const OVER_BACKGROUND_DB: f32 = 2.0;
const UNDER_VOICE_DB: f32 = 5.0;
/// Фон слышен, если звук тише его слогов не больше чем на столько.
const UNDER_SYLLABLE_DB: f32 = 7.0;
/// Доказанный фон не пропадает от того, что горбы сблизились: достаточно такого разноса.
const STILL_APART_DB: f32 = 5.0;
const STILL_APART_SIGMA: f32 = 2.5;
/// Чтобы открыться после фона: звук громче порога на столько или столько кадров подряд выше него.
const SURE_DB: f32 = 2.5;
const STAYS: usize = 5;
/// Глубина и скорость приглушения.
const FLOOR_DB: f32 = -40.0;
const FALL_DB: f32 = 3.0;
/// Одиночный звук: тише своего голоса на столько — под вопросом, пока не продлится `CONFIRM`.
const BURST_UNDER_DB: f32 = 9.0;
const CONFIRM: u32 = 16;
/// Тишина такой длины отделяет одиночный звук от речи.
const APART_FRAMES: u32 = 60;
const BURST_DB: f32 = -20.0;

/// Доказательства, что тихий голос — не тот же человек: что слышно вплотную к громким фразам.
struct Edges {
    /// Кадры за последние `SPAN`: 2 — громкий голос, 1 — тихий, 0 — тишина.
    past: VecDeque<u8>,
    /// Кадров с последнего громкого; громких подряд (провалы внутри фразы не считаются).
    quiet: u32,
    loud: u32,
    score: f32,
    /// Тихих кадров с последней громкой фразы; звучал ли тихий голос сам по себе, пока громкий молчал.
    low: u32,
    alone: bool,
}

impl Edges {
    const SPAN: usize = 45;
    /// Отзвук своей фразы в комнате и её стихающий конец: сразу после неё не слушаем.
    const SKIP: usize = 15;
    const LOOK: usize = 20;
    /// Фраза короче — не фраза.
    const PHRASE: u32 = 25;
    /// Фон звучал сам по себе, без громкой фразы рядом, столько кадров.
    const ALONE: u32 = 150;
    /// Дольше молчание не считается.
    const LONG: u32 = 10_000;
    const HIT: f32 = 1.5;
    const MISS: f32 = 1.5;
    const MAX: f32 = 8.0;
    /// С какого счёта фон начинает глушиться и с какого — на полную глубину.
    const FROM: f32 = 3.0;
    const FULL: f32 = 4.5;

    fn new() -> Self {
        Self { past: VecDeque::with_capacity(Self::SPAN), quiet: Self::LONG, loud: 0, score: 0.0, low: 0, alone: false }
    }

    fn judge(&mut self, sounding: usize) {
        if sounding * 10 >= Self::LOOK * 7 {
            self.score = (self.score + Self::HIT).min(Self::MAX);
        } else if sounding * 10 <= Self::LOOK * 3 {
            self.score = (self.score - Self::MISS).max(0.0);
        }
    }

    fn push(&mut self, class: u8) {
        if self.past.len() == Self::SPAN {
            self.past.pop_front();
        }
        self.past.push_back(class);
        self.low = if class == 2 { 0 } else { (self.low + (class == 1) as u32).min(Self::LONG) };
        let after = (Self::SKIP + Self::LOOK) as u32;
        if class == 2 {
            if self.quiet > after {
                // Фраза началась после паузы: что звучало перед ней.
                self.loud = 0;
                if self.past.len() == Self::SPAN {
                    let end = Self::SPAN - 1 - 5;
                    let before = self.past.range(end - Self::LOOK..end).filter(|&&c| c == 1).count();
                    self.judge(before);
                }
            }
            self.loud += 1;
            self.quiet = 0;
        } else {
            self.quiet = (self.quiet + 1).min(Self::LONG);
            // У одного человека, который сбавил голос посреди фразы, тихое тут же кончается.
            self.alone |= (Self::ALONE..Self::LONG).contains(&self.quiet) && self.low * 10 >= self.quiet * 6;
            if self.quiet == after && self.loud >= Self::PHRASE {
                let sounding = self.past.iter().rev().take(Self::LOOK).filter(|&&c| c == 1).count();
                self.judge(sounding);
            }
        }
    }

    /// Насколько доказано, что голосов два, 0…1.
    fn sure(&self) -> f32 {
        if !self.alone {
            return 0.0;
        }
        ((self.score - Self::FROM) / (Self::FULL - Self::FROM)).clamp(0.0, 1.0)
    }
}

const BANDS: usize = 16;

/// Форма спектра в `BANDS` полосах 150–7000 Гц без общей громкости, дБ.
struct Spectrum {
    fft: Arc<dyn RealToComplex<f32>>,
    window: Vec<f32>,
    input: Vec<f32>,
    bins: Vec<Complex<f32>>,
    edges: [usize; BANDS + 1],
}

impl Spectrum {
    fn new() -> Self {
        let fft = RealFftPlanner::<f32>::new().plan_fft_forward(FRAME);
        let bin = |k: usize| (150.0 * (7000.0f32 / 150.0).powf(k as f32 / BANDS as f32) / 100.0).round() as usize;
        let mut edges = [0; BANDS + 1];
        edges[0] = 1;
        for k in 1..=BANDS {
            edges[k] = bin(k).max(edges[k - 1] + 1);
        }
        Self {
            window: (0..FRAME).map(|i| 0.5 - 0.5 * (std::f32::consts::TAU * (i as f32 + 0.5) / FRAME as f32).cos()).collect(),
            input: vec![0.0; FRAME],
            bins: fft.make_output_vec(),
            fft,
            edges,
        }
    }

    fn shape(&mut self, frame: &[f32]) -> Option<[f32; BANDS]> {
        for ((o, x), w) in self.input.iter_mut().zip(frame).zip(&self.window) {
            *o = x * w;
        }
        self.fft.process(&mut self.input, &mut self.bins).ok()?;
        let mut out = [0.0; BANDS];
        for (k, o) in out.iter_mut().enumerate() {
            let bins = &self.bins[self.edges[k]..self.edges[k + 1]];
            *o = 10.0 * (bins.iter().map(|c| c.norm_sqr()).sum::<f32>() / bins.len() as f32).max(1e-12).log10();
        }
        // Провалы глубже 35 дБ — уже не голос, а то, что оставил шумодав.
        let top = out.iter().copied().fold(-120.0, f32::max);
        out.iter_mut().for_each(|v| *v = v.max(top - 35.0));
        let mean = out.iter().sum::<f32>() / BANDS as f32;
        out.iter_mut().for_each(|v| *v -= mean);
        Some(out)
    }
}

/// Тембр (средняя форма спектра, `Spectrum`) своего голоса и фона; у фона в него входит и комната,
/// и динамик телевизора.
struct Timbre {
    own: ([f32; BANDS], f32),
    low: ([f32; BANDS], f32),
    /// Насколько приглушённый голос ближе к своему, чем к фону (среднее за `MEMORY`), и сколько его было.
    closer: f32,
    heard: u32,
}

impl Timbre {
    /// Профиль — по стольким последним кадрам речи; сравнивать можно, когда набралось `LEARNED`.
    const CAP: f32 = 1500.0;
    const LEARNED: f32 = 200.0;
    const LEARNED_LOW: f32 = 400.0;
    /// Разные голоса — от такой разницы профилей, дБ² на полосу (телевизор на стенде 2.3…40).
    const OTHER: f32 = 2.0;
    const YOUNG: f32 = 400.0;
    const MEMORY: f32 = 150.0;
    /// Свой, если явно ближе к своему (дБ² на полосу) уже за 3 с или хоть немного ближе за 6 с. Профиль
    /// фона поначалу неточен: на стенде диктор к третьей секунде бывал «ближе» на 5, к шестой — никогда.
    const RELEASE: [(u32, f32); 2] = [(300, 7.0), (600, 0.0)];

    fn new() -> Self {
        Self { own: ([0.0; BANDS], 0.0), low: ([0.0; BANDS], 0.0), closer: 0.0, heard: 0 }
    }

    fn learn(profile: &mut ([f32; BANDS], f32), shape: &[f32; BANDS]) {
        profile.1 = (profile.1 + 1.0).min(Self::CAP);
        for (p, v) in profile.0.iter_mut().zip(shape) {
            *p += (v - *p) / profile.1;
        }
    }

    /// Тембры своего голоса и фона — разных людей. Пока услышано мало, разница случайна (другие
    /// слова), поэтому сначала её нужно больше: 4 дБ² после 2 с речи, 2.7 после 6 с.
    fn different(&self) -> bool {
        let heard = self.own.1.min(self.low.1);
        let apart = self.own.0.iter().zip(&self.low.0).map(|(a, b)| (a - b).powi(2)).sum::<f32>() / BANDS as f32;
        heard >= Self::LEARNED && apart > Self::OTHER + Self::YOUNG / heard
    }

    /// Кадр голоса: громкий, свой (`own`), или тихий; `muted` — он сейчас глушится. true — глушится свой.
    fn mistaken(&mut self, shape: &[f32; BANDS], own: bool, muted: bool) -> bool {
        if own {
            Self::learn(&mut self.own, shape);
            if !muted {
                self.heard = 0;
                self.closer = 0.0;
            }
            return false;
        }
        if muted && self.own.1 >= Self::LEARNED && self.low.1 >= Self::LEARNED_LOW {
            let far = |p: &[f32; BANDS]| p.iter().zip(shape).map(|(a, b)| (a - b).powi(2)).sum::<f32>() / BANDS as f32;
            self.heard += 1;
            let step = (1.0 / self.heard as f32).max(1.0 / Self::MEMORY);
            self.closer += step * (far(&self.low.0) - far(&self.own.0) - self.closer);
        }
        Self::learn(&mut self.low, shape);
        if muted && Self::RELEASE.iter().any(|&(frames, closer)| self.heard >= frames && self.closer > closer) {
            self.low = ([0.0; BANDS], 0.0);
            self.heard = 0;
            self.closer = 0.0;
            return true;
        }
        false
    }
}

/// Догадка: тише `cut_db` — чужой голос. Действует, когда доказана.
struct Guess {
    cut_db: Option<f32>,
    /// Средний уровень слогов под порогом.
    low_db: f32,
    edges: Edges,
    timbre: Timbre,
}

impl Guess {
    fn new() -> Self {
        Self { cut_db: None, low_db: -120.0, edges: Edges::new(), timbre: Timbre::new() }
    }

    /// Насколько доказано, что тихий голос — чужой, 0…1: звучит вплотную к своему и другого тембра.
    fn sure(&self) -> f32 {
        if self.cut_db.is_some() && self.timbre.different() { self.edges.sure() } else { 0.0 }
    }

    fn proven(&self) -> Option<f32> {
        self.cut_db.filter(|_| self.sure() > 0.0)
    }

    /// Собирает доказательства по кадру: уровни после (`now`, `near`) и до шумодава (`raw`), тембр, если
    /// звучит голос. true — глушится (`muted`) сам человек у микрофона.
    fn hear(&mut self, now: f32, raw: f32, near: f32, shape: Option<&[f32; BANDS]>, muted: bool) -> bool {
        let Some(cut) = self.cut_db else { return false };
        self.edges.push(if now >= cut { 2 } else { (raw > self.low_db - UNDER_SYLLABLE_DB) as u8 });
        // Профили копятся, как только горбов два: по ним же решается, разные ли это голоса.
        let muted = muted && self.sure() > 0.0;
        shape.is_some_and(|shape| self.timbre.mistaken(shape, near >= cut, muted))
    }
}

pub(super) struct VoiceFocus {
    enabled: bool,
    /// Уровни последних кадров после шумодава, новейший в конце.
    recent: VecDeque<f32>,
    /// Уровни слогов по 1 дБ от −100 дБFS, кадров.
    hist: [f32; BINS],
    tick: u32,
    /// Средний уровень своих слогов, дБFS. None — ещё не выучен.
    pub(super) voice_db: Option<f32>,
    /// Две догадки, где кончается фон: нижняя и верхняя впадина уровней (`split`).
    guesses: [Guess; 2],
    spectrum: Spectrum,
    /// Уровни последних кадров до шумодава.
    raw: VecDeque<f32>,
    gain_db: f32,
    /// Кадров подряд звучит голос; кадров с последнего своего голоса.
    lasting: u32,
    since_voice: u32,
    confirmed: bool,
    /// Кадров, приглушённых как чужой голос и как одиночный звук, с начала потока.
    pub(super) background_frames: u64,
    pub(super) burst_frames: u64,
}

/// Кадр на выходе шумодава.
pub(super) struct Heard<'a> {
    /// Уровень после шумодава, дБFS, и сколько шумодав срезал, дБ.
    pub(super) db: f32,
    pub(super) removed_db: f32,
    pub(super) lsnr: f32,
    /// Уровень того же кадра до шумодава.
    pub(super) raw_db: f32,
    /// Собеседник говорит: вместо тишины — остатки эха, одиночных звуков по ним не считаем.
    pub(super) far: bool,
    /// Следующие кадры, которые ещё внутри шумодава (вход).
    pub(super) ahead: &'a [FrameStat],
}

impl VoiceFocus {
    pub(super) fn new() -> Self {
        Self {
            enabled: true,
            recent: VecDeque::with_capacity(SYLLABLE),
            hist: [0.0; BINS],
            tick: 0,
            voice_db: None,
            guesses: [Guess::new(), Guess::new()],
            spectrum: Spectrum::new(),
            raw: VecDeque::with_capacity(4),
            gain_db: 0.0,
            lasting: 0,
            since_voice: 0,
            confirmed: true,
            background_frames: 0,
            burst_frames: 0,
        }
    }

    /// Настройка «Только мой голос». Выученное при переключении забывается, приглушение снимается плавно.
    pub(super) fn set_enabled(&mut self, on: bool) {
        if on != self.enabled {
            let gain_db = self.gain_db;
            *self = Self { enabled: on, gain_db, background_frames: self.background_frames, burst_frames: self.burst_frames, ..Self::new() };
        }
    }

    /// Догадка, по которой сейчас глушим: верхняя, если доказана, иначе нижняя.
    fn guess(&self) -> &Guess {
        &self.guesses[(self.guesses[1].sure() > 0.0) as usize]
    }

    /// Вход шумодава такого уровня — фон: нормализатор по нему не учится.
    pub(super) fn is_background(&self, db: f32) -> bool {
        self.enabled && self.background_db().is_some_and(|cut| db < cut)
    }

    /// Порог фона, пока он доказан.
    pub(super) fn background_db(&self) -> Option<f32> {
        self.guess().proven()
    }

    /// Решает, чей кадр, и приглушает чужой. true — свой голос (или решать пока не по чему).
    pub(super) fn process(&mut self, heard: Heard, frame: &mut [f32]) -> bool {
        if !self.enabled {
            self.fade(0.0, frame);
            return true;
        }
        if self.recent.len() == SYLLABLE {
            self.recent.pop_front();
        }
        self.recent.push_back(heard.db);
        if self.raw.len() == 4 {
            self.raw.pop_front();
        }
        self.raw.push_back(heard.raw_db);
        let syllable = self.recent.iter().copied().fold(-120.0, f32::max);
        // Голос слышен: шумодав его оставил, и это не провал внутри слова.
        let sounds = heard.db > (syllable - 25.0).max(-75.0) && heard.removed_db < 15.0 && heard.lsnr > -8.0;
        if sounds {
            self.learn(syllable);
        }
        self.tick += 1;
        if self.tick % 10 == 0 {
            self.split();
        }
        // Впереди видно `NS_DELAY_FRAMES` кадров: начало слова открывается до того, как прозвучит.
        let ahead = heard.ahead.iter().filter(|f| !f.impulsive).map(|f| f.db).fold(-120.0, f32::max);
        let near = self.recent.iter().rev().take(HOLD).copied().fold(ahead, f32::max);

        let now = self.recent.iter().rev().take(4).copied().fold(-120.0, f32::max);
        // До шумодава: рядом с громкой речью он сам глушит тихий голос, и там «тишина».
        let raw = self.raw.iter().copied().fold(-120.0, f32::max);
        // Приглушённый фон открывает только явно более громкий звук или тот, что держится: иначе
        // громкие слоги телевизора выскакивали бы по одному.
        let over = self.guess().cut_db.map_or(0, |cut| self.recent.iter().rev().take(HOLD).filter(|&&db| db >= cut).count());
        let mut background = self.is_background(near) || (self.gain_db < -6.0 && over < STAYS && self.is_background(near - SURE_DB));
        let shape = if sounds && self.guesses[0].cut_db.is_some() { self.spectrum.shape(frame) } else { None };
        let mut mistaken = false;
        for guess in &mut self.guesses {
            mistaken |= guess.hear(now, raw, near, shape.as_ref(), background);
        }
        if mistaken {
            // Это тот же человек, только тише: всё сначала.
            self.guesses.iter_mut().for_each(|g| *g = Guess::new());
            self.hist = [0.0; BINS];
            self.voice_db = None;
            background = false;
        }
        self.lasting = if sounds { self.lasting + 1 } else { self.lasting.saturating_sub(2) };
        if self.since_voice > APART_FRAMES && !heard.far {
            self.confirmed = false;
        }
        if self.voice_db.is_none_or(|v| near > v - BURST_UNDER_DB) || self.lasting >= CONFIRM || heard.far {
            self.confirmed = true;
        }
        self.since_voice = if sounds && !background && self.confirmed { 0 } else { self.since_voice.saturating_add(1) };

        let target = if background {
            self.background_frames += sounds as u64;
            FLOOR_DB * self.guess().sure()
        } else if !self.confirmed {
            self.burst_frames += sounds as u64;
            BURST_DB
        } else {
            0.0
        };
        self.fade(target, frame);
        !background
    }

    /// Ведёт громкость к `target` дБ: вниз — по `FALL_DB` за кадр, вверх — сразу.
    fn fade(&mut self, target: f32, frame: &mut [f32]) {
        let from = self.gain_db;
        self.gain_db = if target > from { target } else { (from - FALL_DB).max(target) };
        if from != 0.0 || self.gain_db != 0.0 {
            let (a, b) = (SpeechGate::db_to_lin(from), SpeechGate::db_to_lin(self.gain_db));
            // Открывается за четверть кадра, закрывается через весь кадр.
            let ramp = if b > a { frame.len() / 4 } else { frame.len() }.max(1) as f32;
            for (i, v) in frame.iter_mut().enumerate() {
                *v *= a + (b - a) * ((i as f32 + 1.0) / ramp).min(1.0);
            }
        }
    }

    fn learn(&mut self, syllable: f32) {
        let bin = (syllable + 100.0).clamp(0.0, (BINS - 1) as f32) as usize;
        self.hist[bin] += 1.0;
        let edge = self.guess().cut_db.map_or(0, |cut| (cut + 100.0).clamp(0.0, BINS as f32) as usize);
        let (low, high) = self.hist.split_at_mut(edge);
        for side in [low, high] {
            let mass: f32 = side.iter().sum();
            if mass > MASS_CAP {
                side.iter_mut().for_each(|v| *v *= MASS_CAP / mass);
            }
        }
    }

    /// Масса, среднее и разброс уровней в ячейках.
    fn hump(bins: &[f32], offset: usize) -> (f32, f32, f32) {
        let mass: f32 = bins.iter().sum();
        let at = |i: usize| (i + offset) as f32 - 99.5;
        let mean = bins.iter().enumerate().map(|(i, v)| v * at(i)).sum::<f32>() / mass.max(1e-6);
        let var = bins.iter().enumerate().map(|(i, v)| v * (at(i) - mean).powi(2)).sum::<f32>() / mass.max(1e-6);
        (mass, mean, var.sqrt())
    }

    /// Ищет в уровнях слогов два горба: свой голос и фон. Горбов бывает и три: у телевизора есть свои
    /// тихие места (концы фраз, отзвук), у человека — сказанное вполголоса. Какая из двух впадин
    /// отделяет чужого, по громкости не видно, поэтому обе — догадки, и доказывает себя каждая сама.
    fn split(&mut self) {
        let mut from = 0;
        for k in 0..2 {
            // Фон доказан — горбам достаточно остаться разными, пусть и ближе друг к другу.
            let proven = self.guesses[k].proven().is_some();
            let (apart_db, apart_sigma) = if proven { (STILL_APART_DB, STILL_APART_SIGMA) } else { (APART_DB, APART_SIGMA) };
            match self.valley(from, apart_db, apart_sigma) {
                Some((edge, low, high)) => {
                    self.guesses[k].cut_db = Some(self.cut(from, edge, high));
                    self.guesses[k].low_db = low;
                    from = edge;
                }
                // Доказанный порог остаётся, даже если горбы сейчас слились: снимет его только `Edges`.
                None if proven => {}
                None => {
                    self.guesses[k].cut_db = None;
                    if k == 0 {
                        self.guesses[1].cut_db = self.guesses[1].proven();
                        break;
                    }
                }
            }
        }
        let edge = self.background_db().or(self.guesses[0].cut_db).map_or(0, |cut| (cut + 100.0).clamp(0.0, BINS as f32) as usize);
        let own = Self::hump(&self.hist[edge..], edge);
        self.voice_db = (own.0 >= MASS_MIN).then_some(own.1);
    }

    /// Граница между двумя горбами в ячейках от `from` и выше и их средние уровни.
    fn valley(&self, from: usize, apart_db: f32, apart_sigma: f32) -> Option<(usize, f32, f32)> {
        let mut best: Option<(f32, usize, f32, f32)> = None;
        for edge in from + 1..BINS {
            let (low, high) = (Self::hump(&self.hist[from..edge], from), Self::hump(&self.hist[edge..], edge));
            if low.0 < MASS_MIN || high.0 < MASS_MIN || high.1 - low.1 < apart_db {
                continue;
            }
            let apart = (high.1 - low.1) / ((low.2 * low.2 + high.2 * high.2) / 2.0 + 0.5).sqrt();
            if best.is_none_or(|b| apart > b.0) {
                best = Some((apart, edge, low.1, high.1));
            }
        }
        best.filter(|b| b.0 > apart_sigma).map(|(_, edge, low, high)| (edge, low, high))
    }

    /// Порог: чуть выше громких слогов фона (ячейки `from..edge`), но не вплотную к своему голосу.
    fn cut(&self, from: usize, edge: usize, high: f32) -> f32 {
        let mut left = self.hist[from..edge].iter().sum::<f32>() * 0.05;
        let mut top = edge;
        while top > from && left >= 0.0 {
            top -= 1;
            left -= self.hist[top];
        }
        (top as f32 - 99.0 + OVER_BACKGROUND_DB).min(high - UNDER_VOICE_DB)
    }
}
