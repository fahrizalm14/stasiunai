//! Address rules of src/core/browser-url.ts, enforced again for every navigation of the browser webview.

use tauri::Url;

fn loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]") || host.ends_with(".localhost")
}

/// `own` is the host:port of StasiunAI's own loopback server.
pub fn allowed(url: &Url, own: &str) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else { return false };
    let own_port = own.rsplit(':').next().and_then(|port| port.parse().ok());
    if loopback(host) && url.port_or_known_default() == own_port {
        return false;
    }
    match url.scheme() {
        "https" => true,
        "http" => loopback(host),
        _ => false,
    }
}

/// What an agent may open and read: local servers and the origins the user approved.
/// `allowed` still applies to every navigation.
pub fn agent_allowed(url: &Url, origins: &[String]) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    url.host_str().is_some_and(loopback) || origins.contains(&url.origin().ascii_serialization())
}

/// Documents a page creates for its own frames. `data:` and `blob:` never replace the page itself.
pub fn allowed_in_page(url: &Url, main_frame: bool) -> bool {
    match url.scheme() {
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        "data" | "blob" => !main_frame,
        _ => false,
    }
}

/// Only plain web links without credentials may be handed to the system browser.
pub fn can_open_external(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.username().is_empty() && url.password().is_none()
}

/// Popups may open an allowed address or start on `about:blank` before the opener writes into them.
pub fn allowed_popup(url: Option<&Url>, own: &str) -> bool {
    match url {
        None => true,
        Some(url) => allowed(url, own) || (url.scheme() == "about" && url.path() == "blank"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(url: &str) -> bool {
        allowed(&Url::parse(url).unwrap(), "127.0.0.1:4321")
    }

    #[test]
    fn allows_https_and_loopback_http() {
        for url in ["https://github.com/a/b", "http://localhost:5173", "http://app.localhost:80", "http://127.0.0.1:3000", "http://[::1]:8080"] {
            assert!(check(url), "{url}");
        }
    }

    #[test]
    fn rejects_other_addresses() {
        for url in [
            "http://example.com", "http://0.0.0.0:3000", "https://user:pass@example.com", "https://user@example.com",
            "file:///etc/hosts", "tauri://localhost", "javascript:alert(1)", "vscode://open", "data:text/html,x",
            "about:blank", "http://127.0.0.1:4321/x", "http://localhost:4321", "https://localhost:4321",
        ] {
            assert!(!check(url), "{url}");
        }
    }

    #[test]
    fn keeps_page_documents_out_of_the_main_frame() {
        let data = Url::parse("data:text/html,x").unwrap();
        assert!(allowed_in_page(&data, false) && !allowed_in_page(&data, true));
        assert!(allowed_in_page(&Url::parse("about:blank").unwrap(), true));
        assert!(!allowed_in_page(&Url::parse("file:///tmp/a").unwrap(), false));
    }

    #[test]
    fn validates_external_and_popup_addresses() {
        assert!(can_open_external(&Url::parse("https://example.com/a.zip").unwrap()));
        assert!(can_open_external(&Url::parse("http://localhost:5173/file").unwrap()));
        assert!(!can_open_external(&Url::parse("file:///etc/passwd").unwrap()));
        assert!(!can_open_external(&Url::parse("https://user:pass@example.com").unwrap()));
        assert!(allowed_popup(None, "127.0.0.1:4321"));
        assert!(allowed_popup(Some(&Url::parse("about:blank").unwrap()), "127.0.0.1:4321"));
        assert!(allowed_popup(Some(&Url::parse("https://github.com/login/oauth/authorize").unwrap()), "127.0.0.1:4321"));
        assert!(!allowed_popup(Some(&Url::parse("http://example.com").unwrap()), "127.0.0.1:4321"));
        assert!(!allowed_popup(Some(&Url::parse("http://127.0.0.1:4321/").unwrap()), "127.0.0.1:4321"));
    }
}
