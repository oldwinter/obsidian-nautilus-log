#!/usr/bin/env node
/**
 * Spiral Day — Zero-Dependency SwiftBar / xbar Menu Bar Companion & CLI Viewer (`M17`).
 *
 * Reads `~/.spiral-day/menubar-state.json` written atomically by the Obsidian Spiral Day plugin.
 *
 * SwiftBar usage:
 *   ln -s /path/to/companion/macos/spiral-day-menubar.mjs ~/Library/Application\ Support/SwiftBar/Plugins/spiral-day.10s.mjs
 *   chmod +x /path/to/companion/macos/spiral-day-menubar.mjs
 *
 * CLI usage:
 *   node companion/macos/spiral-day-menubar.mjs [--state /path/to/menubar-state.json] [--json]
 */

import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Mirrors the Swift companion's local-file hardening (regular file, no symlink, <= 2 MB). */
export const MAX_STATE_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_AGENT_PILLS = 24;
export const MAX_SESSIONS = 40;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Reads the state file only when it is a regular, non-symlink file within the size bound and
 * holds a plain JSON object. Returns `undefined` for missing, unsafe, oversized, unparseable,
 * or non-object files (matching Swift's `JSONDecoder` rejection of arrays/primitives).
 */
export function readBoundedStateFile(statePath) {
  let fd;
  try {
    const linkStat = lstatSync(statePath);
    if (!linkStat.isFile() || linkStat.isSymbolicLink()) return undefined;
    fd = openSync(statePath, "r");
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile() || fileStat.size > MAX_STATE_FILE_BYTES) return undefined;
    const buffer = Buffer.alloc(fileStat.size);
    let read = 0;
    while (read < buffer.length) {
      const count = readSync(fd, buffer, read, buffer.length - read, read);
      if (count <= 0) break;
      read += count;
    }
    const parsed = JSON.parse(buffer.subarray(0, read).toString("utf8"));
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

const AGENT_PILL_FIELDS = ["provider", "displayName", "colorHex", "activeMinutes", "doingCount", "waitingCount"];
const SESSION_FIELDS = [
  "sessionId",
  "provider",
  "project",
  "status",
  "title",
  "summary",
  "activeMinutes",
  "tokens",
  "deepLink",
  "currentAction",
  "pendingApprovalTool",
  "isBound",
];
const TOP_LEVEL_FIELDS = [
  "schemaVersion",
  "updatedAt",
  "vaultName",
  "todayDurationMinutes",
  "todayTokens",
  "sessionCount",
  "delta7dPercent",
  "doingCount",
  "waitingCount",
  "hitLimitCount",
  "locale",
];

function projectKnownFields(source, fields) {
  const projected = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field)) projected[field] = source[field];
  }
  return projected;
}

/** Projects only known schema fields and applies pill/session caps for `--json` output. */
export function projectStateForJson(state) {
  if (!isPlainObject(state)) return null;
  const projected = projectKnownFields(state, TOP_LEVEL_FIELDS);
  if (Array.isArray(state.agentPills)) {
    projected.agentPills = state.agentPills
      .filter((pill) => pill && typeof pill === "object")
      .slice(0, MAX_AGENT_PILLS)
      .map((pill) => projectKnownFields(pill, AGENT_PILL_FIELDS));
  }
  if (Array.isArray(state.sessions)) {
    projected.sessions = state.sessions
      .filter((session) => session && typeof session === "object")
      .slice(0, MAX_SESSIONS)
      .map((session) => projectKnownFields(session, SESSION_FIELDS));
  }
  return projected;
}

const ALLOWED_ACTIONS = new Set([
  "open-deck",
  "rescan",
  "open-dashboard",
  "open-workbench",
  "jump",
  "focus-session",
]);
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

function formatDuration(mins) {
  const m = Math.max(0, Math.round(mins || 0));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h === 0) return `${rem}m`;
  if (rem === 0) return `${h}h`;
  return `${h}h${rem}m`;
}

function formatTokens(tok) {
  if (tok === null || tok === undefined || !Number.isFinite(tok)) return "—";
  if (tok >= 1_000_000_000) return `${(tok / 1_000_000_000).toFixed(1)}B`;
  if (tok >= 1_000_000) return `${(tok / 1_000_000).toFixed(1)}M`;
  if (tok >= 1_000) return `${Math.round(tok / 1_000)}k`;
  return String(Math.round(tok));
}

function sanitizeSwiftBarText(raw) {
  return String(raw ?? "")
    .replace(/[\r\n|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function safeProviderColor(raw) {
  return typeof raw === "string" && HEX_COLOR.test(raw) ? raw : "#64748b";
}

function isSafeQueryValue(value) {
  return typeof value === "string" && value.length > 0 && !value.includes("..") && !CONTROL_CHARS.test(value);
}

function isValidSessionId(value) {
  return isSafeQueryValue(value) && SESSION_ID_PATTERN.test(value);
}

/**
 * Accepts only local `obsidian://spiral-day?...` links with a known action and
 * traversal-free `file` / `sessionId` parameters. Everything else falls back.
 */
export function safeDeepLink(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("obsidian://spiral-day?")) return fallback;
  if (/[\s\u0000-\u001F\u007F]/.test(trimmed)) return fallback;

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return fallback;
  }
  if (url.protocol !== "obsidian:" || url.hostname !== "spiral-day") return fallback;

  const action = url.searchParams.get("action") ?? "";
  if (!ALLOWED_ACTIONS.has(action)) return fallback;

  for (const key of ["file", "sessionId"]) {
    const value = url.searchParams.get(key);
    if (value !== null && !isSafeQueryValue(value)) return fallback;
  }

  const file = url.searchParams.get("file");
  if (file) {
    if (file.startsWith("/") || file.startsWith("\\") || /^[A-Za-z]:/.test(file)) return fallback;
  }

  const line = url.searchParams.get("line");
  if (line !== null && line !== "" && !/^\d+$/.test(line)) return fallback;

  if (action === "focus-session" && !isValidSessionId(url.searchParams.get("sessionId"))) {
    return fallback;
  }
  return trimmed;
}

function focusSessionLink(state, sessionId, fallback) {
  if (!isValidSessionId(sessionId)) return fallback;
  const vaultParam = state.vaultName
    ? `vault=${encodeURIComponent(sanitizeSwiftBarText(state.vaultName))}&`
    : "";
  return safeDeepLink(
    `obsidian://spiral-day?${vaultParam}action=focus-session&sessionId=${encodeURIComponent(sessionId)}`,
    fallback,
  );
}

export function renderSwiftBarOutput(state) {
  if (!state) {
    return [
      "🤖 Spiral Day",
      "---",
      "Waiting for Obsidian Spiral Day plugin… | color=#888888",
      "Open Agent Deck | href=obsidian://spiral-day?action=open-deck",
    ].join("\n");
  }

  const isZh = state.locale !== "en";
  const dur = formatDuration(state.todayDurationMinutes);
  const tok = formatTokens(state.todayTokens);
  const doing = state.doingCount ?? 0;
  const waiting = state.waitingCount ?? 0;
  const hitLimit = Number.isFinite(state.hitLimitCount) ? Math.max(0, state.hitLimitCount) : 0;
  const delta = Number.isFinite(state.delta7dPercent) ? state.delta7dPercent : null;
  const vaultParam = state.vaultName ? `vault=${encodeURIComponent(sanitizeSwiftBarText(state.vaultName))}&` : "";
  const fallbackHref = `obsidian://spiral-day?${vaultParam}action=open-deck`;
  const hitLimitSuffix = hitLimit > 0 ? ` · HITLIMIT ${hitLimit}` : "";
  const deltaText =
    delta === null
      ? ""
      : `${isZh ? "较7日均" : "vs 7-day avg"} ${delta >= 0 ? "+" : ""}${delta}%`;

  const lines = [
    `🤖 ${dur} · ${tok} · ${doing}${isZh ? "跑" : " run"} ${waiting}${isZh ? "等" : " wait"}${hitLimitSuffix}`,
    "---",
    `${isZh ? "今日协作" : "Today"} ${dur} · ${tok} · ${state.sessionCount ?? 0} ${isZh ? "会话" : "sessions"} | color=#2563eb`,
  ];
  if (deltaText) {
    lines.push(`${deltaText} | color=${delta >= 0 ? "#16a34a" : "#d97706"}`);
  }
  lines.push(`DOING ${doing} · WAITING ${waiting}${hitLimitSuffix}`);
  lines.push("---");

  if (Array.isArray(state.agentPills) && state.agentPills.length > 0) {
    for (const pill of state.agentPills.slice(0, MAX_AGENT_PILLS)) {
      const label = sanitizeSwiftBarText(pill.displayName || pill.provider);
      const color = safeProviderColor(pill.colorHex);
      lines.push(
        `${label}: ${formatDuration(pill.activeMinutes)} · ${pill.doingCount}${isZh ? "跑" : " run"} ${pill.waitingCount}${isZh ? "等" : " wait"} | color=${color}`,
      );
    }
    lines.push("---");
  }

  if (Array.isArray(state.sessions) && state.sessions.length > 0) {
    for (const s of state.sessions.slice(0, Math.min(10, MAX_SESSIONS))) {
      const icon =
        s.status === "waiting-reply" ? "✋" : s.status === "rate-limited" ? "◔" : s.status === "running" ? "●" : "✓";
      const safeProvider = sanitizeSwiftBarText(s.provider);
      const safeTitle = sanitizeSwiftBarText(s.title);
      const safeProj = sanitizeSwiftBarText(s.project);
      const action = sanitizeSwiftBarText(
        s.currentAction || (s.pendingApprovalTool ? `NEEDOK ${s.pendingApprovalTool}` : s.status),
      );
      const href = s.isBound === false
        ? safeDeepLink(s.deepLink, focusSessionLink(state, s.sessionId, fallbackHref))
        : safeDeepLink(s.deepLink, fallbackHref);
      lines.push(
        `${icon} [${safeProvider}] ${safeTitle} (${safeProj}${action ? ` · ${action}` : ""}) | href=${href}`,
      );
    }
  } else {
    lines.push(isZh ? "今日暂无活跃会话 | color=#888888" : "No active sessions today | color=#888888");
  }

  lines.push(
    "---",
    `${isZh ? "打开 Agent Deck" : "Open Agent Deck"} | href=obsidian://spiral-day?${vaultParam}action=open-deck`,
    `${isZh ? "打开 AI 协作回顾 Dashboard" : "Open collaboration dashboard"} | href=obsidian://spiral-day?${vaultParam}action=open-dashboard`,
    `${isZh ? "重新扫描会话" : "Rescan sessions"} | href=obsidian://spiral-day?${vaultParam}action=rescan refresh=true`,
  );
  return lines.join("\n");
}

function main() {
  const argv = process.argv.slice(2);
  let statePath = path.join(os.homedir(), ".spiral-day", "menubar-state.json");
  let asJson = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--state" && argv[i + 1]) statePath = path.resolve(argv[++i]);
    else if (argv[i] === "--json") asJson = true;
  }

  const state = readBoundedStateFile(statePath) ?? null;

  if (asJson) {
    const output = state === null
      ? { status: "missing", statePath }
      : projectStateForJson(state);
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${renderSwiftBarOutput(state)}\n`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) main();
