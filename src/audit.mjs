import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFilesRecursive, formatDuration, parseTimestampMs, summarizeCommand } from "./utils.mjs";

function parseFullJsonl(filePath) {
  try {
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t));
      } catch {
        // Skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

function collectClaudeWaits(filePath, { minGapSec, maxGapSec }) {
  const records = parseFullJsonl(filePath);
  const pending = new Map();
  const waits = [];
  let cwd = null;
  let sessionId = path.basename(filePath, ".jsonl");
  let toolCalls = 0;

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    if (rec.cwd) cwd = String(rec.cwd);
    if (rec.sessionId) sessionId = String(rec.sessionId);
    const tsMs = parseTimestampMs(rec.timestamp);
    if (!tsMs) continue;

    if (rec.type === "assistant" && Array.isArray(rec.message?.content)) {
      for (const blk of rec.message.content) {
        if (blk?.type === "tool_use" && blk.id) {
          toolCalls += 1;
          pending.set(String(blk.id), {
            tool: String(blk.name || "tool"),
            cmd: summarizeCommand(blk.input, 56),
            tsMs,
          });
        }
      }
    } else if (rec.type === "user" && Array.isArray(rec.message?.content)) {
      for (const blk of rec.message.content) {
        if (blk?.type === "tool_result" && blk.tool_use_id) {
          const started = pending.get(String(blk.tool_use_id));
          if (started) {
            pending.delete(String(blk.tool_use_id));
            const waitSec = Math.round((tsMs - started.tsMs) / 1000);
            if (waitSec >= minGapSec && waitSec <= maxGapSec) {
              waits.push({
                agent: "claude",
                sessionId,
                project: cwd ? path.basename(cwd) : "unknown",
                tool: started.tool,
                command: started.cmd,
                waitSeconds: waitSec,
                at: new Date(started.tsMs).toISOString(),
              });
            }
          }
        }
      }
    }
  }
  return { toolCalls, waits, unresolvedCount: pending.size };
}

function collectCodexWaits(filePath, { minGapSec, maxGapSec }) {
  const records = parseFullJsonl(filePath);
  const pending = new Map();
  const waits = [];
  let cwd = null;
  let sessionId = path.basename(filePath, ".jsonl");
  let toolCalls = 0;

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const pl = rec.payload && typeof rec.payload === "object" ? rec.payload : {};
    if (rec.type === "session_meta") {
      if (pl.id) sessionId = String(pl.id);
      if (pl.cwd) cwd = String(pl.cwd);
    } else if (rec.type === "turn_context" && pl.cwd) {
      cwd = String(pl.cwd);
    }

    const tsMs = parseTimestampMs(rec.timestamp);
    if (!tsMs || rec.type !== "response_item") continue;

    if ((pl.type === "function_call" || pl.type === "custom_tool_call") && pl.call_id) {
      toolCalls += 1;
      pending.set(String(pl.call_id), {
        tool: String(pl.name || pl.type),
        cmd: summarizeCommand(pl.arguments ?? pl.input ?? "", 56),
        tsMs,
      });
    } else if ((pl.type === "function_call_output" || pl.type === "custom_tool_call_output") && pl.call_id) {
      const started = pending.get(String(pl.call_id));
      if (started) {
        pending.delete(String(pl.call_id));
        const waitSec = Math.round((tsMs - started.tsMs) / 1000);
        if (waitSec >= minGapSec && waitSec <= maxGapSec) {
          waits.push({
            agent: "codex",
            sessionId,
            project: cwd ? path.basename(cwd) : "unknown",
            tool: started.tool,
            command: started.cmd,
            waitSeconds: waitSec,
            at: new Date(started.tsMs).toISOString(),
          });
        }
      }
    }
  }
  return { toolCalls, waits, unresolvedCount: pending.size };
}

/** Audit historical Claude Code and Codex transcripts for tool-call wait gaps. */
export function runHistoricalAudit({
  claudeProjectsDir = path.join(os.homedir(), ".claude", "projects"),
  codexSessionsDir = path.join(os.homedir(), ".codex", "sessions"),
  days = 14,
  minGapSec = 30,
  maxGapSec = 1800,
  nowMs = Date.now(),
} = {}) {
  const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
  const claudeFiles = findFilesRecursive(claudeProjectsDir, { ext: ".jsonl", minMtimeMs: cutoff, maxDepth: 3 });
  const codexFiles = findFilesRecursive(codexSessionsDir, { ext: ".jsonl", minMtimeMs: cutoff, maxDepth: 5 });

  let totalToolCalls = 0;
  let unresolvedCalls = 0;
  const allWaits = [];

  for (const f of claudeFiles) {
    const res = collectClaudeWaits(f.path, { minGapSec, maxGapSec });
    totalToolCalls += res.toolCalls;
    unresolvedCalls += res.unresolvedCount;
    allWaits.push(...res.waits);
  }
  for (const f of codexFiles) {
    const res = collectCodexWaits(f.path, { minGapSec, maxGapSec });
    totalToolCalls += res.toolCalls;
    unresolvedCalls += res.unresolvedCount;
    allWaits.push(...res.waits);
  }

  allWaits.sort((a, b) => b.waitSeconds - a.waitSeconds);
  const totalWaitSec = allWaits.reduce((sum, w) => sum + w.waitSeconds, 0);
  const sortedAsc = [...allWaits].map((w) => w.waitSeconds).sort((a, b) => a - b);
  const medianWaitSec = sortedAsc.length > 0 ? sortedAsc[Math.floor(sortedAsc.length / 2)] : 0;

  return {
    days,
    minGapSec,
    maxGapSec,
    sessionsScanned: claudeFiles.length + codexFiles.length,
    claudeSessions: claudeFiles.length,
    codexSessions: codexFiles.length,
    totalToolCalls,
    longWaitsCount: allWaits.length,
    unresolvedCalls,
    totalWaitSeconds: totalWaitSec,
    totalWaitFormatted: formatDuration(totalWaitSec),
    medianWaitSeconds: medianWaitSec,
    longestWaitSeconds: allWaits[0]?.waitSeconds || 0,
    topWaits: allWaits.slice(0, 10),
  };
}

/** Render audit summary as plain terminal output. */
export function formatAuditReport(audit) {
  const lines = [
    `ttybell audit (last ${audit.days}d, gaps ${audit.minGapSec}s..${audit.maxGapSec}s)`,
    `Sessions scanned : ${audit.sessionsScanned} (claude=${audit.claudeSessions}, codex=${audit.codexSessions})`,
    `Tool calls parsed: ${audit.totalToolCalls} (unresolved=${audit.unresolvedCalls})`,
    `Long wait gaps   : ${audit.longWaitsCount} (total=${audit.totalWaitFormatted}, median=${formatDuration(audit.medianWaitSeconds)}, max=${formatDuration(audit.longestWaitSeconds)})`,
  ];
  if (audit.topWaits.length > 0) {
    lines.push("", "WAIT     AGENT   TOOL             PROJECT                 COMMAND");
    for (const w of audit.topWaits) {
      lines.push(
        `${formatDuration(w.waitSeconds).padEnd(8)} ${w.agent.padEnd(7)} ${w.tool.slice(0, 16).padEnd(16)} ${w.project.slice(0, 23).padEnd(23)} ${w.command.slice(0, 48)}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
