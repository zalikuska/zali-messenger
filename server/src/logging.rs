//! Журнал сервера: формат, разделение по файлам, приглушение повторов.
//!
//! Без `ZALI_LOG_DIR` всё идёт в stdout одним потоком, как раньше (под systemd —
//! в файл юнита), но без цветовых escape-кодов, если stdout не терминал.
//!
//! С `ZALI_LOG_DIR=<каталог>` журнал делится на три файла, каждый с суточной
//! ротацией (`<имя>.ГГГГ-ММ-ДД.log`, хранится `ZALI_LOG_KEEP_DAYS`, по умолчанию 14):
//!
//! * `server` — события сервера (`RUST_LOG`, по умолчанию `zali_server=info`), без
//!   строк доступа;
//! * `access` — по строке на КАЖДЫЙ HTTP-запрос: метод, путь, статус, время,
//!   IP, пользователь, request_id;
//! * `errors` — только WARN и ERROR из всего сервера: открыл — и сразу видно,
//!   что было не так, без тысяч строк нормальной работы.
//!
//! stdout при этом получает только ERROR — чтобы падение было видно и в
//! `journalctl`/файле юнита, но без дублирования всего журнала.
//!
//! Строка доступа в общий поток (без `ZALI_LOG_DIR`) попадает, только если запрос
//! закончился ошибкой (≥ 400) или шёл дольше `SLOW_REQUEST_MS`: раньше каждый
//! запрос писал две строки INFO, и опрос клиентов раз в несколько секунд забивал
//! журнал так, что в нём нельзя было найти ничего.

use std::collections::HashMap;
use std::io::IsTerminal;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tracing_subscriber::filter::{filter_fn, EnvFilter, LevelFilter};
use tracing_subscriber::prelude::*;

/// Цель (`target`) строк доступа — по ней их отделяет фильтр.
pub(crate) const ACCESS_TARGET: &str = "access";
/// Запрос дольше этого — медленный: его строка доступа видна и без `access`-файла.
pub(crate) const SLOW_REQUEST_MS: u128 = 1000;
const DEFAULT_FILTER: &str = "zali_server=info,access=info,tower_http=warn,sqlx=warn";

pub fn init() {
    init_subscriber();
    install_panic_hook();
}

/// Паника в обработчике или фоновой задаче раньше уходила только в stderr — без
/// времени, без запроса, мимо errors-файла. Теперь — ERROR в журнал (с местом,
/// потоком и id запроса из текущего спана), затем штатный вывод как прежде.
fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "<не строка>".to_string());
        let location = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let thread = std::thread::current().name().unwrap_or("?").to_string();
        tracing::error!(%location, %thread, "PANIC: {message}");
        previous(info);
    }));
}

fn init_subscriber() {
    // RUST_LOG, заданный до разделения журналов (`zali_server=info,tower_http=warn`), не знает
    // цели `access` — и строки доступа об ошибках молча пропали бы. Добавляем её сами.
    // То же для медленных SQL (`sqlx=warn`, см. init_db в lib.rs).
    let filter = || match std::env::var("RUST_LOG").ok().filter(|v| !v.trim().is_empty()) {
        Some(mut v) => {
            if !v.contains(ACCESS_TARGET) {
                v.push_str(&format!(",{ACCESS_TARGET}=info"));
            }
            if !v.contains("sqlx") {
                v.push_str(",sqlx=warn");
            }
            EnvFilter::try_new(&v).unwrap_or_else(|_| EnvFilter::new(DEFAULT_FILTER))
        }
        None => EnvFilter::new(DEFAULT_FILTER),
    };
    let dir = std::env::var("ZALI_LOG_DIR").ok().map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
    let Some(dir) = dir else {
        tracing_subscriber::registry()
            .with(
                tracing_subscriber::fmt::layer()
                    .with_ansi(std::io::stdout().is_terminal())
                    .with_filter(filter()),
            )
            .init();
        return;
    };

    let keep = std::env::var("ZALI_LOG_KEEP_DAYS")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(14);
    let rolling = |name: &str| {
        tracing_appender::rolling::Builder::new()
            .rotation(tracing_appender::rolling::Rotation::DAILY)
            .filename_prefix(name)
            .filename_suffix("log")
            .max_log_files(keep)
            .build(&dir)
    };
    let (server_file, access_file, errors_file) = match (rolling("server"), rolling("access"), rolling("errors")) {
        (Ok(s), Ok(a), Ok(e)) => (s, a, e),
        _ => {
            // Каталог недоступен — не терять журнал: всё в stdout, как без ZALI_LOG_DIR.
            tracing_subscriber::registry()
                .with(tracing_subscriber::fmt::layer().with_ansi(false).with_filter(filter()))
                .init();
            tracing::error!(dir = %dir, "ZALI_LOG_DIR недоступен — журнал идёт в stdout");
            return;
        }
    };
    let is_access = |meta: &tracing::Metadata<'_>| meta.target() == ACCESS_TARGET;

    tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_writer(server_file)
                .with_filter(filter())
                .with_filter(filter_fn(move |meta| !is_access(meta))),
        )
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_target(false)
                .with_writer(access_file)
                .with_filter(filter_fn(move |meta| is_access(meta))),
        )
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_writer(errors_file)
                // Спаны — любого уровня: иначе у WARN из обработчика пропадал бы контекст
                // запроса (id, путь), ради которого errors-файл и открывают.
                .with_filter(filter_fn(|meta| meta.is_span() || *meta.level() <= tracing::Level::WARN)),
        )
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(std::io::stdout().is_terminal())
                .with_filter(LevelFilter::ERROR),
        )
        .init();
    tracing::info!(dir = %dir, keep_days = keep, "журнал: server/access/errors");
}

/// `debug!`, если `quiet` (периодическое: keepalive, опрос), иначе `info!` — у `tracing`
/// уровень обязан быть константой, поэтому выбор — веткой.
macro_rules! debug_or_info {
    ($quiet:expr, $($arg:tt)+) => {
        if $quiet {
            tracing::debug!($($arg)+)
        } else {
            tracing::info!($($arg)+)
        }
    };
}
pub(crate) use debug_or_info;

/// Слот «кто сделал запрос»: middleware кладёт его в расширения запроса до
/// обработчика, извлекатель авторизации (auth.rs) заполняет, а строка доступа
/// читает после ответа.
#[derive(Clone, Default)]
pub(crate) struct RequestUser(Arc<Mutex<Option<String>>>);

impl RequestUser {
    pub(crate) fn set(&self, username: &str) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = Some(username.to_string());
        }
    }

    pub(crate) fn get(&self) -> String {
        self.0.lock().ok().and_then(|slot| slot.clone()).unwrap_or_default()
    }
}

/// Записать пользователя запроса в его слот (если middleware его положил).
pub(crate) fn note_user(extensions: &axum::http::Extensions, username: &str) {
    if let Some(slot) = extensions.get::<RequestUser>() {
        slot.set(username);
    }
}

/// Приглушение повторов одного и того же предупреждения. `Some(n)` — писать сейчас
/// (n — сколько таких же было подавлено с прошлой записи), `None` — промолчать.
/// Ключ — «что + от кого» (например, `jwt:<ip>`): один клиент с протухшим токеном,
/// опрашивающий сервер раз в 4 с, раньше давал сотни одинаковых строк в минуту.
pub(crate) fn throttled(key: &str, window: Duration) -> Option<u64> {
    static SEEN: OnceLock<Mutex<HashMap<String, (Instant, u64)>>> = OnceLock::new();
    let map = SEEN.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut map) = map.lock() else { return Some(0) };
    let now = Instant::now();
    if map.len() > 10_000 {
        map.retain(|_, (at, _)| now.duration_since(*at) < window);
    }
    match map.get_mut(key) {
        Some((at, suppressed)) if now.duration_since(*at) < window => {
            *suppressed += 1;
            None
        }
        Some(entry) => {
            let repeats = entry.1;
            *entry = (now, 0);
            Some(repeats)
        }
        None => {
            map.insert(key.to_string(), (now, 0));
            Some(0)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeats_are_counted_and_released_after_the_window() {
        let key = "test:throttle";
        let window = Duration::from_millis(50);
        assert_eq!(throttled(key, window), Some(0));
        assert_eq!(throttled(key, window), None);
        assert_eq!(throttled(key, window), None);
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(throttled(key, window), Some(2), "после окна — сколько было подавлено");
        assert_eq!(throttled("test:other", window), Some(0), "другой ключ — свой счёт");
    }
}
