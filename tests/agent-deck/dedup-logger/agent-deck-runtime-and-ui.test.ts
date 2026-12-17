import assert from "node:assert/strict";
import test from "node:test";

import { V2JournalCommandRegistry } from "../../../src/adapters/commands.ts";
import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import { AgentDeckRuntime } from "../../../src/agent-deck/runtime/agent-deck-runtime.ts";
import { enAgentDeck } from "../../../src/i18n/locales/en/agent-deck.ts";
import { zhCNAgentDeck } from "../../../src/i18n/locales/zh-CN/agent-deck.ts";
import { V2SettingsStore } from "../../../src/runtime/v2-settings.ts";
import { mountAgentDeckSurface } from "../../../src/ui/deck/deck-view.ts";

class FakeDomNode {
  readonly tagName: string;
  readonly children: FakeDomNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly classList = {
    classes: new Set<string>(),
    add: (...names: string[]) => names.forEach((n) => this.classList.classes.add(n)),
    remove: (...names: string[]) => names.forEach((n) => this.classList.classes.delete(n)),
  };
  readonly ownerDocument: FakeDocument;
  className = "";
  textContent = "";
  type = "";
  value = "";
  placeholder = "";
  title = "";
  parent: FakeDomNode | null = null;

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName;
    this.ownerDocument = doc;
  }

  append(...nodes: FakeDomNode[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeDomNode[]): void {
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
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
  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(tag, this);
  }
}

test("Agent Deck en and zh-CN i18n catalogs have exact key equality and V2JournalCommandRegistry registers all 7 commands cleanly", () => {
  assert.deepEqual(Object.keys(enAgentDeck).sort(), Object.keys(zhCNAgentDeck).sort());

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
  const registry = new V2JournalCommandRegistry({
    plugin: plugin as never,
    titles: () => ({
      organizeLayout: "Organize",
      archiveCompletedAi: "Archive",
      togglePomodoro: "Pomodoro",
      confirmReviewTask: "Confirm",
      openAgentDeck: "Open Deck",
      scanAgentSessions: "Scan",
      togglePassiveAutoLog: "Toggle Passive",
    }),
    organizeLayout: () => undefined,
    archiveCompletedAi: () => undefined,
    togglePomodoro: () => undefined,
    confirmReviewTask: () => undefined,
    openAgentDeck: () => undefined,
    scanAgentSessions: () => undefined,
    togglePassiveAutoLog: () => undefined,
  });

  registry.start();
  assert.equal(commands.size, 7);
  registry.stop();
  assert.equal(commands.size, 0);
});

test("AgentDeckRuntime scans lazily, deduplicates, emits live InnerTrackSpans, searches, and mountAgentDeckSurface renders full sidebar interactively", async () => {
  const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
  const at = (hour: number, min: number) => dayStart + (hour * 60 + min) * 60_000;
  const now = at(11, 0);

  const home = "/Users/dev";
  const host = new MemoryHostPort({ homedir: home, defaultMtimeMs: at(10, 58) });
  host.setFile(
    `${home}/.claude/projects/spiral/c1.jsonl`,
    [
      JSON.stringify({ sessionId: "c1", cwd: "/repo/spiral", title: "Build Agent Deck", role: "user", content: "Build sidebar", timestamp: at(10, 0) }),
      JSON.stringify({ sessionId: "c1", role: "assistant", content: "Sidebar done", timestamp: at(10, 59), usage: { total_tokens: 1_200_000 } }),
    ].join("\n") + "\n",
    at(10, 59),
  );
  host.setFile(
    `${home}/.claude/projects/spiral/c1-sub.jsonl`,
    JSON.stringify({ isSidechain: true, sessionId: "c1", agentId: "sub1", cwd: "/repo/spiral", role: "user", content: "Subtask", timestamp: at(10, 20) }) + "\n",
    at(10, 20),
  );
  // Duplicate T3 Code wrapper of c1 -> should deduplicate cleanly!
  host.setFile(
    `${home}/.t3/sessions/t3-c1.json`,
    JSON.stringify({ id: "t3-c1", nativeSessionId: "c1", title: "T3 Copy", cwd: "/repo/spiral", startedAt: at(10, 0), updatedAt: at(10, 59), usage: { total_tokens: 1_200_000 } }),
    at(10, 59),
  );
  // Codex session waiting for reply
  host.setFile(
    `${home}/.codex/sessions/2026/12/01/r1.jsonl`,
    [
      JSON.stringify({ type: "session_meta", timestamp: at(10, 15), payload: { id: "x1", cwd: "/repo/api", status: "waiting_reply" } }),
      JSON.stringify({ type: "response_item", timestamp: at(10, 45), payload: { role: "user", content: "Verify SQLite schema" } }),
    ].join("\n") + "\n",
    at(10, 45),
  );

  const settingsStore = new V2SettingsStore({ primaryAgents: ["claude", "codex"] });
  const runtime = new AgentDeckRuntime({
    host,
    getSettings: () => settingsStore.settings,
    now: () => now,
    dayStartEpochMs: (ms) => {
      const d = new Date(ms);
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    },
    formatDateKey: (ms) => {
      const d = new Date(ms);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    },
    minutesOfDay: (ms) => {
      const d = new Date(ms);
      return d.getUTCHours() * 60 + d.getUTCMinutes();
    },
  });

  // Constructor performs zero scans
  assert.equal(runtime.snapshot.lastScanEpochMs, null);
  assert.equal(runtime.snapshot.allSessions.length, 0);

  const snap = await runtime.scanNow();
  assert.equal(snap.deduplicatedCount, 1);
  assert.equal(snap.todaySessions.length, 3); // c1, c1:sub:sub1, x1
  assert.equal(snap.innerTrackSpans.length, 3);
  assert.equal(snap.dayMetrics.totalTokens, 1_200_000); // NOT doubled!
  assert.equal(snap.sevenDayHistory.length, 7);

  // Full-text search matches prompt/title/project
  assert.equal(runtime.searchSessions("sqlite", 7).length, 1);
  assert.equal(runtime.searchSessions("spiral", 7).length, 2);
  // Session identity search also finds deduplicated source aliases.
  assert.equal(runtime.searchSessions("x1", 7).length, 1);
  assert.equal(runtime.searchSessions("t3-c1", 7).length, 1);

  // Mount Agent Deck Sidebar UI on fake DOM and exercise all interactive surfaces
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const events: string[] = [];

  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    locale: "zh-CN",
    onOrganizeLayout: () => { events.push("organize"); },
    onArchiveCompleted: () => { events.push("archive"); },
    onJumpToDoing: () => { events.push("jump-doing"); },
    onSelectSession: (s) => { events.push(`select:${s.sessionId}`); },
    onOpenWorkspaceFolder: (p) => { events.push(`folder:${p}`); },
    onTogglePrimaryAgent: (p) => { events.push(`star:${p}`); },
    onAddCustomAcp: (cfg) => { events.push(`acp:${cfg.id}`); },
    onTogglePassiveAutoLog: (v) => { events.push(`passive:${v}`); },
    onSelectHistoryDate: (d) => { events.push(`history:${d}`); },
  });

  // 24h concurrency track has 24 hour cells
  const hourBars = root.findAll((n) => n.className === "spiral-day-deck__hour-bar");
  assert.equal(hourBars.length, 24);
  assert.equal(hourBars[10]!.dataset.concurrent, "true");

  // 3 quick-action pills fire cleanly
  root.findAll((n) => n.dataset.deckPill === "organize")[0]!.dispatch("click");
  root.findAll((n) => n.dataset.deckPill === "archive")[0]!.dispatch("click");
  root.findAll((n) => n.dataset.deckPill === "jump-doing")[0]!.dispatch("click");
  assert.deepEqual(events.slice(0, 3), ["organize", "archive", "jump-doing"]);

  // Subagent row is indented (depth = "1") under parent session
  const subRow = root.findAll((n) => n.dataset.sessionId === "c1:sub:sub1")[0]!;
  assert.equal(subRow.dataset.depth, "1");

  // Switch tabs: By Status and List
  root.findAll((n) => n.dataset.tab === "status")[0]!.dispatch("click");
  assert.ok(root.findAll((n) => n.className === "spiral-day-deck__status-group").length >= 1);
  root.findAll((n) => n.dataset.tab === "list")[0]!.dispatch("click");
  assert.ok(root.findAll((n) => n.className === "spiral-day-deck__session-row").length >= 1);

  // Star toggle in Agents Matrix + Passive Mode toggle + 7-day history switcher
  root.findAll((n) => n.dataset.starProvider === "claude")[0]!.dispatch("click");
  root.findAll((n) => n.dataset.passiveToggle !== undefined)[0]!.dispatch("click");
  const historyPills = root.findAll((n) => n.className === "spiral-day-deck__history-pill");
  assert.equal(historyPills.length, 7);
  historyPills[0]!.dispatch("click");

  // Custom ACP form submission
  root.findAll((n) => n.dataset.deckAction === "add-acp")[0]!.dispatch("click");
  const acpInputs = root.findAll((n) => n.className === "spiral-day-deck__acp-input");
  assert.equal(acpInputs.length, 4);
  acpInputs[0]!.value = "kiro";
  acpInputs[1]!.value = "Kiro";
  acpInputs[2]!.value = "kiro-cli";
  root.findAll((n) => n.dataset.acpAction === "save")[0]!.dispatch("click");

  assert.ok(events.includes("star:claude"));
  assert.ok(events.includes("passive:true"));
  assert.ok(events.includes("acp:acp:kiro"));
  assert.ok(events.some((e) => e.startsWith("history:")));

  // Clean destroy leaves zero child DOM nodes
  surface.destroy();
  runtime.dispose();
  settingsStore.dispose();
  assert.equal(root.children.length, 0);
});
