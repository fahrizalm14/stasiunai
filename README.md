# StasiunAI

[Bahasa Indonesia](README.id.md) · English

StasiunAI is a macOS chat app that runs **Claude Code**, **Codex**, and **Antigravity** (`agy`) from one place. It has no model or server of its own: it runs the CLIs already installed on your machine and uses each CLI's own account.

- **One chat, many agents.** Pick the agent, model, reasoning level, and permission preset per chat. When you switch agents (for example when a quota runs out), StasiunAI sends a handoff summary so the next agent can carry on.
- **Resumable sessions.** Replying to the same agent continues the same CLI session (`--resume`, `exec resume`, `--conversation`).
- **Tidy work view.** Agent steps (commands, files, tools) fold into a single **Work Block**. Final answers and checklists stay visible in the chat.
- **Workspace.** The right panel holds **Changes**, **Plan**, **Terminal**, **Artifacts**, and **Memory**.
- **Shared memory.** Global, project, and session memory go to whichever agent you are using.

The app UI is in Bahasa Indonesia.

## How it works

```text
┌─────────────── UI (src/ui) ───────────────┐
│ chat · Work Block · right panel · memory  │
└──────────────────┬────────────────────────┘
                   │ platform contract (src/platform/contract.js)
     ┌─────────────┼──────────────────┐
  desktop       bridge             demo
 (Claude app)  (browser + Bun)   (no CLI)
     └─────────────┬──────────────────┘
                   │ spawn process, no shell
     claude  ·  codex  ·  agy   →  JSONL stream
                   │
   adapters (src/core/agents) → uniform AgentEvent
                   │
   SQLite (~/.stasiunai/stasiunai.db) · memory · artifacts
```

1. You send a message. StasiunAI runs the selected agent's CLI in JSON streaming mode, with an absolute path and an argument array, and no shell.
2. A per-agent **adapter** reads that stream and turns it into uniform events: `text`, `step`, `usage`, `limit`, `done`, and others. A step keeps its identity when its status changes, so the Work Block updates in place.
3. The UI renders events while they stream, and the store saves them to SQLite. Reopened history reads the same data as the live view.
4. CLI sessions, handoff summaries, memory, and artifact versions are recorded in `~/.stasiunai/`. Work output stays in your project folder.

Full details are in the [specification](docs/SPEC.md) and [CLI protocols](docs/reference/cli-protocols.md) (in Bahasa Indonesia).

## How it's built

- **Plain JavaScript (ES modules), no build step and no TypeScript.** Types are JSDoc. `index.html` loads `src/app.js` directly, so the same files run in a browser and as a Claude artifact.
- **One platform contract, several implementations.** `src/platform/desktop.js` uses the Claude artifact desktop API (`claude.use("desktop")`), `bridge.js` forwards calls to a local Bun server over WebSocket, and `fake.js` and demo mode cover tests and previews.
- **Storage:** the macOS system `/usr/bin/sqlite3` with FTS5 and bound parameters. Migrations are numbered in `src/core/store/migrations/`.
- **Pinned CDN libraries:** DOMPurify, marked, and highlight.js. All agent output is treated as data and rendered through `textContent` or sanitized HTML.
- **Built with AI coding agents.** Development uses agents such as Claude Code, guided by the rules in [AGENTS.md](AGENTS.md). Stages and backlog live in [docs/](docs/).

```text
src/ui/            Chat, right panel, settings, conversation state
src/core/agents/   Claude Code, Codex, Antigravity adapters
src/core/store/    SQLite, search, sessions, artifact versions
src/core/memory/   Memory, extraction, context, built-in instructions
src/platform/      desktop · bridge · node · fake
dev/bridge.js      Local dev server for browser mode
```

## Running StasiunAI

You need macOS, and at least one of the `claude`, `codex`, or `agy` CLIs installed and signed in. Default CLI locations are listed in the [specification](docs/SPEC.md#1-tujuan).

### 1. As a desktop app through a Claude artifact

This uses the **artifact desktop app** feature of Claude Desktop. An artifact with the `desktop` capability can be installed as a macOS app with its own window, Dock icon, notifications, and access to local processes and files.

**Quickest way:** open the published artifact at <https://claude.ai/artifact/HnNdHQk9wGGq6fbovpkydg> in Claude Desktop, choose **Install as app** (*Pasang sebagai app*), and skip to step 4. It is built from `main` of this repo.

To publish your own copy instead:

1. Clone this repo.
2. In Claude Desktop, or Claude Code with the artifact tools, ask Claude to publish the repo folder as an artifact. Use `index.html` as the entry page, include `src/` and `styles/` at the same paths, and enable the `desktop` capability. The permission manifest (`full-access`, `notifications`) is already in `index.html`.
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

The terminal prints a URL like `http://127.0.0.1:<port>/?token=...`. Open that full URL in your browser. The bridge only listens on `127.0.0.1` and rejects requests without that random token. The integrated terminal in this mode needs `node-pty`. Without it, everything else still works.

### 3. Demo mode

Append `&demo=1` to the bridge URL to try the interface with simulated streams. It calls no CLI and uses no quota.

## Data

StasiunAI data lives in `~/.stasiunai/`. **Archive** hides a chat. **Delete from StasiunAI** clears local history and the chat's own copies. Project files, shared memory, and the CLIs' original history are managed where they live.

## Tests and docs

```sh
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
