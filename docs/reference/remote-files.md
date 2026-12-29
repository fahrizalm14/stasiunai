# Jalur file Remote

Gunakan `/remote/files` dengan header perangkat dan sesi yang sama dengan perintah Remote. Server memeriksa Origin dan status Remote pada kedua rute. Semua balasan memakai `Cache-Control: no-store` dan `X-Content-Type-Options: nosniff`.

- **Unggah** dengan `POST` dan isi biner. Server mengembalikan JSON `{ ok: true, id }`. Sertakan ID ini dalam perintah yang menggunakan lampiran. Host mengambil biner melalui IPC yang dibatasi ke perangkat pengirim.
- **Unduh** dengan `GET` dan header `x-stasiun-file-id`. Untuk `open_artifact`, buat ID dari 16 byte acak dalam heksadesimal dan kirim sebagai `transferId` dalam perintah. Setelah perintah berhasil, ambil biner dengan ID itu. Server mengirimnya sebagai `application/octet-stream`.
- Setiap transfer dapat diambil sekali oleh pemilik pada arah yang benar. ID hilang setelah lima menit atau saat akses perangkat diakhiri. Batas penyimpanan sementara adalah 10 MiB per file, 64 MiB total, dan 128 file.
- Balasan perintah hanya berisi status. Kirim ID transfer lewat header atau payload perintah. URL tetap `/remote/files` tanpa parameter. Nama file, tipe media, dan keabsahan isi diperiksa di jalur fitur yang memakai file.
- Snapshot dengan `settings.fileTransfers: true` menandakan Mac mendukung pratinjau artefak dan unggahan Remote.
