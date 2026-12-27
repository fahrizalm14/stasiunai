//! Native macOS dialogs, geolocation denial script, and child popup windows for the Browser tab.

use block2::DynBlock;
use objc2::rc::Retained;
use objc2::runtime::Bool;
use objc2::{define_class, msg_send, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSAlert, NSBackingStoreType, NSModalResponseOK, NSOpenPanel, NSTextField, NSWindow,
    NSWindowDelegate, NSWindowStyleMask,
};
use objc2_foundation::{
    NSArray, NSNotification, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURL,
};
use objc2_web_kit::{
    WKFrameInfo, WKOpenPanelParameters, WKUserContentController, WKUserScript,
    WKUserScriptInjectionTime, WKWebView, WKWindowFeatures,
};
use std::cell::RefCell;

const FIRST_BUTTON: isize = 1000;

/// Static script with zero IPC bridge so geolocation is always denied consistently.
const DENY_GEOLOCATION_JS: &str = r#"(function(){
  const denied = () => ({ code: 1, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3, message: 'Geolocation denied.' });
  const geo = {
    getCurrentPosition(_ok, err) { if (typeof err === 'function') setTimeout(() => err(denied()), 0); },
    watchPosition(_ok, err) { if (typeof err === 'function') setTimeout(() => err(denied()), 0); return 0; },
    clearWatch() {},
  };
  try { Object.defineProperty(navigator, 'geolocation', { get: () => geo, configurable: false }); } catch {}
})();"#;

pub fn install_geolocation_guard(mtm: MainThreadMarker, controller: &WKUserContentController) {
    let source = NSString::from_str(DENY_GEOLOCATION_JS);
    let script = unsafe {
        WKUserScript::initWithSource_injectionTime_forMainFrameOnly(
            mtm.alloc(),
            &source,
            WKUserScriptInjectionTime::AtDocumentStart,
            false,
        )
    };
    unsafe { controller.addUserScript(&script) };
}

fn origin_label(frame: &WKFrameInfo) -> String {
    let origin = unsafe { frame.securityOrigin() };
    let host = unsafe { origin.host() }.to_string();
    if host.is_empty() { "Halaman web".into() } else { host }
}

pub fn show_alert(mtm: MainThreadMarker, frame: &WKFrameInfo, message: &NSString, done: &DynBlock<dyn Fn()>) {
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(&origin_label(frame)));
    alert.setInformativeText(message);
    alert.addButtonWithTitle(&NSString::from_str("OK"));
    alert.runModal();
    done.call(());
}

pub fn show_confirm(mtm: MainThreadMarker, frame: &WKFrameInfo, message: &NSString, done: &DynBlock<dyn Fn(Bool)>) {
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(&origin_label(frame)));
    alert.setInformativeText(message);
    alert.addButtonWithTitle(&NSString::from_str("OK"));
    alert.addButtonWithTitle(&NSString::from_str("Batal"));
    let ok = alert.runModal() == FIRST_BUTTON;
    done.call((Bool::new(ok),));
}

pub fn show_prompt(
    mtm: MainThreadMarker,
    frame: &WKFrameInfo,
    prompt: &NSString,
    default_text: Option<&NSString>,
    done: &DynBlock<dyn Fn(*mut NSString)>,
) {
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(&origin_label(frame)));
    alert.setInformativeText(prompt);
    let field = NSTextField::initWithFrame(
        mtm.alloc(),
        NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(280.0, 24.0)),
    );
    if let Some(default) = default_text {
        field.setStringValue(default);
    }
    alert.setAccessoryView(Some(&field));
    alert.addButtonWithTitle(&NSString::from_str("OK"));
    alert.addButtonWithTitle(&NSString::from_str("Batal"));
    if alert.runModal() == FIRST_BUTTON {
        let value = field.stringValue();
        done.call((Retained::as_ptr(&value) as *mut NSString,));
    } else {
        done.call((std::ptr::null_mut(),));
    }
}

pub fn show_open_panel(
    mtm: MainThreadMarker,
    params: &WKOpenPanelParameters,
    done: &DynBlock<dyn Fn(*mut NSArray<NSURL>)>,
) {
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(unsafe { params.allowsDirectories() });
    panel.setAllowsMultipleSelection(unsafe { params.allowsMultipleSelection() });
    if panel.runModal() == NSModalResponseOK {
        let urls = panel.URLs();
        done.call((Retained::as_ptr(&urls) as *mut NSArray<NSURL>,));
    } else {
        done.call((std::ptr::null_mut(),));
    }
}

type CloseCallback = Box<dyn FnOnce(usize)>;

pub struct PopupDelegateIvars {
    key: usize,
    on_close: RefCell<Option<CloseCallback>>,
}

define_class!(
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[name = "StasiunBrowserPopupDelegate"]
    #[ivars = PopupDelegateIvars]
    pub struct PopupWindowDelegate;

    unsafe impl NSObjectProtocol for PopupWindowDelegate {}

    unsafe impl NSWindowDelegate for PopupWindowDelegate {
        #[unsafe(method(windowWillClose:))]
        fn will_close(&self, _notification: &NSNotification) {
            if let Some(callback) = self.ivars().on_close.borrow_mut().take() {
                callback(self.ivars().key);
            }
        }
    }
);

pub struct PopupWindow {
    pub window: Retained<NSWindow>,
    pub view: Retained<WKWebView>,
    _delegate: Retained<PopupWindowDelegate>,
}

impl PopupWindow {
    pub fn close(&self) {
        self._delegate.ivars().on_close.borrow_mut().take();
        unsafe {
            self.view.setNavigationDelegate(None);
            self.view.setUIDelegate(None);
            self.view.stopLoading();
        }
        self.window.setDelegate(None);
        self.window.close();
    }
}

pub fn open_popup_window(
    mtm: MainThreadMarker,
    key: usize,
    view: Retained<WKWebView>,
    features: &WKWindowFeatures,
    on_close: impl FnOnce(usize) + 'static,
) -> PopupWindow {
    let width = unsafe { features.width() }.map(|n| n.doubleValue()).unwrap_or(560.0).clamp(360.0, 1280.0);
    let height = unsafe { features.height() }.map(|n| n.doubleValue()).unwrap_or(680.0).clamp(280.0, 960.0);
    let rect = NSRect::new(NSPoint::new(120.0, 120.0), NSSize::new(width, height));
    let style = NSWindowStyleMask::Titled
        | NSWindowStyleMask::Closable
        | NSWindowStyleMask::Resizable
        | NSWindowStyleMask::Miniaturizable;
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            mtm.alloc(),
            rect,
            style,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    unsafe { window.setReleasedWhenClosed(false) };
    window.setTitle(&NSString::from_str("StasiunAI Browser"));
    let delegate = mtm.alloc::<PopupWindowDelegate>().set_ivars(PopupDelegateIvars {
        key,
        on_close: RefCell::new(Some(Box::new(on_close))),
    });
    let delegate: Retained<PopupWindowDelegate> = unsafe { msg_send![super(delegate), init] };
    window.setDelegate(Some(objc2::runtime::ProtocolObject::from_ref(&*delegate)));
    view.setFrame(NSRect::new(NSPoint::ZERO, NSSize::new(width, height)));
    window.setContentView(Some(&view));
    window.center();
    window.makeKeyAndOrderFront(None);
    PopupWindow { window, view, _delegate: delegate }
}
