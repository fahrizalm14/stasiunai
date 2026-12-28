//! Gzip for gateway responses, so phones on mobile data download far less.
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use flate2::{write::GzEncoder, Compression};
use std::collections::HashMap;
use std::io::Write;
use std::sync::{Arc, Mutex};

pub const IMMUTABLE_CACHE: &str = "public, max-age=31536000, immutable";
const MIN_BYTES: usize = 1024;
const MAX_CACHED_ASSETS: usize = 64;

/// Compressed content-hashed assets, keyed by path: the name changes whenever the content does.
#[derive(Clone, Default)]
pub struct GzipCache(Arc<Mutex<HashMap<String, Bytes>>>);

/// Bundler output such as `chunk-1a2b3c4d.js`: the hash in the name makes it safe to cache forever.
pub fn is_hashed_asset(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let Some((stem, _ext)) = name.rsplit_once('.') else { return false };
    let Some((prefix, hash)) = stem.rsplit_once('-') else { return false };
    prefix == "chunk" && hash.len() == 8 && hash.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

fn accepts_gzip(headers: &HeaderMap) -> bool {
    headers.get_all(header::ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(|item| {
        let mut parts = item.split(';').map(str::trim);
        let gzip = parts.next().is_some_and(|name| name.eq_ignore_ascii_case("gzip"));
        let refused = parts.any(|p| p.strip_prefix("q=").and_then(|q| q.parse::<f32>().ok()).is_some_and(|q| q <= 0.0));
        gzip && !refused
    })
}

fn is_compressible(mime: &str) -> bool {
    let mime = mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    mime.starts_with("text/")
        || matches!(mime.as_str(), "application/javascript" | "application/json" | "application/manifest+json" | "application/wasm" | "image/svg+xml")
}

fn gzip(bytes: &[u8]) -> Option<Bytes> {
    let mut encoder = GzEncoder::new(Vec::with_capacity(bytes.len() / 3), Compression::default());
    encoder.write_all(bytes).ok()?;
    encoder.finish().ok().map(Bytes::from)
}

pub async fn compress(State(cache): State<GzipCache>, request: Request, next: Next) -> Response {
    let wants_gzip = accepts_gzip(request.headers());
    let path = request.uri().path().to_string();
    let response = next.run(request).await;
    let compressible = response.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(is_compressible);
    // Upgrades (101) and errors stay as they are.
    if response.status() != StatusCode::OK || !compressible || response.headers().contains_key(header::CONTENT_ENCODING) {
        return response;
    }
    let (mut parts, body) = response.into_parts();
    parts.headers.append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    if !wants_gzip {
        return Response::from_parts(parts, body);
    }
    // Every gateway body is already in memory, so this only takes the buffer back.
    let Ok(bytes) = to_bytes(body, usize::MAX).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if bytes.len() < MIN_BYTES {
        return Response::from_parts(parts, Body::from(bytes));
    }
    let cacheable = is_hashed_asset(&path);
    let cached = if cacheable { cache.0.lock().unwrap().get(&path).cloned() } else { None };
    let packed = match cached {
        Some(hit) => Some(hit),
        None => {
            let source = bytes.clone();
            let fresh = tokio::task::spawn_blocking(move || gzip(&source)).await.ok().flatten();
            if let (true, Some(data)) = (cacheable, &fresh) {
                let mut entries = cache.0.lock().unwrap();
                if entries.len() < MAX_CACHED_ASSETS {
                    entries.insert(path, data.clone());
                }
            }
            fresh
        }
    };
    let Some(packed) = packed.filter(|data| data.len() < bytes.len()) else {
        return Response::from_parts(parts, Body::from(bytes));
    };
    parts.headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    parts.headers.insert(header::CONTENT_LENGTH, HeaderValue::from(packed.len()));
    Response::from_parts(parts, Body::from(packed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{middleware, routing::get, Router};
    use std::io::Read;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn recognizes_hashed_assets_and_accept_encoding() {
        assert!(is_hashed_asset("/chunk-1a2b3c4d.js"));
        assert!(is_hashed_asset("chunk-zyxw9876.css"));
        assert!(!is_hashed_asset("/index.html"));
        assert!(!is_hashed_asset("/icon-maskable.png"));
        assert!(!is_hashed_asset("/remote-sw.js"));

        let accepts = |value: &'static str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static(value));
            accepts_gzip(&headers)
        };
        assert!(accepts("gzip, deflate, br"));
        assert!(accepts("br;q=1.0, gzip;q=0.8"));
        assert!(!accepts("gzip;q=0, br"));
        assert!(!accepts("identity"));
        assert!(is_compressible("application/json"));
        assert!(!is_compressible("image/png"));
    }

    async fn fetch(addr: std::net::SocketAddr, path: &str, encoding: &str) -> (String, Vec<u8>) {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let request = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nAccept-Encoding: {encoding}\r\nConnection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        (String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase(), raw[split + 4..].to_vec())
    }

    #[tokio::test]
    async fn compresses_large_text_and_leaves_the_rest_alone() {
        let text = "riwayat percakapan ".repeat(400);
        let large = text.clone();
        let app = Router::new()
            .route("/chunk-1a2b3c4d.js", get(move || async move { ([(header::CONTENT_TYPE, "text/javascript")], large) }))
            .route("/small", get(|| async { "ok" }))
            .route("/image", get(|| async { ([(header::CONTENT_TYPE, "image/png")], vec![0u8; 5000]) }))
            .layer(middleware::from_fn_with_state(GzipCache::default(), compress));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });

        // The second request is answered from the cache and must be identical.
        for _ in 0..2 {
            let (head, body) = fetch(addr, "/chunk-1a2b3c4d.js", "gzip").await;
            assert!(head.contains("content-encoding: gzip"));
            assert!(head.contains("vary: accept-encoding"));
            assert!(head.contains(&format!("content-length: {}", body.len())));
            assert!(body.len() < text.len() / 4);
            let mut plain = String::new();
            flate2::read::GzDecoder::new(&body[..]).read_to_string(&mut plain).unwrap();
            assert_eq!(plain, text);
        }
        let (head, body) = fetch(addr, "/chunk-1a2b3c4d.js", "identity").await;
        assert!(!head.contains("content-encoding"));
        assert_eq!(body, text.as_bytes());
        assert!(!fetch(addr, "/small", "gzip").await.0.contains("content-encoding"));
        assert!(!fetch(addr, "/image", "gzip").await.0.contains("content-encoding"));
    }
}
