import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { inspectDescendantActivity, listProcesses } from "../process_tree.mjs";
import { stripAnsi, summarizeCommand } from "../utils.mjs";

const APPROVAL_PATTERNS = [
  /\[y\/n\]/i,
  /\(y\/n\)/i,
  /\byes\/no\b/i,
  /\ballow(?: command| this| once| always)?\s*[?:]/i,
  /\bapprove(?: this)?\b.*[?:]/i,
  /\bpermission(?: to run| requested| denied)?\b/i,
  /\bdo you want to (?:proceed|continue|run|allow)\b/i,
  /\bpress enter to continue\b/i,
  /\bwaiting for (?:user )?(?:input|approval|confirmation)\b/i,
];

const AUTH_PATTERNS = [
  /\benter (?:your )?(?:password|passphrase|pin|otp|token)\b\s*[:?]/i,
  /\bre-?authenticate\b/i,
  /\btoken expired\b/i,
  /\blogin required\b/i,
  /\bplease run .*login\b/i,
  /\b401 unauthorized\b/i,
];

/** Inspect stripped rolling terminal text for approval or authentication waits. */
export function classifyPromptText(rawText) {
  const clean = stripAnsi(rawText);
  const lines = clean
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const tailText = lines.slice(-6).join(" | ");
  const lastLine = lines.at(-1) || "";

  for (const re of AUTH_PATTERNS) {
    if (re.test(tailText)) {
      return {
        state: "waiting-auth",
        reason: "matched-auth-prompt",
        promptSnippet: summarizeCommand(lastLine || tailText, 80),
      };
    }
  }
  for (const re of APPROVAL_PATTERNS) {
    if (re.test(tailText)) {
      return {
        state: "waiting-approval",
        reason: "matched-approval-prompt",
        promptSnippet: summarizeCommand(lastLine || tailText, 80),
      };
    }
  }
  return null;
}

const PY_PTY_BRIDGE = `
import os, pty, select, signal, sys

argv = sys.argv[1:]
pid, master_fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)

def _forward_sig(sig, _frame):
    try:
        os.kill(pid, sig)
    except OSError:
        pass

signal.signal(signal.SIGINT, _forward_sig)
signal.signal(signal.SIGTERM, _forward_sig)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
stdin_open = True
while True:
    rfds = [master_fd] + ([stdin_fd] if stdin_open else [])
    try:
        ready, _, _ = select.select(rfds, [], [], 0.25)
    except InterruptedError:
        continue
    if master_fd in ready:
        try:
            data = os.read(master_fd, 4096)
        except OSError:
            data = b""
        if not data:
            break
        os.write(stdout_fd, data)
    if stdin_open and stdin_fd in ready:
        try:
            in_data = os.read(stdin_fd, 4096)
        except OSError:
            in_data = b""
        if not in_data:
            stdin_open = False
        else:
            os.write(master_fd, in_data)

_, status = os.waitpid(pid, 0)
os.close(master_fd)
if os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(1)
`.trim();

function buildSpawnSpec(cmdArgs, noPty) {
  if (!noPty && (fs.existsSync("/usr/bin/python3") || fs.existsSync("/opt/homebrew/bin/python3"))) {
    const pyBin = fs.existsSync("/opt/homebrew/bin/python3") ? "/opt/homebrew/bin/python3" : "/usr/bin/python3";
    return { bin: pyBin, args: ["-u", "-c", PY_PTY_BRIDGE, ...cmdArgs], pty: true };
  }
  return { bin: cmdArgs[0], args: cmdArgs.slice(1), pty: false };
}

/** Run any coding-agent CLI under a transparent pass-through watcher. */
export function runWrappedCommand({
  cmdArgs,
  thresholdSec = 8,
  promptGraceMs = 200,
  pollMs = 150,
  noPty = false,
  dispatcher = null,
  passthrough = true,
  stdinStream = process.stdin,
  stdoutStream = process.stdout,
  stderrStream = process.stderr,
} = {}) {
  if (!Array.isArray(cmdArgs) || cmdArgs.length === 0) {
    throw new Error("wrap requires a command after --");
  }

  const agentName = path.basename(cmdArgs[0]);
  const spec = buildSpawnSpec(cmdArgs, noPty);
  const startedAt = Date.now();

  let tailBuffer = "";
  let lastOutputAt = startedAt;
  let lastPromptMatchedAt = null;
  let idleConfirmCount = 0;
  let activeAlert = null;
  const alerts = [];
  let maxResumedAfterMs = 0;

  return new Promise((resolve, reject) => {
    const child = spawn(spec.bin, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    const onStdinData = (chunk) => {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(chunk);
      }
      if (activeAlert) {
        activeAlert.resumedAt = Date.now();
        activeAlert.blockedMs = activeAlert.resumedAt - activeAlert.promptAt;
        if (activeAlert.blockedMs > maxResumedAfterMs) maxResumedAfterMs = activeAlert.blockedMs;
        activeAlert = null;
      }
    };
    const onStdinEnd = () => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    };

    if (stdinStream && typeof stdinStream.on === "function") {
      stdinStream.on("data", onStdinData);
      stdinStream.on("end", onStdinEnd);
    }

    const handleOutput = (chunk, targetStream) => {
      const now = Date.now();
      const text = chunk.toString("utf8");
      if (passthrough && targetStream) targetStream.write(chunk);
      lastOutputAt = now;
      idleConfirmCount = 0;
      tailBuffer = (tailBuffer + stripAnsi(text)).slice(-2048);

      const match = classifyPromptText(tailBuffer);
      if (match) {
        if (!lastPromptMatchedAt) lastPromptMatchedAt = now;
      } else {
        lastPromptMatchedAt = null;
        if (activeAlert) {
          activeAlert.resumedAt = now;
          activeAlert.blockedMs = now - activeAlert.promptAt;
          activeAlert = null;
        }
      }
    };

    child.stdout.on("data", (chunk) => handleOutput(chunk, stdoutStream));
    child.stderr.on("data", (chunk) => handleOutput(chunk, stderrStream));

    const timer = setInterval(async () => {
      const now = Date.now();
      const idleMs = now - lastOutputAt;
      if (activeAlert) {
        activeAlert.waitSeconds = Math.round((now - activeAlert.promptAt) / 1000);
        return;
      }

      const promptMatch = classifyPromptText(tailBuffer);
      if (promptMatch && idleMs >= promptGraceMs) {
        const promptAt = lastPromptMatchedAt || lastOutputAt;
        const latencyMs = now - promptAt;
        const alertObj = {
          id: `wrap:${agentName}:${child.pid}`,
          agent: agentName,
          state: promptMatch.state,
          reason: promptMatch.reason,
          pendingCommand: promptMatch.promptSnippet,
          cwd: process.cwd(),
          waitSeconds: Math.round(idleMs / 1000),
          detectionLatencyMs: latencyMs,
          promptAt,
          detectedAt: now,
        };
        activeAlert = alertObj;
        alerts.push(alertObj);
        if (dispatcher) await dispatcher.notify(alertObj, now);
        return;
      }

      if (idleMs >= thresholdSec * 1000) {
        const rows = listProcesses();
        const activity = inspectDescendantActivity(child.pid, rows, { unwrapPty: spec.pty });
        if (activity.hasActiveWork) {
          idleConfirmCount = 0;
          return;
        }
        // Require 2 consecutive idle polls so process teardown between child exit and parent close never false-alerts
        idleConfirmCount += 1;
        if (idleConfirmCount < 2) {
          return;
        }
        const alertObj = {
          id: `wrap:${agentName}:${child.pid}`,
          agent: agentName,
          state: "stalled",
          reason: "idle-no-active-children",
          pendingCommand: summarizeCommand(tailBuffer.split("\n").filter(Boolean).at(-1) || "", 72),
          cwd: process.cwd(),
          waitSeconds: Math.round(idleMs / 1000),
          detectionLatencyMs: idleMs,
          promptAt: lastOutputAt,
          detectedAt: now,
        };
        activeAlert = alertObj;
        alerts.push(alertObj);
        if (dispatcher) await dispatcher.notify(alertObj, now);
      }
    }, pollMs);

    const cleanupListeners = () => {
      clearInterval(timer);
      if (stdinStream && typeof stdinStream.off === "function") {
        stdinStream.off("data", onStdinData);
        stdinStream.off("end", onStdinEnd);
      }
    };

    child.on("error", (err) => {
      cleanupListeners();
      reject(err);
    });

    child.on("close", (code) => {
      cleanupListeners();
      resolve({
        exitCode: code ?? 0,
        durationMs: Date.now() - startedAt,
        pty: spec.pty,
        alerts,
        maxResumedAfterMs,
      });
    });
  });
}
