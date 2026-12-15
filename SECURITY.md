# Security Policy

StasiunAI runs local agent CLIs with full access to the folders you open, so security reports are taken seriously.

## Reporting a vulnerability

**Do not open a public issue for security problems.**

Report privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Please include:

- what the issue is and what it could let an attacker do,
- steps to reproduce, or a proof of concept,
- the affected version or commit.

You should get a first response within 7 days. Once a fix is released, you will be credited in the advisory unless you prefer otherwise.

## Supported versions

Only the latest commit on `main` receives security fixes.

## Scope

In scope: the StasiunAI app, the dev bridge (`dev/bridge.js`), and how StasiunAI stores data in `~/.stasiunai/`. Examples include command injection through process launching, SQL injection, XSS from rendered CLI output, token leakage from the bridge, and writes outside the project folder or `~/.stasiunai/`.

Out of scope: vulnerabilities in Claude Code, Codex, Antigravity, or Claude Desktop themselves. Report those to their vendors.
