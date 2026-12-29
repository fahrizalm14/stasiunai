//! Browser tab of the right panel: plain WKWebViews drawn above the app webview.
//! They are not Tauri webviews, so visited pages get no IPC bridge and no capability.

use crate::browser_pool::{LruPool, MAX_LIVE_VIEWS};
use crate::{browser_agent, browser_ui, browser_url, Fail, Host};
use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{Bool, ProtocolObject};
use objc2::{define_class, msg_send, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSView};
use objc2_foundation::{
    NSDate, NSError, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURLRequest, NSURL,
};
use objc2_web_kit::*;
use serde::Serialize;
use std::cell::RefCell;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::sync::Mutex;
use tauri::ipc::Channel;
use tauri::{State, Url, WebviewWindow};

const NS_URL_ERROR_CANCELLED: isize = -999;
/// WebKit reports a navigation refused by our own policy as an interrupted load.
const WEBKIT_ERROR_INTERRUPTED: isize = 102;
/// Size of a view that was never shown, so an agent sees a laid out page.
const UNPLACED_SIZE: NSSize = NSSize { width: 1024.0, height: 768.0 };

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadError {
    pub(crate) url: String,
    pub(crate) code: isize,
    pub(crate) message: String,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    id: String,
    alive: bool,
    visible: bool,
    title: String,
    url: String,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
    error: Option<LoadError>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", rename_all = "kebab-case")]
pub enum BrowserEvent {
    State { state: Page },
    DownloadBlocked { id: String, url: String },
    Shortcut { id: String, action: &'static str },
    Evicted { id: String },
}

static CHANNEL: Mutex<Option<Channel<BrowserEvent>>> = Mutex::new(None);

fn emit(event: BrowserEvent) {
    if let Some(channel) = CHANNEL.lock().unwrap().as_ref() {
        let _ = channel.send(event);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Viewport {
    #[default]
    Panel,
    Phone,
    Tablet,
    Desktop,
}

impl Viewport {
    fn dimensions(self) -> Option<(f64, f64)> {
        match self {
            Self::Panel => None,
            Self::Phone => Some((390.0, 844.0)),
            Self::Tablet => Some((768.0, 1024.0)),
            Self::Desktop => Some((1280.0, 800.0)),
        }
    }
}

struct BrowserEntry {
    id: String,
    view: Retained<WKWebView>,
    // WebKit keeps its delegates weakly.
    _delegate: Retained<Delegate>,
    last_error: Option<LoadError>,
    panel: NSRect,
    viewport: Viewport,
    pending_url: String,
    loading: bool,
    popups: HashMap<usize, browser_ui::PopupWindow>,
}

pub(crate) fn set_viewport(id: &str, viewport: Viewport) {
    MANAGER.with_borrow_mut(|mgr| {
        if let Some(entry) = mgr.pool.get_mut(id) {
            entry.viewport = viewport;
            entry.apply_size();
        }
    });
}

impl BrowserEntry {
    fn apply_size(&self) {
        let mut area = self.panel;
        if let Some((target_w, target_h)) = self.viewport.dimensions() {
            let width = area.size.width.min(target_w);
            let height = area.size.height.min(target_h);
            area.origin.x += (area.size.width - width) / 2.0;
            area.origin.y += (area.size.height - height) / 2.0;
            area.size = NSSize::new(width, height);
        }
        self.view.setFrame(area);
    }

    fn snapshot(&self) -> Page {
        let frame = self.view.frame();
        let current_url = unsafe { self.view.URL() }
            .and_then(|url| url.absoluteString())
            .map(|url| url.to_string())
            .unwrap_or_default();
        Page {
            id: self.id.clone(),
            alive: true,
            visible: !self.view.isHidden(),
            title: if current_url.is_empty() {
                String::new()
            } else {
                unsafe { self.view.title() }.map(|title| title.to_string()).unwrap_or_default()
            },
            url: if current_url.is_empty() { self.pending_url.clone() } else { current_url },
            loading: self.loading || unsafe { self.view.isLoading() },
            can_go_back: unsafe { self.view.canGoBack() },
            can_go_forward: unsafe { self.view.canGoForward() },
            error: self.last_error.clone(),
            x: frame.origin.x,
            y: frame.origin.y,
            width: frame.size.width,
            height: frame.size.height,
        }
    }

    fn close_popups(&mut self) {
        for (_, popup) in self.popups.drain() {
            popup.close();
        }
    }

    fn destroy(mut self, app_view: Option<&NSView>) {
        self.close_popups();
        hide_view(&self.view, app_view);
        unsafe {
            self.view.setNavigationDelegate(None);
            self.view.setUIDelegate(None);
            self.view.stopLoading();
        }
        self.view.removeFromSuperview();
    }
}

struct BrowserManager {
    /// One in-memory store per app session: shared across tabs & popups, cleared on quit.
    store: Option<Retained<WKWebsiteDataStore>>,
    pool: LruPool<BrowserEntry>,
    active_id: Option<String>,
    next_popup_key: usize,
    _key_monitor: Option<Retained<AnyObjectCompat>>,
}

type AnyObjectCompat = objc2::runtime::AnyObject;

thread_local! {
    /// WebKit objects live on the main thread only.
    static MANAGER: RefCell<BrowserManager> = RefCell::new(BrowserManager {
        store: None,
        pool: LruPool::new(MAX_LIVE_VIEWS),
        active_id: None,
        next_popup_key: 1,
        _key_monitor: None,
    });
}

fn shared_store(mtm: MainThreadMarker) -> Retained<WKWebsiteDataStore> {
    MANAGER.with_borrow_mut(|mgr| {
        mgr.store.get_or_insert_with(|| unsafe { WKWebsiteDataStore::nonPersistentDataStore(mtm) }).clone()
    })
}

fn ensure_key_monitor() {
    MANAGER.with_borrow_mut(|mgr| {
        if mgr._key_monitor.is_some() {
            return;
        }
        let block = RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
            let ev = unsafe { event.as_ref() };
            let flags = ev.modifierFlags();
            let key = ev.keyCode();
            let cmd = flags.contains(NSEventModifierFlags::Command);
            let bare = !cmd
                && !flags.contains(NSEventModifierFlags::Control)
                && !flags.contains(NSEventModifierFlags::Option)
                && !flags.contains(NSEventModifierFlags::Shift);
            let action = if bare && key == 53 {
                Some("escape")
            } else if cmd && key == 3 && !flags.contains(NSEventModifierFlags::Option) {
                Some("find")
            } else if cmd && key == 47 && !flags.contains(NSEventModifierFlags::Option) {
                Some("toggle-panel")
            } else if cmd && key == 15 && !flags.contains(NSEventModifierFlags::Option) {
                Some("reload")
            } else {
                None
            };
            if let Some(action) = action {
                let target = MANAGER.with_borrow(|mgr| {
                    let id = mgr.active_id.as_ref()?;
                    let entry = mgr.pool.get(id)?;
                    if entry.view.isHidden() { return None; }
                    let window = entry.view.window()?;
                    let focused = window.firstResponder()
                        .and_then(|responder| responder.downcast::<NSView>().ok())
                        .is_some_and(|focused| focused.isDescendantOf(&entry.view));
                    focused.then(|| id.clone())
                });
                if let Some(id) = target {
                    emit(BrowserEvent::Shortcut { id, action });
                    return std::ptr::null_mut();
                }
            }
            event.as_ptr()
        });
        let monitor = unsafe {
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &block)
        };
        mgr._key_monitor = monitor;
    });
}

fn emit_state_for(id: &str) {
    let page = MANAGER.with_borrow(|mgr| mgr.pool.get(id).map(BrowserEntry::snapshot));
    if let Some(state) = page {
        emit(BrowserEvent::State { state });
    }
}

fn stop_loading_state(id: &str) {
    MANAGER.with_borrow_mut(|mgr| {
        if let Some(entry) = mgr.pool.get_mut(id) {
            entry.loading = false;
        }
    });
    emit_state_for(id);
}

fn record_load_error(id: &str, error: &NSError, is_popup: bool) {
    if is_popup || error.code() == NS_URL_ERROR_CANCELLED {
        return;
    }
    if error.code() == WEBKIT_ERROR_INTERRUPTED && browser_agent::has_blocked(id) {
        stop_loading_state(id);
        return;
    }
    let message = error.localizedDescription().to_string();
    let code = error.code();
    let state = MANAGER.with_borrow_mut(|mgr| {
        let entry = mgr.pool.get_mut(id)?;
        let url = unsafe { entry.view.URL() }
            .and_then(|url| url.absoluteString())
            .map(|url| url.to_string())
            .unwrap_or_else(|| entry.pending_url.clone());
        entry.loading = false;
        entry.last_error = Some(LoadError { url, code, message });
        Some(entry.snapshot())
    });
    if let Some(state) = state {
        emit(BrowserEvent::State { state });
    }
}

struct DelegateIvars {
    id: String,
    own: String,
    is_popup: bool,
    popup_key: usize,
}

define_class!(
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[name = "StasiunBrowserDelegate"]
    #[ivars = DelegateIvars]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl WKNavigationDelegate for Delegate {
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn action(&self, _view: &WKWebView, action: &WKNavigationAction, decide: &DynBlock<dyn Fn(WKNavigationActionPolicy)>) {
            let main_frame = unsafe { action.targetFrame() }.is_none_or(|frame| unsafe { frame.isMainFrame() });
            let url = unsafe { action.request().URL() }
                .and_then(|url| url.absoluteString())
                .and_then(|url| Url::parse(&url.to_string()).ok());
            if unsafe { action.shouldPerformDownload() } {
                if let Some(url) = url.filter(browser_url::can_open_external) {
                    emit(BrowserEvent::DownloadBlocked { id: self.ivars().id.clone(), url: url.to_string() });
                }
                decide.call((WKNavigationActionPolicy::Cancel,));
                return;
            }
            let allow = url.is_some_and(|url| {
                (browser_url::allowed(&url, &self.ivars().own) || browser_url::allowed_in_page(&url, main_frame))
                    && browser_agent::may_open(&self.ivars().id, &url, main_frame)
            });
            if !allow && main_frame && !self.ivars().is_popup && browser_agent::has_blocked(&self.ivars().id) {
                stop_loading_state(&self.ivars().id);
            }
            decide.call((if allow { WKNavigationActionPolicy::Allow } else { WKNavigationActionPolicy::Cancel },));
        }

        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn response(&self, _view: &WKWebView, response: &WKNavigationResponse, decide: &DynBlock<dyn Fn(WKNavigationResponsePolicy)>) {
            if unsafe { response.canShowMIMEType() } {
                decide.call((WKNavigationResponsePolicy::Allow,));
                return;
            }
            if let Some(url) = unsafe { response.response().URL() }
                .and_then(|url| url.absoluteString())
                .and_then(|url| Url::parse(&url.to_string()).ok())
                .filter(browser_url::can_open_external)
            {
                emit(BrowserEvent::DownloadBlocked { id: self.ivars().id.clone(), url: url.to_string() });
            }
            decide.call((WKNavigationResponsePolicy::Cancel,));
        }

        #[unsafe(method(webView:didStartProvisionalNavigation:))]
        fn did_start(&self, _view: &WKWebView, _nav: Option<&WKNavigation>) {
            if self.ivars().is_popup { return; }
            let id = &self.ivars().id;
            MANAGER.with_borrow_mut(|mgr| {
                if let Some(entry) = mgr.pool.get_mut(id) {
                    entry.loading = true;
                    entry.last_error = None;
                }
            });
            emit_state_for(id);
        }

        #[unsafe(method(webView:didCommitNavigation:))]
        fn did_commit(&self, _view: &WKWebView, _nav: Option<&WKNavigation>) {
            if !self.ivars().is_popup { emit_state_for(&self.ivars().id); }
        }

        #[unsafe(method(webView:didFinishNavigation:))]
        fn did_finish(&self, _view: &WKWebView, _nav: Option<&WKNavigation>) {
            if self.ivars().is_popup { return; }
            let id = &self.ivars().id;
            MANAGER.with_borrow_mut(|mgr| {
                if let Some(entry) = mgr.pool.get_mut(id) {
                    entry.loading = false;
                    if let Some(url) = unsafe { entry.view.URL() }.and_then(|u| u.absoluteString()) {
                        entry.pending_url = url.to_string();
                    }
                }
            });
            emit_state_for(id);
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn did_fail_provisional(&self, _view: &WKWebView, _nav: Option<&WKNavigation>, error: &NSError) {
            record_load_error(&self.ivars().id, error, self.ivars().is_popup);
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn did_fail(&self, _view: &WKWebView, _nav: Option<&WKNavigation>, error: &NSError) {
            record_load_error(&self.ivars().id, error, self.ivars().is_popup);
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn terminated(&self, _view: &WKWebView) {
            if self.ivars().is_popup { return; }
            let id = &self.ivars().id;
            let state = MANAGER.with_borrow_mut(|mgr| {
                let entry = mgr.pool.get_mut(id)?;
                entry.loading = false;
                entry.last_error = Some(LoadError {
                    url: entry.pending_url.clone(),
                    code: -1,
                    message: "Proses halaman berhenti. Muat ulang untuk membuka kembali.".into(),
                });
                Some(entry.snapshot())
            });
            if let Some(state) = state {
                emit(BrowserEvent::State { state });
            }
        }
    }

    unsafe impl WKUIDelegate for Delegate {
        #[unsafe(method_id(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn new_window(
            &self,
            _view: &WKWebView,
            configuration: &WKWebViewConfiguration,
            action: &WKNavigationAction,
            features: &WKWindowFeatures,
        ) -> Option<Retained<WKWebView>> {
            let mtm = MainThreadMarker::from(self);
            let url = unsafe { action.request().URL() }
                .and_then(|url| url.absoluteString())
                .and_then(|url| Url::parse(&url.to_string()).ok());
            let agent_allows = url.as_ref().is_none_or(|url| browser_agent::may_open(&self.ivars().id, url, true));
            if !agent_allows || !browser_url::allowed_popup(url.as_ref(), &self.ivars().own) {
                None
            } else {
                let owner_id = self.ivars().id.clone();
                let own = self.ivars().own.clone();
                let popup_key = MANAGER.with_borrow_mut(|mgr| {
                    let key = mgr.next_popup_key;
                    mgr.next_popup_key += 1;
                    key
                });
                let popup_delegate = make_delegate(mtm, owner_id.clone(), own, true, popup_key);
                let popup_view = unsafe {
                    let view = WKWebView::initWithFrame_configuration(mtm.alloc(), NSRect::ZERO, configuration);
                    view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*popup_delegate)));
                    view.setUIDelegate(Some(ProtocolObject::from_ref(&*popup_delegate)));
                    view
                };
                let returned = popup_view.clone();
                let owner_for_close = owner_id.clone();
                let popup = browser_ui::open_popup_window(mtm, popup_key, popup_view, features, move |closed_key| {
                    cleanup_popups_of([closed_key]);
                    let removed = MANAGER.with_borrow_mut(|mgr| {
                        mgr.pool.get_mut(&owner_for_close).and_then(|entry| entry.popups.remove(&closed_key))
                    });
                    if let Some(popup) = removed {
                        popup.close();
                    }
                });
                let orphan = MANAGER.with_borrow_mut(|mgr| {
                    if let Some(entry) = mgr.pool.get_mut(&owner_id) {
                        entry.popups.insert(popup_key, popup);
                        None
                    } else {
                        Some(popup)
                    }
                });
                if let Some(popup) = orphan {
                    popup.close();
                }
                // WebKit holds delegates weakly; keep it alive until the popup closes.
                POPUP_DELEGATES.with_borrow_mut(|map| { map.insert(popup_key, popup_delegate); });
                Some(returned)
            }
        }

        #[unsafe(method(webViewDidClose:))]
        fn did_close(&self, _view: &WKWebView) {
            if !self.ivars().is_popup { return; }
            let key = self.ivars().popup_key;
            let owner_id = self.ivars().id.clone();
            POPUP_DELEGATES.with_borrow_mut(|map| { map.remove(&key); });
            let removed = MANAGER.with_borrow_mut(|mgr| {
                mgr.pool.get_mut(&owner_id).and_then(|entry| entry.popups.remove(&key))
            });
            if let Some(popup) = removed {
                popup.close();
            }
        }

        #[unsafe(method(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn alert(&self, _view: &WKWebView, message: &NSString, frame: &WKFrameInfo, done: &DynBlock<dyn Fn()>) {
            browser_ui::show_alert(MainThreadMarker::from(self), frame, message, done);
        }

        #[unsafe(method(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn confirm(&self, _view: &WKWebView, message: &NSString, frame: &WKFrameInfo, done: &DynBlock<dyn Fn(Bool)>) {
            browser_ui::show_confirm(MainThreadMarker::from(self), frame, message, done);
        }

        #[unsafe(method(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:))]
        fn prompt(
            &self,
            _view: &WKWebView,
            prompt: &NSString,
            default_text: Option<&NSString>,
            frame: &WKFrameInfo,
            done: &DynBlock<dyn Fn(*mut NSString)>,
        ) {
            browser_ui::show_prompt(MainThreadMarker::from(self), frame, prompt, default_text, done);
        }

        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        fn media(
            &self,
            _view: &WKWebView,
            _origin: &WKSecurityOrigin,
            _frame: &WKFrameInfo,
            _kind: WKMediaCaptureType,
            decide: &DynBlock<dyn Fn(WKPermissionDecision)>,
        ) {
            decide.call((WKPermissionDecision::Deny,));
        }

        #[unsafe(method(webView:requestDeviceOrientationAndMotionPermissionForOrigin:initiatedByFrame:decisionHandler:))]
        fn orientation(
            &self,
            _view: &WKWebView,
            _origin: &WKSecurityOrigin,
            _frame: &WKFrameInfo,
            decide: &DynBlock<dyn Fn(WKPermissionDecision)>,
        ) {
            decide.call((WKPermissionDecision::Deny,));
        }

        #[unsafe(method(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:))]
        fn open_panel(
            &self,
            _view: &WKWebView,
            parameters: &WKOpenPanelParameters,
            _frame: &WKFrameInfo,
            done: &DynBlock<dyn Fn(*mut objc2_foundation::NSArray<NSURL>)>,
        ) {
            browser_ui::show_open_panel(MainThreadMarker::from(self), parameters, done);
        }
    }
);

thread_local! {
    static POPUP_DELEGATES: RefCell<HashMap<usize, Retained<Delegate>>> = RefCell::new(HashMap::new());
}

fn make_delegate(
    mtm: MainThreadMarker,
    id: String,
    own: String,
    is_popup: bool,
    popup_key: usize,
) -> Retained<Delegate> {
    let delegate = mtm.alloc::<Delegate>().set_ivars(DelegateIvars { id, own, is_popup, popup_key });
    unsafe { msg_send![super(delegate), init] }
}

fn create_entry(
    mtm: MainThreadMarker,
    app_view: &NSView,
    store: &WKWebsiteDataStore,
    id: String,
    own: String,
) -> BrowserEntry {
    let delegate = make_delegate(mtm, id.clone(), own, false, 0);
    let view = unsafe {
        let configuration = WKWebViewConfiguration::new(mtm);
        configuration.setWebsiteDataStore(store);
        let controller = WKUserContentController::new(mtm);
        browser_ui::install_geolocation_guard(mtm, &controller);
        browser_agent::install_console_log(mtm, &controller);
        configuration.setUserContentController(&controller);
        // Sites such as GitHub sniff for Safari.
        configuration.setApplicationNameForUserAgent(Some(&NSString::from_str("Version/17.0 Safari/605.1.15")));
        let frame = NSRect::new(NSPoint::new(0.0, 0.0), UNPLACED_SIZE);
        let view = WKWebView::initWithFrame_configuration(mtm.alloc(), frame, &configuration);
        view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        view.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        view
    };
    view.setHidden(true);
    if let Some(parent) = unsafe { app_view.superview() } {
        parent.addSubview(&view);
    }
    BrowserEntry {
        id,
        view: view.clone(),
        _delegate: delegate,
        last_error: None,
        panel: view.frame(),
        viewport: Viewport::Panel,
        pending_url: String::new(),
        loading: false,
        popups: HashMap::new(),
    }
}

/// Area in CSS pixels of the app page.
#[derive(serde::Deserialize)]
pub struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn hide_view(view: &WKWebView, app_view: Option<&NSView>) {
    if view.isHidden() {
        return;
    }
    if let (Some(window), Some(app_view)) = (view.window(), app_view) {
        let focused = window.firstResponder()
            .and_then(|responder| responder.downcast::<NSView>().ok())
            .is_some_and(|focused| focused.isDescendantOf(view));
        if focused {
            window.makeFirstResponder(Some(app_view));
        }
    }
    view.setHidden(true);
}

/// The live view of a tab, or none when it was closed or evicted.
pub(crate) fn view_of(id: &str) -> Option<Retained<WKWebView>> {
    MANAGER.with_borrow_mut(|mgr| {
        mgr.pool.touch(id);
        mgr.pool.get(id).map(|entry| entry.view.clone())
    })
}

pub(crate) fn last_error_of(id: &str) -> Option<LoadError> {
    MANAGER.with_borrow(|mgr| mgr.pool.get(id).and_then(|entry| entry.last_error.clone()))
}

pub(crate) fn on_app_view(window: &WebviewWindow, run: impl FnOnce(MainThreadMarker, &NSView) + Send + 'static) -> Result<(), Fail> {
    window
        .with_webview(move |webview| {
            let mtm = MainThreadMarker::new().expect("with_webview runs on the main thread");
            // SAFETY: on macOS `inner` is the live WKWebView of the window, an NSView.
            run(mtm, unsafe { &*webview.inner().cast::<NSView>() });
        })
        .map_err(|error| Fail::new("EIO", &error.to_string()))
}

fn cleanup_popups_of(keys: impl IntoIterator<Item = usize>) {
    POPUP_DELEGATES.with_borrow_mut(|map| {
        for key in keys {
            map.remove(&key);
        }
    });
}

#[tauri::command]
pub fn browser_listen(on_event: Channel<BrowserEvent>) -> Result<(), Fail> {
    *CHANNEL.lock().unwrap() = Some(on_event);
    Ok(())
}

#[tauri::command]
pub fn browser_navigate(window: WebviewWindow, host: State<Host>, id: String, url: String) -> Result<(), Fail> {
    if id.is_empty() {
        return Err(Fail::new("EINVAL", "ID tab browser tidak valid."));
    }
    let own = host.preview.address().to_owned();
    let url = Url::parse(&url).ok().filter(|url| browser_url::allowed(url, &own))
        .ok_or_else(|| Fail::new("EINVAL", "Alamat tidak diizinkan."))?;
    on_app_view(&window, move |mtm, app_view| {
        ensure_key_monitor();
        let store = shared_store(mtm);
        let new_entry = MANAGER.with_borrow(|mgr| mgr.pool.get(&id).is_none())
            .then(|| create_entry(mtm, app_view, &store, id.clone(), own));
        let (view, evicted) = MANAGER.with_borrow_mut(|mgr| {
            let evicted = if let Some(entry) = new_entry {
                let protected = mgr.active_id.clone();
                mgr.pool.insert(id.clone(), entry, |key| {
                    protected.as_deref() == Some(key) || browser_agent::is_granted(key)
                })
            } else {
                mgr.pool.touch(&id);
                Vec::new()
            };
            let view = mgr.pool.get_mut(&id).map(|entry| {
                entry.pending_url = url.to_string();
                entry.last_error = None;
                entry.loading = true;
                entry.view.clone()
            });
            (view, evicted)
        });
        // Drop MANAGER borrow before destroying evicted views or calling loadRequest,
        // since WebKit may invoke navigation delegates synchronously.
        for (victim_id, victim) in evicted {
            cleanup_popups_of(victim.popups.keys().copied().collect::<Vec<_>>());
            victim.destroy(Some(app_view));
            emit(BrowserEvent::Evicted { id: victim_id });
        }
        if let Some(view) = view {
            if let Some(ns_url) = NSURL::URLWithString(&NSString::from_str(url.as_str())) {
                unsafe { view.loadRequest(&NSURLRequest::requestWithURL(&ns_url)) };
            }
        }
        emit_state_for(&id);
    })
}

#[tauri::command]
pub fn browser_place(window: WebviewWindow, id: String, frame: Option<Frame>) -> Result<(), Fail> {
    on_app_view(&window, move |_, app_view| {
        MANAGER.with_borrow_mut(|mgr| {
            let Some(frame) = frame else {
                if let Some(entry) = mgr.pool.get(&id) {
                    hide_view(&entry.view, Some(app_view));
                }
                if mgr.active_id.as_deref() == Some(id.as_str()) {
                    mgr.active_id = None;
                }
                return;
            };
            // Hide any previously shown chat view so only one occupies the panel area.
            if let Some(prev_id) = mgr.active_id.clone().filter(|prev| prev != &id) {
                if let Some(prev) = mgr.pool.get(&prev_id) {
                    hide_view(&prev.view, Some(app_view));
                }
            }
            let Some(entry) = mgr.pool.get_mut(&id) else { return };
            let Some(parent) = (unsafe { entry.view.superview() }) else { return };
            let y = if app_view.isFlipped() {
                frame.y
            } else {
                app_view.bounds().size.height - frame.y - frame.height
            };
            let area = NSRect::new(NSPoint::new(frame.x, y), NSSize::new(frame.width, frame.height));
            entry.panel = app_view.convertRect_toView(area, Some(&parent));
            entry.apply_size();
            entry.view.setHidden(false);
            mgr.active_id = Some(id.clone());
            mgr.pool.touch(&id);
        });
    })
}

fn with_view(
    window: &WebviewWindow,
    id: String,
    prepare: impl FnOnce(&mut BrowserEntry) -> (Retained<WKWebView>, String) + Send + 'static,
    run: impl FnOnce(&WKWebView, &str) + Send + 'static,
) -> Result<(), Fail> {
    on_app_view(window, move |_, _| {
        let target = MANAGER.with_borrow_mut(|mgr| mgr.pool.get_mut(&id).map(prepare));
        if let Some((view, pending_url)) = target {
            run(&view, &pending_url);
            emit_state_for(&id);
        }
    })
}

#[tauri::command]
pub fn browser_back(window: WebviewWindow, id: String) -> Result<(), Fail> {
    with_view(
        &window,
        id,
        |entry| {
            if unsafe { entry.view.canGoBack() } {
                entry.last_error = None;
            }
            (entry.view.clone(), String::new())
        },
        |view, _| {
            if unsafe { view.canGoBack() } {
                unsafe { view.goBack() };
            }
        },
    )
}

#[tauri::command]
pub fn browser_forward(window: WebviewWindow, id: String) -> Result<(), Fail> {
    with_view(
        &window,
        id,
        |entry| {
            if unsafe { entry.view.canGoForward() } {
                entry.last_error = None;
            }
            (entry.view.clone(), String::new())
        },
        |view, _| {
            if unsafe { view.canGoForward() } {
                unsafe { view.goForward() };
            }
        },
    )
}

#[tauri::command]
pub fn browser_reload(window: WebviewWindow, id: String) -> Result<(), Fail> {
    with_view(
        &window,
        id,
        |entry| {
            entry.last_error = None;
            (entry.view.clone(), entry.pending_url.clone())
        },
        |view, pending_url| {
            let current = unsafe { view.URL() }.and_then(|url| url.absoluteString());
            if current.is_some() {
                unsafe { view.reload() };
            } else if !pending_url.is_empty() {
                if let Some(ns_url) = NSURL::URLWithString(&NSString::from_str(pending_url)) {
                    unsafe { view.loadRequest(&NSURLRequest::requestWithURL(&ns_url)) };
                }
            }
        },
    )
}

#[tauri::command]
pub fn browser_stop(window: WebviewWindow, id: String) -> Result<(), Fail> {
    with_view(
        &window,
        id,
        |entry| {
            entry.loading = false;
            (entry.view.clone(), String::new())
        },
        |view, _| unsafe { view.stopLoading() },
    )
}

#[tauri::command]
pub async fn browser_find(
    window: WebviewWindow,
    id: String,
    query: String,
    backwards: Option<bool>,
    case_sensitive: Option<bool>,
) -> Result<bool, Fail> {
    if query.is_empty() {
        return Ok(false);
    }
    let (send, receive) = std::sync::mpsc::channel();
    on_app_view(&window, move |mtm, _| {
        let view = MANAGER.with_borrow(|mgr| mgr.pool.get(&id).map(|entry| entry.view.clone()));
        let Some(view) = view else {
            let _ = send.send(false);
            return;
        };
        let config = unsafe { WKFindConfiguration::new(mtm) };
        unsafe {
            config.setBackwards(backwards.unwrap_or(false));
            config.setCaseSensitive(case_sensitive.unwrap_or(false));
            config.setWraps(true);
        }
        let sender = Mutex::new(Some(send));
        let done = RcBlock::new(move |result: NonNull<WKFindResult>| {
            let matched = unsafe { result.as_ref().matchFound() };
            if let Some(tx) = sender.lock().unwrap().take() {
                let _ = tx.send(matched);
            }
        });
        unsafe {
            view.findString_withConfiguration_completionHandler(
                &NSString::from_str(&query),
                Some(&config),
                &done,
            );
        }
    })?;
    receive.recv().map_err(|error| Fail::new("EIO", &error.to_string()))
}

pub fn close_all() {
    browser_agent::forget_all();
    let all = MANAGER.with_borrow_mut(|mgr| {
        mgr.active_id = None;
        mgr.pool.drain_all()
    });
    for (_, entry) in all {
        cleanup_popups_of(entry.popups.keys().copied().collect::<Vec<_>>());
        entry.destroy(None);
    }
    POPUP_DELEGATES.with_borrow_mut(HashMap::clear);
}

#[tauri::command]
pub fn browser_close(window: WebviewWindow, id: String) -> Result<(), Fail> {
    browser_agent::forget(&id);
    on_app_view(&window, move |_, app_view| {
        let removed = MANAGER.with_borrow_mut(|mgr| {
            if mgr.active_id.as_deref() == Some(id.as_str()) {
                mgr.active_id = None;
            }
            mgr.pool.remove(&id)
        });
        if let Some(entry) = removed {
            cleanup_popups_of(entry.popups.keys().copied().collect::<Vec<_>>());
            entry.destroy(Some(app_view));
        }
    })
}

#[tauri::command]
pub async fn browser_state(window: WebviewWindow, id: String) -> Result<Page, Fail> {
    let (send, receive) = std::sync::mpsc::channel();
    on_app_view(&window, move |_, _| {
        let page = MANAGER.with_borrow(|mgr| mgr.pool.get(&id).map(BrowserEntry::snapshot));
        let _ = send.send(page.unwrap_or_else(|| Page { id, ..Page::default() }));
    })?;
    receive.recv().map_err(|error| Fail::new("EIO", &error.to_string()))
}

#[tauri::command]
pub async fn browser_clear_data(window: WebviewWindow) -> Result<(), Fail> {
    let (send, receive) = std::sync::mpsc::channel();
    on_app_view(&window, move |mtm, _| {
        // Close every popup first so no window holds stale auth state.
        let (popup_keys, popups): (Vec<usize>, Vec<browser_ui::PopupWindow>) = MANAGER.with_borrow_mut(|mgr| {
            let mut keys = Vec::new();
            let mut windows = Vec::new();
            for entry in mgr.pool.values_mut() {
                for (key, popup) in entry.popups.drain() {
                    keys.push(key);
                    windows.push(popup);
                }
            }
            (keys, windows)
        });
        for popup in popups {
            popup.close();
        }
        cleanup_popups_of(popup_keys);
        let store = shared_store(mtm);
        let types = unsafe { WKWebsiteDataStore::allWebsiteDataTypes(mtm) };
        let since = NSDate::distantPast();
        let sender = Mutex::new(Some(send));
        let done = RcBlock::new(move || {
            if let Some(tx) = sender.lock().unwrap().take() {
                let _ = tx.send(());
            }
        });
        unsafe { store.removeDataOfTypes_modifiedSince_completionHandler(&types, &since, &done) };
    })?;
    receive.recv().map_err(|error| Fail::new("EIO", &error.to_string()))
}

#[tauri::command(async)]
pub fn browser_open_external(host: State<'_, Host>, url: String) -> Result<(), Fail> {
    let parsed = Url::parse(&url).ok().filter(browser_url::can_open_external)
        .ok_or_else(|| Fail::new("EINVAL", "Alamat eksternal tidak diizinkan."))?;
    #[cfg(feature = "contract-test")]
    {
        let _ = std::fs::write(host.home.join("opened-link"), parsed.as_str());
        return Ok(());
    }
    #[cfg(not(feature = "contract-test"))]
    {
        let _ = host;
        let status = std::process::Command::new("/usr/bin/open").arg(parsed.as_str()).spawn()?;
        let _ = status;
        Ok(())
    }
}
