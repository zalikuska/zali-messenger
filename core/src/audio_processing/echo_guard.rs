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
//! должна подтвердиться `EXPLAINED_RUN` кадрами, а не двумя.
//!
//! «Убрано почти всё» НЕ значит «речи нет»: если эхо на 20 дБ громче речи (игра из колонок
//! ноутбука), AEC3 честно вычитает 20 дБ, а речь остаётся целой. 0.2b128 этого не учитывала и
//! глушила её в ноль: при эхе игры вровень с голосом пропадало 63 % кадров речи против 43 % без
//! сторожа, а у порога он щёлкал 100–130 раз в минуту — жалоба «жужжание и микрообрывы»
//! (2026-12-23). Поэтому сторож работает, только пока человек МОЛЧИТ: стоило ему заговорить —
//! микрофон громче, чем бывает от эха, или после вычитания осталась громкость его речи, — и
//! сторож отходит на `UNDER_ECHO_HOLD`. Вниз усиление идёт не быстрее `FALL_DB` за кадр:
//! одиночная ошибка признака — не дыра.
//!
//! Всё это — пока путь эха не выучен. Дальше решает `EchoFilter`: он знает, сколько вычел и
//! сколько обычно остаётся, и речь — это то, что громче ожидаемого остатка (`over_db`).
//! Доводы копятся по кадрам (`EVIDENCE_*`), одного мало: на стыках слов остаток скачет. Уровни
//! под громкой музыкой не разделяли ничего: старые правила теряли 36 % кадров речи, эти — 17 %.

use super::{echo_filter::EchoFilter, Levels, FRAME};

/// AEC3 убрал из кадра не меньше стольких дБ — в кадре было только эхо.
const ECHO_DB: f32 = 15.0;
/// Убрал меньше стольких — в кадре ближняя речь.
const NEAR_DB: f32 = 11.0;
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
/// Не тише обычной речи больше чем на столько, хотя AEC3 много убрал, — это говорит сам человек
/// поверх эха: остаток таким громким подолгу не бывает.
const VOICE_LIKE_DB: f32 = 12.0;
/// Столько таких кадров (в паузах счёт убывает на `VOICE_FADE`) — человек говорит.
const VOICE_RUN: f32 = 5.0;
const VOICE_FADE: f32 = 0.2;
/// После голоса ПОД эхом человек считается говорящим ещё 3 с: следующее слово под тем же эхом
/// другим признаком не подтвердить. После обычной речи, пока колонки молчат, — 0.5 с (пауза между слогами), иначе
/// обрывок эха, принятый за речь, открывал бы дорогу следующим.
const UNDER_ECHO_HOLD: u32 = 300;
const NEAR_HOLD: u32 = 50;
/// Фильтр хоть раз вычел столько — его оценке остатка можно верить, дБ.
const LEARNED_DB: f64 = 6.0;
/// Кадр громче ожидаемого остатка на столько — довод за речь, тише — против, дБ.
const EVIDENCE_OVER_DB: f32 = 5.0;
/// Сколько один кадр может добавить и отнять, предел суммы и сколько нужно, чтобы поверить.
const EVIDENCE_UP: f32 = 4.0;
const EVIDENCE_DOWN: f32 = 2.0;
const EVIDENCE_IDLE: f32 = 1.0;
/// AEC3 счёл эхом почти всё, и микрофон не громче, чем от него бывает: фильтр мог сбиться на
/// новом звуке, и довод весит меньше. Стенд: худшие полсекунды эха 24 → 29 дБ, речь та же.
const DOUBT_REMOVED_DB: f32 = 25.0;
const EVIDENCE_DOUBTED: f32 = 1.0;
const EVIDENCE_MAX: f32 = 30.0;
const EVIDENCE_NEEDED: f32 = 25.0;
/// После речи поверх эха верить ещё столько кадров; после речи в тишине — столько: дальше
/// первое же слово собеседника проходило бы целиком.
const EVIDENCE_HOLD: u32 = 100;
const QUIET_HOLD: u32 = 15;
/// Обычная речь, пока человек ещё не говорил, и пределы её оценки, дБFS.
const VOICE_START_DB: f32 = -30.0;
const VOICE_MIN_DB: f32 = -45.0;
const VOICE_MAX_DB: f32 = -15.0;
/// Вывод тише этого эха в микрофоне не даёт, дБFS.
const RENDER_AUDIBLE_DB: f32 = -45.0;
/// Самый быстрый спуск усиления, дБ за кадр. Вверх — сразу: начало слова ждать не может.
const FALL_DB: f32 = 12.0;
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
    near_run: u32,
    /// Доводы за то, что поверх эха говорит человек.
    evidence: f32,
    voice_run: f32,
    /// Сколько ещё кадров считать, что человек говорит.
    talking: u32,
    noise_db: f32,
    /// Уровень, ниже которого звук ещё может быть хвостом последнего эха.
    tail_db: f32,
    /// Уровень громких слогов ближней речи после AEC3.
    voice_db: f32,
    gain_db: f32,
    /// Кадров остатка с начала потока.
    pub(super) caught: u64,
}

impl EchoGuard {
    pub(super) fn new() -> Self {
        Self {
            expected: Expected { render: [-120.0; LAG_FRAMES], path_db: None },
            near_run: 0,
            evidence: 0.0,
            voice_run: 0.0,
            talking: 0,
            noise_db: 0.0,
            tail_db: -120.0,
            voice_db: VOICE_START_DB,
            gain_db: 0.0,
            caught: 0,
        }
    }

    /// Кадр опорного сигнала (мощность) под следующий кадр микрофона.
    pub(super) fn render(&mut self, power: f64) {
        self.expected.render.copy_within(1.., 0);
        self.expected.render[LAG_FRAMES - 1] = 10.0 * power.max(1e-12).log10() as f32;
    }

    /// `lag_ms` — задержка эха, если известна. `mic` — кадр микрофона до AEC3, выровненный с его выходом `out`; `far` — собеседника
    /// слышно; `filter` — вычитание, через которое кадр уже прошёл. true — в кадре только остаток эха.
    pub(super) fn process(&mut self, mic: &[f32], out: &mut [f32], far: bool, lag_ms: Option<f64>, filter: &EchoFilter) -> bool {
        let mic_db = 10.0 * Levels::power(mic).max(1e-12).log10() as f32;
        let out_db = 10.0 * Levels::power(out).max(1e-12).log10() as f32;
        self.noise_db = (self.noise_db + NOISE_RISE_DB).min(mic_db);
        let removed = mic_db - out_db;
        let render_db = lag_ms.map(|lag| self.expected.render_db(lag));
        self.tail_db -= TAIL_DB;
        if far && removed > ECHO_DB {
            self.tail_db = self.tail_db.max(mic_db);
            if let Some(render) = render_db.filter(|&r| r > RENDER_AUDIBLE_DB) {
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
        if near && (!far || !explained) {
            // К громким слогам — быстро, вниз — за секунды: паузы и концы слов уровня не роняют.
            let speed = if out_db > self.voice_db { 0.1 } else { 0.003 };
            self.voice_db = (self.voice_db + speed * (out_db - self.voice_db)).clamp(VOICE_MIN_DB, VOICE_MAX_DB);
        }
        self.near_run = if near { self.near_run + 1 } else { 0 };
        // Голос под вычтенным эхом: громкость речи после AEC3 — не остаток.
        let voice = out_db > self.voice_db - VOICE_LIKE_DB && removed > NEAR_DB && !tail;
        self.voice_run = if voice { self.voice_run + 1.0 } else { (self.voice_run - VOICE_FADE).max(0.0) };
        let sure = self.near_run >= if explained { EXPLAINED_RUN } else { NEAR_RUN };
        // Громче, чем бывает от одного эха, — точно не оно. Считается только ПОД звуком из колонок: в
        // тишине эта же проверка верна для любой фразы, сторож отходил на 3 с после каждой, и начало
        // ответа собеседника возвращалось ему эхом (0.2b129, «огромное эхо», 2026-12-23).
        let under_echo = render_db.is_some_and(|r| r > RENDER_AUDIBLE_DB);
        let louder = sure && !explained && under_echo && self.expected.path_db.is_some();
        let hold = if louder || self.voice_run >= VOICE_RUN {
            UNDER_ECHO_HOLD
        } else if sure {
            NEAR_HOLD
        } else {
            0
        };
        self.evidence += match filter.over_db {
            Some(over) => {
                let doubted = explained && removed > DOUBT_REMOVED_DB;
                (over - EVIDENCE_OVER_DB).clamp(-EVIDENCE_DOWN, if doubted { EVIDENCE_DOUBTED } else { EVIDENCE_UP })
            }
            None => -EVIDENCE_IDLE,
        };
        self.evidence = self.evidence.clamp(0.0, EVIDENCE_MAX);
        let learned = filter.learned_db() > LEARNED_DB;
        let hold = match filter.over_db {
            _ if !learned => hold,
            Some(_) if self.evidence > EVIDENCE_NEEDED => EVIDENCE_HOLD,
            Some(_) => 0,
            None => hold.min(QUIET_HOLD),
        };
        self.talking = self.talking.saturating_sub(1).max(hold);
        let known = learned && filter.over_db.is_some();
        let echo = far && self.talking == 0 && (known || removed > ECHO_DB || tail || explained);
        let from = self.gain_db;
        self.gain_db = if echo { (RESIDUAL_DB - out_db).min(0.0).max(from - FALL_DB) } else { 0.0 };
        self.caught += echo as u64;
        if from < 0.0 || self.gain_db < 0.0 {
            let (from, to) = (10f32.powf(from / 20.0), 10f32.powf(self.gain_db / 20.0));
            for (i, v) in out.iter_mut().enumerate() {
                *v *= from + (to - from) * (i as f32 + 1.0) / FRAME as f32;
            }
        }
        echo
    }
}
