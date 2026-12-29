mod diagnostics;
mod files;
mod lifecycle;
mod login_path;
mod notifications;
mod preview;
mod browser;
mod browser_agent;
mod browser_pool;
mod browser_ui;
mod browser_url;
mod proc;
mod pty;
mod reap;
mod relay;
mod remote;
mod remote_compress;
mod remote_files;
mod remote_ipc;
mod remote_pairing;
mod remote_server;

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::{AppHandle, Manager, RunEvent, State, TitleBarStyle, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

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
    path: Arc<login_path::LoginPath>,
    procs: Arc<proc::Procs>,
    ptys: Arc<pty::Ptys>,
    preview: preview::Preview,
    relay: relay::Relay,
    remote: Arc<remote_server::RemoteRuntime>,
    data_lock: Mutex<Option<Child>>,
    quit_guard: Mutex<Option<lifecycle::QuitGuard>>,
    sleep_guard: Mutex<remote::SleepGuard>,
    keep_alive_on_close: AtomicBool,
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
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut command = Command::new(&shell);
        command.current_dir(&self.home).env("HOME", &self.home);
        if self.mock_home {
            command.env("ZDOTDIR", &self.home);
        }
        // A relative SHELL is not trusted: run nothing and keep the default PATH.
        if !Path::new(&shell).is_absolute() {
            command = Command::new("/usr/bin/false");
        }
        self.path.load(command);
    }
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

/// A page that loads again lost its handles, so stop what the previous one started. Agent turns belong to
/// the session page and keep running when only the visible page reloads.
fn release_page(app: &AppHandle, label: &str) {
    let host = app.state::<Host>();
    host.relay.disconnect(label);
    host.procs.kill_owned(label);
    if label == relay::MAIN {
        notifications::disconnect();
        remote_ipc::disconnect_listener();
        host.ptys.kill_all();
        // A reloaded page no longer knows about the browser views above it.
        let _ = app.run_on_main_thread(browser::close_all);
    }
}

fn main() {
    let mock = std::env::var_os("STASIUN_TAURI_TEST_HOME").map(PathBuf::from);
    #[cfg(feature = "contract-test")]
    assert!(mock.is_some(), "contract app requires a test home");
    let mock_home = mock.is_some();
    let home = mock.or_else(|| std::env::var_os("HOME").map(PathBuf::from)).expect("home directory");
    assert!(home.is_absolute() && home.is_dir(), "invalid home directory");
    let start_in_background = remote::is_background_host_args(std::env::args());
    let instance = lifecycle::Instance::claim(&home.join(".stasiunai"), !start_in_background)
        .expect("claim the app instance");
    let Some(instance) = instance else { return };
    // Only the owner of the data folder records crashes and leaves the running marker.
    let session = diagnostics::Session::start(&home);
    #[cfg(debug_assertions)]
    if std::env::var_os("STASIUN_DEBUG_PANIC").is_some() {
        std::thread::spawn(|| panic!("panic buatan untuk menguji Diagnostik"));
    }
    let remote_dir = home.join(".stasiunai").join("remote");
    let remote = remote_server::RemoteRuntime::new(
        remote_dir,
        remote_pairing::DEFAULT_REMOTE_PORT,
        Arc::new(|_| None),
    );
    remote_ipc::attach_runtime_callbacks(&remote);
    let host = Host {
        home, mock_home,
        path: Arc::default(),
        procs: Arc::default(),
        ptys: Arc::default(),
        preview: preview::Preview::start().expect("start loopback preview server"),
        relay: relay::Relay::default(),
        remote,
        data_lock: Mutex::default(),
        quit_guard: Mutex::default(),
        sleep_guard: Mutex::default(),
        keep_alive_on_close: AtomicBool::new(false),
    };
    host.cache_login_path();

    if !mock_home {
        notifications::install();
    }
    tauri::Builder::default()
        .manage(host)
        .manage(session)
        .invoke_handler(tauri::generate_handler![
            proc::proc_spawn, proc::proc_write, proc::proc_end, proc::proc_kill,
            pty::pty_spawn, pty::pty_write, pty::pty_resize, pty::pty_kill,
            files::fs_read_text, files::fs_write_text, files::fs_append_text, files::fs_list,
            files::fs_exists, files::fs_mkdirp, files::fs_trash, files::fs_rename, files::fs_home,
            notifications::app_notify, notifications::notification_listen,
            app_set_badge, app_open_path, preview::preview_put, preview::preview_remove,
            browser::browser_listen, browser::browser_navigate, browser::browser_place, browser::browser_back,
            browser::browser_forward, browser::browser_reload, browser::browser_stop, browser::browser_find,
            browser::browser_close, browser::browser_state, browser::browser_clear_data, browser::browser_open_external,
            browser_agent::browser_agent_allow, browser_agent::browser_agent_blocked, browser_agent::browser_agent_read,
            browser_agent::browser_agent_action, browser_agent::browser_agent_console, browser_agent::browser_agent_network,
            browser_agent::browser_agent_screenshot, browser_agent::browser_agent_pick_start,
            browser_agent::browser_agent_pick_poll, browser_agent::browser_agent_pick_cancel,
            diagnostics::app_previous_exit,
            lifecycle::app_lock_data, lifecycle::app_set_quit_guard, relay::relay_listen, relay::relay_send,
            remote::remote_get_executable_path, remote::remote_set_keep_alive, remote::remote_set_prevent_sleep, remote::remote_get_launch_agent_status, remote::remote_set_launch_agent,
            remote_ipc::remote_listen, remote_ipc::remote_get_state, remote_ipc::remote_set_enabled,
            remote_ipc::remote_update_settings, remote_ipc::remote_set_pin, remote_ipc::remote_create_challenge,
            remote_ipc::remote_get_pending_pairing, remote_ipc::remote_approve_pairing, remote_ipc::remote_reject_pairing,
            remote_ipc::remote_list_devices, remote_ipc::remote_disconnect_device, remote_ipc::remote_disconnect_all,
            remote_ipc::remote_revoke_device, remote_ipc::remote_remove_device, remote_ipc::remote_unlock_device, remote_ipc::remote_publish_workspace,
            remote_ipc::remote_publish_conversation, remote_ipc::remote_publish_event, remote_ipc::remote_ack_command,
            remote_ipc::remote_put_file, remote_ipc::remote_take_upload,
        ])
        .setup(move |app| {
            {
                let host = app.state::<Host>();
                host.remote.set_asset_resolver(remote_ipc::tauri_asset_resolver(app.handle().clone()));
                host.remote.auto_start_if_enabled();
            }
            instance.show_on_wake(app.handle().clone())?;
            app.manage(instance);
            #[cfg(target_os = "macos")]
            lifecycle::quit::install(app.handle());
            #[cfg(all(feature = "contract-test", target_os = "macos"))]
            lifecycle::follow_test_requests(app.handle().clone());
            let shown = AtomicBool::new(false);
            app.set_menu(tauri::menu::Menu::default(app.handle())?)?;
            // Never shown. It is a separate page because the UI may reload or crash while agents work.
            WebviewWindowBuilder::new(app, relay::SESSIONS, WebviewUrl::App("session-host.html".into()))
                .visible(false)
                .focused(false)
                .background_throttling(BackgroundThrottlingPolicy::Disabled)
                .on_page_load(|window, payload| {
                    if matches!(payload.event(), PageLoadEvent::Started) {
                        release_page(window.app_handle(), relay::SESSIONS);
                    }
                })
                .on_navigation(|url| url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            #[cfg(feature = "contract-test")]
            let opened = app.state::<Host>().home.clone();
            WebviewWindowBuilder::new(app, relay::MAIN, WebviewUrl::App(entry_page().into()))
                .title("StasiunAI")
                .inner_size(1200.0, 780.0)
                .min_inner_size(900.0, 600.0)
                .title_bar_style(TitleBarStyle::Overlay)
                .hidden_title(true)
                // The native handler consumes every drag, including chats dragged onto a project.
                .disable_drag_drop_handler()
                .visible(false)
                // Turns are saved by this page, so it keeps running while its window is hidden.
                .background_throttling(BackgroundThrottlingPolicy::Disabled)
                .on_page_load(move |window, payload| match payload.event() {
                    PageLoadEvent::Started => release_page(window.app_handle(), relay::MAIN),
                    // A reload in the background or a LaunchAgent --background-host launch must not show the window.
                    PageLoadEvent::Finished => if !start_in_background && !shown.swap(true, Ordering::Relaxed) {
                        let _ = window.show();
                    },
                })
                // Wry applies this callback to subframes too. The sandbox and ACL
                // constrain the web content allowed by the app's frame-src.
                .on_navigation(|url| matches!(url.scheme(), "http" | "https" | "about")
                    || (url.scheme() == "tauri" && url.host_str() == Some("localhost")))
                .on_new_window(move |url, _| {
                    if matches!(url.scheme(), "http" | "https") && url.username().is_empty() && url.password().is_none() {
                        #[cfg(feature = "contract-test")]
                        let _ = std::fs::write(opened.join("opened-link"), url.as_str());
                        #[cfg(not(feature = "contract-test"))]
                        let _ = Command::new("/usr/bin/open").arg(url.as_str()).spawn();
                    }
                    NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("start StasiunAI")
        .run(|app, event| match event {
            RunEvent::WindowEvent { label, event: WindowEvent::CloseRequested { api, .. }, .. } if label == relay::MAIN => {
                if app.state::<Host>().keep_alive_on_close.load(Ordering::Relaxed) {
                    api.prevent_close();
                    lifecycle::hide(app);
                }
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => lifecycle::show(app),
            RunEvent::Exit => {
                app.state::<diagnostics::Session>().finish();
                let host = app.state::<Host>();
                host.sleep_guard.lock().unwrap().release();
                host.remote.stop_server();
                notifications::disconnect();
                remote_ipc::disconnect_listener();
                host.ptys.kill_all();
                let groups = [host.procs.groups(), host.ptys.groups()].concat();
                reap::stop_descendants(std::process::id() as i32, &groups);
            }
            _ => {}
        });
}
