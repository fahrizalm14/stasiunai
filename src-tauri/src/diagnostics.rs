//! Crash records and the "previous run did not end normally" marker, kept in ~/.stasiunai/logs.
//! The lines have the same shape as the ones of the UI log. Nothing leaves the computer.
use serde::Serialize;
use std::ffi::CString;
use std::fs;
use std::io::Write;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

const FILE: &str = "native.jsonl";
const OLD_FILE: &str = "native.1.jsonl";
const MARKER: &str = "running.marker";
const MAX_BYTES: u64 = 64 * 1024;
const MESSAGE_LIMIT: usize = 400;
const TOKEN_PREFIXES: [&str; 8] = ["sk-", "ghp_", "gho_", "ghs_", "github_pat_", "AKIA", "xoxb-", "eyJ"];

/// What is known about a run that left its marker behind. A crash, a force quit and a power cut
/// all look like this; `crashed` is true only when a panic was recorded during that run.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousExit {
    started_at: String,
    crashed: bool,
}

pub struct Session {
    logs: PathBuf,
    previous: Mutex<Option<PreviousExit>>,
}

impl Session {
    /// Call only from the instance that owns the data folder.
    pub fn start(home: &Path) -> Self {
        let logs = home.join(".stasiunai").join("logs");
        let _ = fs::create_dir_all(&logs);
        let previous = read_previous(&logs);
        let _ = fs::write(logs.join(MARKER), utc_time(SystemTime::now()));
        install_panic_hook(logs.clone(), home.to_string_lossy().into_owned());
        clear_marker_on_terminate(&logs.join(MARKER));
        Session { logs, previous: Mutex::new(previous) }
    }

    /// The normal way out: the next start stays quiet.
    pub fn finish(&self) {
        record(&self.logs, "info", "app-close", None, None);
        let _ = fs::remove_file(self.logs.join(MARKER));
    }
}

/// Answered once, so reloading the page does not announce it again.
#[tauri::command]
pub fn app_previous_exit(session: State<'_, Session>) -> Option<PreviousExit> {
    session.previous.lock().unwrap().take()
}

fn read_previous(logs: &Path) -> Option<PreviousExit> {
    let started_at = fs::read_to_string(logs.join(MARKER)).ok()?.trim().to_string();
    let crashed = [FILE, OLD_FILE].iter().any(|name| {
        fs::read_to_string(logs.join(name)).unwrap_or_default().lines().any(|line| {
            let Ok(entry) = serde_json::from_str::<serde_json::Value>(line) else { return false };
            entry["event"] == "panic" && entry["time"].as_str().is_some_and(|time| time >= started_at.as_str())
        })
    });
    Some(PreviousExit { started_at, crashed })
}

static MARKER_PATH: OnceLock<CString> = OnceLock::new();

extern "C" fn terminated(number: libc::c_int) {
    // Only async-signal-safe calls are allowed here.
    if let Some(path) = MARKER_PATH.get() {
        unsafe { libc::unlink(path.as_ptr()) };
    }
    unsafe {
        libc::signal(number, libc::SIG_DFL);
        libc::raise(number);
    }
}

/// SIGTERM is how macOS stops the background host at logout or when its launch agent is removed.
fn clear_marker_on_terminate(marker: &Path) {
    if let Ok(path) = CString::new(marker.as_os_str().as_bytes()) {
        let _ = MARKER_PATH.set(path);
        unsafe { libc::signal(libc::SIGTERM, terminated as *const () as libc::sighandler_t) };
    }
}

fn install_panic_hook(logs: PathBuf, home: String) {
    let next = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info.payload();
        let message = payload
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
            .unwrap_or("panic");
        let location = info
            .location()
            .map(|at| format!("{}:{}:{}", at.file().replace(&home, "~"), at.line(), at.column()));
        record(&logs, "error", "panic", Some(&redact(message, &home)), location.as_deref());
        next(info);
    }));
}

/// First line only, without the home folder, tokens or quoted prose.
fn redact(message: &str, home: &str) -> String {
    let line = message.lines().next().unwrap_or("").replace(home, "~");
    let unquoted: String = line
        .split('"')
        .enumerate()
        .map(|(index, part)| if index % 2 == 1 && part.contains(' ') { "…" } else { part })
        .collect::<Vec<_>>()
        .join("\"");
    unquoted
        .split(' ')
        .map(|word| if TOKEN_PREFIXES.iter().any(|prefix| word.contains(prefix)) { "[disensor]" } else { word })
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MESSAGE_LIMIT)
        .collect()
}

/// Best effort: a failure to write is ignored.
fn record(logs: &Path, level: &str, event: &str, message: Option<&str>, stack: Option<&str>) {
    let path = logs.join(FILE);
    if fs::metadata(&path).is_ok_and(|meta| meta.len() > MAX_BYTES) {
        let _ = fs::rename(&path, logs.join(OLD_FILE));
    }
    let mut entry = serde_json::json!({
        "time": utc_time(SystemTime::now()),
        "level": level,
        "area": "app",
        "event": event,
        "version": env!("CARGO_PKG_VERSION"),
    });
    if let Some(message) = message {
        entry["message"] = message.into();
    }
    if let Some(stack) = stack {
        entry["stack"] = stack.into();
    }
    if let Ok(mut file) = fs::OpenOptions::new().append(true).create(true).open(path) {
        let _ = file.write_all(format!("{entry}\n").as_bytes());
    }
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ`, the same text JavaScript's `toISOString` writes.
fn utc_time(time: SystemTime) -> String {
    let elapsed = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let seconds = elapsed.as_secs();
    // Days since 1970 to a calendar date, counting years from March so leap days come last.
    let days = (seconds / 86_400) as i64 + 719_468;
    let era = days / 146_097;
    let day_of_era = days - era * 146_097;
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let march_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * march_month + 2) / 5 + 1;
    let month = if march_month < 10 { march_month + 3 } else { march_month - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        seconds / 3600 % 24,
        seconds / 60 % 60,
        seconds % 60,
        elapsed.subsec_millis()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn writes_javascript_style_times() {
        let at = |millis| utc_time(UNIX_EPOCH + Duration::from_millis(millis));
        assert_eq!(at(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(at(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(at(1_798_761_599_999), "2026-12-31T23:59:59.999Z");
    }

    #[test]
    fn redacts_panic_messages() {
        let message = redact("open /Users/a/x sk-ant-123 \"isi berkas rahasia\"\nbaris dua", "/Users/a");
        assert_eq!(message, "open ~/x [disensor] \"…\"");
    }

    #[test]
    fn a_marker_left_behind_is_reported_and_a_normal_exit_is_not() {
        let home = std::env::temp_dir().join(format!("stasiun-diagnostics-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let take = |session: &Session| session.previous.lock().unwrap().take();

        let first = Session::start(&home);
        assert!(take(&first).is_none());
        assert!(take(&Session::start(&home)).is_some_and(|exit| !exit.crashed));

        let _ = std::thread::spawn(|| panic!("panic buatan")).join();
        let after_panic = Session::start(&home);
        assert!(take(&after_panic).is_some_and(|exit| exit.crashed));

        after_panic.finish();
        assert!(take(&Session::start(&home)).is_none());
        fs::remove_dir_all(&home).unwrap();
    }
}
