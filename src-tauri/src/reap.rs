//! Stop every process this app started, including commands that agents put in their own process group.
use std::collections::HashMap;
use std::time::{Duration, Instant};

const GRACE: Duration = Duration::from_millis(1500);

/// A process, told apart from a later one with the same ID by its start time.
type Identity = (i32, u64, u64);

fn info(pid: i32) -> Option<libc::proc_bsdinfo> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&info) as i32;
    let read = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
    (read == size).then_some(info)
}

fn identity(info: &libc::proc_bsdinfo) -> Identity {
    (info.pbi_pid as i32, info.pbi_start_tvsec, info.pbi_start_tvusec)
}

fn alive(process: &Identity) -> bool {
    info(process.0).is_some_and(|info| identity(&info) == *process)
}

/// All descendants of `root`, plus members of `groups` whose parent already exited.
fn descendants(root: i32, groups: &[i32]) -> Vec<Identity> {
    let mut pids = vec![0i32; 16 * 1024];
    let size = (pids.len() * std::mem::size_of::<i32>()) as i32;
    let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
    pids.truncate(count.max(0) as usize);

    let mut children: HashMap<i32, Vec<Identity>> = HashMap::new();
    let mut queue = vec![root];
    let mut found = Vec::new();
    for info in pids.into_iter().filter(|pid| *pid > 1).filter_map(info) {
        let process = identity(&info);
        children.entry(info.pbi_ppid as i32).or_default().push(process);
        if groups.contains(&(info.pbi_pgid as i32)) && process.0 != root {
            found.push(process);
            queue.push(process.0);
        }
    }
    while let Some(parent) = queue.pop() {
        for child in children.remove(&parent).unwrap_or_default() {
            queue.push(child.0);
            found.push(child);
        }
    }
    found
}

fn signal(processes: &[Identity], number: i32) {
    for process in processes.iter().filter(|process| alive(process)) {
        unsafe { libc::kill(process.0, number) };
    }
}

pub fn stop_descendants(root: i32, groups: &[i32]) {
    // Listed before the first signal: a command whose agent exits loses its link to this app.
    let mut processes = descendants(root, groups);
    signal(&processes, libc::SIGTERM);
    let deadline = Instant::now() + GRACE;
    while Instant::now() < deadline && processes.iter().any(alive) {
        std::thread::sleep(Duration::from_millis(20));
    }
    processes.extend(descendants(root, groups));
    signal(&processes, libc::SIGKILL);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    #[test]
    fn stops_commands_in_other_groups_and_processes_that_ignore_sigterm() {
        // The leader starts a child in its own group (as Codex does) that ignores SIGTERM.
        let mut leader = Command::new("/usr/bin/perl")
            .args(["-e", "if (!fork) { setpgrp; $SIG{TERM} = 'IGNORE'; $| = 1; print \"$$\\n\"; sleep 60 while 1 } wait"])
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(leader.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let child: i32 = line.trim().parse().unwrap();
        let root = leader.id() as i32;
        let child_identity = identity(&info(child).unwrap());
        assert_ne!(info(child).unwrap().pbi_pgid as i32, root);

        let reaper = std::thread::spawn(move || leader.wait());
        stop_descendants(root, &[root]);
        for _ in 0..100 {
            if !alive(&child_identity) { break; }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!alive(&child_identity));
        reaper.join().unwrap().unwrap();
    }
}
