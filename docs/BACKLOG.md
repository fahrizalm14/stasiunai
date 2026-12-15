# Backlog perbaikan StasiunAI

Masukan pengguna yang dicatat 15 Desember 2026. **Belum dikerjakan.** Agen yang mengerjakan salah satu poin: baca `AGENTS.md` dulu, kerjakan hanya poin yang ditugaskan, lalu tandai `[x]` setelah diverifikasi.

## Kinerja
- [ ] **6. Modal lambat dan app ikut lambat.** Modal lambat terbuka, dan seluruh app tetap lambat selama modal terbuka. Kemungkinan penyebabnya sama di semua modal: alur membuka dialog, animasi pop-in, `backdrop-filter: blur`, atau render ulang/polling selama modal terbuka. Pakai pola state management yang rapi: satu sumber data, dan yang digambar ulang hanya bagian yang berubah.
- [ ] **2. Pilih folder / pilih proyek sangat lambat** (folder picker dan dialog proyek). Kemungkinan terkait poin 6.
- [ ] **14. Maksimalkan performa UI.** Serahkan ke Antigravity dan minta ia memakai plugin **Modern Web Guidance** yang sudah terpasang.

## Sidebar
- [ ] **1. Tombol buka/tutup sidebar hanya bekerja saat layar penuh** (di jendela app terpasang). Dugaan: strip seret jendela (`window.setOptions` dengan `dragHeight: 36`) menutupi baris atas setinggi 36px, tempat semua tombol toggle berada. Perbaikan drawer untuk layar sempit sudah terbit di `src/ui/drawers.js`.
- [ ] **5. Tombol "Chat baru" (+) di baris proyek tertutup ikon tiga titik (…).** Periksa tata letak tombol yang muncul saat hover (`.project-row-actions`, posisi absolut `.item-menu-btn`).
- [ ] **7. Seret dan lepas chat ke proyek** untuk memindahkannya.
- [ ] **9. Judul chat dipotong di jumlah karakter tetap** (misalnya "Jelaskan struktur folder proyek ini secara r…"). Seharusnya judul mengisi lebar sidebar dan dipotong lewat CSS (`text-overflow: ellipsis`), bukan dengan memotong string.

## Ruang chat
- [ ] **8. Tampilan lebih ramah dan lebih bagus, fitur dimaksimalkan:** warna sintaks di blok kode, tombol salin per pesan dan per blok kode, teks berwarna/berformat dari Markdown, dan sentuhan lain setara Claude Desktop.
- [ ] **10. Langkah agen dipecah menjadi urutan langkah.** Saat ini accordion "Bekerja N dtk ›" menumpuk semua langkah sekaligus. Yang diinginkan: urutan langkah (timeline) dengan satu baris per langkah (baca file, tulis file, perintah, berpikir, …) berjudul singkat. Detailnya (keluaran, diff, path) dibuka per baris. Teks agen di antara langkah tampil sesuai urutan kejadian. Detail baru digambar saat dibuka (membantu poin 6).
- [ ] **3. Font terlalu tebal.** Cocokkan dengan panduan UI, lalu kurangi ketebalannya.

## Panel kanan
- [ ] **13. Desain ulang panel kanan.** Referensinya di `docs/reference/ui-refs/`:
  - `right-panel-claude-code.png`: saat panel kosong, tampil daftar peluncur (Perubahan +N, Browser, File, Terminal, Chat samping, Artefak, Tugas latar belakang, Rencana), masing-masing dengan ikon, teks status, dan shortcut. Ada juga popover lingkungan (Lokal, folder, branch, Instruksi, Memori, konektor, output).
  - `right-panel-antigravity.png`: deretan tab item yang terbuka dengan tombol "+". Tab baru berisi Review / Open File / Terminal / Browser / Side Question dan daftar Artifacts.
- [ ] **4. Rencana dari Antigravity tidak muncul di tab Rencana.** agy menulis rencana sebagai file Markdown (`implementation_plan.md`, `task.md`) di `~/.gemini/antigravity-cli/brain/<session-id>/` lewat `write_file`, bukan lewat event rencana. Usulan: saat `write_file` agy menulis file tersebut, baca isinya dan tampilkan di tab Rencana (daftar centang menjadi langkah), lalu perbarui setiap kali file ditulis ulang.
- [ ] **11. Terminal tidak stabil.** Langkah reproduksinya dicatat nanti.
- [ ] **12. Warna diff tidak selebar baris penuh.** Di tab Perubahan, latar hijau/merah hanya selebar area yang terlihat; saat digeser ke samping, warnanya terputus. Latar baris harus selebar konten (misalnya isi diff memakai `min-width: max-content` agar setiap baris melebar).
