//! One running copy, one app per data folder, and a question before quitting while work is active.
use crate::{relay::MAIN, Fail, Host};
use serde::Deserialize;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, Write};
use std::os::fd::{AsRawFd, IntoRawFd};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

static WAKE: AtomicI32 = AtomicI32::new(-1);

extern "C" fn wake(_: libc::c_int) {
    // Only async-signal-safe calls are allowed here.
    unsafe { libc::write(WAKE.load(Ordering::Relaxed), [1u8].as_ptr().cast(), 1) };
}

/// Holds `~/.stasiunai/app-instance.lock` while the app runs. The file names the process to bring forward.
pub struct Instance {
    _lock: File,
    wake: File,
}

impl Instance {
    /// None when another copy is running. When `wake_existing` is true, that copy shows its window.
    pub fn claim(folder: &Path, wake_existing: bool) -> std::io::Result<Option<Self>> {
        std::fs::create_dir_all(folder)?;
        let mut file = File::options().read(true).write(true).create(true).truncate(false)
            .open(folder.join("app-instance.lock"))?;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            if wake_existing {
                // The other copy may still be writing its process ID.
                for _ in 0..20 {
                    let mut text = String::new();
                    file.rewind()?;
                    file.read_to_string(&mut text)?;
                    if let Some(pid) = text.trim_end_matches('\n').parse::<i32>().ok().filter(|pid| *pid > 1) {
                        unsafe { libc::kill(pid, libc::SIGUSR1) };
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
            return Ok(None);
        }
        let (reader, writer) = std::io::pipe()?;
        WAKE.store(writer.into_raw_fd(), Ordering::Relaxed);
        unsafe { libc::signal(libc::SIGUSR1, wake as *const () as libc::sighandler_t) };
        file.set_len(0)?;
        file.write_all(format!("{}\n", std::process::id()).as_bytes())?;
        Ok(Some(Self { _lock: file, wake: File::from(std::os::fd::OwnedFd::from(reader)) }))
    }

    pub fn show_on_wake(&self, app: AppHandle) -> std::io::Result<()> {
        let mut wake = self.wake.try_clone()?;
        std::thread::spawn(move || {
            while wake.read_exact(&mut [0]).is_ok() {
                show(&app);
            }
        });
        Ok(())
    }
}

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Hide the window but keep the page running. A full-screen window has to leave its space first.
pub fn hide(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN) else { return };
    if !window.is_fullscreen().unwrap_or(false) {
        let _ = window.hide();
        return;
    }
    let _ = window.set_fullscreen(false);
    std::thread::spawn(move || {
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(50));
            if !window.is_fullscreen().unwrap_or(false) { break; }
        }
        // AppKit ignores the request while the transition is still finishing.
        std::thread::sleep(Duration::from_millis(700));
        let _ = window.hide();
    });
}

/// Hold the lock shared with the artifact app. Must match LOCK_FILE and LOCK_SQL in src/platform/data-lock.ts.
#[tauri::command(async)]
pub fn app_lock_data(gate: State<'_, Host>) -> Result<bool, Fail> {
    let mut held = gate.data_lock.lock().unwrap();
    if let Some(child) = held.as_mut() {
        if child.try_wait()?.is_none() {
            return Ok(true);
        }
    }
    *held = lock_data(&gate.home.join(".stasiunai"))?;
    Ok(held.is_some())
}

fn lock_data(folder: &Path) -> Result<Option<Child>, Fail> {
    std::fs::create_dir_all(folder)?;
    let mut child = Command::new("/usr/bin/sqlite3")
        .args(["-batch", "-init", "/dev/null", "--"])
        .arg(folder.join("app-lock.db"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    // The child keeps its input open; when this app dies, the input ends and the lock is released.
    child.stdin.as_mut().unwrap().write_all(b".bail on\n.timeout 2000\nBEGIN EXCLUSIVE;\nSELECT 'locked';\n")?;
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line)?;
    if line.trim() == "locked" {
        return Ok(Some(child));
    }
    let mut errors = String::new();
    child.stderr.take().unwrap().read_to_string(&mut errors)?;
    child.wait()?;
    if errors.contains("database is locked") {
        return Ok(None);
    }
    Err(Fail::new("EIO", errors.trim()))
}

#[derive(Clone, Deserialize)]
pub struct QuitGuard {
    title: String,
    message: String,
    quit: String,
    cancel: String,
}

#[tauri::command(async)]
pub fn app_set_quit_guard(gate: State<'_, Host>, guard: Option<QuitGuard>) {
    *gate.quit_guard.lock().unwrap() = guard;
}

/// Cmd+Q, the Dock menu, and logout all ask the app delegate. Tauri's delegate has no answer, so add one.
#[cfg(target_os = "macos")]
pub mod quit {
    use super::*;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{ffi, sel, MainThreadMarker};
    use objc2_app_kit::{NSAlert, NSAlertSecondButtonReturn, NSApplication, NSApplicationTerminateReply};
    use objc2_foundation::NSString;
    use std::sync::OnceLock;

    static APP: OnceLock<AppHandle> = OnceLock::new();

    fn allowed(main: MainThreadMarker) -> bool {
        let guard = APP.get().and_then(|app| app.state::<Host>().quit_guard.lock().unwrap().clone());
        let Some(guard) = guard else { return true };
        let alert = NSAlert::new(main);
        alert.setMessageText(&NSString::from_str(&guard.title));
        alert.setInformativeText(&NSString::from_str(&guard.message));
        // The first button is the default one, so Return keeps the work.
        alert.addButtonWithTitle(&NSString::from_str(&guard.cancel));
        alert.addButtonWithTitle(&NSString::from_str(&guard.quit));
        alert.runModal() == NSAlertSecondButtonReturn
    }

    extern "C-unwind" fn should_terminate(_: *mut AnyObject, _: Sel, _: *mut AnyObject) -> NSApplicationTerminateReply {
        let main = MainThreadMarker::new().expect("AppKit asks on the main thread");
        if allowed(main) { NSApplicationTerminateReply::TerminateNow } else { NSApplicationTerminateReply::TerminateCancel }
    }

    pub fn install(app: &AppHandle) {
        let main = MainThreadMarker::new().expect("setup runs on the main thread");
        let _ = APP.set(app.clone());
        let application = NSApplication::sharedApplication(main);
        let delegate = application.delegate().expect("tao sets the app delegate");
        let object: &AnyObject = delegate.as_ref();
        let class: *const AnyClass = object.class();
        let added = unsafe {
            let method = std::mem::transmute::<
                extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> NSApplicationTerminateReply, Imp,
            >(should_terminate);
            ffi::class_addMethod(class.cast_mut(), sel!(applicationShouldTerminate:), method, c"Q@:@".as_ptr())
        };
        assert!(added.as_bool(), "tao now answers applicationShouldTerminate; move the quit question there");
        // AppKit looks up optional delegate methods when the delegate is set.
        application.setDelegate(None);
        application.setDelegate(Some(&delegate));
    }
}

/// Lets dev/tauri-contract.ts close the window and quit without mouse or keyboard access.
#[cfg(all(feature = "contract-test", target_os = "macos"))]
pub fn follow_test_requests(app: AppHandle) {
    use objc2::{msg_send, sel};
    let home = app.state::<Host>().home.clone();
    let on_main = |selector| unsafe {
        let application: *mut objc2::runtime::AnyObject = msg_send![objc2::class!(NSApplication), sharedApplication];
        let nothing: *mut objc2::runtime::AnyObject = std::ptr::null_mut();
        let _: () = msg_send![application, performSelectorOnMainThread: selector, withObject: nothing, waitUntilDone: false];
    };
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(100));
        for (file, run) in [
            ("request-close", &(|| { let _ = app.get_webview_window(MAIN).unwrap().close(); }) as &dyn Fn()),
            ("request-quit", &|| on_main(sel!(terminate:))),
            ("request-dismiss", &|| on_main(sel!(abortModal))),
        ] {
            if std::fs::remove_file(home.join(file)).is_ok() { run(); }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn has_pending_wake(wake: &File) -> bool {
        let mut pollfd = libc::pollfd {
            fd: wake.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        unsafe { libc::poll(&mut pollfd, 1, 50) > 0 && (pollfd.revents & libc::POLLIN) != 0 }
    }

    #[test]
    fn background_claim_does_not_wake_existing_instance() {
        let folder = std::env::temp_dir().join(format!("stasiun-instance-{}", uuid::Uuid::new_v4()));
        let mut first = Instance::claim(&folder, true).unwrap().expect("first instance");

        // A background-host launch must exit quietly without waking the running window.
        assert!(Instance::claim(&folder, false).unwrap().is_none());
        assert!(!has_pending_wake(&first.wake));

        // A normal interactive launch should wake the running instance.
        assert!(Instance::claim(&folder, true).unwrap().is_none());
        assert!(has_pending_wake(&first.wake));
        let mut byte = [0u8; 1];
        first.wake.read_exact(&mut byte).unwrap();
        assert_eq!(byte[0], 1);

        drop(first);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn only_one_owner_holds_the_data_lock() {
        let folder = std::env::temp_dir().join(format!("stasiun-lock-{}", uuid::Uuid::new_v4()));
        let mut first = lock_data(&folder).unwrap().expect("first owner");
        assert!(lock_data(&folder).unwrap().is_none());
        drop(first.stdin.take());
        first.wait().unwrap();
        let mut second = lock_data(&folder).unwrap().expect("released after the owner ends");
        drop(second.stdin.take());
        second.wait().unwrap();
        std::fs::remove_dir_all(folder).unwrap();
    }
}
