# Backlog StasiunAI

Centang pekerjaan setelah hasilnya diverifikasi. Kriteria per tahap ada di [STAGES.md](STAGES.md).

## Berikutnya

- [ ] Uji build terbaru sebagai aplikasi desktop terpasang. Cek izin saat startup, tombol panel dan sidebar pada jendela sempit, Terminal, dan perilaku saat jaringan atau kuota Claude habis.
- [ ] Rancang persetujuan per aksi untuk ketiga CLI. Tentukan dukungan protokol dan cara menampilkan permintaan izin di chat.
- [ ] Rancang pengelola MCP, skill, dan plugin yang membaca konfigurasi CLI masing-masing.
- [ ] Tentukan kebijakan pemulihan snapshot lama yang belum tercatat di SQLite. Versi lama yang namanya bertabrakan perlu ditangani sebagai data ambigu.

## Sudah diverifikasi

### Ruang kerja dan riwayat

- [x] Perbarui Rencana saat event tiba dan pertahankan chat aktif ketika chat lain selesai.
- [x] Simpan versi Artefak di SQLite, tangani nama file yang sama di folder berbeda, dan buka kembali riwayat setelah restart.
- [x] Bersihkan salinan milik chat, pertahankan file bersama, dan sediakan percobaan ulang jika pembersihan gagal.
- [x] Amankan pembaruan dan Urungkan Memori serta sediakan peninjauan memori yang terkait dengan chat yang dihapus.

### Antarmuka

- [x] **Kinerja (#2, #6, #14).** Ringankan modal, pemilih folder/proyek, dan pembaruan UI.
- [x] **Sidebar (#1, #5, #7, #9).** Perbaiki tata letak jendela sempit, tombol chat baru, seret chat ke proyek, dan elipsis judul.
- [x] **Ruang chat (#3, #8, #10).** Sesuaikan tipografi, pewarnaan sintaks, tombol salin, dan kelompok langkah dalam Work Block. Rincian langkah dimuat saat pengguna membukanya.
- [x] **Panel kanan (#11, #12, #13).** Tambahkan peluncur ruang kerja dan tab yang bisa ditutup, perbaiki pergantian folder Terminal, dan penuhi lebar diff.
