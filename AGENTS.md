# Aturan untuk agen yang mengerjakan StasiunAI

Kamu (Codex, Antigravity, atau Claude Code) sedang membangun StasiunAI. Baca dulu:
1. `docs/SPEC.md` — apa yang dibangun dan keputusan yang sudah final.
2. `docs/STAGES.md` — tahap yang sedang dikerjakan dan kriteria selesainya.
3. `docs/reference/` — API app desktop, protokol CLI, aturan halaman artifact.

## Aturan kerja
- Kerjakan **hanya** tugas dan file yang disebut di instruksi tugasmu. Jangan mengubah `docs/SPEC.md`, `docs/STAGES.md`, `src/platform/contract.js`, atau file tahap lain kecuali diminta; kalau menurutmu perlu, tulis usulannya di laporan akhir.
- Jangan commit, push, membuat branch, atau memasang dependensi global. Dependensi dev lokal hanya lewat `bun add -d` dan sebutkan di laporan.
- JavaScript biasa (ES modules), tanpa build, tanpa TypeScript. Tipe lewat JSDoc. File < ~400 baris, satu tanggung jawab per file. Nama dan komentar kode dalam bahasa Inggris; teks UI dalam Bahasa Indonesia.
- Kode app tidak boleh memanggil `claude.use(...)` di luar `src/platform/desktop.js`.
- Data dari agen, file, atau DB tidak pernah menjadi markup: pakai `textContent`, atau DOMPurify untuk Markdown/HTML. Tidak ada `innerHTML` dengan data mentah, `eval`, atau `new Function`.
- Proses: selalu `spawn` dengan array argumen dan path absolut, tanpa shell. SQL: nilai selalu lewat `.parameter set`, tidak pernah disambung ke string SQL.
- Jangan pernah menulis di luar folder proyek dan `~/.stasiunai/` (tes memakai folder sementara). Jangan membaca atau mencetak isi file kredensial (`auth.json`, `oauth_creds.json`, `.env`).
- Tes: `bun test`. Tes yang memanggil CLI asli hanya berjalan dengan `STASIUN_LIVE=1`.

## Laporan akhir (wajib, ringkas)
1. Apa yang dikerjakan (≤ 5 butir).
2. Daftar file dibuat/diubah.
3. Hasil `bun test` (jumlah lulus/gagal) dan cara mengujinya manual.
4. Hal yang belum selesai, asumsi, atau usulan perubahan spesifikasi.
