//! What an agent may do with a browser view. Without a grant from `browser_agent_allow` every read fails,
//! and while a grant exists the view cannot leave the local servers and the sites the user approved.

use crate::browser::{last_error_of, on_app_view, view_of, LoadError, Viewport};
use crate::{browser_url, Fail};
use block2::RcBlock;
use objc2::runtime::AnyObject;
use objc2::{AnyThread, MainThreadMarker};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSImageCompressionFactor};
use objc2_foundation::{NSDataBase64EncodingOptions, NSDictionary, NSError, NSNumber, NSString};
use objc2_web_kit::*;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::mpsc::{channel, Sender};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tauri::{Url, WebviewWindow};

const CONSOLE_JS: &str = include_str!("browser_console.js");
const NETWORK_JS: &str = include_str!("browser_network.js");
const READ_JS: &str = include_str!("browser_read.js");
const PICK_JS: &str = include_str!("browser_pick.js");
const CONSOLE_READ_JS: &str = "typeof window.__stasiunConsole === 'function' ? String(window.__stasiunConsole()) : ''";
const NETWORK_READ_JS: &str = "typeof window.__stasiunNetwork === 'function' ? String(window.__stasiunNetwork()) : ''";
const PICK_POLL_JS: &str = "typeof window.__stasiunPickResult === 'string' ? window.__stasiunPickResult : ''";
const PICK_CANCEL_JS: &str = "if (typeof window.__stasiunPickCancel === 'function') window.__stasiunPickCancel(); 'ok'";
const ANSWER_LIMIT: usize = 1_500_000;
const ANSWER_TIMEOUT: Duration = Duration::from_secs(15);
const SCREENSHOT_PIXELS: f64 = 1024.0;
const SCREENSHOT_JPEG_QUALITY: f64 = 0.65;

#[derive(Default)]
struct Grant {
    /// Origins outside the local servers that the user approved for this chat.
    origins: Vec<String>,
    /// The last page address refused because of this grant.
    blocked: Option<String>,
}

static GRANTS: LazyLock<Mutex<HashMap<String, Grant>>> = LazyLock::new(Mutex::default);

#[derive(Serialize)]
pub struct Answer {
    url: String,
    value: String,
}

/// Whether the view `id` may open `url`. Views no agent is using are not limited here.
pub fn may_open(id: &str, url: &Url, main_frame: bool) -> bool {
    let mut grants = GRANTS.lock().unwrap();
    let Some(grant) = grants.get_mut(id) else { return true };
    if matches!(url.scheme(), "about" | "data" | "blob") || browser_url::agent_allowed(url, &grant.origins) {
        return true;
    }
    if main_frame {
        grant.blocked = Some(url.to_string());
    }
    false
}

pub fn is_granted(id: &str) -> bool {
    GRANTS.lock().unwrap().contains_key(id)
}

pub fn has_blocked(id: &str) -> bool {
    GRANTS.lock().unwrap().get(id).is_some_and(|grant| grant.blocked.is_some())
}

pub fn forget(id: &str) {
    GRANTS.lock().unwrap().remove(id);
}

pub fn forget_all() {
    GRANTS.lock().unwrap().clear();
}

/// The page address when the agent may still see it, checked before and after every read.
/// An empty/unparseable URL after a failed provisional load reports `ELOAD`, not `EACCES`.
fn classify_url(url: &str, origins: &[String], last_error: impl FnOnce() -> Option<LoadError>) -> Result<String, Fail> {
    if let Ok(parsed) = Url::parse(url) {
        return if browser_url::agent_allowed(&parsed, origins) {
            Ok(url.to_string())
        } else {
            Err(Fail::new("EACCES", "Halaman ini belum diizinkan untuk agen."))
        };
    }
    if let Some(error) = last_error() {
        return Err(Fail::new("ELOAD", &format!("Halaman gagal dimuat ({}): {}", error.code, error.message)));
    }
    Err(Fail::new("EACCES", "Halaman ini belum diizinkan untuk agen."))
}

fn visible_url(id: &str, view: &WKWebView) -> Result<String, Fail> {
    let origins = {
        let grants = GRANTS.lock().unwrap();
        let Some(grant) = grants.get(id) else {
            return Err(Fail::new("EPERM", "Akses agen ke Browser sudah dihentikan."));
        };
        grant.origins.clone()
    };
    let url = current_url(view);
    classify_url(&url, &origins, || last_error_of(id))
}

fn current_url(view: &WKWebView) -> String {
    unsafe { view.URL() }.and_then(|url| url.absoluteString()).map(|url| url.to_string()).unwrap_or_default()
}

pub fn install_console_log(mtm: MainThreadMarker, controller: &WKUserContentController) {
    for source in [CONSOLE_JS, NETWORK_JS] {
        let script = unsafe {
            WKUserScript::initWithSource_injectionTime_forMainFrameOnly(
                mtm.alloc(),
                &NSString::from_str(source),
                WKUserScriptInjectionTime::AtDocumentStart,
                true,
            )
        };
        unsafe { controller.addUserScript(&script) };
    }
}

/// Start, change or (with `None`) end the agent's access to one view.
#[tauri::command]
pub fn browser_agent_allow(window: WebviewWindow, id: String, origins: Option<Vec<String>>) -> Result<(), Fail> {
    let reset = origins.is_none();
    update_grant(id.clone(), origins)?;
    if reset {
        on_app_view(&window, move |_, _| crate::browser::set_viewport(&id, Viewport::Panel))?;
    }
    Ok(())
}

fn update_grant(id: String, origins: Option<Vec<String>>) -> Result<(), Fail> {
    if id.is_empty() {
        return Err(Fail::new("EINVAL", "ID tab browser tidak valid."));
    }
    let mut grants = GRANTS.lock().unwrap();
    match origins {
        Some(origins) => grants.entry(id).or_default().origins = origins,
        None => { grants.remove(&id); }
    }
    Ok(())
}

/// The refused address since the last call, if any.
#[tauri::command]
pub fn browser_agent_blocked(id: String) -> Option<String> {
    GRANTS.lock().unwrap().get_mut(&id).and_then(|grant| grant.blocked.take())
}

type Reply = Result<Answer, Fail>;

fn once(send: Sender<Reply>) -> impl Fn(Reply) + Clone {
    // The receiver takes the first reply; later ones have nobody waiting.
    move |reply| { let _ = send.send(reply); }
}

fn evaluate(window: &WebviewWindow, id: String, script: String, isolated: bool, by_agent: bool) -> Reply {
    let (send, receive) = channel();
    on_app_view(window, move |mtm, _| {
        let reply = once(send);
        let Some(view) = view_of(&id) else {
            reply(Err(Fail::new("ENOENT", "Halaman sudah dilepas.")));
            return;
        };
        if by_agent {
            if let Err(error) = visible_url(&id, &view) {
                reply(Err(error));
                return;
            }
        }
        let world = unsafe {
            if isolated { WKContentWorld::worldWithName(&NSString::from_str("stasiunai-agent"), mtm) } else { WKContentWorld::pageWorld(mtm) }
        };
        let seen = view.clone();
        let done = RcBlock::new(move |value: *mut AnyObject, _error: *mut NSError| {
            let url = if by_agent { visible_url(&id, &seen) } else { Ok(current_url(&seen)) };
            // SAFETY: WebKit passes a live object or nil.
            let text = unsafe { value.as_ref() }.and_then(|value| value.downcast_ref::<NSString>()).map(|text| text.to_string());
            reply(url.and_then(|url| match text {
                Some(value) if value.len() <= ANSWER_LIMIT => Ok(Answer { url, value }),
                _ => Err(Fail::new("EIO", "Isi halaman tidak bisa dibaca.")),
            }));
        });
        unsafe {
            view.evaluateJavaScript_inFrame_inContentWorld_completionHandler(
                &NSString::from_str(&script), None, &world, Some(&done),
            );
        }
    })?;
    receive.recv_timeout(ANSWER_TIMEOUT).map_err(|_| Fail::new("ETIMEDOUT", "Halaman tidak merespons."))?
}

#[tauri::command]
pub async fn browser_agent_read(window: WebviewWindow, id: String) -> Reply {
    evaluate(&window, id, READ_JS.into(), true, true)
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Action {
    Click {
        #[serde(default)]
        selector: Option<String>,
        #[serde(default, rename = "ref")]
        element_ref: Option<u32>,
        #[serde(default)]
        text: Option<String>,
    },
    Type {
        #[serde(default)]
        selector: Option<String>,
        #[serde(default, rename = "ref")]
        element_ref: Option<u32>,
        #[serde(default)]
        text: Option<String>,
        #[serde(rename = "textValue")]
        text_value: String,
    },
    Scroll {
        #[serde(default)]
        selector: Option<String>,
        #[serde(default, rename = "ref")]
        element_ref: Option<u32>,
        #[serde(default)]
        text: Option<String>,
        y: i32,
    },
    Wait {
        #[serde(default)]
        selector: Option<String>,
        #[serde(default, rename = "ref")]
        element_ref: Option<u32>,
        #[serde(default)]
        text: Option<String>,
    },
    Press {
        #[serde(default)]
        selector: Option<String>,
        #[serde(default, rename = "ref")]
        element_ref: Option<u32>,
        #[serde(default)]
        text: Option<String>,
        key: String,
    },
    Select {
        #[serde(default)]
        selector: Option<String>,
        #[serde(default, rename = "ref")]
        element_ref: Option<u32>,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        value: Option<String>,
        #[serde(default)]
        label: Option<String>,
    },
    Hover {
        #[serde(default)]
        selector: Option<String>,
        #[serde(default, rename = "ref")]
        element_ref: Option<u32>,
        #[serde(default)]
        text: Option<String>,
    },
    Resize { mode: Viewport },
}

#[tauri::command]
pub async fn browser_agent_action(window: WebviewWindow, id: String, action: Action) -> Reply {
    if let Action::Resize { mode } = action {
        let (send, receive) = channel();
        on_app_view(&window, move |_, _| {
            let result = view_of(&id).ok_or_else(|| Fail::new("ENOENT", "Halaman sudah dilepas."))
                .and_then(|view| {
                    let url = visible_url(&id, &view)?;
                    crate::browser::set_viewport(&id, mode);
                    let size = view.frame().size;
                    Ok(Answer { url, value: format!("{}x{}", size.width.round(), size.height.round()) })
                });
            let _ = send.send(result);
        })?;
        return receive.recv_timeout(ANSWER_TIMEOUT).map_err(|_| Fail::new("ETIMEDOUT", "Halaman tidak merespons."))?;
    }
    let args = serde_json::to_string(&action).map_err(|_| Fail::new("EINVAL", "Aksi tidak valid."))?;
    let script = format!("{}({args})", include_str!("browser_action.js"));
    evaluate(&window, id, script, true, true)
}

/// Console errors of the current document. `by_agent` is false when the user asks for them.
#[tauri::command]
pub async fn browser_agent_console(window: WebviewWindow, id: String, by_agent: bool) -> Reply {
    evaluate(&window, id, CONSOLE_READ_JS.into(), false, by_agent)
}

/// Failed network requests recorded for the current document.
#[tauri::command]
pub async fn browser_agent_network(window: WebviewWindow, id: String) -> Reply {
    evaluate(&window, id, NETWORK_READ_JS.into(), false, true)
}

/// Starts user-driven element picking inside the isolated content world.
#[tauri::command]
pub async fn browser_agent_pick_start(window: WebviewWindow, id: String) -> Reply {
    evaluate(&window, id, PICK_JS.into(), true, false)
}

/// Returns the JSON payload of the picked/cancelled element, or an empty string while waiting.
#[tauri::command]
pub async fn browser_agent_pick_poll(window: WebviewWindow, id: String) -> Reply {
    evaluate(&window, id, PICK_POLL_JS.into(), true, false)
}

/// Cancels an active element picker session and removes its overlay.
#[tauri::command]
pub async fn browser_agent_pick_cancel(window: WebviewWindow, id: String) -> Reply {
    evaluate(&window, id, PICK_CANCEL_JS.into(), true, false)
}

/// Compute the WKSnapshotConfiguration point width so neither rendered pixel dimension exceeds `max_pixels`.
fn snapshot_width(frame_width: f64, frame_height: f64, scale: f64, max_pixels: f64) -> f64 {
    let safe_scale = scale.max(1.0);
    let safe_w = frame_width.max(1.0);
    let safe_h = frame_height.max(1.0);
    let factor = (max_pixels / (safe_w * safe_scale)).min(max_pixels / (safe_h * safe_scale)).min(1.0);
    (safe_w * factor).max(1.0)
}

fn downscaled_bitmap(bitmap: &NSBitmapImageRep, max_pixels: f64) -> Option<objc2::rc::Retained<NSBitmapImageRep>> {
    let pw = bitmap.pixelsWide() as f64;
    let ph = bitmap.pixelsHigh() as f64;
    if pw <= max_pixels && ph <= max_pixels {
        return None;
    }
    let factor = (max_pixels / pw).min(max_pixels / ph);
    let target_w = (pw * factor).round().max(1.0) as isize;
    let target_h = (ph * factor).round().max(1.0) as isize;
    let rep = unsafe {
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            NSBitmapImageRep::alloc(),
            std::ptr::null_mut(),
            target_w,
            target_h,
            8,
            4,
            true,
            false,
            objc2_app_kit::NSCalibratedRGBColorSpace,
            0,
            0,
        )
    }?;
    let prev = objc2_app_kit::NSGraphicsContext::currentContext();
    let ctx = objc2_app_kit::NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep)?;
    objc2_app_kit::NSGraphicsContext::setCurrentContext(Some(&ctx));
    let dest = objc2_foundation::NSRect::new(
        objc2_foundation::NSPoint::new(0.0, 0.0),
        objc2_foundation::NSSize::new(target_w as f64, target_h as f64),
    );
    bitmap.drawInRect(dest);
    ctx.flushGraphics();
    objc2_app_kit::NSGraphicsContext::setCurrentContext(prev.as_deref());
    Some(rep)
}

fn jpeg_base64(image: &NSImage) -> Option<String> {
    let raw = NSBitmapImageRep::imageRepWithData(&*image.TIFFRepresentation()?)?;
    let resized = downscaled_bitmap(&raw, SCREENSHOT_PIXELS);
    let bitmap = resized.as_deref().unwrap_or(&raw);
    let quality = NSNumber::new_f64(SCREENSHOT_JPEG_QUALITY);
    let options = NSDictionary::from_slices(&[unsafe { NSImageCompressionFactor }], &[&**quality as &AnyObject]);
    let jpeg = unsafe { bitmap.representationUsingType_properties(NSBitmapImageFileType::JPEG, &options) }?;
    Some(jpeg.base64EncodedStringWithOptions(NSDataBase64EncodingOptions::empty()).to_string())
}

/// The visible part of the page as a base64 JPEG. Works for a hidden view as well.
/// `by_agent` defaults to true so agent calls remain restricted to approved origins.
#[tauri::command]
pub async fn browser_agent_screenshot(window: WebviewWindow, id: String, by_agent: Option<bool>) -> Reply {
    let by_agent = by_agent.unwrap_or(true);
    let (send, receive) = channel();
    on_app_view(&window, move |mtm, app_view| {
        let reply = once(send);
        let Some(view) = view_of(&id) else {
            reply(Err(Fail::new("ENOENT", "Halaman sudah dilepas.")));
            return;
        };
        if by_agent {
            if let Err(error) = visible_url(&id, &view) {
                reply(Err(error));
                return;
            }
        }
        let scale = app_view.window().map_or(1.0, |window| window.backingScaleFactor()).max(1.0);
        let size = view.frame().size;
        let width = snapshot_width(size.width, size.height, scale, SCREENSHOT_PIXELS);
        let config = unsafe { WKSnapshotConfiguration::new(mtm) };
        unsafe {
            config.setSnapshotWidth(Some(&NSNumber::new_f64(width)));
            // A hidden or covered view gets no screen update, so waiting for one could never finish.
            config.setAfterScreenUpdates(false);
        }
        let seen = view.clone();
        let done = RcBlock::new(move |image: *mut NSImage, _error: *mut NSError| {
            // SAFETY: WebKit passes a live image or nil.
            let image = unsafe { image.as_ref() }.and_then(jpeg_base64);
            let url = if by_agent { visible_url(&id, &seen) } else { Ok(current_url(&seen)) };
            reply(url.and_then(|url| match image {
                Some(value) => Ok(Answer { url, value }),
                None => Err(Fail::new("EIO", "Screenshot gagal dibuat.")),
            }));
        });
        unsafe { view.takeSnapshotWithConfiguration_completionHandler(Some(&config), &done) };
    })?;
    receive.recv_timeout(ANSWER_TIMEOUT).map_err(|_| Fail::new("ETIMEDOUT", "Screenshot tidak selesai."))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(id: &str, url: &str, main_frame: bool) -> bool {
        may_open(id, &Url::parse(url).unwrap(), main_frame)
    }

    #[test]
    fn a_grant_limits_only_its_own_view() {
        update_grant("limited".into(), Some(vec!["https://docs.example".into()])).unwrap();
        assert!(is_granted("limited"));
        assert!(!is_granted("other"));
        assert!(open("limited", "http://localhost:5173/a", true));
        assert!(open("limited", "https://docs.example/page", true));
        assert!(open("limited", "about:blank", true));
        assert!(!open("limited", "https://docs.example.evil.test/", true));
        assert!(open("other", "https://evil.test/", true));
        assert_eq!(browser_agent_blocked("limited".into()).as_deref(), Some("https://docs.example.evil.test/"));
        assert_eq!(browser_agent_blocked("limited".into()), None);
        assert!(!open("limited", "https://frame.test/", false));
        assert!(!has_blocked("limited"));
        update_grant("limited".into(), None).unwrap();
        assert!(open("limited", "https://evil.test/", true));
    }

    #[test]
    fn action_schema_accepts_ref_text_press_select_hover_and_viewport_modes() {
        let parsed: Action = serde_json::from_str(r#"{"kind":"click","ref":3}"#).unwrap();
        assert!(matches!(parsed, Action::Click { element_ref: Some(3), .. }));
        let typed: Action = serde_json::from_str(r#"{"kind":"type","text":"Email","textValue":"a@b.test"}"#).unwrap();
        assert!(matches!(typed, Action::Type { text: Some(_), .. }));
        let pressed: Action = serde_json::from_str(r#"{"kind":"press","key":"Enter"}"#).unwrap();
        assert!(matches!(pressed, Action::Press { key, .. } if key == "Enter"));
        let selected: Action = serde_json::from_str(r#"{"kind":"select","ref":2,"label":"Pro"}"#).unwrap();
        assert!(matches!(selected, Action::Select { element_ref: Some(2), .. }));
        let hovered: Action = serde_json::from_str(r#"{"kind":"hover","selector":".menu"}"#).unwrap();
        assert!(matches!(hovered, Action::Hover { .. }));
        for mode in ["panel", "phone", "tablet", "desktop"] {
            let resized: Action = serde_json::from_str(&format!(r#"{{"kind":"resize","mode":"{mode}"}}"#)).unwrap();
            assert!(matches!(resized, Action::Resize { .. }));
        }
    }

    #[test]
    fn snapshot_width_caps_both_dimensions_on_retina_displays() {
        assert!((snapshot_width(1280.0, 800.0, 2.0, 1024.0) - 512.0).abs() < 0.01);
        assert!((snapshot_width(390.0, 844.0, 2.0, 1024.0) - 236.59).abs() < 0.1);
        assert!((snapshot_width(800.0, 600.0, 1.0, 1024.0) - 800.0).abs() < 0.01);
    }

    #[test]
    fn empty_url_with_load_error_reports_eload_instead_of_eacces() {
        let err = LoadError { url: "http://app.localhost:3000/".into(), code: -1022, message: "ATS blocked".into() };
        let failed = classify_url("", &[], || Some(err.clone())).unwrap_err();
        assert_eq!(failed.code, "ELOAD");
        assert!(failed.message.contains("-1022"));
        let denied = classify_url("https://blocked.test/", &[], || Some(err)).unwrap_err();
        assert_eq!(denied.code, "EACCES");
        let empty = classify_url("", &[], || None).unwrap_err();
        assert_eq!(empty.code, "EACCES");
        assert_eq!(classify_url("http://localhost:3000/", &[], || None).unwrap(), "http://localhost:3000/");
    }
}
