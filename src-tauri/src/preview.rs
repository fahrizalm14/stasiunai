use crate::{Fail, Host};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::State;

const MAX_DOCUMENT: usize = 4 * 1024 * 1024;
const MAX_DOCUMENTS: usize = 16;
const PREVIEW_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; sandbox allow-scripts";

const MAX_ORIGINS: usize = 20;

struct Document {
    path: String,
    html: Arc<str>,
    policy: Arc<str>,
}

type Documents = Arc<Mutex<VecDeque<Document>>>;

/// Network origins an MCP app view may use, as allowed by the user.
#[derive(serde::Deserialize)]
pub struct Access {
    connect: Vec<String>,
    resource: Vec<String>,
}

/// Plain `https://host[:port]` with an optional leading `*.`; nothing that could add another directive.
fn is_origin(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("https://") else { return false };
    let rest = rest.strip_prefix("*.").unwrap_or(rest);
    let (host, port) = match rest.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (rest, None),
    };
    host.len() <= 253 && host.contains('.')
        && host.split('.').all(|label| !label.is_empty() && !label.starts_with('-') && !label.ends_with('-')
            && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))
        && port.map_or(true, |port| port.parse::<u16>().is_ok())
}

fn app_policy(access: &Access) -> Result<String, Fail> {
    let join = |origins: &[String]| {
        if origins.len() > MAX_ORIGINS || !origins.iter().all(|origin| is_origin(origin)) {
            return Err(Fail::new("EINVAL", "Akses jaringan tampilan tidak valid."));
        }
        Ok(origins.join(" "))
    };
    let resource = join(&access.resource)?;
    let connect = join(&access.connect)?;
    let connect = if connect.is_empty() { "'none'" } else { &connect };
    // The nested view is a srcdoc frame and inherits this policy; `frame-src 'none'` also stops it from
    // navigating itself to the network.
    Ok(format!("default-src 'none'; script-src 'unsafe-inline' {resource}; style-src 'unsafe-inline' {resource}; img-src data: blob: {resource}; font-src data: {resource}; media-src data: blob: {resource}; connect-src {connect}; frame-src 'none'; object-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-forms"))
}

pub struct Preview {
    address: String,
    documents: Documents,
}

impl Preview {
    pub fn start() -> std::io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let address = listener.local_addr()?.to_string();
        let documents = Documents::default();
        let served = documents.clone();
        let expected_host = address.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let _ = serve(stream, &expected_host, &served);
            }
        });
        Ok(Self { address, documents })
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    fn put(&self, html: String, access: Option<Access>) -> Result<String, Fail> {
        if html.len() > MAX_DOCUMENT {
            return Err(Fail::new("EFBIG", "Pratinjau HTML terlalu besar."));
        }
        let policy = access.as_ref().map(app_policy).transpose()?.unwrap_or_else(|| PREVIEW_CSP.into());
        let path = format!("/{}", uuid::Uuid::new_v4());
        let mut documents = self.documents.lock().unwrap();
        if documents.len() >= MAX_DOCUMENTS {
            documents.pop_front();
        }
        documents.push_back(Document { path: path.clone(), html: html.into(), policy: policy.into() });
        Ok(format!("http://{}{path}", self.address))
    }

    fn remove(&self, url: &str) -> Result<(), Fail> {
        let prefix = format!("http://{}", self.address);
        let path = url.strip_prefix(&prefix).filter(|path| path.starts_with('/'))
            .ok_or_else(|| Fail::new("EINVAL", "URL pratinjau tidak valid."))?;
        self.documents.lock().unwrap().retain(|document| document.path != path);
        Ok(())
    }
}

fn serve(stream: TcpStream, host: &str, documents: &Documents) -> std::io::Result<()> {
    let timeout = Some(Duration::from_secs(1));
    stream.set_read_timeout(timeout)?;
    stream.set_write_timeout(timeout)?;
    respond(BufReader::new(&stream), &stream, host, documents)
}

fn respond(reader: impl BufRead, mut output: impl Write, host: &str, documents: &Documents) -> std::io::Result<()> {
    let mut reader = reader.take(8192);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut parts = line.split_ascii_whitespace();
    let path = match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("GET"), Some(path), Some("HTTP/1.1"), None) => path.to_owned(),
        _ => return Ok(()),
    };
    let mut host_matches = false;
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        if line == "\r\n" {
            break;
        }
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("Host") {
                host_matches = value.trim() == host;
            }
        }
    }
    let found = if host_matches {
        documents.lock().unwrap().iter().find(|document| document.path == path)
            .map(|document| (document.html.clone(), document.policy.clone()))
    } else {
        None
    };
    let status = if found.is_some() { "200 OK" } else { "404 Not Found" };
    let (body, policy) = found.as_ref().map_or(("", PREVIEW_CSP), |(html, policy)| (&**html, &**policy));
    write!(output, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nContent-Security-Policy: {policy}\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n", body.len())?;
    output.write_all(body.as_bytes())
}

#[tauri::command(async)]
pub fn preview_put(gate: State<'_, Host>, html: String, access: Option<Access>) -> Result<String, Fail> {
    gate.preview.put(html, access)
}

#[tauri::command(async)]
pub fn preview_remove(gate: State<'_, Host>, url: String) -> Result<(), Fail> {
    gate.preview.remove(&url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_has_its_own_csp_and_can_be_revoked() {
        let address = "127.0.0.1:7000";
        let preview = Preview { address: address.into(), documents: Documents::default() };
        let url = preview.put("<script>42</script>".into(), None).unwrap();
        let path = url.strip_prefix(&format!("http://{address}")).unwrap();
        let request = |host: &str| {
            let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n");
            let mut response = Vec::new();
            respond(request.as_bytes(), &mut response, address, &preview.documents).unwrap();
            String::from_utf8(response).unwrap()
        };
        let response = request(address);
        assert!(response.starts_with("HTTP/1.1 200"));
        assert!(response.contains(PREVIEW_CSP));
        assert!(response.ends_with("<script>42</script>"));
        assert!(request("other.test").starts_with("HTTP/1.1 404"));
        preview.remove(&url).unwrap();
        assert!(request(address).starts_with("HTTP/1.1 404"));
    }

    #[test]
    fn app_policy_only_accepts_plain_https_origins() {
        let policy = |connect: &[&str], resource: &[&str]| app_policy(&Access {
            connect: connect.iter().map(|item| item.to_string()).collect(),
            resource: resource.iter().map(|item| item.to_string()).collect(),
        });
        let closed = policy(&[], &[]).ok().unwrap();
        assert!(closed.contains("connect-src 'none'; frame-src 'none'"));
        let open = policy(&["https://api.contoh.test"], &["https://*.cdn.test:8443"]).ok().unwrap();
        assert!(open.contains("connect-src https://api.contoh.test;"));
        assert!(open.contains("script-src 'unsafe-inline' https://*.cdn.test:8443;"));
        for bad in ["http://a.test", "https://a.test; script-src *", "https://a.test/x", "https://*", "https://a.test\r\nX: y", "https://a.test:99999", "*"] {
            assert!(policy(&[bad], &[]).is_err(), "{bad}");
            assert!(policy(&[], &[bad]).is_err(), "{bad}");
        }
    }
}
