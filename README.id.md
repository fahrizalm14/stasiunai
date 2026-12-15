# StasiunAI

Bahasa Indonesia · [English](README.md)

StasiunAI adalah aplikasi chat macOS untuk menjalankan Claude Code, Codex, dan Antigravity (`agy`) dari satu tempat. Satu percakapan bisa berpindah agen dan melanjutkan sesi yang sudah ada. Aplikasi menjalankan CLI yang terpasang dan memakai akun masing-masing CLI.

## Menjalankan aplikasi

Di Claude Desktop, buka artifact StasiunAI, pilih **Pasang sebagai app**, lalu buka aplikasinya. Beri izin saat diminta pada penggunaan pertama. Instal dan siapkan hanya CLI yang ingin dipakai. Lokasi bawaan CLI ada di [spesifikasi](docs/SPEC.md#1-tujuan).

Untuk pengembangan lokal, gunakan Bun dan `/usr/bin/sqlite3` bawaan macOS.

```sh
bun run dev
```

Buka URL lengkap bertoken yang dicetak terminal. Untuk demo tanpa memanggil CLI, tambahkan `&demo=1` ke URL itu. Terminal terintegrasi memakai PTY desktop atau `node-pty` pada mode bridge.

## Chat dan ruang kerja

- **Proses kerja (Work Block)** melipat narasi dan aktivitas Claude Code, Codex, atau Antigravity ke satu baris. Buka baris itu untuk melihat detail. Jawaban dan kartu checklist tetap dapat dibaca di chat.
- Panel kanan berisi **Perubahan**, **Rencana**, **Terminal**, **Artefak**, dan **Memori**. Rencana diperbarui saat event diterima. Artefak memakai file proyek dan menyimpan riwayat versi teks di SQLite.
- Data StasiunAI ada di `~/.stasiunai/`. Arsipkan untuk menyembunyikan chat. Hapus dari StasiunAI membersihkan riwayat lokal dan salinan milik chat. File proyek, memori bersama, dan riwayat asli CLI dikelola di tempatnya masing-masing.

## Tes dan dokumen

```sh
bun test
bun run test:live
```

Tes standar memakai fixture dan SQLite uji. Tes live memakai CLI asli dan kuota akun yang tersedia.

- [Aturan untuk agen](AGENTS.md)
- [Spesifikasi](docs/SPEC.md)
- [Tahap pembangunan](docs/STAGES.md)
- [Backlog](docs/BACKLOG.md)
- [Protokol CLI](docs/reference/cli-protocols.md)

## Kontribusi

Kontribusi dipersilakan. Baca [CONTRIBUTING.md](CONTRIBUTING.md) dan [Kode Etik](CODE_OF_CONDUCT.md). Untuk melaporkan masalah keamanan, ikuti [SECURITY.md](SECURITY.md).

## Lisensi

[MIT](LICENSE) © 2026 fahrizalm14

StasiunAI adalah proyek independen dan tidak berafiliasi dengan Anthropic, OpenAI, atau Google. Claude Code, Codex, dan Antigravity adalah merek dagang milik pemiliknya masing-masing.
