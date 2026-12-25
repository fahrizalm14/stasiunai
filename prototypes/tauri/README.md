# Prototipe gerbang Tauri

Kode sekali pakai untuk tahap 1. Hasilnya ada di [docs/reference/tauri-gate.md](../../docs/reference/tauri-gate.md).

```sh
bun prototypes/tauri/build.js
bun prototypes/tauri/run.js --suite=isolation   # tambah --csp=loose
bun prototypes/tauri/run.js --suite=cli --agents=claude   # memakai kuota; codex, agy
bun prototypes/tauri/run.js --suite=path        # tambah --path=login
bun prototypes/tauri/run.js --suite=stream
bun prototypes/tauri/chrome.js                  # pembanding Markdown di Chrome
bun prototypes/tauri/run.js                     # buka UI untuk uji manual
```

Data uji ada di `.stasiunai-test/`. Folder `src-tauri/target` berukuran sekitar 1 GB dan aman dihapus.

Setelah build, tunggu giliran chat aktif selesai dan tutup jendela StasiunAI
yang masih memakai profil. Buka `build/StasiunAI.app` dari Finder untuk
memakai profil `~/.stasiunai/` yang sudah ada. Untuk menjalankan dengan
profil uji, gunakan `run.js`.
