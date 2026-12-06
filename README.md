# ttybell

**Wake up when Claude Code, Codex CLI, or any coding agent stalls on an approval prompt, auth block, or silent hang.**

Zero runtime dependencies. Pure Node.js ESM (`>=20`). Never auto-approves commands.

You ask an agent to refactor a module or run a long build, walk away for coffee, and come back 20 minutes later to a frozen terminal asking `Allow command: rm -rf ./dist? [y/N]` or sitting idle after an expired auth token. `ttybell` watches local agent sessions and wrapped PTY commands, suppresses alerts while real child builds or tests are actively running, and fires a desktop notification, `ntfy.sh` push, Slack ping, or Discord webhook the moment your attention is actually needed.

## One-command quickstart

```bash
# Audit how much wait time you already lost in local Claude Code and Codex logs
npx --yes github:princejain756/ttybell audit --days 30

# Live terminal dashboard + native desktop / phone notifications
npx --yes github:princejain756/ttybell watch --ntfy my-ttybell-topic --sound

# Wrap any coding CLI (claude, codex, dsh, aider, cursor-agent) in a transparent PTY
npx --yes github:princejain756/ttybell wrap --threshold 8 -- claude

# Optional: wire Claude Code native PermissionRequest hooks for ~41 ms alert latency
npx --yes github:princejain756/ttybell hook install --dry-run
```

Or install globally:

```bash
npm install -g github:princejain756/ttybell
```

## How detection avoids crying wolf

Instead of guessing from raw terminal output alone, `ttybell` combines three layers:

1. **Claude Code native hooks (`~/.claude/settings.json`) + transcript JSONL (`~/.claude/projects/*/*.jsonl`)**: Matches unresolved `tool_use` requests against `tool_result`, `stop_hook_summary`, `PermissionRequest`, `Elicitation`, and `StopFailure` events.
2. **Codex CLI rollout JSONL (`~/.codex/sessions/**/*.jsonl`)**: Tracks unresolved `function_call` / `custom_tool_call` IDs and explicit `exec_approval_request`, `apply_patch_approval_request`, `request_user_input`, and `task_complete` events.
3. **Process tree + PTY prompt inspection**: Walks child processes via `ps` before firing an idle alert so a 10-minute `cargo test`, `pytest`, or `npm run build` child process stays classified as `working` (0 false alarms), while explicit `[y/N]`, `Allow command`, or `token expired` prompts trigger immediately.

## Real benchmarks (measured 2026-12-06 on Apple M4, Node v26.13.1)

Every test script and JSONL fixture is included under `test/`.

| Check | Setup | Measured Result |
| --- | --- | --- |
| PTY approval detection | `ttybell wrap` around real PTY emitting `Allow command: rm -rf ./dist? [y/N]` | **253 ms** (`waiting-approval`, `1` alert, exit code preserved) |
| Claude hook emit latency | Real `PermissionRequest` JSON piped to `ttybell hook emit --notify` | **41.0 ms** wall-clock |
| Active build suppression | 6s CPU worker spawned as child process under `ttybell wrap --threshold 2` | **0** false-positive alerts across `6,115 ms` |
| Live host transcript audit | Real local history scan (`audit --days 30 --min-gap 30`) | **181** sessions (`63` Claude, `118` Codex), **2,608** tool calls, **14** gaps >=30s (**12m 17s** total, **45s** median, **2m 38s** max) |
| Memory footprint | `/usr/bin/time -l ttybell watch --once` | **70.36 MB** peak RSS |

Example `ttybell audit` output from a real development machine:

```text
ttybell audit (last 30d, gaps 30s..1800s)
Sessions scanned : 181 (claude=63, codex=118)
Tool calls parsed: 2608 (unresolved=10)
Long wait gaps   : 14 (total=12m 17s, median=45s, max=2m 38s)

WAIT     AGENT   TOOL             PROJECT                 COMMAND
2m 38s   claude  question         client-portal           {"questions":[{"header":"Pricing tier",...
1m 20s   claude  question         client-portal           {"questions":[{"header":"Entity select",...
1m 6s    claude  shell            client-portal           cd ./client && npm run build
54s      claude  shell            client-portal           cd ./client && npm run build
45s      codex   exec             video-pipeline          // @exec: {"yield_time_ms": 50000} ...
```

## Subcommands

- `ttybell watch`: Monitor active Claude Code & Codex sessions, show live wait timers (`working`, `waiting-approval`, `waiting-auth`, `stalled`, `completed`), and dispatch native/webhook alerts. Supports `--threshold <sec>`, `--window <min>`, `--ntfy <topic|url>`, `--slack <url>`, `--discord <url>`, `--sound`, `--once`, and `--json`.
- `ttybell wrap -- <cmd...>`: Transparent PTY/pipe wrapper for any CLI agent (`python3` PTY bridge with automatic pipe fallback). Logs alert timestamps and resume times to `~/.ttybell/alerts.jsonl`.
- `ttybell audit`: Offline audit across `~/.claude/projects` and `~/.codex/sessions` to find where human approvals or silent waits cost the most time. Supports `--days <n>`, `--min-gap <sec>`, and `--json`.
- `ttybell hook install [--dry-run]` / `uninstall`: Adds or cleanly removes `ttybell hook emit` entries in `~/.claude/settings.json` after saving a `.ttybell.bak` backup.

## Limitations & design boundaries

- **Read-only observer**: `ttybell` never sends `y` or Enter to stdin and never auto-approves commands. You remain 100% responsible for reviewing and confirming prompts.
- **Native PTY requirement**: Interactive wrapping allocates a PTY via `python3`'s stdlib `pty` module when available (`--no-pty` uses direct stdio pipes). On Windows without WSL, only transcript/JSONL inspection applies.
- **Process attribution scope**: Passive `watch` correlates live `claude` and `codex` processes via working directory, session IDs, and hooks. If multiple sessions share the exact same working directory without `hook install`, `PermissionRequest` hooks give exact per-session accuracy.

## Development

```bash
git clone https://github.com/princejain756/ttybell.git
cd ttybell
node --test test/*.test.mjs
```

MIT License (Prince Jain)
