use std::sync::Mutex;
use tauri::{ipc::Channel, AppHandle};

// A notification can launch the process before the main webview or its history exists.
type Listener = std::sync::Arc<dyn Fn(String) -> bool + Send + Sync>;

#[derive(Default)]
struct Clicks {
    pending: Vec<String>,
    listener: Option<Listener>,
}

static CLICKS: Mutex<Clicks> = Mutex::new(Clicks {
    pending: Vec::new(),
    listener: None,
});

pub fn disconnect() {
    CLICKS.lock().unwrap().listener = None;
}

fn deliver(id: String) {
    // Window operations can dispatch to the main thread, which also handles page reloads.
    let listener = {
        let mut clicks = CLICKS.lock().unwrap();
        let Some(listener) = clicks.listener.clone() else {
            clicks.pending.push(id);
            return;
        };
        listener
    };
    if !listener(id.clone()) {
        CLICKS.lock().unwrap().pending.push(id);
    }
}

fn listen(listener: Listener) {
    let pending = {
        let mut clicks = CLICKS.lock().unwrap();
        clicks.listener = Some(listener);
        std::mem::take(&mut clicks.pending)
    };
    for id in pending {
        deliver(id);
    }
}

#[tauri::command]
pub fn notification_listen(app: AppHandle, on_click: Channel<String>) {
    listen(std::sync::Arc::new(move |id| {
        #[cfg(target_os = "macos")]
        let _ = app.show();
        crate::lifecycle::show(&app);
        on_click.send(id).is_ok()
    }));
}

#[cfg(target_os = "macos")]
extern "C" {
    fn stasiun_install_notifications(open: extern "C" fn(*const std::ffi::c_char));
    fn stasiun_notify(text: *const std::ffi::c_char, chat: *const std::ffi::c_char) -> bool;
}

pub fn install() {
    #[cfg(target_os = "macos")]
    {
        extern "C" fn open(chat: *const std::ffi::c_char) {
            if !chat.is_null() {
                // The delegate keeps the UTF-8 buffer alive for this callback only.
                if let Ok(id) = unsafe { std::ffi::CStr::from_ptr(chat) }.to_str() {
                    deliver(id.to_owned());
                }
            }
        }
        unsafe { stasiun_install_notifications(open) };
    }
}

#[tauri::command]
pub async fn app_notify(text: String, conversation_id: Option<String>) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        let (Ok(body), Ok(chat)) = (
            CString::new(text),
            CString::new(conversation_id.unwrap_or_default()),
        ) else {
            return false;
        };
        tauri::async_runtime::spawn_blocking(move || unsafe {
            stasiun_notify(body.as_ptr(), chat.as_ptr())
        })
        .await
        .unwrap_or(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (text, conversation_id);
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Arc};

    #[test]
    fn clicks_wait_for_the_main_page_after_launch_and_reload() {
        let (send, receive) = mpsc::channel();
        let listener: Listener = Arc::new(move |id| send.send(id).is_ok());
        deliver("cold".into());
        assert!(receive.try_recv().is_err());
        listen(listener.clone());
        deliver("live".into());
        disconnect();
        deliver("reload".into());
        assert_eq!(receive.try_iter().collect::<Vec<_>>(), ["cold", "live"]);
        listen(listener);
        assert_eq!(receive.try_iter().collect::<Vec<_>>(), ["reload"]);
        disconnect();
    }

    #[test]
    fn unbundled_process_reports_failed_delivery() {
        assert!(!tauri::async_runtime::block_on(app_notify("test".into(), Some("chat".into()))));
    }
}
