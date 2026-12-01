import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { V2JournalCommandRegistry } from "../../src/adapters/commands.ts";
import {
  dispatchSpiralDayProtocolIntent,
  parseSpiralDayProtocolParams,
} from "../../src/adapters/protocol-handler.ts";
import { MemoryHostPort } from "../../src/agent-deck/host/memory-host.ts";
import { AgentDeckRuntime } from "../../src/agent-deck/runtime/agent-deck-runtime.ts";
import { MenubarBridge } from "../../src/agent-deck/runtime/menubar-bridge.ts";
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
    todayDurationMinutes: number;
    todayTokens: number;
    sessionCount: number;
    agentPills: unknown[];
    sessions: Array<{ deepLink: string }>;
  };
  assert.equal(parsed.sessionCount, 1);
  assert.equal(parsed.todayTokens, 1_400_000);
  assert.ok(parsed.sessions[0]!.deepLink.startsWith("obsidian://spiral-day?"));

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
