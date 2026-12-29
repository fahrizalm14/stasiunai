//! Allowlisted Tauri IPC commands bridging the local main WebView with the single Rust Remote gateway.
use crate::relay;
use crate::remote_pairing::{PairingChallengePublic, PendingPairing, PublicDevice};
use crate::remote_server::{AssetResolver, RemoteRuntime};
use crate::{Fail, Host};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tauri::{ipc::Channel, AppHandle, State, Webview};

#[derive(Default)]
struct RemoteListener(Mutex<Option<Channel<Value>>>);

static LISTENER: std::sync::OnceLock<RemoteListener> = std::sync::OnceLock::new();

fn listener() -> &'static RemoteListener {
    LISTENER.get_or_init(RemoteListener::default)
}

fn push_event(payload: Value) {
    if let Some(ch) = listener().0.lock().unwrap().as_ref() {
        let _ = ch.send(payload);
    }
}

pub fn tauri_asset_resolver(app: AppHandle) -> AssetResolver {
    Arc::new(move |raw_path: &str| {
        let trimmed = if raw_path == "/" || raw_path.is_empty() { "index.html" } else { raw_path.trim_start_matches('/') };
        let resolver = app.asset_resolver();
        let asset = resolver.get(trimmed.to_string()).or_else(|| resolver.get(format!("/{trimmed}")))?;
        Some((asset.bytes, asset.mime_type))
    })
}

pub fn attach_runtime_callbacks(runtime: &Arc<RemoteRuntime>) {
    runtime.set_callbacks(
        Arc::new(move |payload| {
            push_event(json!({ "kind": "command", "data": payload }));
        }),
        Arc::new(move || {
            push_event(json!({ "kind": "state" }));
        }),
    );
}

pub fn disconnect_listener() {
    *listener().0.lock().unwrap() = None;
}

#[tauri::command(async)]
pub fn remote_listen(webview: Webview, on_event: Channel<Value>) -> Result<(), Fail> {
    if webview.label() != relay::MAIN {
        return Err(Fail::new("EPERM", "Channel remote hanya tersedia untuk jendela utama."));
    }
    *listener().0.lock().unwrap() = Some(on_event);
    Ok(())
}

#[tauri::command(async)]
pub fn remote_get_state(gate: State<'_, Host>) -> Value {
    gate.remote.get_state_json()
}

#[tauri::command(async)]
pub fn remote_set_enabled(gate: State<'_, Host>, enabled: bool) -> Result<Value, Fail> {
    gate.remote.set_enabled(enabled).map_err(|e| Fail::new("REMOTE", &e))
}

#[tauri::command(async)]
pub fn remote_update_settings(
    gate: State<'_, Host>,
    host_name: Option<String>,
    launch_at_login: Option<bool>,
    keep_alive_on_close: Option<bool>,
    funnel_url: Option<String>,
) -> Result<Value, Fail> {
    gate.remote
        .update_settings(host_name, launch_at_login, keep_alive_on_close, funnel_url)
        .map_err(|e| Fail::new("REMOTE", &e))
}

#[tauri::command(async)]
pub fn remote_set_pin(gate: State<'_, Host>, pin: String) -> Result<(), Fail> {
    gate.remote.set_pin(&pin).map_err(|e| Fail::new("EINVAL", &e))
}

#[tauri::command(async)]
pub fn remote_create_challenge(gate: State<'_, Host>, host_url: Option<String>) -> PairingChallengePublic {
    gate.remote.create_challenge(host_url.as_deref())
}

#[tauri::command(async)]
pub fn remote_get_pending_pairing(gate: State<'_, Host>) -> Vec<PendingPairing> {
    gate.remote.get_pending_pairing()
}

#[tauri::command(async)]
pub fn remote_approve_pairing(gate: State<'_, Host>, challenge_id: String) -> Result<PublicDevice, Fail> {
    gate.remote.approve_pairing(&challenge_id).map_err(|e| Fail::new("REMOTE", &e))
}

#[tauri::command(async)]
pub fn remote_reject_pairing(gate: State<'_, Host>, challenge_id: String) -> bool {
    gate.remote.reject_pairing(&challenge_id)
}

#[tauri::command(async)]
pub fn remote_list_devices(gate: State<'_, Host>) -> Vec<PublicDevice> {
    gate.remote.list_devices()
}

#[tauri::command(async)]
pub fn remote_disconnect_device(gate: State<'_, Host>, device_id: String) -> Result<bool, Fail> {
    gate.remote.disconnect_device(&device_id).map_err(|e| Fail::new("REMOTE", &e))
}

#[tauri::command(async)]
pub fn remote_disconnect_all(gate: State<'_, Host>) -> Result<usize, Fail> {
    gate.remote.disconnect_all().map_err(|e| Fail::new("REMOTE", &e))
}

#[tauri::command(async)]
pub fn remote_revoke_device(gate: State<'_, Host>, device_id: String) -> Result<bool, Fail> {
    gate.remote.revoke_device(&device_id).map_err(|e| Fail::new("REMOTE", &e))
}

#[tauri::command(async)]
pub fn remote_remove_device(gate: State<'_, Host>, device_id: String) -> Result<bool, Fail> {
    gate.remote.remove_device(&device_id).map_err(|e| Fail::new("REMOTE", &e))
}

#[tauri::command(async)]
pub fn remote_unlock_device(gate: State<'_, Host>, device_id: String) -> Result<bool, Fail> {
    gate.remote.unlock_device(&device_id).map_err(|e| Fail::new("REMOTE", &e))
}

#[tauri::command(async)]
pub fn remote_publish_workspace(gate: State<'_, Host>, snapshot: Value) {
    gate.remote.publish_workspace(snapshot);
}

#[tauri::command(async)]
pub fn remote_publish_conversation(gate: State<'_, Host>, conversation_id: String, snapshot: Value) {
    gate.remote.publish_conversation(conversation_id, snapshot);
}

#[tauri::command(async)]
pub fn remote_publish_event(gate: State<'_, Host>, event: Value) {
    gate.remote.publish_event(event);
}

#[tauri::command(async)]
pub fn remote_ack_command(gate: State<'_, Host>, command_id: String, ok: bool, message: Option<String>, device_id: Option<String>) {
    let event = json!({
        "type": "command_ack",
        "commandId": command_id,
        "ok": ok,
        "message": message,
    });
    if let Some(device) = device_id {
        gate.remote.send_device_event(&device, &event);
    } else {
        gate.remote.broadcast_event(&event);
    }
}

#[tauri::command]
pub fn remote_put_file(gate: State<'_, Host>, request: tauri::ipc::Request<'_>) -> Result<(), Fail> {
    use crate::remote_files::{Direction, MAX_FILE_BYTES};
    let get_header = |name| request.headers().get(name).and_then(|value| value.to_str().ok()).unwrap_or("");
    let invalid = || Fail::new("REMOTE_FILE", "Data file tidak valid.");
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) if bytes.len() <= MAX_FILE_BYTES => axum::body::Bytes::copy_from_slice(bytes),
        tauri::ipc::InvokeBody::Json(Value::Array(bytes)) if bytes.len() <= MAX_FILE_BYTES => {
            let bytes = bytes.iter().map(|value| u8::try_from(value.as_u64()?).ok())
                .collect::<Option<Vec<_>>>().ok_or_else(invalid)?;
            axum::body::Bytes::from(bytes)
        }
        _ => return Err(invalid()),
    };
    if !gate.remote.put_file(get_header("x-stasiun-device-id"), get_header("x-stasiun-file-id"), Direction::Download, bytes) {
        return Err(Fail::new("REMOTE_FILE", "File tidak dapat disiapkan untuk perangkat ini."));
    }
    Ok(())
}

#[tauri::command(async)]
pub fn remote_take_upload(gate: State<'_, Host>, device_id: String, file_id: String) -> Result<tauri::ipc::Response, Fail> {
    use crate::remote_files::Direction;
    let bytes = gate.remote.take_file(&device_id, &file_id, Direction::Upload)
        .ok_or_else(|| Fail::new("REMOTE_FILE", "Lampiran tidak tersedia atau sudah kedaluwarsa."))?;
    Ok(tauri::ipc::Response::new(bytes.to_vec()))
}
