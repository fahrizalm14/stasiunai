//! Browser tab of the right panel: one plain WKWebView above the app webview.
//! It is not a Tauri webview, so visited pages get no IPC bridge and no capability.

use crate::{browser_url, Fail, Host};
use block2::DynBlock;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{define_class, msg_send, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::NSView;
use objc2_foundation::{NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURLRequest, NSURL};
use objc2_web_kit::*;
use std::cell::RefCell;
use tauri::{State, Url, WebviewWindow};

struct Browser {
    view: Retained<WKWebView>,
    // WebKit keeps its delegates weakly.
    _delegate: Retained<Delegate>,
}

thread_local! {
    /// WebKit objects live on the main thread only.
    static BROWSER: RefCell<Option<Browser>> = const { RefCell::new(None) };
}

define_class!(
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[name = "StasiunBrowserDelegate"]
    #[ivars = String]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl WKNavigationDelegate for Delegate {
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn action(&self, _view: &WKWebView, action: &WKNavigationAction, decide: &DynBlock<dyn Fn(WKNavigationActionPolicy)>) {
            // No target frame means a new window, which would become the page itself.
            let main_frame = unsafe { action.targetFrame() }.is_none_or(|frame| unsafe { frame.isMainFrame() });
            let url = unsafe { action.request().URL() }
                .and_then(|url| url.absoluteString())
                .and_then(|url| Url::parse(&url.to_string()).ok());
            let allow = !unsafe { action.shouldPerformDownload() } && url.is_some_and(|url| {
                browser_url::allowed(&url, self.ivars()) || browser_url::allowed_in_page(&url, main_frame)
            });
            decide.call((if allow { WKNavigationActionPolicy::Allow } else { WKNavigationActionPolicy::Cancel },));
        }

        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn response(&self, _view: &WKWebView, response: &WKNavigationResponse, decide: &DynBlock<dyn Fn(WKNavigationResponsePolicy)>) {
            // What the page cannot show would be a download.
            let allow = unsafe { response.canShowMIMEType() };
            decide.call((if allow { WKNavigationResponsePolicy::Allow } else { WKNavigationResponsePolicy::Cancel },));
        }
    }

    unsafe impl WKUIDelegate for Delegate {
        #[unsafe(method_id(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn new_window(
            &self,
            view: &WKWebView,
            _configuration: &WKWebViewConfiguration,
            action: &WKNavigationAction,
            _features: &WKWindowFeatures,
        ) -> Option<Retained<WKWebView>> {
            // Opens in the same view; the navigation policy still decides.
            unsafe { view.loadRequest(&action.request()) };
            None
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
    }
);

/// Cookies and storage of visited pages, kept apart from the app's own and across restarts.
fn data_store(mtm: MainThreadMarker) -> Retained<WKWebsiteDataStore> {
    #[cfg(not(feature = "contract-test"))]
    unsafe {
        let id = objc2_foundation::NSUUID::from_bytes(*b"StasiunAIBrowser");
        WKWebsiteDataStore::dataStoreForIdentifier(&id, mtm)
    }
    #[cfg(feature = "contract-test")]
    unsafe {
        WKWebsiteDataStore::nonPersistentDataStore(mtm)
    }
}

fn create(mtm: MainThreadMarker, app_view: &NSView, own: String) -> Browser {
    let delegate = mtm.alloc::<Delegate>().set_ivars(own);
    let delegate: Retained<Delegate> = unsafe { msg_send![super(delegate), init] };
    let view = unsafe {
        let configuration = WKWebViewConfiguration::new(mtm);
        configuration.setWebsiteDataStore(&data_store(mtm));
        // Sites such as GitHub sniff for Safari.
        configuration.setApplicationNameForUserAgent(Some(&NSString::from_str("Version/17.0 Safari/605.1.15")));
        let view = WKWebView::initWithFrame_configuration(mtm.alloc(), NSRect::ZERO, &configuration);
        view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        view.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        view
    };
    view.setHidden(true);
    if let Some(parent) = unsafe { app_view.superview() } {
        parent.addSubview(&view);
    }
    Browser { view, _delegate: delegate }
}

/// Area in CSS pixels of the app page.
#[derive(serde::Deserialize)]
pub struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// Keeps keyboard input in the app when the hidden or removed page had it.
fn hide_view(view: &WKWebView) {
    if view.isHidden() {
        return;
    }
    if let (Some(window), Some(parent)) = (view.window(), unsafe { view.superview() }) {
        let focused = window.firstResponder()
            .and_then(|responder| responder.downcast::<NSView>().ok())
            .is_some_and(|focused| focused.isDescendantOf(view));
        if focused {
            // The app webview is the sibling below.
            if let Some(app_view) = parent.subviews().iter().find(|other| other.downcast_ref::<WKWebView>().is_some()) {
                window.makeFirstResponder(Some(&app_view));
            }
        }
    }
    view.setHidden(true);
}

/// Runs on the main thread with the app webview of `window`.
fn on_app_view(window: &WebviewWindow, run: impl FnOnce(MainThreadMarker, &NSView) + Send + 'static) -> Result<(), Fail> {
    window
        .with_webview(move |webview| {
            let mtm = MainThreadMarker::new().expect("with_webview runs on the main thread");
            // SAFETY: on macOS `inner` is the live WKWebView of the window, an NSView.
            run(mtm, unsafe { &*webview.inner().cast::<NSView>() });
        })
        .map_err(|error| Fail::new("EIO", &error.to_string()))
}

#[tauri::command]
pub fn browser_navigate(window: WebviewWindow, host: State<Host>, url: String) -> Result<(), Fail> {
    let own = host.preview.address().to_owned();
    let url = Url::parse(&url).ok().filter(|url| browser_url::allowed(url, &own))
        .ok_or_else(|| Fail::new("EINVAL", "Alamat tidak diizinkan."))?;
    on_app_view(&window, move |mtm, app_view| {
        BROWSER.with_borrow_mut(|slot| {
            let browser = slot.get_or_insert_with(|| create(mtm, app_view, own));
            if let Some(url) = NSURL::URLWithString(&NSString::from_str(url.as_str())) {
                unsafe { browser.view.loadRequest(&NSURLRequest::requestWithURL(&url)) };
            }
        });
    })
}

/// Shows the page over `frame`, or hides it without unloading.
#[tauri::command]
pub fn browser_place(window: WebviewWindow, frame: Option<Frame>) -> Result<(), Fail> {
    on_app_view(&window, move |_, app_view| {
        BROWSER.with_borrow(|slot| {
            let Some(view) = slot.as_ref().map(|browser| &browser.view) else { return };
            let (Some(frame), Some(parent)) = (frame, unsafe { view.superview() }) else { return hide_view(view) };
            let y = if app_view.isFlipped() {
                frame.y
            } else {
                app_view.bounds().size.height - frame.y - frame.height
            };
            let area = NSRect::new(NSPoint::new(frame.x, y), NSSize::new(frame.width, frame.height));
            view.setFrame(app_view.convertRect_toView(area, Some(&parent)));
            view.setHidden(false);
        });
    })
}

/// Unloads the page and frees its web process.
pub fn close() {
    BROWSER.with_borrow_mut(|slot| {
        if let Some(browser) = slot.take() {
            hide_view(&browser.view);
            browser.view.removeFromSuperview();
        }
    });
}

#[tauri::command]
pub fn browser_close(window: WebviewWindow) -> Result<(), Fail> {
    on_app_view(&window, |_, _| close())
}

#[derive(Default, serde::Serialize)]
pub struct Page {
    visible: bool,
    title: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[tauri::command]
pub async fn browser_state(window: WebviewWindow) -> Result<Page, Fail> {
    let (send, receive) = std::sync::mpsc::channel();
    on_app_view(&window, move |_, _| {
        let page = BROWSER.with_borrow(|slot| {
            slot.as_ref().map(|browser| {
                let view = &browser.view;
                let frame = view.frame();
                Page {
                    visible: !view.isHidden(),
                    title: unsafe { view.title() }.map(|title| title.to_string()).unwrap_or_default(),
                    url: unsafe { view.URL() }.and_then(|url| url.absoluteString()).map(|url| url.to_string()).unwrap_or_default(),
                    x: frame.origin.x,
                    y: frame.origin.y,
                    width: frame.size.width,
                    height: frame.size.height,
                }
            })
        });
        let _ = send.send(page.unwrap_or_default());
    })?;
    receive.recv().map_err(|error| Fail::new("EIO", &error.to_string()))
}
