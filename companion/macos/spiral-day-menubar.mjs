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

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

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

function safeDeepLink(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("obsidian://spiral-day?")) return fallback;
  if (/[\r\n\s|]/.test(trimmed)) return fallback;
  return trimmed;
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

  const dur = formatDuration(state.todayDurationMinutes);
  const tok = formatTokens(state.todayTokens);
  const doing = state.doingCount ?? 0;
  const waiting = state.waitingCount ?? 0;
  const vaultParam = state.vaultName ? `vault=${encodeURIComponent(sanitizeSwiftBarText(state.vaultName))}&` : "";
  const fallbackHref = `obsidian://spiral-day?${vaultParam}action=open-deck`;

  const lines = [
    `🤖 ${dur} · ${tok} · ${doing}跑 ${waiting}等`,
    "---",
    `今日协作 ${dur} · ${tok} · ${state.sessionCount ?? 0} 会话 | color=#2563eb`,
    `DOING ${doing} · WAITING ${waiting}`,
    "---",
  ];

  if (Array.isArray(state.agentPills) && state.agentPills.length > 0) {
    for (const pill of state.agentPills) {
      const safeProvider = sanitizeSwiftBarText(pill.provider);
      lines.push(
        `${safeProvider}: ${formatDuration(pill.activeMinutes)} (${pill.doingCount} 跑 / ${pill.waitingCount} 等)`,
      );
    }
    lines.push("---");
  }

  if (Array.isArray(state.sessions) && state.sessions.length > 0) {
    for (const s of state.sessions.slice(0, 10)) {
      const icon = s.status === "waiting-reply" ? "✋" : s.status === "running" ? "●" : "✓";
      const safeProvider = sanitizeSwiftBarText(s.provider);
      const safeTitle = sanitizeSwiftBarText(s.title);
      const safeProj = sanitizeSwiftBarText(s.project);
      const href = safeDeepLink(s.deepLink, fallbackHref);
      lines.push(`${icon} [${safeProvider}] ${safeTitle} (${safeProj}) | href=${href}`);
    }
  } else {
    lines.push("今日暂无活跃会话 | color=#888888");
  }

  lines.push(
    "---",
    `打开 Agent Deck | href=obsidian://spiral-day?${vaultParam}action=open-deck`,
    `打开 AI 协作回顾 Dashboard | href=obsidian://spiral-day?${vaultParam}action=open-dashboard`,
    `重新扫描会话 | href=obsidian://spiral-day?${vaultParam}action=rescan refresh=true`,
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

  let state = null;
  if (existsSync(statePath)) {
    try {
      state = JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      state = null;
    }
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify(state ?? { status: "missing", statePath }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${renderSwiftBarOutput(state)}\n`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) main();
