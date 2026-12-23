//! Качество обработки голоса нативного захвата (src/audio_processing.rs).
//!
//!     cd core && cargo test --features apm --test apm_quality
//!
//! Речь — две записи `say` (Milena/ru — дальняя сторона, Fred/en — ближняя),
//! 24 кГц PCM16 в tests/fixtures, поднимаются до 48 кГц. Эхо-тракты синтетические:
//! прямой путь с задержкой + затухающие отражения (RT60), скачок задержки,
//! нелинейный динамик. Пороги — по стенду 2026-11-12 против C++ AEC3 из WebRTC
//! (того же, что в Chromium) с запасом: регресс порта или конвейера ловится, шум
//! измерений — нет.
#![cfg(feature = "apm")]

use zali_messenger_core::audio_processing::{RenderIdle, VoiceProcessingConfig, VoiceProcessor, VoiceProcessingStats, VoiceTuning, FRAME, NS_DELAY_FRAMES, SAMPLE_RATE};

const SR: usize = SAMPLE_RATE as usize;

// ── фикстуры ────────────────────────────────────────────────────────────────

fn read_wav_pcm16(path: &str) -> (Vec<f32>, u32) {
    let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("{path}: {e}"));
    assert_eq!(&bytes[0..4], b"RIFF");
    let mut i = 12;
    let (mut rate, mut data) = (0u32, Vec::new());
    while i + 8 <= bytes.len() {
        let id = &bytes[i..i + 4];
        let len = u32::from_le_bytes(bytes[i + 4..i + 8].try_into().unwrap()) as usize;
        let body = &bytes[i + 8..(i + 8 + len).min(bytes.len())];
        if id == b"fmt " {
            assert_eq!(u16::from_le_bytes([body[0], body[1]]), 1, "PCM");
            assert_eq!(u16::from_le_bytes([body[2], body[3]]), 1, "mono");
            assert_eq!(u16::from_le_bytes([body[14], body[15]]), 16, "16-bit");
            rate = u32::from_le_bytes(body[4..8].try_into().unwrap());
        } else if id == b"data" {
            data = body.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0).collect();
        }
        i += 8 + len + (len & 1);
    }
    (data, rate)
}

/// 24 → 48 кГц: вставка нулей + НЧ-фильтр (окно Блэкмана, 63 отвода, срез 11 кГц).
fn upsample2(x: &[f32]) -> Vec<f32> {
    let taps = 63usize;
    let fc = 11_000.0 / SR as f64;
    let h: Vec<f64> = (0..taps)
        .map(|n| {
            let m = n as f64 - (taps - 1) as f64 / 2.0;
            let sinc = if m == 0.0 { 2.0 * fc } else { (2.0 * std::f64::consts::PI * fc * m).sin() / (std::f64::consts::PI * m) };
            let w = 0.42 - 0.5 * (2.0 * std::f64::consts::PI * n as f64 / (taps - 1) as f64).cos()
                + 0.08 * (4.0 * std::f64::consts::PI * n as f64 / (taps - 1) as f64).cos();
            2.0 * sinc * w
        })
        .collect();
    let mut z = vec![0.0f64; x.len() * 2];
    for (k, &v) in x.iter().enumerate() {
        z[2 * k] = v as f64;
    }
    (0..z.len())
        .map(|i| {
            let mut acc = 0.0;
            for (t, &c) in h.iter().enumerate() {
                if i >= t {
                    acc += c * z[i - t];
                }
            }
            acc as f32
        })
        .collect()
}

struct Fixtures {
    far: Vec<f32>,
    near: Vec<f32>,
    floor: Vec<f32>,
    len: usize,
}

fn fixtures() -> &'static Fixtures {
    static F: std::sync::OnceLock<Fixtures> = std::sync::OnceLock::new();
    F.get_or_init(|| {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");
        let (far, r1) = read_wav_pcm16(&format!("{dir}/apm_far.wav"));
        let (near, r2) = read_wav_pcm16(&format!("{dir}/apm_near.wav"));
        assert_eq!((r1, r2), (24_000, 24_000));
        let (far, near) = (upsample2(&far), upsample2(&near));
        let len = far.len().min(near.len()) / FRAME * FRAME;
        let mut rng = Rng(7);
        let floor = (0..len).map(|_| rng.next() * 0.0005).collect();
        Fixtures { far: far[..len].to_vec(), near: near[..len].to_vec(), floor, len }
    })
}

// ── сигналы и метрики ───────────────────────────────────────────────────────

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        ((self.0 >> 40) as f32 / (1u64 << 24) as f32) * 2.0 - 1.0
    }
}

/// Разреженная импульсная характеристика комнаты: прямой путь + 60 затухающих отражений.
fn room_ir(delay_ms: f32, gain: f32, rt60: f32, seed: u64) -> Vec<(usize, f32)> {
    let mut r = Rng(seed);
    let d0 = (delay_ms / 1000.0 * SR as f32) as usize;
    let mut taps = vec![(d0, gain)];
    for k in 0..60 {
        let t = 0.002 + (k as f32 / 60.0) * rt60;
        taps.push((d0 + (t * SR as f32) as usize, gain * 0.45 * (-6.9 * t / rt60).exp() * r.next()));
    }
    taps
}

fn convolve(x: &[f32], taps: &[(usize, f32)]) -> Vec<f32> {
    let mut y = vec![0.0f32; x.len()];
    for &(d, a) in taps {
        for i in d..x.len() {
            y[i] += a * x[i - d];
        }
    }
    y
}

fn gate(x: &[f32], segs: &[(f32, f32)]) -> Vec<f32> {
    x.iter()
        .enumerate()
        .map(|(i, &v)| {
            let t = i as f32 / SR as f32;
            if segs.iter().any(|&(a, b)| t >= a && t < b) { v } else { 0.0 }
        })
        .collect()
}

fn energy(x: &[f32]) -> f64 {
    x.iter().map(|&v| v as f64 * v as f64).sum()
}
fn db(a: f64, b: f64) -> f64 {
    10.0 * ((a + 1e-20) / (b + 1e-20)).log10()
}
fn scale_to(x: &mut [f32], target_energy: f64) {
    let g = (target_energy / energy(x)).sqrt() as f32;
    x.iter_mut().for_each(|v| *v *= g);
}

/// Прогон через обработчик кадрами по 10 мс (опорный сигнал перед захватом, как в жизни).
fn run(config: VoiceProcessingConfig, far: &[f32], mic: &[f32]) -> Vec<f32> {
    run_chunked(config, far, mic, &[FRAME])
}

fn run_chunked(config: VoiceProcessingConfig, far: &[f32], mic: &[f32], chunks: &[usize]) -> Vec<f32> {
    let mut p = VoiceProcessor::new(config);
    let mut out = Vec::with_capacity(mic.len());
    let (mut i, mut k) = (0usize, 0usize);
    while i < mic.len() {
        let n = chunks[k % chunks.len()].min(mic.len() - i);
        p.push_render(&far[i..i + n], 1);
        p.process_capture(&mic[i..i + n], &mut out);
        i += n;
        k += 1;
    }
    out.resize(mic.len(), 0.0);
    out
}

/// ERLE по окнам 0.5 с, где эхо есть: (медиана, минимум).
fn erle(mic: &[f32], out: &[f32], echo: &[f32], from_s: f32) -> (f64, f64) {
    let w = SR / 2;
    let mut v = vec![];
    let mut i = (from_s * SR as f32) as usize;
    while i + w <= out.len() {
        if energy(&echo[i..i + w]) / (w as f64) > 1e-5 {
            v.push(db(energy(&mic[i..i + w]), energy(&out[i..i + w])));
        }
        i += w;
    }
    assert!(!v.is_empty());
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    (v[v.len() / 2], v[0])
}

fn bandpass(x: &[f32], f0: f32, q: f32) -> Vec<f32> {
    let w0 = 2.0 * std::f32::consts::PI * f0 / SR as f32;
    let alpha = w0.sin() / (2.0 * q);
    let (b0, b2, a0, a1, a2) = (alpha, -alpha, 1.0 + alpha, -2.0 * w0.cos(), 1.0 - alpha);
    let (mut x1, mut x2, mut y1, mut y2) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    x.iter()
        .map(|&v| {
            let y = (b0 * v + b2 * x2 - a1 * y1 - a2 * y2) / a0;
            x2 = x1;
            x1 = v;
            y2 = y1;
            y1 = y;
            y
        })
        .collect()
}
fn frame_db(x: &[f32]) -> Vec<f64> {
    x.chunks(FRAME).map(|c| (energy(c) / FRAME as f64 + 1e-12).log10() * 10.0).collect()
}
fn pearson(a: &[f64], b: &[f64]) -> f64 {
    let n = a.len() as f64;
    let (ma, mb) = (a.iter().sum::<f64>() / n, b.iter().sum::<f64>() / n);
    let (mut xy, mut xx, mut yy) = (0.0, 0.0, 0.0);
    for i in 0..a.len() {
        let (p, q) = (a[i] - ma, b[i] - mb);
        xy += p * q;
        xx += p * p;
        yy += q * q;
    }
    xy / (xx.sqrt() * yy.sqrt() + 1e-20)
}

/// Сходство речи (упрощённый STOI): корреляция огибающих 10-мс кадров в пяти полосах
/// 300–4800 Гц по кадрам, где чистая речь звучит и `mask` истинна; сдвиг 0–4 кадра.
/// Возвращает (сходство, изменение уровня речи в дБ в тех же полосах — инфранизы ниже
/// 200 Гц, которые режет любой ФВЧ, в разборчивость не входят). Корреляция формы волны
/// тут не годится: банки фильтров APM сдвигают фазу, не портя звучание.
fn similarity(out: &[f32], clean: &[f32], from_s: f32, mask: &dyn Fn(usize) -> bool) -> (f64, f64) {
    let f0 = (from_s * SR as f32) as usize / FRAME;
    let ce = frame_db(clean);
    let filtered: Vec<(Vec<f32>, Vec<f32>)> =
        [300.0f32, 600.0, 1200.0, 2400.0, 4800.0].iter().map(|&fc| (bandpass(clean, fc, 1.2), bandpass(out, fc, 1.2))).collect();
    let bands: Vec<(Vec<f64>, Vec<f64>)> = filtered.iter().map(|(c, o)| (frame_db(c), frame_db(o))).collect();
    let mut best = (f64::MIN, 0.0);
    for lag in 0..5usize {
        let frames: Vec<usize> =
            (f0..ce.len().min(out.len() / FRAME - lag)).filter(|&f| ce[f] > -45.0 && mask(f)).collect();
        assert!(frames.len() >= 20, "мало кадров речи для сравнения");
        let sim = bands
            .iter()
            .map(|(cb, ob)| {
                let a: Vec<f64> = frames.iter().map(|&f| cb[f]).collect();
                let b: Vec<f64> = frames.iter().map(|&f| ob[f + lag]).collect();
                pearson(&a, &b)
            })
            .sum::<f64>()
            / bands.len() as f64;
        let (mut ec, mut eo) = (0.0, 0.0);
        for (c, o) in &filtered {
            for &f in &frames {
                ec += energy(&c[f * FRAME..f * FRAME + FRAME]);
                eo += energy(&o[(f + lag) * FRAME..(f + lag) * FRAME + FRAME]);
            }
        }
        if sim > best.0 {
            best = (sim, db(eo, ec));
        }
    }
    best
}

/// Столько кадров после слова выход ещё законно звучит: голос не обрывается, а затухает (`SoftTail`).
/// Остаток шума меряется после них.
const TAIL_FRAMES: usize = 20;
const AEC: VoiceProcessingConfig = VoiceProcessingConfig { echo_cancellation: true, noise_suppression: false, auto_gain: false };
const AEC_NS: VoiceProcessingConfig = VoiceProcessingConfig { echo_cancellation: true, noise_suppression: true, auto_gain: false };
const NS: VoiceProcessingConfig = VoiceProcessingConfig { echo_cancellation: false, noise_suppression: true, auto_gain: false };
const AGC: VoiceProcessingConfig = VoiceProcessingConfig { echo_cancellation: false, noise_suppression: true, auto_gain: true };

// ── тесты ───────────────────────────────────────────────────────────────────

#[test]
fn echo_is_cancelled_when_only_the_far_side_talks() {
    let fx = fixtures();
    for &(delay, gain, rt60) in &[(30.0, 0.6, 0.2), (80.0, 0.8, 0.3), (150.0, 0.7, 0.4), (250.0, 0.5, 0.35)] {
        let echo = convolve(&fx.far, &room_ir(delay, gain, rt60, 3));
        let mic: Vec<f32> = echo.iter().zip(&fx.floor).map(|(a, b)| a + b).collect();
        let (med, min) = erle(&mic, &run(AEC, &fx.far, &mic), &echo, 2.0);
        assert!(med >= 40.0 && min >= 25.0, "AEC, задержка {delay} мс: ERLE медиана {med:.1}, минимум {min:.1} дБ");
        // Худшие полсекунды всего тракта: после AEC3 стоят шумодав и нормализация, и тихий
        // обрывок эха они поднимали почти до полной громкости (`EchoGuard`; без него 5…−1 дБ).
        let (med2, min2) = erle(&mic, &run(VoiceProcessingConfig::ALL, &fx.far, &mic), &echo, 2.0);
        assert!(med2 >= 40.0 && min2 >= 25.0, "весь конвейер, задержка {delay} мс: ERLE медиана {med2:.1}, минимум {min2:.1} дБ");
    }
}

#[test]
fn echo_through_a_distorting_speaker_is_cancelled() {
    let fx = fixtures();
    let driven: Vec<f32> = fx.far.iter().map(|&x| (3.0 * x).tanh() / 3.0 * 1.6).collect();
    let echo = convolve(&driven, &room_ir(80.0, 0.8, 0.3, 5));
    let mic: Vec<f32> = echo.iter().zip(&fx.floor).map(|(a, b)| a + b).collect();
    let (med, min) = erle(&mic, &run(AEC_NS, &fx.far, &mic), &echo, 2.0);
    assert!(med >= 40.0 && min >= 20.0, "нелинейный динамик: ERLE медиана {med:.1}, минимум {min:.1} дБ");
}

#[test]
fn canceller_recovers_after_the_echo_delay_jumps() {
    let fx = fixtures();
    let jump = 8 * SR;
    let e1 = convolve(&fx.far, &room_ir(80.0, 0.8, 0.3, 9));
    let e2 = convolve(&fx.far, &room_ir(200.0, 0.8, 0.3, 9));
    let echo: Vec<f32> = (0..fx.len).map(|i| if i < jump { e1[i] } else { e2[i] }).collect();
    let mic: Vec<f32> = echo.iter().zip(&fx.floor).map(|(a, b)| a + b).collect();
    let out = run(AEC_NS, &fx.far, &mic);
    // C++ AEC3 восстанавливается так же: провал первые ~1.5 с — свойство алгоритма.
    let w = SR / 4;
    let mut i = jump + 2 * SR;
    while i + w <= (jump + 4 * SR).min(fx.len) {
        if energy(&echo[i..i + w]) / (w as f64) > 1e-5 {
            let v = db(energy(&mic[i..i + w]), energy(&out[i..i + w]));
            assert!(v >= 25.0, "через {:.2} с после скачка ERLE {v:.1} дБ", (i - jump) as f32 / SR as f32);
        }
        i += w;
    }
}

#[test]
fn near_speech_survives_a_real_conversation() {
    let fx = fixtures();
    let far_segs = [(0.0f32, 5.0f32), (7.5, 12.0), (15.0, 18.0)];
    let near_segs = [(4.2f32, 7.8f32), (11.3, 15.4)];
    let far = gate(&fx.far, &far_segs);
    let near = gate(&fx.near, &near_segs);
    let far_on = move |f: usize| {
        let t = (f * FRAME) as f32 / SR as f32;
        far_segs.iter().any(|&(a, b)| t >= a && t < b)
    };
    // (эхо относительно ближней речи, мин. сходство в паузах дальней, мин. сходство в двойном разговоре, мин. уровень в двойном)
    // С DFN3 (2026-11-25): паузы 0.971 / 0.951, двойной 0.645 / 0.580; с RNNoise было
    // 0.991 / 0.979 и 0.712 / 0.609. Под эхом DFN3 подрезает ближнюю речь сильнее —
    // держат предел ослабления на время реплик собеседника и медленный нормализатор.
    for &(enr, near_only_min, dt_min, dt_level_min) in &[(0.0f64, 0.95, 0.60, -4.5), (5.0, 0.95, 0.50, -6.5)] {
        let mut echo = convolve(&far, &room_ir(80.0, 0.8, 0.3, 17));
        scale_to(&mut echo, energy(&near) * 10f64.powf(enr / 10.0));
        let mic: Vec<f32> = (0..fx.len).map(|i| echo[i] + near[i] + fx.floor[i]).collect();
        let out = run(AEC_NS, &far, &mic);
        let (s_only, l_only) = similarity(&out, &near, 2.0, &|f| !far_on(f));
        let (s_dt, l_dt) = similarity(&out, &near, 2.0, &far_on);
        let (med, _) = erle(&mic, &out, &echo, 2.0);
        assert!(s_only >= near_only_min && l_only >= -1.5, "ENR {enr}: речь в паузах {s_only:.3} ({l_only:+.1} дБ)");
        assert!(s_dt >= dt_min && l_dt >= dt_level_min, "ENR {enr}: двойной разговор {s_dt:.3} ({l_dt:+.1} дБ)");
        assert!(med >= 40.0, "ENR {enr}: ERLE медиана {med:.1} дБ");
    }
}

#[test]
fn stationary_noise_is_removed_without_eating_speech() {
    let fx = fixtures();
    let mut rng = Rng(21);
    let len = fx.len;
    let white: Vec<f32> = (0..len).map(|_| rng.next()).collect();
    let pink = {
        let (mut b0, mut b1, mut b2) = (0.0f32, 0.0f32, 0.0f32);
        (0..len)
            .map(|_| {
                let w = rng.next();
                b0 = 0.997 * b0 + 0.029591 * w;
                b1 = 0.985 * b1 + 0.032534 * w;
                b2 = 0.95 * b2 + 0.048056 * w;
                b0 + b1 + b2 + 0.05 * w
            })
            .collect::<Vec<f32>>()
    };
    let fan_broadband = {
        let mut lp = 0.0f32;
        (0..len).map(|_| { lp = 0.98 * lp + 0.02 * rng.next(); 3.0 * lp }).collect::<Vec<f32>>()
    };
    let fan = {
        let mut lp = 0.0f32;
        (0..len)
            .map(|i| {
                let t = i as f32 / SR as f32;
                lp = 0.98 * lp + 0.02 * rng.next();
                0.4 * (2.0 * std::f32::consts::PI * 120.0 * t).sin() + 0.2 * (2.0 * std::f32::consts::PI * 240.0 * t).sin() + 3.0 * lp
            })
            .collect::<Vec<f32>>()
    };
    let zeros = vec![0.0f32; len];
    let near_e = energy(&fx.near);
    let ce = frame_db(&fx.near);
    // Порог ослабления ≥ 18 дБ: DFN3 (2026-11-25) — белый 29.4, розовый 22.7, вентилятор
    // 22.6, вентилятор с гулом 120/240 Гц 24.1 (у RNNoise было 18–26 и 13.9 на гуле). Под
    // таким шумом (SNR 5 дБ) предел ослабления шумодава — 30 дБ: без него DFN3 съедал тихие
    // куски речи вместе с шумом (сходство на белом 0.71 против 0.88 на входе).
    for (name, mut noise, min_atten) in
        [("белый", white, 18.0), ("розовый", pink, 18.0), ("вентилятор без гула", fan_broadband, 18.0), ("вентилятор с гулом", fan, 18.0)]
    {
        scale_to(&mut noise, near_e / 10f64.powf(0.5)); // SNR 5 дБ
        let mic: Vec<f32> = (0..len).map(|i| fx.near[i] + noise[i]).collect();
        let out = run(NS, &zeros, &mic);
        // ослабление шума — в паузах речи (кадры тише −70 дБ), с учётом задержки в кадр
        let (mut em, mut eo) = (0.0, 0.0);
        let d = NS_DELAY_FRAMES;
        for f in (SR / FRAME)..ce.len() - d {
            if ce[f.saturating_sub(TAIL_FRAMES)..=f + 1].iter().all(|&v| v < -70.0) {
                em += energy(&mic[f * FRAME..f * FRAME + FRAME]);
                eo += energy(&out[(f + d) * FRAME..(f + d) * FRAME + FRAME]);
            }
        }
        let atten = db(em, eo);
        let (sim_in, _) = similarity(&mic, &fx.near, 1.0, &|_| true);
        let (sim, level) = similarity(&out, &fx.near, 1.0, &|_| true);
        assert!(atten >= min_atten, "{name}: шум ослаблен всего на {atten:.1} дБ");
        assert!(level >= -1.5, "{name}: речь просела на {level:.1} дБ");
        assert!(sim >= sim_in - 0.03, "{name}: сходство речи {sim:.3} против {sim_in:.3} до обработки");
    }
}

#[test]
fn quiet_speech_is_brought_up_without_clipping() {
    let fx = fixtures();
    let quiet: Vec<f32> = fx.near.iter().map(|&x| x * 0.05).collect();
    let zeros = vec![0.0f32; fx.len];
    let out = run(AGC, &zeros, &quiet);
    let gain = db(energy(&out[6 * SR..]), energy(&quiet[6 * SR..]));
    let peak = out.iter().fold(0.0f32, |m, &v| m.max(v.abs()));
    assert!(gain >= 15.0, "AGC поднял тихую речь всего на {gain:+.1} дБ");
    assert!(peak <= 1.0, "клиппинг: пик {peak}");
}

#[test]
fn loud_double_talk_through_the_full_pipeline_never_clips() {
    let fx = fixtures();
    let mut echo = convolve(&fx.far, &room_ir(80.0, 0.8, 0.3, 11));
    scale_to(&mut echo, energy(&fx.near) * 10f64.powf(0.5));
    let mic: Vec<f32> = (0..fx.len).map(|i| (echo[i] + fx.near[i]) * 1.8 + fx.floor[i]).collect();
    let out = run(VoiceProcessingConfig::ALL, &fx.far, &mic);
    assert!(out.iter().all(|v| v.is_finite() && v.abs() <= 1.0), "выход вне [-1, 1]");
}

/// Как в приложении: опорный сигнал приходит из другого потока на `lag_ms` позже, чем
/// микрофон за то же время, пачками по `burst_ms` (с метками времени или без), пока
/// отсчёт меньше `render_until`. Микрофон — по 10 мс.
fn run_threaded(
    config: VoiceProcessingConfig,
    far: &[f32],
    mic: &[f32],
    lag_ms: usize,
    burst_ms: usize,
    timed: bool,
    render_until: usize,
) -> (Vec<f32>, VoiceProcessingStats) {
    let ns = |samples: usize| (samples as i64) * 1_000_000_000 / SR as i64;
    let (lag, burst) = (lag_ms * SR / 1000, burst_ms * SR / 1000);
    let mut p = VoiceProcessor::new(config);
    let mut out = Vec::with_capacity(mic.len());
    let (mut r, mut i) = (0usize, 0usize);
    while i < mic.len() {
        let n = FRAME.min(mic.len() - i);
        // Пачка опорного [r, r+burst) доходит к обработчику в момент r+burst+lag.
        while r + burst <= far.len().min(render_until) && r + burst + lag <= i + n {
            if timed {
                p.push_render_at(&far[r..r + burst], 1, ns(r));
            } else {
                p.push_render(&far[r..r + burst], 1);
            }
            r += burst;
        }
        if timed {
            p.process_capture_at(&mic[i..i + n], ns(i), &mut out);
        } else {
            p.process_capture(&mic[i..i + n], &mut out);
        }
        i += n;
    }
    let stats = p.stats();
    // Выход отстаёт от входа на то, что ещё ждёт опорный: выравниваем к началу.
    out.resize(mic.len(), 0.0);
    (out, stats)
}

#[test]
fn late_reference_is_aligned_by_timestamps() {
    let fx = fixtures();
    let echo = convolve(&fx.far, &room_ir(5.0, 0.6, 0.25, 3));
    let mic: Vec<f32> = echo.iter().zip(&fx.floor).map(|(a, b)| a + b).collect();
    for &(lag, burst) in &[(10usize, 10usize), (40, 10), (40, 20), (90, 30)] {
        let (out, _) = run_threaded(AEC, &fx.far, &mic, lag, burst, false, usize::MAX);
        let (untimed, _) = erle(&mic, &out, &echo, 2.0);
        // Как было в приложении: эхоподавитель эхо не находит.
        assert!(untimed < 30.0, "без меток, опоздание {lag} мс: ERLE {untimed:.1} — стенд больше не воспроизводит сбой");
        let (out, st) = run_threaded(AEC, &fx.far, &mic, lag, burst, true, usize::MAX);
        let delay = st.hold_ms.unwrap();
        // Выход отстаёт на ожидание (≤ 0.1 с) — окна ERLE по 0.5 с это почти не трогает.
        let (med, min) = erle(&mic, &out, &echo, 2.0);
        eprintln!("опоздание {lag} мс пачками {burst}: без меток {untimed:.1}, с метками {med:.1}/{min:.1} дБ, ожидание {delay:.1} мс, тишины {}", st.ref_zero_frames);
        assert!(med >= 40.0 && min >= 20.0, "с метками, опоздание {lag} мс пачками {burst}: ERLE медиана {med:.1}, минимум {min:.1}");
        // Микрофон ждёт ровно опоздание (плюс пачка), не больше.
        assert!(delay <= (lag + burst) as f64 + 12.0, "ожидание {delay:.1} мс при опоздании {lag}+{burst}");
        assert_eq!(st.ref_forced_frames, 0);
    }
}

#[test]
fn silent_output_does_not_hold_the_mic() {
    // WASAPI loopback в тишине пакетов не шлёт: опорный кончился на 4-й секунде, а
    // микрофон должен идти дальше без задержки (не дольше порога молчания).
    let fx = fixtures();
    let mic: Vec<f32> = fx.near.iter().zip(&fx.floor).map(|(a, b)| a + b).collect();
    let (_, st) = run_threaded(VoiceProcessingConfig::ALL, &fx.far, &mic, 20, 10, true, 4 * SR);
    let held_ms = (mic.len() - st.capture_frames as usize * FRAME) * 1000 / SR;
    assert!(held_ms <= 130, "микрофон ждёт {held_ms} мс после того, как вывод замолчал");
    assert!(st.ref_zero_frames > 0, "вместо молчащего опорного должна идти тишина");
}

/// Резкие шумы: пачки щелчков клавиатуры (3–12 щелчков по 4–14 мс с шагом 70–200 мс,
/// между пачками 0.3–1.5 с), пик щелчка — `peak`.
fn keyboard(len: usize, peak: f32, seed: u64) -> Vec<f32> {
    let mut r = Rng(seed);
    let mut y = vec![0.0f32; len];
    let mut t = SR / 2;
    while t < len {
        let n = 3 + ((r.next().abs() * 10.0) as usize);
        for _ in 0..n {
            let dur = (0.004 + 0.01 * r.next().abs()) * SR as f32;
            let f = 1500.0 + 2500.0 * r.next().abs();
            let a = peak * (0.5 + 0.5 * r.next().abs());
            for k in 0..dur as usize {
                if t + k >= len {
                    break;
                }
                let env = (-(k as f32) / (dur * 0.3)).exp();
                y[t + k] += a * env * (0.6 * r.next() + 0.4 * (2.0 * std::f32::consts::PI * f * k as f32 / SR as f32).sin());
            }
            t += ((0.07 + 0.13 * r.next().abs()) * SR as f32) as usize;
        }
        t += ((0.3 + 1.2 * r.next().abs()) * SR as f32) as usize;
    }
    y
}

#[test]
fn keyboard_clicks_between_phrases_are_muted() {
    // Синтетические щелчки (шум + тон, 4–14 мс). С RNNoise в паузах было 4–5 дБ, а AGC при
    // тихой речи поднимал их громче, чем было; затвор по VAD довёл до 43 / 40 дБ. С DFN3
    // и затвором по его оценке SNR (2026-11-25): 77.6 / 73.2 дБ, речь 0.959 / 0.844.
    let fx = fixtures();
    let len = fx.len;
    let zeros = vec![0.0f32; len];
    let segs: Vec<(f32, f32)> = (0..10).map(|k| (k as f32 * 6.0, k as f32 * 6.0 + 3.0)).collect();
    let pause = |i: usize| {
        let t = i as f32 / SR as f32;
        t > 1.0 && !segs.iter().any(|&(a, b)| t >= a - 0.05 && t < b + 0.4)
    };
    for &(peak, near_gain, config, min_atten, min_sim) in &[(0.1f32, 1.0f32, NS, 55.0, 0.93), (0.03, 0.2, AGC, 50.0, 0.75)] {
        let near: Vec<f32> = gate(&fx.near, &segs).iter().map(|v| v * near_gain).collect();
        let clicks = keyboard(len, peak, 5);
        let mut lp = 0.0f32;
        let mut r = Rng(3);
        let mic: Vec<f32> = (0..len)
            .map(|i| {
                lp = 0.98 * lp + 0.02 * r.next();
                near[i] + clicks[i] + lp * 0.003
            })
            .collect();
        let out = run(config, &zeros, &mic);
        let (mut em, mut eo) = (0.0, 0.0);
        let d = NS_DELAY_FRAMES * FRAME;
        for i in 0..len - d {
            if pause(i) {
                em += (mic[i] as f64).powi(2);
                eo += (out[i + d] as f64).powi(2);
            }
        }
        let atten = db(em, eo);
        let (sim, level) = similarity(&out, &near, 1.0, &|_| true);
        assert!(atten >= min_atten, "щелчки {peak}, речь ×{near_gain}: в паузах ослаблены всего на {atten:.1} дБ");
        assert!(sim >= min_sim && level >= -1.5, "щелчки {peak}, речь ×{near_gain}: речь {sim:.3} ({level:+.1} дБ)");
    }
}

/// Реалистичные удары: короткая вспышка (0.3–1 мс) через резонаторы корпуса (`modes`:
/// частота, затухание в мс) и комнату (RT60 0.25 с). `typing` — пачки клавиш, иначе
/// одиночные удары (у мыши — с отпусканием через 60–120 мс). Пик — `peak`.
fn resonant_hits(len: usize, peak: f32, seed: u64, modes: &[(f32, f32)], typing: bool) -> Vec<f32> {
    let mut r = Rng(seed);
    let mut exc = vec![0.0f32; len];
    let mut t = SR / 2;
    while t < len {
        let n = if typing { 4 + (r.next().abs() * 12.0) as usize } else { 1 + (r.next().abs() * 3.0) as usize };
        for _ in 0..n {
            let a = peak * (0.5 + 0.5 * r.next().abs());
            let d = ((0.0003 + 0.0007 * r.next().abs()) * SR as f32) as usize;
            for k in 0..d {
                if t + k < len {
                    exc[t + k] += a * r.next();
                }
            }
            if !typing {
                let t2 = t + ((0.06 + 0.06 * r.next().abs()) * SR as f32) as usize;
                for k in 0..d {
                    if t2 + k < len {
                        exc[t2 + k] += 0.6 * a * r.next();
                    }
                }
            }
            t += ((if typing { 0.08 + 0.15 * r.next().abs() } else { 0.25 + 0.5 * r.next().abs() }) * SR as f32) as usize;
        }
        t += ((0.4 + 1.5 * r.next().abs()) * SR as f32) as usize;
    }
    let mut y = vec![0.0f32; len];
    for &(f, tau_ms) in modes {
        let rr = (-1.0 / (tau_ms / 1000.0 * SR as f32)).exp();
        let w = 2.0 * std::f32::consts::PI * f / SR as f32;
        let (a1, a2) = (2.0 * rr * w.cos(), -rr * rr);
        let (mut y1, mut y2) = (0.0f32, 0.0f32);
        for i in 0..len {
            let v = exc[i] + a1 * y1 + a2 * y2;
            y2 = y1;
            y1 = v;
            y[i] += v * (1.0 - rr);
        }
    }
    let mut out = convolve(&y, &room_ir(0.0, 0.5, 0.25, seed + 1));
    let m = out.iter().fold(0.0f32, |m, &v| m.max(v.abs()));
    out.iter_mut().for_each(|v| *v *= peak / m.max(1e-9));
    out
}

#[test]
fn realistic_clicks_are_removed_in_pauses_and_over_speech() {
    // Жалоба живых звонков 2026-11 с RNNoise: «все клики слышно идеально». RNNoise снимал
    // такие удары на 1–9 дБ в паузах и на 0–4 дБ поверх речи. Весь конвейер шумодава с
    // DFN3 и затвором, полная обработка каждого кадра (2026-11-26, `new_denoiser`): в паузах
    // клавиатура 51.6, мышь 73, стук 28 дБ; поверх речи клавиатура 3.9, мышь — целиком,
    // стук 8.7 дБ; речь между ударами 0.94–0.99, под ударами 0.97–0.98.
    // До 2026-11-26 тут стояло «поверх речи — целиком» (127–136 дБ): артефакт. DFN3 тогда
    // пропускал deep filter на кадрах с SNR 20–30 дБ и портил чистую речь сам, прогон без
    // щелчков выходил тише прогона со щелчками, разность уходила в минус. Честно поверх
    // речи клавиатура снимается примерно как у RNNoise.
    let fx = fixtures();
    let len = fx.len;
    let zeros = vec![0.0f32; len];
    let segs: Vec<(f32, f32)> = (0..10).map(|k| (k as f32 * 6.0, k as f32 * 6.0 + 3.0)).collect();
    let pause = |i: usize| {
        let t = i as f32 / SR as f32;
        t > 1.0 && !segs.iter().any(|&(a, b)| t >= a - 0.05 && t < b + 0.4)
    };
    let phrases = gate(&fx.near, &segs);
    let mut r = Rng(3);
    let mut lp = 0.0f32;
    let floor: Vec<f32> = (0..len).map(|_| { lp = 0.98 * lp + 0.02 * r.next(); lp * 0.003 }).collect();
    let d = NS_DELAY_FRAMES * FRAME;
    // (имя, удары, мин. ослабление в паузах, мин. ослабление поверх речи)
    let sources = [
        ("клавиатура", resonant_hits(len, 0.15, 11, &[(450.0, 8.0), (900.0, 6.0), (2600.0, 4.0), (5200.0, 2.5)], true), 40.0, 2.5),
        ("мышь", resonant_hits(len, 0.15, 9, &[(2300.0, 4.0), (4100.0, 3.0), (6800.0, 2.0)], false), 50.0, 20.0),
        ("стук по столу", resonant_hits(len, 0.3, 13, &[(120.0, 25.0), (260.0, 15.0), (700.0, 8.0)], false), 20.0, 5.0),
    ];
    for (name, clicks, min_pause, min_over) in &sources {
        let (min_pause, min_over) = (*min_pause, *min_over);
        // В паузах между фразами.
        let mic: Vec<f32> = (0..len).map(|i| phrases[i] + clicks[i] + floor[i]).collect();
        let out = run(NS, &zeros, &mic);
        let (mut em, mut eo) = (0.0, 0.0);
        for i in 0..len - d {
            if pause(i) {
                em += (mic[i] as f64).powi(2);
                eo += (out[i + d] as f64).powi(2);
            }
        }
        let atten = db(em, eo);
        let (sim, level) = similarity(&out, &phrases, 1.0, &|_| true);
        // Поверх сплошной речи: насколько выход со щелчками громче выхода без них в кадрах,
        // где щелчок не тише речи на 10+ дБ, — против того, насколько был громче вход.
        let mic2: Vec<f32> = (0..len).map(|i| fx.near[i] + clicks[i] + floor[i]).collect();
        let clean2: Vec<f32> = (0..len).map(|i| fx.near[i] + floor[i]).collect();
        let (o2, oc) = (run(NS, &zeros, &mic2), run(NS, &zeros, &clean2));
        let (sp, cl) = (frame_db(&fx.near), frame_db(clicks));
        let (mut a_in, mut b_in, mut a_out, mut b_out) = (0.0, 0.0, 0.0, 0.0);
        for f in (SR / FRAME)..len / FRAME - NS_DELAY_FRAMES {
            if sp[f] > -40.0 && cl[f] > sp[f] - 10.0 {
                a_in += energy(&mic2[f * FRAME..f * FRAME + FRAME]);
                b_in += energy(&clean2[f * FRAME..f * FRAME + FRAME]);
                let g = f + NS_DELAY_FRAMES;
                a_out += energy(&o2[g * FRAME..g * FRAME + FRAME]);
                b_out += energy(&oc[g * FRAME..g * FRAME + FRAME]);
            }
        }
        let over = db(a_in - b_in, (a_out - b_out).max(1e-12));
        let (sim2, _) = similarity(&o2, &fx.near, 1.0, &|_| true);
        println!("{name}: в паузах {atten:.1} дБ, поверх речи {over:.1} дБ, речь {sim:.3} ({level:+.1} дБ) / {sim2:.3}");
        assert!(atten >= min_pause, "{name}: в паузах ослаблены всего на {atten:.1} дБ");
        assert!(over >= min_over, "{name}: поверх речи ослаблены всего на {over:.1} дБ");
        assert!(sim >= 0.92 && level >= -1.5, "{name}: речь между ударами {sim:.3} ({level:+.1} дБ)");
        assert!(sim2 >= 0.95, "{name}: речь под ударами {sim2:.3}");
    }
}

#[test]
fn quiet_speech_survives_the_denoiser() {
    // DFN3 зависит от абсолютного уровня: речь тише ~−42 дБFS он целиком принимал за шум
    // (−46 дБ на выходе на −47 дБFS), а встроенный микрофон MacBook даёт −30…−45. Держит
    // нормализатор уровня перед шумодавом.
    let fx = fixtures();
    let zeros = vec![0.0f32; fx.len];
    let mut r = Rng(99);
    // (усиление речи, мин. сходство, мин. уровень). Измерено: 0.979, 0.960, 0.963 (−0.3…−0.4
    // дБ); на −55 дБFS (×0.02) — 0.816, −5.5 дБ: шум пола там всего на 25 дБ тише речи.
    for (gain, min_sim, min_level) in [(1.0f32, 0.94, -1.5), (0.1, 0.92, -1.5), (0.05, 0.92, -1.5), (0.02, 0.75, -8.0)] {
        let speech: Vec<f32> = fx.near.iter().map(|v| v * gain).collect();
        let mic: Vec<f32> = speech.iter().map(|v| v + r.next() * 0.00017).collect(); // пол −80 дБFS
        let out = run(NS, &zeros, &mic);
        let scale = 1.0 / gain;
        let (o, c): (Vec<f32>, Vec<f32>) = out.iter().zip(&speech).map(|(a, b)| (a * scale, b * scale)).unzip();
        let (sim, level) = similarity(&o, &c, 1.0, &|_| true);
        assert!(sim >= min_sim && level >= min_level, "речь ×{gain}: {sim:.3} ({level:+.1} дБ)");
    }
}

#[test]
fn aec_never_outputs_digital_silence() {
    // DFN3 после 60 мс точных нулей засыпает и сбрасывает свою нормировку — нельзя, чтобы
    // их давал AEC3, пока говорит только собеседник (эхо вычтено целиком).
    let fx = fixtures();
    let echo = convolve(&fx.far, &room_ir(80.0, 0.8, 0.3, 3));
    let mic: Vec<f32> = echo.iter().zip(&fx.floor).map(|(a, b)| a + b).collect();
    let out = run(AEC, &fx.far, &mic);
    let zero = out[SR..].chunks_exact(FRAME).filter(|c| c.iter().all(|&v| v == 0.0)).count();
    assert_eq!(zero, 0, "кадров точной тишины на выходе AEC: {zero}");
}

#[test]
fn disabled_processing_is_an_exact_passthrough() {
    let fx = fixtures();
    let mic: Vec<f32> = fx.near[..SR].to_vec();
    let out = run_chunked(VoiceProcessingConfig::NONE, &fx.far[..SR], &mic, &[137, 512, 480]);
    assert_eq!(out, mic);
}

#[test]
fn output_does_not_depend_on_device_block_size() {
    let fx = fixtures();
    let n = 4 * SR;
    let echo = convolve(&fx.far[..n], &room_ir(80.0, 0.8, 0.3, 23));
    let mic: Vec<f32> = (0..n).map(|i| echo[i] + fx.near[i] * 0.5).collect();
    let a = run(VoiceProcessingConfig::ALL, &fx.far[..n], &mic);
    // опорный сигнал и микрофон тем же темпом, но блоками, как отдают CoreAudio/WASAPI
    let b = run_chunked(VoiceProcessingConfig::ALL, &fx.far[..n], &mic, &[512, 441, 137, 1024]);
    let done = n / FRAME * FRAME - 2 * FRAME;
    assert_eq!(&a[..done], &b[..done]);
}

#[test]
fn stereo_reference_is_downmixed() {
    let fx = fixtures();
    let n = 3 * SR;
    let echo = convolve(&fx.far[..n], &room_ir(80.0, 0.8, 0.3, 29));
    let mic: Vec<f32> = echo.clone();
    let mono_out = run(AEC, &fx.far[..n], &mic);
    let mut p = VoiceProcessor::new(AEC);
    let mut stereo_out = Vec::new();
    for i in (0..n).step_by(FRAME) {
        let st: Vec<f32> = fx.far[i..i + FRAME].iter().flat_map(|&v| [v, v]).collect();
        p.push_render(&st, 2);
        p.process_capture(&mic[i..i + FRAME], &mut stereo_out);
    }
    assert_eq!(mono_out[..n], stereo_out[..n]);
}

#[test]
fn ffi_round_trip_matches_the_rust_api() {
    use zali_messenger_core::audio_processing::*;
    let fx = fixtures();
    let n = 2 * SR;
    let echo = convolve(&fx.far[..n], &room_ir(80.0, 0.8, 0.3, 31));
    let expected = run(VoiceProcessingConfig::ALL, &fx.far[..n], &echo);
    let apm = zali_apm_new(true, true, true);
    let mut got = Vec::new();
    let mut buf = vec![0.0f32; 4096];
    unsafe {
        for i in (0..n).step_by(FRAME) {
            zali_apm_push_render(apm, fx.far[i..].as_ptr(), FRAME, 1);
            let k = zali_apm_process_capture(apm, echo[i..].as_ptr(), FRAME, buf.as_mut_ptr(), buf.len());
            got.extend_from_slice(&buf[..k]);
        }
        let stats = zali_apm_stats_json(apm);
        let s = std::ffi::CStr::from_ptr(stats).to_str().unwrap().to_string();
        drop(std::ffi::CString::from_raw(stats));
        assert!(s.contains("\"capture_frames\":200"), "{s}");
        zali_apm_free(apm);
    }
    assert_eq!(got, expected[..got.len()]);
}

/// Статистика шумодава в журнале (`stats.ns_attenuation_db`) показывает то же, что
/// меряют тесты выше: на стационарном шуме — десятки дБ, на выключенном — ничего.
#[test]
fn stats_report_noise_suppression_levels() {
    use zali_messenger_core::audio_processing::{VoiceProcessingConfig, VoiceProcessor};
    let mut seed = 0x1234_5678u32;
    let mut noise = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        (seed as f32 / u32::MAX as f32 - 0.5) * 0.05
    };
    let input: Vec<f32> = (0..48_000 * 12).map(|_| noise()).collect();
    let mut apm = VoiceProcessor::new(VoiceProcessingConfig { echo_cancellation: false, noise_suppression: true, auto_gain: false });
    let mut out = Vec::new();
    apm.process_capture(&input, &mut out);
    let s = apm.stats();
    let att = s.ns_attenuation_db.expect("шумовые кадры есть");
    eprintln!("stats: {s:?}");
    assert!(att > 15.0, "шумодав срезал {att:.1} дБ");
    assert!(s.speech_ratio.unwrap_or(1.0) < 0.2, "голос в белом шуме: {:?}", s.speech_ratio);
    assert!(s.input_dbfs.unwrap() > s.output_dbfs.unwrap());
    assert_eq!(s.clipped_frames, 0);

    apm.set_config(VoiceProcessingConfig { echo_cancellation: false, noise_suppression: false, auto_gain: false });
    assert!(apm.stats().ns_attenuation_db.is_none());
}

/// Речь −28 дБFS по звучащим кадрам (как `input_dbfs` живого внешнего микрофона, 2026-11-26).
fn live_like_speech() -> Vec<f32> {
    let fx = fixtures();
    let active: Vec<&[f32]> = fx.near.chunks(FRAME).filter(|c| energy(c) / FRAME as f64 > 1e-5).collect();
    let level = active.iter().map(|c| energy(c)).sum::<f64>() / (active.len() * FRAME) as f64;
    let g = (10f64.powf(-2.8) / level).sqrt() as f32;
    fx.near.iter().map(|v| v * g).collect()
}

#[test]
fn speech_survives_moderate_room_noise() {
    // Речь −28 дБFS (живой внешний микрофон, 2026-11-26) под ровным шумом комнаты: обычная
    // комната — речь на 20–35 дБ громче шума, ровно там, где DFN3 по умолчанию пропускал
    // deep filter или весь кадр (см. `new_denoiser`): сходство падало до 0.33, речь — на
    // 8 дБ, голос звучал «компьютерно». Измерено после правки: 0.987 / 0.985 / 0.983 /
    // 0.980 / 0.969, −0.3…−0.5 дБ. Нормализатор уровня на этой громкости почти не работает,
    // так что это проверка самого шумодава.
    let speech = live_like_speech();
    let ce = frame_db(&speech);
    let loud = |f: usize| ce.get(f).is_some_and(|&d| d > -35.0);
    let zeros = vec![0.0f32; speech.len()];
    for noise_db in [-65.0f64, -55.0, -50.0, -45.0, -40.0] {
        let mut r = Rng(77);
        let amp = (10f64.powf(noise_db / 20.0) * 3f64.sqrt()) as f32;
        let mic: Vec<f32> = speech.iter().map(|s| s + r.next() * amp).collect();
        let out = run(NS, &zeros, &mic);
        let (sim_in, _) = similarity(&mic, &speech, 2.0, &|f| loud(f));
        let (sim, level) = similarity(&out, &speech, 2.0, &|f| loud(f));
        assert!(sim >= 0.95 && sim >= sim_in - 0.03, "шум {noise_db} дБFS: сходство {sim:.3} (вход {sim_in:.3})");
        assert!(level >= -1.5, "шум {noise_db} дБFS: речь просела на {level:.1} дБ");
    }
}

#[test]
fn every_mic_lands_at_one_speech_level() {
    // Любой микрофон, от очень тихого −65 до громкого −10 дБFS, выходит к собеседникам на одном
    // уровне. До 2026-11-26 AGC2 только поднимал тихих: −18 и −10 выходили на −19 и −11,
    // остальные — на −24, а −65 — на −32 (см. `OutputLevel`). Цель — `VoiceTuning::DEFAULT` (−18 с
    // 2026-12-14). Плюс ни одного съеденного начала фразы.
    let base = live_like_speech();
    let fd = |x: &[f32]| -> Vec<f64> { x.chunks(FRAME).map(|c| 10.0 * (energy(c) / FRAME as f64).max(1e-12).log10()).collect() };
    let cd = fd(&base);
    // phrases: runs of frames > -45 (base at -28), gap >= 30 frames
    let mut phrases = vec![]; let mut start = None; let mut last = 0;
    for (i, &d) in cd.iter().enumerate() {
        if d > -45.0 { if start.is_none() { start = Some(i); } last = i; }
        else if let Some(s) = start { if i - last >= 30 { phrases.push((s, last)); start = None; } }
    }
    if let Some(s) = start { phrases.push((s, last)); }
    for in_db in [-65.0f64, -55.0, -45.0, -35.0, -28.0, -18.0, -10.0] {
        let g = 10f64.powf((in_db + 28.0) / 20.0) as f32;
        let mut r = Rng(5);
        let amp = (10f64.powf((in_db - 34.0).min(-62.0) / 20.0) * 3f64.sqrt()) as f32;
        let mic: Vec<f32> = base.iter().map(|s| s * g + r.next() * amp).collect();
        let zeros = vec![0.0f32; mic.len()];
        let out = run(AGC, &zeros, &mic);
        let d = NS_DELAY_FRAMES;
        let od = fd(&out);
        let act: Vec<usize> = (300..cd.len()).filter(|&f| cd[f] > -40.0 && f + d < od.len()).collect();
        let steady: Vec<usize> = act.iter().copied().filter(|&f| f > 900).collect();
        let lvl_steady = 10.0 * (steady.iter().map(|&f| 10f64.powf(od[f + d] / 10.0)).sum::<f64>() / steady.len() as f64).log10();
        let lvl = 10.0 * (act.iter().map(|&f| 10f64.powf(od[f + d] / 10.0)).sum::<f64>() / act.len() as f64).log10();
        let mut onset = vec![]; let mut lost_head = 0; let mut lost_tail = 0; let mut tot = 0;
        for &(s, e) in phrases.iter().filter(|p| p.0 > 100) {
            let rel = |f: usize| od.get(f + d).copied().unwrap_or(-120.0) - (cd[f] + in_db + 28.0);
            let ph: Vec<f64> = (s..=e).filter(|&f| cd[f] > -40.0).map(|f| od[f + d]).collect();
            let head: Vec<f64> = (s..(s + 30).min(e)).filter(|&f| cd[f] > -40.0).map(|f| od[f + d]).collect();
            let m = |v: &[f64]| 10.0 * (v.iter().map(|x| 10f64.powf(x / 10.0)).sum::<f64>() / v.len().max(1) as f64).log10();
            onset.push(m(&head) - m(&ph));
            // steady gain = median rel over phrase loud frames
            let mut rs: Vec<f64> = (s..=e).filter(|&f| cd[f] > -40.0).map(rel).collect(); rs.sort_by(|a,b| a.total_cmp(b));
            let med = rs[rs.len() / 2];
            for f in s..(s + 8).min(e) { if cd[f] > -55.0 { tot += 1; if rel(f) < med - 10.0 { lost_head += 1; } } }
            for f in e.saturating_sub(10)..=(e + 10).min(cd.len() - 1) { if cd[f] > -55.0 { tot += 1; if rel(f) < med - 10.0 { lost_tail += 1; } } }
        }
        let on_avg = onset.iter().sum::<f64>() / onset.len() as f64;
        let on_max = onset.iter().cloned().fold(-99.0, f64::max);
        eprintln!("in {in_db}: out speech {lvl:.1} dBFS (steady {lvl_steady:.1}), onset avg {on_avg:+.1} max {on_max:+.1}, lost head {lost_head} tail {lost_tail} of {tot}");
        let target = VoiceTuning::DEFAULT.agc_target_dbfs as f64;
        assert!((lvl_steady - target).abs() <= 2.5, "in {in_db}: steady {lvl_steady:.1}");
        assert!(on_max < 4.0, "in {in_db}: onset {on_max:+.1}");
        // Края фраз — кадры до −27 дБ от речи: у микрофона −65 это −92 дБFS, ниже любого
        // реального шума, их проверять бессмысленно.
        if in_db >= -55.0 {
            assert!(lost_head + lost_tail <= 3, "in {in_db}: lost {lost_head}+{lost_tail}");
        }
    }
}

/// Обрывов в минуту: выход упал на 18+ дБ за 20 мс там, где голос в микрофоне стихал плавно.
fn cuts_per_minute(voice: &[f32], out: &[f32]) -> f64 {
    let (vi, vo) = (frame_db(voice), frame_db(out));
    let level = |x: &[f64]| {
        let loud: Vec<f64> = x.iter().copied().filter(|&v| v > -45.0).map(|v| 10f64.powf(v / 10.0)).collect();
        10.0 * (loud.iter().sum::<f64>() / loud.len().max(1) as f64).log10()
    };
    let (li, lo) = (level(&vi), level(&vo));
    let d = NS_DELAY_FRAMES;
    let (mut cuts, mut f) = (0, 300);
    let end = vi.len().min(vo.len() - d) - 2;
    while f < end {
        let fell = vo[f + d] - vo[f + d + 2];
        // Эхоподавитель добавляет до кадра задержки: ищем спад голоса рядом.
        let voice_fell = (f - 2..=f + 1).map(|q| vi[q] - vi[(q + 2).min(vi.len() - 1)]).fold(0.0, f64::max);
        if vo[f + d] - lo > -30.0 && fell > 18.0 && voice_fell < fell - 10.0 && vi[f] - li > -45.0 {
            cuts += 1;
            f += 4;
        }
        f += 1;
    }
    cuts as f64 / ((end - 300) as f64 / 6000.0)
}

#[test]
fn words_fade_out_instead_of_being_chopped() {
    // «При обрезке шумодавом и отсечением зануляет резко» (2026-12-23): DFN3 отдаёт цифровую тишину
    // сразу за последним узнанным кадром, хотя слово в комнате ещё стихает. Хвост — `SoftTail`.
    let base = live_like_speech();
    let fx = fixtures();
    let mut r = Rng(5);
    let noise: Vec<f32> = (0..base.len()).map(|_| r.next()).collect();
    let run_room = |rt60: f32, wet: f32, level: f32, far: bool, tuning: VoiceTuning| {
        let voice: Vec<f32> = base.iter().zip(convolve(&base, &room_ir(3.0, wet, rt60, 31))).map(|(a, b)| (a + b) * level).collect();
        let echo = convolve(&fx.far, &room_ir(20.0, 0.12, 0.3, 77));
        let mic: Vec<f32> = (0..voice.len()).map(|i| voice[i] + noise[i] * 8e-4 * level + if far { echo[i] } else { 0.0 }).collect();
        let far_sig: Vec<f32> = if far { fx.far.clone() } else { vec![0.0; voice.len()] };
        let mut p = VoiceProcessor::new(VoiceProcessingConfig::ALL);
        p.set_tuning(tuning);
        let mut out = Vec::new();
        for (f, m) in far_sig.chunks(FRAME).zip(mic.chunks(FRAME)) {
            p.push_render(f, 1);
            p.process_capture(m, &mut out);
        }
        cuts_per_minute(&voice, &out)
    };
    let hold0 = VoiceTuning { gate_hold_ms: 0, ..VoiceTuning::DEFAULT };
    for (name, rt60, wet, level, far, tuning, max) in [
        ("комната", 0.4, 0.2, 1.0, false, VoiceTuning::DEFAULT, 2.0),
        ("гулкая комната", 0.8, 0.3, 1.0, false, VoiceTuning::DEFAULT, 2.0),
        ("гулкая, тихий микрофон", 0.8, 0.3, 0.2, false, VoiceTuning::DEFAULT, 2.0),
        ("гулкая, удержание отсечения 0", 0.8, 0.3, 1.0, false, hold0, 2.0),
        ("собеседник в колонках", 0.4, 0.2, 1.0, true, VoiceTuning::DEFAULT, 8.0),
    ] {
        let cuts = run_room(rt60, wet, level, far, tuning);
        eprintln!("{name}: {cuts:.1} обрывов в минуту");
        assert!(cuts <= max, "{name}: {cuts:.1} обрывов в минуту");
    }
}

/// Уровень речи (дБFS, только кадры громче −45) в куске `[from, to)` секунд от начала выхода.
fn speech_db(out: &[f32], from: f32, to: f32) -> f64 {
    let at = |t: f32| ((t * SR as f32) as usize + NS_DELAY_FRAMES * FRAME).min(out.len());
    let loud: Vec<f64> = out[at(from)..at(to)].chunks(FRAME).map(|c| energy(c) / FRAME as f64).filter(|&p| p > 10f64.powf(-4.5)).collect();
    if loud.is_empty() { -120.0 } else { 10.0 * (loud.iter().sum::<f64>() / loud.len() as f64).log10() }
}

#[test]
fn first_words_from_a_quiet_mic_are_as_loud_as_the_rest() {
    // До 2026-12-23 усиление шло вверх 3 дБ/с, и первые полторы секунды разговора с тихого
    // микрофона (−42…−48 дБFS, обычный для ноутбука) уходили на 6–12 дБ тише остального.
    let base = live_like_speech();
    let clean = 10.0 * (base.chunks(FRAME).map(|c| energy(c) / FRAME as f64).filter(|&p| p > 1e-5).sum::<f64>()
        / base.chunks(FRAME).filter(|c| energy(c) / FRAME as f64 > 1e-5).count() as f64).log10();
    let start = base.chunks(FRAME).position(|c| energy(c) / FRAME as f64 > 1e-4).unwrap() * FRAME;
    let speech = &base[start..(start + SR * 20).min(base.len())];
    let zeros = vec![0.0f32; SR + speech.len()];
    let mut r = Rng(9);
    let noise: Vec<f32> = (0..zeros.len()).map(|_| r.next() * 1.5e-4).collect();
    for want in [-28.0f64, -42.0, -48.0] {
        let g = 10f64.powf((want - clean) / 20.0) as f32;
        let mut mic = noise.clone();
        for (m, v) in mic[SR..].iter_mut().zip(speech) {
            *m += v * g;
        }
        let out = run(AGC, &zeros, &mic);
        let (first, rest) = (speech_db(&out, 1.5, 2.5), speech_db(&out, 8.0, 20.0));
        eprintln!("микрофон {want}: с 0,5 до 1,5 с разговора {first:.1}, дальше {rest:.1} дБFS");
        assert!(first > rest - 2.0, "микрофон {want}: первые слова тише остальных на {:.1} дБ", rest - first);
    }
}

#[test]
fn rustle_before_the_first_words_does_not_make_them_blast() {
    // Быстрый подъём на первых словах не должен разгоняться на клавиатуре и шорохе до речи.
    let base = live_like_speech();
    let start = base.chunks(FRAME).position(|c| energy(c) / FRAME as f64 > 1e-4).unwrap() * FRAME;
    let speech = &base[start..(start + SR * 15).min(base.len())];
    let lead = SR * 4;
    let zeros = vec![0.0f32; lead + speech.len()];
    for (peak, gain) in [(0.0f32, 1.0f32), (0.01, 1.0), (0.05, 1.0), (0.01, 6.0), (0.05, 6.0)] {
        let keys = keyboard(lead, peak, 5);
        let mut r = Rng(9);
        let mut mic: Vec<f32> = (0..zeros.len()).map(|i| r.next() * if (i / (SR / 5)) % 3 == 0 { 1.5e-3 } else { 1.5e-4 }).collect();
        for (m, v) in mic.iter_mut().zip(&keys) {
            *m += v;
        }
        for (m, v) in mic[lead..].iter_mut().zip(speech) {
            *m = (*m + v * gain).clamp(-1.0, 1.0);
        }
        let out = run(AGC, &zeros, &mic);
        let (first, rest) = (speech_db(&out, 4.0, 4.7), speech_db(&out, 10.0, 19.0));
        eprintln!("щелчки {peak} до речи ×{gain}: первые слова {first:.1}, дальше {rest:.1} дБFS");
        assert!(first < rest + 5.0, "первые слова громче остальных на {:.1} дБ", first - rest);
    }
}

#[test]
fn phrase_start_after_long_silence_is_not_eaten() {
    // Начало голоса к концу кадра выглядело щелчком, и затвор съедал первые 10 мс каждой
    // фразы (−30 дБ, начальные согласные). Первая фраза звонка не проверяется: статистика
    // шума ещё не набрана.
    let base = live_like_speech();
    let ph = &base[257 * FRAME..600 * FRAME];
    let fd = |x: &[f32]| -> Vec<f64> { x.chunks(FRAME).map(|c| 10.0 * (energy(c) / FRAME as f64).max(1e-12).log10()).collect() };
    for noise in [-65.0f64, -50.0] {
      for in_db in [-40.0f64, -28.0] {
        let g = 10f64.powf((in_db + 28.0) / 20.0) as f32;
        let mut clean = vec![];
        let mut starts = vec![];
        for _ in 0..3 { clean.extend(std::iter::repeat(0.0f32).take(8 * SR)); starts.push(clean.len() / FRAME); clean.extend(ph.iter().map(|v| v * g)); }
        clean.extend(std::iter::repeat(0.0f32).take(SR));
        let mut r = Rng(9);
        let amp = (10f64.powf(noise / 20.0) * 3f64.sqrt()) as f32;
        let mic: Vec<f32> = clean.iter().map(|s| s + r.next() * amp).collect();
        let zeros = vec![0.0f32; mic.len()];
        let out = run(AGC, &zeros, &mic);
        let (cd, od) = (fd(&clean), fd(&out));
        let d = NS_DELAY_FRAMES;
        let mut line = String::new();
        for &s in &starts {
            let seg = |a: usize, b: usize| { let v: Vec<f64> = (a..b).filter(|&f| cd[f] > in_db - 12.0).map(|f| od[f + d] - cd[f]).collect(); v.iter().sum::<f64>() / v.len().max(1) as f64 };
            let first: Vec<String> = (s..s + 12).map(|f| format!("{:.0}", if cd[f] > in_db - 25.0 { od[f + d] - cd[f] } else { f64::NAN })).collect();
            line += &format!(" | g0-200ms {:+.1} g200-1000 {:+.1} g1-3s {:+.1} first[{}]", seg(s, s + 20), seg(s + 20, s + 100), seg(s + 100, s + 300), first.join(","));
        }
        eprintln!("noise {noise} in {in_db}:{line}");
        for &s in &starts[1..] {
            let first = od[s + d] - cd[s];
            assert!(first > -10.0, "noise {noise} in {in_db}: first frame {first:.0}");
        }
      }
    }
}

// ── тонкая настройка (VoiceTuning) ──────────────────────────────────────────

fn run_tuned(config: VoiceProcessingConfig, tuning: VoiceTuning, mic: &[f32]) -> Vec<f32> {
    let mut p = VoiceProcessor::new(config);
    p.set_tuning(tuning);
    let mut out = Vec::with_capacity(mic.len());
    for chunk in mic.chunks(FRAME) {
        p.process_capture(chunk, &mut out);
    }
    out.resize(mic.len(), 0.0);
    out
}

/// Тишина с редкими щелчками, между ними речь: смесь для проверки затвора.
fn clicks_between_phrases() -> (Vec<f32>, Vec<f32>, impl Fn(usize) -> bool) {
    let fx = fixtures();
    let len = fx.len;
    let segs: Vec<(f32, f32)> = (0..10).map(|k| (k as f32 * 6.0, k as f32 * 6.0 + 3.0)).collect();
    let near = gate(&fx.near, &segs);
    let clicks = keyboard(len, 0.03, 5);
    let mic: Vec<f32> = (0..len).map(|i| near[i] + clicks[i]).collect();
    let pause = move |i: usize| {
        let t = i as f32 / SR as f32;
        t > 1.0 && !segs.iter().any(|&(a, b)| t >= a - 0.05 && t < b + 0.4)
    };
    (mic, near, pause)
}

fn pause_energy(out: &[f32], pause: &dyn Fn(usize) -> bool) -> f64 {
    let d = NS_DELAY_FRAMES * FRAME;
    (0..out.len() - d).filter(|&i| pause(i)).map(|i| (out[i + d] as f64).powi(2)).sum()
}

#[test]
fn default_tuning_is_a_no_op() {
    // Стендовое поведение не должно зависеть от того, звали ли `set_tuning` со значениями по умолчанию.
    let (mic, _, _) = clicks_between_phrases();
    assert_eq!(run(AGC, &vec![0.0; mic.len()], &mic), run_tuned(AGC, VoiceTuning::DEFAULT, &mic));
    // И значения вне диапазона обрезаются, а не ломают обработку.
    let wild = VoiceTuning { ns_strength: 255, gate_enabled: true, gate_sensitivity: 255, gate_hold_ms: 60_000, gate_depth_db: 255, agc_target_dbfs: 100, compression: 255, voice_focus: true };
    let out = run_tuned(AGC, wild, &mic);
    assert!(out.iter().all(|v| v.is_finite() && v.abs() <= 1.0));
}

#[test]
fn gate_setting_controls_how_quiet_the_pauses_are() {
    let (mic, near, pause) = clicks_between_phrases();
    let on = run_tuned(AGC, VoiceTuning::DEFAULT, &mic);
    let off = run_tuned(AGC, VoiceTuning { gate_enabled: false, ..VoiceTuning::DEFAULT }, &mic);
    let shallow = run_tuned(AGC, VoiceTuning { gate_depth_db: 10, ..VoiceTuning::DEFAULT }, &mic);
    let (e_on, e_off, e_shallow) = (pause_energy(&on, &pause), pause_energy(&off, &pause), pause_energy(&shallow, &pause));
    eprintln!("паузы: затвор {e_on:e}, без затвора {e_off:e}, глубина 10 дБ {e_shallow:e}");
    assert!(e_off > e_on * 10.0, "без затвора паузы должны быть заметно громче (≥10 дБ): {e_off:e} против {e_on:e}");
    assert!(e_shallow > e_on * 2.0 && e_shallow <= e_off * 1.01, "мелкий затвор — между: {e_shallow:e}");
    // Речь при выключенном затворе цела.
    let (sim, level) = similarity(&off, &near, 1.0, &|_| true);
    assert!(sim >= 0.7 && level >= -6.0, "речь без затвора: {sim:.3} ({level:+.1} дБ)");
}

#[test]
fn gate_hold_keeps_the_gate_open_after_speech() {
    // Длинное удержание — затвор закрывается позже, хвост после фразы громче.
    let (mic, _, _) = clicks_between_phrases();
    let short = run_tuned(AGC, VoiceTuning { gate_hold_ms: 0, ..VoiceTuning::DEFAULT }, &mic);
    let long = run_tuned(AGC, VoiceTuning { gate_hold_ms: 1500, ..VoiceTuning::DEFAULT }, &mic);
    let d = NS_DELAY_FRAMES * FRAME;
    // Окно после каждой фразы: от 0.4 до 1.4 с после её конца (фразы 0–3, 6–9, … с).
    let tail = |out: &[f32]| -> f64 {
        (0..out.len() - d)
            .filter(|&i| {
                let t = i as f32 / SR as f32;
                let phase = t % 6.0;
                t > 1.0 && (3.4..4.4).contains(&phase)
            })
            .map(|i| (out[i + d] as f64).powi(2))
            .sum()
    };
    let (a, b) = (tail(&short), tail(&long));
    eprintln!("хвост: удержание 0 мс {a:e}, 1500 мс {b:e}");
    assert!(b > a * 2.0, "с удержанием 1.5 с хвост после речи должен звучать: {b:e} против {a:e}");
}

#[test]
fn noise_strength_caps_how_much_noise_is_removed() {
    let fx = fixtures();
    let mut rng = Rng(21);
    let len = fx.len;
    let mut noise: Vec<f32> = (0..len).map(|_| rng.next()).collect();
    scale_to(&mut noise, energy(&fx.near) / 10f64.powf(0.5));
    let mic: Vec<f32> = (0..len).map(|i| fx.near[i] + noise[i]).collect();
    let ce = frame_db(&fx.near);
    let atten = |t: VoiceTuning| -> f64 {
        let out = run_tuned(NS, t, &mic);
        let (mut em, mut eo) = (0.0, 0.0);
        let d = NS_DELAY_FRAMES;
        for f in (SR / FRAME)..ce.len() - d {
            if ce[f.saturating_sub(TAIL_FRAMES)..=f + 1].iter().all(|&v| v < -70.0) {
                em += energy(&mic[f * FRAME..f * FRAME + FRAME]);
                eo += energy(&out[(f + d) * FRAME..(f + d) * FRAME + FRAME]);
            }
        }
        db(em, eo)
    };
    let nogate = |s: u8| VoiceTuning { ns_strength: s, gate_enabled: false, ..VoiceTuning::DEFAULT };
    // Под таким шумом (SNR 5 дБ) шумодав и сам не глубже 30 дБ, так что 50 % (30 дБ) от 100 % не отличается.
    let (full, half, weak, zero) = (atten(nogate(100)), atten(nogate(40)), atten(nogate(20)), atten(nogate(0)));
    eprintln!("ослабление шума: 100 % {full:.1}, 40 % {half:.1}, 20 % {weak:.1}, 0 % {zero:.1} дБ");
    assert!(full > half + 3.0 && half > weak + 3.0 && weak > zero, "сила шумодава не монотонна: {full:.1} {half:.1} {weak:.1} {zero:.1}");
    assert!(half <= 25.0, "потолок 40 % = 24 дБ: {half:.1}");
    assert!(zero < 3.0, "0 % — шумодав ничего не снимает: {zero:.1}");
}

#[test]
fn agc_target_moves_the_speech_level() {
    let base = live_like_speech();
    let zeros = vec![0.0f32; base.len()];
    let level = |t: i8| -> f64 {
        let out = run_tuned(AGC, VoiceTuning { agc_target_dbfs: t, ..VoiceTuning::DEFAULT }, &base);
        let _ = &zeros;
        let d = NS_DELAY_FRAMES;
        let frames: Vec<f64> = out.chunks(FRAME).skip(900 + d).map(|c| 10.0 * (energy(c) / FRAME as f64).max(1e-12).log10()).filter(|&x| x > -45.0).collect();
        10.0 * (frames.iter().map(|x| 10f64.powf(x / 10.0)).sum::<f64>() / frames.len() as f64).log10()
    };
    let (quiet, normal, loud) = (level(-30), level(-24), level(-18));
    eprintln!("уровень речи: цель −30 → {quiet:.1}, −24 → {normal:.1}, −18 → {loud:.1}");
    assert!((quiet + 30.0).abs() <= 3.0 && (normal + 24.0).abs() <= 3.0 && (loud + 18.0).abs() <= 3.0);
    assert!(quiet < normal - 3.0 && normal < loud - 3.0);
}

#[test]
fn ffi_set_tuning_matches_the_rust_api() {
    use zali_messenger_core::audio_processing::*;
    let (mic, _, _) = clicks_between_phrases();
    let tuning = VoiceTuning { ns_strength: 60, gate_enabled: false, gate_sensitivity: 70, gate_hold_ms: 500, gate_depth_db: 20, agc_target_dbfs: -20, compression: 40, voice_focus: false };
    let expected = run_tuned(AGC, tuning, &mic);
    let apm = zali_apm_new(false, true, true);
    let mut got = Vec::new();
    let mut buf = vec![0.0f32; 4096];
    unsafe {
        zali_apm_set_tuning(apm, 60, false, 70, 500, 20, -20, 40, false);
        for chunk in mic.chunks(FRAME) {
            let k = zali_apm_process_capture(apm, chunk.as_ptr(), chunk.len(), buf.as_mut_ptr(), buf.len());
            got.extend_from_slice(&buf[..k]);
        }
        zali_apm_free(apm);
    }
    assert_eq!(got, expected[..got.len()]);
}

/// Метки микрофона сдвинуты относительно меток опорного на `skew_ms` (драйвер ставит метку
/// не там, где мы думаем): опорный приходит без опоздания, а время шкал расходится.
fn run_skewed(config: VoiceProcessingConfig, far: &[f32], mic: &[f32], skew_ms: i64) -> (Vec<f32>, VoiceProcessingStats) {
    let ns = |samples: usize| (samples as i64) * 1_000_000_000 / SR as i64;
    let burst = 10 * SR / 1000;
    let mut p = VoiceProcessor::new(config);
    let mut out = Vec::with_capacity(mic.len());
    let (mut r, mut i) = (0usize, 0usize);
    // Опорный по меткам начинается с 1 с, чтобы сдвиг не уходил в отрицательное время.
    let base = 1_000_000_000i64;
    while i < mic.len() {
        let n = FRAME.min(mic.len() - i);
        while r + burst <= far.len() && r + burst <= i + n {
            p.push_render_at(&far[r..r + burst], 1, base + ns(r));
            r += burst;
        }
        p.process_capture_at(&mic[i..i + n], base + ns(i) + skew_ms * 1_000_000, &mut out);
        i += n;
    }
    let stats = p.stats();
    out.resize(mic.len(), 0.0);
    (out, stats)
}

/// Метки микрофона и опорного расходятся (драйвер ставит их не там): эхо оказывается
/// раньше опорного по меткам, и AEC3 его не находит. Замер сдвига (`EchoProbe`) должен это
/// увидеть и подать опорный раньше — ERLE возвращается, а голос задерживается не дольше
/// самой поправки. Живой Windows 2026-11-28: ERLE ≈ 4 дБ, `delay_ms=0`, `hold_ms=0`.
#[test]
fn echo_before_the_reference_by_timestamps_is_found_by_the_probe() {
    let fx = fixtures();
    let echo = convolve(&fx.far, &room_ir(5.0, 0.6, 0.25, 3));
    let mic: Vec<f32> = echo.iter().zip(&fx.floor).map(|(a, b)| a + b).collect();
    for skew in [-120i64, -80, -40, -20, 0, 40, 120] {
        let (out, st) = run_skewed(AEC, &fx.far, &mic, skew);
        // Замеру нужно 5–6 с, чтобы сойтись; после него ERLE должен быть как при честных метках.
        let (med, min) = erle(&mic, &out, &echo, 8.0);
        eprintln!(
            "сдвиг меток микрофона {skew:+} мс: ERLE {med:.1}/{min:.1} дБ, delay_ms={:?} замер {:?} мс corr {:?} поправка {:.0} мс",
            st.delay_ms, st.echo_lag_ms, st.echo_corr, st.ref_bias_ms
        );
        assert!(med >= 35.0 && min >= 20.0, "сдвиг {skew:+} мс: ERLE медиана {med:.1}, минимум {min:.1} дБ");
        // Поправка не больше нужной: голос не задерживается зря.
        // Эхо впритык или раньше опорного (путь 5 мс + сдвиг < 2 мс) — поправка до 12 мс позже опорного.
        let need = if 5 + skew < 2 { (12 - 5 - skew) as f64 } else { 0.0 };
        assert!(st.ref_bias_ms <= need + 12.0, "сдвиг {skew:+} мс: поправка {:.0} мс при нужной ≈ {need:.0}", st.ref_bias_ms);
    }
}


#[test]
fn loud_and_quiet_stretches_come_out_closer_together() {
    // Голос «не теряется» на фоне игры, когда тихие куски фразы не уходят на 15 дБ ниже громких
    // (жалоба 2026-12-14: «в Discord слышно хорошо»). Полсекунды громко, полсекунды на 16 дБ тише —
    // на выходе разница заметно меньше, а пики не выходят за −1 дБFS.
    let base = live_like_speech();
    let seg = SAMPLE_RATE as usize / 2;
    let mic: Vec<f32> = base.iter().enumerate().map(|(i, s)| if (i / seg) % 2 == 0 { s * 2.5 } else { s * 0.4 }).collect();
    let out = run(AGC, &vec![0.0f32; mic.len()], &mic);
    let (spread_in, spread_out, peak) = spread(&base, &mic, &out);
    eprintln!("разброс громко/тихо: вход {spread_in:.1} дБ, выход {spread_out:.1} дБ, пик {peak:.3}");
    assert!(spread_out < spread_in - 4.0, "компрессор не сближает: {spread_in:.1} → {spread_out:.1}");
    assert!(peak <= 0.9, "пик {peak:.3} выше −1 дБFS");
}

#[test]
fn compression_setting_trades_evenness_for_expression() {
    // «Сжатие голоса» в настройках: 0 % — живая динамика (разброс почти как у входа), 100 % —
    // ровно; уровень речи на цели при любой силе, пики не выше −1 дБFS.
    let base = live_like_speech();
    let seg = SAMPLE_RATE as usize / 2;
    let mic: Vec<f32> = base.iter().enumerate().map(|(i, s)| if (i / seg) % 2 == 0 { s * 2.5 } else { s * 0.4 }).collect();
    let mut spreads = vec![];
    for c in [0u8, 50, 100] {
        let out = run_tuned(AGC, VoiceTuning { compression: c, ..VoiceTuning::DEFAULT }, &mic);
        let (_, spread_out, peak) = spread(&base, &mic, &out);
        let d = NS_DELAY_FRAMES;
        let frames: Vec<f64> = out.chunks(FRAME).skip(900 + d).map(|c| 10.0 * (energy(c) / FRAME as f64).max(1e-12).log10()).filter(|&x| x > -45.0).collect();
        let lvl = 10.0 * (frames.iter().map(|x| 10f64.powf(x / 10.0)).sum::<f64>() / frames.len() as f64).log10();
        eprintln!("сжатие {c} %: разброс {spread_out:.1} дБ, уровень {lvl:.1}, пик {peak:.3}");
        assert!(peak <= 0.9, "сжатие {c}: пик {peak:.3}");
        assert!((lvl + 18.0).abs() <= 3.0, "сжатие {c}: уровень {lvl:.1}");
        spreads.push(spread_out);
    }
    assert!(spreads[0] > spreads[1] + 1.0 && spreads[1] > spreads[2] + 1.0, "сила не монотонна: {spreads:?}");
}

/// Разница уровня громких и тихих полусекунд (вход, выход) и пик выхода.
fn spread(base: &[f32], mic: &[f32], out: &[f32]) -> (f64, f64, f32) {
    let seg = SAMPLE_RATE as usize / 2;
    let d = NS_DELAY_FRAMES * FRAME;
    let level = |x: &[f32], loud: bool, shift: usize| -> f64 {
        let (mut e, mut n) = (0f64, 0usize);
        for i in (SAMPLE_RATE as usize * 9)..mic.len().saturating_sub(shift) {
            if ((i / seg) % 2 == 0) == loud && base[i].abs() > 0.01 {
                e += (x[i + shift] as f64).powi(2);
                n += 1;
            }
        }
        10.0 * (e / n.max(1) as f64).max(1e-12).log10()
    };
    let spread_in = level(mic, true, 0) - level(mic, false, 0);
    let spread_out = level(out, true, d) - level(out, false, d);
    let peak = out.iter().fold(0f32, |m, v| m.max(v.abs()));
    (spread_in, spread_out, peak)
}

/// Доля слышных кадров речи (`clean`), которые на выходе провалились больше чем на 12 дБ
/// против соседних, — «проглоченные» куски по 20 мс и длиннее, %.
fn swallowed(clean: &[f32], out: &[f32], from_s: f32) -> f64 {
    let c = frame_db(&bandpass(clean, 1500.0, 0.4));
    let o = frame_db(&bandpass(out, 1500.0, 0.4));
    let n = c.len().min(o.len());
    let mut sorted = c.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let loud = sorted[sorted.len() * 95 / 100];
    // Сдвиг выхода: шумодав + AEC (0…9 кадров).
    let lag = (0..10usize)
        .map(|l| {
            let idx: Vec<usize> = (100..n - 10).filter(|&f| c[f] > loud - 30.0).collect();
            let a: Vec<f64> = idx.iter().map(|&f| c[f]).collect();
            let b: Vec<f64> = idx.iter().map(|&f| o[f + l].max(-70.0)).collect();
            (l, pearson(&a, &b))
        })
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .unwrap()
        .0;
    let (mut active, mut lost, mut run) = (0usize, 0usize, 0usize);
    for f in (from_s * 100.0) as usize..n - 10 {
        let speech = c[f] > loud - 25.0;
        active += speech as usize;
        let mut near: Vec<f64> = (f.saturating_sub(150)..(f + 150).min(n - 10)).filter(|&k| c[k] > loud - 15.0).map(|k| o[k + lag] - c[k]).collect();
        let dropped = speech && near.len() > 10 && {
            near.sort_by(|a, b| a.total_cmp(b));
            o[f + lag] - c[f] < near[near.len() / 2] - 12.0
        };
        if dropped {
            run += 1;
        } else {
            if run >= 2 {
                lost += run;
            }
            run = 0;
        }
    }
    100.0 * lost as f64 / active.max(1) as f64
}

fn run_stats(far: &[f32], mic: &[f32], mut each: impl FnMut(f32, &VoiceProcessingStats)) -> Vec<f32> {
    let mut p = VoiceProcessor::new(VoiceProcessingConfig::ALL);
    let mut out = Vec::new();
    for (k, (f, m)) in far.chunks_exact(FRAME).zip(mic.chunks_exact(FRAME)).enumerate() {
        let ts = 1_000_000_000 + k as i64 * 10_000_000;
        p.push_render_at(f, 1, ts);
        p.process_capture_at(m, ts, &mut out);
        if k % 50 == 49 {
            each((k + 1) as f32 / 100.0, &p.stats());
        }
    }
    out.resize(mic.len(), 0.0);
    out
}

fn room_noise(len: usize, level: f32) -> Vec<f32> {
    let mut r = Rng(21);
    let mut lp = 0.0f32;
    (0..len).map(|_| { lp += 0.25 * (r.next() - lp); lp * level }).collect()
}

#[test]
fn headphones_do_not_thin_out_near_speech() {
    // Наушники: собеседник говорит, но в микрофон не попадает. Подавитель AEC3 всё равно
    // резал ближнюю речь первые секунды, а затвор и шумодав сидели в режиме «под эхом» —
    // «проглатывания» (стенд 2026-12-22, до `EchoProbe`: 5.4 и 4.5 % кадров речи).
    let fx = fixtures();
    let floor = room_noise(fx.len, 0.004);
    let zeros = vec![0.0f32; fx.len];
    for gain in [0.3f32, 0.08] {
        let near: Vec<f32> = fx.near.iter().map(|v| v * gain).collect();
        let mic: Vec<f32> = near.iter().zip(&floor).map(|(a, b)| a + b).collect();
        let mut free_at = None;
        let out = run_stats(&fx.far, &mic, |t, s| if s.echo_free { free_at.get_or_insert(t); });
        let alone = swallowed(&near, &run_stats(&zeros, &mic, |_, _| {}), 4.0);
        let lost = swallowed(&near, &out, 4.0);
        println!("наушники, речь ×{gain}: эха нет с {free_at:?} с, проглочено {lost:.2} % (без собеседника {alone:.2} %)");
        assert!(free_at.is_some_and(|t| t <= 4.0), "наушники распознаны только к {free_at:?} с");
        assert!(lost <= 1.2, "речь ×{gain}: проглочено {lost:.2} % (без собеседника {alone:.2} %)");
    }
}

#[test]
fn speakers_are_never_taken_for_headphones() {
    // Обратная сторона: пока в микрофоне слышно эхо, мимо AEC3 звук идти не должен — даже
    // если человек говорит поверх собеседника с первой секунды и фильтр AEC3 не сошёлся.
    let fx = fixtures();
    let floor = room_noise(fx.len, 0.004);
    for gain in [0.3f32, 0.1] {
        let echo = convolve(&fx.far, &room_ir(25.0, gain, 0.3, 5));
        let mic: Vec<f32> = (0..fx.len).map(|i| fx.near[i] + echo[i] + floor[i]).collect();
        let (mut free, mut z) = (0u32, f64::MAX);
        run_stats(&fx.far, &mic, |t, s| {
            free += (t > 3.0 && s.echo_free) as u32;
            if s.echo_z > 0.0 { z = z.min(s.echo_z); }
        });
        println!("колонки, эхо ×{gain}: принято за наушники {free} замеров, минимум z {z:.1}");
        assert_eq!(free, 0, "эхо ×{gain}: AEC отпущен при слышном эхе");
    }
}

#[test]
fn switching_from_headphones_to_speakers_brings_the_canceller_back() {
    let fx = fixtures();
    let floor = room_noise(fx.len, 0.004);
    let echo = convolve(&fx.far, &room_ir(25.0, 0.2, 0.3, 5));
    let switch = fx.len / 2;
    let mic: Vec<f32> = (0..fx.len).map(|i| fx.near[i] + floor[i] + if i >= switch { echo[i] } else { 0.0 }).collect();
    let t0 = switch as f32 / SR as f32;
    let (mut before, mut last_free) = (false, 0.0f32);
    run_stats(&fx.far, &mic, |t, s| {
        if t <= t0 { before |= s.echo_free; }
        if t > t0 && s.echo_free { last_free = t - t0; }
    });
    println!("колонки включились на {t0:.0} с: AEC вернулся через {last_free:.1} с");
    assert!(before, "до смены наушники не распознаны");
    assert!(last_free <= 3.0, "AEC вернулся только через {last_free:.1} с");
}

#[test]
fn raw_room_noise_does_not_come_back_next_to_the_voice() {
    // Неровный фон (шорохи, дыхание) и эхо комнаты вокруг голоса. 0.2b128 возвращала из сырого
    // микрофона кадры, вырезанные шумодавом, если рядом голос: рваные куски по 10–30 мс, у
    // собеседников — «жужжание и микрообрывы» (2026-12-23). Мерка — всплески там, где тот же
    // голос без шума уже стих.
    let fx = fixtures();
    let near: Vec<f32> = fx.near.iter().map(|v| v * 0.35).collect();
    let mut r = Rng(77);
    let (mut lp, mut level) = (0.0f32, 1.0f32);
    let mut noise: Vec<f32> = (0..fx.len)
        .map(|i| {
            let w = r.next();
            lp += 0.25 * (w - lp);
            if i % 3600 == 0 {
                level = (r.next() * 1.6).exp();
            }
            (lp + 0.3 * w) * level
        })
        .collect();
    let rms = (energy(&noise) / fx.len as f64).sqrt() as f32;
    noise.iter_mut().for_each(|v| *v *= 0.008 / rms); // −42 дБФS
    let zeros = vec![0.0f32; fx.len];
    let mut total = 0;
    for (name, gain, rt60) in [("сухо", 0.0f32, 0.3f32), ("комната", 0.25, 0.5)] {
        let voice: Vec<f32> = near.iter().zip(convolve(&near, &room_ir(2.0, gain, rt60, 31))).map(|(a, b)| a + b).collect();
        let mic: Vec<f32> = voice.iter().zip(&noise).map(|(a, b)| a + b).collect();
        let clean = frame_db(&run_stats(&zeros, &voice, |_, _| {}));
        let noisy = frame_db(&run_stats(&zeros, &mic, |_, _| {}));
        let n = clean.len().min(noisy.len());
        let near_voice = |f: usize| clean[f.saturating_sub(30)..(f + 30).min(n)].iter().any(|&v| v > -25.0);
        // Именно всплеск — звук вырос там, где без шума он не растёт. Затухающий хвост слова
        // (`SoftTail`) тоже громче чистой записи, но он только спадает.
        let grew = |x: &[f64], f: usize| x[f] - x[f - 3..f].iter().copied().fold(f64::MAX, f64::min);
        let burst = |f: usize| near_voice(f) && clean[f] < -35.0 && noisy[f] > clean[f] + 8.0 && noisy[f] > -38.0 && grew(&noisy, f) > 6.0 && grew(&clean, f) < 3.0;
        let bursts = (200..n).filter(|&f| burst(f) && !burst(f - 1)).count();
        println!("рваный фон рядом с голосом, {name}: {bursts} всплесков");
        total += bursts;
    }
    // 0.2b128 — 12, до неё и сейчас — ни одного.
    assert!(total <= 1, "сырой фон прорывается рядом с голосом: {total} всплесков");
}

#[test]
fn voice_over_loud_speakers_is_not_muted_by_the_echo_guard() {
    // Игра из колонок примерно вровень с голосом: AEC3 вычитает из кадра больше 15 дБ, а речь
    // остаётся. 0.2b128 принимала такой кадр за «остаток эха» и глушила вместе со словом,
    // переключаясь по 100–130 раз в минуту.
    let fx = fixtures();
    let floor = room_noise(fx.len, 0.001);
    let mut r = Rng(5);
    let (mut lp, mut game) = (0.0f32, vec![0.0f32; fx.len]);
    for (i, v) in game.iter_mut().enumerate() {
        let t = i as f32 / SR as f32;
        let chord = [[110.0f32, 164.8, 220.0], [98.0, 146.8, 196.0], [130.8, 196.0, 261.6]][(t / 2.0) as usize % 3];
        let music: f32 = chord.iter().map(|f| (t * f * std::f32::consts::TAU).sin() + 0.4 * (2.0 * t * f * std::f32::consts::TAU).sin()).sum();
        lp += 0.05 * (r.next() - lp);
        let beat = (t * 2.0).fract();
        let shot = if (t * 2.0) as usize % 3 == 0 { r.next() * (-beat * 14.0).exp() * 0.25 } else { 0.0 };
        *v = music * 0.04 + lp * 0.6 + shot;
    }
    let near: Vec<f32> = fx.near.iter().map(|v| v * 0.35).collect();
    let speech = frame_db(&near);
    let mut sorted = speech.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let loud = sorted[sorted.len() * 95 / 100];
    for enr in [-4.0f64, 2.0] {
        for (name, far) in [("игра", &game), ("собеседник", &fx.far)] {
            let mut echo = convolve(far, &room_ir(25.0, 0.5, 0.3, 9));
            scale_to(&mut echo, energy(&near) * 10f64.powf(enr / 10.0));
            let mic: Vec<f32> = (0..fx.len).map(|i| near[i] + echo[i] + floor[i]).collect();
            let mut p = VoiceProcessor::new(VoiceProcessingConfig::ALL);
            let mut out = Vec::new();
            let (mut muted, mut total, mut toggles, mut before, mut was) = (0u32, 0u32, 0u32, 0u64, false);
            for (k, (f, m)) in far.chunks_exact(FRAME).zip(mic.chunks_exact(FRAME)).enumerate() {
                let ts = 1_000_000_000 + k as i64 * 10_000_000;
                p.push_render_at(f, 1, ts);
                p.process_capture_at(m, ts, &mut out);
                let caught = p.stats().echo_residual_frames;
                let now = caught > before;
                before = caught;
                // Кадр AEC3 выходит на кадр позже входа.
                if k > 300 && speech[k - 1] > loud - 25.0 {
                    total += 1;
                    muted += now as u32;
                    toggles += (now != was) as u32;
                }
                was = now;
            }
            let share = 100.0 * muted as f64 / total as f64;
            let per_min = toggles as f64 * 6000.0 / total as f64;
            println!("{name}, эхо {enr:+} дБ к голосу: заглушено {share:.1} % речи, {per_min:.0} переключений в минуту");
            assert!(share <= 15.0 && per_min <= 40.0, "{name} {enr:+} дБ: заглушено {share:.1} % речи, {per_min:.0} переключений в минуту");
        }
    }
}

/// Как `run_render_reference` в Windows: пакеты вывода по 10 мс приходят на `LAG_MS` позже меток,
/// в тишине их нет вовсе, пустую очередь поток видит сразу. → (выход, худшее отставание, мс).
fn run_loopback(far: &[f32], mic: &[f32], playing: &dyn Fn(usize) -> bool, idle_aware: bool) -> (Vec<f32>, f64) {
    const LAG_MS: i64 = 20;
    let base = 1_000_000_000i64;
    let mut p = VoiceProcessor::new(VoiceProcessingConfig::ALL);
    let mut idle = RenderIdle::default();
    let (mut out, mut worst) = (Vec::with_capacity(mic.len()), 0usize);
    for k in 0..mic.len() / FRAME {
        // Кадр микрофона k снят целиком в момент (k+1)*10 мс.
        let now = base + (k as i64 + 1) * 10_000_000;
        let packet = k as i64 - LAG_MS / 10;
        if packet >= 0 && playing(packet as usize) {
            let at = packet as usize * FRAME;
            let ts = base + packet * 10_000_000;
            idle.packet(ts + 10_000_000, now);
            p.push_render_at(&far[at..at + FRAME], 1, ts);
        } else if let (true, Some(until)) = (idle_aware, idle.empty(now)) {
            p.render_quiet_until(until);
        }
        p.process_capture_at(&mic[k * FRAME..(k + 1) * FRAME], base + k as i64 * 10_000_000, &mut out);
        if k > 100 {
            worst = worst.max((k + 1) * FRAME - out.len());
        }
    }
    out.resize(mic.len(), 0.0);
    (out, worst as f64 * 1000.0 / SR as f64)
}

#[test]
fn pauses_in_the_output_do_not_stall_the_mic() {
    // Звук из колонок то есть, то нет: на каждой паузе микрофон ждал опорный 120 мс и потом
    // отдавал накопленное пачкой — у собеседника дыра и рывок.
    let fx = fixtures();
    // Играет 700 мс, молчит 500 мс.
    let playing = |f: usize| f % 120 < 70;
    let far: Vec<f32> = fx.far.iter().enumerate().map(|(i, &v)| if playing(i / FRAME) { v } else { 0.0 }).collect();
    let echo = convolve(&far, &room_ir(20.0, 0.5, 0.25, 3));
    let mic: Vec<f32> = echo.iter().zip(&fx.floor).map(|(a, b)| a + b).collect();
    let (out_blind, blind) = run_loopback(&far, &mic, &playing, false);
    let (med_blind, min_blind) = erle(&mic, &out_blind, &echo, 3.0);
    let (out, aware) = run_loopback(&far, &mic, &playing, true);
    let (med, min) = erle(&mic, &out, &echo, 3.0);
    println!("паузы вывода: микрофон отстаёт до {blind:.0} мс вслепую, {aware:.0} мс — зная о тишине; ERLE {med:.1}/{min:.1} дБ (вслепую {med_blind:.1}/{min_blind:.1})");
    assert!(blind >= 110.0, "стенд больше не воспроизводит ожидание: {blind:.0} мс");
    assert!(aware <= 60.0, "на паузе вывода микрофон ждёт {aware:.0} мс");
    // Нули вместо ещё не пришедшего опорного впустили бы эхо: знание о тишине не должно стоить ничего.
    assert!(med >= med_blind - 1.0 && min >= min_blind - 1.0, "эхо после пауз: {med:.1}/{min:.1} дБ против {med_blind:.1}/{min_blind:.1}");
}

/// Дробный сдвиг: `x` в момент `i * ratio` (окно sinc на 32 отсчёта).
fn resampled(x: &[f32], ratio: f64, len: usize) -> Vec<f32> {
    use std::f64::consts::PI;
    (0..len)
        .map(|i| {
            let p = i as f64 * ratio;
            let base = p.floor() as i64;
            (-15..=16i64)
                .filter_map(|j| x.get(usize::try_from(base + j).ok()?).map(|&v| (j, v)))
                .map(|(j, v)| {
                    let z = PI * (j as f64 - (p - base as f64));
                    let sinc = if z.abs() < 1e-9 { 1.0 } else { z.sin() / z };
                    v as f64 * sinc * (0.5 + 0.5 * (z / 16.5).cos())
                })
                .sum::<f64>() as f32
        })
        .collect()
}

#[test]
fn clock_drift_and_jittery_stamps_do_not_bring_the_echo_back() {
    // Колонки и микрофон — разные устройства: их кварцы расходятся, а метки времени драйверы
    // ставят с дрожанием. До `Reference` это превращалось в скачки опорного по 10 мс, а
    // детектор наушников терял пик и пускал эхо мимо AEC3 (−15…−40 дБFS в звонке).
    let fx = fixtures();
    let floor = room_noise(fx.len, 0.001);
    let ns = |samples: f64| (samples * 1e9 / SR as f64) as i64;
    let base = 1_000_000_000i64;
    for (ppm, jitter_ms) in [(0.0f64, 1.5f64), (100.0, 0.5), (-300.0, 0.0)] {
        let ratio = 1.0 + ppm * 1e-6;
        let echo = convolve(&resampled(&fx.far, ratio, fx.len), &room_ir(20.3, 0.3, 0.3, 11));
        let mic: Vec<f32> = echo.iter().zip(&floor).map(|(a, b)| a + b).collect();
        let mut p = VoiceProcessor::new(VoiceProcessingConfig::ALL);
        let mut rng = Rng(5);
        let (mut out, mut r, mut free) = (Vec::with_capacity(mic.len()), 0usize, 0u32);
        for i in (0..fx.len / FRAME * FRAME).step_by(FRAME) {
            while r + FRAME <= fx.len && (r + FRAME) as f64 / ratio <= (i + FRAME) as f64 {
                let ts = base + ns(r as f64 / ratio) + (rng.next() as f64 * jitter_ms * 1e6) as i64;
                p.push_render_at(&fx.far[r..r + FRAME], 1, ts);
                r += FRAME;
            }
            p.process_capture_at(&mic[i..i + FRAME], base + ns(i as f64), &mut out);
            free += (i > 3 * SR && p.stats().echo_free) as u32;
        }
        out.resize(mic.len(), 0.0);
        let (med, min) = erle(&mic, &out, &echo, 3.0);
        let st = p.stats();
        println!("часы {ppm:+} ppm, дрожание {jitter_ms} мс: ERLE {med:.1}/{min:.1} дБ, замер {:.0} ppm, мимо AEC {free}", st.ref_drift_ppm);
        assert!(med >= 40.0 && min >= 25.0, "часы {ppm:+} ppm, дрожание {jitter_ms} мс: ERLE медиана {med:.1}, минимум {min:.1} дБ");
        assert_eq!(free, 0, "часы {ppm:+} ppm, дрожание {jitter_ms} мс: эхо принято за наушники");
        assert!((st.ref_drift_ppm - ppm).abs() < 40.0, "расхождение часов {ppm:+} ppm, замер {:.0}", st.ref_drift_ppm);
    }
}

#[test]
fn stereo_echo_is_cancelled_channel_by_channel() {
    // Левый и правый динамики доходят до микрофона разными путями: пока опорный сводился в
    // моно, различия каналов (музыка, игра) из микрофона не вычитались вовсе.
    let fx = fixtures();
    let left: Vec<f32> = fx.far.clone();
    let right: Vec<f32> = (0..fx.len).map(|i| fx.near[(i + 2 * SR) % fx.len] * 0.8).collect();
    let mut echo = convolve(&left, &room_ir(20.0, 0.3, 0.2, 7));
    for (e, r) in echo.iter_mut().zip(convolve(&right, &room_ir(21.0, 0.3, 0.2, 13))) {
        *e += r;
    }
    let mic: Vec<f32> = echo.iter().zip(&fx.floor).map(|(a, b)| a + b).collect();
    let linear = |downmix: bool| {
        let mut p = VoiceProcessor::new(AEC);
        let (mut out, mut sum, mut n) = (Vec::new(), 0.0, 0u32);
        for i in (0..fx.len / FRAME * FRAME).step_by(FRAME) {
            let ts = i as i64 * 1_000_000_000 / SR as i64;
            let st: Vec<f32> = (i..i + FRAME)
                .flat_map(|k| if downmix { [(left[k] + right[k]) / 2.0; 2] } else { [left[k], right[k]] })
                .collect();
            p.push_render_at(&st, 2, ts);
            p.process_capture_at(&mic[i..i + FRAME], ts, &mut out);
            if i > 4 * SR {
                sum += p.stats().erle_db.unwrap_or(0.0);
                n += 1;
            }
        }
        sum / n as f64
    };
    let (mono, stereo) = (linear(true), linear(false));
    println!("разные каналы: фильтр вычитает {stereo:.1} дБ, по смеси в моно — {mono:.1} дБ");
    assert!(stereo >= mono + 4.0, "стерео {stereo:.1} дБ, моно {mono:.1} дБ");
}

/// Разговор по 4 с: говорю я | говорит собеседник | говорим оба, и так три раза. Колонки
/// громкие и хрипят. `music` — уровень музыки в тех же колонках.
/// Возвращает (доля слышных собеседнику кадров его собственного голоса, доля пропавших кадров
/// моей речи, пока говорим оба), %.
fn talk_in_turns(music: Option<f32>) -> (f64, f64) {
    let fx = fixtures();
    let turn = 4 * SR;
    let len = 9 * turn;
    // Последняя треть секунды — пауза между репликами.
    let turns = |x: &[f32], silent: usize, level: f32| -> Vec<f32> {
        let rms = (energy(x) / x.len() as f64).sqrt() as f32;
        (0..len).map(|i| if i / turn % 3 == silent || i % turn > turn - SR / 3 { 0.0 } else { x[i % fx.len] * level / rms }).collect()
    };
    let (near, far) = (turns(&fx.near, 1, 0.03), turns(&fx.far, 0, 0.1));
    let mut rng = Rng(5);
    let mut hiss = 0.0f32;
    let playing: Vec<f32> = far
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let t = i as f32 / SR as f32;
            let root = [110.0, 98.0, 130.8][(t / 2.0) as usize % 3];
            let chord: f32 = [1.0, 1.5, 2.0, 2.52].iter().map(|k| (t * root * k * std::f32::consts::TAU).sin()).sum();
            hiss += 0.05 * (rng.next() - hiss);
            let beat = rng.next() * (-(t * 2.0).fract() * 14.0).exp();
            f + music.unwrap_or(0.0) * (0.35 * chord + 2.0 * hiss + beat)
        })
        .collect();
    let speaker: Vec<f32> = playing.iter().map(|x| ((x * 3.0 + 0.05).tanh() - 0.05f32.tanh()) / 3.0).collect();
    let echo = convolve(&speaker, &room_ir(25.0, 0.5, 0.35, 9));
    let noise = room_noise(len, 0.0016);
    let mic: Vec<f32> = (0..len).map(|i| near[i] + echo[i] + noise[i]).collect();
    let out = frame_db(&run_stats(&playing, &mic, |_, _| {}));
    let voice = frame_db(&near);
    let (mut heard, mut far_frames, mut lost, mut both) = (0u32, 0u32, 0u32, 0u32);
    for f in 0..len / FRAME - 5 {
        let (part, at) = (f / 400 % 3, f % 400);
        // Шумодав и AEC3 держат звук 3–4 кадра.
        let level = out[f + 3].max(out[f + 4]);
        if part == 1 && (10..360).contains(&at) {
            far_frames += 1;
            heard += (level > -45.0) as u32;
        } else if part == 2 && voice[f] > -36.0 {
            both += 1;
            lost += (level < -36.0) as u32;
        }
    }
    (100.0 * heard as f64 / far_frames as f64, 100.0 * lost as f64 / both as f64)
}

/// 0.2b129, «у меня очень большое эхо»: после каждой фразы человека в тишине сторож отходил на
/// 3 с, и начало ответа собеседника возвращалось ему эхом.
#[test]
fn a_reply_after_my_phrase_does_not_come_back_as_echo() {
    let (heard, lost) = talk_in_turns(None);
    println!("по очереди: эхо слышно {heard:.1} % кадров, вдвоём пропало речи {lost:.1} %");
    assert!(heard < 0.5, "собеседник слышит себя в {heard:.1} % кадров");
    assert!(lost < 16.0, "когда говорят оба, пропадает {lost:.1} % речи");
}

/// Эхо вычитается, а не глушится вместе со всем: речь поверх громкой музыки из колонок цела.
#[test]
fn speech_over_loud_music_is_kept_and_the_music_is_not_sent_back() {
    let (heard, lost) = talk_in_turns(Some(0.06));
    println!("под музыку: эхо слышно {heard:.1} % кадров, вдвоём пропало речи {lost:.1} %");
    assert!(heard < 1.0, "собеседник слышит себя в {heard:.1} % кадров");
    assert!(lost < 20.0, "когда говорят оба, пропадает {lost:.1} % речи");
}

// ── чужой голос на фоне и короткие звуки (VoiceFocus) ───────────────────────

const FOCUS_OFF: VoiceTuning = VoiceTuning { voice_focus: false, ..VoiceTuning::DEFAULT };

/// Запись по кругу, `secs` секунд.
fn looped(x: &[f32], secs: usize) -> Vec<f32> {
    x.iter().copied().cycle().take(secs * SR).collect()
}

/// Человек у микрофона (−28 дБFS) говорит по 6 с через 4 с; за спиной без остановки говорит
/// диктор в телевизоре, на `under` дБ тише.
fn talk_under_tv(secs: usize, under: f64) -> (Vec<f32>, Vec<f32>, impl Fn(f32) -> bool) {
    let talks = |t: f32| t % 10.0 < 6.0;
    let voice: Vec<f32> = looped(&live_like_speech(), secs).iter().enumerate().map(|(i, v)| if talks(i as f32 / SR as f32) { *v } else { 0.0 }).collect();
    let mut tv = convolve(&looped(&fixtures().far, secs), &room_ir(9.0, 0.4, 0.45, 5));
    let level = |x: &[f32]| { let on: Vec<f64> = x.chunks(FRAME).map(energy).filter(|&e| e / FRAME as f64 > 1e-7).collect(); on.iter().sum::<f64>() / on.len().max(1) as f64 };
    let g = (level(&voice) / level(&tv) * 10f64.powf(-under / 10.0)).sqrt() as f32;
    tv.iter_mut().for_each(|v| *v *= g);
    (voice, tv, talks)
}

fn mixed(parts: &[&[f32]]) -> Vec<f32> {
    let floor = room_noise(parts[0].len(), 0.0006);
    (0..parts[0].len()).map(|i| floor[i] + parts.iter().map(|p| p[i]).sum::<f32>()).collect()
}

/// Средний уровень выхода (дБFS) по тем секундам, где верно `on`.
fn level_where(out: &[f32], on: impl Fn(f32) -> bool) -> f64 {
    let mut sum = (0.0, 0usize);
    for (k, c) in out.chunks_exact(FRAME).skip(NS_DELAY_FRAMES).enumerate() {
        if on(k as f32 / 100.0) {
            sum = (sum.0 + energy(c), sum.1 + FRAME);
        }
    }
    10.0 * (sum.0 / sum.1.max(1) as f64).max(1e-12).log10()
}

#[test]
fn a_tv_voice_behind_the_speaker_is_not_sent() {
    // «У человека на фоне телевизор — нужно, чтобы его голос игнорировался» (2026-12-23). Для
    // шумодава диктор — речь, а автоусиление подтягивало его в паузах: −14 дБ превращались в −5.
    let (voice, tv, talks) = talk_under_tv(60, 14.0);
    let mic = mixed(&[&voice, &tv]);
    let (on, off) = (run_tuned(AGC, VoiceTuning::DEFAULT, &mic), run_tuned(AGC, FOCUS_OFF, &mic));
    // Доказательства копятся за первые три фразы; дальше телевизора быть не должно.
    let pause = |t: f32| t > 30.0 && !talks(t) && t % 10.0 > 6.6 && t % 10.0 < 9.8;
    let speech = |t: f32| t > 30.0 && talks(t);
    let (tv_on, tv_off) = (level_where(&on, pause) - level_where(&on, speech), level_where(&off, pause) - level_where(&off, speech));
    let own = level_where(&on, speech) - level_where(&off, speech);
    eprintln!("телевизор в паузах относительно голоса: было {tv_off:.1} дБ, стало {tv_on:.1} дБ; свой голос {own:+.1} дБ");
    assert!(tv_off > -12.0, "сцена не та: телевизор и так не слышен ({tv_off:.1} дБ)");
    assert!(tv_on < -30.0, "телевизор слышен: {tv_on:.1} дБ от голоса");
    assert!(own > -1.5, "свой голос стал тише: {own:+.1} дБ");
}

#[test]
fn quiet_speech_of_the_same_person_is_not_taken_for_background() {
    // Один человек: сначала говорит громко, потом вполголоса, потом чередует. Второго голоса нет,
    // и глушить тихую речь нельзя, хотя по громкости горбов тоже два.
    let secs = 60;
    let quieter = |t: f32| if t < 15.0 { 1.0 } else if t < 35.0 { 0.25 } else if t % 6.0 < 3.0 { 1.0 } else { 0.25 };
    let voice: Vec<f32> = looped(&live_like_speech(), secs).iter().enumerate().map(|(i, v)| v * quieter(i as f32 / SR as f32)).collect();
    let mic = mixed(&[&voice]);
    let (on, off) = (run_tuned(AGC, VoiceTuning::DEFAULT, &mic), run_tuned(AGC, FOCUS_OFF, &mic));
    let own = level_where(&on, |t| quieter(t) < 1.0 && t > 15.0) - level_where(&off, |t| quieter(t) < 1.0 && t > 15.0);
    let (lost_on, lost_off) = (swallowed(&voice, &on, 2.0), swallowed(&voice, &off, 2.0));
    eprintln!("тихая речь {own:+.1} дБ, проглочено {lost_off:.1} → {lost_on:.1} %");
    assert!(own > -1.0, "тихая речь приглушена: {own:+.1} дБ");
    assert!(lost_on < lost_off + 2.0, "проглочено {lost_off:.1} → {lost_on:.1} %");
}

#[test]
fn a_person_who_moved_away_is_heard_again() {
    // Человек отодвинулся: его голос стал как телевизор по громкости. Навсегда замолчать он не может.
    let (voice, mut tv, _) = talk_under_tv(70, 14.0);
    let moved = 40.0;
    let voice: Vec<f32> = voice.iter().enumerate().map(|(i, v)| if i as f32 / SR as f32 > moved { v * 0.2 } else { *v }).collect();
    tv.iter_mut().enumerate().for_each(|(i, v)| if i as f32 / SR as f32 > moved { *v = 0.0 });
    let mic = mixed(&[&voice, &tv]);
    let (on, off) = (run_tuned(AGC, VoiceTuning::DEFAULT, &mic), run_tuned(AGC, FOCUS_OFF, &mic));
    let later = |t: f32| t > 55.0 && t % 10.0 < 6.0;
    let own = level_where(&on, later) - level_where(&off, later);
    eprintln!("через 15 с после того, как отодвинулся: {own:+.1} дБ");
    assert!(own > -3.0, "голос остался приглушённым: {own:+.1} дБ");
}

#[test]
fn short_quiet_grunts_are_muted_but_short_replies_are_not() {
    // «Чтобы не было мелких кряхтений»: 100 мс голосового звука на 15 дБ тише речи посреди тишины.
    // Короткий ответ обычной громкости («да», 250 мс) при этом остаётся.
    let secs = 48;
    let base = live_like_speech();
    // Самый громкий гласный записи.
    let at = (0..base.len() / FRAME - 25).max_by(|&a, &b| energy(&base[a * FRAME..(a + 10) * FRAME]).total_cmp(&energy(&base[b * FRAME..(b + 10) * FRAME]))).unwrap_or(0) * FRAME;
    let sound = |ms: usize, g: f32| -> Vec<f32> {
        let n = ms * SR / 1000;
        base[at..at + n].iter().enumerate().map(|(i, v)| v * g * (i.min(n - i) as f32 / (0.01 * SR as f32)).min(1.0)).collect()
    };
    let mut mic = room_noise(secs * SR, 0.0006);
    let mut put = |t: f32, x: &[f32]| { let s = (t * SR as f32) as usize; x.iter().enumerate().for_each(|(i, v)| mic[s + i] += v) };
    put(0.0, &base[..12 * SR]);
    let (grunt, reply) = (sound(100, 0.18), sound(250, 0.7));
    let grunts: Vec<f32> = (0..8).map(|k| 14.0 + 4.0 * k as f32).collect();
    grunts.iter().for_each(|&t| { put(t, &grunt); put(t + 2.0, &reply) });
    let (on, off) = (run_tuned(AGC, VoiceTuning::DEFAULT, &mic), run_tuned(AGC, FOCUS_OFF, &mic));
    let near = |shift: f32, len: f32| { let g = grunts.clone(); move |t: f32| g.iter().any(|&s| t >= s + shift && t < s + shift + len) };
    let grunt_cut = level_where(&on, near(0.0, 0.1)) - level_where(&off, near(0.0, 0.1));
    let reply_cut = level_where(&on, near(2.0, 0.25)) - level_where(&off, near(2.0, 0.25));
    eprintln!("кряхтение {:.1} дБFS → {grunt_cut:+.1} дБ, короткий ответ {reply_cut:+.1} дБ", level_where(&off, near(0.0, 0.1)));
    assert!(grunt_cut < -12.0, "кряхтение слышно: {grunt_cut:+.1} дБ");
    assert!(reply_cut > -1.0, "короткий ответ приглушён: {reply_cut:+.1} дБ");
}

#[test]
fn switching_voice_focus_off_brings_the_room_back_without_a_jump() {
    let (voice, tv, _) = talk_under_tv(46, 14.0);
    let mic = mixed(&[&voice, &tv]);
    let mut p = VoiceProcessor::new(AGC);
    let (mut out, mut muted) = (Vec::new(), 0);
    for (k, c) in mic.chunks_exact(FRAME).enumerate() {
        if k == 3800 {
            muted = p.stats().background_frames;
            p.set_tuning(FOCUS_OFF);
        }
        p.process_capture(c, &mut out);
    }
    assert!(muted > 200, "сцена не та: телевизор не глушился ({muted} кадров)");
    assert_eq!(p.stats().background_frames, muted, "выключенный узел продолжает глушить");
    assert!(p.stats().background_cut_dbfs.is_none());
    let step = out[3790 * FRAME..3830 * FRAME].windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0f32, f32::max);
    assert!(step < 0.1, "щелчок при выключении: {step:.3}");
}
