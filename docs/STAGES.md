# Tahap pembangunan

Status ini mengikuti implementasi di repositori. Versi desktop yang terbit dan cakupan uji perangkat ditinjau secara terpisah.

| Tahap | Status | Kriteria selesai |
|---|---|---|
| 0 · Fondasi | Selesai | Kontrak platform, spesifikasi, dan aturan halaman disepakati. |
| 1 · Mesin agen | Selesai | Claude Code, Codex, dan Antigravity menjawab, resume, dan bisa dihentikan. Adapter punya fixture JSONL dan tes opt-in untuk CLI asli. |
| 2 · Chat | Selesai | Chat streaming mendukung ketiga agen. Work Block melipat narasi dan langkah, jawaban akhir tetap terlihat, dan riwayat dapat dirender kembali. Mode bridge dan demo tersedia. |
| 3 · Penyimpanan | Selesai | Migrasi 1–21 menangani riwayat, langkah kerja per baris, FTS5, sesi agen, Artefak, worktree, izin chat, commit dasar, serta izin jaringan dan MCP dalam antrean. Pengaturan SQLite juga menyimpan catatan penggunaan tugas internal. |
| 4 · Sidebar dan proyek | Selesai | Chat dapat dicari, disematkan, dipindah, diarsipkan, atau dihapus. Folder dan default model dapat diatur per proyek. |
| 5 · Instruksi, Memori, dan handoff | Selesai untuk alur saat ini | Instruksi berversi, memori lintas agen, ringkasan pindah agen, pilihan lanjut saat limit, dan mode ekstraksi Mati/Saran/Otomatis tersedia. |
| 6 · Panel ruang kerja | Selesai untuk alur saat ini | Peluncur menyediakan sepuluh alat ruang kerja, termasuk Git Graph, Issue, Browser, Background Task, dan Side chat. Rencana diperbarui saat streaming dan versi teks Artefak dapat dibuka setelah restart. Uji editor dokumen pada aplikasi terpasang masih terbuka. |
| 7 · Pengelolaan CLI lanjutan | Tersedia di repositori. Verifikasi desktop terbuka. | Pengelolaan izin, MCP, skill, plugin, dan persetujuan per aksi tersedia sesuai kemampuan CLI. Rincian dukungan dan uji live yang tersisa ada di [backlog](BACKLOG.md). |
| 8 · Worktree per percakapan | Selesai untuk alur saat ini | Pemicu antrean folder sibuk, kebijakan proyek `ask`/`auto`, `.worktreeinclude`, bawa perubahan lokal, perintah setup, catatan konteks untuk sesi baru, panel mengikuti folder worktree setelah restart, serta aksi Handoff/Branch/Commit/PR dengan deteksi konflik tersedia. Worktree bertahan sampai chat diarsipkan, lalu worktree bersih dihapus dan worktree berubah di-snapshot. Batas 15 worktree dan pemulihan lewat `restoreWorktree` tersedia (terverifikasi lewat tes fixture). |

## Migrasi TypeScript dan Tauri

Rencana lengkap ada di [issue #179](https://github.com/fahrizalm14/stasiunai/issues/179). Setiap tahap digabung lewat PR terpisah dan `main` tetap bisa dijalankan.

| Tahap | Status | Kriteria selesai |
|---|---|---|
| 0 · Persiapan TypeScript | Selesai | `bun run typecheck` memeriksa `src/` (tanpa `src/vendor`) dan `dev/` tanpa error dalam mode non-strict, dan CI menjalankan typecheck serta tes. `tests/` belum diperiksa. |
| 1 · Gerbang Tauri | Lulus pada prototipe | Gerbang isolasi iframe dan jawab/resume/stop ketiga CLI lulus dengan syarat lanjutan. Lingkungan, temuan, dan persyaratan lanjutan dicatat di [hasil gerbang Tauri](reference/tauri-gate.md). |
| 2 · Build dan aset lokal | Selesai di repositori | Bun menghasilkan `dist/` dengan dependensi UI lokal dan bridge menyajikan hasil build. Uji ulang pemasangan artifact masih terbuka. |
| 3 · Migrasi ke TypeScript | Selesai | `src/` (di luar `src/vendor`), `dev/`, `scripts/`, dan `tests/` memakai TypeScript dengan `strict: true`; `allowJs` dan `checkJs` telah dihapus. `bun run typecheck` menjalankan `tsc` langsung. |
| 4 · Platform Tauri | Selesai di repositori | `src/platform/tauri.ts` dan host Rust lulus kontrak yang sama dengan platform Node. Trash asli, notifikasi, badge Dock, menu, tautan eksternal, drop file, dan area seret masih perlu uji manual. |
| 5 · Siklus hidup dan data | Selesai di repositori | Giliran bertahan saat jendela ditutup dan UI dimuat ulang, keluar meminta konfirmasi, satu aplikasi per folder data, dan database dicadangkan sebelum pembukaan pertama. Rincian ada di [siklus hidup aplikasi Tauri](reference/desktop-api.md#siklus-hidup-aplikasi-tauri). Giliran CLI asli di aplikasi Tauri belum diuji. |
| Berikutnya (Tahap 6) | Mengikuti rencana migrasi | Rilis aplikasi macOS. Cara menjalankan aplikasi saat ini ada di [README](../README.id.md#menjalankan-stasiunai). |

## Verifikasi

- Jalankan `bun test` untuk parser, Work Block, penyimpanan, handoff, Memori, dan panel kanan.
- Jalankan `bun run test:live` untuk alur jawab/resume/stop serta rencana dan Artefak dengan ketiga CLI asli. Tes ini memakai kuota akun.
- Uji Work Block dengan rekaman `claude-edit.jsonl`, `codex-edit.jsonl`, dan `agy-edit.jsonl` dari [fixture CLI](reference/cli-samples/).
- Sebelum terbit, coba build terbaru di aplikasi desktop terpasang. Daftar pemeriksaan yang masih terbuka ada di [backlog](BACKLOG.md).

Versi artifact yang tercatat pada catatan rilis sebelumnya adalah `1797304175-6b37`. Status tabel di atas menggambarkan repositori, sedangkan cakupan rilis desktop diperiksa saat penerbitan.
