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

## Sesi bertahan (bridge) dan Background Task
Host bridge (`dev/bridge.ts`) dan aplikasi Tauri menyediakan `platform.sessions`, yang menyimpan giliran setelah UI hilang. Keduanya memakai `src/platform/session-host.ts`. Host desktop tidak punya `platform.sessions`: prosesnya mati bersama jendela (lihat di atas), jadi tidak ada adopsi.

| Kondisi | Pemilik proses | Penyimpan hasil | Penerima Stop |
|---|---|---|---|
| Ganti chat | Host (desktop: slot proses jendela; bridge: sesi bridge). Giliran terus berjalan | Pesan assistant di memori UI dan SQLite lewat `recordEvent`; UI tidak membuang giliran chat lain | `turns.stop(conv)` milik chat itu; chat lain tidak tersentuh |
| Jendela disembunyikan, host hidup | Sama seperti di atas. Panggilan host dari jendela tersembunyi dapat gagal dengan `ENOTSUP` | Sama; belum diverifikasi di aplikasi terpasang | Sama; belum diverifikasi saat tersembunyi |
| Tutup atau reload | Desktop: tidak ada, proses mati. Bridge: sesi bridge tetap hidup per ID giliran (ID baris antrean) | Bridge menyangga keluaran (4 MiB, 10 menit setelah selesai, hanya di memori). SQLite menyimpan pesan `streaming` dan baris antrean `running` | UI baru yang mengadopsi giliran, atau `session.kill` per ID |

Aturan adopsi:
- `restore()` mengadopsi baris `running` yang masih dimiliki host; sisanya menjadi `interrupted`. Tidak pernah spawn ulang.
- Replay mulai dari seq 0 dengan konteks Claude (`sessionId`, `planTasks` giliran sebelumnya) dipulihkan agar rencana tetap benar.
- Giliran tanpa baris antrean tidak punya ID persisten dan tidak diadopsi.
- Dua pengikut pada satu sesi menerima tiap potongan dan satu event akhir. Notifikasi akhir dikirim per jendela UI, bukan per host; dua jendela terbuka pada bridge yang sama menotifikasi masing-masing.
- Bridge yang restart kehilangan semua sesi (`missing`); baris `running` ditandai `interrupted`.

## Siklus hidup aplikasi Tauri
- **Pemilik giliran:** halaman tersembunyi `session-host.html` memiliki proses agen dan state protokol interaktif Codex serta Antigravity. UI berbicara dengannya lewat relay native (`src-tauri/src/relay.rs`), jadi memuat ulang UI tidak menghentikan giliran. Proses lain dan terminal milik UI dihentikan saat UI dimuat ulang.
- **Tutup jendela:** jendela disembunyikan dan giliran tetap berjalan. Klik ikon Dock atau membuka aplikasi lagi menampilkannya.
- **Keluar:** Cmd+Q, menu Dock, dan logout melewati `applicationShouldTerminate`. Dialog muncul bila ada agen, tugas latar belakang, antrean, atau file yang belum disimpan. Setelah itu semua proses turunan menerima `SIGTERM`, lalu `SIGKILL` setelah 1,5 detik. Proses yang sudah terlepas dari induknya sebelum aplikasi keluar tidak terlacak.
- **Satu instance:** `~/.stasiunai/app-instance.lock` dikunci selama aplikasi berjalan. Salinan kedua menampilkan jendela yang pertama, lalu keluar.
- **Kunci data:** aplikasi Tauri dan artifact menahan transaksi pada `~/.stasiunai/app-lock.db`. Aplikasi kedua menampilkan pesan dan tidak membuka database. Artifact yang terbit sebelum perubahan ini dan bridge tidak ikut mengunci.
- **Cadangan:** sebelum pembukaan pertama, Tauri menyalin database ke `~/.stasiunai/stasiunai.before-tauri.db`. Database tidak dibuka bila salinan gagal.
- **Preferensi:** tema, bahasa, lebar panel, dan folder terbaru ada di `localStorage`, jadi kembali ke nilai awal satu kali saat pindah dari artifact.

`bun dev/tauri-contract.ts` menguji semua butir di atas kecuali cadangan dan preferensi, dengan home sementara.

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
