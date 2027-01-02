# Protokol keluaran CLI (diuji 26-12-2026)

Versi di judul bagian adalah versi yang terakhir diuji langsung. Rekaman di `cli-samples/` berasal dari versi sebelumnya (15-12-2026: Claude Code 2.1.346, Codex 0.177.4, agy 1.5.30) dan masih dipakai tes parser.

`cli-samples/` memuat keluaran JSONL untuk dua giliran serta empat skenario per agen (`read`, `ls`, `edit`, `invalid-model`). File `.meta.json` menyimpan stderr, kode keluar, sinyal, dan penanda pemotongan. Daftar alat dan katalog panjang dalam JSONL dipadatkan menjadi `"[N items removed]"`.

Contoh perintah di bagian rekaman menggambarkan cara fixture diambil. Jalur runtime yang aktif dijelaskan di bawah.

Adapter mengubah keluaran menjadi event StasiunAI. Status terminal `done.status` memakai `success`, `error`, atau `stopped`.

## Jalur runtime saat ini

- Claude Code menerima prompt melalui stdin dalam mode `--input-format stream-json` dan mengembalikan JSONL. Pada Tanya, `--permission-prompt-tool stdio` mengaktifkan `control_request` dengan subtipe `can_use_tool`.
- Pada giliran Claude Code yang dibatasi tulisnya (worktree, chat tanpa proyek, atau beberapa folder pada Tanya), shell dijalankan dalam sandbox OS dan tulisan di luar folder terpilih ditolak. Chat proyek biasa pada mode Auto tidak memakai pembatasan ini dan langsung memakai `bypassPermissions`. Pada sandbox Auto, CLI memakai `--permission-mode default` dengan `autoAllowBashIfSandboxed` serta mengizinkan `WebFetch` dan `WebSearch`, karena `bypassPermissions` melewati sandbox tanpa mencoba di dalam sandbox lebih dulu. Aplikasi menyetujui otomatis permintaan alat dan perintah (termasuk `dangerouslyDisableSandbox` saat perintah seperti git lewat SSH butuh keluar sandbox) selama target kerjanya tidak mengarah ke luar folder terpilih dan bukan penjaga keamanan CLI (`safetyCheck`). Giliran tanpa saluran izin (tugas internal, side chat) tidak bisa keluar dari sandbox.
- Permintaan keluar sandbox yang memerlukan keputusan pengguna (pada Tanya, atau saat perintah mengarah ke luar folder kerja pada Auto yang dibatasi tulisnya) ditandai dengan `sandboxExit`. Kartunya menawarkan izin sekali atau untuk perintah serupa selama chat: `git push`/`pull`/`fetch` ke repo dan remote yang sama, keluarga subperintah aman per folder (`gh pr`/`issue`/`run`/`repo view`, `<runner> test`, `<runner> run <script>`), perintah yang sama persis di folder yang sama, serta rangkaian `&&` yang seluruh segmennya aman (tanpa pipa, redireksi, subshell, atau perintah destruktif seperti `rm`). Push paksa dan penghapusan branch remote hanya cocok bila teksnya sama persis. Izin hilang saat aplikasi ditutup atau agen, preset, atau folder chat berubah.
- Codex memakai `exec --json` pada Plan, side chat, dan tugas internal. Tanya dan Auto memakai JSON-RPC lewat `app-server --stdio`, membuka thread dengan `thread/start` atau `thread/resume`, lalu memulai giliran dengan `turn/start`. Adapter menanggapi permintaan izin perintah dan perubahan file sesuai preset.
- Antigravity memakai `agy acp`. Adapter memuat sesi dengan `session/new` atau `session/load`, mengirim prompt lewat `session/prompt`, dan menerima teks serta pembaruan alat lewat `session/update`. Jalur Tanya menanggapi `session/request_permission` dengan pilihan sekali pakai. Auto pada proyek biasa memakai `--dangerously-skip-permissions` dan mode `auto`. Auto yang dibatasi tulisnya memakai `--sandbox` dan mode ACP `default` agar perintah berjalan di dalam sandbox lebih dulu, lalu adapter menyetujui otomatis permintaannya (termasuk `BypassSandbox`) selama targetnya tidak keluar dari folder kerja.

## Claude Code 2.1.358

```sh
claude -p --output-format stream-json --verbose --include-partial-messages [--model haiku] [--effort low] [--resume <id>] [--permission-mode acceptEdits] -- "<prompt>"
```

- `system/init` membawa `session_id`, `cwd`, `tools`, dan `model`. ID yang sama dipakai kembali dengan `--resume <session_id>`.
- `stream_event` membungkus event API di `event`. `message_start` memberi `message.id`. `content_block_start` dan `content_block_delta` membawa `index` asli blok. Teks mengalir lewat `event.delta.text` saat jenis delta adalah `text_delta`.
- Dengan `--verbose`, setiap `assistant` dapat membawa satu blok lengkap dalam `message.content[0]`. Di `claude-ls.jsonl`, blok penalaran diikuti blok teks berindeks 1 di stream. Event `assistant` menaruh teks lengkap itu di elemen 0. Cocokkan blok teks berdasarkan ID pesan dan urutan blok teks agar salinan lengkap tidak dikirim ulang.
- Untuk alat, `assistant.message.content[]` membawa `tool_use` dengan `id`, `name`, dan `input`. Sampel memakai `Read`, `Write`, dan `Edit` dengan `input.file_path`, serta `Bash` dengan `input.command`. Pasangkan dengan `user.message.content[]` yang membawa `tool_result`, `tool_use_id`, `content`, dan `is_error` bila gagal. Fragmen `input_json_delta` dan `thinking_delta` tidak menjadi teks jawaban.
- `rate_limit_event.rate_limit_info` menyediakan `status`, `rateLimitType`, dan jendela `unifiedWindows`, misalnya `five_hour` dan `seven_day`. Nilai `utilization` adalah pecahan dan `resetsAt` adalah detik epoch.
- `--settings` menerima `autoCompactWindow` (minimal 100000 token). Saat CLI memadatkan konteks, `system/compact_boundary` membawa `compact_metadata.pre_tokens` dan `post_tokens`, dan sesi tetap memakai ID yang sama.
- `result` membawa `session_id`, `usage`, dan teks cadangan `result`. Model tidak valid menghasilkan `assistant.error: "model_not_found"`, pesan diagnostik, dan `result` dengan `subtype: "success"` sekaligus `is_error: true`, `terminal_reason: "api_error"`, dan `api_error_status: 404`. Kode keluar pada sampel itu adalah 1.

## Codex 0.179.0

Mode Plan, side chat, dan tugas internal memakai `exec`. Mode Tanya dan Auto memakai `app-server` (lihat [bagian berikutnya](#codex-app-server-tanya-dan-auto)).

```sh
bun ~/.bun/install/global/node_modules/@openai/codex/bin/codex.js exec --json --skip-git-repo-check -C <cwd> -s workspace-write -c 'approval_policy="never"' -- "<prompt>"
bun ~/.bun/install/global/node_modules/@openai/codex/bin/codex.js exec resume <thread_id> --json --skip-git-repo-check -c 'sandbox_mode="workspace-write"' -c 'approval_policy="never"' -- "<prompt>"
```

- `exec resume` menerima `-m` dan `-c model_reasoning_effort=<level>`. Gunakan direktori kerja proses dan `-c sandbox_mode=...` saat resume. Opsi `-C` dan `-s` tersedia di `exec` awal. Selalu pisahkan prompt dengan `--` agar kata seperti `resume` dan `review` masuk sebagai prompt. Untuk prompt yang persis `-`, kirim karakter itu juga lewat stdin karena Codex memperlakukan argumen tersebut sebagai penanda stdin.
- `-c model_auto_compact_token_limit=<token>` menentukan ambang pemadatan otomatis, juga untuk `app-server`. `exec --json` tidak mengirim event saat pemadatan terjadi; hanya rollout yang mencatatnya (`compacted`).
- `thread.started.thread_id` adalah ID sesi, termasuk saat resume. `turn.started` memulai giliran. `item.completed.item.type: "agent_message"` membawa `text` dan, pada sampel alat, `phase` seperti `commentary` atau `final_answer`.
- `item.started` dan `item.completed` untuk `command_execution` memakai `item.id` yang sama. Baca `command`, `aggregated_output`, `exit_code`, dan `status`. Sampel baca, `ls`, dan edit semuanya memakai perintah shell. Sampel edit memakai `printf` dan `cmp` dan tidak menghasilkan `file_change`.
- `turn.completed` membawa `usage` dengan `input_tokens`, `cached_input_tokens`, `output_tokens`, dan `reasoning_output_tokens`.
- Model tidak valid mencatat peringatan metadata di `item.completed.item` dengan `type: "error"`. Kegagalan muncul di field `message` dari record bertipe `error`, lalu diulang di `turn.failed.error.message`. Kode keluar adalah 1.
- Jalankan launcher JS melalui path eksplisit. Stderr pada sampel juga memuat diagnostik stdin dan peringatan MCP yang tidak selalu berarti giliran gagal.

### Codex app-server (Tanya dan Auto)

```sh
codex app-server --stdio --disable plugins --disable hooks --disable apps -c 'notify=[]' -c <mcp_servers> -c 'approval_policy="never"'
```

- Urutan RPC: `initialize`, `initialized`, `config/read`, `thread/start` atau `thread/resume`, lalu `turn/start`. Tanya memakai `approval_policy="on-request"`. Auto mengirim kebijakan `granular` (`rules` aktif, `sandbox_approval` aktif hanya pada giliran yang memakai sandbox; perlu `capabilities.experimentalApi`) di `thread/start` dan `turn/start`, sehingga perintah yang dijaga Codex seperti `rm -f` diteruskan ke adapter untuk disetujui otomatis (bukan ditolak diam-diam oleh `never`). `thread/start` mematikan server pribadi lewat kunci bertitik `mcp_servers.<nama>.enabled`; tabel `mcp_servers` akan menimpa server dari `-c`. Di Auto, server dari aplikasi diberi `default_tools_approval_mode="approve"`.
- `app-server` selalu membaca `config.toml` pengguna; padanan `--ignore-user-config` tidak ada. Adapter mengambil nama server dari `config/read`, lalu mengirim `config.mcp_servers.<nama>.enabled` agar hanya server yang dipilih di aplikasi yang aktif. Isi konfigurasi server, termasuk header dan token, tidak dicatat. Model dan effort pribadi tetap berlaku bila aplikasi tidak mengirim nilainya.
- Auto pada proyek biasa memakai `danger-full-access`. Pada worktree dan chat tanpa proyek, Auto memakai `workspace-write` dengan akses jaringan aktif, menolak perubahan file di luar folder kerja, serta menyetujui otomatis permintaan perintah dan izin giliran selama targetnya tetap berada di dalam folder kerja.
- `trust_level: "untrusted"` membuat `AGENTS.md` proyek tidak dimuat, jadi adapter tidak memakainya.
- Perintah yang belum selesai saat `turn/completed` datang adalah tugas latar belakang. Subagen tampil lewat item `subAgentActivity`. Adapter mengirim `done` satu kali dan menahan proses sampai semua tugas itu selesai. Tugas tanpa status akhir tidak ditandai selesai.
- Satu thread hanya boleh memiliki satu proses penulis. Giliran kedua saat proses lama masih ada gagal dengan `already has an active writer`. Karena itu, pesan baru menutup proses yang ditahan dan tugas latar belakangnya ditandai berhenti.
- Untuk Stop, kirim `turn/interrupt`, lalu `SIGTERM` setelah 500 ms. `SIGINT` langsung meninggalkan perintah yang masih berjalan sebagai proses yatim.

## Antigravity CLI (agy) 1.6.4, app 2.43.1

```sh
agy "-p=<prompt>" --output-format stream-json [--model=<id>] [--add-dir=<cwd>] [--mode accept-edits] [--conversation=<id>] [--print-timeout 0s]
```

- `init` membawa `conversation_id`, `init.model`, `init.cwd`, dan `init.tools`. Gunakan `--conversation=<id>` untuk meneruskan sesi.
- Record dengan `event: "step_update"` membungkus objek `step_update` yang memuat `step_index`, `state`, dan `step_type`. Untuk `agent_response`, teks muncul di `text_delta`. Objek status akhir langkah dapat membawa `usage` dan `duration_seconds`.
- Langkah `tool` memakai `tool_name` dan `tool_info.name`. Alat `read_file`, `write_file`, dan `edit_file` pada sampel membawa path di `tool_info.parameters.Path`. Alat `run_command` memakai `tool_info.parameters.CommandLine`. Status yang terlihat meliputi `ACTIVE`, `DONE`, dan `ERROR`. Detail muncul di `tool_info.output` atau `tool_info.error.message`.
- `event: "result"` membungkus `result.status`, `conversation_id`, `response`, `num_turns`, dan `usage`. `response` dipakai bila delta teks tidak tersedia.
- Sampel `ls` mencatat langkah `run_command` berstatus `ERROR` karena izin ditolak. CLI tetap mengembalikan `SUCCESS` dengan `response` kosong, `denied_actions`, dan kode keluar 0. Adapter menampilkan kegagalan izin saat seluruh giliran berakhir tanpa jawaban.
- Model tidak valid langsung menghasilkan `result.status: "ERROR"` dengan teks di `result.error`, tanpa event `init`. Diagnostik juga muncul di stderr dan kode keluar adalah 1.
- `AGY_CLI_AUTO_COMPACT_OVERRIDE` di lingkungan proses menentukan ambang pemadatan otomatis, juga untuk `agy acp`. Nilainya jumlah token (`100000`, `800K`) atau persentase (`80%`).
- `agy models` menyediakan ID varian model yang dipakai apa adanya, termasuk sufiks `-max` atau `-xhigh`. Untuk ID dasar yang diberikan langsung tanpa katalog, CLI juga menyediakan `--effort`. Gunakan `agy usage` untuk data kuota.
- Pada `agy acp`, checklist datang sebagai `tool_call` bernama `update_steps` dengan daftar di `rawInput.steps`. Adapter mengubahnya menjadi rencana dan tidak menampilkannya sebagai langkah alat.
- Pada `agy acp`, `run_command` membawa `rawInput.WaitMsBeforeAsync`. Perintah yang melewati batas itu sementara agen sudah melanjutkan pekerjaan ditandai sebagai latar belakang. `IsDaemon: true` langsung ditandai.

## Tugas latar belakang Claude setelah giliran selesai

- Satu giliran dapat menghasilkan beberapa `result`. Setelah `result` pertama, setiap notifikasi tugas dapat memicu jawaban lanjutan yang ditutup `result` sendiri. Semua jawaban itu masuk ke giliran asal sebagai paragraf baru.
- Jawaban lanjutan dapat memakai alat. `tool_result`-nya harus diproses agar langkah tidak tertahan pada `running`.
- `control_response` hanya mengonfirmasi pesan kontrol dari aplikasi dan tidak ditampilkan.
- Teks sebelum dan sesudah pemanggilan alat datang dalam pesan berbeda tanpa pemisah. Adapter memulai paragraf baru saat `message.id` berganti.

## Rekaman tugas latar belakang

File `*-background.jsonl` direkam dengan `STASIUN_LIVE=1` di folder temporer. Rekaman dipadatkan dan pengenal serta path lokal diganti. Skenarionya mendelegasikan penjumlahan sederhana dan menjalankan `sleep`.

- **Claude Code** memperlihatkan `system/task_started` dan `system/task_notification` dengan `tool_use_id` sebagai penghubung ke `Agent` atau `Bash`. Rekaman memuat keluaran subagen berinduk, notifikasi Bash setelah `result` utama, serta `result` otomatis berikutnya. Pada proses yang dipakai ulang, replay prompt pengguna membatasi awal giliran baru.
- **Codex** memperlihatkan `collab_tool_call` untuk `spawn_agent` dan `wait`. Rekaman `wait` tidak membawa entri `agents_states`, baik pada probe biasa maupun multi-agent v2. Pada keluaran publik ini, suatu subtugas dapat terdeteksi tanpa status akhir yang dapat dikonfirmasi. Perintah yang masih aktif saat pemanggilan alat lain dimulai dianggap berjalan di latar belakang.
- **Antigravity** memperlihatkan `step_type: "subagent"` dengan `subagent_info` dan status `ACTIVE` serta `DONE`. `run_command` pada rekaman memakai `step_index` yang sama sampai keluaran akhir. Rekaman stream-json tidak memuat `WaitMsBeforeAsync` pada parameter yang diterbitkan CLI (berbeda dari `agy acp`), sehingga keluaran itu sendiri tidak membuktikan mode asinkron perintah.

## sqlite3

Pakai `/usr/bin/sqlite3` (3.43.2, FTS5 + JSON ada). **Jangan** `sqlite3` dari PATH (di Mac ini mengarah ke Android SDK).
```
printf ".parameter set :n 'nilai'\nselect :n as v;\n" | /usr/bin/sqlite3 -json db.sqlite
```

## Side chat Claude (fork, diuji 17-12-2026)

- `/btw` tidak tersedia di mode `-p` stream-json. Dengan dan tanpa `--disable-slash-commands`, CLI membalas `/btw isn't available in this environment` dan tidak menjalankan apa pun. Jangan mengirim `/btw` sebagai prompt CLI.
- Side chat memakai `--resume <id> --fork-session --no-session-persistence`. Uji live: jawaban mengingat konteks induk, ID sesi fork berbeda dari induk, dan transkrip induk di `~/.claude/projects/*/<id>.jsonl` identik byte per byte (SHA-256 sama) sebelum dan sesudah.
- Codex tidak punya fork non-interaktif: `codex fork` hanya TUI tanpa `--json`, dan `exec resume` menambah entri ke thread induk. Implementasi saat ini menjalankan sesi Codex sementara yang menerima cuplikan riwayat chat utama sebagai konteks. Antigravity memakai `session/fork` melalui ACP.
