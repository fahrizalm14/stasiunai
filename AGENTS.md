# Aturan untuk agen yang mengerjakan StasiunAI

Baca [README.md](README.md), [spesifikasi](docs/SPEC.md), dan [tahap pembangunan](docs/STAGES.md). Gunakan [backlog](docs/BACKLOG.md) untuk status pekerjaan. Rujuk [kontrak desktop](docs/reference/desktop-api.md), [protokol CLI](docs/reference/cli-protocols.md), atau [aturan halaman artefak](docs/reference/artifact-rules.md) sesuai tugas.

## Batas pekerjaan

- Kerjakan tugas yang diminta beserta file yang langsung diperlukan. Perubahan spesifikasi, tahapan, atau `src/platform/contract.ts` memerlukan permintaan eksplisit. Catat usulan di laporan akhir.
- Commit, push, dan pembuatan branch memerlukan permintaan eksplisit. Pertahankan perubahan lokal pengguna. Instalasi dependensi global dilarang. Tambahkan dependensi dev lokal lewat `bun add -d` dan catat di laporan.
- Proyek sedang bermigrasi bertahap ke TypeScript ([tahap migrasi](docs/STAGES.md#migrasi-typescript-dan-tauri)). Tulis file baru dalam TypeScript strict. File `.js` yang ada tetap JavaScript dengan tipe JSDoc sampai foldernya dikonversi lewat tugas migrasi. Daftarkan folder yang selesai dan file TypeScript baru di luar folder itu ke `STRICT_PATHS` di `dev/typecheck.js`, dan jaga `bun run typecheck` tetap bersih. Usahakan satu tanggung jawab dan kurang dari sekitar 400 baris per file. Gunakan nama dan komentar kode dalam bahasa Inggris serta teks UI dalam Bahasa Indonesia.

## Kontrak implementasi

- Panggilan `claude.use(...)` hanya ada di `src/platform/desktop.ts`. Jalankan proses melalui platform dengan path absolut, array argumen, dan shell dimatikan. Ikat nilai SQL lewat `.parameter set`.
- Perlakukan keluaran CLI, file, dan SQLite sebagai data. Gunakan `textContent` atau Markdown/HTML yang disanitasi DOMPurify. Hindari `innerHTML` untuk data mentah, `eval`, dan `new Function`.
- Normalisasikan event Claude Code, Codex, dan Antigravity di adapter. Pertahankan identitas dan urutan langkah saat status berubah. Work Block membaca langkah yang sama dengan riwayat chat. Jaga agar jawaban akhir dan checklist tetap terlihat.
- Batasi penulisan ke folder proyek dan `~/.stasiunai/`, dengan pengecualian folder temporer untuk tes. Simpan file hasil yang dipakai proyek di folder proyek serta salinan dan data aplikasi di `~/.stasiunai/`. Jangan baca atau cetak file kredensial seperti `auth.json`, `oauth_creds.json`, atau `.env`.

## Verifikasi dan laporan

Jalankan `bun run typecheck` dan `bun test`. Tes yang memanggil CLI asli hanya berjalan dengan `STASIUN_LIVE=1`. Untuk Work Block, uji keluaran ketiga adapter, termasuk pembaruan saat streaming dan pembukaan riwayat. Jika ada beberapa langkah kerja, buat daftar rencana singkat dan perbarui progresnya.

Laporan akhir memuat maksimal lima butir ringkasan pekerjaan, daftar file yang dibuat atau diubah, jumlah tes lulus/gagal, cara uji manual, dan batas verifikasi yang masih berlaku.
