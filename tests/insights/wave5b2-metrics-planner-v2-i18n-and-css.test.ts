import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildExternalAgentConfigSnippets } from "../../src/adapters/settings";
import { cursorCollector, codexCollector } from "../../src/agent-deck/collectors/providers/intl-providers";
import { AcpGuardrailEnforcer } from "../../src/agent-deck/dispatch/guardrail-enforcer";
import { MemoryHostPort } from "../../src/agent-deck/host/memory-host";
import { AgentDeckRuntime } from "../../src/agent-deck/runtime/agent-deck-runtime";
import { buildMenubarBridgePayload, MenubarBridge } from "../../src/agent-deck/runtime/menubar-bridge";
import {
  buildCollaborationDashboard,
  formatCollaborationBrief,
} from "../../src/core/dashboard-metrics";
import type { DeduplicatedSession } from "../../src/core/dedup";
import { combineTaskSessionMetrics } from "../../src/core/metrics";
import { createIdlePomodoroState } from "../../src/core/pomo-rail";
import {
  collectInlineDecorationsModel,
  formatAsciiProgressStrip,
} from "../../src/editor/inline-widgets";
import { exportRoundsAsHtml, exportRoundsAsMarkdown } from "../../src/editor/record-views";
import { enAgentDeck } from "../../src/i18n/locales/en/agent-deck";
import { enInsights } from "../../src/i18n/locales/en/insights";
import { enKanban } from "../../src/i18n/locales/en/kanban";
import { zhCNAgentDeck } from "../../src/i18n/locales/zh-CN/agent-deck";
import { zhCNInsights } from "../../src/i18n/locales/zh-CN/insights";
import { zhCNKanban } from "../../src/i18n/locales/zh-CN/kanban";
import { DEFAULT_V2_SETTINGS } from "../../src/runtime/v2-settings";
import { formatStatusBarSummaryText } from "../../src/ui/status/status-popover";
import { parseJournalDocument } from "../../src/workspace/journal-parser";

function localEpoch(y: number, m: number, d: number, hh: number, mm: number): number {
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
}

test("P1-11: Codex cumulative token_count snapshots do NOT quadratically inflate totalTokens", async () => {
  const host = new MemoryHostPort();
  host.setFile(
    `${host.homedir()}/.codex/sessions/2026/12/01/rollout-codex-1.jsonl`,
    [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-12-01T09:00:00Z",
        payload: { id: "codex-s1", cwd: "/repo/spiral" },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-01T09:05:00Z",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 600, output_tokens: 400, total_tokens: 1000 } },
        },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-01T09:10:00Z",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 1500, output_tokens: 1000, total_tokens: 2500 } },
        },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-01T09:15:00Z",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 2400, output_tokens: 1600, total_tokens: 4000 } },
        },
      }),
    ].join("\n"),
    Date.parse("2026-12-01T09:15:00Z"),
  );

  const scanRes = await codexCollector.scan(host, {
    sinceEpochMs: Date.parse("2026-12-01T00:00:00Z"),
    nowEpochMs: Date.parse("2026-12-01T10:00:00Z"),
  });
  assert.equal(scanRes.sessions.length, 1);
  // Cumulative max must be 4000 (NOT 1000 + 2500 + 4000 = 7500!)
  assert.equal(scanRes.sessions[0]?.usage.totalTokens, 4000);
  assert.equal(scanRes.sessions[0]?.usage.inputTokens, 2400);
  assert.equal(scanRes.sessions[0]?.usage.outputTokens, 1600);
});

test("P1-11: Dashboard fixes idle-gap inflation, cross-midnight clipping, heatmap unit uniformity, and 7-day baseline", () => {
  const nowMs = localEpoch(2026, 12, 1, 18, 0);

  // 1. Cross-midnight session (Nov 30 23:30 -> Dec 01 00:30 = 60m total, 30m each day!)
  const crossMidnight: DeduplicatedSession = {
    sessionId: "s-midnight",
    provider: "claude",
    title: "Late night refactor",
    status: "completed",
    startedAtEpochMs: localEpoch(2026, 11, 30, 23, 30),
    lastActiveAtEpochMs: localEpoch(2026, 12, 1, 0, 30),
    activeMinutes: 60,
    intervals: [{ startMs: localEpoch(2026, 11, 30, 23, 30), endMs: localEpoch(2026, 12, 1, 0, 30) }],
    usage: { totalTokens: 6000 },
    rounds: [],
    toolCalls: [],
    subsessionCount: 0,
    mergedSourceSessionIds: ["s-midnight"],
    projectName: "Alpha",
  };

  // 2. Idle-gap session on Dec 01 (wall span 09:00..17:00 = 8h, but only TWO 5m active bursts = 10m!)
  const idleGapSession: DeduplicatedSession = {
    sessionId: "s-idle",
    provider: "codex",
    title: "Two short bursts",
    status: "completed",
    startedAtEpochMs: localEpoch(2026, 12, 1, 9, 0),
    lastActiveAtEpochMs: localEpoch(2026, 12, 1, 17, 0),
    activeMinutes: 10,
    intervals: [
      { startMs: localEpoch(2026, 12, 1, 9, 0), endMs: localEpoch(2026, 12, 1, 9, 5) },
      { startMs: localEpoch(2026, 12, 1, 16, 55), endMs: localEpoch(2026, 12, 1, 17, 0) },
    ],
    usage: { totalTokens: 2000 },
    rounds: [],
    toolCalls: [],
    subsessionCount: 0,
    mergedSourceSessionIds: ["s-idle"],
    projectName: "Beta",
  };

  // 3. Duration-only session on Nov 29 (zero tokens) — must NOT corrupt token-day heatmap scaling
  const noTokenDay: DeduplicatedSession = {
    sessionId: "s-notok",
    provider: "cursor",
    title: "Cursor edit",
    status: "completed",
    startedAtEpochMs: localEpoch(2026, 11, 29, 10, 0),
    lastActiveAtEpochMs: localEpoch(2026, 11, 29, 12, 0),
    activeMinutes: 120,
    intervals: [{ startMs: localEpoch(2026, 11, 29, 10, 0), endMs: localEpoch(2026, 11, 29, 12, 0) }],
    usage: {},
    rounds: [],
    toolCalls: [],
    subsessionCount: 0,
    mergedSourceSessionIds: ["s-notok"],
    projectName: "Gamma",
  };

  const report = buildCollaborationDashboard([crossMidnight, idleGapSession, noTokenDay], {
    preset: "7d",
    nowEpochMs: nowMs,
    dayCutoffHour: 0,
    locale: "en",
  });

  // Idle-gap session in project Beta must show 10m (NOT 480m wall clock!)
  const beta = report.projects.find((p) => p.projectName === "Beta")!;
  assert.equal(beta.dedupActiveMinutes, 10);
  assert.equal(beta.dayGroups[0]?.activeMinutes, 10);

  // Cross-midnight clipping: Nov 30 gets 30m + 3000 tok; Dec 01 gets 30m + 10m = 40m and 3000 + 2000 = 5000 tok
  const nov30Cell = report.heatmap.find((c) => c.dateKey === "2026-11-30")!;
  const dec01Cell = report.heatmap.find((c) => c.dateKey === "2026-12-01")!;
  const nov29Cell = report.heatmap.find((c) => c.dateKey === "2026-11-29")!;
  assert.equal(nov30Cell.activeMinutes, 30);
  assert.equal(nov30Cell.totalTokens, 3000);
  assert.equal(dec01Cell.activeMinutes, 40);
  assert.equal(dec01Cell.totalTokens, 5000);
  // Uniform heatmap: Nov 29 has no tokens while other days do -> intensity 0 (never mixed-unit level 4!)
  assert.equal(nov29Cell.intensityLevel, 0);
  assert.equal(dec01Cell.intensityLevel, 4);

  // Explicit window clipping on combineTaskSessionMetrics
  const day1Metrics = combineTaskSessionMetrics([crossMidnight], {
    window: {
      startMs: localEpoch(2026, 11, 30, 0, 0),
      endMs: localEpoch(2026, 12, 1, 0, 0),
    },
  });
  assert.equal(day1Metrics.dedupActiveMinutes, 30);
  assert.equal(day1Metrics.totalTokens, 3000);
});

test("P2-13: Cursor collector detects and scans state.vscdb via read-only SQLite port", async () => {
  const host = new MemoryHostPort();
  const dbPath = `${host.homedir()}/Library/Application Support/Cursor/User/globalStorage/state.vscdb`;
  host.setFile(dbPath, "sqlite-placeholder", Date.parse("2026-12-01T10:00:00Z"));
  host.registerSqlite(dbPath, () => [
    {
      key: "composer.composerData",
      value: JSON.stringify({
        allComposers: [
          {
            composerId: "cur-comp-1",
            name: "Refactor Cursor SQLite collector",
            createdAt: Date.parse("2026-12-01T09:00:00Z"),
            lastUpdatedAt: Date.parse("2026-12-01T09:20:00Z"),
            workspaceUri: "file:///repo/spiral-day",
          },
        ],
      }),
    },
  ]);

  const detected = await cursorCollector.detect(host);
  assert.equal(detected, true);
  const scanRes = await cursorCollector.scan(host, {
    sinceEpochMs: Date.parse("2026-12-01T00:00:00Z"),
    nowEpochMs: Date.parse("2026-12-01T12:00:00Z"),
  });
  assert.equal(scanRes.sessions.length, 1);
  assert.equal(scanRes.sessions[0]?.provider, "cursor");
  assert.equal(scanRes.sessions[0]?.title, "Refactor Cursor SQLite collector");
  assert.equal(scanRes.sessions[0]?.activeMinutes, 20);
});

test("P2-6, P2-7 & P1-13: Full English i18n parity, zero hardcoded Chinese in EN mode, exact block-id Menubar deep links, and truthful script path", async () => {
  // Exact 1:1 key equality across all V2 catalogs
  assert.deepEqual(Object.keys(enKanban).sort(), Object.keys(zhCNKanban).sort());
  assert.deepEqual(Object.keys(enInsights).sort(), Object.keys(zhCNInsights).sort());
  assert.deepEqual(Object.keys(enAgentDeck).sort(), Object.keys(zhCNAgentDeck).sort());

  // Zero Chinese characters in English mode across all localized helpers
  const enStrip = formatAsciiProgressStrip("waiting-reply", "Pick format", 12_000, 1, "en");
  assert.doesNotMatch(enStrip, /[\u4e00-\u9fff]/);
  const enStatus = formatStatusBarSummaryText(90, 50_000, 2, 1, "en");
  assert.doesNotMatch(enStatus, /[\u4e00-\u9fff]/);
  assert.match(enStatus, /2 run 1 wait/);

  const doc = parseJournalDocument(
    "2026-12-01.md",
    "- TOREVIEW @claude Verify i18n ^t1\n  - ① Audit strings → All localized · 4k tok\n",
  );
  const enDecorations = collectInlineDecorationsModel("2026-12-01.md", "- TOREVIEW @claude Verify i18n ^t1\n", {
    locale: "en",
  });
  assert.doesNotMatch(enDecorations[0]?.progressStrip?.text ?? "", /[\u4e00-\u9fff]/);
  assert.doesNotMatch(enDecorations[0]?.progressStrip?.hoverBreakdown ?? "", /[\u4e00-\u9fff]/);
  assert.doesNotMatch(exportRoundsAsMarkdown(doc.tasks[0]!, "en"), /[\u4e00-\u9fff]/);
  assert.doesNotMatch(exportRoundsAsHtml(doc.tasks[0]!, "en"), /[\u4e00-\u9fff]/);

  const enGuardrail = new AcpGuardrailEnforcer({
    textPort: {
      read: async () => undefined,
      write: async () => ({ ok: true }),
    },
    getAuditNotePath: () => "Agent Deck/安全审计.md",
    getLocale: () => "en",
  });
  const blocked = await enGuardrail.evaluateDispatch({
    provider: "claude",
    command: "claude",
    args: [],
    permissionMode: "auto",
    prompt: "Run rm -rf /",
  });
  assert.equal(blocked.allowed, false);
  assert.doesNotMatch(blocked.reason ?? "", /[\u4e00-\u9fff]/);

  // Brief in EN mode
  const enReport = buildCollaborationDashboard([], {
    preset: "7d",
    nowEpochMs: localEpoch(2026, 12, 1, 12, 0),
    locale: "en",
  });
  const enBrief = formatCollaborationBrief(enReport, "en");
  assert.doesNotMatch(enBrief, /[\u4e00-\u9fff]/);

  // P2-7: MenubarBridge resolves exact block-id line number & English unassigned workspace label
  const host = new MemoryHostPort();
  const runtime = new AgentDeckRuntime({
    host,
    getSettings: () => DEFAULT_V2_SETTINGS,
    now: () => localEpoch(2026, 12, 1, 12, 0),
  });
  const fakeSnap = {
    ...runtime.snapshot,
    todaySessions: [
      {
        sessionId: "s-mb",
        provider: "claude" as const,
        title: "Work on task",
        status: "running" as const,
        startedAtEpochMs: localEpoch(2026, 12, 1, 10, 0),
        lastActiveAtEpochMs: localEpoch(2026, 12, 1, 10, 15),
        activeMinutes: 15,
        usage: {},
        rounds: [],
        toolCalls: [],
        subsessionCount: 0,
        mergedSourceSessionIds: ["s-mb"],
        boundNotePath: "2026-12-01.md",
        boundBlockId: "task-42",
      },
    ],
  };
  const payload = buildMenubarBridgePayload(fakeSnap, "MyVault", localEpoch(2026, 12, 1, 12, 0), {
    locale: "en",
    resolvedLines: new Map([["2026-12-01.md#task-42", 17]]),
  });
  assert.equal(payload.sessions[0]?.project, "Unassigned Workspace");
  assert.match(payload.sessions[0]?.deepLink ?? "", /line=17/);

  const bridge = new MenubarBridge({
    host,
    runtime,
    getVaultName: () => "MyVault",
    isEnabled: () => true,
    getLocale: () => "en",
    resolveLineNumber: async (_path, blockId) => (blockId === "task-42" ? 29 : 0),
  });
  await bridge.flushNow(fakeSnap);
  const writtenJson = JSON.parse((await host.readText(bridge.statePath)) ?? "{}");
  assert.match(writtenJson.sessions[0].deepLink, /line=29/);
  bridge.stop();
  bridge.dispose();
  runtime.dispose();

  // P1-13: External snippets never reference a broken nonexistent `.obsidian/plugins/spiral-day/scripts/` path
  const snippets = buildExternalAgentConfigSnippets(
    "/Users/me/Vault",
    "<SPIRAL_DAY_REPO>/scripts/context-layer-query.mjs",
  );
  assert.equal(snippets.length, 7);
  for (const s of snippets) {
    assert.doesNotMatch(s.snippet, /\.obsidian\/plugins\/spiral-day\/scripts\//);
    assert.match(s.snippet, /context-layer-query\.mjs/);
  }
});

test("P1-12 + Visual QA: CSS tokens hoisted to :root/.theme-dark, dark badges styled, and ZERO unstyled V2 classes", () => {
  const walk = (dir: string, ext: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full, ext));
      else if (full.endsWith(ext)) out.push(full);
    }
    return out;
  };

  const spiralV2Css = readFileSync("styles/spiral-v2.css", "utf8");
  const cm6Css = readFileSync("styles/cm6-widgets.css", "utf8");
  const kanbanCss = readFileSync("styles/kanban.css", "utf8");
  const insightsCss = readFileSync("styles/insights.css", "utf8");

  // 1. V2 & Agent custom properties hoisted to :root and body.theme-dark
  assert.match(spiralV2Css, /:root\s*\{[\s\S]*--spiral-day-v2-doing:/);
  assert.match(spiralV2Css, /:root\s*\{[\s\S]*--spiral-day-agent-claude:/);
  assert.match(spiralV2Css, /body\.theme-dark[\s\S]*--spiral-day-v2-doing:/);
  assert.doesNotMatch(spiralV2Css, /\.spiral-day-planner\s*\{[\s\S]*--spiral-day-v2-doing:/);

  // 2. Dark mode contrast overrides present for CM6 & Kanban badges + Rhythm chart overlay
  assert.match(cm6Css, /body\.theme-dark\s+\.spiral-day-cm-status-badge\[data-tone="doing"\]/);
  assert.match(kanbanCss, /body\.theme-dark\s+\.spiral-day-kanban__batch-badge/);
  assert.match(kanbanCss, /body\.theme-dark\s+\.spiral-day-kanban__mirror-badge/);
  assert.match(kanbanCss, /\.spiral-day-kanban__board[\s\S]*overflow-x:\s*auto/);
  assert.match(insightsCss, /\.spiral-day-dashboard__rhythm-active[\s\S]*position:\s*absolute/);
  assert.match(insightsCss, /\.spiral-day-dashboard__rhythm-concurrent[\s\S]*position:\s*absolute/);
  assert.match(insightsCss, /\.spiral-day-dashboard__rhythm-axis/);

  // 3. ZERO unstyled V2 classes across all V2 UI/editor source files
  const v2Dirs = [
    "src/editor",
    "src/ui/deck",
    "src/ui/dashboard",
    "src/ui/dreaming",
    "src/ui/status",
    "src/ui/planner/pomo-bar.ts",
    "src/ui/planner/inner-tracks.ts",
    "src/ui/planner/day-lists.ts",
  ];
  const v2Files: string[] = [];
  for (const target of v2Dirs) {
    if (target.endsWith(".ts")) v2Files.push(target);
    else v2Files.push(...walk(target, ".ts"));
  }
  const allCss = walk("styles", ".css").map((f) => readFileSync(f, "utf8")).join("\n");
  const styledClasses = new Set([...allCss.matchAll(/\.(spiral-day-[a-zA-Z0-9_-]+)/g)].map((m) => m[1]!));

  const missingV2Classes: string[] = [];
  for (const file of v2Files) {
    const content = readFileSync(file, "utf8");
    for (const match of content.matchAll(
      /(?:className\s*=\s*|el\([^,]+,\s*[^,]+,\s*)["'`](spiral-day-[a-zA-Z0-9_-]+(?:\s+spiral-day-[a-zA-Z0-9_-]+)*)["'`]/g,
    )) {
      for (const cls of match[1]!.split(/\s+/)) {
        if (!styledClasses.has(cls)) {
          missingV2Classes.push(`${cls} (${file})`);
        }
      }
    }
  }
  assert.deepEqual(missingV2Classes, [], `Unstyled V2 classes detected: ${missingV2Classes.join(", ")}`);
  // Also confirm unused import doesn't strip createIdlePomodoroState
  assert.equal(createIdlePomodoroState().active, false);
});
