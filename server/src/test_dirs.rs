//! Временные каталоги тестов. Всё, что создаёт один тестовый процесс, лежит в одной папке
//! `$TMPDIR/zali-test-run-<pid>` и удаляется при выходе из него: раньше каждый тест оставлял
//! свою папку с базой, и на машине разработчика их накопилось на 10 ГБ.
//!
//! Один файл на unit-тесты (`mod test_dirs` в lib.rs) и интеграционные (`tests/common`).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

const PREFIX: &str = "zali-test-run-";
/// Прогон, убитый по Ctrl-C или таймауту, за собой не убирает — его папку снесёт следующий.
const ABANDONED_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

static ROOT: OnceLock<PathBuf> = OnceLock::new();

/// Новый путь внутри папки прогона. Саму подпапку не создаёт — это делает тот, кто пишет.
pub fn test_dir(label: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    root().join(format!("{label}-{}", NEXT.fetch_add(1, Ordering::Relaxed)))
}

fn root() -> &'static Path {
    ROOT.get_or_init(|| {
        let temp = std::env::temp_dir();
        remove_abandoned(&temp);
        let root = temp.join(format!("{PREFIX}{}", std::process::id()));
        // PID мог достаться от убитого прогона — его базы этому не нужны.
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("create test root dir");
        remove_at_exit();
        root
    })
}

fn remove_abandoned(temp: &Path) {
    let Ok(entries) = std::fs::read_dir(temp) else { return };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(PREFIX) {
            continue;
        }
        let age = entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        if age.is_some_and(|age| age > ABANDONED_AFTER) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// `atexit`, а не `Drop`: пути раздаются десяткам тестов, которые идут параллельно и не знают,
/// кто из них последний. Обработчик срабатывает и при успехе, и при упавших тестах.
#[cfg(unix)]
fn remove_at_exit() {
    extern "C" fn remove_root() {
        let Some(root) = ROOT.get() else { return };
        // Потоки SQLite могут ещё дописывать `-wal` — тогда вторая попытка.
        for _ in 0..5 {
            if std::fs::remove_dir_all(root).is_ok() || !root.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    // SAFETY: обработчик не паникует и не трогает ничего, кроме `ROOT` и файловой системы.
    unsafe {
        libc::atexit(remove_root);
    }
}

#[cfg(not(unix))]
fn remove_at_exit() {}
