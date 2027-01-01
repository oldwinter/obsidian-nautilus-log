import assert from "node:assert/strict";
import test from "node:test";

import { MemoryHostPort } from "../../../src/agent-deck/host/memory-host.ts";
import { AgentDeckRuntime } from "../../../src/agent-deck/runtime/agent-deck-runtime.ts";
import { SPIRAL_TASK_DRAG_MIME } from "../../../src/adapters/drag-drop-bridge.ts";
import type { SwimlaneHumanBlock } from "../../../src/core/metrics.ts";
import { V2SettingsStore } from "../../../src/runtime/v2-settings.ts";
import { mountAgentDeckSurface } from "../../../src/ui/deck/deck-view.ts";
import { FakeDocument, type FakeElement } from "./fake-dom.ts";

const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
const at = (hour: number, minute: number): number => dayStart + (hour * 60 + minute) * 60_000;
const atDay = (offsetDays: number, hour: number, minute: number): number =>
  at(hour, minute) + offsetDays * 86_400_000;

function makeRuntime(): { runtime: AgentDeckRuntime; settingsStore: V2SettingsStore; host: MemoryHostPort } {
  const home = "/Users/dev";
  const host = new MemoryHostPort({ homedir: home, defaultMtimeMs: at(10, 58) });
  host.setFile(
    `${home}/.claude/projects/spiral/c1.jsonl`,
    [
      JSON.stringify({ sessionId: "c1", cwd: "/repo/spiral", title: "Build Agent Deck", role: "user", content: "Build sidebar", timestamp: at(9, 0) }),
      JSON.stringify({ sessionId: "c1", role: "assistant", content: "Sidebar done", timestamp: at(10, 59), usage: { total_tokens: 1_200_000 } }),
    ].join("\n") + "\n",
    at(10, 59),
  );
  host.setFile(
    `${home}/.codex/sessions/2026/12/01/r1.jsonl`,
    [
      JSON.stringify({ type: "session_meta", timestamp: at(10, 15), payload: { id: "x1", cwd: "/repo/api", status: "waiting_reply" } }),
      JSON.stringify({ type: "response_item", timestamp: at(10, 45), payload: { role: "user", content: "Verify SQLite schema" } }),
    ].join("\n") + "\n",
    at(10, 45),
  );
  // Yesterday baseline so `较7日均` renders instead of the empty-baseline copy.
  host.setFile(
    `${home}/.claude/projects/spiral/c0.jsonl`,
    [
      JSON.stringify({ sessionId: "c0", cwd: "/repo/spiral", title: "Yesterday setup", role: "user", content: "Setup", timestamp: atDay(-1, 9, 0) }),
      JSON.stringify({ sessionId: "c0", role: "assistant", content: "Done", timestamp: atDay(-1, 9, 40), usage: { total_tokens: 90_000 } }),
    ].join("\n") + "\n",
    atDay(-1, 9, 40),
  );

  const settingsStore = new V2SettingsStore({ primaryAgents: ["claude", "codex"] });
  const runtime = new AgentDeckRuntime({
    host,
    getSettings: () => settingsStore.settings,
    now: () => at(11, 0),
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
  return { runtime, settingsStore, host };
}

function sessionsWithProvider(root: FakeElement, provider: string): FakeElement[] {
  return root.findAll((node) =>
    node.className.includes("spiral-day-deck__session-row") && node.dataset.provider === provider);
}

test("Deck KPI cards expose call/prompt sub-metrics and the 7-day average pill", async () => {
  const { runtime, settingsStore } = makeRuntime();
  await runtime.scanNow();
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    locale: "zh-CN",
  });

  const kpiSubs = root.findAll((node) => node.className.includes("spiral-day-deck__kpi-sub"));
  const joined = kpiSubs.map((node) => node.textContent).join(" | ");
  assert.match(joined, /\d+ 次调用/);
  assert.match(joined, /\d+ 次提问/);
  assert.match(joined, /较7日均 [+-]\d+%/);

  const delta = root.findAll((node) => node.className.includes("spiral-day-deck__kpi-delta"))[0]!;
  assert.ok(["up", "down", "flat"].includes(delta.dataset.tone ?? ""));

  // Swimlane + 14-day chart mount cleanly in the sidebar
  assert.equal(root.findAll((node) => node.className === "spiral-day-deck__swimlane").length, 1);
  assert.equal(root.findAll((node) => node.className === "spiral-day-deck__history-chart").length, 1);
  assert.equal(root.findAll((node) => node.className === "spiral-day-deck__history-col").length, 14);

  surface.destroy();
  runtime.dispose();
  settingsStore.dispose();
});

test("Organize mode picker passes the selected grouping mode and falls back for legacy callbacks", async () => {
  const { runtime, settingsStore } = makeRuntime();
  await runtime.scanNow();
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const events: string[] = [];
  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    locale: "zh-CN",
    onOrganizeLayout: () => { events.push("legacy-organize"); },
    onOrganizeJournal: (mode) => { events.push(`organize:${mode}`); },
    onArchiveCompleted: () => { events.push("archive"); },
  });

  const select = root.findAll((node) => node.className === "spiral-day-deck__organize-mode")[0]!;
  assert.equal(select.dataset.organizeMode, "status");
  select.value = "rounds";
  select.dispatch("change");
  root.findAll((node) => node.dataset.deckPill === "organize")[0]!.dispatch("click");
  assert.deepEqual(events, ["organize:rounds"]);

  root.findAll((node) => node.dataset.deckPill === "archive")[0]!.dispatch("click");
  assert.deepEqual(events, ["organize:rounds", "archive"]);

  surface.destroy();

  // Backward-compatible fallback: without `onOrganizeJournal` the legacy callback still fires.
  const legacyEvents: string[] = [];
  const legacyRoot = doc.createElement("div");
  const legacy = mountAgentDeckSurface(legacyRoot as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    locale: "zh-CN",
    onOrganizeLayout: () => { legacyEvents.push("legacy-organize"); },
  });
  legacyRoot.findAll((node) => node.dataset.deckPill === "organize")[0]!.dispatch("click");
  assert.deepEqual(legacyEvents, ["legacy-organize"]);
  legacy.destroy();

  runtime.dispose();
  settingsStore.dispose();
});

test("Scene 03 drop-hover depth counter never flickers and only accepts the Spiral task MIME", async () => {
  const { runtime, settingsStore } = makeRuntime();
  await runtime.scanNow();
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const drops: string[] = [];
  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    locale: "zh-CN",
    onTaskDroppedOnAgent: (payload, provider, shiftKey) => {
      drops.push(`${provider}:${payload.title}:${shiftKey}`);
    },
  });

  const card = root.findAll((node) =>
    node.className.includes("spiral-day-deck__agent-card") && node.dataset.provider === "claude")[0]!;
  const overlay = card.findAll((node) => node.className === "spiral-day-deck__drop-overlay")[0]!;
  assert.match(overlay.textContent, /委派给 Claude Code · \/repo\/spiral/);

  card.dispatch("dragenter", { dataTransfer: { types: [SPIRAL_TASK_DRAG_MIME] } });
  assert.equal(card.dataset.dropHover, "true");
  card.dispatch("dragenter", { dataTransfer: { types: [SPIRAL_TASK_DRAG_MIME] } });
  card.dispatch("dragleave", { dataTransfer: { types: [SPIRAL_TASK_DRAG_MIME] } });
  assert.equal(card.dataset.dropHover, "true", "child-element leave must not clear the hover");
  card.dispatch("dragleave", { dataTransfer: { types: [SPIRAL_TASK_DRAG_MIME] } });
  assert.equal(card.dataset.dropHover, undefined);

  card.dispatch("dragenter", { dataTransfer: { types: ["text/plain"] } });
  assert.equal(card.dataset.dropHover, undefined, "non-task drags must not highlight the card");

  const prevented: boolean[] = [];
  card.dispatch("dragover", {
    dataTransfer: { types: [SPIRAL_TASK_DRAG_MIME] },
    preventDefault: () => prevented.push(true),
  });
  assert.equal(card.dataset.dropHover, "true");
  assert.deepEqual(prevented, [true]);

  card.dispatch("drop", {
    shiftKey: true,
    dataTransfer: {
      types: [SPIRAL_TASK_DRAG_MIME],
      getData: (mime: string) =>
        mime === SPIRAL_TASK_DRAG_MIME
          ? JSON.stringify({ path: "2026-12-01.md", lineNumber: 4, title: "Translate release notes" })
          : "",
    },
  });
  assert.deepEqual(drops, ["claude:Translate release notes:true"]);
  assert.equal(card.dataset.dropSuccess, "true");

  surface.destroy();
  runtime.dispose();
  settingsStore.dispose();
});

test("filter pills narrow the session list and focusSession clears conflicting filters with a pulse", async () => {
  const { runtime, settingsStore } = makeRuntime();
  await runtime.scanNow();
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    locale: "zh-CN",
  });

  assert.ok(sessionsWithProvider(root, "claude").length > 0);
  assert.ok(sessionsWithProvider(root, "codex").length > 0);

  const codexPill = root.findAll((node) =>
    node.className === "spiral-day-deck__filter-pill" && node.dataset.provider === "codex")[0]!;
  codexPill.dispatch("click");
  assert.equal(sessionsWithProvider(root, "claude").length, 0);
  assert.ok(sessionsWithProvider(root, "codex").length > 0);

  assert.equal(surface.focusSession?.("c1"), true);
  const focusedRow = root.findAll((node) =>
    node.className.includes("spiral-day-deck__session-row") && node.dataset.sessionId === "c1")[0]!;
  assert.equal(focusedRow.dataset.highlighted, "true");
  assert.equal(focusedRow.dataset.focusPulse, "true");
  assert.ok(focusedRow.scrollIntoViewCalls.length >= 1);
  assert.equal(root.findAll((node) =>
    node.className.includes("spiral-day-deck__session-row") && node.dataset.sessionId === "c1").length, 1);
  assert.equal(surface.focusSession?.("missing-session"), false);

  surface.destroy();
  assert.equal(root.children.length, 0);
  runtime.dispose();
  settingsStore.dispose();
});

test("session rows are keyboard-accessible buttons and open on Enter or Space", async () => {
  const { runtime, settingsStore } = makeRuntime();
  await runtime.scanNow();
  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const selected: string[] = [];
  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    locale: "en",
    onSelectSession: (session) => { selected.push(session.sessionId); },
  });

  const row = root.findAll((node) =>
    node.className.includes("spiral-day-deck__session-row") && node.dataset.sessionId === "c1")[0]!;
  assert.equal(row.getAttribute("role"), "button");
  assert.equal(row.tabIndex, 0);
  assert.match(row.getAttribute("aria-label") ?? "", /Build Agent Deck · /);

  row.dispatch("keydown", { key: "Enter", target: row, preventDefault: () => undefined });
  row.dispatch("keydown", { key: " ", target: row, preventDefault: () => undefined });
  assert.deepEqual(selected, ["c1", "c1"]);

  surface.destroy();
  runtime.dispose();
  settingsStore.dispose();
});

test("Wave 7 R2-P2-3: a standalone Agent Deck shows the Human lane after a V2 journal refresh", async () => {
  const home = "/Users/dev";
  const host = new MemoryHostPort({ homedir: home, defaultMtimeMs: at(10, 58) });
  host.setFile(
    `${home}/.claude/projects/spiral/c1.jsonl`,
    [
      JSON.stringify({ sessionId: "c1", cwd: "/repo/spiral", title: "Build Agent Deck", role: "user", content: "Build sidebar", timestamp: at(9, 0) }),
      JSON.stringify({ sessionId: "c1", role: "assistant", content: "Sidebar done", timestamp: at(10, 59), usage: { total_tokens: 1_200_000 } }),
    ].join("\n") + "\n",
    at(10, 59),
  );
  let humanBlocks: readonly SwimlaneHumanBlock[] = Object.freeze([]);
  const settingsStore = new V2SettingsStore({ primaryAgents: ["claude"] });
  const runtime = new AgentDeckRuntime({
    host,
    getSettings: () => settingsStore.settings,
    now: () => at(11, 0),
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
    humanBlocks: () => humanBlocks,
  });
  await runtime.scanNow();

  const doc = new FakeDocument();
  const root = doc.createElement("div");
  const surface = mountAgentDeckSurface(root as unknown as HTMLElement, {
    runtime,
    getSettings: () => settingsStore.settings,
    locale: "en",
  });
  try {
    assert.equal(
      root.findAll((node) => node.dataset.kind === "human").length,
      0,
      "with no V2 journal document there is no human lane",
    );

    // Simulates `#refreshV2Journal()` populating today's daily note while only the Deck is open.
    humanBlocks = Object.freeze([
      Object.freeze({
        id: "human-write-spec",
        title: "Write spec",
        startMinutes: 9 * 60,
        endMinutes: 9 * 60 + 45,
      }),
    ]);
    runtime.refreshSwimlaneTracks();

    const lanes = root.findAll((node) => node.dataset.kind === "human");
    assert.equal(lanes.length, 1, "the Human swimlane must render without ever opening the Planner");
    assert.equal(lanes[0]!.dataset.trackKey, "human");
  } finally {
    surface.destroy();
    runtime.dispose();
    settingsStore.dispose();
  }
});
