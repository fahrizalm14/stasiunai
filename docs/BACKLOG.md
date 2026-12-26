# Backlog StasiunAI

Centang pekerjaan setelah hasilnya diverifikasi. Kriteria per tahap ada di [STAGES.md](STAGES.md).

## Berikutnya

- [x] **Claude: Tanya tidak pernah meminta izin.** (Diperbaiki: flag stdio, `input`, dan `subtype` di `controlEvents`. Terverifikasi end-to-end lewat CLI; belum di aplikasi terpasang.) Tambahkan `--permission-prompt-tool stdio` untuk turn yang punya `onApproval` di `src/core/agents/claude.ts`, dan baca `request.input` (bukan `tool_input`) di `controlEvents`. Uji terverifikasi: dengan flag ini CLI mengirim `control_request` `can_use_tool`.
- [x] **Claude: Auto di worktree memblokir `gh`/`npm`.** (Diperbaiki: `bypassPermissions` dengan `blockWritesOutsideWorkingDirectories`. Terverifikasi di CLI bahwa penulisan di luar folder tetap ditolak dan `gh` berjalan; belum diuji di chat worktree aplikasi.)
- [x] **Claude menampilkan penolakan saat streaming.** Adapter membaca `system/permission_denied` dan menyaring duplikat berdasarkan ID. Chat menampilkan catatan penolakan. Uji parser dan alur giliran lulus, tampilan desktop belum diuji.
- [ ] **Codex: jaringan kemungkinan diblokir di `workspace-write`.** Perintah lokal (`gh --version`) berjalan, tetapi uji `curl` ke registry npm tidak menghasilkan keluaran. Perlu konfirmasi sebelum menyimpulkan `npm install` dan `gh pr` gagal di worktree atau Tanya.
- [ ] **Antigravity: verifikasi batas Auto.** Uji sandbox pada chat lokal ACP dan batas daftar perintah pada mode remote JSONL, termasuk perilaku `gh` dan `npm`. Uji sebelumnya terkendala kuota (429).
- [ ] Uji build terbaru sebagai aplikasi desktop terpasang. Cek izin saat startup, tombol panel dan sidebar pada jendela sempit, Terminal, dan perilaku saat jaringan atau kuota Claude habis.
- [ ] Verifikasi kartu izin Claude di desktop. Persetujuan per aksi untuk Codex (`app-server` dengan `on-request`) dan Antigravity (ACP `session/request_permission`) tersedia di adapter. Handshake Codex dan `thread/start` serta handshake ACP Antigravity sudah dicek di CLI terpasang. Giliran izin live belum diuji, dan Antigravity masih terkendala kuota (429).
- [x] Tambahkan Pengaturan → Pengelolaan CLI untuk izin, MCP, skill, dan plugin. Tes terarah mencakup argumen, konfirmasi, penyaringan keluaran dan penyimpanan skill proyek.
- [x] Konfigurasi MCP khusus chat per agen dan folder. Server yang diaktifkan dapat dimuat oleh ketiga adapter lokal sesuai preset dan konteks. Plan memiliki alur pemberian akses MCP. Tugas internal, chat samping, dan remote tidak menerima konfigurasi MCP chat. Simpan dan edit mengharuskan aktivasi terpisah.
- [x] Periksa koneksi dan daftar alat MCP untuk alamat HTTP atau program lokal yang dikonfirmasi. Tes mencakup server stdio lokal, paginasi, dan respons HTTP simulasi.
- [x] Pustaka skill global StasiunAI di SQLite mendukung simpan, edit, hapus, dan pemanggilan lewat `/skill nama-skill` pada awal giliran lokal ketiga agen. Folder global bawaan CLI tetap hanya dibaca.
- [x] Kelola sumber marketplace GitHub Claude dan Codex lewat CLI. Uji argumen mencakup daftar, tambah, perbarui katalog, dan hapus.
- [ ] Uji pengelola pada aplikasi terpasang dengan konfigurasi uji ketiga CLI. Periksa status, pemuatan MCP pada sesi baru dan resume, serta marketplace. Verifikasi izin, ekspansi skill, dan operasi plugin lewat CLI asli.
- [ ] Verifikasi pemuatan MCP per folder lewat ACP Antigravity. Kaji aktivasi dan pembaruan plugin Codex, serta katalog dan pembaruan plugin Antigravity. Pembaruan katalog berbeda dari pembaruan plugin terpasang.
- [ ] Tentukan kebijakan pemulihan snapshot lama yang belum tercatat di SQLite. Versi lama yang namanya bertabrakan perlu ditangani sebagai data ambigu.
- [ ] Uji live ketiga CLI (`STASIUN_LIVE=1`) untuk sesi di worktree serta alur Handoff, Buat branch, Commit, dan Buat PR.
- [ ] **Editor dokumen Excel, Word, PowerPoint, PDF, CSV, TSV (#138).** Editor, simpan biner atomik dengan deteksi konflik, fixture, dan tes terarah sudah selesai. Hasil simpan docx, pptx, xlsx, dan PDF beranotasi dicek lewat Quick Look macOS. Uji di aplikasi desktop terpasang belum dilakukan (pemuatan aset lokal, pdf.js di frame, picker gambar, mode presentasi). Batas fidelity ada di [document-editors.md](reference/document-editors.md).

## Sudah diverifikasi

- [x] **Build dan aset lokal (#179 tahap 2).** Bun menghasilkan `dist/`, bridge menyajikan hasil build, dan pustaka antarmuka dimuat dari modul atau aset lokal. Uji ulang pemasangan artifact Claude Desktop masih terbuka.

- [x] **Siklus hidup dan data Tauri (#179 tahap 5).** Jendela disembunyikan saat ditutup, konfirmasi keluar, sesi bertahan saat UI dimuat ulang, satu instance, kunci data bersama artifact, dan cadangan database. Diuji dengan `bun dev/tauri-contract.ts` dan salinan database lama. Belum diuji: giliran CLI asli di aplikasi Tauri, dialog keluar dengan mouse, logout macOS, dan kunci dari artifact terpasang.

### Ruang kerja dan riwayat

- [x] Perbarui Rencana saat event tiba dan pertahankan chat aktif ketika chat lain selesai.
- [x] Simpan versi Artefak di SQLite, tangani nama file yang sama di folder berbeda, dan buka kembali riwayat setelah restart.
- [x] Bersihkan salinan milik chat, pertahankan file bersama, dan sediakan percobaan ulang jika pembersihan gagal.
- [x] Amankan pembaruan dan Urungkan Memori serta sediakan peninjauan memori yang terkait dengan chat yang dihapus.

### Sesi bertahan dan adopsi giliran (#59, #60)

- [x] **Konteks Claude saat replay (#59).** `sessionId` dan `planTasks` giliran sebelumnya dipulihkan saat adopsi, sehingga Rencana tetap benar setelah reload (`tests/agents/claude-plan.test.ts`, `tests/ui/turn-adopt.test.ts`).
- [x] **Stop dan notifikasi akhir setelah adopsi (#60).** Stop membatalkan aliran replay, giliran selesai melapor sekali, adopsi kedua untuk chat yang sama ditolak, dan dua pengikut satu sesi menerima tiap potongan sekali (`tests/ui/turn-adopt.test.ts`, `tests/agents/bridge-sessions.test.ts`). Tabel pemilik proses, penyimpan hasil, dan penerima Stop ada di [desktop-api.md](reference/desktop-api.md).
- [x] **Adopsi live Claude dan Codex (#60).** `tests/live/adoption.live.test.ts` (`STASIUN_LIVE=1`) lulus untuk keduanya: reload tengah giliran, replay tanpa proses kedua, replay ulang giliran selesai, dan Stop setelah adopsi. Uji ini menemukan bug: replay Claude tidak pernah mengirim `done` karena stdin CLI tidak ditutup setelah `result`. Sudah diperbaiki di `attachAgent` (`tests/agents/bridge-sessions.test.ts`).
- [ ] **Antigravity:** uji adopsi live belum bisa dijalankan karena kuota akun habis. Tes live yang sama sudah ada dan tinggal dijalankan ulang.
- [ ] **Belum diverifikasi:** dua tab sungguhan pada satu bridge (transport tes memakai satu socket); jendela tersembunyi dengan host hidup di aplikasi terpasang; dampak warm pool pada giliran persisten (warm pool tetap mati untuk giliran persisten).
- [ ] **Batas yang diketahui (#59):** giliran tanpa baris antrean tidak punya ID persisten; sesi hanya di memori bridge dan hilang saat bridge restart; penyimpanan sesi di luar memori belum dirancang karena proses CLI tidak ikut pulih.

### Worktree

- [x] **Worktree otomatis (#9).** Pemicu antrean saat folder sibuk, tombol inline **Jalankan di worktree baru**/**Tunggu**, kebijakan proyek `ask`/`auto`, migrasi `011_project_worktree` dan `012_project_worktree_setup`, rollback aman, serta penanganan tugas latar belakang dan pemulihan antrean.
- [x] **Isi worktree (#9).** Salin file ignored sesuai `.worktreeinclude`, opsi bawa perubahan lokal yang belum di-commit, perintah setup proyek sebagai langkah kerja, dan peringatan perubahan yang tertinggal di folder asal.
- [x] **Konteks dan hasil worktree (#9).** Catatan konteks untuk sesi baru ketiga adapter, pembatasan tulis sesuai kemampuan adapter, panel Perubahan/Terminal/Artefak mengikuti folder worktree termasuk setelah restart, serta aksi Handoff/Branch/Commit/PR dengan deteksi konflik (terverifikasi lewat tes fixture).
- [x] **Pembersihan otomatis dan snapshot (#9).** Worktree bersih dihapus saat chat diarsipkan atau dari batas 15 (tidak lagi setelah giliran selesai), worktree berubah disimpan snapshot-nya sebelum dihapus, chat pinned/sibuk/berantre dilindungi, dan pemulihan lewat `restoreWorktree` (terverifikasi lewat tes fixture).
- [x] **Worktree bertahan per chat.** Giliran selesai tidak lagi menghapus worktree, baik bersih maupun berubah. Sesi, folder, dan panel Perubahan tetap mengikuti worktree sampai arsip (`tests/core/worktree-cleanup.test.ts`).

### Izin dan panel Perubahan

- [x] **Preset Plan dan Auto.** Plan dan Auto tersedia bersama Tanya. Preset Penuh dihapus; nilai lama `full` dijalankan sebagai Auto (`tests/agents/args-models.test.ts`, `tests/core/questions.test.ts`).
- [x] **Izin per chat (penyimpanan).** Migrasi `013_conversation_permission`; override tersimpan, terbaca setelah buka ulang, dan kembali ke default saat null (`tests/store/repo.test.ts`). Alur pilihan **Dari pengaturan** di composer dan pemulihan setelah muat ulang belum punya tes.
- [x] **Kartu izin bercakupan (giliran).** **Untuk giliran ini** pada kartu dan dock mengirim ulang prompt yang sama dengan izin baru (`tests/ui/turn-cards.test.ts`). Jalur **Untuk chat ini** belum punya tes.
- [x] **Cakupan panel Perubahan.** Folder kerja, Dari chat ini, Per giliran, dan Sejak commit awal. Pencocokan path memakai root repo sehingga proyek di subfolder juga cocok (`tests/ui/panel-changes-scope.test.ts`).
- [ ] Uji manual di aplikasi desktop untuk kartu izin bercakupan dan panel Perubahan dengan chat yang punya worktree.

### Antarmuka

- [x] **Kinerja (#2, #6, #14).** Ringankan modal, pemilih folder/proyek, dan pembaruan UI.
- [x] **Sidebar (#1, #5, #7, #9).** Perbaiki tata letak jendela sempit, tombol chat baru, seret chat ke proyek, dan elipsis judul.
- [x] **Ruang chat (#3, #8, #10).** Sesuaikan tipografi, pewarnaan sintaks, tombol salin, dan kelompok langkah dalam Work Block. Rincian langkah dimuat saat pengguna membukanya.
- [x] **Panel kanan (#11, #12, #13).** Tambahkan peluncur ruang kerja dan tab yang bisa ditutup, perbaiki pergantian folder Terminal, dan penuhi lebar diff.
- [x] **Pemilih file dan folder (#140).** Urutan nama A–Z atau Z–A, tampilan Daftar atau Thumbnail, dan pilihan yang tetap aktif saat tampilan berubah. Tes mencakup navigasi folder dan pemilihan beberapa lampiran.
- [x] **Menu alat panel kanan (#141).** Menu terbuka di atas tab aktif. Tab terbuka dan tab aktif dipulihkan per chat dan folder kerja. Tes mencakup perpindahan ke worktree dan Terminal tambahan di folder tujuan.
