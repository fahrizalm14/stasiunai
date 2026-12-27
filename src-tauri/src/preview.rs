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

type Documents = Arc<Mutex<VecDeque<(String, Arc<str>)>>>;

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

    fn put(&self, html: String) -> Result<String, Fail> {
        if html.len() > MAX_DOCUMENT {
            return Err(Fail::new("EFBIG", "Pratinjau HTML terlalu besar."));
        }
        let path = format!("/{}", uuid::Uuid::new_v4());
        let mut documents = self.documents.lock().unwrap();
        if documents.len() >= MAX_DOCUMENTS {
            documents.pop_front();
        }
        documents.push_back((path.clone(), html.into()));
        Ok(format!("http://{}{path}", self.address))
    }

    fn remove(&self, url: &str) -> Result<(), Fail> {
        let prefix = format!("http://{}", self.address);
        let path = url.strip_prefix(&prefix).filter(|path| path.starts_with('/'))
            .ok_or_else(|| Fail::new("EINVAL", "URL pratinjau tidak valid."))?;
        self.documents.lock().unwrap().retain(|(key, _)| key != path);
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
    let body = if host_matches {
        documents.lock().unwrap().iter().find(|(key, _)| key == &path)
            .map(|(_, html)| html.clone())
    } else {
        None
    };
    let status = if body.is_some() { "200 OK" } else { "404 Not Found" };
    let body = body.as_deref().unwrap_or("");
    write!(output, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nContent-Security-Policy: {PREVIEW_CSP}\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n", body.len())?;
    output.write_all(body.as_bytes())
}

#[tauri::command(async)]
pub fn preview_put(gate: State<'_, Host>, html: String) -> Result<String, Fail> {
    gate.preview.put(html)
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
        let url = preview.put("<script>42</script>".into()).unwrap();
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
}
