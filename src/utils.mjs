import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Resolve a `~`-prefixed path to the user's home directory. */
export function expandHome(target) {
  if (!target) return os.homedir();
  if (target === "~") return os.homedir();
  if (target.startsWith("~/")) return path.join(os.homedir(), target.slice(2));
  return path.resolve(target);
}

/** Return the directory used by ttybell for event/alert state. */
export function getTtybellDir(customDir) {
  return customDir ? expandHome(customDir) : path.join(os.homedir(), ".ttybell");
}

/** Ensure a directory exists cleanly. */
export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/** Strip ANSI escape sequences and control characters cleanly. */
export function stripAnsi(text) {
  if (!text) return "";
  // Matches CSI, OSC, and single-char ESC sequences
  return String(text)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "")
    .replace(/\r/g, "\n");
}

/** Format elapsed seconds into a compact human string (e.g. `4s`, `2m 14s`). */
export function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.round(totalSeconds || 0));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const mRem = mins % 60;
  return mRem > 0 ? `${hrs}h ${mRem}m` : `${hrs}h`;
}

/** Compact a command/argument string to a safe single-line snippet. */
export function summarizeCommand(input, maxLen = 72) {
  if (input == null) return "";
  let raw = "";
  if (typeof input === "string") {
    raw = input;
  } else if (typeof input === "object") {
    raw =
      input.command ||
      input.cmd ||
      input.file_path ||
      input.path ||
      input.url ||
      input.query ||
      JSON.stringify(input);
  } else {
    raw = String(input);
  }
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

/** Read parsed JSON lines from the tail of a JSONL file without loading multi-MB blobs needlessly. */
export function readTailJsonl(filePath, maxBytes = 256 * 1024) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return [];
    const readLen = Math.min(stat.size, maxBytes);
    const start = Math.max(0, stat.size - readLen);
    const fd = fs.openSync(filePath, "r");
    let chunk = "";
    try {
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
      chunk = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const lines = chunk.split(/\r?\n/);
    if (start > 0 && lines.length > 0) lines.shift();
    const out = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed));
      } catch {
        // Ignore truncated partial JSON line
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Walk a root directory recursively and return files matching an optional extension & mtime cutoff. */
export function findFilesRecursive(rootDir, { ext = ".jsonl", minMtimeMs = 0, maxDepth = 5 } = {}) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && (!ext || entry.name.endsWith(ext))) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= minMtimeMs) {
            results.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {
          // Ignore disappeared file
        }
      }
    }
  }

  walk(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

/** Parse ISO timestamp or numeric epoch milliseconds safely. */
export function parseTimestampMs(ts) {
  if (typeof ts === "number" && Number.isFinite(ts)) {
    return ts > 1e12 ? ts : ts * 1000;
  }
  if (typeof ts === "string" && ts.trim()) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}
