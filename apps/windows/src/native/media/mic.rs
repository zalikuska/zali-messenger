//! Микрофон: WASAPI shared (роль `eConsole`), 48 кГц моно f32 → `VoiceProcessor`
//! (AEC3 → DeepFilterNet3 → AGC2) → кадры по 20 мс. Опорный сигнал эхоподавления — loopback
//! устройства, в которое играет звонок, в соседнем потоке (`loopback::run_render_reference`).

use super::com::{now_us, ComGuard};
use super::format::{audio_frame, FrameHeader, Processing, Tuning};
use super::hub::StartContext;
use super::loopback::{run_render_reference, sleep_unless_stopped, WasapiCapture};
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use zali_messenger_core::audio_processing::{VoiceProcessingConfig, VoiceProcessor, VoiceTuning};

/// 20 мс при 48 кГц: вдвое меньше общих буферов WebView2, чем по 10 мс, а задержка
/// та же, что у Opus-кадра WebRTC.
const BLOCK: usize = 960;
const STATS_EVERY: Duration = Duration::from_secs(10);

static PROCESSING: Mutex<Processing> = Mutex::new(Processing::ALL);
static PROCESSING_GEN: AtomicU64 = AtomicU64::new(0);
static TUNING: Mutex<Tuning> = Mutex::new(Tuning::DEFAULT);

pub fn current_tuning() -> Tuning {
    TUNING.lock().map(|t| *t).unwrap_or(Tuning::DEFAULT)
}

/// Тонкая настройка страницы (`options.tuning`) — тоже на лету: поколение общее с `set_processing`.
pub fn set_tuning(value: Tuning) {
    if let Ok(mut guard) = TUNING.lock() {
        *guard = value;
    }
    PROCESSING_GEN.fetch_add(1, Ordering::AcqRel);
}

pub fn current_processing() -> Processing {
    PROCESSING.lock().map(|p| *p).unwrap_or(Processing::ALL)
}

/// `set_processing` страницы — применяется к идущему микрофону на лету.
pub fn set_processing(value: Processing) {
    if let Ok(mut guard) = PROCESSING.lock() {
        *guard = value;
    }
    PROCESSING_GEN.fetch_add(1, Ordering::AcqRel);
}

fn to_tuning(t: Tuning) -> VoiceTuning {
    VoiceTuning {
        ns_strength: t.ns_strength,
        gate_enabled: t.gate_enabled,
        gate_sensitivity: t.gate_sensitivity,
        gate_hold_ms: t.gate_hold_ms,
        gate_depth_db: t.gate_depth_db,
        agc_target_dbfs: t.agc_target_dbfs,
        compression: t.compression,
        voice_focus: t.voice_focus,
    }
}

fn to_config(p: Processing) -> VoiceProcessingConfig {
    VoiceProcessingConfig { echo_cancellation: p.aec, noise_suppression: p.ns, auto_gain: p.agc }
}

pub fn run(ctx: StartContext) {
    let _com = ComGuard::new();
    set_processing(Processing::from_start_options(&ctx.options, current_processing()));
    set_tuning(Tuning::from_options(&ctx.options, current_tuning()));
    super::devices::set_call_speaker(&ctx.options);
    let mut processing = current_processing();
    let mut seen_gen = PROCESSING_GEN.load(Ordering::Acquire);

    let processor = Arc::new(Mutex::new({
        let mut p = VoiceProcessor::new(to_config(processing));
        p.set_tuning(to_tuning(current_tuning()));
        p
    }));
    let reference_ok = Arc::new(AtomicBool::new(false));
    let reference_stop = Arc::new(AtomicBool::new(false));
    {
        let processor = Arc::clone(&processor);
        let quiet = Arc::clone(&processor);
        let reference_ok = Arc::clone(&reference_ok);
        let stop = Arc::clone(&reference_stop);
        let _ = std::thread::Builder::new().name("zali-media-mic-ref".into()).spawn(move || {
            run_render_reference(
                stop,
                move |samples, channels, ts_ns| {
                    if let Ok(mut p) = processor.lock() {
                        // По меткам: опорный приходит из своего потока позже микрофона —
                        // обработчик сам дождётся его перед кадром (см. core `Reference`).
                        p.push_render_at(samples, channels, ts_ns);
                    }
                },
                move |until_ns| {
                    if let Ok(mut p) = quiet.lock() {
                        p.render_quiet_until(until_ns);
                    }
                },
                move |ok| reference_ok.store(ok, Ordering::Release),
            );
        });
    }

    // Человек сам выбрал микрофон Bluetooth-гарнитуры (prefs.js, bluetoothMic).
    let allow_bluetooth = ctx.options["allowBluetoothMic"].as_bool().unwrap_or(false);
    let mut announced = false;
    let mut raw: Vec<f32> = Vec::with_capacity(4800);
    let mut processed: Vec<f32> = Vec::with_capacity(4800);
    let mut seq: u32 = 0;
    let mut anchor_us = 0u64;
    let mut sent_samples: u64 = 0;
    let mut last_stats = Instant::now();
    let mut reopen_attempts = 0u32;
    let mut raw_peak = 0f32;
    let mut zero_since: Option<Instant> = None;
    let mut zero_warned = false;

    'device: while !ctx.stopped() {
        let opened = super::devices::capture_device(&ctx.device_id, allow_bluetooth).and_then(|choice| {
            let device = choice.device;
            let capture = WasapiCapture::open_endpoint(&device, 1, false)?;
            capture.start()?;
            tracing::info!("[ZALI][WIN] media mic opened raw={}", capture.raw);
            let info = json!({
                "bluetoothHandsfree": super::devices::is_bluetooth_handsfree(&device),
                "mixHz": super::devices::endpoint_mix_hz(&device),
                "replacedBluetoothMic": choice.replaced,
            });
            Ok((capture, super::devices::friendly_name(&device), super::devices::device_id(&device), info))
        });
        let (capture, label, device_id, device_info) = match opened {
            Ok(v) => v,
            Err(error) => {
                if !announced {
                    ctx.fail_win(&error, "микрофон");
                    break 'device;
                }
                // Устройство по умолчанию пропало посреди звонка — ждём новое по умолчанию.
                reopen_attempts += 1;
                if !ctx.device_id.is_empty() || reopen_attempts > 20 {
                    ctx.ended("device-lost");
                    break 'device;
                }
                sleep_unless_stopped(ctx.stop_flag(), 500);
                continue 'device;
            }
        };
        reopen_attempts = 0;
        if !announced {
            let (render_name, render_hz) = super::devices::default_render_info();
            tracing::info!("[ZALI][WIN] media mic «{label}» {device_info}; вывод по умолчанию «{render_name}» {render_hz} Гц");
            ctx.started(json!({
                "codec": "pcm-f32", "label": label, "deviceId": device_id,
                "bluetoothHandsfree": device_info["bluetoothHandsfree"],
                "mixHz": device_info["mixHz"],
                "replacedBluetoothMic": device_info["replacedBluetoothMic"],
                "renderDevice": render_name, "renderHz": render_hz,
            }));
            announced = true;
            anchor_us = now_us();
        } else {
            tracing::info!("[ZALI][WIN] media mic reopened on {label}");
        }

        while !ctx.stopped() {
            raw.clear();
            let raw_ts = match capture.read(20, &mut raw) {
                Ok(ts) => ts,
                Err(error) => {
                    tracing::warn!("[ZALI][WIN] media mic read failed: {error}");
                    // Явно выбранное устройство отключили — поток кончился; устройство по
                    // умолчанию — переоткрываем (новое по умолчанию).
                    if !ctx.device_id.is_empty() {
                        ctx.ended("device-lost");
                        break 'device;
                    }
                    sleep_unless_stopped(ctx.stop_flag(), 300);
                    continue 'device;
                }
            };
            let gen = PROCESSING_GEN.load(Ordering::Acquire);
            if gen != seen_gen {
                seen_gen = gen;
                processing = current_processing();
                if let Ok(mut p) = processor.lock() {
                    p.set_config(to_config(processing));
                    p.set_tuning(to_tuning(current_tuning()));
                }
            }
            if !raw.is_empty() {
                let peak = raw.iter().fold(0f32, |m, s| m.max(s.abs()));
                raw_peak = raw_peak.max(peak);
                if peak > 0.0 {
                    zero_since = None;
                } else if zero_since.get_or_insert_with(Instant::now).elapsed() >= Duration::from_secs(5) && !zero_warned {
                    // Ровный ноль с устройства — не тишина в комнате (у той есть шум), а
                    // запрет доступа: «Конфиденциальность → Микрофон → Разрешить классическим
                    // приложениям» выключено — WASAPI открывается без ошибки и отдаёт нули;
                    // либо выбран вход, в который ничего не подключено. Собеседник слышит
                    // тишину, хотя пакеты идут (Mac: rxLevel=0.000, 2026-11-22).
                    zero_warned = true;
                    tracing::warn!("[ZALI][WIN] media mic digital silence on {label}: check Windows privacy → microphone access for desktop apps");
                    ctx.events.emit(json!({ "event": "warn", "stream": ctx.stream, "code": "mic_digital_silence", "device": label }));
                }
                if let Ok(mut p) = processor.lock() {
                    p.process_capture_at(&raw, raw_ts.unwrap_or_else(super::loopback::qpc_now_ns), &mut processed);
                }
            }
            while processed.len() >= BLOCK {
                // Метка времени — по счёту отсчётов (ровная), с перепривязкой к часам,
                // если разошлись больше чем на 200 мс (провал устройства, пауза потока).
                let by_samples = anchor_us + sent_samples * 1_000_000 / 48_000;
                let now = now_us();
                if by_samples.abs_diff(now) > 200_000 {
                    anchor_us = now;
                    sent_samples = 0;
                }
                let ts = anchor_us + sent_samples * 1_000_000 / 48_000;
                let frame = audio_frame(&FrameHeader::audio(ctx.stream, ts, 1, seq), &processed[..BLOCK]);
                processed.drain(..BLOCK);
                seq = seq.wrapping_add(1);
                sent_samples += BLOCK as u64;
                // Звук не прореживаем, но и не копим без конца, если окно встало.
                if ctx.frames.pending() < 50 && !ctx.frames.send(frame) {
                    break 'device;
                }
            }
            if last_stats.elapsed() >= STATS_EVERY {
                last_stats = Instant::now();
                let stats = processor.lock().map(|p| p.stats()).unwrap_or_default();
                let mut value = serde_json::to_value(&stats).unwrap_or_else(|_| json!({}));
                value["source"] = json!("windows-wasapi");
                value["aec"] = json!(processing.aec);
                value["ns"] = json!(processing.ns);
                value["agc"] = json!(processing.agc);
                value["reference"] = json!(reference_ok.load(Ordering::Acquire));
                value["device"] = json!(label);
                // Пик сырого сигнала устройства за окно (до обработки): 0 — устройство отдаёт нули.
                value["raw_peak_dbfs"] = json!(if raw_peak > 0.0 { (20.0 * raw_peak.log10() * 10.0).round() / 10.0 } else { -200.0 });
                // Раз в 10 с странице (там кольцо отчёта), в файл — раз в минуту.
                if let Some(skipped) = crate::native::log_every("mic-stats", crate::native::LOG_EVERY) {
                    tracing::info!("[ZALI][WIN] media mic stats {label} raw_peak={raw_peak:.4}{}", crate::native::skipped_note(skipped));
                }
                raw_peak = 0.0;
                ctx.events.emit(json!({ "event": "stats", "stream": ctx.stream, "processing": value }));
            }
        }
        break 'device;
    }
    reference_stop.store(true, Ordering::Release);
    ctx.finish();
}
