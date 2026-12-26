# Aplikasi macOS (beta)

Beta ini ditandatangani secara ad-hoc dan belum dinotarisasi Apple. Persyaratannya macOS 14 atau lebih baru. Antarmuka dan siklus hidupnya belum diuji di versi yang lebih lama.

## Memasang

1. Pilih `.dmg` sesuai Mac: `aarch64` untuk Apple Silicon, `x64` untuk Intel. Cek di menu Apple → **Tentang Mac Ini**.
2. Tutup StasiunAI versi artifact. Versi yang terbit sebelum #213 belum mengenal kunci data, jadi kedua aplikasi jangan dibuka bersamaan.
3. Buka `.dmg`, lalu seret **StasiunAI** ke **Applications**.
4. Buka StasiunAI. macOS akan menolaknya karena belum dinotarisasi. Pilih **Selesai**.
5. Buka **Pengaturan Sistem → Privasi & Keamanan**, gulir ke bagian Keamanan, lalu pilih **Buka Saja** untuk StasiunAI. Langkah ini perlu diulang setelah memasang versi baru.

Pasang hanya `.dmg` dari repositori ini atau hasil build sendiri. Saat agen membuka folder seperti Desktop atau Documents, macOS dapat meminta izin atas nama StasiunAI.

Pembukaan pertama memakai data yang ada di `~/.stasiunai/` dan menyimpan salinannya di `~/.stasiunai/stasiunai.before-tauri.db`. Tema, bahasa, lebar panel, dan folder terbaru kembali ke nilai awal satu kali. Rinciannya ada di [siklus hidup aplikasi Tauri](desktop-api.md#siklus-hidup-aplikasi-tauri).

## Membangun

Perlu Bun, Rust, dan Command Line Tools Xcode.

```sh
bun install
bun run build:app
```

Perintah ini membuat `.dmg` untuk arsitektur Mac yang dipakai di `src-tauri/target/release/bundle/dmg/`. Setelah itu aplikasi disalin dari `.dmg` ke folder sementara, tanda tangan serta arsitekturnya diperiksa, dan aplikasinya dijalankan dengan home sementara.

## CI dan rilis

Workflow [macOS app](../../.github/workflows/app.yml) menjalankan tes Rust, uji kontrak WKWebView, dan build `.dmg` di runner Apple Silicon dan Intel. Hasilnya tersimpan 14 hari sebagai artifact workflow.

Untuk menyiapkan rilis, samakan versi di `package.json`, `src-tauri/Cargo.toml`, dan `src-tauri/tauri.conf.json`, lalu push tag `v<versi>`. Workflow membuat **draf** prarilis berisi kedua `.dmg` dan `SHA256SUMS`. Penerbitannya dilakukan manual di GitHub.

Belum tersedia: tanda tangan Developer ID, notarisasi, dan pembaruan otomatis.
