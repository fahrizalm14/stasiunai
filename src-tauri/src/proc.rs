//! Processes: absolute path, argument array, no shell, own process group, output over a Channel.
use crate::{login_path, Fail, Host};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{ipc::Channel, State, Webview};

/// Time for the remaining output after a timeout kill; a process outside the group may hold the pipes forever.
const DRAIN_GRACE: Duration = Duration::from_millis(500);

/// A pipe that reads as ended once `stop` is set, so its reader can close it while another process still
/// holds the other end. Without `stop` it is a plain blocking pipe.
struct Stoppable<P> {
    pipe: P,
    stop: Option<Arc<AtomicBool>>,
}

impl<P: Read + AsRawFd> Read for Stoppable<P> {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        let Some(stop) = &self.stop else { return self.pipe.read(into) };
        loop {
            if stop.load(Ordering::SeqCst) {
                return Ok(0);
            }
            let mut fd = libc::pollfd { fd: self.pipe.as_raw_fd(), events: libc::POLLIN, revents: 0 };
            match unsafe { libc::poll(&mut fd, 1, 50) } {
                0 => {}
                ready if ready < 0 => return Err(std::io::Error::last_os_error()),
                _ => return self.pipe.read(into),
            }
        }
    }
}

pub struct Proc {
    /// Page that started it; a reloaded page loses its processes.
    owner: String,
    pid: i32,
    stdin: Mutex<Option<ChildStdin>>,
    done: Mutex<bool>,
}

#[derive(Default)]
pub struct Procs {
    next: AtomicU32,
    map: Mutex<HashMap<u32, Arc<Proc>>>,
}

impl Procs {
    fn get(&self, id: u32) -> Option<Arc<Proc>> {
        self.map.lock().unwrap().get(&id).cloned()
    }

    pub fn kill_owned(&self, owner: &str) {
        for proc in self.map.lock().unwrap().values().filter(|proc| proc.owner == owner) {
            let _ = signal(proc, libc::SIGKILL);
        }
    }

    pub fn groups(&self) -> Vec<i32> {
        self.map.lock().unwrap().values().map(|proc| proc.pid).collect()
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", rename_all = "lowercase")]
pub enum Output {
    Stdout { data: String },
    Stderr { data: String },
    Truncated,
    Exit { code: Option<i32>, signal: Option<String> },
}

#[derive(Serialize)]
pub struct Started {
    id: u32,
    pid: i32,
}

fn signal(proc: &Proc, number: i32) -> std::io::Result<()> {
    let done = proc.done.lock().unwrap();
    if *done {
        return Ok(());
    }
    if unsafe { libc::kill(-proc.pid, number) } < 0 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ESRCH) {
            return Err(error);
        }
    }
    Ok(())
}

fn signal_name(number: i32) -> String {
    match number {
        libc::SIGTERM => "SIGTERM".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGINT => "SIGINT".into(),
        libc::SIGHUP => "SIGHUP".into(),
        other => format!("SIG{other}"),
    }
}

/// Read a pipe and emit valid UTF-8 only; a character split between reads waits for its last byte.
pub(crate) fn pump(mut pipe: impl Read, mut emit: impl FnMut(String)) {
    let mut pending: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let count = match pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        pending.extend_from_slice(&chunk[..count]);
        let mut text = String::new();
        let mut consumed = 0;
        while consumed < pending.len() {
            let rest = &pending[consumed..];
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    text.push_str(valid);
                    consumed = pending.len();
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    text.push_str(std::str::from_utf8(&rest[..valid]).unwrap());
                    consumed += valid;
                    if let Some(bad) = error.error_len() {
                        text.push(char::REPLACEMENT_CHARACTER);
                        consumed += bad;
                    } else {
                        break;
                    }
                }
            }
        }
        pending.drain(..consumed);
        if !text.is_empty() {
            emit(text);
        }
    }
    if !pending.is_empty() {
        emit(String::from_utf8_lossy(&pending).into_owned());
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn proc_spawn(
    webview: Webview,
    gate: State<'_, Host>,
    cmd: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    timeout: Option<u64>,
    output_limit: Option<usize>,
    on_event: Channel<Output>,
) -> Result<Started, Fail> {
    if !Path::new(&cmd).is_absolute() {
        return Err(Fail::new("EINVAL", "Path perintah harus absolut."));
    }
    if login_path::needed_by(&cmd) {
        // Off the async workers, so commands that need no PATH keep starting meanwhile.
        let path = gate.path.clone();
        tauri::async_runtime::spawn_blocking(move || path.wait()).await
            .map_err(|error| Fail::new("EIO", &error.to_string()))?;
    }
    let mut command = Command::new(&cmd);
    command.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0);
    gate.configure(&mut command);
    if let Some(cwd) = cwd {
        command.current_dir(gate.expand(&cwd));
    }
    if let Some(env) = env {
        command.envs(env);
    }
    let mut child = command.spawn()?;
    let pid = child.id() as i32;
    let id = gate.procs.next.fetch_add(1, Ordering::SeqCst) + 1;
    let proc = Arc::new(Proc { owner: webview.label().into(), pid, stdin: Mutex::new(child.stdin.take()), done: Mutex::new(false) });
    gate.procs.map.lock().unwrap().insert(id, proc.clone());

    let (stdout, stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let procs = gate.procs.clone();
    let limit = output_limit.unwrap_or(16 * 1024 * 1024).min(16 * 1024 * 1024);
    let (finished, completion) = mpsc::channel();
    let timeout = timeout.filter(|ms| *ms > 0);
    let stop = timeout.map(|_| Arc::new(AtomicBool::new(false)));
    if let (Some(ms), Some(stop)) = (timeout, stop.clone()) {
        let process = proc.clone();
        std::thread::spawn(move || {
            if completion.recv_timeout(Duration::from_millis(ms)) == Err(mpsc::RecvTimeoutError::Timeout) {
                let _ = signal(&process, libc::SIGKILL);
                if completion.recv_timeout(DRAIN_GRACE) == Err(mpsc::RecvTimeoutError::Timeout) {
                    stop.store(true, Ordering::SeqCst);
                }
            }
        });
    }
    let stdout = Stoppable { pipe: stdout, stop: stop.clone() };
    let stderr = Stoppable { pipe: stderr, stop: stop.clone() };
    let out = on_event.clone();
    let err = on_event.clone();
    let readers = [
        std::thread::spawn(move || stream(stdout, out, limit, |data| Output::Stdout { data })),
        std::thread::spawn(move || stream(stderr, err, limit, |data| Output::Stderr { data })),
    ];
    std::thread::spawn(move || {
        // Keep the group addressable until inherited pipes close, even if the leader exited.
        for reader in readers {
            let _ = reader.join();
        }
        let status = loop {
            let mut done = proc.done.lock().unwrap();
            match child.try_wait() {
                Ok(None) => {
                    drop(done);
                    std::thread::sleep(Duration::from_millis(10));
                }
                result => {
                    *done = true;
                    break result.ok().flatten();
                }
            }
        };
        let _ = finished.send(());
        procs.map.lock().unwrap().remove(&id);
        let abandoned = stop.is_some_and(|stop| stop.load(Ordering::SeqCst));
        let (code, signal) = match status {
            // The leader may have exited by itself; the call still ended because of the timeout.
            _ if abandoned => (None, Some(signal_name(libc::SIGKILL))),
            Some(status) => (status.code(), status.signal().map(signal_name)),
            None => (None, None),
        };
        let _ = on_event.send(Output::Exit { code, signal });
    });
    Ok(Started { id, pid })
}

#[tauri::command]
pub async fn proc_write(gate: State<'_, Host>, id: u32, data: String) -> Result<(), Fail> {
    let proc = gate.procs.get(id).ok_or_else(|| Fail::new("EPIPE", "Proses sudah berhenti."))?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut stdin = proc.stdin.lock().unwrap();
        let pipe = stdin.as_mut().ok_or_else(|| Fail::new("EPIPE", "Masukan proses sudah ditutup."))?;
        pipe.write_all(data.as_bytes())?;
        pipe.flush()?;
        Ok(())
    }).await.map_err(|error| Fail::new("EIO", &error.to_string()))?
}

#[tauri::command]
pub async fn proc_end(gate: State<'_, Host>, id: u32) -> Result<(), Fail> {
    if let Some(proc) = gate.procs.get(id) {
        tauri::async_runtime::spawn_blocking(move || {
            proc.stdin.lock().unwrap().take();
        }).await.map_err(|error| Fail::new("EIO", &error.to_string()))?;
    }
    Ok(())
}

#[tauri::command(async)]
pub fn proc_kill(gate: State<'_, Host>, id: u32, signal: String) -> Result<(), Fail> {
    let number = match signal.as_str() {
        "SIGTERM" => libc::SIGTERM,
        "SIGKILL" => libc::SIGKILL,
        "SIGINT" => libc::SIGINT,
        "SIGHUP" => libc::SIGHUP,
        _ => return Err(Fail::new("EINVAL", "Sinyal tidak dikenal.")),
    };
    if let Some(proc) = gate.procs.get(id) {
        self::signal(&proc, number)?;
    }
    Ok(())
}

fn stream(pipe: impl Read, channel: Channel<Output>, limit: usize, event: impl Fn(String) -> Output) {
    let mut room = limit;
    let mut truncated = false;
    pump(pipe, |data| {
        if truncated {
            return;
        }
        let end = data.char_indices()
            .scan(room, |left, (offset, character)| {
                *left = left.checked_sub(character.len_utf16())?;
                Some(offset + character.len_utf8())
            })
            .last()
            .unwrap_or(0);
        if end > 0 {
            let text = &data[..end];
            room -= text.encode_utf16().count();
            let _ = channel.send(event(text.into()));
        }
        if end < data.len() {
            truncated = true;
            let _ = channel.send(Output::Truncated);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{pump, Stoppable};
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    struct Bytes<'a>(&'a [u8]);

    impl Read for Bytes<'_> {
        fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
            self.0.read(&mut into[..1])
        }
    }

    #[test]
    fn decodes_split_scalars_and_replaces_invalid_or_incomplete_utf8() {
        let mut result = String::new();
        pump(Bytes(b"a\xf0\x9f\x8e\xa8\xffb\xe2\x82"), |text| result.push_str(&text));
        assert_eq!(result, "a🎨�b�");
    }

    #[test]
    fn a_stopped_pipe_ends_while_its_writer_is_still_open() {
        let (reader, mut writer) = std::process::Command::new("/bin/cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .map(|mut child| (child.stdout.take().unwrap(), (child.stdin.take().unwrap(), child)))
            .unwrap();
        writer.0.write_all(b"partial").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(200));
            flag.store(true, Ordering::SeqCst);
        });
        let mut result = String::new();
        pump(Stoppable { pipe: reader, stop: Some(stop) }, |text| result.push_str(&text));
        assert_eq!(result, "partial");
        drop(writer.0);
        writer.1.wait().unwrap();
    }
}
