//! Processes: absolute path, argument array, no shell, own process group, output over a Channel.
use crate::{Fail, Gate};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{ipc::Channel, State};

pub struct Proc {
    pid: i32,
    stdin: Mutex<Option<ChildStdin>>,
    done: AtomicBool,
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

    pub fn kill_all(&self) {
        for proc in self.map.lock().unwrap().values() {
            signal(proc, libc::SIGKILL);
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", rename_all = "lowercase")]
pub enum Output {
    Stdout { data: String },
    Stderr { data: String },
    Exit { code: Option<i32>, signal: Option<String> },
}

#[derive(Serialize)]
pub struct Started {
    id: u32,
    pid: i32,
}

fn signal(proc: &Proc, number: i32) {
    if !proc.done.load(Ordering::SeqCst) {
        // Negative pid: the whole process group.
        unsafe { libc::kill(-proc.pid, number) };
    }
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
pub(crate) fn pump(mut pipe: impl Read, emit: impl Fn(String)) {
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
        loop {
            match std::str::from_utf8(&pending) {
                Ok(valid) => {
                    text.push_str(valid);
                    pending.clear();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    text.push_str(std::str::from_utf8(&pending[..valid]).unwrap());
                    match error.error_len() {
                        Some(bad) => {
                            text.push('\u{FFFD}');
                            pending.drain(..valid + bad);
                        }
                        None => {
                            pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
        }
        if !text.is_empty() {
            emit(text);
        }
    }
    if !pending.is_empty() {
        emit(String::from_utf8_lossy(&pending).into_owned());
    }
}

#[tauri::command(async)]
pub fn proc_spawn(
    gate: State<'_, Gate>,
    cmd: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    on_event: Channel<Output>,
) -> Result<Started, Fail> {
    if !Path::new(&cmd).is_absolute() {
        return Err(Fail::new("EINVAL", "Path perintah harus absolut."));
    }
    let mut command = Command::new(&cmd);
    command.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0);
    if let Some(path) = &gate.path {
        command.env("PATH", path);
    }
    if let Some(cwd) = cwd {
        command.current_dir(gate.expand(&cwd));
    }
    if let Some(env) = env {
        command.envs(env);
    }
    let mut child = command.spawn()?;
    let pid = child.id() as i32;
    let id = gate.procs.next.fetch_add(1, Ordering::SeqCst) + 1;
    let proc = Arc::new(Proc { pid, stdin: Mutex::new(child.stdin.take()), done: AtomicBool::new(false) });
    gate.procs.map.lock().unwrap().insert(id, proc.clone());

    let (stdout, stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let (out, err, procs) = (on_event.clone(), on_event.clone(), gate.procs.clone());
    let readers = [
        std::thread::spawn(move || pump(stdout, |data| drop(out.send(Output::Stdout { data })))),
        std::thread::spawn(move || pump(stderr, |data| drop(err.send(Output::Stderr { data })))),
    ];
    std::thread::spawn(move || {
        // Exit follows the last output, like Node's `close`.
        for reader in readers {
            let _ = reader.join();
        }
        let status = child.wait();
        proc.done.store(true, Ordering::SeqCst);
        procs.map.lock().unwrap().remove(&id);
        let (code, signal) = match status {
            Ok(status) => (status.code(), status.signal().map(signal_name)),
            Err(_) => (None, None),
        };
        let _ = on_event.send(Output::Exit { code, signal });
    });
    Ok(Started { id, pid })
}

#[tauri::command(async)]
pub fn proc_write(gate: State<'_, Gate>, id: u32, data: String) -> Result<(), Fail> {
    let proc = gate.procs.get(id).ok_or_else(|| Fail::new("ESRCH", "Proses sudah berhenti."))?;
    let mut stdin = proc.stdin.lock().unwrap();
    let pipe = stdin.as_mut().ok_or_else(|| Fail::new("EPIPE", "Masukan proses sudah ditutup."))?;
    pipe.write_all(data.as_bytes())?;
    pipe.flush()?;
    Ok(())
}

#[tauri::command(async)]
pub fn proc_end(gate: State<'_, Gate>, id: u32) {
    if let Some(proc) = gate.procs.get(id) {
        proc.stdin.lock().unwrap().take();
    }
}

#[tauri::command(async)]
pub fn proc_kill(gate: State<'_, Gate>, id: u32, signal: String) -> Result<(), Fail> {
    let number = match signal.as_str() {
        "SIGTERM" => libc::SIGTERM,
        "SIGKILL" => libc::SIGKILL,
        "SIGINT" => libc::SIGINT,
        "SIGHUP" => libc::SIGHUP,
        _ => return Err(Fail::new("EINVAL", "Sinyal tidak dikenal.")),
    };
    if let Some(proc) = gate.procs.get(id) {
        self::signal(&proc, number);
    }
    Ok(())
}

/// Whether any member of a process group is still alive.
#[tauri::command(async)]
pub fn proc_alive(pid: i32) -> bool {
    pid > 1 && unsafe { libc::kill(-pid, 0) } == 0
}
