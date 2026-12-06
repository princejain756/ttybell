import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ensureDir, formatDuration, getTtybellDir } from "./utils.mjs";

/** Normalize an ntfy target string (topic or full URL) into an HTTP endpoint URL. */
export function resolveNtfyUrl(target) {
  if (!target) return null;
  const trimmed = String(target).trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://ntfy.sh/${encodeURIComponent(trimmed)}`;
}

/** Build consistent title + body strings for all alert channels. */
export function formatAlertPayload(session) {
  const waitText = formatDuration(session.waitSeconds || 0);
  const cmdPart = session.pendingCommand ? `: ${session.pendingCommand}` : "";
  const stateLabel =
    session.state === "waiting-auth"
      ? "auth required"
      : session.state === "waiting-approval"
        ? "waiting for approval"
        : "stalled";
  const title = `ttybell: ${session.agent} ${stateLabel} (${waitText})`;
  const body = `${session.agent} idle ${waitText}${cmdPart}${session.cwd ? ` [${path.basename(session.cwd)}]` : ""}`;
  return { title, body };
}

function sendDesktopNotification({ title, body, sound }) {
  return new Promise((resolve) => {
    if (process.platform === "darwin") {
      const safeTitle = title.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const safeBody = body.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const script = `display notification "${safeBody}" with title "${safeTitle}"${sound ? ' sound name "Glass"' : ""}`;
      execFile("osascript", ["-e", script], { timeout: 3000 }, (err) => {
        resolve({ channel: "desktop", ok: !err, error: err ? err.message : null });
      });
      return;
    }
    if (process.platform === "linux") {
      execFile("notify-send", ["-u", "critical", title, body], { timeout: 3000 }, (err) => {
        resolve({ channel: "desktop", ok: !err, error: err ? err.message : null });
      });
      return;
    }
    resolve({ channel: "desktop", ok: false, error: `Unsupported platform ${process.platform}` });
  });
}

async function postJsonWebhook(url, payload, headers = {}) {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Append an alert/resolution record into `<ttybellDir>/alerts.jsonl`. */
export function appendAlertRecord(record, ttybellDir) {
  const dir = getTtybellDir(ttybellDir);
  ensureDir(dir);
  const filePath = path.join(dir, "alerts.jsonl");
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
  return filePath;
}

/** Dispatch configured notifications (desktop, ntfy, Slack, Discord) with deduplication. */
export class AlertDispatcher {
  constructor(options = {}) {
    this.ntfyUrl = resolveNtfyUrl(options.ntfy);
    this.slackUrl = options.slack || null;
    this.discordUrl = options.discord || null;
    this.sound = Boolean(options.sound);
    this.dryRun = Boolean(options.noNotify);
    this.ttybellDir = getTtybellDir(options.ttybellDir);
    this.cooldownMs = (options.cooldownSec ?? 120) * 1000;
    this.lastSentByKey = new Map();
  }

  /** Return true if enough time passed since the same session+state+command key fired. */
  shouldFire(session, nowMs = Date.now()) {
    const key = `${session.id}::${session.state}::${session.pendingCommand || ""}`;
    if (!this.lastSentByKey.has(key)) {
      this.lastSentByKey.set(key, nowMs);
      return true;
    }
    const prev = this.lastSentByKey.get(key);
    if (nowMs - prev < this.cooldownMs) return false;
    this.lastSentByKey.set(key, nowMs);
    return true;
  }

  /** Deliver alert across enabled channels and persist alert log entry. */
  async notify(session, nowMs = Date.now()) {
    if (!this.shouldFire(session, nowMs)) {
      return { fired: false, skipped: "cooldown", deliveries: [] };
    }
    const { title, body } = formatAlertPayload(session);
    const deliveries = [];

    if (!this.dryRun) {
      deliveries.push(await sendDesktopNotification({ title, body, sound: this.sound }));
      if (this.ntfyUrl) {
        try {
          const res = await fetch(this.ntfyUrl, {
            method: "POST",
            headers: {
              Title: title,
              Priority: session.state === "waiting-auth" ? "high" : "default",
              Tags: "bell,robot",
            },
            body,
            signal: AbortSignal.timeout(5000),
          });
          deliveries.push({ channel: "ntfy", ok: res.ok, status: res.status });
        } catch (err) {
          deliveries.push({ channel: "ntfy", ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (this.slackUrl) {
        const res = await postJsonWebhook(this.slackUrl, { text: `*${title}*\n${body}` });
        deliveries.push({ channel: "slack", ...res });
      }
      if (this.discordUrl) {
        const res = await postJsonWebhook(this.discordUrl, { content: `**${title}**\n${body}` });
        deliveries.push({ channel: "discord", ...res });
      }
    }

    appendAlertRecord(
      {
        timestamp: new Date(nowMs).toISOString(),
        sessionId: session.id,
        agent: session.agent,
        state: session.state,
        waitSeconds: session.waitSeconds || 0,
        pendingCommand: session.pendingCommand || null,
        detectionLatencyMs: session.detectionLatencyMs ?? null,
        dryRun: this.dryRun,
        deliveries,
      },
      this.ttybellDir,
    );

    return { fired: true, title, body, deliveries };
  }
}
