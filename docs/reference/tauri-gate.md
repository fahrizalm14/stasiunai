# Hasil gerbang Tauri (tahap 1)

Diuji 25 Desember 2026 dengan prototipe sekali pakai (sudah dihapus; kodenya ada di riwayat Git pada `37f9903`, folder `prototypes/tauri`): Tauri 2.13.1, macOS 14.8.9 Intel, WebKit sistem 19618 (setara Safari 17.6). App dibuka lewat LaunchServices dengan PATH bawaan Finder dan home tiruan.

**Hasil: kedua syarat gerbang lulus.** Isolasi iframe dan giliran ketiga CLI terbukti, dengan syarat lanjutan di bawah.

## Isolasi iframe

Setiap halaman mencoba globals Tauri, akses parent, `postMessage`, dan `fetch` ke IPC, membaca file app, popup, serta navigasi jendela utama. Panggilan dari jendela utama dipakai sebagai kontrol positif.

| Frame | Tanpa kunci IPC | Kunci IPC sengaja dibocorkan |
|---|---|---|
| `srcdoc` (pratinjau sekarang, CSP longgar) | Ditolak | Ditolak |
| `preview://` (CSP ketat) | Ditolak | **Tembus** lewat `postMessage` |
| Tab Browser, `http://localhost` | Ditolak | Ditolak oleh ACL |

- Handler pesan WebKit terlihat dari semua iframe. Kunci IPC acak per sesi adalah penghalang utamanya. Frame tidak bisa membaca kunci itu dalam uji ini.
- Tauri menganggap skema khusus seperti `preview://` sebagai asal lokal, sehingga ACL tidak menjadi lapisan kedua di sana. Server `127.0.0.1` memberi lapisan itu.
- Dengan CSP longgar, halaman localhost dapat memuat app ke dalam iframe-nya. CSP ketat (`frame-src` tanpa `tauri:`) memblokirnya.

## Pratinjau dan CSP

- HTML ber-skrip lewat `srcdoc` **tidak jalan** dengan CSP ketat karena mewarisi CSP app. Lewat `preview://` dengan CSP sendiri, skripnya jalan.
- `http://localhost` jalan di tab Browser dengan CSP ketat.
- Popup ditolak dan sampai ke `on_new_window`. Tautan "buka di browser" harus ditangani di sana.

## CLI dengan PATH Finder

| CLI | Jawab | Resume | Stop | Waktu berhenti |
|---|---|---|---|---|
| Claude Code | Lulus | Lulus | Lulus, di tengah teks | 0,9 dtk |
| Codex | Lulus | Lulus | Lulus, sebelum teks muncul | 2,2 dtk |
| Antigravity | Lulus | Lulus | Lulus, di tengah teks | 0,2 dtk |

Tidak ada proses tersisa di grup proses setelah stop. Uji ulang jawaban dan dua uji stop Antigravity pertama terhalang kuota; stop lulus dengan model `claude-opus-5-5-low`. Adapter melaporkan pesan kuota itu sebagai jawaban sukses.

`gh`, `node`, `npm`, dan `bun` tidak ditemukan dengan PATH Finder. Dengan PATH dari shell login semuanya ditemukan, tetapi membacanya memakan 5,7 detik saat mesin sibuk.

## UI di WKWebView

- Satu giliran penuh lewat composer jalan: lampiran drop, Work Block, rencana, tabel, blok kode, dan Pengaturan, tanpa galat JavaScript atau CSP. Event drop dibuat oleh skrip.
- `@starting-style` didukung.
- `interpolate-size` dan `content-visibility` tidak didukung. Animasi buka-tutup tidak tampil dan percakapan panjang kehilangan optimasi render.
- `app-region` tidak didukung, jadi area seret jendela perlu `data-tauri-drag-region`.
- `scrollbar-gutter` tidak didukung. Tata letak bisa bergeser saat scrollbar muncul.

## Performa

| Ukuran | Tauri | Chrome 159 |
|---|---|---|
| Pembaruan Markdown, jawaban 2.000 karakter (median) | 28 ms | 35 ms |
| 8.000 karakter | 78 ms | 66 ms |
| 20.000 karakter | 236 ms | 122 ms |

- UI siap dalam 1,8–1,9 detik (lima kali buka).
- Jejak memori saat baru dibuka: 42 MB host, 65 MB WebContent, 3 MB Networking.
- 20.000 baris keluaran proses diterima utuh dalam 0,11–0,16 detik.
- Chrome dipakai sebagai pembanding. Versi artifact tidak diukur karena sesi pengujian berjalan di dalamnya dan prosesnya bercampur dengan Claude Desktop.

## Syarat untuk tahap berikutnya

1. Pindahkan pratinjau HTML dari `srcdoc` ke asal terpisah dengan CSP sendiri, sebaiknya server `127.0.0.1`.
2. Pertahankan CSP ketat dan daftar perintah native yang dibatasi.
3. Baca PATH shell login di latar belakang dan simpan hasilnya.
4. Ganti area seret jendela dan tangani tautan eksternal.
5. Render Markdown secara bertahap untuk jawaban panjang.

## Belum diuji

Seret jendela dan drop file dari Finder dengan mouse, terminal PTY, macOS versi lain, Apple Silicon, serta app yang ditandatangani dan dinotarisasi.
