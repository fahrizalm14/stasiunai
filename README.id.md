<p align="center">
  <img src="docs/assets/banner.svg" alt="StasiunAI: satu chat macOS untuk Claude Code, Codex, dan Antigravity" width="100%">
</p>

<h1 align="center">StasiunAI</h1>

<p align="center">
  <strong>Satu chat macOS untuk Claude Code, Codex, dan Antigravity.</strong><br>
  Chat agen AI coding open-source dengan memori bersama, sesi yang bisa dilanjutkan, dan handoff antaragen.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS-black?logo=apple" alt="Platform: macOS">
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="Lisensi: MIT">
  <img src="https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun&logoColor=black" alt="Runtime: Bun">
  <img src="https://img.shields.io/badge/agen-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity-8b5cf6" alt="Agen: Claude Code, Codex, Antigravity">
</p>

<p align="center">
  Bahasa Indonesia · <a href="README.md">English</a> · <a href="docs/index.md">Indeks dokumentasi</a>
</p>

StasiunAI adalah aplikasi chat macOS open-source untuk agen AI coding. Aplikasi ini menjalankan **Claude Code**, **Codex**, dan **Antigravity** (`agy`) dari satu tempat, sehingga Anda bisa berpindah agen di tengah percakapan tanpa kehilangan konteks. StasiunAI tidak punya model atau server sendiri. Aplikasi ini menjalankan CLI yang sudah terpasang di komputer Anda dan memakai akun masing-masing CLI.

| | Agen | Perintah |
|:-:|---|---|
| 🟣 | **Claude Code** | `claude` |
| 🟢 | **OpenAI Codex CLI** | `codex` |
| 🔵 | **Antigravity** | `agy` |

## Fitur

- 🧩 **Banyak agen AI coding dalam satu chat**: Claude Code, OpenAI Codex CLI, dan Antigravity.
- 🔁 **Handoff antaragen**: saat kuota habis, ringkasan memindahkan pekerjaan ke agen berikutnya.
- ♻️ **Sesi bisa dilanjutkan** saat Anda mengirim giliran berikutnya ke agen yang sama.
- 🧱 **Work Block** melipat perintah, perubahan file, dan pemanggilan alat, sementara jawaban akhir dan checklist tetap terlihat.
- 🪟 **Panel ruang kerja** berisi Perubahan, Git Graph, Issue, Rencana, Background Task, Terminal, Artefak, Browser, Memori, dan Side chat. Issue GitHub memerlukan remote GitHub dan `gh` yang sudah login.
- 🛠️ **Pengelolaan CLI** untuk izin, MCP, skill, dan plugin. Dukungan operasi berbeda menurut agen.
- 🧠 **Memori bersama** (global, proyek, sesi) yang dikirim ke agen mana pun yang Anda pakai.
- 🌿 **Git worktree per chat** dengan `.worktreeinclude`, perintah setup, dan aksi Branch, Commit, serta PR.
- 🔒 **Data tersimpan lokal**: SQLite dan pencarian teks penuh di `~/.stasiunai/`.

Antarmuka utama memakai Bahasa Indonesia secara bawaan. Pilih English lewat **Pengaturan → Tampilan & bahasa**.

## Tanya Jawab (FAQ)

**Apa itu StasiunAI?**
Aplikasi chat macOS yang menjalankan agen CLI Claude Code, Codex, dan Antigravity dari satu jendela, dengan memori bersama dan handoff di antara ketiganya.

**Apakah perlu API key?**
StasiunAI tidak meminta API key. Setiap CLI memakai akun yang Anda login-kan. Periksa ketentuan CLI tersebut untuk paket, kuota, dan tagihan.

**Agen AI coding apa yang didukung?**
Claude Code (`claude`), Codex (`codex`), dan Antigravity (`agy`). Minimal satu harus terpasang dan sudah login.

**Apakah berjalan di Windows atau Linux?**
Belum. Aplikasi ini dibuat untuk macOS. Mode bridge di browser bisa dicoba di sistem lain, tetapi bukan target yang didukung.

**Bisakah dicoba tanpa memasang CLI?**
Bisa. Buka URL bridge dengan `&demo=1` untuk memakai aliran tiruan. Tidak ada CLI yang dipanggil dan tidak ada kuota yang terpakai.

**Di mana file dan riwayat chat saya disimpan?**
Riwayat chat, memori, dan metadata sesi ada di `~/.stasiunai/`. File proyek Anda tetap berada di folder proyek.

**Apakah kode saya dikirim ke server StasiunAI?**
StasiunAI tidak punya server sendiri. Prompt dikirim ke CLI yang Anda pilih, yang berkomunikasi dengan penyedianya sesuai ketentuan CLI tersebut.

**Bagaimana melaporkan bug atau masalah keamanan?**
Buka issue dengan template bug. Untuk masalah keamanan, ikuti [SECURITY.md](SECURITY.md) dan jangan membuat issue publik.

## Cara kerja

```text
┌─────────────── UI (src/ui) ───────────────┐
│ chat · Work Block · panel kanan · memori  │
└──────────────────┬────────────────────────┘
                   │ kontrak platform (src/platform/contract.ts)
     ┌─────────────┼──────────────────┐
  desktop       bridge             demo
 (app Claude)  (browser + Bun)   (tanpa CLI)
     └─────────────┬──────────────────┘
                   │ spawn proses, tanpa shell
     claude  ·  codex  ·  agy   →  JSONL / JSON-RPC
                   │
   adapter (src/core/agents) → AgentEvent seragam
                   │
   SQLite (~/.stasiunai/stasiunai.db) · memori · artefak
```

1. Anda mengirim pesan. StasiunAI menjalankan CLI agen yang dipilih melalui aliran JSONL atau sesi JSON-RPC, path absolut, dan array argumen, tanpa shell.
2. **Adapter** untuk tiap agen membaca stream itu dan mengubahnya menjadi event seragam: `text`, `step`, `usage`, `limit`, `done`, dan lainnya. Langkah yang statusnya berubah tetap memakai identitas yang sama, jadi Work Block diperbarui di tempat.
3. UI menampilkan event saat streaming, dan store menyimpannya ke SQLite. Riwayat yang dibuka ulang memakai data yang sama dengan tampilan live.
4. Sesi CLI, ringkasan handoff, memori, dan versi artefak tercatat di `~/.stasiunai/`. File hasil kerja tetap berada di folder proyek Anda.

Detail lengkapnya ada di [spesifikasi](docs/SPEC.md) dan [protokol CLI](docs/reference/cli-protocols.md).

## Cara dibuat

- **ES modules TypeScript strict.** `src/` (di luar `src/vendor`), `dev/`, `scripts/`, dan `tests/` diperiksa dengan `strict: true` lewat `bun run typecheck`. Bun membundel aplikasi browser beserta aset lokalnya ke `dist/`.
- **Satu kontrak platform, beberapa implementasi.** `src/platform/desktop.ts` memakai API desktop artifact Claude (`claude.use("desktop")`), `bridge.ts` meneruskan panggilan ke server Bun lokal lewat WebSocket, dan `fake.ts` atau mode demo dipakai untuk tes dan pratinjau.
- **Penyimpanan:** `/usr/bin/sqlite3` bawaan macOS dengan FTS5 dan parameter terikat. Migrasinya bernomor di `src/core/store/migrations/`.
- **Pustaka lokal:** Bun membundel perender Markdown dan menyertakan aset terminal, editor, diagram, serta dokumen dalam build. Semua keluaran agen diperlakukan sebagai data, lalu ditampilkan lewat `textContent` atau HTML yang disanitasi.
- **Dibangun bersama agen AI.** Pengembangan memakai agen seperti Claude Code dengan panduan aturan di [AGENTS.md](AGENTS.md). Tahapan dan backlog ada di [docs/](docs/).

```text
src/ui/            Chat, panel kanan, pengaturan, state percakapan
src/core/agents/   Adapter Claude Code, Codex, Antigravity
src/core/store/    SQLite, pencarian, sesi, versi artefak
src/core/memory/   Memori, ekstraksi, konteks, instruksi bawaan
src/platform/      desktop · bridge · node · fake
dev/bridge.ts      Server pengembangan lokal untuk mode browser
```

## Menjalankan StasiunAI

Persyaratan umum: macOS, serta minimal satu dari CLI `claude`, `codex`, atau `agy` yang sudah terpasang dan login. Lokasi bawaan CLI ada di [spesifikasi](docs/SPEC.md#1-tujuan).

### 1. Sebagai app desktop lewat artifact Claude

Cara ini memakai fitur **app desktop artifact** di Claude Desktop. Artifact dengan capability `desktop` bisa dipasang sebagai app macOS yang punya jendela sendiri, ikon di Dock, notifikasi, dan akses ke proses serta file lokal.

**Cara tercepat:** buka artifact yang sudah di-publish di <https://claude.ai/artifact/HnNdHQk9wGGq6fbovpkydg> lewat Claude Desktop, pilih **Pasang sebagai app**, lalu lanjut ke langkah 4.

Kalau ingin mem-publish salinan sendiri:

1. Clone repo ini, lalu jalankan `bun install` dan `bun run build`.
2. Di Claude Desktop atau Claude Code dengan tool artifact, minta Claude menerbitkan isi `dist/` sebagai artifact. Gunakan `index.html` dari folder tersebut sebagai halaman utama dan aktifkan capability `desktop`. Manifest izin (`full-access`, `notifications`) sudah ada di `index.html`.
3. Buka artifact itu di Claude Desktop, lalu pilih **Pasang sebagai app**.
4. Buka app StasiunAI. Beri izin saat diminta pada penggunaan pertama. Izin perlu diberikan ulang setiap kali versi artifact baru di-publish.

Artifact yang Anda publish adalah milik Anda sendiri dan bersifat privat sampai Anda membagikannya. Terminal terintegrasi memakai PTY dari app desktop. Proses agen berhenti saat jendela ditutup atau dimuat ulang.

### 2. Di browser lewat bridge lokal

Cara ini cocok untuk pengembangan atau kalau Anda tidak memakai Claude Desktop. Persyaratannya [Bun](https://bun.sh) dan `/usr/bin/sqlite3`.

```sh
git clone https://github.com/fahrizalm14/stasiunai.git
cd stasiunai
bun install
bun run dev
```

`bun run dev` membangun aplikasi sebelum menyalakan bridge. Jalankan ulang setelah mengedit kode. Terminal akan mencetak URL `http://127.0.0.1:<port>/?token=...`. Buka URL lengkap itu di browser. Bridge hanya mendengar di `127.0.0.1` dan menolak permintaan tanpa token acak tersebut. Terminal terintegrasi di mode ini membutuhkan `node-pty`. Tanpa `node-pty`, fitur lainnya tetap berjalan.

### 3. Mode demo

Tambahkan `&demo=1` ke URL bridge untuk mencoba antarmuka dengan aliran tiruan, tanpa memanggil CLI dan tanpa memakai kuota.

### 4. Aplikasi macOS mandiri (beta)

Aplikasi Tauri ini tidak memerlukan Claude Desktop. Agen tetap bekerja saat jendelanya ditutup. Belum ada rilis yang diterbitkan; buat `.dmg` sendiri dengan `bun install` dan `bun run build:app`, lalu ikuti [cara memasangnya](docs/reference/macos-app.md). Aplikasi belum dinotarisasi, jadi macOS meminta izin tambahan saat pertama dibuka.

Untuk mencobanya dengan data kosong di folder sementara, jalankan `bun run build && bun dev/tauri-contract.ts --manual`. Perintah ini memerlukan Rust.

## Data

Data StasiunAI disimpan di `~/.stasiunai/`. **Arsipkan** menyembunyikan chat. **Hapus dari StasiunAI** membersihkan riwayat lokal dan salinan milik chat. File proyek, memori bersama, dan riwayat asli CLI tetap dikelola di tempatnya masing-masing.

## Tes dan dokumen

```sh
bun run typecheck  # Memeriksa tipe TypeScript strict di src/, dev/, scripts/, dan tests/
bun test           # fixture dan SQLite uji
bun run test:live  # CLI asli; memakai kuota akun Anda
```

- [Aturan untuk agen](AGENTS.md)
- [Spesifikasi](docs/SPEC.md)
- [Tahap pembangunan](docs/STAGES.md)
- [Backlog](docs/BACKLOG.md)
- [Protokol CLI](docs/reference/cli-protocols.md)
- [Kontrak app desktop](docs/reference/desktop-api.md)

## Kontribusi

Kontribusi dipersilakan. Baca [CONTRIBUTING.md](CONTRIBUTING.md) dan [Kode Etik](CODE_OF_CONDUCT.md). Untuk melaporkan masalah keamanan, ikuti [SECURITY.md](SECURITY.md).

## Lisensi

[MIT](LICENSE) © 2026 fahrizalm14

StasiunAI adalah proyek independen dan tidak berafiliasi dengan Anthropic, OpenAI, atau Google. Claude, Claude Code, Codex, dan Antigravity adalah merek dagang milik pemiliknya masing-masing.
