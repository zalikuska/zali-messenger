//! Сторож остатка эха: стоит сразу после AEC3, до шумодава и усиления.
//!
//! AEC3 оставляет от громкого эха тихие обрывки (−45…−60 дБFS на полсекунды: начало фразы
//! собеседника, смена громкости, хвост комнаты). Сами по себе они почти не слышны, но дальше
//! по тракту это — голос: шумодав его бережёт, затвор открывается, а нормализация поднимает
//! тихое на 30 дБ и больше, и собеседник слышал обрывок себя почти в полную громкость.
//! Стенд 2026-12-22, говорит только собеседник, эхо громкое: сам AEC3 давил его на 30–50 дБ,
//! а на выходе тракта в худшие полсекунды оставалось 0…10 дБ ослабления.
//!
//! Признак остатка — AEC3 убрал из кадра почти всё: ближнюю речь он пропускает, теряя
//! несколько дБ, а эхо режет на 20 и больше. Исключение — хвост комнаты после громкого слова:
//! он длиннее фильтра, и AEC3 пропускает его почти целиком. Поэтому звук, который после эха
//! спадает не медленнее гулкой комнаты (`TAIL_DB`), речью не считается. И наоборот: в начале
//! слова собеседника AEC3 изредка принимает его за ближнюю речь и отпускает на 50–100 мс —
//! поэтому, пока микрофон не громче, чем бывает от одного эха (`Expected`), ближняя речь
//! должна подтвердиться `EXPLAINED_RUN` кадрами, а не двумя. Ближняя речь держит сторожа открытым ещё
//! `NEAR_HOLD` кадров — тихие слоги под громким эхом не пропадают.

use super::{Levels, FRAME};

/// AEC3 убрал из кадра не меньше стольких дБ — в кадре было только эхо.
const ECHO_DB: f32 = 15.0;
/// Убрал меньше стольких — в кадре ближняя речь.
const NEAR_DB: f32 = 11.0;
/// Столько кадров после ближней речи сторож не вмешивается (0.5 с — пауза между слогами).
const NEAR_HOLD: u32 = 50;
/// Речь — громче шума комнаты хотя бы на столько.
const OVER_NOISE_DB: f32 = 8.0;
/// Остаток опускается до этого уровня: ниже него шумодав и затвор речи не находят.
const RESIDUAL_DB: f32 = -70.0;
/// Кадров подряд, чтобы признать ближнюю речь: обычно и когда звук объясняется эхом.
const NEAR_RUN: u32 = 2;
const EXPLAINED_RUN: u32 = 8;
/// Запас над ожидаемым уровнем эха, дБ: отражения складываются по-разному.
const EXPLAINED_DB: f32 = 4.0;
/// Дальше эхо по меткам не приходит (`EchoProbe`), кадров.
const LAG_FRAMES: usize = 27;
/// Затухание хвоста комнаты, дБ за кадр: RT60 = 0.5 с.
const TAIL_DB: f32 = 1.2;
/// Подъём оценки шума комнаты, дБ за кадр (1 дБ/с).
const NOISE_RISE_DB: f32 = 0.01;

/// Сколько эха ждать в микрофоне: уровень вывода на задержке эха и усиление пути.
struct Expected {
    /// Уровни последних кадров опорного, дБFS, новейший последний.
    render: [f32; LAG_FRAMES],
    /// Микрофон относительно вывода, дБ; None — эха ещё не видели.
    path_db: Option<f32>,
}

impl Expected {
    /// Уровень вывода, от которого сейчас слышно эхо: громчайший из кадров вокруг задержки.
    fn render_db(&self, lag_ms: f64) -> f32 {
        let back = (lag_ms.max(0.0) / 10.0) as usize;
        let at = LAG_FRAMES - 1 - back.min(LAG_FRAMES - 3);
        self.render[at - 2..=at].iter().copied().fold(-120.0, f32::max)
    }
}

pub(super) struct EchoGuard {
    expected: Expected,
    near_hold: u32,
    near_run: u32,
    noise_db: f32,
    /// Уровень, ниже которого звук ещё может быть хвостом последнего эха.
    tail_db: f32,
    gain: f32,
    /// Кадров остатка с начала потока.
    pub(super) caught: u64,
}

impl EchoGuard {
    pub(super) fn new() -> Self {
        Self {
            expected: Expected { render: [-120.0; LAG_FRAMES], path_db: None },
            near_hold: 0,
            near_run: 0,
            noise_db: 0.0,
            tail_db: -120.0,
            gain: 1.0,
            caught: 0,
        }
    }

    /// Кадр опорного сигнала (мощность) под следующий кадр микрофона.
    pub(super) fn render(&mut self, power: f64) {
        self.expected.render.copy_within(1.., 0);
        self.expected.render[LAG_FRAMES - 1] = 10.0 * power.max(1e-12).log10() as f32;
    }

    /// `lag_ms` — задержка эха, если известна. `mic` — кадр микрофона до AEC3, выровненный с его выходом `out`; `far` — собеседника
    /// слышно. true — в кадре только остаток эха.
    pub(super) fn process(&mut self, mic: &[f32], out: &mut [f32], far: bool, lag_ms: Option<f64>) -> bool {
        let mic_db = 10.0 * Levels::power(mic).max(1e-12).log10() as f32;
        let out_db = 10.0 * Levels::power(out).max(1e-12).log10() as f32;
        self.noise_db = (self.noise_db + NOISE_RISE_DB).min(mic_db);
        let removed = mic_db - out_db;
        let render_db = lag_ms.map(|lag| self.expected.render_db(lag));
        self.tail_db -= TAIL_DB;
        if far && removed > ECHO_DB {
            self.tail_db = self.tail_db.max(mic_db);
            if let Some(render) = render_db.filter(|&r| r > -45.0) {
                let path = self.expected.path_db.get_or_insert(mic_db - render);
                *path += 0.05 * (mic_db - render - *path);
            }
        }
        let tail = mic_db < self.tail_db;
        let explained = match (render_db, self.expected.path_db) {
            (Some(render), Some(path)) => mic_db < render + path + EXPLAINED_DB,
            _ => false,
        };
        let near = removed < NEAR_DB && !tail && out_db > self.noise_db + OVER_NOISE_DB;
        self.near_run = if near { self.near_run + 1 } else { 0 };
        if self.near_run >= if explained { EXPLAINED_RUN } else { NEAR_RUN } {
            self.near_hold = NEAR_HOLD;
        } else {
            self.near_hold = self.near_hold.saturating_sub(1);
        }
        let echo = far && self.near_hold == 0 && (removed > ECHO_DB || tail || explained);
        let target = if echo { 10f32.powf((RESIDUAL_DB - out_db).min(0.0) / 20.0) } else { 1.0 };
        let from = self.gain;
        self.gain = target;
        self.caught += echo as u64;
        if from < 1.0 || target < 1.0 {
            for (i, v) in out.iter_mut().enumerate() {
                *v *= from + (target - from) * (i as f32 + 1.0) / FRAME as f32;
            }
        }
        echo
    }
}
