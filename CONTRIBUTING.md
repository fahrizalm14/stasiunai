# Contributing to StasiunAI

Thanks for your interest in StasiunAI. Issues and pull requests may be written in English or Bahasa Indonesia.

## Before you start

- Read the [README](README.md), the [specification](docs/SPEC.md), and the [build stages](docs/STAGES.md). Work status is tracked in the [backlog](docs/BACKLOG.md).
- For anything larger than a small fix, open an issue first so we can agree on the approach.
- Changes to the specification, the stages, or `src/platform/contract.ts` need prior discussion in an issue.

## Development setup

Requirements: macOS, [Bun](https://bun.sh), and the system `/usr/bin/sqlite3`. Install only the agent CLIs (Claude Code, Codex, Antigravity) you want to try.

```sh
bun install
bun run dev        # open the tokenized URL it prints; add &demo=1 to skip real CLIs
bun run typecheck  # must pass before you open a PR
bun test           # must pass before you open a PR
```

Tests that call real CLIs only run with `STASIUN_LIVE=1` (`bun run test:live`). They use your own account quota, so they are optional for contributors.

## Code rules

The full rules are in [AGENTS.md](AGENTS.md). In short:

- The project is moving to TypeScript in stages (see [docs/STAGES.md](docs/STAGES.md#migrasi-typescript-dan-tauri)). Write new files in strict TypeScript. Existing `.js` files stay JavaScript with JSDoc types until a migration task converts their folder. Add finished folders, and new TypeScript files outside them, to `STRICT_PATHS` in `dev/typecheck.js`, and keep `bun run typecheck` clean.
- One responsibility per file, and keep files under about 400 lines.
- Code names and comments in English. UI text in Bahasa Indonesia.
- `claude.use(...)` is only called in `src/platform/desktop.ts`. Run processes through the platform with absolute paths, argument arrays, and the shell disabled. Bind SQL values with `.parameter set`.
- Treat CLI output, files, and SQLite contents as data. Render with `textContent`, or with Markdown/HTML sanitized by DOMPurify. No `innerHTML` for raw data, no `eval`, no `new Function`.
- Normalize Claude Code, Codex, and Antigravity events in their adapters. A Work Block change should be tested against all three adapters, including streaming updates and reopening history.
- Add dev dependencies locally with `bun add -d` and mention them in your PR. Do not add runtime dependencies without discussion.

## Pull requests

1. Fork the repo and create a branch from `main`.
2. Keep each PR focused on one change. Add or update tests.
3. Run `bun run typecheck` and `bun test` and make sure both pass.
4. Fill in the PR template: what changed, how you tested it, and what you could not verify.
5. Never commit credentials, `.env` files, CLI auth files (`auth.json`, `oauth_creds.json`), or recordings that contain personal paths or account data. Scrub CLI samples before adding them under `docs/reference/cli-samples/`.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
