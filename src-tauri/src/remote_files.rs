// Ephemeral binary transfers. A direction and device are part of every lookup.
use axum::body::Bytes;
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const MAX_FILE_BYTES: usize = 10 * 1024 * 1024;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_FILES: usize = 128;
const TTL: Duration = Duration::from_secs(300);

pub fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Clone, Copy, PartialEq)]
pub enum Direction { Upload, Download }

struct Entry {
    bytes: Bytes,
    expires: Instant,
}

#[derive(Default)]
pub struct RemoteFiles(HashMap<(String, String, bool), Entry>);

impl RemoteFiles {
    fn key(device: &str, id: &str, direction: Direction) -> (String, String, bool) {
        (device.to_owned(), id.to_owned(), direction == Direction::Upload)
    }

    pub fn sweep(&mut self, now: Instant) {
        self.0.retain(|_, entry| entry.expires > now);
    }

    pub fn put(&mut self, device: &str, id: &str, direction: Direction, bytes: Bytes, now: Instant) -> bool {
        self.sweep(now);
        let key = Self::key(device, id, direction);
        if !valid_id(id) || bytes.len() > MAX_FILE_BYTES || self.0.contains_key(&key)
            || self.0.len() >= MAX_FILES
            || self.0.values().map(|entry| entry.bytes.len()).sum::<usize>() + bytes.len() > MAX_BYTES
        {
            return false;
        }
        self.0.insert(key, Entry { bytes, expires: now + TTL });
        true
    }

    pub fn take(&mut self, device: &str, id: &str, direction: Direction, now: Instant) -> Option<Bytes> {
        self.sweep(now);
        self.0.remove(&Self::key(device, id, direction)).map(|entry| entry.bytes)
    }

    pub fn remove_devices(&mut self, devices: &[String]) {
        self.0.retain(|(device, _, _), _| !devices.contains(device));
    }

    pub fn clear(&mut self) { self.0.clear(); }
}
