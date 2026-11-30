//! Регулятор нагрузки нативного издателя экрана: что делать, когда кодировщик отправителя
//! не успевает за кадрами (слабое железо, программный кодировщик, игра под показом).
//!
//! Проблема (kleywo, 2026-11-28): издатель включал слои только по аплинку, а на нехватку
//! процессора/GPU/кодировщика не реагировал вовсе — кадры просто выбрасывались (`busy`), у
//! человека лагал весь компьютер, у зрителей экран шёл 5–13 к/с. Здесь — правила; исполняют
//! их все оболочки через уже существующее событие `bitrates` (`fps` по слоям и 0 у слоя,
//! который выключен), поэтому на macOS/Android/Windows код оболочки не меняется: оболочка
//! только отдаёт замеры (`SfuPublisher::report_load`).
//!
//! Замер оболочки за окно (≈10 с): сколько кадров слой принял кодировщик (`submitted`) и
//! сколько тот не взял, потому что занят (`busy`). Доля занятости — прямой признак
//! голодания, не зависящий от содержимого экрана (неподвижный экран кадров не даёт вовсе, но
//! и `busy` тогда нет).
//!
//! Порядок деградации — тот же, что у сети (память `feedback-screen-degradation-order`):
//! **частота → слой выключается**, а перед ними — смена кодека, если он не H.264: аппаратный
//! HEVC/AV1 на слабой видеокарте тяжелее H.264, а у H.264 есть пол «всегда тянут все».
//! Разрешение слоя не меняется. Возврат — только после долгого покоя и с растущей паузой, чтобы
//! не раскачивать картинку: каждая смена слоя — ключевой кадр и фриз у зрителя.

/// Доля `busy` в окне, с которой слой считается голодающим.
const STARVED_RATIO: f64 = 0.25;
/// С такой долей слой не «подтягивают» по шагам, а выключают сразу (кодировщик почти не работает).
const SEVERE_RATIO: f64 = 0.6;
/// Меньше попыток за окно — судить не по чему (неподвижный экран).
const MIN_ATTEMPTS: u64 = 10;
/// Подряд голодающих окон до шага вниз, если голодание не тяжёлое.
const BAD_WINDOWS: u32 = 2;
/// Спокойных окон до первой попытки вернуть отданное (≈ минута при окне 10 с).
const GOOD_WINDOWS_BASE: u32 = 6;
const GOOD_WINDOWS_MAX: u32 = 48;
/// Если голодание вернулось в течение стольких окон после возврата — следующий возврат ждёт вдвое дольше.
const RELAPSE_WINDOWS: u32 = 3;
/// Ниже этого частоту слоя из-за нагрузки не опускаем — вместо этого слой выключается.
pub const MIN_LOAD_FPS: u32 = 15;
/// Лесенка частот (к/с), сверху вниз.
const FPS_LADDER: [u32; 9] = [240, 120, 90, 60, 45, 30, 24, 20, 15];

/// Замер одного слоя за окно.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct LayerLoad {
    pub submitted: u64,
    pub busy: u64,
}

impl LayerLoad {
    fn attempts(&self) -> u64 {
        self.submitted + self.busy
    }

    /// Доля кадров, которые кодировщик не взял; `None` — мало данных.
    pub fn busy_ratio(&self) -> Option<f64> {
        (self.attempts() >= MIN_ATTEMPTS).then(|| self.busy as f64 / self.attempts() as f64)
    }
}

/// Что изменилось после очередного окна.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Verdict {
    /// Изменились потолки частоты или число включённых слоёв — пересчитать раздачу слоёв.
    pub changed: bool,
    /// Кодек не H.264 и кодировщик не тянет: сменить кодек и перезапустить показ (один раз).
    pub demote_codec: bool,
}

#[derive(Debug, Clone)]
pub struct LoadGovernor {
    /// Желаемая частота слоёв (из страницы), потолок возврата.
    max_fps: Vec<u32>,
    fps_cap: Vec<u32>,
    /// Слои с индексом ≥ `limit` выключены регулятором (нижний слой не выключается никогда).
    limit: usize,
    /// Выше этого число слоёв не возвращается (программный кодировщик: тяжёлые слои не берём).
    ceiling: usize,
    /// Кодек издателя — H.264: менять нечего.
    h264: bool,
    demoted: bool,
    bad: u32,
    good: u32,
    good_needed: u32,
    /// Окон прошло после последнего возврата (для распознавания «раскачки»).
    since_raise: Option<u32>,
}

impl LoadGovernor {
    /// `max_fps` — желаемая частота каждого слоя снизу вверх.
    pub fn new(max_fps: &[u32], h264: bool) -> Self {
        let n = max_fps.len().max(1);
        Self {
            max_fps: max_fps.to_vec(),
            fps_cap: max_fps.to_vec(),
            limit: n,
            ceiling: n,
            h264,
            demoted: false,
            bad: 0,
            good: 0,
            good_needed: GOOD_WINDOWS_BASE,
            since_raise: None,
        }
    }

    /// Потолок частоты слоя по нагрузке (не выше желаемой).
    pub fn fps_cap(&self, layer: usize) -> u32 {
        self.fps_cap.get(layer).copied().unwrap_or(u32::MAX)
    }

    /// Сколько нижних слоёв разрешено кодировать.
    pub fn layer_limit(&self) -> usize {
        self.limit
    }

    /// Программный кодировщик: HEVC/AV1 тут не бывает, а H.264 Media Foundation в софте тянет
    /// 1080p30 одним слоем, не тремя. Сразу — 30 к/с и без слоёв тяжелее 1080p; дальше ведёт
    /// обычное голодание.
    pub fn software_encoder(&mut self, sizes: &[(u32, u32)]) {
        const MAX_PIXELS: u64 = 1920 * 1088;
        for (i, cap) in self.fps_cap.iter_mut().enumerate() {
            *cap = (*cap).min(30);
            self.max_fps[i] = self.max_fps[i].min(30);
        }
        let mut limit = self.limit;
        for (i, (w, h)) in sizes.iter().enumerate() {
            if i > 0 && (*w as u64) * (*h as u64) > MAX_PIXELS {
                limit = limit.min(i);
            }
        }
        self.limit = limit.max(1);
        self.ceiling = self.limit;
    }

    /// Следующая ступень вниз от `fps` по лесенке (не ниже `MIN_LOAD_FPS`); `None` — ниже некуда.
    fn step_down(fps: u32) -> Option<u32> {
        FPS_LADDER.iter().copied().find(|s| *s < fps && *s >= MIN_LOAD_FPS)
    }

    fn step_up(fps: u32, max: u32) -> Option<u32> {
        FPS_LADDER.iter().rev().copied().find(|s| *s > fps && *s <= max).or((fps < max).then_some(max))
    }

    /// Очередное окно замеров (слои снизу вверх; недостающие — как без нагрузки).
    pub fn observe(&mut self, loads: &[LayerLoad]) -> Verdict {
        let mut verdict = Verdict::default();
        if self.demoted {
            return verdict;
        }
        if let Some(w) = self.since_raise.as_mut() {
            *w += 1;
        }
        // Голодает самый верхний из включённых слоёв, у которого достаточно данных.
        let active = self.limit.min(loads.len());
        let worst = (0..active)
            .rev()
            .filter_map(|i| loads[i].busy_ratio().map(|r| (i, r)))
            .find(|(_, r)| *r >= STARVED_RATIO);
        match worst {
            Some((idx, ratio)) => {
                self.good = 0;
                // Вернулись проблемы вскоре после возврата — раскачка: возврат ждёт дольше.
                if self.since_raise.is_some_and(|w| w <= RELAPSE_WINDOWS) {
                    self.good_needed = (self.good_needed * 2).min(GOOD_WINDOWS_MAX);
                }
                self.since_raise = None;
                self.bad += 1;
                let severe = ratio >= SEVERE_RATIO;
                if !severe && self.bad < BAD_WINDOWS {
                    return verdict;
                }
                self.bad = 0;
                // 1) Кодек не H.264 — самый дешёвый по нагрузке выход: пол, который тянут все.
                if !self.h264 {
                    self.demoted = true;
                    verdict.demote_codec = true;
                    return verdict;
                }
                // 2) Частота слоя — по ступеням; тяжёлое голодание — слой сразу выключаем.
                if !severe {
                    if let Some(next) = Self::step_down(self.fps_cap[idx]) {
                        self.fps_cap[idx] = next;
                        verdict.changed = true;
                        return verdict;
                    }
                }
                // 3) Выключаем слой (кроме нижнего: без него зрителю не на что падать).
                if idx > 0 {
                    self.limit = idx;
                    verdict.changed = true;
                } else if let Some(next) = Self::step_down(self.fps_cap[0]) {
                    self.fps_cap[0] = next;
                    verdict.changed = true;
                }
            }
            None => {
                self.bad = 0;
                self.good += 1;
                if self.good >= self.good_needed {
                    self.good = 0;
                    // Возврат — по одному шагу: сначала слой, потом частота.
                    if self.limit < self.ceiling {
                        self.limit += 1;
                        verdict.changed = true;
                        self.since_raise = Some(0);
                    } else if let Some(i) = (0..self.fps_cap.len()).find(|&i| self.fps_cap[i] < self.max_fps[i]) {
                        if let Some(next) = Self::step_up(self.fps_cap[i], self.max_fps[i]) {
                            self.fps_cap[i] = next;
                            verdict.changed = true;
                            self.since_raise = Some(0);
                        }
                    } else {
                        // Нечего возвращать — ожидание сбрасывается к базовому.
                        self.good_needed = GOOD_WINDOWS_BASE;
                    }
                }
            }
        }
        verdict
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load(submitted: u64, busy: u64) -> LayerLoad {
        LayerLoad { submitted, busy }
    }
    const OK: LayerLoad = LayerLoad { submitted: 300, busy: 0 };

    fn gov() -> LoadGovernor {
        LoadGovernor::new(&[30, 60, 60], true)
    }

    #[test]
    fn idle_screen_never_triggers() {
        let mut g = gov();
        for _ in 0..20 {
            // Неподвижный экран: почти нет кадров, и они все взяты.
            assert_eq!(g.observe(&[load(2, 0), load(2, 0), load(2, 0)]), Verdict::default());
        }
        assert_eq!(g.layer_limit(), 3);
        assert_eq!(g.fps_cap(2), 60);
    }

    #[test]
    fn moderate_starvation_steps_fps_down_after_two_windows() {
        let mut g = gov();
        let bad = [OK, OK, load(200, 100)]; // 33 % на верхнем
        assert!(!g.observe(&bad).changed, "одно окно — ещё не повод");
        assert!(g.observe(&bad).changed);
        assert_eq!(g.fps_cap(2), 45);
        assert_eq!(g.layer_limit(), 3);
    }

    #[test]
    fn severe_starvation_drops_the_top_layer_at_once() {
        let mut g = gov();
        let v = g.observe(&[OK, OK, load(60, 240)]); // 80 % занят
        assert!(v.changed);
        assert_eq!(g.layer_limit(), 2);
    }

    #[test]
    fn fps_ladder_ends_in_shedding_and_never_below_the_floor() {
        let mut g = gov();
        let bad = [OK, OK, load(200, 100)];
        for _ in 0..40 {
            g.observe(&bad);
        }
        assert!(g.fps_cap(2) >= MIN_LOAD_FPS);
        // Верхний слой исчерпал ступени — выключен; средний теперь верхний из включённых и тоже
        // под нагрузкой, но нижний не выключается никогда.
        assert!(g.layer_limit() >= 1);
        let mut g = gov();
        for _ in 0..80 {
            g.observe(&[load(200, 100), load(200, 100), load(200, 100)]);
        }
        assert_eq!(g.layer_limit(), 1, "нижний слой остаётся");
        assert!(g.fps_cap(0) >= MIN_LOAD_FPS);
    }

    #[test]
    fn non_h264_codec_is_demoted_before_anything_else() {
        let mut g = LoadGovernor::new(&[30, 60, 60], false);
        let bad = [OK, OK, load(200, 100)];
        g.observe(&bad);
        let v = g.observe(&bad);
        assert!(v.demote_codec);
        assert!(!v.changed);
        assert_eq!(g.layer_limit(), 3, "слои не трогаем — перезапуск и так всё пересоздаст");
        assert_eq!(g.observe(&bad), Verdict::default(), "дальше молчим");
    }

    #[test]
    fn recovery_comes_back_one_step_after_a_long_calm_and_backs_off_on_relapse() {
        let mut g = gov();
        g.observe(&[OK, OK, load(60, 240)]);
        assert_eq!(g.layer_limit(), 2);
        let mut returned_at = None;
        for i in 1..=GOOD_WINDOWS_BASE {
            if g.observe(&[OK, OK, OK]).changed {
                returned_at = Some(i);
            }
        }
        assert_eq!(returned_at, Some(GOOD_WINDOWS_BASE), "ровно после минуты покоя");
        assert_eq!(g.layer_limit(), 3);
        // Сразу после возврата снова голод — следующий возврат ждёт вдвое дольше.
        g.observe(&[OK, OK, load(60, 240)]);
        assert_eq!(g.layer_limit(), 2);
        let mut windows = 0;
        while g.layer_limit() < 3 {
            g.observe(&[OK, OK, OK]);
            windows += 1;
            assert!(windows < 100);
        }
        assert_eq!(windows, GOOD_WINDOWS_BASE * 2);
    }

    #[test]
    fn software_encoder_caps_fps_and_sheds_oversized_layers() {
        let mut g = LoadGovernor::new(&[30, 60, 60], true);
        g.software_encoder(&[(480, 270), (960, 540), (3840, 2160)]);
        assert_eq!(g.layer_limit(), 2, "4K слой в софте не кодируем");
        assert_eq!(g.fps_cap(1), 30);
        // Возврат не поднимает выше потолка софта: ни частоту, ни отключённый слой.
        for _ in 0..200 {
            g.observe(&[OK, OK, OK]);
        }
        assert!(g.fps_cap(1) <= 30);
        assert_eq!(g.layer_limit(), 2);
    }
}
