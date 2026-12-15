# Tahap pembangunan

Pengatur: Claude (tahap 0 Opus 5.5, selanjutnya Sonnet 5.5). Pengerjaan: Codex `gpt-6.2-sol` (reasoning medium/high saja) dan Antigravity Gemini 4 Neon (medium; high hanya tahap 5). Setiap tahap: kerjakan → review silang → Claude cek tes & file berubah → terbit → pengguna coba.

Gagal: naik satu tingkat reasoning (Codex medium→high, Neon medium→high). Masih gagal di tingkat tertinggi → Claude turun tangan.

| # | Tahap | Dikerjakan | Review | Selesai bila |
|---|---|---|---|---|
| 0 | Fondasi | Claude | pengguna | Spesifikasi, referensi, kerangka, aturan agen disetujui |
| 1 | Mesin agen | Codex `gpt-6.2-sol` high | Antigravity `gemini-4-neon-medium` | Lihat T1 |
| 2 | Chat dasar (rilis pertama) | Antigravity `gemini-4-neon-medium` | Codex `gpt-6.2-sol` medium | Lihat T2 |
| 3 | Penyimpanan SQLite | Codex `gpt-6.2-sol` high | Antigravity `gemini-4-neon-medium` | Riwayat bertahan setelah app ditutup; migrasi teruji |
| 4 | Sidebar dan proyek | Antigravity `neon-medium` (UI) + Codex `sol` medium (logika) | saling review | Cari, pin, proyek dengan folder/izin/default model |
| 5 | Kecerdasan | Antigravity `gemini-4-neon-high` | Claude Code Opus 5.5 | Memori bersama tersinkron ke 3 agen; ganti agen + ringkasan; pindah saat limit |
| 6 | Panel kanan | Antigravity `gemini-4-neon-medium` | Codex `gpt-6.2-sol` high (keamanan) | 4 tab berfungsi; iframe artifact terisolasi |
| 7 | Tambahan | campuran | – | Pengelola MCP, skill, dan plugin untuk 3 agen (tanpa remote agent, keputusan pengguna 15-12-2026); terbitkan ke claude.ai |
| – | Perbaikan kecil | Codex `gpt-6.2-sol` medium | – | – |

## Status (per 15-12-2026)

| # | Status |
|---|---|
| 0 | ✅ Selesai |
| 1 | ✅ Selesai — `bun test` 183 lulus; tes live (`STASIUN_LIVE=1`) 3/3 lulus: Claude, Codex, Antigravity menjawab, melanjutkan sesi, dan berhenti |
| 2 | ✅ Selesai — mode bridge dan fake berjalan |
| 3 | ✅ Selesai — migrasi `001_init`, `002_sidebar` |
| 4 | ✅ Selesai — cari, sematkan (pin), proyek dengan folder dan default model |
| 5 | ⏸️ Ditunda (keputusan pengguna) |
| 6 | ✅ Berfungsi — 4 tab; perbaikan lanjutan di `docs/BACKLOG.md` |
| 7 | ⬜ Belum dimulai |

Artifact terbit: versi `1797304175-6b37`. Pekerjaan berikutnya: `docs/BACKLOG.md` (14 poin), lalu tahap 7. Perbarui tabel ini setiap tahap atau poin backlog selesai.

## T1 — Mesin agen (Codex)

File: `src/platform/contract.js` (sudah ada, jangan ubah tanpa alasan tertulis), `src/platform/node.js`, `src/platform/fake.js`, `src/core/agents/{common,claude,codex,agy}.js`, `src/core/agents/models.js`, `dev/bridge.js`, `src/platform/bridge.js`, `tests/agents/*.test.js`, `docs/reference/cli-samples/*` (tambahan).

1. Rekam contoh keluaran tambahan tiap CLI: tugas yang membaca file, menjalankan perintah, mengedit file, dan yang gagal (model salah, folder tak ada). Simpan dipotong ke `cli-samples/`, perbarui `cli-protocols.md`.
2. Platform Node (`src/platform/node.js`) yang memenuhi kontrak memakai `child_process`/`fs`.
3. Adapter per agen → `AgentEvent` (SPEC §4): sesi, teks bertahap, langkah, usage, limit, error, done; stop; resume; preset izin; model & reasoning.
4. `listModels()` per agen (SPEC §5).
5. `dev/bridge.js` + `src/platform/bridge.js`: server `127.0.0.1` dengan token, menyajikan folder proyek + WebSocket ke platform Node.
6. Tes: unit tes parser dengan `cli-samples` (tanpa jaringan) + tes integrasi opsional `STASIUN_LIVE=1 bun test` yang memanggil CLI asli dengan model termurah.

Selesai bila: `bun test` hijau; tes live lulus untuk 3 agen (jawab, resume ingat pesan sebelumnya, stop menghentikan proses dalam 5 dtk, ID sesi tersimpan).

## T2 — Chat dasar (Antigravity)

File: `index.html`, `src/ui/*`, `src/app.js`, `styles/*.css`.

Tata letak SPEC §9 tanpa panel kanan dan tanpa penyimpanan (state di memori). Kotak pesan dengan pemilih agen/model/reasoning/preset izin, teks jawaban bertahap, label agen·model, langkah dilipat, tombol stop, tampilan pasang/buka app saat di luar jendela app, ikon app di canvas, tema terang/gelap. Berjalan di 3 mode platform: desktop, bridge, fake.

Selesai bila: di mode bridge, chat dengan ketiga agen berjalan dan balasan kedua melanjutkan sesi yang sama; di mode fake UI bisa dicoba tanpa CLI; review keamanan tampilan (tidak ada `innerHTML` dengan data mentah).
