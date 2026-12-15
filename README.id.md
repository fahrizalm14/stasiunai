# StasiunAI

Bahasa Indonesia · [English](README.md)

StasiunAI adalah aplikasi chat macOS untuk menjalankan **Claude Code**, **Codex**, dan **Antigravity** (`agy`) dari satu tempat. StasiunAI tidak punya model atau server sendiri. Aplikasi ini menjalankan CLI yang sudah terpasang di komputer Anda dan memakai akun masing-masing CLI.

- **Satu chat, banyak agen.** Pilih agen, model, tingkat reasoning, dan preset izin per chat. Saat berpindah agen (misalnya karena kuota habis), StasiunAI mengirim ringkasan handoff supaya agen berikutnya bisa melanjutkan pekerjaan.
- **Melanjutkan sesi.** Balasan ke agen yang sama memakai sesi CLI yang sama (`--resume`, `exec resume`, `--conversation`).
- **Proses kerja yang rapi.** Langkah agen (perintah, file, alat) dilipat ke satu **Work Block**. Jawaban akhir dan checklist tetap terlihat di chat.
- **Ruang kerja.** Panel kanan berisi **Perubahan**, **Rencana**, **Terminal**, **Artefak**, dan **Memori**.
- **Memori bersama.** Memori global, proyek, dan sesi dikirim ke agen mana pun yang sedang dipakai.

## Cara kerja

```text
┌─────────────── UI (src/ui) ───────────────┐
│ chat · Work Block · panel kanan · memori  │
└──────────────────┬────────────────────────┘
                   │ kontrak platform (src/platform/contract.js)
     ┌─────────────┼──────────────────┐
  desktop       bridge             demo
 (app Claude)  (browser + Bun)   (tanpa CLI)
     └─────────────┬──────────────────┘
                   │ spawn proses, tanpa shell
     claude  ·  codex  ·  agy   →  JSONL stream
                   │
   adapter (src/core/agents) → AgentEvent seragam
                   │
   SQLite (~/.stasiunai/stasiunai.db) · memori · artefak
```

1. Anda mengirim pesan. StasiunAI menjalankan CLI agen yang dipilih dengan mode keluaran JSON stream, path absolut, dan array argumen, tanpa shell.
2. **Adapter** untuk tiap agen membaca stream itu dan mengubahnya menjadi event seragam: `text`, `step`, `usage`, `limit`, `done`, dan lainnya. Langkah yang statusnya berubah tetap memakai identitas yang sama, jadi Work Block diperbarui di tempat.
3. UI menampilkan event saat streaming, dan store menyimpannya ke SQLite. Riwayat yang dibuka ulang memakai data yang sama dengan tampilan live.
4. Sesi CLI, ringkasan handoff, memori, dan versi artefak tercatat di `~/.stasiunai/`. File hasil kerja tetap berada di folder proyek Anda.

Detail lengkapnya ada di [spesifikasi](docs/SPEC.md) dan [protokol CLI](docs/reference/cli-protocols.md).

## Cara dibuat

- **JavaScript murni (ES modules), tanpa build dan tanpa TypeScript.** Tipe ditulis dengan JSDoc. `index.html` langsung memuat `src/app.js`, sehingga file yang sama bisa dipakai di browser maupun sebagai artifact Claude.
- **Satu kontrak platform, beberapa implementasi.** `src/platform/desktop.js` memakai API desktop artifact Claude (`claude.use("desktop")`), `bridge.js` meneruskan panggilan ke server Bun lokal lewat WebSocket, dan `fake.js` atau mode demo dipakai untuk tes dan pratinjau.
- **Penyimpanan:** `/usr/bin/sqlite3` bawaan macOS dengan FTS5 dan parameter terikat. Migrasinya bernomor di `src/core/store/migrations/`.
- **Library dari CDN dengan versi dipatok:** DOMPurify, marked, dan highlight.js. Semua keluaran agen diperlakukan sebagai data, lalu ditampilkan lewat `textContent` atau HTML yang disanitasi.
- **Dibangun bersama agen AI.** Pengembangan memakai agen seperti Claude Code dengan panduan aturan di [AGENTS.md](AGENTS.md). Tahapan dan backlog ada di [docs/](docs/).

```text
src/ui/            Chat, panel kanan, pengaturan, state percakapan
src/core/agents/   Adapter Claude Code, Codex, Antigravity
src/core/store/    SQLite, pencarian, sesi, versi artefak
src/core/memory/   Memori, ekstraksi, konteks, instruksi bawaan
src/platform/      desktop · bridge · node · fake
dev/bridge.js      Server pengembangan lokal untuk mode browser
```

## Menjalankan StasiunAI

Persyaratan umum: macOS, serta minimal satu dari CLI `claude`, `codex`, atau `agy` yang sudah terpasang dan login. Lokasi bawaan CLI ada di [spesifikasi](docs/SPEC.md#1-tujuan).

### 1. Sebagai app desktop lewat artifact Claude

Cara ini memakai fitur **app desktop artifact** di Claude Desktop. Artifact dengan capability `desktop` bisa dipasang sebagai app macOS yang punya jendela sendiri, ikon di Dock, notifikasi, dan akses ke proses serta file lokal.

**Cara tercepat:** buka artifact yang sudah di-publish di <https://claude.ai/artifact/HnNdHQk9wGGq6fbovpkydg> lewat Claude Desktop, pilih **Pasang sebagai app**, lalu lanjut ke langkah 4. Artifact ini dibuat dari branch `main` repo ini.

Kalau ingin mem-publish salinan sendiri:

1. Clone repo ini.
2. Di Claude Desktop atau Claude Code dengan tool artifact, minta Claude mem-publish folder repo sebagai artifact. Gunakan `index.html` sebagai halaman utama, sertakan folder `src/` dan `styles/` dengan path yang sama, lalu aktifkan capability `desktop`. Manifest izin (`full-access`, `notifications`) sudah ada di `index.html`.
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

Terminal akan mencetak URL `http://127.0.0.1:<port>/?token=...`. Buka URL lengkap itu di browser. Bridge hanya mendengar di `127.0.0.1` dan menolak permintaan tanpa token acak tersebut. Terminal terintegrasi di mode ini membutuhkan `node-pty`. Tanpa `node-pty`, fitur lainnya tetap berjalan.

### 3. Mode demo

Tambahkan `&demo=1` ke URL bridge untuk mencoba antarmuka dengan aliran tiruan, tanpa memanggil CLI dan tanpa memakai kuota.

## Data

Data StasiunAI disimpan di `~/.stasiunai/`. **Arsipkan** menyembunyikan chat. **Hapus dari StasiunAI** membersihkan riwayat lokal dan salinan milik chat. File proyek, memori bersama, dan riwayat asli CLI tetap dikelola di tempatnya masing-masing.

## Tes dan dokumen

```sh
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
