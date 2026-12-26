fn main() {
    let commands = &[
        "proc_spawn",
        "proc_write",
        "proc_end",
        "proc_kill",
        "pty_spawn",
        "pty_write",
        "pty_resize",
        "pty_kill",
        "fs_read_text",
        "fs_write_text",
        "fs_append_text",
        "fs_list",
        "fs_exists",
        "fs_mkdirp",
        "fs_rename",
        "fs_trash",
        "fs_home",
        "app_notify",
        "app_set_badge",
        "app_open_path",
        "preview_put",
        "preview_remove",
        "app_lock_data",
        "app_set_quit_guard",
        "relay_listen",
        "relay_send",
    ];
    tauri_build::try_build(tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(commands)))
        .expect("build native command permissions");
}
