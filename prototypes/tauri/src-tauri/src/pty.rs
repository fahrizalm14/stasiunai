//! Interactive terminals for the Terminal tab: the user's login shell on a pseudo terminal.
use crate::{proc::pump, Fail, Gate};
use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{ipc::Channel, State};

struct Pty {
    pid: i32,
    master: File,
}

#[derive(Default)]
pub struct Ptys {
    next: AtomicU32,
    map: Mutex<HashMap<u32, Arc<Pty>>>,
}

impl Ptys {
    fn get(&self, id: u32) -> Option<Arc<Pty>> {
        self.map.lock().unwrap().get(&id).cloned()
    }

    pub fn kill_all(&self) {
        for pty in self.map.lock().unwrap().values() {
            unsafe { libc::kill(-pty.pid, libc::SIGHUP) };
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", rename_all = "lowercase")]
pub enum PtyOutput {
    Data { data: String },
    Exit { code: i32 },
}

fn window_size(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize { ws_row: rows.max(1), ws_col: cols.max(1), ws_xpixel: 0, ws_ypixel: 0 }
}

/// Master and slave ends, both closed in other children so a finished terminal reports end of file.
fn open_pair(cols: u16, rows: u16) -> Result<(File, File), Fail> {
    let (mut master, mut slave) = (0, 0);
    let mut size = window_size(cols, rows);
    if unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null_mut(), &mut size) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    for fd in [master, slave] {
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    Ok(unsafe { (File::from_raw_fd(master), File::from_raw_fd(slave)) })
}

#[tauri::command(async)]
pub fn pty_spawn(
    gate: State<'_, Gate>,
    cwd: String,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyOutput>,
) -> Result<u32, Fail> {
    let (master, slave) = open_pair(cols, rows)?;
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut command = Command::new(shell);
    command
        .arg("-l")
        .current_dir(gate.expand(&cwd))
        .env("TERM", "xterm-256color")
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave));
    if std::env::var_os("LANG").is_none() {
        command.env("LANG", "en_US.UTF-8");
    }
    // A new session with the slave as its controlling terminal gives job control and Ctrl+C.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command.spawn()?;
    // Drops the parent's copies of the slave, or reading the master would never end.
    drop(command);

    let id = gate.ptys.next.fetch_add(1, Ordering::SeqCst) + 1;
    let reader = master.try_clone()?;
    gate.ptys.map.lock().unwrap().insert(id, Arc::new(Pty { pid: child.id() as i32, master }));

    let (output, ptys) = (on_event.clone(), gate.ptys.clone());
    let (finished, drained) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        pump(reader, |data| drop(output.send(PtyOutput::Data { data })));
        let _ = finished.send(());
    });
    std::thread::spawn(move || {
        let code = child.wait().ok().and_then(|status| status.code()).unwrap_or(0);
        // A background job may keep the terminal open; do not wait for it.
        let _ = drained.recv_timeout(Duration::from_millis(300));
        ptys.map.lock().unwrap().remove(&id);
        let _ = on_event.send(PtyOutput::Exit { code });
    });
    Ok(id)
}

#[tauri::command(async)]
pub fn pty_write(gate: State<'_, Gate>, id: u32, data: String) -> Result<(), Fail> {
    let pty = gate.ptys.get(id).ok_or_else(|| Fail::new("EPIPE", "Terminal sudah berakhir."))?;
    Ok((&pty.master).write_all(data.as_bytes())?)
}

#[tauri::command(async)]
pub fn pty_resize(gate: State<'_, Gate>, id: u32, cols: u16, rows: u16) {
    if let Some(pty) = gate.ptys.get(id) {
        let size = window_size(cols, rows);
        unsafe { libc::ioctl(pty.master.as_raw_fd(), libc::TIOCSWINSZ as _, &size) };
    }
}

#[tauri::command(async)]
pub fn pty_kill(gate: State<'_, Gate>, id: u32) {
    let Some(pty) = gate.ptys.get(id) else { return };
    unsafe { libc::kill(-pty.pid, libc::SIGHUP) };
    let ptys = gate.ptys.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(800));
        if let Some(pty) = ptys.get(id) {
            unsafe { libc::kill(-pty.pid, libc::SIGKILL) };
        }
    });
}
