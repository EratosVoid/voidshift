# Tools

Each folder here is one tool the `voidshift` CLI can add, published as its own
`@voidlabs.gg/voidshift-<name>` package and pulled in on `voidshift add <name>`.

A tool implements the contract in `packages/cli/src/tool.ts`: install,
uninstall, and health checks that `voidshift doctor` runs.

Every tool is opt in. Today:

| Tool | What it does |
|---|---|
| `agents` | Background workflows on your box, from a cron schedule or a card label: plain scripts or AI agents |
| `memory` | Markdown memory vault, recalled into Claude Code and Codex |
| `awake` | Keeps a Mac running on battery with the lid closed, with guardrails (macOS only) |
