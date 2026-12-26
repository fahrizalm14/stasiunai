# Rencana fitur StasiunAI

Dokumen ini mencatat rancangan dan kriteria penerimaan. Untuk perilaku yang tersedia saat ini, lihat [spesifikasi](SPEC.md) dan [backlog verifikasi](BACKLOG.md).

## 1. Tugas latar dan antrean persisten

Host artifact desktop menghentikan proses saat jendela ditutup atau dimuat ulang. Pada mode bridge, UI dapat mengadopsi kembali giliran berantre selama proses host masih hidup. Batas adopsi dijelaskan di [kontrak desktop dan bridge](reference/desktop-api.md#sesi-bertahan-bridge-dan-background-task).

- Pengguna dapat pindah chat saat agen bekerja dan memantau semua tugas dari sidebar. Tampilkan status, tautan ke chat asal, dan aksi **Hentikan**. Streaming, Work Block, Rencana, jawaban akhir, dan Artefak mengikuti chat asal. Gunakan izin notifikasi desktop yang sudah tersedia untuk memberi tahu pengguna saat tugas selesai.
- Simpan prompt, lampiran, agen, model, izin, dan identitas folder kerja di SQLite saat pengguna mengirim. Ambil ID sesi saat tugas mulai agar pesan berikutnya memakai sesi dari giliran sebelumnya. Jalankan FIFO per chat, dengan satu tugas aktif per chat dan folder kerja. Chat di folder lain dapat memakai slot yang tersedia. Pengguna dapat membatalkan pesan yang masih mengantre.
- Catat awal giliran dan perubahan status antrean dalam satu transaksi. Setelah aplikasi dibuka kembali, tampilkan giliran yang sedang berjalan saat penutupan sebagai **Terputus**. Pertahankan pesan yang belum mulai dan tunggu pengguna memilih **Lanjutkan antrean**. Jalankan ulang giliran yang mungkin sudah mengubah file hanya melalui aksi pengguna.

**Kriteria penerimaan.** Dua pesan di chat yang sama berjalan berurutan. Chat lain di folder berbeda tetap bisa berjalan. Pindah chat, klik kirim ganda, dan muat ulang aplikasi masing-masing menjaga agar eksekusi dan riwayat tercatat satu kali per kiriman.

[Kontrak desktop](reference/desktop-api.md) · [Alur giliran](../src/ui/turns.js)

## 2. Pertanyaan interaktif

- Tampilkan kartu **Butuh jawaban** di chat dengan pilihan atau isian bebas. Simpan pertanyaan, status, dan jawaban agar kartu tersedia setelah pindah chat atau buka ulang. Saat menunggu, tugas melepas slot agen dan antrean chat terkait tertahan. Setelah dijawab, lanjutkan sesi yang sama dengan jawaban pengguna sebelum mengambil pesan biasa berikutnya.
- Uji format pertanyaan terstruktur di akhir giliran pada Claude Code, Codex, dan Antigravity, mengikuti pola cadangan Rencana. Parser menerima blok valid dari pesan agen dan menampilkan blok yang gagal diparse sebagai teks.
- Uji dukungan interaktif di tengah giliran per adapter. Gunakan [protokol CLI](reference/cli-protocols.md#jalur-runtime-saat-ini) untuk membedakan dukungan input di setiap jalur. Jalur persetujuan alat dan alur pertanyaan pengguna punya kriteria uji tersendiri.

**Kriteria penerimaan.** Pertanyaan di chat A tetap bisa dijawab setelah aplikasi dibuka ulang, chat B tetap berjalan, dan pengiriman jawaban dua kali hanya menghasilkan satu giliran lanjutan.

[Protokol CLI](reference/cli-protocols.md) · [Runtime agen](../src/core/agents/common.js) · [Codex App Server](https://learn.chatgpt.com/docs/app-server#toolrequestuserinput)

### Pemulihan saat izin memblokir tugas

Jika adapter dapat memastikan bahwa penolakan izin menghalangi hasil yang diminta, tampilkan status **Terblokir oleh izin** dan kartu pemulihan di chat. Sebutkan tindakan dan lokasi yang terblokir, misalnya “Codex tidak bisa menyimpan file ini karena folder proyek hanya bisa dibaca.” Simpan jawaban akhir dan checklist di chat. Tampilkan log mentah dan penggunaan token di detail yang dapat dibuka. Jika agen berhasil mencapai hasil melalui langkah lain, catat penolakan pada langkah terkait dan pertahankan status tugas **Selesai**.

| Sumber pembatasan yang terkonfirmasi | Aksi di kartu |
| --- | --- |
| Preset agen **Hanya baca**, dan platform mengizinkan penulisan ke folder proyek | **Ubah izin dan coba lagi** membuka pemilih izin dengan saran **Edit di folder**. Tampilkan folder yang akan diberi akses. Setelah pengguna mengonfirmasi, jalankan prompt dan lampiran asli dengan izin baru untuk percobaan itu. |
| Izin desktop dapat diubah oleh pengguna | **Kelola izin** membuka pengaturan izin desktop. Setelah pengguna kembali, periksa status izin sebelum menawarkan **Coba lagi**. |
| Kebijakan sesi atau host memblokir penulisan | Jelaskan batasannya dan tampilkan **Buka pengaturan izin** jika aplikasi dapat membuka pengaturan yang relevan. Jika pengaturan dikelola di luar aplikasi, jelaskan bahwa tugas perlu dilanjutkan di sesi yang mengizinkan penulisan ke folder proyek. |

Gunakan informasi izin efektif dan event adapter untuk menentukan aksi yang tersedia. Pesan log saja belum cukup untuk menentukan sumber pembatasan. Simpan status dan konteks pemulihan agar kartu masih berfungsi saat riwayat dibuka kembali. Setelah pengguna memilih izin, perbarui konteks percobaan yang diblokir dan pertahankan izin untuk tugas lain. Persetujuan saat proses masih berjalan memerlukan jalur dua arah yang telah diverifikasi pada CLI terkait. Jalur `codex exec` memakai `approval_policy="never"`. Pada Tanya, adapter memakai App Server untuk persetujuan per aksi.

**Kriteria penerimaan.** Percobaan simpan pada preset **Hanya baca** menawarkan **Edit di folder** ketika platform mendukungnya. Konfirmasi menjalankan satu percobaan dengan izin baru dan lampiran yang sama. Penolakan oleh kebijakan host menampilkan aksi yang sesuai dengan kemampuan aplikasi. Log teknis dapat dibuka dari detail, dan status **Selesai** tetap tersedia bila agen berhasil mencapai hasil yang diminta.

[Backlog persetujuan per aksi](BACKLOG.md) · [Preset Codex](../src/core/agents/codex.js) · [Alur Coba lagi](../src/ui/turns.js)

## 3. Worktree per percakapan

- Tambahkan pilihan **Folder proyek** atau **Worktree baru** saat membuat chat proyek Git. Usulan awalnya adalah satu worktree per chat di `~/.stasiunai/worktrees/`, dengan `HEAD` terlepas dari commit dasar yang dipilih. UI menampilkan commit dasar dan menjelaskan bahwa perubahan lokal yang belum masuk commit berada di folder asal.
- Simpan path worktree pada chat agar CLI, Terminal, Perubahan, dan Artefak memakai folder kerja yang sama. Memori proyek tetap terhubung lewat ID proyek.
- Sediakan aksi **Hapus worktree** dengan konfirmasi. Blokir penghapusan saat ada tugas yang masih merujuk ke worktree, perubahan lokal, commit yang hanya dirujuk oleh worktree itu, atau artefak yang belum disalin ke penyimpanan riwayat. Jika folder hilang, tampilkan statusnya di chat dan minta pengguna memilih tindakan pemulihan sebelum antrean berjalan lagi.

**Kriteria penerimaan.** Dua chat bisa mengedit file bernama sama di dua worktree dari repositori yang sama. Diff, Terminal, dan Artefak masing-masing menunjukkan folder yang benar setelah aplikasi dibuka ulang.

[Dokumentasi Git worktree](https://git-scm.com/docs/git-worktree)

## 4. Sinkronisasi indikator kuota dan waktu reset

Sidebar, pemilih model, popover Kuota, dan kartu kuota di chat membaca status terkini dari store yang sama. Tampilkan sisa kuota dan waktu reset per jendela yang dilaporkan provider, beserta waktu data diterima dari sumbernya. Di indikator ringkas, prioritaskan jendela yang memblokir model aktif atau yang sisa kuotanya paling rendah. Jika beberapa jendela memblokir model, tampilkan reset masing-masing di popover. Jam reset menggunakan zona waktu lokal dan dapat disertai hitung mundur.

| Provider | Sumber kuota dan reset | Pemicu sinkronisasi |
| --- | --- | --- |
| Claude Code | Gunakan `rate_limit_event` dan `rate_limit_info.unifiedWindows` selama streaming. Ambil sisa kuota dari `utilization` dan waktu reset dari `resetsAt` untuk jendela yang disebutkan. | Terapkan segera saat event diterima. Sampai tersedia jalur pembacaan kuota sesuai permintaan yang terverifikasi pada CLI, tampilkan data dari giliran terakhir. Tombol refresh menjelaskan bahwa data Claude diperbarui saat digunakan. |
| Codex | Gunakan `rate_limits` dari transkrip sesi lokal sebagai sumber yang sudah dipakai. Simpan `limit_id`, `window_minutes`, dan `resets_at` bila tersedia. Uji `account/rateLimits/read` dan `account/rateLimits/updated` pada versi App Server yang terpasang sebagai sumber akun dan pembaruan langsung. | Baca saat aplikasi siap, saat pengguna meminta pembaruan, dan setelah giliran. Jika sumber App Server lolos uji, gunakan juga saat reset terjadwal. Pembacaan ulang record lokal yang sama mempertahankan waktu observasi aslinya. |
| Antigravity | Gunakan `agy usage`. Pertahankan persentase sisa, jenis jendela, waktu reset, dan kelompok model yang dilaporkan. Kelompok Claude/GPT di Antigravity memakai kuota Antigravity. | Baca saat aplikasi siap, setelah giliran, saat diminta, saat waktu reset tiba, dan berkala ketika jendela aktif. Model tanpa pemetaan kelompok yang valid menampilkan **Kuota belum diketahui**. |

Simpan snapshot terakhir di SQLite berdasarkan provider, cakupan akun yang bisa dikonfirmasi dari CLI, kelompok model, dan jendela. Catat sumber dan waktu observasi agar data lama atau respons yang datang terlambat tidak menimpa data baru. Pertahankan data yang tersedia jika sinkronisasi gagal dan tampilkan **Data terakhir**. Saat akun berganti atau data lama tak bisa dikaitkan dengan akun aktif, tunggu observasi baru sebelum memakainya untuk menentukan apakah tugas diblokir. Simpan metadata kuota tanpa membuka file kredensial.

Pada jam reset, ubah label menjadi **Menunggu pembaruan kuota** dan jalankan satu sinkronisasi per provider yang mendukungnya. Aktifkan kembali tugas menunggu kuota hanya setelah data baru mengonfirmasi model tersedia. Provider yang pembaruannya berbasis event dapat menawarkan **Coba lagi** atau **Ganti agen**. Bila reset tidak dilaporkan, tampilkan **Waktu reset belum diketahui**. Bedakan limit yang dikonfirmasi dari gangguan jaringan, kesalahan autentikasi, atau pembatasan sementara. Batasi satu permintaan sinkronisasi per provider dan beri jeda sebelum mencoba lagi setelah gagal.

**Kriteria penerimaan.** Indikator, popover, dan chat menunjukkan kuota dan reset yang konsisten untuk model aktif. Reset jendela pendek tetap menampilkan blokir dari jendela mingguan yang masih habis. Pergantian kelompok Antigravity atau akun memperbarui cakupan indikator. Jam reset yang lewat, koneksi terputus, dan data kosong menampilkan status yang sesuai. Antrean melanjutkan tugas yang belum mulai setelah kuota dikonfirmasi, dengan urutan dan pengaturan tugas tetap tercatat.

[Store kuota](../src/core/quota.js) · [Protokol CLI](reference/cli-protocols.md) · [Codex App Server](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt)

## Verifikasi implementasi

Jalankan `bun test`. Di aplikasi desktop, kirim dua pesan di chat A dan satu tugas di chat B dengan worktree terpisah. Buat A meminta jawaban dan pastikan B tetap berjalan. Muat ulang aplikasi, buka kembali kartu pertanyaan A, lalu jawab. Periksa urutan pesan, diff, Artefak, dan riwayat. Ulangi alur pertanyaan dengan ketiga CLI menggunakan `STASIUN_LIVE=1`.

Untuk pemulihan izin, coba simpan file dengan preset **Hanya baca** di folder proyek yang dapat ditulis. Pilih **Ubah izin dan coba lagi**, konfirmasi **Edit di folder**, dan pastikan file muncul di Artefak. Ulangi dengan kebijakan host yang memblokir penulisan. Periksa instruksi pemulihan ketika riwayat dibuka kembali.

Untuk sinkronisasi kuota, gunakan fixture tiap provider dan jam simulasi. Lewati waktu reset saat satu atau dua jendela terblokir, putuskan koneksi, lalu pulihkan sinkronisasi. Periksa kesesuaian indikator di sidebar, pemilih model, dan chat. Ulangi dengan reset yang kosong, data lama yang tiba terlambat, serta pergantian model atau akun. Cocokkan sisa kuota dan jam reset dengan data CLI saat uji live.
