import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { analyzeClaudeTranscript, scanClaudeSessions } from "../src/adapters/claude.mjs";
import { analyzeCodexTranscript } from "../src/adapters/codex.mjs";
import { emitHookEvent, installClaudeHooks, readLatestHookEvents, uninstallClaudeHooks } from "../src/adapters/hooks.mjs";
import { classifyPromptText, runWrappedCommand } from "../src/adapters/pty_wrap.mjs";
import { runHistoricalAudit } from "../src/audit.mjs";
import { AlertDispatcher, formatAlertPayload, resolveNtfyUrl } from "../src/notify.mjs";
import { findRunningAgentProcesses, inspectDescendantActivity, parsePsOutput } from "../src/process_tree.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Claude adapter distinguishes unresolved tool_use vs resolved vs completed", () => {
  const now = Date.parse("2026-12-06T10:00:30Z");
  const openRecords = [
    {
      type: "assistant",
      timestamp: "2026-12-06T10:00:00Z",
      sessionId: "sess-1",
      cwd: "/tmp/demo",
      message: { content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "rm -rf ./dist" } }] },
    },
  ];
  const liveProcs = [{ pid: 1001, ppid: 1, cpu: 0, state: "S+", comm: "claude", args: "claude /tmp/demo", agent: "claude", activity: { hasActiveWork: false } }];

  const stalled = analyzeClaudeTranscript(openRecords, { nowMs: now, thresholdSec: 10, liveProcesses: liveProcs });
  assert.equal(stalled.state, "waiting-approval");
  assert.equal(stalled.waitSeconds, 30);
  assert.equal(stalled.alertable, true);
  assert.match(stalled.pendingCommand, /rm -rf \.\/dist/);

  // Child build active suppresses alert
  const busyProcs = [{ ...liveProcs[0], activity: { hasActiveWork: true } }];
  const working = analyzeClaudeTranscript(openRecords, { nowMs: now, thresholdSec: 10, liveProcesses: busyProcs });
  assert.equal(working.state, "working");
  assert.equal(working.alertable, false);

  // Resolved + stop hook summary -> completed
  const doneRecords = [
    ...openRecords,
    { type: "user", timestamp: "2026-12-06T10:00:05Z", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok" }] } },
    { type: "system", subtype: "stop_hook_summary", timestamp: "2026-12-06T10:00:06Z" },
  ];
  const completed = analyzeClaudeTranscript(doneRecords, { nowMs: now, thresholdSec: 10, liveProcesses: liveProcs });
  assert.equal(completed.state, "completed");
  assert.equal(completed.alertable, false);
});

test("Codex adapter distinguishes function_call, exec_approval_request, and task_complete", () => {
  const now = Date.parse("2026-12-06T10:01:00Z");
  const base = [
    { type: "session_meta", timestamp: "2026-12-06T10:00:00Z", payload: { id: "cx-1", cwd: "/tmp/app" } },
    { type: "event_msg", timestamp: "2026-12-06T10:00:01Z", payload: { type: "task_started" } },
    {
      type: "response_item",
      timestamp: "2026-12-06T10:00:10Z",
      payload: { type: "function_call", name: "exec_command", call_id: "call-1", arguments: '{"cmd":"pytest -q"}' },
    },
  ];
  const liveProcs = [{ pid: 2001, ppid: 1, cpu: 0, state: "S+", comm: "codex", args: "codex --cwd /tmp/app", agent: "codex", activity: { hasActiveWork: false } }];

  const openRes = analyzeCodexTranscript(base, { nowMs: now, thresholdSec: 10, liveProcesses: liveProcs });
  assert.equal(openRes.state, "waiting-approval");
  assert.equal(openRes.waitSeconds, 50);
  assert.equal(openRes.alertable, true);

  const resolvedRes = analyzeCodexTranscript(
    [
      ...base,
      { type: "response_item", timestamp: "2026-12-06T10:00:55Z", payload: { type: "function_call_output", call_id: "call-1", output: "ok" } },
      { type: "event_msg", timestamp: "2026-12-06T10:00:58Z", payload: { type: "task_complete", last_agent_message: "All green" } },
    ],
    { nowMs: now, thresholdSec: 10, liveProcesses: liveProcs },
  );
  assert.equal(resolvedRes.state, "completed");
  assert.equal(resolvedRes.alertable, false);

  const explicitApproval = analyzeCodexTranscript(
    [
      ...base,
      { type: "event_msg", timestamp: "2026-12-06T10:00:40Z", payload: { type: "exec_approval_request", command: "docker system prune -f" } },
    ],
    { nowMs: now, thresholdSec: 10, liveProcesses: [] },
  );
  assert.equal(explicitApproval.state, "waiting-approval");
  assert.equal(explicitApproval.alertable, true);
  assert.match(explicitApproval.pendingCommand, /docker system prune/);
});

test("Process tree detects active build children and suppresses wrap PTY wrapper noise", () => {
  const samplePs = `
  100 1 0.0 S python3 -u -c PY node agent.mjs
  101 100 0.0 S node agent.mjs
  102 101 24.5 R /usr/local/bin/cargo test --workspace
  200 1 0.0 S python3 -u -c PY claude
  201 200 0.0 S claude
  `;
  const rows = parsePsOutput(samplePs);
  const busy = inspectDescendantActivity(100, rows, { unwrapPty: true });
  assert.equal(busy.hasActiveWork, true);
  assert.ok(busy.activeComms.includes("cargo"));

  const idle = inspectDescendantActivity(200, rows, { unwrapPty: true });
  assert.equal(idle.hasActiveWork, false);

  const agents = findRunningAgentProcesses(samplePs);
  assert.equal(agents.some((a) => a.agent === "claude" && a.pid === 201), true);
});

test("Prompt classifier catches approvals and auth stalls while ignoring normal output", () => {
  assert.equal(classifyPromptText("Allow command: rm -rf ./dist? [y/N]")?.state, "waiting-approval");
  assert.equal(classifyPromptText("\u001b[33mDo you want to proceed?\u001b[0m (Y/n)")?.state, "waiting-approval");
  assert.equal(classifyPromptText("Error: Token expired. Please run codex login to re-authenticate")?.state, "waiting-auth");
  assert.equal(classifyPromptText("Compiling crate 42/120...\nRunning tests..."), null);
});

test("PTY/pipe wrap catches prompt alerts quickly, forwards exit code, and skips active builds", async () => {
  const tmpDir = makeTempDir("ttybell-wrap-");
  const ttybellDir = path.join(tmpDir, "state");
  const dispatcher = new AlertDispatcher({ noNotify: true, ttybellDir, cooldownSec: 1 });

  // 1) Approval prompt script: exits cleanly shortly after prompt alert fires
  const promptScript = path.join(tmpDir, "prompt.mjs");
  fs.writeFileSync(
    promptScript,
    `process.stdout.write("Allow execution of rm -rf ./dist? [y/N]\\n"); setTimeout(() => process.exit(7), 700);`,
  );
  const resPrompt = await runWrappedCommand({
    cmdArgs: [process.execPath, promptScript],
    thresholdSec: 5,
    promptGraceMs: 120,
    pollMs: 50,
    noPty: true,
    passthrough: false,
    dispatcher,
    stdinStream: null,
  });
  assert.equal(resPrompt.exitCode, 7);
  assert.equal(resPrompt.alerts.length, 1);
  assert.equal(resPrompt.alerts[0].state, "waiting-approval");
  assert.ok(resPrompt.alerts[0].detectionLatencyMs < 1000);

  // 2) Active child worker build stays alert-free past threshold
  const buildScript = path.join(tmpDir, "build.mjs");
  fs.writeFileSync(
    buildScript,
    `import { spawn } from "node:child_process";
     const w = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"]);
     w.on("close", () => process.exit(0));`,
  );
  const resBuild = await runWrappedCommand({
    cmdArgs: [process.execPath, buildScript],
    thresholdSec: 1,
    pollMs: 100,
    noPty: true,
    passthrough: false,
    dispatcher,
    stdinStream: null,
  });
  assert.equal(resBuild.exitCode, 0);
  assert.equal(resBuild.alerts.length, 0);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Claude hook emit, scan merge, and safe settings install/uninstall round-trip", () => {
  const tmpDir = makeTempDir("ttybell-hooks-");
  const stateDir = path.join(tmpDir, "ttybell");
  const settingsPath = path.join(tmpDir, "settings.json");

  fs.writeFileSync(
    settingsPath,
    JSON.stringify({ model: "opus", hooks: { UserPromptSubmit: [{ matcher: "*", hooks: [{ type: "command", command: "echo hi" }] }] } }, null, 2),
  );

  const dry = installClaudeHooks({ settingsPath, dryRun: true });
  assert.equal(dry.added, 5);
  assert.equal(fs.existsSync(`${settingsPath}.ttybell.bak`), false);

  const installed = installClaudeHooks({ settingsPath, dryRun: false });
  assert.equal(installed.added, 5);
  assert.equal(fs.existsSync(`${settingsPath}.ttybell.bak`), true);

  const afterInstall = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.equal(afterInstall.hooks.UserPromptSubmit.length, 1);
  assert.equal(afterInstall.hooks.PermissionRequest.length, 1);

  const { record } = emitHookEvent({
    stdinText: JSON.stringify({
      session_id: "hook-sess-42",
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "git push --force" },
      cwd: "/tmp/myrepo",
    }),
    ttybellDir: stateDir,
    nowMs: 1700000000000,
  });
  assert.equal(record.kind, "waiting-approval");
  assert.match(record.pendingCommand, /git push --force/);

  const hookMap = readLatestHookEvents({ ttybellDir: stateDir, windowMs: 60000, nowMs: 1700000005000 });
  const sessions = scanClaudeSessions({
    claudeProjectsDir: path.join(tmpDir, "empty-projects"),
    hookEventsBySession: hookMap,
    nowMs: 1700000005000,
  });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].state, "waiting-approval");
  assert.equal(sessions[0].alertable, true);

  const removed = uninstallClaudeHooks({ settingsPath, dryRun: false });
  assert.equal(removed.removed, 5);
  const afterRemove = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  assert.equal(afterRemove.hooks.UserPromptSubmit.length, 1);
  assert.equal(afterRemove.hooks.PermissionRequest, undefined);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Historical audit measures long gaps cleanly across Claude and Codex fixtures", () => {
  const tmpDir = makeTempDir("ttybell-audit-");
  const claudeDir = path.join(tmpDir, "claude", "projA");
  const codexDir = path.join(tmpDir, "codex", "2026", "12", "06");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  fs.writeFileSync(
    path.join(claudeDir, "s1.jsonl"),
    [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-06T08:00:00Z",
        sessionId: "c1",
        cwd: "/tmp/projA",
        message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "rm -rf build" } }] },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-06T08:03:00Z",
        message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
      }),
    ].join("\n"),
  );

  fs.writeFileSync(
    path.join(codexDir, "rollout-1.jsonl"),
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-06T09:00:00Z", payload: { id: "x1", cwd: "/tmp/projB" } }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-06T09:00:05Z",
        payload: { type: "function_call", name: "exec_command", call_id: "fc1", arguments: '{"cmd":"deploy"}' },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-06T09:02:05Z",
        payload: { type: "function_call_output", call_id: "fc1", output: "ok" },
      }),
    ].join("\n"),
  );

  const report = runHistoricalAudit({
    claudeProjectsDir: path.join(tmpDir, "claude"),
    codexSessionsDir: path.join(tmpDir, "codex"),
    days: 7,
    minGapSec: 30,
    nowMs: Date.parse("2026-12-06T10:00:00Z"),
  });
  assert.equal(report.sessionsScanned, 2);
  assert.equal(report.totalToolCalls, 2);
  assert.equal(report.longWaitsCount, 2);
  assert.equal(report.totalWaitSeconds, 300);
  assert.equal(report.longestWaitSeconds, 180);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Notification formatting, ntfy URL resolution, and cooldown deduplication", async () => {
  const tmpDir = makeTempDir("ttybell-notify-");
  assert.equal(resolveNtfyUrl("my-topic"), "https://ntfy.sh/my-topic");
  assert.equal(resolveNtfyUrl("https://ntfy.example.com/alerts"), "https://ntfy.example.com/alerts");

  const payload = formatAlertPayload({
    id: "claude:1",
    agent: "claude",
    state: "waiting-approval",
    waitSeconds: 42,
    pendingCommand: "Bash: rm -rf ./dist",
    cwd: "/Users/me/app",
  });
  assert.match(payload.title, /waiting for approval \(42s\)/);
  assert.match(payload.body, /rm -rf \.\/dist/);

  const dispatcher = new AlertDispatcher({ noNotify: true, ttybellDir: tmpDir, cooldownSec: 60 });
  const first = await dispatcher.notify({ id: "s1", agent: "codex", state: "stalled", waitSeconds: 15, pendingCommand: "cmd" }, 1000);
  const second = await dispatcher.notify({ id: "s1", agent: "codex", state: "stalled", waitSeconds: 20, pendingCommand: "cmd" }, 5000);
  assert.equal(first.fired, true);
  assert.equal(second.fired, false);
  assert.equal(second.skipped, "cooldown");
  assert.equal(fs.existsSync(path.join(tmpDir, "alerts.jsonl")), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
