# MCP Apps dan paket MCPB

Konektor Streamable HTTP (`http://` atau `https://`) dan stdio dapat menyediakan tampilan interaktif. Jika alat yang dipanggil agen menunjuk ke sumber `ui://` bertipe `text/html;profile=mcp-app`, StasiunAI menampilkan hasilnya di bawah langkah alat. Hasil teks tetap tersedia saat tampilan gagal dimuat. Tampilan dapat dipindahkan ke panel kanan, layar penuh, dan kembali ke chat tanpa mengulang pemanggilan alat. Host mengiklankan `inline` dan `fullscreen`. Permintaan `pip` dijawab dengan mode yang sedang aktif. Tombol layar penuh disembunyikan jika tampilan mendeklarasikan `availableDisplayModes` tanpa `fullscreen`.

Host mengirim tema, variabel warna dan huruf standar (`styles.variables`), serta ukuran wadah saat inisialisasi. Perubahan berikutnya dikirim lewat `ui/notifications/host-context-changed` dan hanya memuat bagian yang berubah.

Tab **Aplikasi** di panel kanan memuat pintasan dari konektor aktif dan tepercaya pada lingkup yang sedang dibuka. **Tambah pintasan** menampilkan alat yang memiliki tampilan. Saat pintasan dibuka, isi formulir bila diperlukan, lalu pilih **Jalankan** untuk memanggil konektor langsung. Membuka riwayat memulihkan hasil yang sudah disimpan. Pemanggilan alat baru dari tampilan memerlukan sesi konektor asal yang masih hidup beserta izinnya.

## Paket lokal

Di **Plugin**, pilih lokasi, lalu **Tambahkan** → **Pasang paket MCPB…**. Pilih arsip `.mcpb` dari disk dan tinjau identitas paket, runtime, berkas utama, lokasi, serta konfigurasi sebelum memilih **Izinkan dan pasang**. Persetujuan mengizinkan server paket berjalan sebagai proses lokal dengan akses pengguna. Gunakan paket yang sumbernya dipercaya. Runtime yang didukung ialah Node.js dan Python yang sudah terpasang, serta biner yang disertakan paket. Paket `uv` yang perlu mengunduh dependensi belum didukung.

Menu paket memuat **Edit**, **Perbarui dari file…**, **Nonaktifkan**, dan **Hapus**. Pembaruan memerlukan arsip untuk paket yang sama. Versi atau konfigurasi pengganti diuji sebelum dipakai. Menonaktifkan atau menghapus konektor mengakhiri sesinya. Tindakan dari tampilan lama akan ditolak.

## Server bawaan `stasiunai-browser`

Setiap giliran Claude Code, Codex, dan Antigravity di aplikasi Tauri mendapat server bawaan yang terhubung ke Browser milik chat itu. Server ini tidak dipasang pada mode baca-saja dan pada Browser berbasis iframe.

| Alat | Fungsi |
| --- | --- |
| `browser_open` | Membuka atau memuat ulang alamat |
| `browser_read` | Membaca teks, kontrol formulir, dan tautan |
| `browser_screenshot` | Mengambil gambar bagian halaman yang terlihat |
| `browser_console` | Membaca error console, exception, dan resource yang gagal dimuat |
| `browser_click` | Mengeklik elemen HTML pertama yang cocok dengan selector CSS |
| `browser_type` | Mengganti teks input atau textarea dan memicu event input serta change. Kolom password dikecualikan |
| `browser_scroll` | Menggulir halaman atau elemen sejauh y piksel. Nilai negatif menggulir ke atas |
| `browser_wait` | Menunggu elemen terlihat selama 5 detik secara bawaan, maksimal 15 detik |
| `browser_resize` | Memilih ukuran HP (`phone`, maksimal 390 × 844 sesuai ruang panel) atau ukuran panel (`panel`) |

Selector dari `browser_read` berlaku di dokumen utama. Klik memakai JavaScript sehingga sebagian aksi yang memerlukan interaksi fisik bisa ditolak oleh WebKit. Ukuran HP hanya mengubah luas tampilan dan kembali ke ukuran panel saat akses berakhir.


- Server lokal boleh dibuka langsung. Situs lain, termasuk tujuan redirect dan link, memerlukan izin pengguna. Izin berlaku per chat dan hilang saat aplikasi ditutup.
- Akses dimulai pada pemanggilan alat pertama dan berakhir bersama giliran. **Ambil alih** mengakhirinya saat itu juga.
- Batas akses diperiksa di `src/core/agent-browser/access.ts` dan sekali lagi di `src-tauri/src/browser_agent.rs`.
- Cookie tidak dibaca dan nilai kolom rahasia disembunyikan. Screenshot ditolak bila kolom rahasia tampil sebagai teks biasa. Isi halaman dikirim di antara penanda data.
- Halaman yang sudah dilepas dari pool dimuat ulang, dan agen diberi tahu bahwa keadaannya bisa berubah.

## Server bawaan `stasiunai-device`

Giliran agen mendapat server ini bila proyeknya memilih emulator atau TinyDroid di panel **Perangkat**. HP yang tersambung lewat USB tidak diberikan kepada agen, dan mode baca-saja tidak mendapat server ini.

| Alat | Fungsi |
| --- | --- |
| `device_status` | Menampilkan perangkat, kesiapan, dan ukuran layar |
| `device_open_expo` | Membuka server Expo di Expo Go. Expo Go dipasang bila belum ada dan diperbarui bila SDK-nya lebih lama. Versi yang lebih baru tidak diturunkan karena datanya tidak cocok |
| `device_screenshot` | Mengambil gambar layar |
| `device_read` | Membaca teks dan kontrol beserta posisinya |
| `device_tap` | Mengetuk posisi dalam piksel perangkat |
| `device_type` | Mengetik teks ASCII di kolom yang aktif |
| `device_swipe` | Menggeser layar |
| `device_key` | Menekan tombol kembali, beranda, enter, hapus, atau aplikasi terakhir |
| `device_logs` | Membaca baris error terbaru dari logcat |

- Akses berlaku untuk perangkat yang dipilih saat giliran dimulai. **Ambil alih** atau penggantian perangkat menghentikannya sebelum perintah berikutnya.
- Isi layar dan log dikirim di antara penanda data, dan rahasia yang dikenali disembunyikan. Screenshot tidak disamarkan.
- TinyDroid menolak ketukan, ketikan, dan pembacaan layar oleh alat di aplikasi versi rilis, termasuk Expo Go. Di sana agen hanya bisa membuka aplikasi, mengambil screenshot, dan membaca log. Pengguna tetap bisa mengetuk layar di panel.

## Matriks uji adapter

| Jalur | stdio | Streamable HTTP |
| --- | --- | --- |
| Claude Code | Fixture event | Fixture event |
| Codex app-server | Fixture event | Fixture event |
| Codex exec | Fixture event | Fixture event |
| Antigravity ACP | Fixture event | Fixture event |

`tests/core/mcp-turn.test.ts` menguji identitas langkah, pemanggilan tunggal saat giliran diputar ulang, pembatalan, dan dua pemanggilan berargumen sama. Matriks menjalankan server stdio lokal. HTTP memakai respons fixture melalui pengganti `curl`, dan tes adapter mengganti soket relay dengan pipa di dalam proses. `tests/core/mcp-session.test.ts` dan `tests/core/mcp-hub.test.ts` juga memiliki kasus loopback dan relay Unix sungguhan. `tests/ui/mcp-apps.test.ts` menguji panel, layar penuh, pintasan, izin, dan pembukaan riwayat dengan DOM fixture. `tests/core/mcpb-install.test.ts` menguji proses pemasangan, konfigurasi, pembaruan, dan penghapusan paket lokal.

## Uji manual pada macOS

1. Siapkan dua versi paket dan jalankan server HTTP lokal. Gunakan direktori sementara dan log yang hanya berisi data uji.

   ```sh
   fixture_dir="$(mktemp -d /tmp/stasiun-mcp-apps.XXXXXX)"
   bun tests/fixtures/mcp-apps/package.ts "$fixture_dir/tabel-uji.mcpb" 1.0.0
   bun tests/fixtures/mcp-apps/package.ts "$fixture_dir/tabel-uji-update.mcpb" 1.1.0
   printf '%s\n' "$fixture_dir"
   MCP_TEST_LOG="$fixture_dir/http.log" bun tests/fixtures/mcp-apps/http.ts
   ```

2. Tambahkan URL yang dicetak sebagai konektor `tabel-http`. Untuk memeriksa HTTPS, gunakan fixture yang sama di belakang endpoint HTTPS uji dengan sertifikat tepercaya. Pasang `tabel-uji.mcpb` dan isi **Berkas catatan** dengan path absolut `$fixture_dir/stdio.log` dari langkah pertama. Gunakan token bohongan jika mengisi konfigurasi sensitif.
3. Untuk Claude Code, Codex, dan Antigravity, aktifkan satu konektor fixture pada satu waktu dan minta agen menjalankan `show_rows` sekali dengan `id` yang unik. Periksa bahwa langkah alat, tabel, dan jawaban akhir terlihat. Jalankan juga `plain_text` untuk memeriksa hasil alat tanpa UI. Ulangi untuk setiap transport. Pengujian CLI otomatis yang memakai proses asli memerlukan `STASIUN_LIVE=1` dan akun uji yang sudah siap.
4. Filter tabel, pindah ke panel dan layar penuh, lalu kembali ke chat. Periksa di log bahwa perpindahan tampilan dan pembukaan riwayat tidak menambah pemanggilan `show_rows`. Tambahkan dan jalankan pintasan dari tab **Aplikasi**. Nonaktifkan konektor dan pastikan filter serta pintasan ditolak. Aktifkan kembali, perbarui paket ke v1.1.0, lalu hapus paket lewat menu **Plugin**. Hentikan server HTTP fixture dari terminal setelah selesai.
5. Jalankan `bun dev/tauri-contract.ts` untuk menguji iframe di WKWebView, termasuk batas akses ke host dan permintaan jaringan. Jalankan `bun run typecheck` serta `cargo test --locked --offline --manifest-path src-tauri/Cargo.toml preview::tests` untuk pemeriksaan tipe dan kebijakan preview.

## Referensi protokol

- [MCP Apps](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)
- [Transport MCP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [Manifest MCPB](https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md)
