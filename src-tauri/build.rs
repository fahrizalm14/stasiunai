fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/notifications.m");
        cc::Build::new()
            .file("src/notifications.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("notifications");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
    }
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
        "notification_listen",
        "app_set_badge",
        "app_open_path",
        "preview_put",
        "preview_remove",
        "app_lock_data",
        "app_set_quit_guard",
        "relay_listen",
        "relay_send",
        "browser_navigate",
        "browser_place",
        "browser_close",
        "browser_state",
    ];
    tauri_build::try_build(tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(commands)))
        .expect("build native command permissions");
}
