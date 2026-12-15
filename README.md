# StasiunAI

[Bahasa Indonesia](README.id.md) · English

StasiunAI is a macOS chat app that runs Claude Code, Codex, and Antigravity (`agy`) from one place. A single conversation can switch agents and continue an existing session. The app runs the CLIs you have installed and uses each CLI's own account.

## Running the app

In Claude Desktop, open the StasiunAI artifact, choose **Install as app** (*Pasang sebagai app*), then open the app. Grant permissions when asked on first use. Install and sign in only to the CLIs you want to use. Default CLI locations are listed in the [specification](docs/SPEC.md#1-tujuan).

For local development, use [Bun](https://bun.sh) and the `/usr/bin/sqlite3` that ships with macOS.

```sh
bun run dev
```

Open the full tokenized URL printed in the terminal. For a demo that does not call any CLI, append `&demo=1` to that URL. The integrated terminal uses the desktop PTY, or `node-pty` in bridge mode.

## Chat and workspace

- **Work Block** folds the narration and activity of Claude Code, Codex, or Antigravity into a single row. Open the row to see the details. Answers and checklist cards stay readable in the chat.
- The right panel holds **Changes**, **Plan**, **Terminal**, **Artifacts**, and **Memory**. The plan updates as events arrive. Artifacts use project files and keep text version history in SQLite.
- StasiunAI data lives in `~/.stasiunai/`. Archive a chat to hide it. Deleting from StasiunAI clears local history and the chat's own copies. Project files, shared memory, and the CLIs' original history are managed where they live.

## Tests

```sh
bun test           # fixtures and a test SQLite database
bun run test:live  # real CLIs; uses your account quota
```

## Documentation

The project documentation is written in Bahasa Indonesia.

- [Rules for agents](AGENTS.md)
- [Specification](docs/SPEC.md)
- [Build stages](docs/STAGES.md)
- [Backlog](docs/BACKLOG.md)
- [CLI protocols](docs/reference/cli-protocols.md)

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security issue, follow [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 fahrizalm14

StasiunAI is an independent project and is not affiliated with Anthropic, OpenAI, or Google. Claude Code, Codex, and Antigravity are trademarks of their respective owners.
