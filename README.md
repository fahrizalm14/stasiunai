<p align="center">
  <img src="docs/assets/banner.svg" alt="StasiunAI: one macOS chat for Claude Code, Codex, and Antigravity" width="100%">
</p>

<h1 align="center">StasiunAI</h1>

<p align="center">
  <strong>One macOS chat for Claude Code, Codex, and Antigravity.</strong><br>
  Open-source AI coding agent chat with shared memory, resumable sessions, and agent handoff.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS-black?logo=apple" alt="Platform: macOS">
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT">
  <img src="https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun&logoColor=black" alt="Runtime: Bun">
  <img src="https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity-8b5cf6" alt="Agents: Claude Code, Codex, Antigravity">
</p>

<p align="center">
  <a href="README.id.md">Bahasa Indonesia</a> · English · <a href="docs/index.md">Documentation index</a>
</p>

StasiunAI is an open-source macOS chat app for AI coding agents. It runs **Claude Code**, **Codex**, and **Antigravity** (`agy`) from one place, so you can switch agents mid-conversation without losing context. It has no model or server of its own: it runs the CLIs already installed on your machine and uses each CLI's own account.

| | Agent | Command |
|:-:|---|---|
| 🟣 | **Claude Code** | `claude` |
| 🟢 | **OpenAI Codex CLI** | `codex` |
| 🔵 | **Antigravity** | `agy` |

## Features

- 🧩 **Multiple AI coding agents in one chat**: Claude Code, OpenAI Codex CLI, and Antigravity.
- 🔁 **Agent handoff**: when a quota runs out, a summary moves the work to the next agent.
- ♻️ **Resumable sessions** continue the same agent session on the next turn.
- 🧱 **Work Block** folds commands, file edits, and tool calls, keeping final answers and checklists visible.
- 🪟 **Workspace panel** with Changes, Git Graph, Issue, Plan, Background Task, Terminal, Artifacts, Browser, Memory, and Side chat. GitHub issues require a GitHub remote and a signed-in `gh`.
- 🛠️ **CLI management** for permissions, MCP, skills, and plugins. Supported operations vary by agent.
- 🧠 **Shared memory** (global, project, session) sent to whichever agent you use.
- 🌿 **Git worktree per chat** with `.worktreeinclude`, setup commands, and Branch, Commit, and PR actions.
- 🔒 **Local-first data**: SQLite and full-text search in `~/.stasiunai/`.

The main interface defaults to Bahasa Indonesia. Select English in **Pengaturan → Tampilan & bahasa**.

## FAQ

**What is StasiunAI?**
A macOS chat app that drives the Claude Code, Codex, and Antigravity command-line agents from a single window, with shared memory and handoff between them.

**Do I need an API key?**
StasiunAI does not ask for one. Each CLI uses the account you signed in with. Check that CLI's own terms for plans, quotas, and billing.

**Which AI coding agents are supported?**
Claude Code (`claude`), Codex (`codex`), and Antigravity (`agy`). At least one must be installed and signed in.

**Does it run on Windows or Linux?**
Not yet. The app is built for macOS. You can try the browser bridge on other systems, but it is not a supported target.

**Can I try it without installing any CLI?**
Yes. Open the bridge URL with `&demo=1` to use simulated streams. No CLI is called and no quota is used.

**Where are my files and chat history stored?**
Chat history, memory, and session metadata are in `~/.stasiunai/`. Your project files stay in your project folder.

**Is my code sent to StasiunAI's servers?**
StasiunAI has no server of its own. Prompts go to the CLI you chose, which talks to its provider under that CLI's terms.

**How do I report a bug or a security issue?**
Open an issue with the bug template. For security problems, follow [SECURITY.md](SECURITY.md) instead of filing a public issue.

## How it works

```text
┌─────────────── UI (src/ui) ───────────────┐
│ chat · Work Block · right panel · memory  │
└──────────────────┬────────────────────────┘
                   │ platform contract (src/platform/contract.ts)
     ┌─────────────┼──────────────────┐
  desktop       bridge             demo
 (Claude app)  (browser + Bun)   (no CLI)
     └─────────────┬──────────────────┘
                   │ spawn process, no shell
     claude  ·  codex  ·  agy   →  JSONL / JSON-RPC
                   │
   adapters (src/core/agents) → uniform AgentEvent
                   │
   SQLite (~/.stasiunai/stasiunai.db) · memory · artifacts
```

1. You send a message. StasiunAI runs the selected agent's CLI using a JSONL stream or a JSON-RPC session, with an absolute path and an argument array, and no shell.
2. A per-agent **adapter** reads that stream and turns it into uniform events: `text`, `step`, `usage`, `limit`, `done`, and others. A step keeps its identity when its status changes, so the Work Block updates in place.
3. The UI renders events while they stream, and the store saves them to SQLite. Reopened history reads the same data as the live view.
4. CLI sessions, handoff summaries, memory, and artifact versions are recorded in `~/.stasiunai/`. Work output stays in your project folder.

Full details are in the [specification](docs/SPEC.md) and [CLI protocols](docs/reference/cli-protocols.md) (in Bahasa Indonesia).

## How it's built

- **Strict TypeScript ES modules.** `src/` (excluding `src/vendor`), `dev/`, `scripts/`, and `tests/` are checked with `strict: true` via `bun run typecheck`. Bun bundles the browser app and its local assets into `dist/`.
- **One platform contract, several implementations.** `src/platform/desktop.ts` uses the Claude artifact desktop API (`claude.use("desktop")`), `bridge.ts` forwards calls to a local Bun server over WebSocket, and `fake.ts` and demo mode cover tests and previews.
- **Storage:** the macOS system `/usr/bin/sqlite3` with FTS5 and bound parameters. Migrations are numbered in `src/core/store/migrations/`.
- **Local libraries:** Bun bundles the Markdown renderer and ships terminal, editor, diagram, and document assets with the app. All agent output is treated as data and rendered through `textContent` or sanitized HTML.
- **Built with AI coding agents.** Development uses agents such as Claude Code, guided by the rules in [AGENTS.md](AGENTS.md). Stages and backlog live in [docs/](docs/).

```text
src/ui/            Chat, right panel, settings, conversation state
src/core/agents/   Claude Code, Codex, Antigravity adapters
src/core/store/    SQLite, search, sessions, artifact versions
src/core/memory/   Memory, extraction, context, built-in instructions
src/platform/      desktop · bridge · node · fake
dev/bridge.ts      Local dev server for browser mode
```

## Running StasiunAI

You need macOS, and at least one of the `claude`, `codex`, or `agy` CLIs installed and signed in. Default CLI locations are listed in the [specification](docs/SPEC.md#1-tujuan).

### 1. As a desktop app through a Claude artifact

This uses the **artifact desktop app** feature of Claude Desktop. An artifact with the `desktop` capability can be installed as a macOS app with its own window, Dock icon, notifications, and access to local processes and files.

**Quickest way:** open the published artifact at <https://claude.ai/artifact/HnNdHQk9wGGq6fbovpkydg> in Claude Desktop, choose **Install as app** (*Pasang sebagai app*), and skip to step 4.

To publish your own copy instead:

1. Clone this repo, then run `bun install` and `bun run build`.
2. In Claude Desktop or Claude Code with artifact tools, ask Claude to publish the contents of `dist/` as an artifact. Use its `index.html` as the entry page and enable the `desktop` capability. The entry page includes the permission manifest (`full-access`, `notifications`).
3. Open the artifact in Claude Desktop and choose **Install as app** (*Pasang sebagai app*).
4. Open the StasiunAI app and grant permissions when asked on first use. Permissions are asked again whenever a new artifact version is published.

The artifact you publish is yours and stays private until you share it. The integrated terminal uses the desktop app's PTY. Agent processes stop when the window closes or reloads.

### 2. In a browser through the local bridge

Use this for development, or if you don't use Claude Desktop. It requires [Bun](https://bun.sh) and `/usr/bin/sqlite3`.

```sh
git clone https://github.com/fahrizalm14/stasiunai.git
cd stasiunai
bun install
bun run dev
```

`bun run dev` builds the app before starting the bridge. Restart it to rebuild after source changes. The terminal prints a URL like `http://127.0.0.1:<port>/?token=...`. Open that full URL in your browser. The bridge only listens on `127.0.0.1` and rejects requests without that random token. The integrated terminal in this mode needs `node-pty`. Without it, everything else still works.

### 3. Demo mode

Append `&demo=1` to the bridge URL to try the interface with simulated streams. It calls no CLI and uses no quota.

### 4. Standalone macOS app (beta)

This Tauri app does not need Claude Desktop, and agents keep working when its window is closed. No release has been published yet; build the `.dmg` yourself with `bun install` and `bun run build:app`, then follow the [installation steps](docs/reference/macos-app.md) (Indonesian). The app is not notarized, so macOS asks for extra approval the first time you open it.

To try it with empty data in a temporary folder, run `bun run build && bun dev/tauri-contract.ts --manual`. This requires Rust.

## Data

StasiunAI data lives in `~/.stasiunai/`. **Archive** hides a chat. **Delete from StasiunAI** clears local history and the chat's own copies. Project files, shared memory, and the CLIs' original history are managed where they live.

## Tests and docs

```sh
bun run typecheck  # Checks strict TypeScript across src/, dev/, scripts/, and tests/
bun test           # fixtures and a test SQLite database
bun run test:live  # real CLIs; uses your account quota
```

The project documentation is written in Bahasa Indonesia.

- [Rules for agents](AGENTS.md)
- [Specification](docs/SPEC.md)
- [Build stages](docs/STAGES.md)
- [Backlog](docs/BACKLOG.md)
- [CLI protocols](docs/reference/cli-protocols.md)
- [Desktop app contract](docs/reference/desktop-api.md)

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security issue, follow [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 fahrizalm14

StasiunAI is an independent project and is not affiliated with Anthropic, OpenAI, or Google. Claude, Claude Code, Codex, and Antigravity are trademarks of their respective owners.
