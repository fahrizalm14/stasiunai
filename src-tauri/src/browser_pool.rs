//! Pure LRU tracking for live per-chat WKWebViews so the host stays within a fixed memory cap.

use std::collections::HashMap;

pub const MAX_LIVE_VIEWS: usize = 6;

pub struct LruPool<V> {
    cap: usize,
    tick: u64,
    entries: HashMap<String, (u64, V)>,
}

impl<V> LruPool<V> {
    pub fn new(cap: usize) -> Self {
        Self { cap: cap.max(1), tick: 0, entries: HashMap::new() }
    }

    pub fn get(&self, id: &str) -> Option<&V> {
        self.entries.get(id).map(|(_, value)| value)
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut V> {
        self.entries.get_mut(id).map(|(_, value)| value)
    }

    pub fn touch(&mut self, id: &str) {
        if let Some((used, _)) = self.entries.get_mut(id) {
            self.tick += 1;
            *used = self.tick;
        }
    }

    pub fn values_mut(&mut self) -> impl Iterator<Item = &mut V> {
        self.entries.values_mut().map(|(_, value)| value)
    }

    pub fn insert(&mut self, id: String, value: V, is_protected: impl Fn(&str) -> bool) -> Vec<(String, V)> {
        self.tick += 1;
        self.entries.insert(id.clone(), (self.tick, value));
        let mut evicted = Vec::new();
        while self.entries.len() > self.cap {
            let victim = self.entries.iter()
                .filter(|(key, _)| key.as_str() != id && !is_protected(key.as_str()))
                .min_by_key(|(_, (used, _))| *used)
                .map(|(key, _)| key.clone());
            let Some(victim) = victim else { break };
            if let Some((_, removed)) = self.entries.remove(&victim) {
                evicted.push((victim, removed));
            }
        }
        evicted
    }

    pub fn remove(&mut self, id: &str) -> Option<V> {
        self.entries.remove(id).map(|(_, value)| value)
    }

    pub fn drain_all(&mut self) -> Vec<(String, V)> {
        self.entries.drain().map(|(id, (_, value))| (id, value)).collect()
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evicts_least_recently_used_entry_over_cap() {
        let mut pool = LruPool::new(3);
        assert!(pool.insert("a".into(), 1, |_| false).is_empty());
        assert!(pool.insert("b".into(), 2, |_| false).is_empty());
        assert!(pool.insert("c".into(), 3, |_| false).is_empty());
        pool.touch("a");
        let evicted = pool.insert("d".into(), 4, |_| false);
        assert_eq!(evicted, vec![("b".into(), 2)]);
        assert_eq!(pool.len(), 3);
        assert!(pool.get("a").is_some());
        assert!(pool.get("b").is_none());
        assert!(pool.get("c").is_some());
        assert!(pool.get("d").is_some());
    }

    #[test]
    fn never_evicts_protected_or_newly_inserted_entry() {
        let mut pool = LruPool::new(2);
        pool.insert("active".into(), 1, |id| id == "active");
        pool.insert("old".into(), 2, |id| id == "active");
        let evicted = pool.insert("new".into(), 3, |id| id == "active");
        assert_eq!(evicted, vec![("old".into(), 2)]);
        assert!(pool.get("active").is_some());
        assert!(pool.get("new").is_some());
    }

    #[test]
    fn protects_all_agent_tabs_and_stops_when_all_remaining_are_protected() {
        let mut pool = LruPool::new(2);
        pool.insert("agent-1".into(), 1, |id| id.starts_with("agent-"));
        pool.insert("user".into(), 2, |id| id.starts_with("agent-"));
        pool.insert("agent-2".into(), 3, |id| id.starts_with("agent-"));
        assert!(pool.get("user").is_none());
        assert!(pool.get("agent-1").is_some());
        assert!(pool.get("agent-2").is_some());
        // Adding another protected tab keeps all protected tabs instead of evicting them.
        let evicted = pool.insert("agent-3".into(), 4, |id| id.starts_with("agent-"));
        assert!(evicted.is_empty());
        assert_eq!(pool.len(), 3);
    }
}
