# StasiunAI — Spesifikasi

Status implementasi dan verifikasi rilis dicatat di [STAGES.md](STAGES.md).

## 1. Tujuan

StasiunAI adalah aplikasi chat macOS yang menjalankan tiga CLI lokal memakai akun masing-masing. Percakapan dapat berpindah agen saat kuota habis, dengan instruksi aplikasi, memori, dan ringkasan handoff yang dibagikan melalui chat.

| Agen | Lokasi bawaan |
|---|---|
| Claude Code (`claude`) | `~/.local/bin/claude` |
| Codex (`codex`) | `~/.bun/bin/bun` menjalankan `~/.bun/install/global/node_modules/@openai/codex/bin/codex.js` |
| Antigravity (`agy`) | `~/.local/bin/agy` |

Jaringan dan autentikasi model dikelola oleh CLI. Pengaturan menyediakan pengelolaan izin, MCP, skill, dan plugin dengan dukungan operasi yang berbeda per agen.

## 2. Bentuk aplikasi

- StasiunAI dipasang dari artifact Claude dengan capability `desktop` dan manifest izin `["full-access", "notifications"]`. Di luar jendela aplikasi, artifact menampilkan opsi pasang atau buka.
- Pengembangan lokal memakai ES modules TypeScript strict (`src/` di luar `src/vendor`, `dev/`, `scripts/`, dan `tests/`), diperiksa dengan `bun run typecheck`. Bun membundel UI dan aset lokal ke `dist/`. `bun run dev` membuat build sebelum menjalankan bridge. Migrasi TypeScript selesai dan proyek sedang melanjutkan migrasi ke app Tauri macOS; urutannya ada di [tahap pembangunan](STAGES.md#migrasi-typescript-dan-tauri). Bridge mendengar di `127.0.0.1` dan URL awal memiliki token acak. Mode demo memakai aliran tiruan. Detail izin dan batas runtime ada di [kontrak desktop](reference/desktop-api.md) dan [aturan artefak](reference/artifact-rules.md).

## 3. Arsitektur

```text
src/ui/                 Chat, panel kanan, pengaturan, dan state percakapan
src/core/agents/        Adapter JSONL dan JSON-RPC untuk Claude Code, Codex, dan Antigravity
src/core/store/         SQLite, pencarian FTS5, sesi, dan versi Artefak
src/core/memory/        Memori, ekstraksi, konteks sesi, dan instruksi bawaan
src/platform/           Desktop, bridge, Node, Tauri, dan platform tiruan
src-tauri/              Host native aplikasi macOS
```

UI membaca state percakapan melalui store dan memperbarui komponen yang terkait pada frame berikutnya. Aliran penyimpanan berjalan bersama pembaruan UI. Hanya `src/platform/desktop.ts` yang mengakses `claude.use("desktop")`. Bridge menyambungkan browser ke platform Node lewat WebSocket lokal bertoken.

## 4. Mesin agen

Tiap adapter menyediakan `run(platform, options)` yang mengalirkan `AgentEvent` dan `listModels()` yang menyediakan katalog. Event internal meliputi `session`, `text`, `step`, `usage`, `limit`, `info`, `error`, dan `done`. Langkah punya jenis `tool`, `command`, `file`, `plan`, atau `thinking`, dengan status `running`, `done`, atau `error`.

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Mode keluaran | JSONL dua arah (`stream-json`) | `exec --json` atau JSON-RPC `app-server --stdio` untuk Tanya dan Auto | JSON-RPC `agy acp` |
| ID sesi | `system/init.session_id` | `thread.started.thread_id` atau ID thread App Server | `sessionId` dari ACP atau `init.conversation_id` dari stream JSONL |
| Melanjutkan | `--resume` | `exec resume` atau `thread/resume` | `session/load` atau `--conversation` |
| Kuota | Event kuota | Data kuota dari sesi lokal | `agy usage` |

Rincian dan sampel ada di [protokol CLI](reference/cli-protocols.md). Proses dijalankan memakai path absolut dan array argumen, dengan shell dimatikan. Stop memakai `SIGINT`, lalu `SIGKILL` jika proses masih berjalan setelah lima detik. Pada App Server, adapter mengirim `turn/interrupt` lalu `SIGTERM` sebagai pengganti `SIGINT`. Proses App Server tetap hidup setelah jawaban selama tugas latar belakang berjalan, dan ditutup saat pesan baru dikirim ke sesi yang sama. StasiunAI membatasi delapan agen aktif. Desktop punya 32 slot bersama dan menghentikan proses saat jendela ditutup atau dimuat ulang. Bridge dan aplikasi Tauri dapat mengadopsi kembali giliran tertentu selama host masih hidup, sesuai [kontrak desktop dan bridge](reference/desktop-api.md#sesi-bertahan-bridge-dan-background-task). Di aplikasi Tauri, menutup jendela hanya menyembunyikannya, dan keluar meminta konfirmasi bila ada pekerjaan aktif, sesuai [siklus hidup aplikasi Tauri](reference/desktop-api.md#siklus-hidup-aplikasi-tauri).

| Preset | Claude Code | Codex | Antigravity lokal |
|---|---|---|---|
| Plan | Mode `default` dengan `--restricted` dan daftar alat baca | `exec` dengan sandbox `read-only` | ACP dengan `--sandbox`. Kebijakan izin Plan diterapkan saat permintaan ACP masuk. |
| Tanya | Mode `default` dengan `--permission-prompt-tool stdio` | `app-server --stdio` dengan kebijakan `on-request` dan sandbox folder kerja | ACP dengan `--sandbox` dan persetujuan satu aksi |
| Auto | Mode `bypassPermissions`, atau sandbox OS dengan persetujuan otomatis dalam folder kerja pada worktree dan chat tanpa proyek | `app-server --stdio` dengan kebijakan `granular` dan `danger-full-access`, atau `workspace-write` berjaringan pada worktree dan chat tanpa proyek | ACP dengan `--dangerously-skip-permissions` pada proyek biasa, atau `--sandbox` dengan persetujuan otomatis dalam folder kerja pada worktree dan chat tanpa proyek |

Pada giliran chat lokal yang mendukung Tanya, kartu **Izinkan** dan **Tolak** merespons permintaan CLI untuk satu tindakan. Claude memakai `can_use_tool`, Codex memakai permintaan persetujuan App Server untuk perintah atau perubahan file, dan Antigravity memakai `session/request_permission`. Jalur `codex exec` tetap memakai `approval_policy="never"`. Daftar perintah pada jalur JSONL Antigravity ada di [adapter](../src/core/agents/agy.ts).

Pilihan **Dari pengaturan** menghapus override izin chat. Override tersimpan di `conversations.permission` dan nilai lama `full` dipetakan ke Auto. Saat izin memblokir giliran, kartu pemulihan yang tersedia dapat mengirim ulang prompt dan lampiran dengan izin baru **Untuk giliran ini** atau menyimpan pilihan **Untuk chat ini**. Plan dan Tanya dapat meminta akses jaringan, serta Plan dapat meminta akses MCP lewat kartu sesuai kemampuan adapter dan konteks chat; Auto mengaktifkan akses jaringan secara bawaan.

## 5. Model dan tugas internal

Claude menggunakan alias model, Codex membaca katalog lokal, dan Antigravity memakai `agy models`. Pemilih reasoning memakai level yang didukung model. Default diwariskan dari pengaturan global ke proyek, lalu bisa dipilih per chat. Ringkasan handoff dan ekstraksi memori memakai model internal yang tercatat dalam pengaturan penyimpanan, dengan default Codex `gpt-reserve` pada effort `low`.

## 6. Percakapan dan sesi

Satu percakapan menyimpan satu atau lebih sesi CLI. Balasan pada agen yang sama melanjutkan sesi tersebut. Pergantian agen menyertakan ringkasan tujuan, keputusan, pekerjaan yang sudah dilakukan, dan sisanya. Kembali ke agen sebelumnya melanjutkan sesi lama dengan ringkasan pesan yang terlewat. Bila kuota memblokir eksekusi, UI dapat menawarkan agen lain lewat alur handoff yang sama.

### Worktree per percakapan

- Chat proyek Git dapat bekerja di folder proyek atau worktree baru di `~/.stasiunai/worktrees/` dengan HEAD terlepas dari commit dasar. Path worktree disimpan pada percakapan agar CLI, Terminal, Perubahan, dan Artefak memakai folder yang sama, termasuk setelah aplikasi dibuka ulang.
- Saat pesan dikirim di chat tanpa sesi CLI, folder proyek sedang dipakai chat lain, dan foldernya repo Git, antrean menawarkan **Jalankan di worktree baru** atau **Tunggu**. Pengaturan proyek dapat memilih kebijakan `ask` atau `auto` untuk membuat worktree tanpa bertanya.
- Pembuatan worktree dapat menyalin file ignored yang cocok dengan `.worktreeinclude` (tanpa menimpa file yang ada dan melewati symlink), membawa perubahan lokal yang belum di-commit bila opsi proyek diaktifkan, dan menjalankan perintah setup proyek dengan batas waktu lima menit. Keluaran setup dicatat sebagai langkah kerja. Perubahan yang tidak dibawa tetap di folder asal dan pengguna diberi peringatan.
- Sesi CLI baru di worktree menerima catatan konteks berisi path worktree, repo, commit dasar, larangan mengubah folder asal, dan info perintah setup. Saat adapter mendukung, penulisan di luar folder kerja ditolak: Claude Code memakai `permissions.blockWritesOutsideWorkingDirectories`, Codex memakai sandbox `workspace-write`; Antigravity lokal memakai sandbox ACP dan memeriksa path yang dilaporkan pada permintaan izin.
- Panel **Perubahan** memakai cakupan **Folder kerja** (semua perubahan lokal; satu-satunya cakupan yang bisa dibatalkan atau di-commit), **Dari chat ini** (file yang tercatat di langkah tulis chat), **Per giliran** (file dari satu giliran), dan **Sejak commit awal** (dibandingkan dengan commit dasar chat, hanya baca). Cakupan chat memakai jejak langkah, sehingga perubahan chat lain di folder yang sama tidak ikut tampil. Diff selalu menampilkan kondisi file saat ini.
- Panel **Perubahan** menyediakan aksi **Handoff ke folder proyek** (menerapkan perubahan committed dan belum di-commit beserta file baru non-ignored dengan deteksi konflik sebelum menulis folder asal dan rollback bila gagal), **Commit** lokal, **Buat branch**, dan **Buat PR** lewat push branch lalu GitHub CLI `gh`. File kredensial tidak pernah dibaca atau ditampilkan.
- Worktree tetap terpasang pada chat setelah giliran selesai, baik bersih maupun berubah, sehingga sesi, folder, dan panel Perubahan tetap sama di giliran berikutnya. Saat chat diarsipkan, worktree dibersihkan dan chat kembali ke folder asalnya: worktree bersih dihapus, worktree berubah di-snapshot lebih dulu. Chat pinned, proses yang sedang berjalan, subtask latar belakang, atau antrean yang masih aktif mencegah pembersihan.
- Worktree berisi perubahan—termasuk commit di luar commit dasar dan Artefak yang belum disalin—disimpan snapshot-nya terlebih dahulu sebelum dihapus saat chat diarsipkan atau jumlah worktree melewati batas 15. Worktree tertua yang tidak pinned atau sibuk digusur lebih dulu. Jika snapshot gagal dibuat, worktree tidak dihapus; jika penghapusan gagal setelah reset, snapshot dipulihkan kembali ke folder.
- Snapshot disimpan di `~/.stasiunai/worktree-snapshots/<nama-worktree>-<hash>/` sebagai bundle Git dan `meta.json`. Snapshot memuat HEAD, perubahan terlacak, dan file untracked non-ignored; file ignored seperti kredensial tidak ikut. `restoreWorktree` memulihkan isi snapshot ke path semula tanpa membuat atau memakai ulang branch.
- Chat yang worktree-nya hilang ditandai dan pill menampilkan **Worktree hilang · snapshot** bila snapshot tersedia. Antrean ditahan sampai pengguna memilih memulihkan worktree atau pindah ke folder proyek; metadata worktree berubah atau berantre dipertahankan agar pilihan pindahkan atau batalkan tugas tetap tersedia. Worktree tidak dipindahkan atau dihapus selama masih dipakai tugas latar belakang.

## 7. Penyimpanan dan penghapusan

| Data | Lokasi |
|---|---|
| Percakapan, pesan, langkah Rencana, proyek, sesi agen, pengaturan, versi Artefak | `~/.stasiunai/stasiunai.db` |
| Memori sesi | SQLite, terkait dengan percakapan |
| Memori global dan proyek | `~/.stasiunai/memory/` dan `~/.stasiunai/memory/projects/<id>/` |
| Salinan lampiran | `~/.stasiunai/uploads/` |
| Snapshot worktree sebelum pembersihan otomatis | `~/.stasiunai/worktree-snapshots/` |
| Snapshot teks, salinan gambar yang ditangkap, dan keluaran chat tanpa proyek jika foldernya disediakan | `~/.stasiunai/artifacts/<id-chat>/` |
| File yang dipakai proyek | Folder proyek. SQLite mencatat referensi dan versi untuk Artefak yang terdaftar. |
| Konfigurasi MCP per agen dan folder, pustaka skill StasiunAI, catatan pemakaian tugas internal | Pengaturan SQLite di `~/.stasiunai/stasiunai.db` |
| Transkrip asli CLI dan konfigurasi bawaan MCP/skill/plugin | Dikelola oleh CLI masing-masing |

SQLite memakai `/usr/bin/sqlite3` dengan FTS5, JSON, dan parameter terikat. Urutan migrasi ada di `src/core/store/migrate.ts`. Berkas SQL berbentuk modul TypeScript ada di `src/core/store/migrations/`. Metadata versi membedakan artefak yang bernama sama dan memuat ulang riwayat setelah restart. Snapshot lama tanpa indeks belum direkonstruksi otomatis.

**Arsipkan** menyembunyikan percakapan dari daftar. **Hapus dari StasiunAI** menghapus data percakapan, hasil pencarian terkait, memori sesi, serta salinan yang referensi terakhirnya sudah hilang. Pembersihan file yang gagal tersimpan untuk dicoba ulang. File asli proyek, memori proyek/global, dan transkrip CLI tetap tersedia. Pengguna dapat meninjau memori bersama yang tercatat terkait dengan chat yang dihapus.

## 8. Instruksi dan memori bersama

- StasiunAI mengirim instruksi berversi dalam prompt. Instruksi dikirim pada sesi baru dan ketika versi yang terakhir diterima sesi berubah. Agen memakai alat todo bawaan jika memungkinkan atau blok `stasiunai-plan` sebagai format cadangan. Agen melaporkan hasil dengan baris `Artefak: <path absolut>`. Gambar yang dipakai proyek disalin ke folder proyek.
- Sesi baru menerima memori global, proyek, dan sesi. Memori global dan proyek dikirim penuh ketika kecil, atau sebagai indeks ketika melampaui ambang. **Terapkan sekarang** mengantre perubahan ke pesan berikutnya. Aplikasi mencatat penerimaan per sesi setelah giliran berhasil.
- StasiunAI dapat menautkan `CLAUDE.md` proyek ke `AGENTS.md` saat diperlukan. Pengaturan memori menyediakan pembersihan blok terkelola dari versi lama. Pengiriman konteks normal berjalan melalui prompt.
- Mode ekstraksi adalah **Mati**, **Saran** yang menunggu persetujuan di tab Memori, dan **Otomatis** dengan pilihan lingkup oleh model. Urungkan mempertahankan suntingan yang dibuat setelah penyimpanan otomatis. Sumber memori otomatis dicatat memakai ID percakapan.

Catatan pemakaian tugas internal disimpan sebagai `internalUsageLedger:v1` di pengaturan SQLite. Catatan ini menyimpan hingga 500 percobaan terakhir beserta metadata dan jumlah token yang dilaporkan. Prompt dan jawaban tidak disertakan.

## 9. Tampilan

Sidebar menyediakan chat baru, pencarian, proyek, sematkan, arsip, dan pengaturan. Composer menyediakan agen, model, reasoning, izin, lampiran, kirim, dan stop. Panel ruang kerja berisi **Perubahan**, **Git Graph**, **Issue**, **Rencana**, **Background Task**, **Terminal**, **Artefak**, **Browser**, **Memori**, dan **Side chat**. Tab Issue membaca issue GitHub lewat `gh` dan dapat menyiapkan chat baru dari issue yang dipilih. Side chat memakai fork sesi pada Claude Code dan Antigravity. Codex membuka sesi sementara dengan cuplikan riwayat chat utama. Sidebar dan panel kanan bisa dibuka secara independen sesuai ruang jendela.

### Proses kerja (Work Block)

Setiap pesan dengan langkah yang bisa ditampilkan memakai satu **Work Block**. Narasi dan detail proses dapat dibuka, termasuk perintah, file, dan keluaran alat. Ringkasannya menunjukkan aktivitas terakhir ketika giliran berlangsung. Kartu checklist dan jawaban akhir tetap terlihat di chat.

- Claude Code mengaitkan hasil alat lewat `tool_use_id`. Antigravity memperbarui langkah lewat ID panggilan alat ACP atau `step_index` pada JSONL, dan Codex lewat ID item. Perubahan status memperbarui langkah yang sama.
- Jika adapter menandai batas jawaban akhir, StasiunAI menyimpannya bersama pesan. Codex memakai fase `final_answer`. Untuk keluaran tanpa fase dan riwayat lama, UI memakai posisi langkah di teks untuk membagi proses dan jawaban.
- File hasil yang didaftarkan setelah giliran dan checklist cadangan tampil melalui komponen terkait tanpa memindahkan jawaban akhir ke bagian yang terlipat.

### Panel dan pratinjau

Rencana membaca event checklist yang sama dengan chat dan diperbarui tanpa reload. Artefak memvalidasi lokasi file dan dapat menampilkan pratinjau HTML, Markdown, SVG, serta gambar. PDF dapat dibuka di panel untuk dibaca dan dianotasi. Kemampuan penyuntingan spreadsheet, dokumen, presentasi, PDF, CSV, dan TSV dijelaskan di [referensi editor dokumen](reference/document-editors.md). HTML dan SVG memakai iframe sandbox tanpa `allow-same-origin`. Data teks memakai `textContent` atau Markdown yang disanitasi DOMPurify. Antarmuka utama mengikuti tema sistem dan memakai Bahasa Indonesia secara bawaan. English tersedia di **Pengaturan → Tampilan & bahasa**.

Browser adalah tab tersendiri untuk membuka server lokal dan situs web:

- Alamat `http://` hanya untuk komputer ini (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`). Situs lain wajib `https://`. Alamat berisi kredensial dan alamat StasiunAI sendiri ditolak. Pada mode desktop Tauri, aturan alamat diperiksa ulang di proses Rust pada setiap perpindahan.
- Di aplikasi Tauri, tab Browser memakai `WKWebView` native terpisah tanpa akses perintah Tauri, relay, maupun data StasiunAI. Setiap chat punya halaman sendiri dalam pool LRU (maksimum 6 webview hidup; halaman yang dilepas dimuat ulang dari alamat tersimpan saat dibuka kembali).
- Penyimpanan data browser bersifat non-persisten di memori (`WKWebsiteDataStore::nonPersistentDataStore`) yang dipakai bersama selama aplikasi terbuka dan hilang saat aplikasi ditutup. Tersedia **Hapus data browser** di **Pengaturan → Penyimpanan**.
- Mundur, maju, muat ulang/hentikan, judul, status memuat, dan kolom alamat mengikuti halaman asli. Kegagalan memuat menampilkan pesan, **Coba lagi**, dan **Buka di browser sistem**. `alert`, `confirm`, `prompt`, dan pemilih file ditangani native.
- Jendela popup (`window.open` / `window.opener`) dibuka sebagai jendela anak `WKWebView` terpisah dengan data store yang sama untuk alamat yang diizinkan. Unduhan, kamera, mikrofon, dan lokasi ditolak secara bawaan; unduhan dapat diteruskan ke browser sistem.
- Link server lokal dari chat dibuka di panel Browser; link GitHub, situs lain, dan ⌘-klik selalu dibuka di browser sistem.
- Di luar Tauri, tab Browser tetap memakai iframe sandbox dengan `allow-same-origin` agar modul ES dan penyimpanan halaman berfungsi, sementara navigasi jendela utama tetap diblokir. Aturan ini tidak berlaku untuk pratinjau artefak.
- Tab dapat diperbesar sampai memenuhi jendela aplikasi tanpa memuat ulang halaman. Tombol yang sama atau Esc mengembalikannya ke panel (termasuk saat fokus keyboard berada di dalam halaman web). Pintasan aplikasi (`⌘F`, `⌘.`, `⌘R`) diteruskan secara wajar dari halaman web.

## 10. Verifikasi dan pekerjaan lanjutan

Gunakan [STAGES.md](STAGES.md) untuk kriteria tahap dan [BACKLOG.md](BACKLOG.md) untuk pekerjaan yang masih terbuka. Tes default memakai fixture. Tes live berjalan ketika `STASIUN_LIVE=1`.
