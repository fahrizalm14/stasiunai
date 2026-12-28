//! Persistent Remote settings, one-time QR pairing, PBKDF2 PIN auth, and per-device lockout.
use pbkdf2::pbkdf2_hmac;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

pub const DEFAULT_REMOTE_PORT: u16 = 47821;
pub const DEFAULT_PAIRING_TTL_MS: u64 = 5 * 60 * 1000;
pub const MAX_PIN_ATTEMPTS: u32 = 3;
pub const PIN_LENGTH: usize = 6;
pub const PBKDF2_ITERATIONS: u32 = 100_000;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn from_hex(hex: &str) -> Option<Vec<u8>> {
    if hex.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let pair = std::str::from_utf8(&bytes[i..i + 2]).ok()?;
        let val = u8::from_str_radix(pair, 16).ok()?;
        out.push(val);
        i += 2;
    }
    Some(out)
}

pub fn random_hex(byte_len: usize) -> String {
    let mut buf = vec![0u8; byte_len];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    to_hex(&buf)
}

pub fn sha256_hex(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    to_hex(&hasher.finalize())
}

pub fn ct_eq(left: &str, right: &str) -> bool {
    let l = left.as_bytes();
    let r = right.as_bytes();
    if l.len() != r.len() {
        return false;
    }
    bool::from(l.ct_eq(r))
}

pub fn is_valid_pin(pin: &str) -> bool {
    pin.len() == PIN_LENGTH && pin.bytes().all(|b| b.is_ascii_digit())
}

/// PBKDF2-HMAC-SHA256 matching `src/core/remote/crypto.ts` (100k iterations, 32-byte output).
pub fn hash_pin(pin: &str, salt_hex: &str) -> Result<String, &'static str> {
    let salt = from_hex(salt_hex).filter(|b| b.len() >= 16).ok_or("Salt PIN tidak valid.")?;
    let mut derived = [0u8; 32];
    pbkdf2_hmac::<Sha256>(pin.as_bytes(), &salt, PBKDF2_ITERATIONS, &mut derived);
    Ok(to_hex(&derived))
}

pub fn verify_pin_hash(pin: &str, salt_hex: &str, expected_hash: &str) -> bool {
    if !is_valid_pin(pin) || expected_hash.is_empty() {
        return false;
    }
    hash_pin(pin, salt_hex)
        .map(|computed| ct_eq(&computed, expected_hash))
        .unwrap_or(false)
}

fn atomic_write_secret(path: &Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Gagal membuat folder remote: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    let tmp = path.with_extension(format!("tmp-{}", random_hex(6)));
    std::fs::write(&tmp, contents).map_err(|e| format!("Gagal menulis file sementara remote: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Gagal menyimpan file remote: {e}")
    })
}

fn default_true() -> bool {
    true
}

fn default_host_name() -> String {
    "Mac Lokal".to_string()
}

fn default_host_id() -> String {
    format!("host-{}", random_hex(8))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSettingsState {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub launch_at_login: bool,
    #[serde(default = "default_true")]
    pub keep_alive_on_close: bool,
    #[serde(default = "default_host_name")]
    pub host_name: String,
    #[serde(default = "default_host_id")]
    pub host_id: String,
    #[serde(default)]
    pub funnel_url: Option<String>,
    #[serde(default)]
    pub used: bool,
    #[serde(default)]
    pub last_ready_at: Option<u64>,
}

impl Default for RemoteSettingsState {
    fn default() -> Self {
        Self {
            enabled: false,
            launch_at_login: false,
            keep_alive_on_close: true,
            host_name: default_host_name(),
            host_id: default_host_id(),
            funnel_url: None,
            used: false,
            last_ready_at: None,
        }
    }
}

impl RemoteSettingsState {
    pub fn load(path: &Path) -> Self {
        let Ok(raw) = std::fs::read_to_string(path) else {
            return Self::default();
        };
        let mut parsed: Self = serde_json::from_str(&raw).unwrap_or_default();
        parsed.host_name = parsed.host_name.trim().chars().take(80).collect();
        if parsed.host_name.is_empty() {
            parsed.host_name = default_host_name();
        }
        if parsed.host_id.trim().is_empty() {
            parsed.host_id = default_host_id();
        }
        if let Some(url) = parsed.funnel_url.as_deref() {
            if !url.starts_with("https://") {
                parsed.funnel_url = None;
            }
        }
        parsed
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        atomic_write_secret(path, &json)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredDevice {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub paired_at: u64,
    #[serde(default)]
    pub last_seen_at: u64,
    #[serde(default)]
    pub connected: bool,
    #[serde(default)]
    pub locked: bool,
    #[serde(default)]
    pub failed_attempts: u32,
    #[serde(default)]
    pub revoked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<u64>,
    #[serde(default)]
    pub device_token_hash: Option<String>,
    #[serde(default)]
    pub session_token_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicDevice {
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    pub last_seen_at: u64,
    pub connected: bool,
    pub locked: bool,
    pub failed_attempts: u32,
    pub revoked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<u64>,
}

impl From<&StoredDevice> for PublicDevice {
    fn from(d: &StoredDevice) -> Self {
        Self {
            id: d.id.clone(),
            name: d.name.clone(),
            paired_at: d.paired_at,
            last_seen_at: d.last_seen_at,
            connected: d.connected,
            locked: d.locked,
            failed_attempts: d.failed_attempts,
            revoked: d.revoked,
            revoked_at: d.revoked_at,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedPairingState {
    #[serde(default)]
    pin_salt: Option<String>,
    #[serde(default)]
    pin_hash: Option<String>,
    #[serde(default)]
    devices: Vec<StoredDevice>,
    #[serde(default)]
    updated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingChallengePublic {
    pub id: String,
    pub host_id: String,
    pub host_name: String,
    pub host_url: String,
    pub expires_at: u64,
    pub qr_payload: String,
    pub pairing_url: String,
}

struct PairingChallenge {
    public: PairingChallengePublic,
    token_hash: String,
    pending_device_name: Option<String>,
    consumed: bool,
    rejected: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairing {
    pub challenge_id: String,
    pub device_name: String,
    pub expires_at: u64,
}

struct ApprovedClaim {
    device_id: String,
    device_token: String,
    token_hash: String,
    expires_at: u64,
}

#[derive(Debug, Clone)]
pub struct AuthError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    pub remaining_attempts: Option<u32>,
}

impl AuthError {
    fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self { status, code, message: message.into(), remaining_attempts: None }
    }
}

pub struct RemotePairingStore {
    path: PathBuf,
    state: PersistedPairingState,
    challenges: HashMap<String, PairingChallenge>,
    claims: HashMap<String, ApprovedClaim>,
    ttl_ms: u64,
}

impl RemotePairingStore {
    pub fn load(path: PathBuf) -> Self {
        let state = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedPairingState>(&raw).ok())
            .unwrap_or_default();
        Self {
            path,
            state,
            challenges: HashMap::new(),
            claims: HashMap::new(),
            ttl_ms: DEFAULT_PAIRING_TTL_MS,
        }
    }

    fn persist(&mut self) -> Result<(), String> {
        self.state.updated_at = now_ms();
        let json = serde_json::to_string_pretty(&self.state).map_err(|e| e.to_string())?;
        atomic_write_secret(&self.path, &json)
    }

    fn sweep(&mut self, now: u64) {
        self.challenges.retain(|_, c| now <= c.public.expires_at);
        self.claims.retain(|_, c| now <= c.expires_at);
    }

    pub fn has_pin(&self) -> bool {
        self.state.pin_salt.is_some() && self.state.pin_hash.is_some()
    }

    pub fn set_pin(&mut self, pin: &str) -> Result<(), String> {
        if !is_valid_pin(pin) {
            return Err("PIN harus terdiri dari 6 digit angka.".to_string());
        }
        let salt = random_hex(16);
        let hash = hash_pin(pin, &salt).map_err(|e| e.to_string())?;
        self.state.pin_salt = Some(salt);
        self.state.pin_hash = Some(hash);
        self.persist()
    }

    pub fn create_challenge(&mut self, host_id: &str, host_name: &str, host_url: &str) -> PairingChallengePublic {
        let now = now_ms();
        self.sweep(now);
        let id = format!("pair-{}", random_hex(8));
        let token = random_hex(24);
        let expires_at = now + self.ttl_ms;
        let normalized_url = host_url.trim_end_matches('/').to_string();
        let pairing_url = if normalized_url.starts_with("https://") || normalized_url.starts_with("http://") {
            format!("{normalized_url}/#pair={id}.{token}")
        } else {
            format!("#pair={id}.{token}")
        };
        let public = PairingChallengePublic {
            id: id.clone(),
            host_id: host_id.to_string(),
            host_name: host_name.to_string(),
            host_url: normalized_url,
            expires_at,
            qr_payload: pairing_url.clone(),
            pairing_url,
        };
        self.challenges.insert(
            id,
            PairingChallenge {
                public: public.clone(),
                token_hash: sha256_hex(&token),
                pending_device_name: None,
                consumed: false,
                rejected: false,
            },
        );
        public
    }

    pub fn request_pairing(&mut self, token: &str, device_name: &str) -> Result<PendingPairing, AuthError> {
        let now = now_ms();
        let incoming = sha256_hex(token);
        let Some((id, challenge)) = self
            .challenges
            .iter_mut()
            .find(|(_, c)| ct_eq(&c.token_hash, &incoming))
        else {
            self.sweep(now);
            return Err(AuthError::new(404, "PAIRING_NOT_FOUND", "Permintaan pairing tidak ditemukan."));
        };
        if now > challenge.public.expires_at {
            let expired_id = id.clone();
            self.challenges.remove(&expired_id);
            return Err(AuthError::new(410, "PAIRING_EXPIRED", "Kode QR pairing sudah kedaluwarsa."));
        }
        if challenge.consumed || challenge.rejected {
            return Err(AuthError::new(410, "PAIRING_USED", "Kode QR pairing sudah digunakan."));
        }
        let cleaned = device_name.trim().chars().take(80).collect::<String>();
        let final_name = if cleaned.is_empty() { "Perangkat Remote".to_string() } else { cleaned };
        challenge.pending_device_name = Some(final_name.clone());
        Ok(PendingPairing {
            challenge_id: challenge.public.id.clone(),
            device_name: final_name,
            expires_at: challenge.public.expires_at,
        })
    }

    pub fn get_pending_pairing(&mut self) -> Vec<PendingPairing> {
        let now = now_ms();
        self.sweep(now);
        self.challenges
            .values()
            .filter_map(|c| {
                if c.consumed || c.rejected {
                    return None;
                }
                c.pending_device_name.as_ref().map(|name| PendingPairing {
                    challenge_id: c.public.id.clone(),
                    device_name: name.clone(),
                    expires_at: c.public.expires_at,
                })
            })
            .collect()
    }

    pub fn approve_pairing(&mut self, challenge_id: &str) -> Result<PublicDevice, AuthError> {
        let now = now_ms();
        let Some(challenge) = self.challenges.get_mut(challenge_id) else {
            return Err(AuthError::new(404, "PAIRING_NOT_FOUND", "Permintaan pairing tidak ditemukan."));
        };
        if now > challenge.public.expires_at {
            self.challenges.remove(challenge_id);
            return Err(AuthError::new(410, "PAIRING_EXPIRED", "Kode QR pairing sudah kedaluwarsa."));
        }
        if challenge.consumed || challenge.rejected {
            return Err(AuthError::new(410, "PAIRING_USED", "Kode QR pairing sudah digunakan."));
        }
        let Some(device_name) = challenge.pending_device_name.clone() else {
            return Err(AuthError::new(400, "PAIRING_NOT_FOUND", "Belum ada perangkat yang meminta pairing."));
        };
        challenge.consumed = true;
        let token_hash = challenge.token_hash.clone();
        let expires_at = challenge.public.expires_at;
        let device_id = format!("dev-{}", random_hex(8));
        let device_token = random_hex(32);
        let stored = StoredDevice {
            id: device_id.clone(),
            name: device_name,
            paired_at: now,
            last_seen_at: now,
            connected: false,
            locked: false,
            failed_attempts: 0,
            revoked: false,
            revoked_at: None,
            device_token_hash: Some(sha256_hex(&device_token)),
            session_token_hash: None,
        };
        let public = PublicDevice::from(&stored);
        self.state.devices.push(stored);
        self.persist().map_err(|e| AuthError::new(500, "PERSIST_FAILED", e))?;
        self.claims.insert(
            challenge_id.to_string(),
            ApprovedClaim { device_id, device_token, token_hash, expires_at },
        );
        Ok(public)
    }

    pub fn reject_pairing(&mut self, challenge_id: &str) -> bool {
        if let Some(challenge) = self.challenges.get_mut(challenge_id) {
            challenge.rejected = true;
            challenge.pending_device_name = None;
            return true;
        }
        false
    }

    /// Returns Ok(Some((deviceId, deviceToken))) once upon approval, Ok(None) while pending.
    pub fn claim_pairing(&mut self, challenge_id: &str, pairing_token: &str) -> Result<Option<(String, String)>, AuthError> {
        let now = now_ms();
        let incoming_hash = sha256_hex(pairing_token);
        if let Some(claim) = self.claims.get(challenge_id) {
            if now > claim.expires_at {
                self.claims.remove(challenge_id);
                return Err(AuthError::new(410, "PAIRING_EXPIRED", "Kode QR pairing sudah kedaluwarsa."));
            }
            if !ct_eq(&claim.token_hash, &incoming_hash) {
                return Err(AuthError::new(403, "PAIRING_NOT_FOUND", "Token pairing tidak cocok."));
            }
            let claimed = self.claims.remove(challenge_id).expect("checked");
            return Ok(Some((claimed.device_id, claimed.device_token)));
        }
        if let Some(challenge) = self.challenges.get(challenge_id) {
            if now > challenge.public.expires_at {
                self.challenges.remove(challenge_id);
                return Err(AuthError::new(410, "PAIRING_EXPIRED", "Kode QR pairing sudah kedaluwarsa."));
            }
            if !ct_eq(&challenge.token_hash, &incoming_hash) {
                return Err(AuthError::new(403, "PAIRING_NOT_FOUND", "Token pairing tidak cocok."));
            }
            if challenge.rejected {
                return Err(AuthError::new(403, "PAIRING_REJECTED", "Permintaan pairing ditolak di Mac."));
            }
            if challenge.consumed {
                return Err(AuthError::new(410, "PAIRING_USED", "Pairing sudah diklaim."));
            }
            return Ok(None);
        }
        Err(AuthError::new(404, "PAIRING_NOT_FOUND", "Permintaan pairing tidak ditemukan."))
    }

    fn find_by_device_token_mut(&mut self, device_token: &str) -> Option<&mut StoredDevice> {
        if device_token.is_empty() {
            return None;
        }
        let hash = sha256_hex(device_token);
        self.state
            .devices
            .iter_mut()
            .find(|d| d.device_token_hash.as_deref().map(|h| ct_eq(h, &hash)).unwrap_or(false))
    }

    /// Authenticate 6-digit PIN; returns (deviceId, sessionToken, newlyLocked).
    pub fn authenticate_pin(&mut self, device_token: &str, pin: &str) -> Result<(String, String), (AuthError, Option<String>)> {
        let pin_salt = self.state.pin_salt.clone();
        let pin_hash = self.state.pin_hash.clone();
        let Some(device) = self.find_by_device_token_mut(device_token) else {
            return Err((AuthError::new(401, "UNPAIRED", "Perangkat belum dipasangkan."), None));
        };
        if device.revoked {
            return Err((AuthError::new(403, "DEVICE_REVOKED", "Akses perangkat telah dicabut."), None));
        }
        if device.locked {
            return Err((AuthError::new(423, "DEVICE_LOCKED", "Perangkat terkunci. Buka kunci dari Mac lokal."), None));
        }
        let (Some(salt), Some(expected)) = (pin_salt, pin_hash) else {
            return Err((AuthError::new(400, "PIN_NOT_SET", "PIN host belum diatur di Mac lokal."), None));
        };
        let now = now_ms();
        device.last_seen_at = now;
        if !verify_pin_hash(pin, &salt, &expected) {
            device.failed_attempts = device.failed_attempts.saturating_add(1);
            let remaining = MAX_PIN_ATTEMPTS.saturating_sub(device.failed_attempts);
            let dev_id = device.id.clone();
            if device.failed_attempts >= MAX_PIN_ATTEMPTS {
                device.locked = true;
                device.connected = false;
                device.session_token_hash = None;
                let _ = self.persist();
                return Err((
                    AuthError {
                        status: 423,
                        code: "DEVICE_LOCKED",
                        message: "PIN salah 3 kali. Perangkat ini terkunci sampai dibuka dari Mac lokal.".to_string(),
                        remaining_attempts: Some(0),
                    },
                    Some(dev_id),
                ));
            }
            let _ = self.persist();
            return Err((
                AuthError {
                    status: 401,
                    code: "INVALID_PIN",
                    message: format!("PIN salah. Sisa percobaan: {remaining}."),
                    remaining_attempts: Some(remaining),
                },
                None,
            ));
        }
        device.failed_attempts = 0;
        device.connected = true;
        let session_token = random_hex(32);
        device.session_token_hash = Some(sha256_hex(&session_token));
        let dev_id = device.id.clone();
        self.persist().map_err(|e| (AuthError::new(500, "PERSIST_FAILED", e), None))?;
        Ok((dev_id, session_token))
    }

    pub fn authenticate_session(&mut self, device_token: &str, session_token: &str) -> Result<String, AuthError> {
        if device_token.is_empty() {
            return Err(AuthError::new(401, "UNPAIRED", "Perangkat belum dipasangkan."));
        }
        let session_hash = sha256_hex(session_token);
        let Some(device) = self.find_by_device_token_mut(device_token) else {
            return Err(AuthError::new(401, "UNPAIRED", "Perangkat tidak dikenali."));
        };
        if device.revoked {
            return Err(AuthError::new(403, "DEVICE_REVOKED", "Akses perangkat telah dicabut."));
        }
        if device.locked {
            return Err(AuthError::new(423, "DEVICE_LOCKED", "Perangkat terkunci."));
        }
        let matches = device
            .session_token_hash
            .as_deref()
            .map(|h| !session_token.is_empty() && ct_eq(h, &session_hash))
            .unwrap_or(false);
        if !matches || !device.connected {
            return Err(AuthError::new(401, "SESSION_REQUIRED", "Masukkan PIN untuk melanjutkan."));
        }
        device.last_seen_at = now_ms();
        Ok(device.id.clone())
    }

    pub fn is_device_active(&self, device_id: &str) -> bool {
        self.state
            .devices
            .iter()
            .any(|d| d.id == device_id && !d.revoked && !d.locked && d.connected && d.session_token_hash.is_some())
    }

    pub fn list_devices(&self) -> Vec<PublicDevice> {
        self.state.devices.iter().map(PublicDevice::from).collect()
    }

    pub fn active_device_count(&self) -> usize {
        self.state.devices.iter().filter(|d| !d.revoked && !d.locked && d.connected).count()
    }

    pub fn disconnect_device(&mut self, device_id: &str) -> Result<bool, String> {
        let Some(d) = self.state.devices.iter_mut().find(|d| d.id == device_id) else {
            return Ok(false);
        };
        d.connected = false;
        d.session_token_hash = None;
        self.persist()?;
        Ok(true)
    }

    pub fn disconnect_all(&mut self) -> Result<Vec<String>, String> {
        let mut ids = Vec::new();
        for d in &mut self.state.devices {
            if d.connected || d.session_token_hash.is_some() {
                d.connected = false;
                d.session_token_hash = None;
                ids.push(d.id.clone());
            }
        }
        self.persist()?;
        Ok(ids)
    }

    pub fn revoke_device(&mut self, device_id: &str) -> Result<bool, String> {
        let Some(d) = self.state.devices.iter_mut().find(|d| d.id == device_id) else {
            return Ok(false);
        };
        d.revoked = true;
        d.revoked_at = Some(now_ms());
        d.connected = false;
        d.session_token_hash = None;
        d.device_token_hash = None;
        self.persist()?;
        Ok(true)
    }

    /// Drop the device record entirely; its token stops matching, so it must pair again.
    pub fn remove_device(&mut self, device_id: &str) -> Result<bool, String> {
        let before = self.state.devices.len();
        self.state.devices.retain(|d| d.id != device_id);
        if self.state.devices.len() == before {
            return Ok(false);
        }
        self.persist()?;
        Ok(true)
    }

    pub fn unlock_device(&mut self, device_id: &str) -> Result<bool, String> {
        let Some(d) = self.state.devices.iter_mut().find(|d| d.id == device_id) else {
            return Ok(false);
        };
        d.locked = false;
        d.failed_attempts = 0;
        self.persist()?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("stasiunai-remote-test-{}", random_hex(6)));
        let _ = std::fs::create_dir_all(&dir);
        dir.join(name)
    }

    #[test]
    fn pbkdf2_matches_known_salt_and_pin() {
        let salt = "0102030405060708090a0b0c0d0e0f10";
        let h1 = hash_pin("123456", salt).unwrap();
        let h2 = hash_pin("123456", salt).unwrap();
        assert_eq!(h1.len(), 64);
        assert_eq!(h1, h2);
        assert!(verify_pin_hash("123456", salt, &h1));
        assert!(!verify_pin_hash("654321", salt, &h1));
    }

    #[test]
    fn pairing_lifecycle_and_persistent_three_strike_lockout() {
        let path = temp_path("pairing.json");
        let mut store = RemotePairingStore::load(path.clone());
        store.set_pin("246810").unwrap();
        let challenge = store.create_challenge("host-1", "Mac Mini", "https://mac.ts.net");
        assert!(challenge.pairing_url.starts_with("https://mac.ts.net/#pair="));
        let pair_frag = challenge.pairing_url.split("#pair=").nth(1).unwrap();
        let token = pair_frag.split('.').nth(1).unwrap();

        let pending = store.request_pairing(token, "iPhone").unwrap();
        assert_eq!(pending.device_name, "iPhone");
        assert_eq!(store.claim_pairing(&challenge.id, token).unwrap(), None);

        let dev = store.approve_pairing(&challenge.id).unwrap();
        let (device_id, device_token) = store.claim_pairing(&challenge.id, token).unwrap().unwrap();
        assert_eq!(device_id, dev.id);
        // Single-use claim: second attempt must fail.
        assert!(store.claim_pairing(&challenge.id, token).is_err());

        // 3 wrong PINs lock ONLY this device and persist across reload.
        assert_eq!(store.authenticate_pin(&device_token, "000000").unwrap_err().0.status, 401);
        assert_eq!(store.authenticate_pin(&device_token, "000000").unwrap_err().0.status, 401);
        let (lock_err, killed) = store.authenticate_pin(&device_token, "000000").unwrap_err();
        assert_eq!(lock_err.status, 423);
        assert_eq!(killed.as_deref(), Some(device_id.as_str()));

        let mut reloaded = RemotePairingStore::load(path.clone());
        let (still_locked, _) = reloaded.authenticate_pin(&device_token, "246810").unwrap_err();
        assert_eq!(still_locked.status, 423);

        assert!(reloaded.unlock_device(&device_id).unwrap());
        let (_id, session_token) = reloaded.authenticate_pin(&device_token, "246810").unwrap();
        assert_eq!(reloaded.authenticate_session(&device_token, &session_token).unwrap(), device_id);

        assert!(reloaded.revoke_device(&device_id).unwrap());
        assert_eq!(reloaded.authenticate_session(&device_token, &session_token).unwrap_err().status, 401);

        // Removing drops the record for good, also after a reload.
        assert_eq!(reloaded.list_devices().len(), 1);
        assert!(reloaded.remove_device(&device_id).unwrap());
        assert!(!reloaded.remove_device(&device_id).unwrap());
        assert!(RemotePairingStore::load(path.clone()).list_devices().is_empty());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
