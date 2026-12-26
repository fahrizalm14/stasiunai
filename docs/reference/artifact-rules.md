# Aturan halaman artifact yang berlaku untuk StasiunAI

- Satu `index.html` lengkap, diawali `<!DOCTYPE html>`, dengan `<title>StasiunAI</title>` dan, tepat sesudahnya, `<meta name="claude:search" content="...">` (2–4 kalimat, < 600 karakter, tanpa data pribadi). Viewport meta `width=device-width`.
- Terbitkan isi `dist/` dari `bun run build`. Halaman masuknya adalah `dist/index.html`, dengan path relatif ke bundel dan aset lokal. Total ≤ 16 MiB.
- CSP: skrip hanya inline/file sendiri atau dari cdnjs.cloudflare.com (utama), cdn.jsdelivr.net/npm/, unpkg.com. Stylesheet & font: fonts.googleapis.com/gstatic, cdnjs, jsdelivr/npm, unpkg. Gambar hanya `data:`/`blob:`. `fetch`/WebSocket ke host lain **diblokir** (kecuali di mode dev bridge, lihat SPEC §3).
- Ditolak di frame: `alert`, `confirm`, `prompt`, `window.print` (pakai `desktop.window.print`), unduhan, `window.open`. Bangun dialog sendiri di halaman.
- localStorage hanya untuk kenyamanan kecil (tab terakhir, draf); data penting di SQLite.
- Format media: JPEG/PNG/GIF/WebP. Jangan banyak `data:` URI dalam satu file.
- Hash URL: hanya `#nama` sederhana; jangan pakai untuk data rahasia.
- Library: versi UMD/ESM dipatok, berumur ≥ 2 minggu. Build menyertakan modul DOMPurify 3.5.0 untuk sanitasi HTML/Markdown.
- Nilai dari agen, file, atau DB **selalu teks**: `textContent`, atau escape `& < > " '` sebelum masuk string HTML. Link hanya jika diawali `https://`.
- Tema: dukung `data-theme="dark"`, `"light"`, atau kosong (ikuti sistem) di root.
- Kontrol: target 44px, input 16px, fokus terlihat, gerak dimatikan di `prefers-reduced-motion`.
