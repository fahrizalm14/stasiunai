mod files;
mod preview;
mod proc;
mod pty;

use serde::Serialize;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, OnceLock};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{Manager, RunEvent, State, TitleBarStyle, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

#[derive(Debug, Serialize)]
pub struct Fail {
    code: String,
    message: String,
}

impl Fail {
    pub fn new(code: &str, message: &str) -> Self {
        Self { code: code.into(), message: message.into() }
    }
}

impl From<std::io::Error> for Fail {
    fn from(error: std::io::Error) -> Self {
        let code = match error.raw_os_error() {
            Some(libc::EINVAL) => "EINVAL",
            Some(libc::ENOENT) => "ENOENT",
            Some(libc::ENOTDIR) => "ENOTDIR",
            Some(libc::EACCES) => "EACCES",
            Some(libc::EPERM) => "EPERM",
            Some(libc::EEXIST) => "EEXIST",
            Some(libc::EPIPE) => "EPIPE",
            Some(libc::EISDIR) => "EISDIR",
            Some(libc::ENOSPC) => "ENOSPC",
            Some(libc::EXDEV) => "EXDEV",
            _ => "EIO",
        };
        Self::new(code, &error.to_string())
    }
}

pub struct Host {
    home: PathBuf,
    mock_home: bool,
    path: Arc<OnceLock<String>>,
    procs: Arc<proc::Procs>,
    ptys: Arc<pty::Ptys>,
    preview: preview::Preview,
}

impl Host {
    fn expand(&self, path: &str) -> PathBuf {
        if path == "~" {
            self.home.clone()
        } else if let Some(rest) = path.strip_prefix("~/") {
            self.home.join(rest)
        } else {
            path.into()
        }
    }

    fn configure(&self, command: &mut Command) {
        command.env("HOME", &self.home);
        if let Some(path) = self.path.get() {
            command.env("PATH", path);
        }
        if self.mock_home {
            command.env("ZDOTDIR", &self.home);
        }
    }

    fn cache_login_path(&self) {
        let home = self.home.clone();
        let path = self.path.clone();
        let mock = self.mock_home;
        std::thread::spawn(move || {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
            if !Path::new(&shell).is_absolute() {
                return;
            }
            let mut command = Command::new(shell);
            command
                .args(["-ilc", r#"/usr/bin/printf '\n__STASIUN_PATH__%s\n' "$PATH""#])
                .current_dir(&home)
                .env("HOME", &home)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            if mock {
                command.env("ZDOTDIR", &home);
            }
            if let Ok(mut child) = command.spawn() {
                let reader = BufReader::new(child.stdout.take().unwrap());
                for line in reader.take(1024 * 1024).lines().map_while(Result::ok) {
                    if let Some(value) = line.strip_prefix("__STASIUN_PATH__") {
                        if !value.is_empty() {
                            let _ = path.set(value.into());
                        }
                    }
                }
                let _ = child.wait();
            }
        });
    }
}

#[tauri::command(async)]
fn app_notify(gate: State<'_, Host>, text: String) -> Result<(), Fail> {
    let mut command = Command::new("/usr/bin/osascript");
    gate.configure(&mut command);
    let result = command
        .args(["-e", "on run argv", "-e", "display notification (item 1 of argv) with title \"StasiunAI\"", "-e", "end run", "--", &text])
        .output()?;
    if !result.status.success() {
        return Err(Fail::new("EIO", "Notifikasi gagal dikirim."));
    }
    Ok(())
}

#[tauri::command(async)]
fn app_set_badge(window: WebviewWindow, text: String) -> Result<(), Fail> {
    window.set_badge_label((!text.is_empty()).then_some(text))
        .map_err(|error| Fail::new("EIO", &error.to_string()))
}

#[tauri::command(async)]
fn app_open_path(gate: State<'_, Host>, path: String) -> Result<(), Fail> {
    let path = std::path::absolute(gate.expand(&path))?;
    std::fs::symlink_metadata(&path)?;
    let result = Command::new("/usr/bin/open").arg(path).output()?;
    if !result.status.success() {
        return Err(Fail::new("EIO", "File gagal dibuka."));
    }
    Ok(())
}

fn entry_page() -> &'static str {
    if cfg!(feature = "contract-test") { "platform-contract.html" } else { "index.html" }
}

fn main() {
    let mock = std::env::var_os("STASIUN_TAURI_TEST_HOME").map(PathBuf::from);
    #[cfg(feature = "contract-test")]
    assert!(mock.is_some(), "contract app requires a test home");
    let mock_home = mock.is_some();
    let home = mock.or_else(|| std::env::var_os("HOME").map(PathBuf::from)).expect("home directory");
    assert!(home.is_absolute() && home.is_dir(), "invalid home directory");
    let host = Host {
        home, mock_home,
        path: Arc::default(),
        procs: Arc::default(),
        ptys: Arc::default(),
        preview: preview::Preview::start().expect("start loopback preview server"),
    };
    host.cache_login_path();

    tauri::Builder::default()
        .manage(host)
        .invoke_handler(tauri::generate_handler![
            proc::proc_spawn, proc::proc_write, proc::proc_end, proc::proc_kill,
            pty::pty_spawn, pty::pty_write, pty::pty_resize, pty::pty_kill,
            files::fs_read_text, files::fs_write_text, files::fs_append_text, files::fs_list,
            files::fs_exists, files::fs_mkdirp, files::fs_trash, files::fs_rename, files::fs_home,
            app_notify, app_set_badge, app_open_path, preview::preview_put, preview::preview_remove,
        ])
        .setup(|app| {
            app.set_menu(tauri::menu::Menu::default(app.handle())?)?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App(entry_page().into()))
                .title("StasiunAI")
                .inner_size(1200.0, 780.0)
                .min_inner_size(900.0, 600.0)
                .title_bar_style(TitleBarStyle::Overlay)
                .hidden_title(true)
                .visible(false)
                .on_page_load(|window, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        let _ = window.show();
                    }
                })
                // Wry applies this callback to subframes too. The sandbox and ACL
                // constrain the web content allowed by the app's frame-src.
                .on_navigation(|url| matches!(url.scheme(), "http" | "https" | "about")
                    || (url.scheme() == "tauri" && url.host_str() == Some("localhost")))
                .on_new_window(|url, _| {
                    if matches!(url.scheme(), "http" | "https") && url.username().is_empty() && url.password().is_none() {
                        let _ = Command::new("/usr/bin/open").arg(url.as_str()).spawn();
                    }
                    NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("start StasiunAI")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<Host>().procs.kill_all();
                app.state::<Host>().ptys.kill_all();
            }
        });
}
