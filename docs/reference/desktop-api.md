# API app desktop artifact (runtime contract 0.2.110) — ringkasan untuk StasiunAI

Sumber: `describe_capabilities desktop` (Claude artifacts). Ringkasan ini memuat yang dipakai StasiunAI; bila ragu, tanyakan ke Claude untuk dicek ulang ke sumber.

## Mengaktifkan
- Capability artifact: `{desktop: {}}` (dideklarasikan Claude saat terbit).
- Di `<head>` index.html:
  `<script type="application/json" id="claude-artifacts-manifest">{"permissions": ["full-access", "notifications"]}</script>`
- `const desktop = await claude.use("desktop")`. `window.claude` hanya punya `use`. Promise bisa lama (sampai 60+ dtk) dan resolve **setelah** skrip pertama selesai — render UI dulu.
- Cek modul, bukan objek: `if (!desktop?.fs)` → bukan di app terpasang. Lalu `await desktop?.install.state()`:
  `"available"` → tombol "Pasang sebagai app" (`install.request()` dari klik); `"installed"` → tombol "Buka app" (`install.open?.()` dari klik); selain itu → satu kalimat: app ini hanya berjalan sebagai app desktop, pasang dari Claude desktop app.

## Izin
- `desktop.permissions.state(name)` / `.request([names])` / `.manage()` (dari klik). Nilai: `granted`, `prompt`, `denied`, `unavailable`.
- Panggilan pertama yang butuh izin harus dari aksi pengguna (klik), **tidak** saat load. Saat `denied`, tampilkan tombol yang memanggil `permissions.manage()`.
- Allow berlaku sampai versi baru artifact terbit → panggilan berikutnya bertanya lagi. Rancang UI agar ini wajar ("Izinkan StasiunAI menjalankan agen").

## Proses (butuh full-access)
```js
const p = desktop.childProcess.spawn(cmd, args, { cwd, env, shell: false }); // langsung kembali
p.stdout.on('data', chunk => ...); p.stderr.on('data', ...);  // chunk = string
p.on('exit', (code, signal) => ...); p.on('error', err => ...);
await p.stdin.write(s); await p.stdin.end(); await p.kill('SIGINT'|'SIGTERM'|'SIGKILL'|'SIGHUP');
const r = await desktop.childProcess.exec(command, { cwd, env, timeout, input }); // {stdout, stderr, code, signal, truncated}
```
- Chunk stdout tidak sejajar baris — adapter wajib menyangga dan memecah per `\n`.
- Maksimal **32 slot** bersama (proses, terminal, shortcut, menu, tray). Lebih → `EAGAIN`.
- Proses **mati** saat jendela ditutup atau halaman reload.
- Perintah yang dipilih halaman sendiri dan bisa menghapus/menimpa data pengguna harus ditampilkan dulu dan menunggu satu klik konfirmasi di halaman (`confirm()` tidak berfungsi).

## Terminal
`desktop.pty.spawn(file?, args?, {cols, rows, cwd, env})` → `onData`, `onExit`, `onError`, `write`, `resize`, `kill`. Shell login pengguna bila `file` kosong.

## File (butuh full-access)
`desktop.fs`: `readFile(path, 'utf8'|'base64')`, `writeFile`, `appendFile`, `readdir` (entri dengan flag boolean), `stat`, `lstat`, `exists`, `mkdir({recursive})`, `rm`, `rmdir`, `rename`, `copyFile`, `realpath`. Path boleh diawali `~/`. Untuk menghapus file milik pengguna pakai `desktop.shell.trashItem(path)`.
`desktop.shell`: `openPath`, `showItemInFolder`, `trashItem`.
`desktop.os`: `platform()`, `arch()`; `info()`/`homedir()` dsb. butuh full-access.

## Jendela dan app
- `desktop.window.setOptions({ titleBarStyle: 'hiddenInset', dragHeight: 36, vibrancy: 'under-window', width: 1200, height: 780, minWidth: 900, minHeight: 600 })` — **sekali** saat load, opsi selalu sama (opsi berbeda = reload terus-menerus). CSS: `app-region: drag` di area judul, `no-drag` di kontrol.
- Ikon: gambar di canvas 256px → `desktop.app.dock.setIcon(canvas.toDataURL('image/png'))` saat load. Badge: `app.dock.setBadge('2')` (mis. jumlah agen berjalan).
- Menu: `desktop.Menu.setApplicationMenu([...])` — sertakan `{role: 'editMenu'}` agar Cmd+C/V/X jalan. Menu konteks: `Menu.popup(template)` dari event `contextmenu`.
- Notifikasi (izin `notifications`): `desktop.notification.show({ body })` — mis. "Codex selesai: Fix webhook WA".
- Nama app = `<title>` (maks 50 karakter).

## Kode error
Pesan error diawali kode: `ENOENT`, `EINVAL`, `EPERM` (ditolak/belum dideklarasikan/belum diketahui), `EAGAIN` (slot penuh), `ENOSYS` (dimatikan), `ENOTSUP` (jendela tersembunyi), `EBUSY`, `ECANCELED`, `ESRCH` (proses sudah keluar). Tangkap dan jelaskan ke pengguna apa yang tidak bisa dilakukan; jangan gagal total.

## Lain-lain dari web
Clipboard: `navigator.clipboard.writeText()` setelah klik (readText ditolak). Link http(s) biasa dibuka di browser.
