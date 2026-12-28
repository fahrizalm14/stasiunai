//! Native macOS Remote host helpers: keep-alive-on-close policy, executable path, and optional LaunchAgent management.
use crate::{Fail, Host};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::Ordering;
use tauri::State;

pub fn is_background_host_args<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|arg| arg.as_ref() == "--background-host")
}

fn valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 128
        && label.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn launch_agent_path(home: &std::path::Path, label: &str) -> Result<PathBuf, Fail> {
    if !valid_label(label) {
        return Err(Fail::new("EINVAL", "Label LaunchAgent tidak valid."));
    }
    Ok(home.join("Library").join("LaunchAgents").join(format!("{label}.plist")))
}

#[tauri::command(async)]
pub fn remote_get_executable_path() -> Result<String, Fail> {
    let exe = std::env::current_exe().map_err(|e| Fail::new("EIO", &format!("Gagal membaca path binary: {e}")))?;
    let raw = exe.to_string_lossy().to_string();
    if !raw.starts_with('/') {
        return Err(Fail::new("EINVAL", "Path binary aplikasi harus absolut."));
    }
    Ok(raw)
}

#[tauri::command(async)]
pub fn remote_set_keep_alive(gate: State<'_, Host>, keep_alive: bool) {
    gate.keep_alive_on_close.store(keep_alive, Ordering::Relaxed);
}

#[tauri::command(async)]
pub fn remote_get_launch_agent_status(gate: State<'_, Host>, label: String) -> Result<bool, Fail> {
    let path = launch_agent_path(&gate.home, &label)?;
    Ok(path.is_file())
}

#[tauri::command(async)]
pub fn remote_set_launch_agent(
    gate: State<'_, Host>,
    enabled: bool,
    label: String,
    plist_xml: Option<String>,
) -> Result<bool, Fail> {
    let path = launch_agent_path(&gate.home, &label)?;
    if enabled {
        let Some(xml) = plist_xml.filter(|s| !s.trim().is_empty()) else {
            return Err(Fail::new("EINVAL", "Isi plist LaunchAgent wajib tersedia."));
        };
        if !xml.starts_with("<?xml") || !xml.contains("<plist") {
            return Err(Fail::new("EINVAL", "Format plist LaunchAgent tidak valid."));
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, xml)?;
        #[cfg(target_os = "macos")]
        if !gate.mock_home {
            let domain = format!("gui/{}", unsafe { libc::geteuid() });
            // Ignore bootout failure when the agent was not previously loaded.
            let _ = Command::new("/bin/launchctl")
                .args(["bootout", &domain])
                .arg(&path)
                .output();
            let output = Command::new("/bin/launchctl")
                .args(["bootstrap", &domain])
                .arg(&path)
                .output()
                .map_err(|e| Fail::new("LAUNCHCTL", &format!("Gagal menjalankan launchctl: {e}")))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let detail = if stderr.is_empty() {
                    format!("kode keluar {}", output.status.code().unwrap_or(-1))
                } else {
                    stderr.chars().take(200).collect()
                };
                return Err(Fail::new("LAUNCHCTL", &format!("Gagal mendaftarkan LaunchAgent: {detail}")));
            }
        }
        Ok(true)
    } else {
        #[cfg(target_os = "macos")]
        if !gate.mock_home && path.exists() {
            let domain = format!("gui/{}", unsafe { libc::geteuid() });
            let output = Command::new("/bin/launchctl")
                .args(["bootout", &domain])
                .arg(&path)
                .output()
                .map_err(|e| Fail::new("LAUNCHCTL", &format!("Gagal menjalankan launchctl: {e}")))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).to_lowercase();
                // Allow missing/unloaded service errors during removal.
                if !stderr.contains("could not find service") && !stderr.contains("no such process") {
                    let detail = stderr.trim().chars().take(200).collect::<String>();
                    return Err(Fail::new("LAUNCHCTL", &format!("Gagal menghentikan LaunchAgent: {detail}")));
                }
            }
        }
        if path.exists() {
            std::fs::remove_file(&path)?;
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_launch_agent_labels() {
        let home = std::env::temp_dir();
        assert!(launch_agent_path(&home, "../escape").is_err());
        assert!(launch_agent_path(&home, "id stasiunai").is_err());
        assert!(launch_agent_path(&home, "id.stasiunai.host").is_ok());
    }

    #[test]
    fn detects_background_host_cli_flag() {
        assert!(!is_background_host_args(["stasiunai"]));
        assert!(is_background_host_args(["stasiunai", "--background-host"]));
    }
}
