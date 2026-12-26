//! Messages between the visible page and the hidden session page. Each page only reaches the other one.
use crate::{Fail, Host};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{ipc::Channel, State, Webview};

pub const MAIN: &str = "main";
pub const SESSIONS: &str = "sessions";
/// Sent to both pages when they become connected, also after one of them reloads.
const PEER: &str = "peer";

#[derive(Default)]
pub struct Relay(Mutex<HashMap<String, Channel<Vec<String>>>>);

impl Relay {
    pub fn disconnect(&self, label: &str) {
        self.0.lock().unwrap().remove(label);
    }
}

fn other(label: &str) -> &'static str {
    if label == MAIN { SESSIONS } else { MAIN }
}

#[tauri::command(async)]
pub fn relay_listen(webview: Webview, gate: State<'_, Host>, on_message: Channel<Vec<String>>) {
    let mut pages = gate.relay.0.lock().unwrap();
    if let Some(peer) = pages.get(other(webview.label())) {
        let _ = peer.send(vec![PEER.into()]);
        let _ = on_message.send(vec![PEER.into()]);
    }
    pages.insert(webview.label().into(), on_message);
}

#[tauri::command(async)]
pub fn relay_send(webview: Webview, gate: State<'_, Host>, messages: Vec<String>) -> Result<(), Fail> {
    // The lock covers the send, so batches keep their order.
    let pages = gate.relay.0.lock().unwrap();
    let peer = pages.get(other(webview.label()))
        .ok_or_else(|| Fail::new("ENOTCONN", "Halaman tujuan belum terhubung."))?;
    peer.send(messages).map_err(|error| Fail::new("EIO", &error.to_string()))
}
