fn main() {
    // Listing the commands makes Tauri deny them unless a capability allows them.
    let commands = &[
        "proc_spawn", "proc_write", "proc_end", "proc_kill", "proc_alive",
        "pty_spawn", "pty_write", "pty_resize", "pty_kill",
        "fs_read_text", "fs_write_text", "fs_append_text", "fs_list", "fs_exists", "fs_mkdirp",
        "fs_trash", "fs_rename", "fs_home",
        "preview_put", "gate_info", "gate_mark", "gate_canary", "gate_canary_log", "gate_report", "gate_snapshot", "gate_exit",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(commands)),
    )
    .expect("tauri build");
}
