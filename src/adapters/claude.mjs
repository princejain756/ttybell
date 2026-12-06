import os from "node:os";
import path from "node:path";
import { findFilesRecursive, parseTimestampMs, readTailJsonl, summarizeCommand } from "../utils.mjs";

const CLAUDE_DONE_TYPES = new Set(["stop_hook_summary"]);

/** Inspect parsed records of a single Claude Code JSONL file and extract current session state. */
export function analyzeClaudeTranscript(records, { filePath = "", mtimeMs = 0, nowMs = Date.now(), thresholdSec = 10, hookEvent = null, liveProcesses = [] } = {}) {
  const openTools = new Map();
  let sessionId = path.basename(filePath, ".jsonl") || "claude-session";
  let cwd = null;
  let lastTsMs = mtimeMs;
  let completed = false;
  let lastPrompt = "";
  let lastErrorText = "";

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const tsMs = parseTimestampMs(rec.timestamp);
    if (tsMs) lastTsMs = tsMs;
    if (rec.sessionId) sessionId = String(rec.sessionId);
    if (rec.cwd) cwd = String(rec.cwd);

    if (rec.type === "last-prompt" && rec.lastPrompt) {
      lastPrompt = String(rec.lastPrompt);
    }

    if (rec.type === "assistant" && rec.message && Array.isArray(rec.message.content)) {
      completed = false;
      for (const block of rec.message.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_use" && block.id) {
          openTools.set(String(block.id), {
            id: String(block.id),
            name: String(block.name || "tool"),
            input: block.input,
            tsMs: tsMs || lastTsMs,
          });
        }
      }
    } else if (rec.type === "user" && rec.message && Array.isArray(rec.message.content)) {
      for (const block of rec.message.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_result" && block.tool_use_id) {
          openTools.delete(String(block.tool_use_id));
        }
      }
    } else if (
      (rec.type === "system" && CLAUDE_DONE_TYPES.has(rec.subtype)) ||
      rec.type === "cost-state"
    ) {
      if (openTools.size === 0) completed = true;
    }

    if (rec.isApiErrorMessage || rec.error) {
      lastErrorText = String(rec.error || rec.message || "");
    }
  }

  const claudeProcs = liveProcesses.filter((p) => p.agent === "claude");
  const hasLivePid = claudeProcs.some((p) => !cwd || p.args.includes(cwd) || p.args.includes(sessionId));
  const childWorking = claudeProcs.some((p) => p.activity?.hasActiveWork);

  // Explicit hook event takes priority over stale file inference when newer or recent
  if (hookEvent && (!lastTsMs || hookEvent.tsMs >= lastTsMs - 2000)) {
    const waitSeconds = Math.max(0, Math.round((nowMs - hookEvent.tsMs) / 1000));
    const state =
      hookEvent.kind === "completed"
        ? "completed"
        : hookEvent.kind === "waiting-approval" || hookEvent.kind === "waiting-auth"
          ? (childWorking ? "working" : hookEvent.kind)
          : hookEvent.kind === "stalled"
            ? "stalled"
            : "working";
    return {
      id: `claude:${sessionId}`,
      sessionId,
      agent: "claude",
      state,
      waitSeconds,
      pendingCommand: hookEvent.pendingCommand || "",
      cwd,
      lastEventAt: new Date(hookEvent.tsMs).toISOString(),
      hasLivePid: true,
      source: "claude-hook",
      filePath,
      alertable: state === "waiting-approval" || state === "waiting-auth" || (state === "stalled" && waitSeconds >= thresholdSec),
    };
  }

  const latestOpen = [...openTools.values()].at(-1) || null;
  const ageSec = lastTsMs ? Math.max(0, Math.round((nowMs - lastTsMs) / 1000)) : 0;

  let state = "idle";
  let pendingCommand = "";
  let waitSeconds = 0;

  if (completed) {
    state = "completed";
  } else if (latestOpen) {
    waitSeconds = Math.max(0, Math.round((nowMs - latestOpen.tsMs) / 1000));
    pendingCommand = `${latestOpen.name}: ${summarizeCommand(latestOpen.input, 60)}`;
    if (childWorking || waitSeconds < thresholdSec) {
      state = "working";
    } else if (/auth|token|login|401|403/i.test(lastErrorText)) {
      state = "waiting-auth";
    } else if (hasLivePid || claudeProcs.length === 0 && waitSeconds < thresholdSec * 6 && liveProcesses.length === 0) {
      // Wait for explicit approval when a live process is blocked or in unit tests with no ps table
      state = "waiting-approval";
    } else {
      state = "abandoned";
    }
  } else if (ageSec < thresholdSec) {
    state = "working";
    pendingCommand = summarizeCommand(lastPrompt, 60);
  } else {
    state = hasLivePid ? "idle" : "completed";
  }

  return {
    id: `claude:${sessionId}`,
    sessionId,
    agent: "claude",
    state,
    waitSeconds,
    pendingCommand,
    cwd,
    lastEventAt: lastTsMs ? new Date(lastTsMs).toISOString() : null,
    hasLivePid,
    source: "claude-jsonl",
    filePath,
    alertable: (state === "waiting-approval" || state === "waiting-auth") && hasLivePid,
  };
}

/** Scan recent Claude Code sessions and hook events. */
export function scanClaudeSessions({
  claudeProjectsDir = path.join(os.homedir(), ".claude", "projects"),
  hookEventsBySession = new Map(),
  liveProcesses = [],
  windowMs = 30 * 60 * 1000,
  thresholdSec = 10,
  nowMs = Date.now(),
} = {}) {
  const files = findFilesRecursive(claudeProjectsDir, {
    ext: ".jsonl",
    minMtimeMs: nowMs - windowMs,
    maxDepth: 3,
  });

  const sessions = [];
  const seenIds = new Set();

  for (const file of files.slice(0, 25)) {
    const records = readTailJsonl(file.path);
    if (records.length === 0) continue;
    const baseId = path.basename(file.path, ".jsonl");
    const sessionRow = records.find((r) => r?.sessionId);
    const sid = String(sessionRow?.sessionId || baseId);
    seenIds.add(sid);
    sessions.push(
      analyzeClaudeTranscript(records, {
        filePath: file.path,
        mtimeMs: file.mtimeMs,
        nowMs,
        thresholdSec,
        hookEvent: hookEventsBySession.get(sid) || null,
        liveProcesses,
      }),
    );
  }

  // Also include recent hook-only sessions whose JSONL wasn't in projects scan
  for (const [sid, hookEvent] of hookEventsBySession.entries()) {
    if (seenIds.has(sid)) continue;
    sessions.push(
      analyzeClaudeTranscript([], {
        filePath: "",
        mtimeMs: hookEvent.tsMs,
        nowMs,
        thresholdSec,
        hookEvent,
        liveProcesses,
      }),
    );
  }

  return sessions;
}
