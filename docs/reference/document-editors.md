# Editor dokumen (Excel, Word, PowerPoint, PDF, CSV, TSV)

Editor ruang kerja membuka format di bawah ini dengan editor bawaan. File lain tetap dibuka di editor teks. Klasifikasi ada di `src/core/documents/document-kinds.js`.

| Format | Editor | Simpan |
| --- | --- | --- |
| `.csv`, `.tsv` | Grid (`src/ui/documents/grid-editor.js`) | Teks dengan pemisah, BOM, akhir baris, dan urutan baris asli |
| `.xlsx` | Spreadsheet (`sheet-editor.js` + `src/core/documents/xlsx-*.js`) | Menyunting OOXML langsung. Bagian yang tidak disentuh tetap utuh. |
| `.xls` | Spreadsheet (SheetJS) | **Diblokir**. Hanya tersedia Simpan Sebagai `.xlsx` secara eksplisit. |
| `.docx` | Halaman (`docx-editor.js` + `docx-model.js`) | Menyunting `word/document.xml` langsung |
| `.pptx` | Slide (`pptx-editor.js` + `pptx-model.js`) | Menyunting XML slide langsung |
| `.pdf` | Penampil pdf.js + anotasi (`pdf-editor.js`) | Menambahkan objek anotasi lewat pdf-lib |

## Keputusan dependensi

| Pustaka | Versi | Lisensi | Dipakai untuk | Cara dimuat |
| --- | --- | --- | --- | --- |
| JSZip | 3.10.1 | MIT atau GPLv3 (dual) | Membaca dan menulis paket OOXML | Bundel lokal, dimuat sesuai kebutuhan |
| pdf.js (`pdfjs-dist`) | 4.10.38 | Apache-2.0 | Render halaman, lapisan teks untuk pencarian | Aset ESM lokal, dimuat sesuai kebutuhan, `isEvalSupported: false`. Worker berjalan di thread utama. |
| pdf-lib | 1.17.1 | MIT | Menulis anotasi PDF | Bundel lokal, dimuat sesuai kebutuhan |
| SheetJS CE | 0.20.3 | Apache-2.0 | Membaca `.xls`, mengonversi ke `.xlsx` | Disertakan di `src/vendor/sheetjs/`, lazy |
| @xmldom/xmldom | 0.8.10 | MIT | Hanya untuk tes, sebagai pengganti `DOMParser` | `devDependencies` |

- SheetJS disertakan di repo karena npm dan jsDelivr hanya menyediakan 0.18.5, yang terkena CVE-2023-30533 dan CVE-2024-22363 saat membaca file buatan. CSP halaman hanya mengizinkan cdnjs, jsDelivr/npm, dan unpkg. Asal file dan hash SHA-256 dicatat di `src/vendor/sheetjs/README.md`.
- Build dan tes memakai JSZip dan pdf-lib dari versi yang dipatok di `bun.lock`.
- Tidak ada pustaka yang dimuat saat aplikasi mulai. Membuka, menyunting, mengurutkan, mencari, dan menyimpan berjalan lokal tanpa memanggil model.

## Penyimpanan

- Bytes dibaca dengan `readBoundedFile` (perl + base64). Penulisan memakai helper perl yang membuat file sementara di folder yang sama lalu me-rename-nya secara atomik, dengan izin file asli dipertahankan. Data biner tidak pernah lewat `fs.writeText`, dan `src/platform/contract.js` tidak berubah.
- Sebelum menimpa, SHA-256 isi disk dibandingkan dengan digest saat dibuka. Jika berbeda, alur konflik editor yang sudah ada muncul dengan pilihan Muat ulang atau Timpa. Jika Simpan gagal, edit tetap ada dan tab tetap ditandai belum disimpan.
- Saat giliran agen selesai, tab dokumen yang bersih dimuat ulang setelah file terbaca lengkap. Tab yang punya edit lokal diberi tanda konflik.
- Batas ukuran 5 MB untuk CSV/TSV dan 10 MB untuk format biner, karena keluaran `proc.run` dibatasi 16 MiB setelah base64.

## Batas fidelity yang diketahui

**CSV/TSV**
- File dengan akhir baris campuran atau kutipan tidak seragam ditandai di editor. Saat disimpan, penulisannya diseragamkan tanpa mengubah isi sel.
- TSV tanpa tanda kutip yang tidak bisa dibaca secara RFC 4180 dibuka dalam mode literal. Pada mode ini, tab dan baris baru tidak bisa dimasukkan ke dalam sel.

**Excel `.xlsx`**
- Mesin formula mendukung aritmetika, perbandingan, `&`, persen, referensi lintas sheet, dan fungsi berikut: SUM, PRODUCT, AVERAGE, MIN, MAX, COUNT, COUNTA, IF, IFERROR, AND, OR, NOT, ROUND, ROUNDUP, ROUNDDOWN, ABS, INT, SQRT, POWER, MOD, LEN, UPPER, LOWER, TRIM, LEFT, RIGHT, MID, CONCAT, dan CONCATENATE.
- Fungsi lain tetap disimpan, tetapi hasilnya memakai nilai cache di file. Workbook ditandai `fullCalcOnLoad` agar Excel menghitung ulang.
- Saat formula berubah, `calcChain.xml` dihapus untuk mencegah prompt perbaikan di Excel.
- Sel formula array/tabel data dan judul kolom tabel Excel dikunci. Shared formula yang induknya disunting diubah menjadi formula eksplisit.
- Formatting mencakup tebal, miring, garis bawah, warna isian (preset), dan perataan horizontal. Format angka hanya ditampilkan secara dasar (persen, desimal, ribuan, tanggal).
- Grafik bar, kolom, garis, area, pai, donat, dan scatter dipratinjau dari nilai sel langsung, dan cache grafik diperbarui saat Simpan. Grafik kombinasi atau jenis lain dipertahankan tetapi tidak dipratinjau. Sel gabungan, gambar di sheet, validasi data, dan format bersyarat tidak ditampilkan tetapi tetap utuh.
- Format Strict Open XML dan file terenkripsi ditolak dengan pesan yang jelas.

**Excel `.xls`**
- Penulisan ke BIFF akan membuang formatting, grafik, dan macro, sehingga Simpan diblokir. Simpan Sebagai `.xlsx` membuat file baru dan tidak pernah menimpa file lain.
- Fixture `.xls` hanya berisi nilai karena writer BIFF SheetJS tidak menulis formula. Formula di file `.xls` asli tetap dibaca.

**Word `.docx`**
- Halaman ditampilkan sebagai satu kolom kontinu (tanpa pemisahan halaman), tanpa header, footer, catatan kaki, atau komentar. Bagian tersebut tetap dipertahankan di file.
- Teks paragraf yang disunting memakai format run pertama. Paragraf yang berisi tautan, field, revisi, catatan kaki, komentar, atau campuran teks dan gambar dikunci beserta alasannya.
- Gambar hanya bisa diganti dengan format yang sama. Jika satu media dipakai di beberapa tempat, semuanya ikut berubah. Ukuran gambar bisa diubah per 25%.

**PowerPoint `.pptx`**
- Posisi placeholder diwarisi dari layout atau master. Tema, latar, dan warna tidak dirender.
- Tabel, grafik, dan grup ditampilkan sebagai kotak yang dipertahankan dan belum bisa disunting.
- Paragraf dengan field otomatis dikunci.

**PDF**
- Pencarian memakai lapisan teks pdf.js. PDF tanpa lapisan teks menampilkan pesan dan kolom pencarian dinonaktifkan.
- Anotasi berupa kotak (Square), sorotan (Highlight), dan catatan (FreeText). Semuanya bisa dibatalkan sebelum Simpan, lalu ditulis dengan appearance stream.
- Teks catatan di tampilan memakai Helvetica (WinAnsi). Karakter di luar WinAnsi tampil sebagai `?`, tetapi `/Contents` menyimpan teks Unicode lengkap.
- pdf-lib menulis ulang seluruh file, sehingga riwayat incremental update hilang. PDF bertanda tangan digital atau terenkripsi diblokir dari Simpan.

## Artefak

- Semua format di atas terdaftar di Artefak. Klik nama file langsung membuka editornya. Tautan dokumen di chat memakai jalur yang sama.
- `src/core/documents/document-location.js` menentukan folder editor: folder keluaran chat (`~/.stasiunai/artifacts/<id>/output`) atau folder kerja chat. Symlink diselesaikan lebih dulu, dan file di luar kedua folder itu baru dibuka setelah pengguna menekan **Izinkan**. Izin berlaku untuk satu folder sampai aplikasi ditutup (`src/ui/documents/document-opener.js`). File kredensial tetap ditolak.
- File yang tidak bisa dibuka di Editor tetap bisa dibuka lewat aplikasi bawaan. CSV dan TSV menampilkan teksnya.
- Riwayat versi hanya tersedia untuk CSV dan TSV, sebagai teks baca saja. Office dan PDF tidak disalin per versi.

## Fixture

Fixture nonrahasia ada di `tests/fixtures/documents/`. Untuk membuatnya ulang, jalankan `bun tests/fixtures/documents/generate.js`.
