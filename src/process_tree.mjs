import { execFileSync } from "node:child_process";
import path from "node:path";

const AGENT_BIN_PATTERNS = [
  { agent: "claude", re: /(?:^|\/)claude(?:\s|$)/ },
  { agent: "codex", re: /(?:^|\/)codex(?:\s|$)/ },
  { agent: "dsh", re: /(?:^|\/)(?:dsh|deepseek-harness)(?:\s|$)/ },
  { agent: "cursor-agent", re: /(?:^|\/)cursor-agent(?:\s|$)/ },
  { agent: "aider", re: /(?:^|\/)aider(?:\s|$)/ },
];

const IGNORE_CMD_RE = /\b(?:ps|ttybell|caffeinate|tee)\b/;
const SHELL_ONLY_RE = /^(?:zsh|bash|sh|fish|-zsh|-bash|script)$/;

/** Parse `ps -eo pid=,ppid=,pcpu=,state=,args=` output lines cleanly across macOS and Linux. */
export function parsePsOutput(rawOutput) {
  const rows = [];
  for (const line of String(rawOutput || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+([0-9.]+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const cpu = Number(match[3]);
    const state = match[4];
    const args = match[5].trim();
    const firstToken = args.split(/\s+/)[0] || "";
    const comm = path.basename(firstToken);
    rows.push({ pid, ppid, cpu, state, comm, args });
  }
  return rows;
}

/** Read current local process table (returns [] on unsupported platforms). */
export function listProcesses(mockPsOutput) {
  if (mockPsOutput != null) return parsePsOutput(mockPsOutput);
  try {
    const out = execFileSync("ps", ["-eo", "pid=,ppid=,pcpu=,state=,args="], {
      encoding: "utf8",
      timeout: 2000,
    });
    return parsePsOutput(out);
  } catch {
    return [];
  }
}

/** Collect all descendant processes of a root PID. */
export function getDescendants(rootPid, rows) {
  const byParent = new Map();
  for (const row of rows) {
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
    byParent.get(row.ppid).push(row);
  }
  const visited = new Set([rootPid]);
  const queue = [rootPid];
  const descendants = [];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const child of byParent.get(current) || []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      descendants.push(child);
      queue.push(child.pid);
    }
  }
  return descendants;
}

/** Determine whether a root process currently has active non-trivial work running in children. */
export function inspectDescendantActivity(rootPid, rows, { unwrapPty = false } = {}) {
  const descendants = getDescendants(rootPid, rows);
  const nonShell = descendants.filter(
    (d) => !SHELL_ONLY_RE.test(d.comm) && !IGNORE_CMD_RE.test(d.comm),
  );

  let effectiveWorkers = nonShell;
  // Under PTY bridge (`python3` or `script`), the direct child of `rootPid` is `<cmd>` itself.
  // Only count grandchildren (or active CPU/running state on `<cmd>`) as active background work.
  if (unwrapPty) {
    const directAgent = nonShell.find((d) => d.ppid === rootPid);
    if (directAgent) {
      effectiveWorkers = nonShell.filter((d) => d.pid !== directAgent.pid);
      if (/^[RD]/.test(directAgent.state) || directAgent.cpu >= 0.5) {
        effectiveWorkers.push(directAgent);
      }
    }
  }

  const activeWorkers = effectiveWorkers.filter(
    (d) => /^[RD]/.test(d.state) || d.cpu >= 0.3 || effectiveWorkers.length > 0,
  );
  return {
    descendantCount: descendants.length,
    nonShellCount: effectiveWorkers.length,
    hasActiveWork: activeWorkers.length > 0,
    activeComms: [...new Set(activeWorkers.map((w) => w.comm))].slice(0, 5),
  };
}

/** Discover live coding-agent processes currently running on this host. */
export function findRunningAgentProcesses(mockPsOutput) {
  const rows = listProcesses(mockPsOutput);
  const found = [];
  for (const row of rows) {
    if (IGNORE_CMD_RE.test(row.args)) continue;
    for (const pat of AGENT_BIN_PATTERNS) {
      if (pat.re.test(row.args) || pat.re.test(row.comm)) {
        const activity = inspectDescendantActivity(row.pid, rows);
        found.push({
          ...row,
          agent: pat.agent,
          activity,
        });
        break;
      }
    }
  }
  return found;
}
