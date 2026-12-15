# StasiunAI — Spesifikasi

Versi 0.1 · 15 Desember 2026 · status: tahap 0 (fondasi)

## 1. Tujuan

StasiunAI adalah app chat ala Claude Desktop yang menjalankan **tiga agen CLI** yang sudah terpasang di Mac pengguna:

| Agen | Perintah | Akun / kuota |
|---|---|---|
| Claude Code | `~/.local/bin/claude` | Claude |
| Codex | `bun ~/.bun/install/global/node_modules/@openai/codex/bin/codex.js` | OpenAI |
| Antigravity | `~/.local/bin/agy` | Google |

Tujuan utama: pengguna tetap bisa bekerja saat salah satu kuota habis (terutama Claude), dengan memori dan instruksi yang sama di ketiga agen.

Bukan tujuan: menjadi IDE, menggantikan app resmi masing-masing agen, atau memanggil API model secara langsung. StasiunAI **hanya** menjalankan CLI.

## 2. Bentuk app

- Artifact Claude dengan capability `desktop`, dipasang sebagai app desktop ("Install as app" di Claude desktop app). Permission manifest: `["full-access", "notifications"]`.
- Di luar jendela app (browser, panel artifact) halaman hanya menampilkan tombol pasang/buka — lihat `docs/reference/desktop-api.md`.
- Kode: **JavaScript biasa (ES modules), tanpa proses build**, file kecil (< ~400 baris), satu tanggung jawab per file. Alasannya: setiap file dibaca utuh oleh Claude sebelum terbit, dan pembaruan hanya mengirim file yang berubah.
- Library luar hanya dari CDN yang diizinkan (cdnjs dsb., versi dipatok). `fetch` ke host lain diblokir; semua akses jaringan terjadi di dalam CLI.

## 3. Arsitektur

```
UI (src/ui/*)  ──events──▶  Core (src/core/*)  ──▶  Platform (src/platform/*)
                              │                        ├─ desktop.js  (app terpasang: claude.use("desktop"))
                              │                        ├─ bridge.js   (dev: browser ↔ dev/bridge.js via WebSocket)
                              │                        └─ fake.js     (dev/test UI: proses & file tiruan)
                              ├─ agents/  claude.js · codex.js · agy.js  (adapter CLI)
                              ├─ store/   SQLite lewat /usr/bin/sqlite3
                              └─ memory/  instruksi & memori bersama
```

- **Platform** adalah satu-satunya lapisan yang menyentuh `desktop.*`. Kontraknya ada di `src/platform/contract.js` (JSDoc). Core dan UI tidak boleh memanggil `claude.use` langsung.
- **dev/bridge.js** (dijalankan dengan `bun dev/bridge.js`): server lokal yang mengimplementasikan kontrak platform memakai `child_process`/`fs` Node, supaya UI bisa diuji di browser biasa dengan CLI asli. Hanya mendengar `127.0.0.1`, dengan token acak di URL.
- Tes otomatis memakai `bun test` dengan platform Node (bagian dari bridge) atau fake.

## 4. Mesin agen (adapter CLI)

Setiap adapter mengekspor fungsi yang sama:

```js
run({ prompt, cwd, model, effort, permission, sessionId, remote, signal }) → AsyncIterable<AgentEvent>
listModels() → Promise<Model[]>
```

`AgentEvent` (dinormalisasi, sama untuk ketiga agen):
`session` {sessionId} · `text` {delta} · `step` {kind: 'tool'|'command'|'file'|'plan'|'thinking', title, detail, state} · `usage` {inputTokens, outputTokens} · `limit` {agent, resetsAt, utilization} · `error` {code, message} · `done` {status}

Rincian per CLI (contoh keluaran nyata di `docs/reference/cli-samples/`, protokol di `docs/reference/cli-protocols.md`):

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Jalankan | `claude -p <prompt> --output-format stream-json --verbose` | `codex.js exec --json --skip-git-repo-check -C <cwd> <prompt>` | `agy -p <prompt> --output-format stream-json --add-dir <cwd>` |
| ID sesi | `session_id` di event `system/init` | `thread_id` di `thread.started` | `conversation_id` di event `init` |
| Lanjutkan | `--resume <id>` | `exec resume <id> ...` | `--conversation <id>` |
| Model | `--model <alias>` | `-m <model>` | `--model <id>` (effort ada di nama) |
| Reasoning | `--effort low…max` | `-c model_reasoning_effort=<lvl>` | pilih varian `-low/-medium/-high/-xhigh` |
| Remote | – | – | `--remote-agent` (+ `--project`) |
| Info limit | event `rate_limit_event` (utilization, resetsAt) | dari pesan error | `agy usage` |

Aturan:
- Prompt dikirim sebagai argumen proses (bukan lewat shell) — tidak ada interpolasi shell.
- `spawn` memakai path absolut; path bisa diubah di Pengaturan. Deteksi otomatis: `zsh -lc 'command -v claude agy bun'`.
- Tombol Stop → `kill('SIGINT')`, lalu `SIGKILL` setelah 5 detik.
- Proses berhenti bila jendela app ditutup atau di-reload (batas platform). UI memperingatkan sebelum reload/tutup saat ada agen berjalan. Remote agent Antigravity tidak terpengaruh.
- Maksimal 32 slot proses/terminal per app (batas platform); StasiunAI membatasi diri 8 agen berjalan bersamaan.

### Preset izin (tahap 1)

| Preset | Claude Code | Codex | Antigravity |
|---|---|---|---|
| Hanya baca | `--permission-mode plan` | `-s read-only` | mode default + `--settings` allow perintah baca (lihat bawah) |
| Edit di folder (default) | `--permission-mode acceptEdits` | `-s workspace-write -c approval_policy="never"` | `--mode accept-edits` + allow perintah baca dan perintah dev aman |
| Penuh | `--permission-mode bypassPermissions` | `-s danger-full-access -c approval_policy="never"` | `--dangerously-skip-permissions` |

Antigravity: `--mode plan` hanya menyusun rencana tanpa menjalankan apa pun, dan di mode non-interaktif setiap perintah shell yang tidak diizinkan ditolak otomatis (EPERM). Karena itu izin perintah diberikan lewat `--settings '{"permissions":{"allow":[...]}}'` dengan aturan `command(<perintah>)` dan `command(<perintah> *)` (teruji 15-12-2026 dengan `ls`). Daftar baca: `ls, cat, head, tail, wc, find, rg, grep, pwd, git status, git diff, git log, git show`. Daftar dev aman (hanya preset Edit di folder): `bun test, node --check, npm test`. Edit file di preset Hanya baca otomatis ditolak karena tidak ada yang bisa menyetujuinya.

Persetujuan per-aksi ("Tanya dulu" yang meneruskan prompt izin agen ke UI) adalah fitur tahap lanjut — butuh mode input stream-json/app-server masing-masing CLI.

## 5. Pemilihan model

- Daftar model: Claude Code = alias tetap (`fable`, `opus`, `sonnet`, `haiku`); Codex = `~/.codex/models_cache.json` (slug, display_name, supported_reasoning_levels); Antigravity = `agy models`. Di-cache dan bisa disegarkan.
- Satu pemilih reasoning low/medium/high/max untuk semua agen; adapter memetakan ke flag atau ke varian nama model (Antigravity). Tingkat yang tak didukung model dinonaktifkan dengan alasan.
- Default berlapis: global → proyek → per pesan. Ada favorit.
- Tugas internal (ringkasan saat ganti agen, ekstraksi memori) memakai model murah yang bisa diatur; default Codex `gpt-reserve` low.
- Penanda kuota: Claude dari `rate_limit_event`; Antigravity dari `agy usage`; Codex dari error limit.

## 6. Percakapan dan sesi

- Satu **percakapan** punya satu atau lebih **sesi agen** (agent, sessionId, model, dibuat/diakhiri).
- Balasan di percakapan yang sama melanjutkan sesi agen aktif (resume) — tidak pernah membuat sesi baru tanpa alasan.
- **Ganti agen** di tengah percakapan: buat sesi baru untuk agen tujuan; pesan pertamanya = ringkasan percakapan (tujuan, keputusan, file yang diubah, sisa pekerjaan) yang dibuat model murah. UI menampilkan pemisah "Pindah ke <agen> · <model>" yang bisa dibuka untuk melihat ringkasan. Kembali ke agen lama = resume sesi lamanya + ringkasan apa yang terjadi selama ditinggal.
- **Pindah saat limit**: bila adapter memancarkan `limit`/error kuota, UI menawarkan "Lanjutkan dengan <agen lain>" memakai mekanisme ganti agen.

## 7. Penyimpanan

Folder data: `~/.stasiunai/`

| Data | Tempat |
|---|---|
| Percakapan, pesan (salinan tampilan), sesi agen, proyek, pengaturan, artifact | SQLite `~/.stasiunai/stasiunai.db` (FTS5 untuk pencarian) |
| Instruksi global | `~/.stasiunai/instructions.md` |
| Memori | `~/.stasiunai/memory/*.md` (satu fakta per file, frontmatter `name`, `description`, `type`) + `~/.stasiunai/memory/INDEX.md` |
| Artifact buatan agen | file aslinya tetap di folder proyek; DB menyimpan path + versi |
| MCP, skill | **tidak disalin** — dibaca/ditulis langsung di konfigurasi milik CLI |

SQLite diakses lewat `/usr/bin/sqlite3` (3.43, FTS5 + JSON tersedia) dengan `-json`. Nilai **selalu** lewat `.parameter set` — tidak pernah disambung ke string SQL. Migrasi skema bernomor di `src/core/store/migrations/`. Transkrip lengkap tetap milik CLI; DB hanya menyimpan yang perlu untuk tampilan dan pencarian.

## 8. Instruksi dan memori bersama

Tiga lapis: **instruksi** (aturan tetap, ditulis pengguna) · **memori** (fakta yang dipelajari) · **riwayat** (bisa dicari, tidak otomatis dikirim).

Sinkronisasi: StasiunAI menulis satu **blok terkelola** berisi instruksi global + `INDEX.md` memori ke:
- `~/.claude/CLAUDE.md`
- `~/.codex/AGENTS.md`
- `~/.gemini/AGENTS.md`

Blok dibatasi penanda `<!-- stasiunai:begin -->` … `<!-- stasiunai:end -->`; teks di luar penanda tidak pernah diubah. Per proyek: `AGENTS.md` di folder proyek (dibaca Codex & Antigravity) dan `CLAUDE.md` berisi `@AGENTS.md`. Yang selalu dikirim hanya indeks (satu baris per memori); agen membaca detail file memori bila relevan. Batas Antigravity: ~20.000 token aturan, 24 KB per file.

Memori baru **langsung tersimpan** (keputusan pengguna), sumbernya: tombol "Ingat ini" di pesan, dan ekstraksi model murah di akhir percakapan. Pengaman: notifikasi + Urungkan, deduplikasi (perbarui, bukan tambah), batas ukuran total, halaman Memori untuk lihat/cari/edit/hapus. Agen tidak menulis memori sendiri.

## 9. Tampilan

- Tata letak ala Claude Desktop. Kiri: sidebar (Chat baru, Cari ⌘K, Proyek, Percakapan dengan penanda berjalan/pin/remote, di bawah: Instruksi dan memori, MCP dan skill, Pengaturan). Tengah: chat. Kanan: panel yang bisa dibuka-tutup.
- Kotak pesan = pusat kendali: pemilih agen, model, reasoning, Lokal/Remote, preset izin; lampiran; kirim/stop.
- Tiap jawaban diberi label `Agen · model · reasoning`. Langkah kerja agen dilipat ("4 langkah: …").
- Panel kanan, tab: **Perubahan** (file berubah + diff, Batalkan perubahan, Commit lokal — tidak pernah push), **Rencana**, **Terminal** (pty), **Artifact** (HTML/MD/gambar/PDF buatan agen dalam iframe sandbox tanpa `allow-same-origin`, riwayat versi per percakapan, termasuk artifact Antigravity dari `~/.gemini/antigravity/`, dan pratinjau web lokal). Sidebar kiri dan panel kanan dibuka-tutup sendiri-sendiri dan boleh terbuka bersamaan (keputusan pengguna 15-12-2026); sidebar kiri hanya menyusut jadi ikon bila area chat akan kurang dari 480 px.
- Tema terang/gelap mengikuti sistem. Teks UI Bahasa Indonesia.
- Keamanan tampilan: semua teks dari agen/file dirender sebagai teks (`textContent`) atau Markdown yang disanitasi DOMPurify 3.5.0 di shadow root. Tidak ada `innerHTML` dengan data mentah.

## 10. Tahap pembangunan

Lihat `docs/STAGES.md`.

## 11. Pertanyaan terbuka

- Apakah app terpasang tetap berjalan saat akun Claude kena limit / offline (app berjalan di dalam Claude desktop app). Diuji setelah rilis pertama.
- ~~Ketersediaan remote agent Antigravity~~ — remote agent dikeluarkan dari cakupan (keputusan pengguna 15-12-2026).
- Persetujuan per-aksi (lihat §4).
