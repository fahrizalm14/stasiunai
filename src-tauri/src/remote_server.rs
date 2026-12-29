//! Loopback-only (127.0.0.1) unified HTTP + WebSocket gateway for StasiunAI Remote.
use crate::remote_compress::{compress, is_hashed_asset, GzipCache, IMMUTABLE_CACHE};
use crate::remote_files::{Direction, RemoteFiles, MAX_FILE_BYTES};
use crate::remote_pairing::{
    now_ms, random_hex, sha256_hex, AuthError, PairingChallengePublic, PendingPairing,
    PublicDevice, RemotePairingStore, RemoteSettingsState,
};
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        Path as AxumPath, Query, State,
    },
    http::{header, HeaderMap, StatusCode, Uri},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit, Semaphore};

const FORBIDDEN_QUERY_KEYS: &[&str] = &[
    "token", "devicetoken", "sessiontoken", "pairingtoken", "pin", "ticket",
    "device_token", "session_token", "pairing_token",
];
const ALLOWED_COMMANDS: &[&str] = &[
    "send_message", "stop_turn", "approve", "deny", "open_conversation", "new_chat",
    "set_model", "queue_action", "set_permission", "refresh_quota", "retry_message",
    "rename_chat", "pin_chat", "archive_chat", "open_artifact", "browser_snapshot",
];
const WS_TICKET_TTL_MS: u64 = 30_000;
/// Keeps idle tunnels open and lets the phone notice a dead connection.
const WS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(20);
/// A client that sent no frame at all (not even a Pong) for this long is gone.
const WS_IDLE_LIMIT: Duration = Duration::from_secs(60);
const MAX_EVENTS_PER_TURN: usize = 500;
const MAX_TURNS_CACHED: usize = 100;
const MAX_SEEN_COMMANDS: usize = 500;
const REMOTE_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

static NEXT_SERVER_ID: AtomicU64 = AtomicU64::new(1);

pub type AssetResolver = Arc<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>;

pub enum WsControl {
    Text(String),
    ForceClose(&'static str),
}

#[derive(Clone, Copy)]
struct HeartbeatTiming {
    interval: Duration,
    idle_limit: Duration,
}

const WS_HEARTBEAT: HeartbeatTiming = HeartbeatTiming { interval: WS_HEARTBEAT_INTERVAL, idle_limit: WS_IDLE_LIMIT };

impl HeartbeatTiming {
    fn is_dead(&self, last_frame: Instant, now: Instant) -> bool {
        now.saturating_duration_since(last_frame) >= self.idle_limit
    }
}

struct ServerHandle {
    id: u64,
    shutdown: oneshot::Sender<()>,
}

pub struct RemoteRuntime {
    settings_path: PathBuf,
    port: u16,
    settings: Arc<Mutex<RemoteSettingsState>>,
    pairing: Arc<Mutex<RemotePairingStore>>,
    workspace: Arc<Mutex<Value>>,
    conversations: Arc<Mutex<HashMap<String, Value>>>,
    events: Arc<Mutex<HashMap<String, Vec<Value>>>>,
    turn_order: Arc<Mutex<VecDeque<String>>>,
    seen_commands: Arc<Mutex<VecDeque<String>>>,
    ws_tickets: Arc<Mutex<HashMap<String, (String, u64)>>>,
    ws_clients: Arc<Mutex<HashMap<u64, (String, mpsc::UnboundedSender<WsControl>)>>>,
    next_client_id: Arc<Mutex<u64>>,
    rate_limits: Arc<Mutex<HashMap<String, VecDeque<u64>>>>,
    files: Mutex<RemoteFiles>,
    file_uploads: Semaphore,
    file_downloads: Arc<Semaphore>,
    server: Mutex<Option<ServerHandle>>,
    asset_resolver: Mutex<AssetResolver>,
    on_command: Mutex<Option<Arc<dyn Fn(Value) + Send + Sync>>>,
    on_state_changed: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

#[derive(Clone)]
struct AppState {
    runtime: Arc<RemoteRuntime>,
}

/// Retries briefly because a server that was just stopped may still hold the port.
fn bind_loopback(port: u16) -> Result<std::net::TcpListener, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut attempt = 0;
    loop {
        match std::net::TcpListener::bind(addr) {
            Ok(listener) => {
                listener.set_nonblocking(true).map_err(|e| e.to_string())?;
                return Ok(listener);
            }
            Err(_) if attempt < 10 => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(format!("Port {port} tidak bisa dipakai untuk Remote. Tutup aplikasi lain yang memakainya, lalu coba lagi. ({e})")),
        }
    }
}

#[cfg(test)]
fn dir_asset_resolver(root: PathBuf) -> AssetResolver {
    Arc::new(move |raw_path: &str| {
        let rel = if raw_path == "/" || raw_path.is_empty() { "index.html" } else { raw_path.trim_start_matches('/') };
        if is_blocked_static_path(rel) {
            return None;
        }
        let target = safe_join(&root, rel)?;
        let bytes = std::fs::read(&target).ok()?;
        Some((bytes, mime_for_path(rel).to_string()))
    })
}

fn is_blocked_static_path(rel: &str) -> bool {
    if rel.is_empty() || rel.contains('\0') || rel.contains('\\') || rel.starts_with('/') {
        return true;
    }
    if rel == "session-host.html" || rel.starts_with("docs/") || rel.starts_with("platform-contract") {
        return true;
    }
    Path::new(rel).components().any(|c| match c {
        Component::Normal(s) => s.to_string_lossy().starts_with('.'),
        _ => true,
    })
}

#[cfg(test)]
fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let mut path = root.to_path_buf();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(part) => path.push(part),
            _ => return None,
        }
    }
    if path.is_file() { Some(path) } else { None }
}

#[cfg(test)]
fn mime_for_path(path: &str) -> &'static str {
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn json_error(status: u16, code: &str, message: &str, remaining: Option<u32>) -> Response {
    let mut body = json!({ "ok": false, "code": code, "message": message });
    if let Some(r) = remaining {
        body["remainingAttempts"] = json!(r);
    }
    let st = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (st, [(header::CACHE_CONTROL, "no-store"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], Json(body)).into_response()
}

fn auth_error_response(err: AuthError) -> Response {
    json_error(err.status, err.code, &err.message, err.remaining_attempts)
}

fn json_ok(body: Value) -> Response {
    (StatusCode::OK, [(header::CACHE_CONTROL, "no-store"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], Json(body)).into_response()
}

fn check_no_secret_in_query(uri: &Uri) -> Option<Response> {
    let query = uri.query()?;
    for pair in query.split('&') {
        let key = pair.split('=').next().unwrap_or("").to_ascii_lowercase();
        if FORBIDDEN_QUERY_KEYS.contains(&key.as_str()) {
            return Some(json_error(400, "TOKEN_IN_URL", "Rahasia autentikasi tidak boleh dikirim melalui URL.", None));
        }
    }
    None
}

fn check_origin(headers: &HeaderMap, funnel_url: Option<&str>) -> bool {
    let Some(origin_raw) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let origin = origin_raw.trim().trim_end_matches('/');
    let host_header = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("").trim();
    let origin_host = origin.split("://").nth(1).unwrap_or("");
    if origin_host.is_empty() {
        return false;
    }
    if !host_header.is_empty() && origin_host.eq_ignore_ascii_case(host_header) {
        return true;
    }
    if let Some(funnel) = funnel_url {
        let funnel_host = funnel.trim_end_matches('/').split("://").nth(1).unwrap_or("");
        if !funnel_host.is_empty() && origin_host.eq_ignore_ascii_case(funnel_host) {
            return true;
        }
    }
    let only_host = origin_host.split(':').next().unwrap_or("");
    only_host.eq_ignore_ascii_case("127.0.0.1") || only_host.eq_ignore_ascii_case("localhost")
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("").trim()
}

fn extract_ws_ticket(headers: &HeaderMap) -> Option<String> {
    let raw = header_str(headers, "sec-websocket-protocol");
    for part in raw.split(',') {
        let trimmed = part.trim();
        if let Some(ticket) = trimmed.strip_prefix("stasiunai-ticket.") {
            if !ticket.is_empty() {
                return Some(ticket.to_string());
            }
        }
    }
    None
}

impl RemoteRuntime {
    pub fn new(remote_dir: PathBuf, port: u16, asset_resolver: AssetResolver) -> Arc<Self> {
        let settings_path = remote_dir.join("settings.json");
        let pairing_path = remote_dir.join("pairing.json");
        let settings = RemoteSettingsState::load(&settings_path);
        let pairing = RemotePairingStore::load(pairing_path);
        Arc::new(Self {
            settings_path,
            port,
            settings: Arc::new(Mutex::new(settings)),
            pairing: Arc::new(Mutex::new(pairing)),
            workspace: Arc::new(Mutex::new(json!({
                "projects": [], "conversations": [], "cliStatus": {}, "settings": {}
            }))),
            conversations: Arc::new(Mutex::new(HashMap::new())),
            events: Arc::new(Mutex::new(HashMap::new())),
            turn_order: Arc::new(Mutex::new(VecDeque::new())),
            seen_commands: Arc::new(Mutex::new(VecDeque::new())),
            ws_tickets: Arc::new(Mutex::new(HashMap::new())),
            ws_clients: Arc::new(Mutex::new(HashMap::new())),
            next_client_id: Arc::new(Mutex::new(1)),
            rate_limits: Arc::new(Mutex::new(HashMap::new())),
            files: Mutex::new(RemoteFiles::default()),
            file_uploads: Semaphore::new(4),
            file_downloads: Arc::new(Semaphore::new(4)),
            server: Mutex::new(None),
            asset_resolver: Mutex::new(asset_resolver),
            on_command: Mutex::new(None),
            on_state_changed: Mutex::new(None),
        })
    }

    pub fn set_asset_resolver(&self, resolver: AssetResolver) {
        *self.asset_resolver.lock().unwrap() = resolver;
    }

    pub fn resolve_asset(&self, path: &str) -> Option<(Vec<u8>, String)> {
        let resolver = self.asset_resolver.lock().unwrap().clone();
        resolver(path)
    }

    pub fn set_callbacks(
        &self,
        on_command: Arc<dyn Fn(Value) + Send + Sync>,
        on_state_changed: Arc<dyn Fn() + Send + Sync>,
    ) {
        *self.on_command.lock().unwrap() = Some(on_command);
        *self.on_state_changed.lock().unwrap() = Some(on_state_changed);
    }

    fn emit_state_changed(&self) {
        if let Some(cb) = self.on_state_changed.lock().unwrap().clone() {
            cb();
        }
    }

    fn emit_command(&self, cmd: Value) {
        if let Some(cb) = self.on_command.lock().unwrap().clone() {
            cb(cmd);
        }
    }

    fn check_rate_limit(&self, bucket: &str, max: usize, window_ms: u64) -> bool {
        let now = now_ms();
        let mut map = self.rate_limits.lock().unwrap();
        let queue = map.entry(bucket.to_string()).or_default();
        while let Some(&front) = queue.front() {
            if now.saturating_sub(front) > window_ms { queue.pop_front(); } else { break; }
        }
        if queue.len() >= max {
            return false;
        }
        queue.push_back(now);
        true
    }

    pub fn terminate_devices(&self, device_ids: &[String], reason: &'static str) {
        self.files.lock().unwrap().remove_devices(device_ids);
        let mut clients = self.ws_clients.lock().unwrap();
        clients.retain(|_, (dev_id, tx)| {
            if device_ids.iter().any(|id| id == dev_id) {
                let _ = tx.send(WsControl::ForceClose(reason));
                return false;
            }
            true
        });
    }

    pub fn put_file(&self, device: &str, id: &str, direction: Direction, bytes: Bytes) -> bool {
        let settings = self.settings.lock().unwrap();
        let pairing = self.pairing.lock().unwrap();
        if !settings.enabled || !pairing.list_devices().iter().any(|item| item.id == device && item.connected && !item.locked && !item.revoked) {
            return false;
        }
        self.files.lock().unwrap().put(device, id, direction, bytes, Instant::now())
    }

    pub fn take_file(&self, device: &str, id: &str, direction: Direction) -> Option<Bytes> {
        if !crate::remote_files::valid_id(id) { return None; }
        self.files.lock().unwrap().take(device, id, direction, Instant::now())
    }

    pub fn terminate_all(&self, reason: &'static str) {
        self.files.lock().unwrap().clear();
        let mut clients = self.ws_clients.lock().unwrap();
        for (_, (_, tx)) in clients.drain() {
            let _ = tx.send(WsControl::ForceClose(reason));
        }
    }

    pub fn broadcast_event(&self, event: &Value) {
        let Ok(payload) = serde_json::to_string(event) else { return };
        let clients = self.ws_clients.lock().unwrap();
        for (_, (_, tx)) in clients.iter() {
            let _ = tx.send(WsControl::Text(payload.clone()));
        }
    }

    pub fn send_device_event(&self, device: &str, event: &Value) {
        let Ok(payload) = serde_json::to_string(event) else { return };
        let clients = self.ws_clients.lock().unwrap();
        for (_, tx) in clients.values().filter(|(id, _)| id == device) {
            let _ = tx.send(WsControl::Text(payload.clone()));
        }
    }

    pub fn get_state_json(&self) -> Value {
        let settings = self.settings.lock().unwrap().clone();
        let pairing = self.pairing.lock().unwrap();
        let server_running = self.server.lock().unwrap().is_some();
        json!({
            "settings": settings,
            "hasPin": pairing.has_pin(),
            "activeDevices": pairing.active_device_count(),
            "devices": pairing.list_devices(),
            "serverRunning": server_running,
            "port": self.port,
        })
    }

    pub fn set_enabled(self: &Arc<Self>, enabled: bool) -> Result<Value, String> {
        if enabled {
            self.start_server_bg()?;
        }
        {
            let mut settings = self.settings.lock().unwrap();
            settings.enabled = enabled;
            if enabled {
                settings.used = true;
            }
            settings.save(&self.settings_path)?;
        }
        if !enabled {
            self.stop_server();
        }
        self.emit_state_changed();
        Ok(self.get_state_json())
    }

    pub fn update_settings(&self, host_name: Option<String>, launch_at_login: Option<bool>, keep_alive_on_close: Option<bool>, funnel_url: Option<String>) -> Result<Value, String> {
        let mut settings = self.settings.lock().unwrap();
        if let Some(name) = host_name {
            let cleaned: String = name.trim().chars().take(80).collect();
            if !cleaned.is_empty() {
                settings.host_name = cleaned;
            }
        }
        if let Some(v) = launch_at_login { settings.launch_at_login = v; }
        if let Some(v) = keep_alive_on_close { settings.keep_alive_on_close = v; }
        if let Some(url) = funnel_url {
            if url.is_empty() {
                settings.funnel_url = None;
            } else if url.starts_with("https://") {
                settings.funnel_url = Some(url.trim_end_matches('/').to_string());
                settings.last_ready_at = Some(now_ms());
                settings.used = true;
            }
        }
        settings.save(&self.settings_path)?;
        drop(settings);
        self.emit_state_changed();
        Ok(self.get_state_json())
    }

    pub fn set_pin(&self, pin: &str) -> Result<(), String> {
        self.pairing.lock().unwrap().set_pin(pin)?;
        self.emit_state_changed();
        Ok(())
    }

    pub fn create_challenge(&self, host_url_override: Option<&str>) -> PairingChallengePublic {
        let settings = self.settings.lock().unwrap().clone();
        let url = host_url_override
            .filter(|u| !u.trim().is_empty())
            .map(|u| u.to_string())
            .or(settings.funnel_url)
            .unwrap_or_else(|| format!("http://127.0.0.1:{}", self.port));
        self.pairing.lock().unwrap().create_challenge(&settings.host_id, &settings.host_name, &url)
    }

    pub fn get_pending_pairing(&self) -> Vec<PendingPairing> {
        self.pairing.lock().unwrap().get_pending_pairing()
    }

    pub fn approve_pairing(&self, challenge_id: &str) -> Result<PublicDevice, String> {
        let dev = self.pairing.lock().unwrap().approve_pairing(challenge_id).map_err(|e| e.message)?;
        self.emit_state_changed();
        Ok(dev)
    }

    pub fn reject_pairing(&self, challenge_id: &str) -> bool {
        let ok = self.pairing.lock().unwrap().reject_pairing(challenge_id);
        if ok { self.emit_state_changed(); }
        ok
    }

    pub fn list_devices(&self) -> Vec<PublicDevice> {
        self.pairing.lock().unwrap().list_devices()
    }

    pub fn disconnect_device(&self, device_id: &str) -> Result<bool, String> {
        let ok = self.pairing.lock().unwrap().disconnect_device(device_id)?;
        if ok {
            self.terminate_devices(&[device_id.to_string()], "Perangkat diputuskan.");
            self.emit_state_changed();
        }
        Ok(ok)
    }

    pub fn disconnect_all(&self) -> Result<usize, String> {
        let ids = self.pairing.lock().unwrap().disconnect_all()?;
        self.terminate_all("Semua perangkat diputuskan.");
        self.emit_state_changed();
        Ok(ids.len())
    }

    pub fn revoke_device(&self, device_id: &str) -> Result<bool, String> {
        let ok = self.pairing.lock().unwrap().revoke_device(device_id)?;
        if ok {
            self.terminate_devices(&[device_id.to_string()], "Akses perangkat dicabut.");
            self.emit_state_changed();
        }
        Ok(ok)
    }

    pub fn remove_device(&self, device_id: &str) -> Result<bool, String> {
        let ok = self.pairing.lock().unwrap().remove_device(device_id)?;
        if ok {
            self.terminate_devices(&[device_id.to_string()], "Perangkat dihapus dari Mac.");
            self.emit_state_changed();
        }
        Ok(ok)
    }

    pub fn unlock_device(&self, device_id: &str) -> Result<bool, String> {
        let ok = self.pairing.lock().unwrap().unlock_device(device_id)?;
        if ok { self.emit_state_changed(); }
        Ok(ok)
    }

    pub fn publish_workspace(&self, snapshot: Value) {
        *self.workspace.lock().unwrap() = snapshot;
        self.broadcast_event(&json!({ "type": "workspace_updated" }));
    }

    pub fn publish_conversation(&self, conversation_id: String, snapshot: Value) {
        let mut map = self.conversations.lock().unwrap();
        if map.len() >= 80 && !map.contains_key(&conversation_id) {
            if let Some(first) = map.keys().next().cloned() {
                map.remove(&first);
            }
        }
        map.insert(conversation_id.clone(), snapshot);
        drop(map);
        self.broadcast_event(&json!({ "type": "conversation_updated", "conversationId": conversation_id }));
    }

    pub fn publish_event(&self, event: Value) {
        let turn_id = event.get("turnId").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let seq = event.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
        if !turn_id.is_empty() {
            let mut events = self.events.lock().unwrap();
            let mut order = self.turn_order.lock().unwrap();
            let is_new = !events.contains_key(&turn_id);
            let list = events.entry(turn_id.clone()).or_default();
            if !list.iter().any(|e| e.get("seq").and_then(|v| v.as_u64()) == Some(seq)) {
                list.push(event.clone());
                if list.len() > MAX_EVENTS_PER_TURN {
                    let drop_count = list.len() - MAX_EVENTS_PER_TURN;
                    list.drain(0..drop_count);
                }
            }
            if is_new {
                order.push_back(turn_id);
                while order.len() > MAX_TURNS_CACHED {
                    if let Some(old) = order.pop_front() {
                        events.remove(&old);
                    }
                }
            }
        }
        self.broadcast_event(&event);
    }

    pub fn start_server_bg(self: &Arc<Self>) -> Result<(), String> {
        let mut slot = self.server.lock().unwrap();
        if slot.is_some() {
            return Ok(());
        }
        let (tx, rx) = oneshot::channel();
        let rt = Arc::clone(self);
        // Bind before reporting success, so a busy port is an error instead of a silent "running" state.
        let listener = bind_loopback(self.port)?;
        let id = NEXT_SERVER_ID.fetch_add(1, Ordering::Relaxed);
        tauri::async_runtime::spawn(async move {
            if let Ok(listener) = TcpListener::from_std(listener) {
                let sweeper_rt = rt.clone();
                let sweeper = tokio::spawn(async move {
                    let mut ticks = tokio::time::interval(Duration::from_secs(30));
                    loop {
                        ticks.tick().await;
                        sweeper_rt.files.lock().unwrap().sweep(Instant::now());
                    }
                });
                let app = build_router(rt.clone());
                let _ = axum::serve(listener, app)
                    .with_graceful_shutdown(async move { let _ = rx.await; })
                    .await;
                sweeper.abort();
            }
            // A newer server may already own the slot when this one finishes draining.
            let mut slot = rt.server.lock().unwrap();
            if slot.as_ref().is_some_and(|handle| handle.id == id) {
                *slot = None;
            }
        });
        *slot = Some(ServerHandle { id, shutdown: tx });
        Ok(())
    }

    pub fn stop_server(&self) {
        self.terminate_all("Remote dimatikan.");
        self.ws_tickets.lock().unwrap().clear();
        if let Some(handle) = self.server.lock().unwrap().take() {
            let _ = handle.shutdown.send(());
        }
    }

    pub fn auto_start_if_enabled(self: &Arc<Self>) {
        if self.settings.lock().unwrap().enabled {
            let _ = self.start_server_bg();
        }
    }
}

pub fn build_router(runtime: Arc<RemoteRuntime>) -> Router {
    let state = AppState { runtime };
    Router::new()
        .route("/remote/health", get(handle_health))
        .route("/remote/pair/request", post(handle_pair_request))
        .route("/remote/pair/claim", get(handle_pair_claim))
        .route("/remote/auth/pin", post(handle_auth_pin))
        .route("/remote/auth/logout", post(handle_auth_logout))
        .route("/remote/ws-ticket", post(handle_ws_ticket))
        .route("/remote/workspace", get(handle_workspace))
        .route("/remote/conversations/{id}", get(handle_conversation))
        .route("/remote/events", get(handle_events))
        .route("/remote/command", post(handle_command))
        .route("/remote/files", post(handle_upload).get(handle_download).head(|| async { StatusCode::METHOD_NOT_ALLOWED }))
        .route("/remote/ws", get(handle_ws))
        .fallback(get(handle_static))
        .layer(middleware::from_fn_with_state(GzipCache::default(), compress))
        .with_state(state)
}

fn guard_remote(state: &AppState, uri: &Uri, headers: &HeaderMap, allow_disabled: bool) -> Result<(), Response> {
    if let Some(resp) = check_no_secret_in_query(uri) {
        return Err(resp);
    }
    let (enabled, funnel_url) = {
        let s = state.runtime.settings.lock().unwrap();
        (s.enabled, s.funnel_url.clone())
    };
    if !check_origin(headers, funnel_url.as_deref()) {
        return Err(json_error(403, "ORIGIN_DENIED", "Origin permintaan tidak diizinkan.", None));
    }
    if !allow_disabled && !enabled {
        return Err(json_error(503, "REMOTE_DISABLED", "Akses Remote sedang dimatikan.", None));
    }
    Ok(())
}

fn require_session(state: &AppState, headers: &HeaderMap) -> Result<String, Response> {
    let device_token = header_str(headers, "x-stasiun-device-token");
    let session_token = header_str(headers, "x-stasiun-session-token");
    state
        .runtime
        .pairing
        .lock()
        .unwrap()
        .authenticate_session(device_token, session_token)
        .map_err(auth_error_response)
}

async fn handle_health(State(state): State<AppState>, uri: Uri, headers: HeaderMap) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, true) { return resp; }
    let s = state.runtime.settings.lock().unwrap().clone();
    json_ok(json!({
        "ok": true,
        "service": "stasiunai-remote",
        "enabled": s.enabled,
        "requiresPairing": true,
        "hostId": s.host_id,
        "hostName": s.host_name,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairRequestBody {
    token: String,
    #[serde(default)]
    device_name: String,
}

async fn handle_pair_request(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<PairRequestBody>,
) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    if !state.runtime.check_rate_limit("pair_req", 20, 60_000) {
        return json_error(429, "RATE_LIMITED", "Terlalu banyak permintaan pairing. Coba sebentar lagi.", None);
    }
    match state.runtime.pairing.lock().unwrap().request_pairing(&body.token, &body.device_name) {
        Ok(pending) => {
            state.runtime.emit_state_changed();
            json_ok(json!({ "ok": true, "challengeId": pending.challenge_id, "expiresAt": pending.expires_at }))
        }
        Err(err) => auth_error_response(err),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaimQuery {
    challenge_id: String,
}

async fn handle_pair_claim(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Query(query): Query<ClaimQuery>,
) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    if !state.runtime.check_rate_limit("pair_claim", 60, 60_000) {
        return json_error(429, "RATE_LIMITED", "Terlalu banyak percobaan klaim pairing.", None);
    }
    let token = header_str(&headers, "x-stasiun-pairing-token");
    let (host_id, host_name) = {
        let s = state.runtime.settings.lock().unwrap();
        (s.host_id.clone(), s.host_name.clone())
    };
    match state.runtime.pairing.lock().unwrap().claim_pairing(&query.challenge_id, token) {
        Ok(Some((device_id, device_token))) => {
            state.runtime.emit_state_changed();
            json_ok(json!({ "ok": true, "deviceId": device_id, "deviceToken": device_token, "hostId": host_id, "hostName": host_name }))
        }
        Ok(None) => json_ok(json!({ "ok": true, "pending": true })),
        Err(err) => auth_error_response(err),
    }
}

#[derive(Deserialize)]
struct PinBody {
    pin: String,
}

async fn handle_auth_pin(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<PinBody>,
) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    if !state.runtime.check_rate_limit("auth_pin", 20, 60_000) {
        return json_error(429, "RATE_LIMITED", "Terlalu banyak percobaan PIN. Tunggu sebentar.", None);
    }
    let device_token = header_str(&headers, "x-stasiun-device-token");
    let res = state.runtime.pairing.lock().unwrap().authenticate_pin(device_token, body.pin.trim());
    match res {
        Ok((device_id, session_token)) => {
            state.runtime.emit_state_changed();
            json_ok(json!({ "ok": true, "deviceId": device_id, "sessionToken": session_token }))
        }
        Err((err, locked_dev_id)) => {
            if let Some(dev_id) = locked_dev_id {
                state.runtime.terminate_devices(&[dev_id], "Perangkat terkunci.");
            }
            state.runtime.emit_state_changed();
            auth_error_response(err)
        }
    }
}

async fn handle_auth_logout(State(state): State<AppState>, uri: Uri, headers: HeaderMap) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    let Ok(device_id) = require_session(&state, &headers) else {
        return json_ok(json!({ "ok": true }));
    };
    let _ = state.runtime.disconnect_device(&device_id);
    json_ok(json!({ "ok": true }))
}

async fn handle_ws_ticket(State(state): State<AppState>, uri: Uri, headers: HeaderMap) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    let device_id = match require_session(&state, &headers) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let ticket = random_hex(24);
    let expires_at = now_ms() + WS_TICKET_TTL_MS;
    let mut tickets = state.runtime.ws_tickets.lock().unwrap();
    let now = now_ms();
    tickets.retain(|_, (_, exp)| *exp >= now);
    tickets.insert(sha256_hex(&ticket), (device_id, expires_at));
    json_ok(json!({ "ok": true, "ticket": ticket, "expiresAt": expires_at }))
}

async fn handle_workspace(State(state): State<AppState>, uri: Uri, headers: HeaderMap) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    if let Err(resp) = require_session(&state, &headers) { return resp; }
    let (host_id, host_name) = {
        let s = state.runtime.settings.lock().unwrap();
        (s.host_id.clone(), s.host_name.clone())
    };
    let workspace = state.runtime.workspace.lock().unwrap().clone();
    json_ok(json!({ "ok": true, "host": { "id": host_id, "name": host_name }, "workspace": workspace }))
}

async fn handle_conversation(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    if let Err(resp) = require_session(&state, &headers) { return resp; }
    let Some(conv) = state.runtime.conversations.lock().unwrap().get(&id).cloned() else {
        return json_error(404, "NOT_FOUND", "Percakapan tidak ditemukan.", None);
    };
    json_ok(json!({ "ok": true, "conversation": conv }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventsQuery {
    turn_id: String,
    #[serde(default)]
    from_seq: u64,
}

async fn handle_events(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Query(query): Query<EventsQuery>,
) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    if let Err(resp) = require_session(&state, &headers) { return resp; }
    let filtered: Vec<Value> = state
        .runtime
        .events
        .lock()
        .unwrap()
        .get(&query.turn_id)
        .map(|list| list.iter().filter(|e| e.get("seq").and_then(|v| v.as_u64()).unwrap_or(0) >= query.from_seq).cloned().collect())
        .unwrap_or_default();
    json_ok(json!({ "ok": true, "events": filtered }))
}

async fn handle_upload(
    State(state): State<AppState>, uri: Uri, headers: HeaderMap, body: Body,
) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    let device = match require_session(&state, &headers) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if header_str(&headers, "content-length").parse::<usize>().is_ok_and(|len| len > MAX_FILE_BYTES) {
        return json_error(413, "FILE_TOO_LARGE", "Ukuran file melebihi 10 MB.", None);
    }
    let Ok(_permit) = state.runtime.file_uploads.try_acquire() else {
        return json_error(429, "FILE_BUSY", "Jalur file sedang sibuk. Coba lagi.", None);
    };
    let bytes = match tokio::time::timeout(Duration::from_secs(120), to_bytes(body, MAX_FILE_BYTES)).await {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => return json_error(413, "FILE_TOO_LARGE", "Ukuran file melebihi 10 MB atau unggahan terputus.", None),
        Err(_) => return json_error(408, "UPLOAD_TIMEOUT", "Unggahan memakan waktu terlalu lama. Coba lagi.", None),
    };
    match require_session(&state, &headers) {
        Ok(current) if current == device => {}
        Err(resp) => return resp,
        _ => return json_error(401, "SESSION_REQUIRED", "Sesi tidak lagi aktif.", None),
    }
    let id = random_hex(16);
    if !state.runtime.put_file(&device, &id, Direction::Upload, bytes) {
        return json_error(429, "FILE_BUSY", "Penyimpanan file sementara penuh. Coba lagi.", None);
    }
    json_ok(json!({ "ok": true, "id": id }))
}

async fn handle_download(
    State(state): State<AppState>, uri: Uri, headers: HeaderMap,
) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    let device = match require_session(&state, &headers) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let Ok(permit) = state.runtime.file_downloads.clone().try_acquire_owned() else {
        return json_error(429, "FILE_BUSY", "Jalur file sedang sibuk. Coba lagi.", None);
    };
    let id = header_str(&headers, "x-stasiun-file-id");
    let Some(bytes) = state.runtime.take_file(&device, id, Direction::Download) else {
        return json_error(404, "FILE_NOT_FOUND", "File tidak tersedia atau sudah kedaluwarsa.", None);
    };
    (
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CONTENT_DISPOSITION, "attachment"),
        ],
        Bytes::from_owner(FileResponse { bytes, _permit: permit }),
    ).into_response()
}

struct FileResponse {
    bytes: Bytes,
    _permit: OwnedSemaphorePermit,
}

impl AsRef<[u8]> for FileResponse {
    fn as_ref(&self) -> &[u8] { &self.bytes }
}

async fn handle_command(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Json(command): Json<Value>,
) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    let device_id = match require_session(&state, &headers) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let cmd_id = command.get("id").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let cmd_type = command.get("type").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if cmd_id.is_empty() || cmd_id.len() > 128 {
        return json_error(400, "INVALID_COMMAND", "ID perintah tidak valid.", None);
    }
    if !ALLOWED_COMMANDS.contains(&cmd_type.as_str()) {
        return json_error(403, "COMMAND_NOT_ALLOWED", "Perintah tidak diizinkan dari perangkat remote.", None);
    }
    let duplicate = {
        let mut seen = state.runtime.seen_commands.lock().unwrap();
        if seen.iter().any(|s| s == &cmd_id) {
            true
        } else {
            seen.push_back(cmd_id.clone());
            while seen.len() > MAX_SEEN_COMMANDS { seen.pop_front(); }
            false
        }
    };
    if duplicate {
        return json_ok(json!({ "ok": true, "accepted": true, "duplicate": true, "commandId": cmd_id }));
    }
    state.runtime.emit_command(json!({ "deviceId": device_id, "command": command }));
    json_ok(json!({ "ok": true, "accepted": true, "duplicate": false, "commandId": cmd_id }))
}

async fn handle_ws(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if let Err(resp) = guard_remote(&state, &uri, &headers, false) { return resp; }
    let ticket_device = extract_ws_ticket(&headers).and_then(|ticket| {
        let hash = sha256_hex(&ticket);
        let now = now_ms();
        let mut tickets = state.runtime.ws_tickets.lock().unwrap();
        let (dev_id, exp) = tickets.remove(&hash)?;
        (exp >= now).then_some(dev_id)
    });
    let device_id = if let Some(id) = ticket_device {
        if !state.runtime.pairing.lock().unwrap().is_device_active(&id) {
            return json_error(401, "SESSION_REQUIRED", "Sesi perangkat sudah tidak aktif.", None);
        }
        id
    } else {
        match require_session(&state, &headers) {
            Ok(id) => id,
            Err(resp) => return resp,
        }
    };
    let runtime = Arc::clone(&state.runtime);
    ws.protocols(["stasiunai.v1"])
        .on_upgrade(move |socket| run_ws_loop(runtime, device_id, socket, WS_HEARTBEAT))
}

/// A dead peer can leave a full send buffer behind, so a send may not wait forever.
async fn send_within(socket: &mut WebSocket, message: Message, limit: Duration) -> bool {
    matches!(tokio::time::timeout(limit, socket.send(message)).await, Ok(Ok(())))
}

async fn close_ws(socket: &mut WebSocket, code: u16, reason: &'static str) {
    let _ = tokio::time::timeout(Duration::from_secs(1), async {
        let frame = CloseFrame { code, reason: reason.into() };
        if socket.send(Message::Close(Some(frame))).await.is_err() { return; }
        // A Pong can already be in flight. Dropping a socket with unread data can reset it
        // before the peer gets the close code. Drain until the peer acknowledges or disconnects.
        while let Some(Ok(message)) = socket.recv().await {
            if matches!(message, Message::Close(_)) { break; }
        }
    }).await;
}

async fn run_ws_loop(runtime: Arc<RemoteRuntime>, device_id: String, mut socket: WebSocket, timing: HeartbeatTiming) {
    let (tx, mut rx) = mpsc::unbounded_channel::<WsControl>();
    let client_id = {
        let mut next = runtime.next_client_id.lock().unwrap();
        let id = *next;
        *next += 1;
        id
    };
    runtime.ws_clients.lock().unwrap().insert(client_id, (device_id, tx));
    let _ = send_within(&mut socket, Message::Text(json!({ "type": "ready" }).to_string().into()), timing.interval).await;
    // Sent straight to the socket: no sequence number, never stored for replay.
    let heartbeat = json!({ "type": "heartbeat" }).to_string();
    let mut last_frame = Instant::now();
    // The first tick fires at once, so the phone learns right away that this Mac sends heartbeats.
    let mut ticker = tokio::time::interval(timing.interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = ticker.tick() => {
                if timing.is_dead(last_frame, Instant::now()) {
                    close_ws(&mut socket, 1001, "Klien tidak merespons.").await;
                    break;
                }
                // Browsers answer a Ping on their own, but only a text message is visible to their scripts.
                if !send_within(&mut socket, Message::Ping(Vec::new().into()), timing.interval).await { break; }
                if !send_within(&mut socket, Message::Text(heartbeat.clone().into()), timing.interval).await { break; }
            }
            ctrl = rx.recv() => {
                match ctrl {
                    Some(WsControl::Text(text)) => {
                        if !send_within(&mut socket, Message::Text(text.into()), timing.interval).await { break; }
                    }
                    Some(WsControl::ForceClose(reason)) => {
                        close_ws(&mut socket, 4001, reason).await;
                        break;
                    }
                    None => break,
                }
            }
            incoming = socket.recv() => {
                last_frame = Instant::now();
                match incoming {
                    Some(Ok(Message::Ping(data))) => {
                        if !send_within(&mut socket, Message::Pong(data), timing.interval).await { break; }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
    runtime.ws_clients.lock().unwrap().remove(&client_id);
}

async fn handle_static(State(state): State<AppState>, uri: Uri) -> Response {
    let path = uri.path();
    if path.starts_with("/remote/") {
        return json_error(404, "NOT_FOUND", "Endpoint remote tidak ditemukan.", None);
    }
    let lookup = if path == "/" { "index.html" } else { path.trim_start_matches('/') };
    if is_blocked_static_path(lookup) {
        return json_error(404, "NOT_FOUND", "Halaman tidak ditemukan.", None);
    }
    let Some((bytes, mime)) = state.runtime.resolve_asset(lookup) else {
        return json_error(404, "NOT_FOUND", "Aset tidak ditemukan.", None);
    };
    let mime = if lookup.ends_with(".webmanifest") { "application/manifest+json".to_string() } else { mime };
    let cache = if mime.starts_with("text/html") {
        "no-store"
    } else if lookup == "remote-sw.js" {
        // A stale worker would keep serving old behavior, so browsers must always recheck it.
        "no-cache"
    } else if is_hashed_asset(lookup) {
        IMMUTABLE_CACHE
    } else {
        "public, max-age=300"
    };
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, cache.to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            (header::CONTENT_SECURITY_POLICY, REMOTE_CSP.to_string()),
            (header::REFERRER_POLICY, "no-referrer".to_string()),
        ],
        bytes,
    ).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_runtime(dir: &Path) -> Arc<RemoteRuntime> {
        std::fs::write(dir.join("index.html"), "<!doctype html><title>OK</title>").unwrap();
        let rt = RemoteRuntime::new(dir.join("remote"), 0, dir_asset_resolver(dir.to_path_buf()));
        rt.settings.lock().unwrap().enabled = true;
        rt.set_pin("123456").unwrap();
        rt
    }

    #[tokio::test]
    async fn file_routes_enforce_session_owner_direction_expiry_size_and_revocation() {
        let dir = std::env::temp_dir().join(format!("stasiunai-files-{}", random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let rt = test_runtime(&dir);
        let pair = |name: &str| {
            let mut store = rt.pairing.lock().unwrap();
            let challenge = store.create_challenge("host", "Mac", "http://127.0.0.1");
            let token = challenge.pairing_url.split("#pair=").nth(1).unwrap().split('.').nth(1).unwrap();
            store.request_pairing(token, name).unwrap();
            store.approve_pairing(&challenge.id).unwrap();
            let (id, token) = store.claim_pairing(&challenge.id, token).unwrap().unwrap();
            let (_, session) = store.authenticate_pin(&token, "123456").unwrap();
            (id, format!("x-stasiun-device-token: {token}\r\nx-stasiun-session-token: {session}\r\n"))
        };
        let (device, first) = pair("HP pertama");
        let (other, second) = pair("HP kedua");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = build_router(rt.clone());
        let server = tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
        let fetch = |method, headers: &str, extra: &str, body: &str| {
            let request = format!("{method} /remote/files HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n{headers}{extra}\r\n{body}");
            async move { send_raw(addr, &request).await }
        };
        let id = random_hex(16);
        let file_header = format!("x-stasiun-file-id: {id}\r\n");
        assert!(fetch("GET", "", &file_header, "").await.starts_with("HTTP/1.1 401"));
        assert!(fetch("POST", "", "content-length: 0\r\n", "").await.starts_with("HTTP/1.1 401"));
        assert!(rt.put_file(&device, &id, Direction::Download, Bytes::from_static(b"artifact")));
        assert!(fetch("GET", &second, &file_header, "").await.starts_with("HTTP/1.1 404"));
        assert!(fetch("GET", &first, "x-stasiun-file-id: wrong\r\n", "").await.starts_with("HTTP/1.1 404"));
        assert!(fetch("HEAD", &first, &file_header, "").await.starts_with("HTTP/1.1 405"));
        let reply = fetch("GET", &first, &file_header, "").await;
        assert!(reply.starts_with("HTTP/1.1 200") && reply.ends_with("artifact"));
        assert!(reply.contains("cache-control: no-store") && reply.contains("x-content-type-options: nosniff"));
        assert!(fetch("GET", &first, &file_header, "").await.starts_with("HTTP/1.1 404"));
        assert!(rt.files.lock().unwrap().put(&device, &id, Direction::Download, Bytes::new(), Instant::now() - Duration::from_secs(301)));
        assert!(fetch("GET", &first, &file_header, "").await.starts_with("HTTP/1.1 404"));
        let too_large = format!("content-length: {}\r\n", MAX_FILE_BYTES + 1);
        assert!(fetch("POST", &first, &too_large, "").await.starts_with("HTTP/1.1 413"));

        let upload = fetch("POST", &first, "content-length: 4\r\n", "note").await;
        assert!(upload.starts_with("HTTP/1.1 200"));
        let response: Value = serde_json::from_str(upload.split_once("\r\n\r\n").unwrap().1).unwrap();
        let uploaded = response["id"].as_str().unwrap();
        assert!(rt.take_file(&other, uploaded, Direction::Upload).is_none());
        assert!(rt.take_file(&device, uploaded, Direction::Download).is_none());
        assert_eq!(rt.take_file(&device, uploaded, Direction::Upload).unwrap(), "note");
        assert!(rt.put_file(&device, &id, Direction::Download, Bytes::new()));
        assert!(rt.revoke_device(&device).unwrap());
        assert!(rt.take_file(&device, &id, Direction::Download).is_none());
        assert!(fetch("GET", &first, &file_header, "").await.starts_with("HTTP/1.1 401"));
        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn blocks_token_in_url_origin_mismatch_and_traversal() {
        let dir = std::env::temp_dir().join(format!("stasiunai-srv-{}", random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let rt = test_runtime(&dir);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = build_router(rt);
        let handle = tokio::spawn(async move { let _ = axum::serve(listener, app).await; });

        // Query-string secret rejected with 400 TOKEN_IN_URL
        let resp = send_raw(addr, "GET /remote/health?token=abc HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").await;
        assert!(resp.contains("400") && resp.contains("TOKEN_IN_URL"), "got: {resp}");

        // Cross-site Origin rejected with 403 ORIGIN_DENIED
        let resp = send_raw(addr, "GET /remote/health HTTP/1.1\r\nHost: mac.ts.net\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n").await;
        assert!(resp.contains("403") && resp.contains("ORIGIN_DENIED"), "got: {resp}");

        // Static traversal & session-host blocked
        let resp = send_raw(addr, "GET /session-host.html HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").await;
        assert!(resp.contains("404"), "got: {resp}");

        let resp = send_raw(addr, "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").await;
        assert!(resp.contains("200") && resp.contains("no-store") && resp.contains("nosniff"), "got: {resp}");

        handle.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn busy_port_is_reported_and_restart_keeps_the_new_server() {
        let dir = std::env::temp_dir().join(format!("stasiunai-port-{}", random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let blocker = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = blocker.local_addr().unwrap().port();
        let rt = RemoteRuntime::new(dir.join("remote"), port, dir_asset_resolver(dir.clone()));

        assert!(rt.set_enabled(true).is_err());
        let state = rt.get_state_json();
        assert_eq!(state["serverRunning"], false);
        assert_eq!(state["settings"]["enabled"], false);

        drop(blocker);
        rt.set_enabled(true).unwrap();
        rt.set_enabled(false).unwrap();
        rt.set_enabled(true).unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(rt.get_state_json()["serverRunning"], true);
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let resp = send_raw(addr, "GET /remote/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").await;
        assert!(resp.contains("200") && resp.contains("stasiunai-remote"), "got: {resp}");

        rt.set_enabled(false).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phones_may_open_chats_and_hear_about_workspace_changes() {
        for command in [
            "open_conversation", "new_chat", "set_model", "queue_action", "set_permission",
            "refresh_quota", "retry_message", "rename_chat", "pin_chat", "archive_chat", "open_artifact", "browser_snapshot",
        ] {
            assert!(ALLOWED_COMMANDS.contains(&command));
        }
        assert!(!ALLOWED_COMMANDS.contains(&"update_settings"));

        let dir = std::env::temp_dir().join(format!("stasiunai-ws-{}", random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let rt = test_runtime(&dir);
        let (tx, mut rx) = mpsc::unbounded_channel();
        rt.ws_clients.lock().unwrap().insert(1, ("hp".to_string(), tx));
        rt.publish_workspace(json!({ "projects": [], "conversations": [] }));
        let Ok(WsControl::Text(event)) = rx.try_recv() else { panic!("no event") };
        assert!(event.contains("workspace_updated"), "got: {event}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_client_is_dead_only_after_sixty_silent_seconds() {
        let start = Instant::now();
        assert!(!WS_HEARTBEAT.is_dead(start, start + Duration::from_secs(59)));
        assert!(WS_HEARTBEAT.is_dead(start, start + Duration::from_secs(60)));
        // A Pong moves the last frame forward.
        assert!(!WS_HEARTBEAT.is_dead(start + Duration::from_secs(40), start + Duration::from_secs(60)));
    }

    // Leave enough time for Pongs and socket writes on busy CI runners.
    const TEST_HEARTBEAT: HeartbeatTiming = HeartbeatTiming {
        interval: Duration::from_millis(250),
        idle_limit: Duration::from_secs(2),
    };

    /// Same loop as production with a shortened clock; authentication is covered elsewhere.
    async fn serve_ws(rt: Arc<RemoteRuntime>) -> SocketAddr {
        let app = Router::new().route("/ws", get(move |ws: WebSocketUpgrade| {
            let rt = rt.clone();
            async move { ws.on_upgrade(move |socket| run_ws_loop(rt, "hp".to_string(), socket, TEST_HEARTBEAT)) }
        }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
        addr
    }

    async fn open_ws(addr: SocketAddr) -> tokio::net::TcpStream {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let request = "GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") { head.push(stream.read_u8().await.unwrap()); }
        assert!(head.starts_with(b"HTTP/1.1 101"));
        stream
    }

    /// Reads one short unmasked server frame as (opcode, payload); None once the server hung up.
    async fn read_frame(stream: &mut tokio::net::TcpStream) -> Option<(u8, Vec<u8>)> {
        use tokio::io::AsyncReadExt;
        let mut head = [0u8; 2];
        stream.read_exact(&mut head).await.ok()?;
        assert!(head[1] < 126, "test frames are short");
        let mut payload = vec![0u8; head[1] as usize];
        stream.read_exact(&mut payload).await.ok()?;
        Some((head[0] & 0x0f, payload))
    }

    #[tokio::test]
    async fn remote_heartbeat_closes_silent_clients_and_keeps_those_answering_pong() {
        use tokio::io::AsyncWriteExt;
        let dir = std::env::temp_dir().join(format!("stasiunai-hb-{}", random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let rt = test_runtime(&dir);
        let addr = serve_ws(rt.clone()).await;
        let limit = Duration::from_secs(10);

        let mut silent = open_ws(addr).await;
        let (mut texts, mut pings, mut close_code) = (Vec::new(), 0, 0);
        tokio::time::timeout(limit, async {
            while let Some((opcode, payload)) = read_frame(&mut silent).await {
                match opcode {
                    1 => texts.push(String::from_utf8(payload).unwrap()),
                    8 => close_code = u16::from_be_bytes([payload[0], payload[1]]),
                    9 => pings += 1,
                    _ => {}
                }
            }
        }).await.expect("silent client was not closed");
        assert_eq!(close_code, 1001);
        assert!(texts[0].contains("ready"));
        assert_eq!(texts[1], r#"{"type":"heartbeat"}"#);
        assert!(pings >= 2);
        assert!(rt.events.lock().unwrap().is_empty() && rt.turn_order.lock().unwrap().is_empty());
        assert!(rt.ws_clients.lock().unwrap().is_empty());

        // Answering Pong keeps the client well past the idle limit; revoking it still closes with 4001.
        let mut alive = open_ws(addr).await;
        let started = Instant::now();
        let mut revoked = false;
        let mut close_code = 0;
        tokio::time::timeout(limit, async {
            while let Some((opcode, payload)) = read_frame(&mut alive).await {
                if opcode == 9 { alive.write_all(&[0x8a, 0x80, 1, 2, 3, 4]).await.unwrap(); }
                if opcode == 8 {
                    close_code = u16::from_be_bytes([payload[0], payload[1]]);
                    alive.write_all(&[0x88, 0x80, 1, 2, 3, 4]).await.unwrap();
                    break;
                }
                if !revoked && started.elapsed() > TEST_HEARTBEAT.idle_limit + TEST_HEARTBEAT.interval {
                    assert_eq!(rt.ws_clients.lock().unwrap().len(), 1);
                    rt.terminate_devices(&["hp".to_string()], "Akses perangkat dicabut.");
                    revoked = true;
                }
            }
        }).await.expect("live client was not closed after revoke");
        assert!(revoked, "client answering Pong was dropped");
        assert_eq!(close_code, 4001);
        let _ = std::fs::remove_dir_all(&dir);
    }

    async fn send_raw(addr: SocketAddr, req: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).into_owned()
    }
}
