#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanClaudeSessions } from "../src/adapters/claude.mjs";
import { scanCodexSessions } from "../src/adapters/codex.mjs";
import { emitHookEvent, installClaudeHooks, readLatestHookEvents, uninstallClaudeHooks } from "../src/adapters/hooks.mjs";
import { runWrappedCommand } from "../src/adapters/pty_wrap.mjs";
import { formatAuditReport, runHistoricalAudit } from "../src/audit.mjs";
import { AlertDispatcher } from "../src/notify.mjs";
import { findRunningAgentProcesses } from "../src/process_tree.mjs";
import { renderWatchTable } from "../src/tui.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;

function helpText() {
  return `ttybell v${PKG_VERSION}: wake up when your coding agent stalls on approval, auth, or a silent hang

Usage:
  ttybell watch [options]          Monitor active Claude Code & Codex sessions + live dashboard
  ttybell wrap [options] -- <cmd>  Wrap any CLI agent (claude, codex, dsh, aider) and alert on stalls
  ttybell audit [options]          Measure historical lost wait time in local Claude/Codex transcripts
  ttybell hook install [--dry-run] Add non-destructive PermissionRequest/Elicitation hooks to ~/.claude/settings.json
  ttybell hook uninstall           Remove ttybell hooks from ~/.claude/settings.json
  ttybell hook emit [--event X]    Record Claude hook JSON from stdin (used internally by Claude hooks)

Options:
  --threshold <sec>    Seconds before an unresolved tool call/idle TTY alerts (default: 10 watch, 8 wrap)
  --window <min>       Session lookback window in minutes for watch (default: 30)
  --days <n>           Lookback days for audit (default: 14)
  --min-gap <sec>      Minimum wait gap in seconds counted by audit (default: 30)
  --ntfy <topic|url>   Send push alerts via ntfy.sh topic or custom URL
  --slack <url>        Send alerts to a Slack incoming webhook
  --discord <url>      Send alerts to a Discord webhook
  --sound              Play desktop notification sound (macOS Glass)
  --no-notify          Disable desktop/webhook delivery (still logs locally & prints alerts)
  --no-pty             Use direct stdio pipes instead of /usr/bin/script PTY in wrap
  --once               Run a single watch pass and exit (great for scripts/CI)
  --json               Output machine-readable JSON
  -v, --version        Show version
  -h, --help           Show help
`;
}

function parseFlags(argv) {
  const dashIdx = argv.indexOf("--");
  const flagArgs = dashIdx === -1 ? argv : argv.slice(0, dashIdx);
  const trailingArgs = dashIdx === -1 ? [] : argv.slice(dashIdx + 1);

  const opts = {};
  const positional = [];
  for (let i = 0; i < flagArgs.length; i += 1) {
    const a = flagArgs[i];
    if (!a.startsWith("-")) {
      positional.push(a);
      continue;
    }
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "-v" || a === "--version") opts.version = true;
    else if (a === "--once") opts.once = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--sound") opts.sound = true;
    else if (a === "--no-notify") opts.noNotify = true;
    else if (a === "--no-pty") opts.noPty = true;
    else if (a === "--notify") opts.notify = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a.startsWith("--") && i + 1 < flagArgs.length) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      opts[key] = flagArgs[++i];
    }
  }
  return { positional, opts, trailingArgs };
}

async function readStdinAll() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function collectWatchSnapshot(opts) {
  const nowMs = Date.now();
  const thresholdSec = Number(opts.threshold || 10);
  const windowMs = Number(opts.window || 30) * 60 * 1000;
  const liveProcesses = findRunningAgentProcesses();
  const hookEventsBySession = readLatestHookEvents({ ttybellDir: opts.ttybellDir, windowMs, nowMs });

  const claudeSessions = scanClaudeSessions({
    claudeProjectsDir: opts.claudeDir,
    hookEventsBySession,
    liveProcesses,
    windowMs,
    thresholdSec,
    nowMs,
  });
  const codexSessions = scanCodexSessions({
    codexSessionsDir: opts.codexDir,
    liveProcesses,
    windowMs,
    thresholdSec,
    nowMs,
  });

  const sessions = [...claudeSessions, ...codexSessions].sort((a, b) => {
    const rank = (s) => (s.alertable ? 0 : s.state === "working" ? 1 : 2);
    return rank(a) - rank(b) || (b.waitSeconds || 0) - (a.waitSeconds || 0);
  });

  return { nowMs, thresholdSec, liveProcesses, sessions };
}

async function runWatch(opts) {
  const dispatcher = new AlertDispatcher({
    ntfy: opts.ntfy,
    slack: opts.slack,
    discord: opts.discord,
    sound: opts.sound,
    noNotify: opts.noNotify,
    ttybellDir: opts.ttybellDir,
  });

  const pass = async (clearScreen) => {
    const snap = collectWatchSnapshot(opts);
    const triggered = [];
    for (const s of snap.sessions) {
      if (s.alertable) {
        const res = await dispatcher.notify(s, snap.nowMs);
        if (res.fired) triggered.push({ session: s.id, ...res });
      }
    }
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ timestamp: new Date(snap.nowMs).toISOString(), liveProcesses: snap.liveProcesses.length, sessions: snap.sessions, alertsFired: triggered }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(
        renderWatchTable(snap.sessions, {
          thresholdSec: snap.thresholdSec,
          clearScreen,
          useColor: Boolean(process.stdout.isTTY),
        }),
      );
    }
  };

  await pass(false);
  if (opts.once) return 0;

  const intervalMs = Math.max(1000, Number(opts.interval || 3) * 1000);
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      pass(Boolean(process.stdout.isTTY && !opts.json)).catch(() => {});
    }, intervalMs);
    const stop = () => {
      clearInterval(timer);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

async function main() {
  const { positional, opts, trailingArgs } = parseFlags(process.argv.slice(2));
  if (opts.version) {
    process.stdout.write(`${PKG_VERSION}\n`);
    return 0;
  }
  const cmd = positional[0];
  if (!cmd || opts.help) {
    process.stdout.write(helpText());
    return 0;
  }

  if (cmd === "audit") {
    const audit = runHistoricalAudit({
      claudeProjectsDir: opts.claudeDir,
      codexSessionsDir: opts.codexDir,
      days: Number(opts.days || 14),
      minGapSec: Number(opts.minGap || 30),
    });
    process.stdout.write(opts.json ? `${JSON.stringify(audit, null, 2)}\n` : formatAuditReport(audit));
    return 0;
  }

  if (cmd === "watch") {
    return runWatch(opts);
  }

  if (cmd === "wrap") {
    const cmdArgs = trailingArgs.length > 0 ? trailingArgs : positional.slice(1);
    const dispatcher = new AlertDispatcher({
      ntfy: opts.ntfy,
      slack: opts.slack,
      discord: opts.discord,
      sound: opts.sound,
      noNotify: opts.noNotify,
      ttybellDir: opts.ttybellDir,
    });
    const res = await runWrappedCommand({
      cmdArgs,
      thresholdSec: Number(opts.threshold || 8),
      noPty: Boolean(opts.noPty),
      dispatcher,
      passthrough: !opts.json,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    }
    return res.exitCode;
  }

  if (cmd === "hook") {
    const sub = positional[1];
    if (sub === "install") {
      const res = installClaudeHooks({
        settingsPath: opts.settings,
        dryRun: Boolean(opts.dryRun),
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (sub === "uninstall") {
      const res = uninstallClaudeHooks({
        settingsPath: opts.settings,
        dryRun: Boolean(opts.dryRun),
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (sub === "emit") {
      const stdinText = await readStdinAll();
      const { record, eventsPath } = emitHookEvent({
        stdinText,
        eventName: opts.event,
        ttybellDir: opts.ttybellDir,
      });
      let notifyResult = null;
      if (opts.notify && (record.kind === "waiting-approval" || record.kind === "waiting-auth")) {
        const dispatcher = new AlertDispatcher({
          ntfy: opts.ntfy,
          slack: opts.slack,
          discord: opts.discord,
          sound: opts.sound,
          noNotify: opts.noNotify,
          ttybellDir: opts.ttybellDir,
        });
        notifyResult = await dispatcher.notify({
          id: `claude:${record.sessionId}`,
          agent: "claude",
          state: record.kind,
          waitSeconds: 0,
          pendingCommand: record.pendingCommand,
          cwd: record.cwd,
        });
      }
      process.stdout.write(`${JSON.stringify({ eventsPath, record, notifyResult })}\n`);
      return 0;
    }
  }

  process.stderr.write(`Unknown command: ${positional.join(" ")}\n\n${helpText()}`);
  return 2;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`ttybell error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
