import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDir, getTtybellDir, parseTimestampMs, readTailJsonl, summarizeCommand } from "../utils.mjs";

export const CLAUDE_HOOK_EVENTS = [
  "PermissionRequest",
  "Elicitation",
  "StopFailure",
  "PostToolUse",
  "SessionEnd",
];

const CLEARING_EVENTS = new Set(["PostToolUse", "PostToolUseFailure", "ElicitationResult", "SessionEnd"]);

/** Normalize a Claude Code hook stdin payload into a flat ttybell event record. */
export function buildHookEventRecord(stdinPayload, { eventName, nowMs = Date.now() } = {}) {
  const payload = stdinPayload && typeof stdinPayload === "object" ? stdinPayload : {};
  const resolvedEvent = payload.hook_event_name || eventName || "Notification";
  const toolName = payload.tool_name || payload.toolName || null;
  const toolInput = payload.tool_input ?? payload.toolInput ?? payload.message ?? payload.reason ?? null;

  let kind = "activity";
  if (resolvedEvent === "PermissionRequest" || resolvedEvent === "Elicitation") {
    kind = "waiting-approval";
  } else if (resolvedEvent === "StopFailure") {
    const msg = String(payload.error || payload.message || "").toLowerCase();
    kind = /auth|token|login|401|403|unauthorized/.test(msg) ? "waiting-auth" : "stalled";
  } else if (CLEARING_EVENTS.has(resolvedEvent)) {
    kind = resolvedEvent === "SessionEnd" ? "completed" : "working";
  }

  return {
    timestamp: new Date(nowMs).toISOString(),
    tsMs: nowMs,
    agent: "claude",
    sessionId: String(payload.session_id || payload.sessionId || "default"),
    cwd: payload.cwd || null,
    event: resolvedEvent,
    kind,
    toolName,
    pendingCommand: summarizeCommand(toolInput || toolName || resolvedEvent, 84),
    reason: payload.message || payload.error || null,
  };
}

/** Append a normalized hook event into `<ttybellDir>/events.jsonl`. */
export function emitHookEvent({ stdinText = "", eventName, ttybellDir, nowMs = Date.now() } = {}) {
  let parsed = {};
  const trimmed = String(stdinText || "").trim();
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = { message: trimmed };
    }
  }
  const record = buildHookEventRecord(parsed, { eventName, nowMs });
  const dir = getTtybellDir(ttybellDir);
  ensureDir(dir);
  const eventsPath = path.join(dir, "events.jsonl");
  fs.appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, "utf8");
  return { record, eventsPath };
}

/** Load recent hook events grouped by sessionId (latest wins). */
export function readLatestHookEvents({ ttybellDir, windowMs = 60 * 60 * 1000, nowMs = Date.now() } = {}) {
  const dir = getTtybellDir(ttybellDir);
  const eventsPath = path.join(dir, "events.jsonl");
  const rows = readTailJsonl(eventsPath, 512 * 1024);
  const bySession = new Map();
  for (const row of rows) {
    const tsMs = row.tsMs ?? parseTimestampMs(row.timestamp);
    if (!tsMs || nowMs - tsMs > windowMs) continue;
    if (!row.sessionId) continue;
    bySession.set(String(row.sessionId), { ...row, tsMs });
  }
  return bySession;
}

/** Build the command string written into Claude Code hooks configuration. */
export function hookCommandForEvent(eventName, notifyArgs = "--notify") {
  return `npx --yes --offline ttybell hook emit --event ${eventName} ${notifyArgs}`.trim();
}

/** Install non-destructive ttybell hook entries into Claude settings.json. */
export function installClaudeHooks({
  settingsPath = path.join(os.homedir(), ".claude", "settings.json"),
  commandBinary = "ttybell",
  dryRun = false,
} = {}) {
  let current = {};
  if (fs.existsSync(settingsPath)) {
    current = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  }
  const next = structuredClone(current);
  next.hooks = next.hooks && typeof next.hooks === "object" ? next.hooks : {};

  let added = 0;
  for (const eventName of CLAUDE_HOOK_EVENTS) {
    const list = Array.isArray(next.hooks[eventName]) ? next.hooks[eventName] : [];
    const cmd = `${commandBinary} hook emit --event ${eventName}${eventName === "PermissionRequest" || eventName === "Elicitation" ? " --notify" : ""}`;
    const alreadyPresent = list.some(
      (entry) =>
        entry &&
        Array.isArray(entry.hooks) &&
        entry.hooks.some((h) => typeof h?.command === "string" && h.command.includes("ttybell hook emit")),
    );
    if (!alreadyPresent) {
      list.push({
        matcher: "*",
        hooks: [{ type: "command", command: cmd, timeout: 5 }],
      });
      added += 1;
    }
    next.hooks[eventName] = list;
  }

  let backupPath = null;
  if (!dryRun) {
    ensureDir(path.dirname(settingsPath));
    if (fs.existsSync(settingsPath)) {
      backupPath = `${settingsPath}.ttybell.bak`;
      fs.copyFileSync(settingsPath, backupPath);
    }
    fs.writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  }
  return { settingsPath, backupPath, added, dryRun, settings: next };
}

/** Remove only ttybell hook entries from Claude settings.json cleanly. */
export function uninstallClaudeHooks({
  settingsPath = path.join(os.homedir(), ".claude", "settings.json"),
  dryRun = false,
} = {}) {
  if (!fs.existsSync(settingsPath)) {
    return { settingsPath, removed: 0, dryRun };
  }
  const current = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const next = structuredClone(current);
  let removed = 0;
  if (next.hooks && typeof next.hooks === "object") {
    for (const [eventName, entries] of Object.entries(next.hooks)) {
      if (!Array.isArray(entries)) continue;
      const kept = entries.filter((entry) => {
        const isTtybell =
          entry &&
          Array.isArray(entry.hooks) &&
          entry.hooks.some((h) => typeof h?.command === "string" && h.command.includes("ttybell hook emit"));
        if (isTtybell) removed += 1;
        return !isTtybell;
      });
      if (kept.length === 0) {
        delete next.hooks[eventName];
      } else {
        next.hooks[eventName] = kept;
      }
    }
  }
  if (!dryRun && removed > 0) {
    fs.writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  }
  return { settingsPath, removed, dryRun };
}
