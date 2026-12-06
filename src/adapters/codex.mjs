import os from "node:os";
import path from "node:path";
import { findFilesRecursive, parseTimestampMs, readTailJsonl, summarizeCommand } from "../utils.mjs";

/** Inspect parsed records of a single Codex CLI rollout JSONL file and extract current state. */
export function analyzeCodexTranscript(records, { filePath = "", mtimeMs = 0, nowMs = Date.now(), thresholdSec = 10, liveProcesses = [] } = {}) {
  let sessionId = path.basename(filePath, ".jsonl") || "codex-session";
  let cwd = null;
  let lastTsMs = mtimeMs;
  let turnActive = false;
  let completed = false;
  let explicitApproval = null;
  let lastAgentMsg = "";
  const openCalls = new Map();

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const tsMs = parseTimestampMs(rec.timestamp);
    if (tsMs) lastTsMs = tsMs;
    const pl = rec.payload && typeof rec.payload === "object" ? rec.payload : {};

    if (rec.type === "session_meta") {
      if (pl.id) sessionId = String(pl.id);
      if (pl.cwd) cwd = String(pl.cwd);
      continue;
    }

    if (rec.type === "turn_context" && pl.cwd) {
      cwd = String(pl.cwd);
    }

    if (rec.type === "event_msg") {
      const evType = pl.type;
      if (evType === "task_started") {
        turnActive = true;
        completed = false;
        explicitApproval = null;
      } else if (evType === "task_complete" || evType === "turn_aborted") {
        turnActive = false;
        completed = true;
        explicitApproval = null;
        openCalls.clear();
        if (pl.last_agent_message) lastAgentMsg = String(pl.last_agent_message);
      } else if (
        evType === "exec_approval_request" ||
        evType === "apply_patch_approval_request" ||
        evType === "request_user_input"
      ) {
        explicitApproval = {
          tsMs: tsMs || lastTsMs,
          command: summarizeCommand(pl.command || pl.parsed_cmd || pl.reason || evType, 68),
        };
      }
      continue;
    }

    if (rec.type === "response_item") {
      const itemType = pl.type;
      if (itemType === "function_call" || itemType === "custom_tool_call") {
        const callId = String(pl.call_id || pl.id || `${itemType}:${tsMs || lastTsMs}`);
        openCalls.set(callId, {
          callId,
          name: String(pl.name || itemType),
          args: pl.arguments ?? pl.input ?? "",
          tsMs: tsMs || lastTsMs,
        });
        explicitApproval = null;
      } else if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
        if (pl.call_id) openCalls.delete(String(pl.call_id));
      } else if (itemType === "agent_message" && pl.message) {
        lastAgentMsg = String(pl.message);
      }
    }
  }

  const codexProcs = liveProcesses.filter((p) => p.agent === "codex");
  const hasLivePid = codexProcs.some((p) => !cwd || p.args.includes(cwd) || p.args.includes(sessionId));
  const childWorking = codexProcs.some((p) => p.activity?.hasActiveWork);

  let state = "idle";
  let waitSeconds = 0;
  let pendingCommand = "";

  if (completed) {
    state = "completed";
    pendingCommand = summarizeCommand(lastAgentMsg, 60);
  } else if (explicitApproval) {
    waitSeconds = Math.max(0, Math.round((nowMs - explicitApproval.tsMs) / 1000));
    pendingCommand = explicitApproval.command;
    state = childWorking ? "working" : "waiting-approval";
  } else if (openCalls.size > 0) {
    const latest = [...openCalls.values()].at(-1);
    waitSeconds = Math.max(0, Math.round((nowMs - latest.tsMs) / 1000));
    pendingCommand = `${latest.name}: ${summarizeCommand(latest.args, 56)}`;
    if (childWorking || waitSeconds < thresholdSec) {
      state = "working";
    } else if (hasLivePid || liveProcesses.length === 0) {
      state = "waiting-approval";
    } else {
      state = "abandoned";
    }
  } else if (turnActive) {
    const gap = lastTsMs ? Math.max(0, Math.round((nowMs - lastTsMs) / 1000)) : 0;
    if (childWorking || gap < thresholdSec) {
      state = "working";
    } else if (hasLivePid) {
      state = "stalled";
      waitSeconds = gap;
    } else {
      state = "abandoned";
    }
  } else {
    state = "completed";
  }

  return {
    id: `codex:${sessionId}`,
    sessionId,
    agent: "codex",
    state,
    waitSeconds,
    pendingCommand,
    cwd,
    lastEventAt: lastTsMs ? new Date(lastTsMs).toISOString() : null,
    hasLivePid,
    source: "codex-jsonl",
    filePath,
    alertable:
      (state === "waiting-approval" || state === "waiting-auth" || state === "stalled") &&
      (Boolean(explicitApproval) || hasLivePid),
  };
}

/** Scan recent Codex CLI rollout JSONL sessions on disk. */
export function scanCodexSessions({
  codexSessionsDir = path.join(os.homedir(), ".codex", "sessions"),
  liveProcesses = [],
  windowMs = 30 * 60 * 1000,
  thresholdSec = 10,
  nowMs = Date.now(),
} = {}) {
  const files = findFilesRecursive(codexSessionsDir, {
    ext: ".jsonl",
    minMtimeMs: nowMs - windowMs,
    maxDepth: 5,
  });

  const sessions = [];
  for (const file of files.slice(0, 25)) {
    const records = readTailJsonl(file.path);
    if (records.length === 0) continue;
    sessions.push(
      analyzeCodexTranscript(records, {
        filePath: file.path,
        mtimeMs: file.mtimeMs,
        nowMs,
        thresholdSec,
        liveProcesses,
      }),
    );
  }
  return sessions;
}
