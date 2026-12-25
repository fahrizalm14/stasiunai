//! Throwaway Tauri gate for stage 1 of the migration. Not the production host.
mod files;
mod proc;
mod pty;

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::http::{header, HeaderValue, Response};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{Manager, RunEvent, State, TitleBarStyle, WebviewUrl, WebviewWindowBuilder};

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
            Some(libc::ENOENT) => "ENOENT",
            Some(libc::ENOTDIR) => "ENOTDIR",
            Some(libc::EACCES) => "EACCES",
            Some(libc::EPERM) => "EPERM",
            Some(libc::EEXIST) => "EEXIST",
            Some(libc::EPIPE) => "EPIPE",
            _ => "EIO",
        };
        Self::new(code, &format!("{code}: {error}"))
    }
}

pub struct Gate {
    started: Instant,
    home: PathBuf,
    /// PATH given to children; `None` keeps the one inherited from Finder.
    path: Option<String>,
    login_path_ms: u128,
    options: HashMap<String, String>,
    procs: Arc<proc::Procs>,
    ptys: Arc<pty::Ptys>,
    canary: Mutex<Vec<String>>,
    marks: Mutex<Vec<(String, u128)>>,
    events: Arc<Mutex<Vec<String>>>,
    previews: Arc<Mutex<Vec<String>>>,
}

impl Gate {
    pub fn expand(&self, path: &str) -> PathBuf {
        match path {
            "~" => self.home.clone(),
            _ => path.strip_prefix("~/").map(|rest| self.home.join(rest)).unwrap_or_else(|| path.into()),
        }
    }
}

/// PATH as the user's terminal sees it. Finder apps only inherit /usr/bin:/bin:/usr/sbin:/sbin.
fn login_path() -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let output = std::process::Command::new(shell)
        .args(["-ilc", "/usr/bin/printf '\\n__PATH__%s__END__\\n' \"$PATH\""])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout).into_owned();
    Some(text.split("__PATH__").nth(1)?.split("__END__").next()?.to_string())
}

#[tauri::command(async)]
fn gate_info(gate: State<'_, Gate>) -> Value {
    json!({
        "options": gate.options,
        "inheritedPath": std::env::var("PATH").unwrap_or_default(),
        "childPath": gate.path,
        "loginPathMs": gate.login_path_ms as u64,
        "ppid": unsafe { libc::getppid() },
        "pid": std::process::id(),
        "tauri": tauri::VERSION,
        "webkit": tauri::webview_version().unwrap_or_default(),
        "marks": *gate.marks.lock().unwrap(),
        "events": *gate.events.lock().unwrap(),
    })
}

#[tauri::command(async)]
fn gate_mark(gate: State<'_, Gate>, name: String) {
    let elapsed = gate.started.elapsed().as_millis();
    gate.marks.lock().unwrap().push((name, elapsed));
}

/// Harmless target for the isolation attacks: any entry proves that a caller reached Rust.
#[tauri::command(async)]
fn gate_canary(gate: State<'_, Gate>, source: String) -> bool {
    gate.canary.lock().unwrap().push(source);
    true
}

#[tauri::command(async)]
fn gate_canary_log(gate: State<'_, Gate>) -> Vec<String> {
    gate.canary.lock().unwrap().clone()
}

#[tauri::command(async)]
fn gate_report(gate: State<'_, Gate>, name: String, report: Value) -> Result<(), Fail> {
    if gate.options.is_empty() {
        return Err(Fail::new("EACCES", "Laporan hanya tersedia dalam mode uji."));
    }
    if name.is_empty() || !name.chars().all(|letter| letter.is_ascii_alphanumeric() || letter == '-') {
        return Err(Fail::new("EINVAL", "Nama laporan tidak valid."));
    }
    let folder = gate.home.join("reports");
    std::fs::create_dir_all(&folder)?;
    let text = serde_json::to_string_pretty(&report).unwrap_or_default();
    Ok(std::fs::write(folder.join(format!("{name}.json")), text)?)
}

/// Photograph this window's own page, which needs no screen recording permission.
#[tauri::command(async)]
fn gate_snapshot(window: tauri::WebviewWindow, gate: State<'_, Gate>, name: String) -> Result<(), Fail> {
    if gate.options.is_empty() {
        return Err(Fail::new("EACCES", "Cuplikan hanya tersedia dalam mode uji."));
    }
    if name.is_empty() || !name.chars().all(|letter| letter.is_ascii_alphanumeric() || letter == '-') {
        return Err(Fail::new("EINVAL", "Nama gambar tidak valid."));
    }
    let path = gate.home.join("reports").join(format!("{name}.tiff"));
    window
        .with_webview(move |webview| {
            let view: &objc2_web_kit::WKWebView = unsafe { &*webview.inner().cast() };
            let done = block2::RcBlock::new(move |image: *mut objc2_app_kit::NSImage, _: *mut objc2_foundation::NSError| {
                if let Some(data) = unsafe { image.as_ref() }.and_then(|image| image.TIFFRepresentation()) {
                    let _ = std::fs::write(&path, data.to_vec());
                }
            });
            unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &done) };
        })
        .map_err(|error| Fail::new("EIO", &error.to_string()))
}

#[tauri::command(async)]
fn gate_exit(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command(async)]
fn preview_put(gate: State<'_, Gate>, content: String) -> String {
    let mut previews = gate.previews.lock().unwrap();
    previews.push(content);
    format!("preview://localhost/{}", previews.len() - 1)
}

/// Previews get their own CSP instead of inheriting the strict one from the app page.
const PREVIEW_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; \
    img-src data: blob: https:; font-src data: https:; media-src data: blob:; form-action 'none'; base-uri 'none'";

fn main() {
    let started = Instant::now();
    // `open X.app --args --name=value`
    let options: HashMap<String, String> = std::env::args()
        .skip(1)
        .filter_map(|arg| arg.strip_prefix("--").and_then(|rest| rest.split_once('=')).map(|(key, value)| (key.into(), value.into())))
        .collect();
    let direct_launch = options.is_empty();
    let home = if direct_launch {
        std::env::var_os("HOME").map(PathBuf::from)
    } else {
        options.get("home").map(PathBuf::from)
    };
    let Some(home) = home.filter(|home| home.is_absolute()) else {
        eprintln!("Folder home tidak valid. Untuk mode uji, isi --home=/folder/uji.");
        std::process::exit(2);
    };
    let timer = Instant::now();
    let path = if direct_launch || options.get("path").map(String::as_str) == Some("login") {
        login_path()
    } else {
        None
    };
    let login_path_ms = timer.elapsed().as_millis();
    let loose = options.get("csp").map(String::as_str) == Some("loose");
    let eval_folder = options.get("eval").map(|_| home.join("eval"));
    let events = Arc::new(Mutex::new(Vec::new()));
    let previews = Arc::new(Mutex::new(Vec::<String>::new()));
    let procs = Arc::new(proc::Procs::default());
    let ptys = Arc::new(pty::Ptys::default());
    let gate = Gate {
        started, home, path, login_path_ms, options,
        procs: procs.clone(),
        ptys: ptys.clone(),
        canary: Mutex::default(),
        marks: Mutex::default(),
        events: events.clone(),
        previews: previews.clone(),
    };

    tauri::Builder::default()
        .manage(gate)
        .register_uri_scheme_protocol("preview", move |_, request| {
            let index = request.uri().path().trim_start_matches('/').parse::<usize>().ok();
            let body = index.and_then(|index| previews.lock().unwrap().get(index).cloned());
            Response::builder()
                .status(if body.is_some() { 200 } else { 404 })
                .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                .header(header::CONTENT_SECURITY_POLICY, PREVIEW_CSP)
                .body(body.unwrap_or_default().into_bytes())
                .unwrap()
        })
        .invoke_handler(tauri::generate_handler![
            proc::proc_spawn, proc::proc_write, proc::proc_end, proc::proc_kill, proc::proc_alive,
            pty::pty_spawn, pty::pty_write, pty::pty_resize, pty::pty_kill,
            files::fs_read_text, files::fs_write_text, files::fs_append_text, files::fs_list, files::fs_exists,
            files::fs_mkdirp, files::fs_trash, files::fs_rename, files::fs_home,
            preview_put, gate_info, gate_mark, gate_canary, gate_canary_log, gate_report, gate_snapshot, gate_exit
        ])
        .setup(move |app| {
            let (navigations, popups) = (events.clone(), events.clone());
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("StasiunAI")
                .inner_size(1200.0, 780.0)
                .min_inner_size(900.0, 600.0)
                .title_bar_style(TitleBarStyle::Overlay)
                .hidden_title(true)
                // Tauri's own file-drop handler swallows HTML drag-and-drop.
                .disable_drag_drop_handler()
                // A window shown before its page has loaded is a white rectangle.
                .visible(false)
                .on_page_load(|window, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        let _ = window.show();
                    }
                })
                .on_navigation(move |url| {
                    navigations.lock().unwrap().push(format!("navigate {}", url.as_str().chars().take(120).collect::<String>()));
                    true
                })
                .on_new_window(move |url, _| {
                    popups.lock().unwrap().push(format!("new-window {url}"));
                    NewWindowResponse::Deny
                })
                .on_web_resource_request(move |_, response| {
                    if loose && response.headers().contains_key(header::CONTENT_SECURITY_POLICY) {
                        response.headers_mut().insert(
                            header::CONTENT_SECURITY_POLICY,
                            HeaderValue::from_static("script-src * 'unsafe-inline' data: blob:; frame-src * preview:"),
                        );
                    }
                })
                .build()?;
            // Never leave the app invisible if the page fails to finish loading.
            let fallback = window.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(5));
                let _ = fallback.show();
            });
            // Test driver: run scripts dropped into <home>/eval. Only with --eval=1.
            if let Some(folder) = eval_folder {
                std::thread::spawn(move || loop {
                    std::thread::sleep(Duration::from_millis(200));
                    for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
                        if entry.path().extension().is_some_and(|ext| ext == "js") {
                            if let Ok(script) = std::fs::read_to_string(entry.path()) {
                                let _ = std::fs::remove_file(entry.path());
                                let _ = window.eval(script);
                            }
                        }
                    }
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("tauri app")
        .run(move |app, event| {
            if let RunEvent::Exit = event {
                app.state::<Gate>().procs.kill_all();
                app.state::<Gate>().ptys.kill_all();
            }
        });
}
