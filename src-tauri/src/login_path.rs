//! PATH of the user's login shell. An app started from Finder only gets the short macOS default, so
//! commands that depend on PATH wait here until the shell has answered or ran out of time.

use std::io::{BufRead, BufReader, Read};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

const MARKER: &str = "__STASIUN_PATH__";
const LIMIT: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct LoginPath {
    value: OnceLock<String>,
    /// Set once no better value is coming: the shell answered, ended, failed, or was stopped.
    settled: Mutex<bool>,
    changed: Condvar,
}

/// System tools run by their absolute path, such as the ones that open the database, start at once.
/// `env` is the exception: it looks programs up in PATH.
pub fn needed_by(program: &str) -> bool {
    program == "/usr/bin/env" || !(program.starts_with("/bin/") || program.starts_with("/usr/bin/"))
}

impl LoginPath {
    pub fn get(&self) -> Option<&str> {
        self.value.get().map(String::as_str)
    }

    /// Blocks until the lookup settles, which takes at most its time limit.
    pub fn wait(&self) {
        let settled = self.settled.lock().unwrap();
        drop(self.changed.wait_while(settled, |settled| !*settled).unwrap());
    }

    fn settle(&self) {
        *self.settled.lock().unwrap() = true;
        self.changed.notify_all();
    }

    /// Runs `shell`, prepared by the caller, in the background and reads its PATH.
    pub fn load(self: &Arc<Self>, shell: Command) {
        self.load_within(shell, LIMIT);
    }

    fn load_within(self: &Arc<Self>, mut shell: Command, limit: Duration) {
        shell
            .args(["-ilc", &format!(r#"/usr/bin/printf '\n{MARKER}%s\n' "$PATH""#)])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        // A session of its own keeps the interactive shell away from a terminal and lets the whole group be
        // stopped.
        unsafe {
            shell.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let Ok(mut child) = shell.spawn() else { return self.settle() };
        let group = child.id() as i32;
        let output = child.stdout.take().unwrap();
        let state = self.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(output).take(1024 * 1024).lines().map_while(Result::ok) {
                if let Some(value) = line.strip_prefix(MARKER).filter(|value| !value.is_empty()) {
                    let _ = state.value.set(value.into());
                    state.settle();
                }
            }
            // Settled before the shell is reaped, so the timer below never signals a reused PID.
            state.settle();
            let _ = child.wait();
        });
        let state = self.clone();
        std::thread::spawn(move || {
            let settled = state.settled.lock().unwrap();
            let (mut settled, _) = state.changed.wait_timeout_while(settled, limit, |settled| !*settled).unwrap();
            if !*settled {
                unsafe { libc::kill(-group, libc::SIGKILL) };
                *settled = true;
                state.changed.notify_all();
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{needed_by, LoginPath};
    use std::process::Command;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// Stands in for a login shell: `sh` runs the script and ignores the `-ilc` arguments after it.
    fn shell(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script, "shell"]);
        command
    }

    #[test]
    fn waits_for_the_path_of_a_slow_shell() {
        let path = Arc::new(LoginPath::default());
        path.load_within(shell(r"sleep 1; printf '\n__STASIUN_PATH__/mock/bin\n'"), Duration::from_secs(10));
        path.wait();
        assert_eq!(path.get(), Some("/mock/bin"));
    }

    #[test]
    fn gives_up_on_a_shell_that_hangs() {
        let path = Arc::new(LoginPath::default());
        let started = Instant::now();
        path.load_within(shell("sleep 20"), Duration::from_millis(300));
        path.wait();
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(path.get(), None);
    }

    #[test]
    fn only_tools_that_ignore_path_start_at_once() {
        for program in ["/usr/bin/sqlite3", "/bin/mkdir", "/usr/bin/stat"] {
            assert!(!needed_by(program), "{program}");
        }
        for program in ["/usr/bin/env", "/opt/homebrew/bin/claude", "/Users/a/.local/bin/codex"] {
            assert!(needed_by(program), "{program}");
        }
    }
}
