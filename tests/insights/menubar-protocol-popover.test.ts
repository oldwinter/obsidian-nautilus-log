import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { V2JournalCommandRegistry } from "../../src/adapters/commands.ts";
import {
  dispatchSpiralDayProtocolIntent,
  isValidProtocolSessionId,
  parseSpiralDayProtocolParams,
} from "../../src/adapters/protocol-handler.ts";
import { MemoryHostPort } from "../../src/agent-deck/host/memory-host.ts";
import {
  AgentDeckRuntime,
  type AgentDeckRuntimeSnapshot,
} from "../../src/agent-deck/runtime/agent-deck-runtime.ts";
import {
  buildMenubarBridgePayload,
  MENUBAR_MAX_SESSIONS,
  MenubarBridge,
} from "../../src/agent-deck/runtime/menubar-bridge.ts";
import type { DeduplicatedSession } from "../../src/core/dedup.ts";
import { enInsights } from "../../src/i18n/locales/en/insights.ts";
import { zhCNInsights } from "../../src/i18n/locales/zh-CN/insights.ts";
import { enPlanner } from "../../src/i18n/locales/en/planner.ts";
import { zhCNPlanner } from "../../src/i18n/locales/zh-CN/planner.ts";
import { V2SettingsStore } from "../../src/runtime/v2-settings.ts";
import {
  formatStatusBarSummaryText,
  mountStatusBarPopover,
} from "../../src/ui/status/status-popover.ts";

class FakeDomNode {
  readonly tagName: string;
  readonly children: FakeDomNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes: Record<string, string> = {};
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly ownerDocument: FakeDocument;
  className = "";
  textContent = "";
  type = "";
  removed = false;

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName;
    this.ownerDocument = doc;
  }

  append(...nodes: FakeDomNode[]): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: FakeDomNode[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  remove(): void {
    this.removed = true;
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(payload);
  }

  findAll(predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
    const out: FakeDomNode[] = [];
    if (predicate(this)) out.push(this);
    for (const child of this.children) out.push(...child.findAll(predicate));
    return out;
  }
}

class FakeDocument {
  readonly body: FakeDomNode;
  constructor() {
    this.body = new FakeDomNode("body", this);
  }
  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(tag, this);
  }
}

const TEST_NOW = Date.UTC(2026, 11, 1, 6, 0);

const PROVIDER_SUMMARIES: AgentDeckRuntimeSnapshot["dayMetrics"]["providers"] = [
  { provider: "claude", sessionCount: 1, runningCount: 0, waitingCount: 0, hitLimitCount: 0, dedupActiveMinutes: 318, totalTokens: 1_000 },
  { provider: "codex", sessionCount: 1, runningCount: 0, waitingCount: 1, hitLimitCount: 0, dedupActiveMinutes: 26, totalTokens: 500 },
  { provider: "workbuddy", sessionCount: 1, runningCount: 1, waitingCount: 0, hitLimitCount: 0, dedupActiveMinutes: 33, totalTokens: 800 },
  { provider: "deepseek-harness", sessionCount: 0, runningCount: 0, waitingCount: 0, hitLimitCount: 0, dedupActiveMinutes: 78, totalTokens: 120 },
  { provider: "qoder", sessionCount: 0, runningCount: 0, waitingCount: 0, hitLimitCount: 0, dedupActiveMinutes: 4, totalTokens: 30 },
  { provider: "opencode", sessionCount: 0, runningCount: 0, waitingCount: 0, hitLimitCount: 0, dedupActiveMinutes: 2, totalTokens: 10 },
  { provider: "acp:custom", sessionCount: 0, runningCount: 0, waitingCount: 0, hitLimitCount: 0, dedupActiveMinutes: 1, totalTokens: null },
];

function makeSession(
  overrides: Partial<DeduplicatedSession> & Pick<DeduplicatedSession, "sessionId">,
): DeduplicatedSession {
  return {
    provider: "claude",
    title: `Session ${overrides.sessionId}`,
    status: "completed",
    startedAtEpochMs: TEST_NOW - 3_600_000,
    lastActiveAtEpochMs: TEST_NOW - 60_000,
    activeMinutes: 10,
    usage: { totalTokens: 1_000 },
    rounds: [],
    toolCalls: [],
    subsessionCount: 0,
    mergedSourceSessionIds: [],
    ...overrides,
  };
}

function makeSnapshot(
  sessions: readonly DeduplicatedSession[],
  providers: AgentDeckRuntimeSnapshot["dayMetrics"]["providers"] = PROVIDER_SUMMARIES,
): AgentDeckRuntimeSnapshot {
  return {
    scanning: false,
    lastScanEpochMs: TEST_NOW,
    deduplicatedCount: sessions.length,
    installedProviders: [],
    allSessions: sessions,
    todaySessions: sessions,
    dayMetrics: {
      dedupActiveMinutes: 377,
      sevenDayDeltaPercent: 89,
      totalTokens: 2_400_000,
      tokenCylinders: 0,
      sessionCount: sessions.length,
      runningCount: sessions.filter((s) => s.status === "running").length,
      waitingCount: sessions.filter((s) => s.status === "waiting-reply").length,
      hitLimitCount: sessions.filter((s) => s.status === "rate-limited").length,
      totalCalls: 0,
      totalPrompts: 0,
      maxConcurrency: 1,
      providers,
      hourlyBuckets: [],
    },
    innerTrackSpans: [],
    sevenDayHistory: [],
    fourteenDayHistory: [],
    swimlaneTracks: [],
    warnings: [],
  };
}

test("MenubarBridge writes ~/.spiral-day/menubar-state.json lazily & atomically, and companion SwiftBar script renders deep links", async () => {
  const now = Date.UTC(2026, 11, 1, 6, 0);
  const host = new MemoryHostPort({
    defaultMtimeMs: now,
    files: {
      "/home/tester/.claude/projects/spiral/live1.jsonl": JSON.stringify({
        type: "user",
        timestamp: new Date(now - 20 * 60_000).toISOString(),
        cwd: "/repo/spiral",
        message: { content: "Ship Wave 4" },
      }) + "\n" + JSON.stringify({
        type: "assistant",
        timestamp: new Date(now - 10_000).toISOString(),
        message: { content: "Working", usage: { input_tokens: 500_000, output_tokens: 900_000 } },
      }) + "\n",
    },
  });
  const settingsStore = new V2SettingsStore({ menuBarBridgeEnabled: true });
  const runtime = new AgentDeckRuntime({
    host,
    getSettings: () => settingsStore.settings,
    now: () => now,
  });

  const bridge = new MenubarBridge({
    host,
    runtime,
    getVaultName: () => "MyVault",
    isEnabled: () => settingsStore.settings.menuBarBridgeEnabled,
    debounceMs: 0,
    now: () => now,
  });
  bridge.start();

  // Zero writes before any scan occurs!
  assert.equal(await host.pathExists(bridge.statePath), false);

  await runtime.scanNow();
  await new Promise((r) => setTimeout(r, 15));

  const rawJson = await host.readText(bridge.statePath);
  assert.ok(rawJson, "expected menubar-state.json to be written after scan");
  const parsed = JSON.parse(rawJson) as {
    updatedAt: string;
    locale: string;
    hitLimitCount: number;
    todayDurationMinutes: number;
    todayTokens: number;
    sessionCount: number;
    agentPills: Array<{ provider: string; displayName: string; colorHex: string }>;
    sessions: Array<{ sessionId: string; deepLink: string; isBound: boolean }>;
  };
  assert.equal(parsed.sessionCount, 1);
  assert.equal(parsed.todayTokens, 1_400_000);
  assert.equal(parsed.locale, "zh-CN");
  assert.equal(parsed.hitLimitCount, 0);
  assert.equal(parsed.agentPills[0]!.displayName, "Claude");
  assert.equal(parsed.agentPills[0]!.colorHex, "#EA6A3B");
  assert.equal(parsed.sessions[0]!.isBound, false);
  assert.match(parsed.sessions[0]!.deepLink, /action=focus-session/);
  assert.match(parsed.sessions[0]!.deepLink, /sessionId=/);

  // Run standalone companion script against written JSON file
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "spiral-menubar-"));
  try {
    const tmpState = path.join(tmpDir, "menubar-state.json");
    writeFileSync(tmpState, rawJson, "utf8");
    const swiftOut = execFileSync(
      process.execPath,
      ["companion/macos/spiral-day-menubar.mjs", "--state", tmpState],
      { encoding: "utf8" },
    );
    assert.match(swiftOut, /🤖/);
    assert.match(swiftOut, /1\.4M/);
    assert.match(swiftOut, /href=obsidian:\/\/spiral-day\?/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  bridge.dispose();
  runtime.dispose();
  settingsStore.dispose();
});

test("buildMenubarBridgePayload stays additive: locale, hitLimitCount, calibrated palette, actions, focus-session links and urgency ordering", () => {
  const bound = makeSession({
    sessionId: "bound-1",
    status: "running",
    boundNotePath: "日记/2026_12_01.md",
    boundBlockId: "blk",
    progress: { currentAction: "  写测试  ", pendingApprovalTool: "apply_patch" },
  });
  const waiting = makeSession({
    sessionId: "wait-1",
    status: "waiting-reply",
    lastActiveAtEpochMs: TEST_NOW - 30_000,
  });
  const limited = makeSession({
    sessionId: "limit-1",
    status: "rate-limited",
    lastActiveAtEpochMs: TEST_NOW - 5_000,
    usage: { totalTokens: 42 },
  });
  const completed = makeSession({
    sessionId: "done-1",
    status: "completed",
    lastActiveAtEpochMs: TEST_NOW - 10_000,
  });
  const snapshot = makeSnapshot([completed, bound, waiting, limited]);
  const payload = buildMenubarBridgePayload(snapshot, "MyVault", TEST_NOW, {
    locale: "en-US",
    resolvedLines: new Map([["日记/2026_12_01.md#blk", 14]]),
  });

  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.locale, "en");
  assert.equal(payload.hitLimitCount, 1);
  assert.equal(payload.delta7dPercent, 89);
  assert.deepEqual(
    payload.sessions.map((s) => s.sessionId),
    ["limit-1", "wait-1", "bound-1", "done-1"],
  );

  const boundEntry = payload.sessions.find((s) => s.sessionId === "bound-1")!;
  assert.equal(boundEntry.isBound, true);
  assert.match(boundEntry.deepLink, /action=jump/);
  assert.match(boundEntry.deepLink, /line=14/);
  assert.equal(boundEntry.currentAction, "写测试");
  assert.equal(boundEntry.pendingApprovalTool, "apply_patch");

  const unboundEntry = payload.sessions.find((s) => s.sessionId === "wait-1")!;
  assert.equal(unboundEntry.isBound, false);
  assert.match(unboundEntry.deepLink, /action=focus-session/);
  assert.match(unboundEntry.deepLink, /sessionId=wait-1/);
  assert.equal(Object.hasOwn(unboundEntry, "currentAction"), false);

  const palette = new Map(payload.agentPills.map((p) => [p.provider, p]));
  assert.equal(palette.get("claude")!.displayName, "Claude");
  assert.equal(palette.get("claude")!.colorHex, "#EA6A3B");
  assert.equal(palette.get("codex")!.colorHex, "#3B82F6");
  assert.equal(palette.get("workbuddy")!.colorHex, "#10B981");
  assert.equal(palette.get("deepseek-harness")!.colorHex, "#6366F1");
  assert.equal(palette.get("deepseek-harness")!.displayName, "DeepSeek Harness");
  assert.equal(palette.get("qoder")!.colorHex, "#8B5CF6");
  assert.equal(palette.get("opencode")!.colorHex, "#06B6D4");
  assert.equal(palette.get("acp:custom")!.colorHex, "#64748B");
  assert.equal(palette.get("acp:custom")!.displayName, "Custom");

  assert.equal(buildMenubarBridgePayload(snapshot, "MyVault", TEST_NOW).locale, "zh-CN");

  const many = Array.from({ length: MENUBAR_MAX_SESSIONS + 5 }, (_, index) =>
    makeSession({
      sessionId: `bulk-${index}`,
      status: "completed",
      lastActiveAtEpochMs: TEST_NOW - index * 1_000,
    }),
  );
  const bounded = buildMenubarBridgePayload(makeSnapshot(many), "MyVault", TEST_NOW);
  assert.equal(bounded.sessions.length, MENUBAR_MAX_SESSIONS);
  assert.equal(bounded.sessions[0]!.sessionId, "bulk-0");
});

test("MenubarBridge.flushNow writes immediately and supports a forced flush for settings toggles", async () => {
  const host = new MemoryHostPort();
  const snapshot = makeSnapshot([makeSession({ sessionId: "flush-1", status: "running" })]);
  const runtime = { snapshot } as unknown as AgentDeckRuntime;
  let enabled = true;

  const bridge = new MenubarBridge({
    host,
    runtime,
    getVaultName: () => "MyVault",
    isEnabled: () => enabled,
    debounceMs: 0,
    now: () => TEST_NOW,
  });

  assert.equal(await bridge.flushNow(snapshot), true);
  assert.equal(await bridge.flushNow(snapshot), false);
  assert.equal(await bridge.flushNow(snapshot, { force: true }), true);

  enabled = false;
  assert.equal(await bridge.flushNow(snapshot, { force: true }), false);
  bridge.dispose();
});

test("Protocol Handler routes focus-session with strict session-id validation", async () => {
  assert.deepEqual(
    parseSpiralDayProtocolParams({ action: "focus-session", sessionId: "abc-123._:@/x" }),
    { action: "focus-session", sessionId: "abc-123._:@/x" },
  );
  assert.equal(isValidProtocolSessionId("a".repeat(128)), true);

  const invalidIds = [
    "",
    "a".repeat(129),
    "../etc/passwd",
    "a..b",
    "a/b/../../c",
    "a\u0000b",
    "a\nb",
    "with space",
    "claude session",
  ];
  for (const sessionId of invalidIds) {
    assert.equal(
      parseSpiralDayProtocolParams({ action: "focus-session", sessionId }),
      undefined,
      `expected ${JSON.stringify(sessionId)} to be rejected`,
    );
  }

  const handlers = {
    openDeck: () => undefined,
    rescan: () => undefined,
    openDashboard: () => undefined,
    openWorkbench: () => undefined,
    jumpToLine: () => undefined,
  };
  const focused: string[] = [];
  await dispatchSpiralDayProtocolIntent(
    { action: "focus-session", sessionId: "sess-1" },
    { ...handlers, onFocusSession: (sessionId) => { focused.push(sessionId); } },
  );
  assert.deepEqual(focused, ["sess-1"]);
  await assert.doesNotReject(() =>
    dispatchSpiralDayProtocolIntent({ action: "focus-session", sessionId: "sess-2" }, handlers),
  );
});

test("StatusBar Popover shows delta, hit limit, colored provider pills, currentAction and routes unbound focus-session", () => {
  const unbound = makeSession({
    sessionId: "unbound-1",
    status: "waiting-reply",
    provider: "codex",
    title: "整理访谈录音",
    projectName: "interviews",
    progress: { currentAction: "转写第 2 段录音" },
  });
  const limited = makeSession({ sessionId: "limit-1", status: "rate-limited", provider: "claude" });
  const snapshot = makeSnapshot([unbound, limited]);
  const fakeRuntime = {
    snapshot,
    subscribe: () => () => undefined,
  } as unknown as AgentDeckRuntime;

  const fakeDoc = new FakeDocument();
  const statusItemEl = fakeDoc.createElement("div");
  const focused: string[] = [];
  const selected: string[] = [];

  const controller = mountStatusBarPopover({
    statusItemEl: statusItemEl as unknown as HTMLElement,
    popoverHostEl: fakeDoc.body as unknown as HTMLElement,
    runtime: fakeRuntime,
    locale: "zh-CN",
    onOpenDeck: () => undefined,
    onRescan: () => undefined,
    onSelectSession: (session) => { selected.push(session.sessionId); },
    onFocusSession: (sessionId) => { focused.push(sessionId); },
  });

  statusItemEl.findAll((n) => n.dataset.statusAction === "toggle-popover")[0]!.dispatch("click");
  assert.equal(controller.isOpen(), true);

  const deltaChip = fakeDoc.body.findAll((n) => n.dataset.counter === "delta")[0];
  assert.equal(deltaChip?.textContent, "▲ 89%");
  const hitLimitChip = fakeDoc.body.findAll((n) => n.dataset.counter === "hitlimit")[0];
  assert.equal(hitLimitChip?.textContent, "HITLIMIT 1");

  const providerDot = fakeDoc.body.findAll(
    (n) => n.className === "spiral-day-status-popover__dot" && n.dataset.provider === "claude",
  )[0];
  assert.equal(providerDot?.style.backgroundColor, "#EA6A3B");

  const sessionText = fakeDoc.body.findAll(
    (n) => n.className === "spiral-day-status-popover__session-text",
  );
  assert.ok(sessionText.some((node) => node.textContent.includes("转写第 2 段录音")));

  fakeDoc.body.findAll((n) => n.dataset.sessionId === "unbound-1")[0]!.dispatch("click");
  assert.deepEqual(focused, ["unbound-1"]);
  assert.deepEqual(selected, []);

  controller.destroy();
});

test("SwiftBar companion renders delta, hit limit, currentAction, focus-session links and rejects unsafe deep links", () => {
  const state = {
    schemaVersion: 1,
    updatedAt: new Date(TEST_NOW).toISOString(),
    vaultName: "MyVault",
    todayDurationMinutes: 377,
    todayTokens: 2_400_000,
    sessionCount: 2,
    delta7dPercent: 89,
    doingCount: 1,
    waitingCount: 1,
    hitLimitCount: 1,
    locale: "zh-CN",
    agentPills: [
      {
        provider: "claude",
        displayName: "Claude",
        colorHex: "#EA6A3B",
        activeMinutes: 318,
        doingCount: 0,
        waitingCount: 0,
      },
    ],
    sessions: [
      {
        sessionId: "unbound-1",
        provider: "codex",
        project: "interviews",
        status: "waiting-reply",
        title: "整理访谈录音",
        summary: "",
        activeMinutes: 26,
        tokens: 118_000,
        deepLink: "obsidian://spiral-day?vault=MyVault&action=focus-session&sessionId=unbound-1",
        currentAction: "转写第 2 段录音",
        pendingApprovalTool: null,
        isBound: false,
      },
      {
        sessionId: "evil-1",
        provider: "claude",
        project: "repo",
        status: "running",
        title: "Evil",
        summary: "",
        activeMinutes: 5,
        tokens: 1_000,
        deepLink: "obsidian://spiral-day?action=open-deck&file=../etc/passwd",
        currentAction: null,
        pendingApprovalTool: null,
        isBound: true,
      },
    ],
  };

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "spiral-menubar-extended-"));
  try {
    const tmpState = path.join(tmpDir, "menubar-state.json");
    writeFileSync(tmpState, JSON.stringify(state), "utf8");
    const out = execFileSync(
      process.execPath,
      ["companion/macos/spiral-day-menubar.mjs", "--state", tmpState],
      { encoding: "utf8" },
    );
    assert.match(out, /较7日均 \+89%/);
    assert.match(out, /HITLIMIT 1/);
    assert.match(out, /转写第 2 段录音/);
    assert.match(out, /Claude: 5h18m · 0跑 0等 \| color=#EA6A3B/);
    assert.match(out, /action=focus-session&sessionId=unbound-1/);
    const evilLine = out.split("\n").find((line) => line.includes("Evil"))!;
    assert.ok(!evilLine.includes(".."), "unsafe file parameter must be rejected");
    assert.match(evilLine, /action=open-deck/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Protocol Handler routes open-deck, rescan, open-dashboard, open-workbench, jump, and rejects traversal", async () => {
  assert.deepEqual(parseSpiralDayProtocolParams({ action: "open-deck" }), { action: "open-deck" });
  assert.deepEqual(parseSpiralDayProtocolParams({ action: "rescan" }), { action: "rescan" });
  assert.deepEqual(parseSpiralDayProtocolParams({ action: "open-dashboard" }), { action: "open-dashboard" });
  assert.deepEqual(parseSpiralDayProtocolParams({ action: "open-workbench" }), { action: "open-workbench" });
  assert.deepEqual(
    parseSpiralDayProtocolParams({ action: "jump", file: "日记/2026_12_01.md", line: "14" }),
    { action: "jump", file: "日记/2026_12_01.md", line: 14 },
  );
  // Fail-closed security checks
  assert.equal(parseSpiralDayProtocolParams({ action: "jump", file: "../etc/passwd", line: "1" }), undefined);
  assert.equal(parseSpiralDayProtocolParams({ action: "unknown-op" }), undefined);

  const calls: string[] = [];
  const handlers = {
    openDeck: () => { calls.push("deck"); },
    rescan: () => { calls.push("rescan"); },
    openDashboard: () => { calls.push("dashboard"); },
    openWorkbench: () => { calls.push("workbench"); },
    jumpToLine: (file: string, line: number) => { calls.push(`jump:${file}:${line}`); },
  };
  for (const intent of [
    { action: "open-deck" as const },
    { action: "rescan" as const },
    { action: "open-dashboard" as const },
    { action: "open-workbench" as const },
    { action: "jump" as const, file: "Today.md", line: 7 },
  ]) {
    await dispatchSpiralDayProtocolIntent(intent, handlers);
  }
  assert.deepEqual(calls, ["deck", "rescan", "dashboard", "workbench", "jump:Today.md:7"]);
});

test("StatusBar Popover renders summary, toggles Pin-on-Top, switches tabs, fires footer actions, and destroys cleanly", async () => {
  assert.equal(formatStatusBarSummaryText(224, 1_400_000, 2, 1), "🤖 3h44m · 1.4M · 2跑 1等");

  const host = new MemoryHostPort();
  const settingsStore = new V2SettingsStore();
  const runtime = new AgentDeckRuntime({ host, getSettings: () => settingsStore.settings });

  const fakeDoc = new FakeDocument();
  const statusItemEl = fakeDoc.createElement("div");
  const actions: string[] = [];

  const controller = mountStatusBarPopover({
    statusItemEl: statusItemEl as unknown as HTMLElement,
    popoverHostEl: fakeDoc.body as unknown as HTMLElement,
    runtime,
    locale: "zh-CN",
    onOpenDeck: () => { actions.push("open-deck"); },
    onRescan: () => { actions.push("rescan"); },
    onSelectSession: () => { actions.push("select"); },
  });

  assert.equal(controller.isOpen(), false);
  // Click status bar indicator -> opens popover
  statusItemEl.findAll((n) => n.dataset.statusAction === "toggle-popover")[0]!.dispatch("click");
  assert.equal(controller.isOpen(), true);

  // Pin on top
  fakeDoc.body.findAll((n) => n.dataset.popoverAction === "toggle-pin")[0]!.dispatch("click");
  assert.equal(controller.isPinned(), true);

  // Footer actions
  fakeDoc.body.findAll((n) => n.dataset.popoverAction === "open-deck")[0]!.dispatch("click");
  fakeDoc.body.findAll((n) => n.dataset.popoverAction === "rescan")[0]!.dispatch("click");
  fakeDoc.body.findAll((n) => n.dataset.popoverAction === "hide")[0]!.dispatch("click");
  assert.deepEqual(actions, ["open-deck", "rescan"]);
  assert.equal(controller.isOpen(), false);
  assert.equal(controller.isPinned(), false);

  controller.destroy();
  assert.equal(statusItemEl.children.length, 0);
  runtime.dispose();
  settingsStore.dispose();
});

test("Insights & Planner i18n catalogs have exact en/zh-CN parity and V2JournalCommandRegistry registers all 18 v2 commands", () => {
  assert.deepEqual(Object.keys(enInsights).sort(), Object.keys(zhCNInsights).sort());
  assert.deepEqual(Object.keys(enPlanner).sort(), Object.keys(zhCNPlanner).sort());

  const commands = new Map<string, unknown>();
  const plugin = {
    addCommand(cmd: { id: string }) {
      commands.set(cmd.id, cmd);
      return cmd;
    },
    removeCommand(id: string) {
      commands.delete(id);
    },
  };
  const noop = () => undefined;
  const registry = new V2JournalCommandRegistry({
    plugin: plugin as never,
    titles: () => ({
      organizeLayout: "1",
      archiveCompletedAi: "2",
      togglePomodoro: "3",
      confirmReviewTask: "4",
      openAgentDeck: "5",
      scanAgentSessions: "6",
      togglePassiveAutoLog: "7",
      openWorkbench: "8",
      dispatchActiveTask: "9",
      toggleFractalKanban: "10",
      dreamingReview: "11",
      memoryHealth: "12",
      openDashboard: "13",
      copyCollaborationBrief: "14",
      securityReplay7d: "15",
      securityReplay30d: "16",
      recomputeGuardrailCache: "17",
      toggleStatusPopover: "18",
    }),
    organizeLayout: noop,
    archiveCompletedAi: noop,
    togglePomodoro: noop,
    confirmReviewTask: noop,
    openAgentDeck: noop,
    scanAgentSessions: noop,
    togglePassiveAutoLog: noop,
    openWorkbench: noop,
    dispatchActiveTask: noop,
    toggleFractalKanban: noop,
    dreamingReview: noop,
    memoryHealth: noop,
    openDashboard: noop,
    copyCollaborationBrief: noop,
    securityReplay7d: noop,
    securityReplay30d: noop,
    recomputeGuardrailCache: noop,
    toggleStatusPopover: noop,
  });

  registry.start();
  assert.equal(commands.size, 18);
  registry.stop();
  assert.equal(commands.size, 0);
});

test("Wave 5 R-P2-6: idle bridge heartbeats updatedAt within the companion's 90s freshness window", async () => {
  const host = new MemoryHostPort();
  const snapshot = makeSnapshot([makeSession({ sessionId: "heartbeat-1", status: "running" })]);
  const runtime = { snapshot } as unknown as AgentDeckRuntime;
  let nowMs = TEST_NOW;
  const bridge = new MenubarBridge({
    host,
    runtime,
    getVaultName: () => "MyVault",
    isEnabled: () => true,
    debounceMs: 0,
    now: () => nowMs,
  });

  assert.equal(await bridge.flushNow(snapshot), true);
  const firstText = await host.readText(bridge.statePath);
  assert.ok(firstText);
  const firstUpdatedAt = (JSON.parse(firstText) as { updatedAt: string }).updatedAt;

  nowMs += 30_000;
  assert.equal(await bridge.flushNow(snapshot), false, "semantic no-op inside the heartbeat window must not write");

  nowMs += 31_000;
  assert.equal(await bridge.flushNow(snapshot), true, "heartbeat must refresh updatedAt after 60s");
  const secondText = await host.readText(bridge.statePath);
  const secondUpdatedAt = (JSON.parse(secondText!) as { updatedAt: string }).updatedAt;
  assert.notEqual(secondUpdatedAt, firstUpdatedAt);
  assert.equal(nowMs - Date.parse(secondUpdatedAt), 0);

  bridge.dispose();
});

test("Wave 5 R-P2-14: companion CLI bounds state reads, rejects symlinks, and projects --json fields", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "spiral-day-menubar-hardening-"));
  const script = "companion/macos/spiral-day-menubar.mjs";
  const readJson = (statePath: string): Record<string, unknown> => JSON.parse(
    execFileSync(process.execPath, [script, "--state", statePath, "--json"], { encoding: "utf8" }),
  ) as Record<string, unknown>;
  try {
    const bigPath = path.join(tmpDir, "big-state.json");
    writeFileSync(bigPath, JSON.stringify({ padding: "x".repeat(2 * 1024 * 1024 + 64) }));
    assert.equal(readJson(bigPath).status, "missing", "oversized state files are rejected");

    const realPath = path.join(tmpDir, "state.json");
    writeFileSync(realPath, JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-12-02T00:00:00.000Z",
      vaultName: "Vault",
      secret: "must-not-leak",
      agentPills: Array.from({ length: 30 }, (_, index) => ({
        provider: `p${index}`,
        displayName: `P${index}`,
        extra: "must-not-leak",
      })),
      sessions: Array.from({ length: 45 }, (_, index) => ({
        sessionId: `s${index}`,
        provider: "claude",
        extra: "must-not-leak",
      })),
    }));
    const projected = readJson(realPath);
    assert.equal(projected.secret, undefined);
    assert.equal((projected.agentPills as unknown[]).length, 24);
    assert.equal(((projected.agentPills as Array<Record<string, unknown>>)[0]!).extra, undefined);
    assert.equal((projected.sessions as unknown[]).length, 40);
    assert.equal(((projected.sessions as Array<Record<string, unknown>>)[0]!).extra, undefined);

    const linkPath = path.join(tmpDir, "linked-state.json");
    symlinkSync(realPath, linkPath);
    assert.equal(readJson(linkPath).status, "missing", "symlinked state files are rejected");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MenubarBridge serializes concurrent flushNow calls (latest generation wins) and suppresses post-dispose disk writes", async () => {
  const host = new MemoryHostPort();
  const s1 = makeSnapshot([
    makeSession({ sessionId: "race-1", status: "running", boundNotePath: "2026-12-01.md", boundBlockId: "b1" }),
  ]);
  const s2 = makeSnapshot([
    makeSession({ sessionId: "race-2", status: "waiting-reply", boundNotePath: "2026-12-01.md", boundBlockId: "b2" }),
  ]);
  const runtime = { snapshot: s1 } as unknown as AgentDeckRuntime;

  let releaseFirstLine: ((line: number) => void) | undefined;
  let resolveCalls = 0;
  let vaultLabel = "V1";
  const bridge = new MenubarBridge({
    host,
    runtime,
    getVaultName: () => vaultLabel,
    isEnabled: () => true,
    debounceMs: 0,
    now: () => TEST_NOW,
    resolveLineNumber: async (_p, blockId) => {
      resolveCalls += 1;
      if (blockId === "b1") {
        return new Promise<number>((resolve) => {
          releaseFirstLine = resolve;
        });
      }
      return 12;
    },
  });

  // Start flush #1 (slow), then flush #2 (fast) before flush #1 finishes line lookup
  const p1 = bridge.flushNow(s1);
  vaultLabel = "V2";
  const p2 = bridge.flushNow(s2);
  assert.equal(await p2, true);
  releaseFirstLine?.(5);
  assert.equal(await p1, false, "superseded flush #1 must NOT overwrite newer V2 snapshot");
  assert.equal(resolveCalls, 2);
  const finalState = JSON.parse((await host.readText(bridge.statePath))!) as { vaultName: string };
  assert.equal(finalState.vaultName, "V2");

  // Dispose during pending resolveLineNumber must perform zero disk writes
  const host2 = new MemoryHostPort();
  let releaseDisposed: ((line: number) => void) | undefined;
  const bridge2 = new MenubarBridge({
    host: host2,
    runtime,
    getVaultName: () => "DisposedVault",
    isEnabled: () => true,
    debounceMs: 0,
    now: () => TEST_NOW,
    resolveLineNumber: async () => new Promise<number>((resolve) => {
      releaseDisposed = resolve;
    }),
  });
  const pending = bridge2.flushNow(s1);
  bridge2.dispose();
  releaseDisposed?.(3);
  assert.equal(await pending, false);
  assert.equal(await host2.readText(bridge2.statePath), undefined);
  bridge.dispose();
});
