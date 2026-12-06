import path from "node:path";
import { formatDuration } from "./utils.mjs";

const ANSI = {
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  red: "\u001b[31m",
  yellow: "\u001b[33m",
  green: "\u001b[32m",
  cyan: "\u001b[36m",
};

function colorState(state, useColor) {
  const label = String(state || "idle").padEnd(16);
  if (!useColor) return label;
  if (state === "waiting-approval" || state === "waiting-auth") return `${ANSI.red}${ANSI.bold}${label}${ANSI.reset}`;
  if (state === "stalled") return `${ANSI.yellow}${ANSI.bold}${label}${ANSI.reset}`;
  if (state === "working") return `${ANSI.green}${label}${ANSI.reset}`;
  return `${ANSI.dim}${label}${ANSI.reset}`;
}

/** Render active/recent agent sessions into a clean terminal table. */
export function renderWatchTable(sessions, { thresholdSec = 10, clearScreen = false, useColor = true } = {}) {
  const header = `ttybell watch | threshold=${thresholdSec}s | ${new Date().toLocaleTimeString()} | Ctrl+C to quit`;
  const divider = "-".repeat(92);
  const cols = "AGENT    STATE            WAIT     PROJECT              LAST / PENDING COMMAND";
  const rows = [];

  for (const s of sessions) {
    const agent = String(s.agent || "").padEnd(8);
    const stateStr = colorState(s.state, useColor);
    const waitStr = formatDuration(s.waitSeconds || 0).padEnd(8);
    const proj = (s.cwd ? path.basename(s.cwd) : "-").slice(0, 20).padEnd(20);
    const cmd = (s.pendingCommand || "-").slice(0, 44);
    rows.push(`${agent} ${stateStr} ${waitStr} ${proj} ${cmd}`);
  }

  if (rows.length === 0) {
    rows.push("(no active coding-agent sessions detected in window; run `ttybell wrap -- <cmd>` or `ttybell audit`)");
  }

  const out = [header, divider, cols, divider, ...rows, ""].join("\n");
  return clearScreen ? `\u001b[2J\u001b[H${out}` : out;
}
