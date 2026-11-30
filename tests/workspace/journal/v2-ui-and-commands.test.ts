import assert from "node:assert/strict";
import test from "node:test";

import { V2JournalCommandRegistry } from "../../../src/adapters/commands.ts";
import { createIdlePomodoroState, projectPomodoro, startPomodoro } from "../../../src/core/pomo-rail.ts";
import { packInnerAgentTracks, scheduleV2Day, summarizeAgentCollaboration } from "../../../src/core/spiral-v2.ts";
import { createMessages } from "../../../src/i18n/resolver.ts";
import { renderV2DayLists, type TaskContextMenuAction } from "../../../src/ui/planner/day-lists.ts";
import { createSpiralGeometry } from "../../../src/ui/planner/geometry.ts";
import {
  renderInnerAiTracksLayer,
  renderPomodoroRailLayer,
} from "../../../src/ui/planner/inner-tracks.ts";
import { renderV2HeaderStack } from "../../../src/ui/planner/pomo-bar.ts";
import {
  extractInnerTrackSpansFromJournal,
  parseJournalDocument,
} from "../../../src/workspace/journal-parser.ts";

class FakeElement {
  readonly tagName: string;
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly classList = {
    classes: new Set<string>(),
    add: (...names: string[]) => names.forEach((n) => this.classList.classes.add(n)),
    remove: (...names: string[]) => names.forEach((n) => this.classList.classes.delete(n)),
    contains: (name: string) => this.classList.classes.has(name),
  };
  className = "";
  textContent = "";
  type = "";
  value = "";
  min = "";
  max = "";
  hidden = false;
  open = false;
  parent: FakeElement | null = null;

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx >= 0) this.parent.children.splice(idx, 1);
    this.parent = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "class") this.className = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(payload);
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((child) => child.contains(target));
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    if (predicate(this)) out.push(this);
    for (const child of this.children) out.push(...child.findAll(predicate));
    return out;
  }
}

function createFakeDocument() {
  const body = new FakeElement("body");
  const docListeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    addEventListener(type: string, fn: (event: unknown) => void) {
      const set = docListeners.get(type) ?? new Set();
      set.add(fn);
      docListeners.set(type, set);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchDoc(type: string, event: Record<string, unknown> = {}) {
      const payload = { preventDefault() {}, ...event };
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(payload);
    },
    docListenerCount(type: string) {
      return docListeners.get(type)?.size ?? 0;
    },
  };
}

test("V2JournalCommandRegistry registers 4 commands cleanly and leaks zero commands on stop", async () => {
  const registered = new Map<string, { name: string; callback?: () => void }>();
  const plugin = {
    addCommand(cmd: { id: string; name: string; callback?: () => void }) {
      registered.set(cmd.id, cmd);
      return cmd;
    },
    removeCommand(id: string) {
      registered.delete(id);
    },
  };

  let invoked = 0;
  const registry = new V2JournalCommandRegistry({
    plugin: plugin as never,
    titles: () => ({
      organizeLayout: "Organize",
      archiveCompletedAi: "Archive",
      togglePomodoro: "Pomodoro",
      confirmReviewTask: "Confirm",
    }),
    organizeLayout: () => { invoked += 1; },
    archiveCompletedAi: () => { invoked += 1; },
    togglePomodoro: () => { invoked += 1; },
    confirmReviewTask: () => { invoked += 1; },
  });

  registry.start();
  assert.equal(registry.active, true);
  assert.deepEqual([...registered.keys()].sort(), [
    "v2-archive-completed-ai",
    "v2-confirm-review-task",
    "v2-organize-layout",
    "v2-toggle-pomodoro",
  ]);
  registered.get("v2-organize-layout")?.callback?.();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(invoked, 1);

  registry.refresh();
  assert.equal(registered.size, 4);
  registry.stop();
  assert.equal(registry.active, false);
  assert.equal(registered.size, 0);
});

test("Wave 1 Spiral Day UI components render Pomodoro rail, inner AI tracks, header stack, and context menu with zero listener leaks", () => {
  const doc = createFakeDocument();
  const messages = createMessages({ locale: "zh-CN" });
  const md = [
    "- 10:20-10:50 评审会议",
    "- DOING [#A] 开发螺旋视图 @claude 45m ^t1",
    "  - ⏱ 09:00–09:40 · 共 40m",
    "  - ① **任务**：实现内圈；**结论**：通过单测 50k tok 📌",
    "- TODO [#B] 编写文档 30m ^t2",
  ].join("\n");

  const journal = parseJournalDocument("2026-12-01.md", md);
  const rawSpans = extractInnerTrackSpansFromJournal(journal);
  const bounds = { startMinutes: 8 * 60, endMinutes: 23 * 60 };
  const geometry = createSpiralGeometry(bounds);
  const packed = packInnerAgentTracks(rawSpans, bounds);
  const collab = summarizeAgentCollaboration(rawSpans);

  const t0 = 1_700_000_000_000;
  const pomoState = startPomodoro(createIdlePomodoroState(), {
    preset: 25,
    startedAtEpochMs: t0,
    startMinutesOfDay: 10 * 60,
    boundTask: { id: "t1", path: "2026-12-01.md", lineNumber: 1, title: "开发螺旋视图" },
  });
  const pomoProj = projectPomodoro(pomoState, t0 + 10 * 60_000, journal.fixedEvents, bounds);

  // 1. Outer-rim Pomodoro rail SVG
  const pomoSvg = renderPomodoroRailLayer(doc as unknown as Document, geometry, {
    projection: pomoProj,
    completedArcs: [],
  }) as unknown as FakeElement;
  assert.equal(pomoSvg.findAll((el) => el.className.includes("pomo-elapsed-arc")).length, 1);
  assert.equal(pomoSvg.findAll((el) => el.className.includes("pomo-reserved-arc")).length, 1);
  assert.equal(pomoSvg.findAll((el) => el.className.includes("pomo-end-dot")).length, 1);

  // 2. Header stack + inner track hover & dblclick jump
  const jumps: Array<[string, number]> = [];
  const header = renderV2HeaderStack(doc as unknown as Document, {
    messages,
    mainlineTasks: journal.mainlineTasks,
    mainlineExceedsRecommended: journal.mainlineExceedsRecommended,
    collaboration: collab,
    pomodoro: pomoProj,
    defaultCustomMinutes: 25,
    onJumpToLine: (path, line) => jumps.push([path, line]),
  });

  const innerLayer = renderInnerAiTracksLayer(doc as unknown as Document, geometry, {
    spans: packed,
    onHoverSpan: (span) => header.updateHoveredSpan(span),
    onJumpToLine: (path, line) => jumps.push([path, line]),
  });
  const tracks = (innerLayer.group as unknown as FakeElement).findAll((el) =>
    el.className === "spiral-day-v2__inner-track",
  );
  assert.equal(tracks.length, 1);
  tracks[0]!.dispatch("mouseenter");
  const hoverBar = (header.element as unknown as FakeElement).findAll((el) =>
    el.className.includes("track-hover-bar"),
  )[0]!;
  assert.equal(hoverBar.hidden, false);
  tracks[0]!.dispatch("dblclick");
  assert.deepEqual(jumps, [["2026-12-01.md", 1]]);

  // 3. Day lists + status dot cycle + right-click context menu & Escape dismiss
  const schedule = scheduleV2Day({
    startMinutes: bounds.startMinutes,
    endMinutes: bounds.endMinutes,
    nowMinutes: 10 * 60,
    defaultDurationMinutes: 30,
    tasks: journal.tasks,
    fixedEvents: journal.fixedEvents,
  });
  const actions: TaskContextMenuAction[] = [];
  const cycled: string[] = [];
  const lists = renderV2DayLists(doc as unknown as Document, {
    messages,
    tasks: journal.tasks,
    fixedEvents: journal.fixedEvents,
    schedule,
    pomodoroActive: true,
    onCycleStatus: (_task, next) => cycled.push(next),
    onTaskAction: (action) => actions.push(action),
    onJumpToLine: (path, line) => jumps.push([path, line]),
  });
  const listRoot = lists.element as unknown as FakeElement;
  const dots = listRoot.findAll((el) => el.className.includes("status-dot"));
  assert.ok(dots.length >= 2);
  dots[0]!.dispatch("click");
  assert.equal(cycled[0], "DONE");

  // Open context menu via right-click, select [#A] priority action, verify menu closes cleanly
  const rows = listRoot.findAll((el) => el.className.includes("task-row"));
  rows[0]!.dispatch("contextmenu", { clientX: 50, clientY: 60 });
  assert.equal(doc.body.findAll((el) => el.className === "spiral-day-v2__context-menu").length, 1);
  const prioBtn = doc.body.findAll((el) => el.dataset.menuAction === "priority-B")[0]!;
  prioBtn.dispatch("click");
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.kind, "set-priority");
  assert.equal(doc.body.findAll((el) => el.className === "spiral-day-v2__context-menu").length, 0);
  assert.equal(doc.docListenerCount("keydown"), 0);

  // Cleanup everything cleanly
  innerLayer.cleanup();
  header.cleanup();
  lists.cleanup();
  assert.equal(doc.docListenerCount("pointerdown"), 0);
});
