//! Мягкий хвост: там, где шумодав (или эхоподавитель) обрывает голос в ноль, звук не
//! проваливается, а плавно затухает.
//!
//! DFN3 решает по кадрам: конец слова тонет в шуме комнаты — и следующий кадр уже цифровая
//! тишина. На стенде выход падал на 18+ дБ за 20 мс там, где сам голос стихал плавно, — до 70 раз
//! в минуту («при обрезке шумодавом зануляет резко», 2026-12-23). Замедлить усиление нечем:
//! обнулённый кадр не ослаблен, в нём ничего нет.
//!
//! Хвост поэтому делается из УЖЕ ОЧИЩЕННОГО голоса: он всё время проходит через маленькую сеть
//! задержек (как отзвук комнаты), и когда выход падает быстрее `FALL_DB`, к нему добавляется ровно
//! столько отзвука, чтобы уровень шёл вниз с этой скоростью. Сырой микрофон не подмешивается
//! никогда — с ним возвращались шорохи и жужжание (0.2b128, см. шапку `audio_processing`).
//!
//! * Пока голос звучит, добавки нет: отсчёты проходят без изменений.
//! * Заводит хвост только голос (`voice`): щелчок, просочившийся через шумодав, не удлиняется.
//! * Если голос и на входе оборвался сам (тихая комната, близкий микрофон), обрыва нет —
//!   хвост не громче самого микрофона.

use super::{Levels, FRAME};

/// Скорость затухания хвоста, дБ за кадр: −40 дБ за 130 мс, как в небольшой комнате. Медленнее —
/// паузы между словами заплывают, быстрее — снова слышен обрыв.
const FALL_DB: f32 = 3.0;
/// Провал мельче этого — обычная неровность голоса, его не трогаем.
const DIP_DB: f32 = 4.0;
/// Ниже этого уровня хвоста уже нет. До усиления: у тихого микрофона (−42 дБFS) выравнивание поднимет
/// его ещё на 25 дБ, и порог −80 обрывал хвост на слышимом уровне.
const SILENT_DB: f32 = -100.0;
/// Шаг оценки уровня: четверть кадра, окно — кадр (период низкого голоса).
const HOP: usize = FRAME / 4;
/// Задержки сети, отсчёты: взаимно простые, 5–17 мс — без слышимой высоты тона.
const LINES: [usize; 4] = [241, 389, 587, 809];
/// Предел усиления отзвука.
const MAX_GAIN: f32 = 4.0;

fn level_db(power: f64) -> f32 {
    10.0 * power.max(1e-12).log10() as f32
}

pub(super) struct SoftTail {
    lines: [Vec<f32>; 4],
    pos: [usize; 4],
    damp: [f32; 4],
    /// Мощность последних четырёх шагов выхода шумодава.
    recent: [f64; 4],
    /// Уровень, который звук вправе иметь, стихая, дБFS.
    env_db: f32,
    gain: f32,
    /// Кадров с хвостом с начала потока.
    pub(super) filled: u64,
}

impl SoftTail {
    pub(super) fn new() -> Self {
        Self {
            lines: LINES.map(|n| vec![0.0; n]),
            pos: [0; 4],
            damp: [0.0; 4],
            recent: [0.0; 4],
            env_db: -120.0,
            gain: 0.0,
            filled: 0,
        }
    }

    /// `voice` — в кадре голос; `mic_db` — уровень микрофона на этом же кадре до всей обработки.
    pub(super) fn process(&mut self, voice: bool, mic_db: f32, frame: &mut [f32]) {
        let mut tail = [0.0f32; HOP];
        let mut filled = false;
        for hop in frame.chunks_exact_mut(HOP) {
            // Сеть задержек с потерями: отзвук спадает медленнее `FALL_DB`, точную скорость
            // задаёт усиление ниже.
            for (x, t) in hop.iter().zip(tail.iter_mut()) {
                let mut out = [0.0f32; 4];
                for (k, o) in out.iter_mut().enumerate() {
                    self.damp[k] += 0.6 * (self.lines[k][self.pos[k]] - self.damp[k]);
                    *o = self.damp[k];
                }
                let half = 0.5 * out.iter().sum::<f32>();
                for (k, o) in out.iter().enumerate() {
                    // Матрица Хаусхолдера: энергия расходится по всем линиям.
                    let v = x + 0.86 * (o - half);
                    // В полной тишине сеть затухает не до нуля, а до наименьшего денормального числа и
                    // остаётся там навсегда (0.86 × 1e-45 округляется обратно); на x86 каждая операция с
                    // такими числами в десятки раз дороже.
                    self.lines[k][self.pos[k]] = if v.abs() < 1e-20 { 0.0 } else { v };
                    self.pos[k] = (self.pos[k] + 1) % LINES[k];
                }
                *t = out[0] - out[1] + out[2] - out[3];
            }
            self.recent.rotate_left(1);
            self.recent[3] = Levels::power(hop);
            let now_db = level_db(self.recent.iter().sum::<f64>() / 4.0);
            // Поднимает огибающую только голос, но держит её любой звук: речь уже не распознана, а
            // отзвук слова ещё идёт — обрыв случится позже, и хвост должен начаться с его уровня.
            self.env_db = (self.env_db - FALL_DB / 4.0).max(if voice { now_db } else { now_db.min(self.env_db) });
            // Не громче микрофона — и насовсем: если ограничивать только текущий шаг, хвост рос бы
            // вместе с шорохами комнаты, а он обязан лишь спадать.
            self.env_db = self.env_db.min(mic_db + DIP_DB);
            let want_db = self.env_db - DIP_DB;
            let to = if want_db > now_db && want_db > SILENT_DB {
                let missing = 10f64.powf(want_db as f64 / 10.0) - 10f64.powf(now_db as f64 / 10.0);
                filled = true;
                ((missing / Levels::power(&tail).max(1e-14)).sqrt() as f32).min(MAX_GAIN)
            } else {
                0.0
            };
            let from = self.gain;
            self.gain = to;
            if from > 0.0 || to > 0.0 {
                for (i, (v, t)) in hop.iter_mut().zip(&tail).enumerate() {
                    *v += t * (from + (to - from) * (i as f32 + 1.0) / HOP as f32);
                }
            }
        }
        self.filled += filled as u64;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_silence_empties_the_network() {
        let mut tail = SoftTail::new();
        let mut seed = 1u32;
        for _ in 0..200 {
            let mut frame: Vec<f32> = (0..FRAME)
                .map(|_| {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    (seed >> 8) as f32 / 16_777_216.0 * 0.2 - 0.1
                })
                .collect();
            tail.process(true, -20.0, &mut frame);
        }
        for _ in 0..1500 {
            tail.process(false, -90.0, &mut [0.0; FRAME]);
        }
        let stuck = tail.lines.iter().flatten().chain(&tail.damp).filter(|v| **v != 0.0).count();
        assert_eq!(stuck, 0, "после 15 с тишины в сети остались числа");
    }
}
