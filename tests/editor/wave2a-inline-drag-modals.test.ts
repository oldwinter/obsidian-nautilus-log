import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import {
  applySessionDropToMarkdown,
  decodeTaskDragPayload,
  SPIRAL_TASK_DRAG_MIME,
} from "../../src/adapters/drag-drop-bridge.ts";
import type { DeduplicatedSession } from "../../src/core/dedup.ts";
import { parseJournalDocument } from "../../src/workspace/journal-parser.ts";
import {
  attachReadingViewSessionLinkHandler,
  collectInlineDecorationsModel,
  createInlineWidgetsExtension,
  dropTargetLineField,
  formatProgressBar,
  interceptAgentDeckSessionLink,
  interceptLivePreviewSessionLink,
  nextCycledTaskStatus,
  parseAgentDeckSessionHref,
  PRIMARY_TASK_STATUSES,
  setDropTargetLineEffect,
} from "../../src/editor/inline-widgets.ts";
import { createJournalDocField } from "../../src/editor/journal-doc-field.ts";
import {
  RecordViewStateStore,
  renderRecordViewWidget,
  taskSessionChips,
  visibleConclusionsForCollapsedState,
} from "../../src/editor/record-views.ts";
import {
  mountDispatchModalContent,
  type DispatchModalConfirmPayload,
} from "../../src/ui/deck/dispatch-modal.ts";
import {
  mountArchiveModalContent,
  type ArchiveModalConfirmPayload,
} from "../../src/ui/deck/archive-modal.ts";

type Listener = (event: Record<string, unknown>) => void;

class TestNode {
  readonly tagName: string;
  readonly ownerDocument: TestDocument;
  readonly children: TestNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, Set<Listener>>();
  className = "";
  textContent = "";
  type = "";
  value = "";
  placeholder = "";
  title = "";
  disabled = false;
  draggable = false;
  parentNode: TestNode | null = null;

  constructor(tagName: string, doc: TestDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
  }

  get classList() {
    const self = this;
    const set = (): Set<string> => new Set(self.className.split(/\s+/).filter(Boolean));
    return {
      contains(name: string): boolean {
        return set().has(name);
      },
      add(...names: string[]): void {
        const next = set();
        for (const name of names) next.add(name);
        self.className = [...next].join(" ");
      },
      remove(...names: string[]): void {
        const next = set();
        for (const name of names) next.delete(name);
        self.className = [...next].join(" ");
      },
    };
  }

  append(...nodes: Array<TestNode | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        const text = this.ownerDocument.createElement("#text");
        text.textContent = node;
        this.children.push(text);
      } else {
        node.parentNode = this;
        this.children.push(node);
      }
    }
  }

  prepend(...nodes: TestNode[]): void {
    for (const node of nodes) {
      node.parentNode = this;
      this.children.unshift(node);
    }
  }

  replaceChildren(...nodes: TestNode[]): void {
    this.children.length = 0;
    this.append(...nodes);
  }

  insertBefore(node: TestNode, reference: TestNode | null): TestNode {
    const index = reference ? this.children.indexOf(reference) : -1;
    node.parentNode = this;
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload = {
      preventDefault() {},
      stopPropagation() {},
      target: this,
      ...event,
    };
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(payload);
    }
  }

  click(): void {
    this.dispatch("click");
  }

  focus(): void {}

  remove(): void {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }

  contains(node: TestNode | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  getBoundingClientRect(): { left: number; top: number; bottom: number; right: number; width: number; height: number } {
    return { left: 10, top: 20, bottom: 34, right: 120, width: 110, height: 14 };
  }

  querySelectorAll(selector: string): TestNode[] {
    const out: TestNode[] = [];
    const matches = (node: TestNode): boolean => {
      if (selector.startsWith(".")) return node.classList.contains(selector.slice(1));
      return node.tagName === selector.toUpperCase();
    };
    const walk = (node: TestNode): void => {
      for (const child of node.children) {
        if (matches(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): TestNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  findAll(predicate: (node: TestNode) => boolean): TestNode[] {
    const out: TestNode[] = [];
    if (predicate(this)) out.push(this);
    for (const child of this.children) out.push(...child.findAll(predicate));
    return out;
  }
}

class TestDocument {
  readonly body: TestNode;
  readonly listeners = new Map<string, Set<Listener>>();

  constructor() {
    this.body = new TestNode("body", this);
  }

  createElement(tagName: string): TestNode {
    return new TestNode(tagName, this);
  }

  createTextNode(text: string): TestNode {
    const node = new TestNode("#text", this);
    node.textContent = text;
    return node;
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(payload);
  }
}

function session(overrides: Partial<DeduplicatedSession> & Pick<DeduplicatedSession, "sessionId">): DeduplicatedSession {
  return {
    provider: "claude",
    title: "Session",
    status: "running",
    startedAtEpochMs: 1_000,
    lastActiveAtEpochMs: 2_000,
    activeMinutes: 10,
    usage: {},
    rounds: [],
    toolCalls: [],
    subsessionCount: 0,
    mergedSourceSessionIds: [overrides.sessionId],
    ...overrides,
  } as DeduplicatedSession;
}

interface WidgetProbe {
  readonly from: number;
  readonly dom: TestNode;
}

function collectWidgetDoms(
  state: EditorState,
  view: { dom: TestNode },
  predicate: (dom: TestNode) => boolean,
): WidgetProbe[] {
  const out: WidgetProbe[] = [];
  for (const facetValue of state.facet(EditorView.decorations)) {
    if (typeof facetValue === "function") continue;
    const iter = facetValue.iter();
    while (iter.value) {
      const spec = iter.value.spec as {
        widget?: { toDOM?: (view: unknown) => TestNode };
      };
      if (spec.widget?.toDOM) {
        const dom = spec.widget.toDOM(view);
        if (predicate(dom)) out.push({ from: iter.from, dom });
      }
      iter.next();
    }
  }
  return out;
}

function fieldSetStub() {
  return {
    size: 0,
    iter(): { value: { spec: unknown } | null; next(): void } {
      return { value: null, next() {} };
    },
  };
}

function createInlineState(
  markdown: string,
  deps: Parameters<typeof createInlineWidgetsExtension>[0],
): EditorState {
  const journalDocField = deps.journalDocField ?? createJournalDocField(deps.getActiveFilePath);
  return EditorState.create({
    doc: markdown,
    selection: { anchor: markdown.length },
    extensions: [
      journalDocField,
      createInlineWidgetsExtension({ ...deps, journalDocField }),
    ],
  });
}

test("ProgressStripWidget renders determinate steps, aggregates multi-session tokens, and lists subagent badges", () => {
  const md = [
    "- DELEGATED @claude Build search ^t1",
    "  - 🔗 [Claude: Build search](agent-deck://session/claude/s1)",
    "  - 🔗 [Codex: Audit](agent-deck://session/codex/s2)",
  ].join("\n");
  const sessions: DeduplicatedSession[] = [
    session({
      sessionId: "s1",
      title: "Build search",
      lastActiveAtEpochMs: 5_000,
      usage: { totalTokens: 100_000 },
      progress: { completedSteps: 2, totalSteps: 6, currentAction: "设计搜索的数据结构" },
    }),
    session({
      sessionId: "s2",
      provider: "codex",
      title: "Audit",
      lastActiveAtEpochMs: 4_000,
      usage: { totalTokens: 50_000 },
    }),
    session({
      sessionId: "sub1",
      title: "扫描索引",
      parentSessionId: "s1",
      usage: { totalTokens: 20_000 },
    }),
  ];

  const models = collectInlineDecorationsModel("2026-12-01.md", md, { activeSessions: sessions });
  const strip = models.find((model) => model.lineNumber === 0)?.progressStrip;
  assert.ok(strip);
  assert.equal(strip.kind, "steps");
  assert.equal(strip.bar, "[#####---------]");
  assert.equal(strip.percentText, "33%");
  assert.equal(strip.counterText, "2/6 步");
  assert.equal(strip.statusText, "在跑");
  assert.equal(strip.actionText, "设计搜索的数据结构");
  assert.equal(strip.tokens, 170_000);
  assert.equal(strip.aggregateTokens, 170_000);
  assert.equal(strip.cylinders, 2);
  assert.equal(strip.subagents?.length, 1);
  assert.equal(strip.subagents?.[0]?.sessionId, "sub1");
  assert.equal(formatProgressBar(33), "[#####---------]");
  assert.equal(formatProgressBar(100), "[##############]");
});

test("ProgressStripWidget renders a time-budget bar (14m / 30m) and an overrun state", () => {
  const md = "- DOING 20:14 整理用户访谈的录音 30m ^t2\n";
  const sessions: DeduplicatedSession[] = [
    session({ sessionId: "s-budget", title: "录音", status: "running", boundBlockId: "t2" }),
  ];
  const onTime = collectInlineDecorationsModel("2026-12-01.md", md, {
    activeSessions: sessions,
    nowMinutes: 20 * 60 + 28,
  }).find((model) => model.lineNumber === 0)?.progressStrip;
  assert.ok(onTime);
  assert.equal(onTime.kind, "budget");
  assert.equal(onTime.percentText, "47%");
  assert.equal(onTime.bar, "[#######-------]");
  assert.equal(onTime.counterText, "14m / 30m");
  assert.equal(onTime.overrunMinutes, undefined);

  const overrun = collectInlineDecorationsModel("2026-12-01.md", md, {
    activeSessions: sessions,
    nowMinutes: 20 * 60 + 45,
  }).find((model) => model.lineNumber === 0)?.progressStrip;
  assert.ok(overrun);
  assert.equal(overrun.percentText, "100%");
  assert.equal(overrun.bar, "[##############]");
  assert.equal(overrun.overrunMinutes, 1);
});

test("ProgressStripWidget DOM exposes bars, telemetry, subagent badges, token cylinders, indeterminate shimmer, and HITLIMIT", () => {
  const md = [
    "- DELEGATED @claude Build search ^t1",
    "  - 🔗 [Claude: Build search](agent-deck://session/claude/s1)",
    "- HITLIMIT @codex 夜间构建 ^t4",
  ].join("\n");
  const sessions: DeduplicatedSession[] = [
    session({
      sessionId: "s1",
      title: "Build search",
      usage: { totalTokens: 610_000 },
      progress: { completedSteps: 5, totalSteps: 6, currentAction: "写 search()", pendingApprovalTool: "Write src/search.ts" },
      status: "waiting-reply",
    }),
    session({ sessionId: "sub1", title: "扫描代码库", parentSessionId: "s1", usage: { totalTokens: 42_000 } }),
  ];
  const state = createInlineState(md, {
    getActiveFilePath: () => "2026-12-01.md",
    getActiveSessions: () => sessions,
    getDispatchJobs: () => [],
    onDispatchLine: () => undefined,
    onFocusSession: () => undefined,
  });
  const doc = new TestDocument();
  const view = { dom: doc.createElement("div") };

  const strips = collectWidgetDoms(state, view, (dom) => dom.className.includes("spiral-day-cm-progress-strip"));
  assert.equal(strips.length, 2);
  const waiting = strips.find((probe) => probe.dom.dataset.status === "waiting-reply")!;
  assert.equal(waiting.dom.dataset.kind, "waiting");
  assert.equal(waiting.dom.querySelector(".spiral-day-cm-progress-bar")?.textContent, "[############--]");
  assert.equal(waiting.dom.querySelector(".spiral-day-cm-progress-status")?.textContent, "等你点允许 · Write src/search.ts");
  assert.equal(waiting.dom.querySelector(".spiral-day-cm-progress-counter")?.textContent, "5/6 步");
  assert.equal(waiting.dom.querySelector(".spiral-day-cm-subagent-badge")?.dataset.subagentId, "sub1");
  assert.equal(waiting.dom.querySelectorAll(".spiral-day-cm-token-cylinder").length, 3);

  const hitlimit = strips.find((probe) => probe.dom.dataset.status === "hitlimit")!;
  assert.equal(hitlimit.dom.dataset.kind, "hitlimit");
  assert.ok(hitlimit.dom.findAll((node) => node.textContent.includes("HITLIMIT")).length > 0);
});

test("ProgressStripWidget renders indeterminate running mode and DONE tasks keep a subtle re-send handle", () => {
  const md = [
    "- DELEGATED @codex 翻译发布说明 ^t3",
    "  - 🔗 [Codex: 翻译](agent-deck://session/codex/s3)",
    "- DONE 09:00-09:30 晨读《设计中的设计》 ^t5",
  ].join("\n");
  const sessions: DeduplicatedSession[] = [session({ sessionId: "s3", provider: "codex", title: "翻译" })];
  const models = collectInlineDecorationsModel("2026-12-01.md", md, { activeSessions: sessions });
  const running = models.find((model) => model.lineNumber === 0)?.progressStrip;
  assert.ok(running);
  assert.equal(running.kind, "indeterminate");
  assert.equal(running.actionText, "翻译");
  const done = models.find((model) => model.lineNumber === 2);
  assert.equal(done?.status, "DONE");
  assert.equal(done?.showDispatchHandle, true);
  assert.equal(nextCycledTaskStatus("DONE"), "TODO");

  const state = createInlineState(md, {
    getActiveFilePath: () => "2026-12-01.md",
    getActiveSessions: () => sessions,
    getDispatchJobs: () => [],
    onDispatchLine: () => undefined,
  });
  const doc = new TestDocument();
  const view = { dom: doc.createElement("div") };
  const strips = collectWidgetDoms(state, view, (dom) => dom.className.includes("spiral-day-cm-progress-strip"));
  assert.equal(strips.length, 1);
  assert.equal(strips[0]?.dom.querySelector(".spiral-day-cm-progress-bar--indeterminate")?.textContent, "[   ###   ]");
  const handles = collectWidgetDoms(state, view, (dom) => dom.className.includes("spiral-day-cm-dispatch-handle"));
  const doneLine = state.doc.line(3);
  assert.ok(handles.some((probe) => probe.from === doneLine.to), "DONE line must carry a re-send handle");
});

test("Status badge click opens a 7-state menu and Shift+Click keeps the quick cycle", () => {
  const md = "- TODO Ship release ^t1\n";
  const journalDocField = createJournalDocField(() => "2026-12-01.md");
  let selected: { path: string; line: number; status: string } | undefined;
  let cycled: { current: string; next: string } | undefined;
  const state = EditorState.create({
    doc: md,
    selection: { anchor: md.length },
    extensions: [
      journalDocField,
      createInlineWidgetsExtension({
        journalDocField,
        getActiveFilePath: () => "2026-12-01.md",
        getActiveSessions: () => [],
        getDispatchJobs: () => [],
        onDispatchLine: () => undefined,
        onSelectStatus: (path, lineNumber, nextStatus) => {
          selected = { path, line: lineNumber, status: nextStatus };
        },
        onCycleStatus: (_path, _lineNumber, currentStatus, nextStatus) => {
          cycled = { current: currentStatus, next: nextStatus };
        },
      }),
    ],
  });
  const doc = new TestDocument();
  const view = { dom: doc.createElement("div"), state };
  const originalDocument = globalThis.document;
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  try {
    const badges = collectWidgetDoms(state, view, (dom) => dom.className.includes("spiral-day-cm-badges"));
    assert.equal(badges.length, 1);
    const badge = badges[0]!.dom.querySelector(".spiral-day-cm-status-badge")!;
    assert.equal(badge.dataset.tone, "todo");

    badge.dispatch("click");
    const menu = doc.body.querySelector(".spiral-day-cm-state-menu");
    assert.ok(menu, "Clicking the badge must open the anchored state menu");
    const items = menu.querySelectorAll(".spiral-day-cm-state-menu__item");
    assert.deepEqual(items.map((item) => item.dataset.status), [...PRIMARY_TASK_STATUSES]);
    items.find((item) => item.dataset.status === "HITLIMIT")!.dispatch("click");
    assert.deepEqual(selected, { path: "2026-12-01.md", line: 0, status: "HITLIMIT" });
    assert.equal(doc.body.querySelector(".spiral-day-cm-state-menu"), null);

    badge.dispatch("click");
    doc.dispatch("keydown", { key: "Escape", target: badge });
    assert.equal(doc.body.querySelector(".spiral-day-cm-state-menu"), null);

    badge.dispatch("click", { shiftKey: true });
    assert.deepEqual(cycled, { current: "TODO", next: "DOING" });
  } finally {
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true });
  }
});

test("Drop-target field highlights the hovered line with a merge/nest pill and clears on demand", () => {
  const state = EditorState.create({
    doc: "Line 0\nLine 1\nLine 2",
    extensions: [dropTargetLineField],
  });
  const doc = new TestDocument();
  const view = { dom: doc.createElement("div"), state };

  const updated = state.update({
    effects: setDropTargetLineEffect.of({ lineNumber: 1, altKey: false, locale: "zh-CN" }),
  }).state;
  const decorated: Array<{ class?: string; widget?: { toDOM?: (view: unknown) => TestNode } }> = [];
  for (const facetValue of updated.facet(EditorView.decorations)) {
    if (typeof facetValue !== "function") continue;
    const set = (facetValue as unknown as (view: unknown) => ReturnType<typeof fieldSetStub>)({ state: updated });
    const iter = set.iter();
    while (iter.value) {
      decorated.push(iter.value.spec as { class?: string; widget?: { toDOM?: (view: unknown) => TestNode } });
      iter.next();
    }
  }
  assert.ok(decorated.some((spec) => spec.class === "spiral-day-cm-drop-target"));
  const pillSpec = decorated.find((spec) => spec.widget?.toDOM);
  assert.ok(pillSpec?.widget?.toDOM);
  const pill = pillSpec.widget.toDOM(view);
  assert.equal(pill.className, "spiral-day-cm-drop-pill");
  assert.equal(pill.textContent, "松手合并到此任务");

  const cleared = updated.update({ effects: setDropTargetLineEffect.of(null) }).state;
  for (const facetValue of cleared.facet(EditorView.decorations)) {
    if (typeof facetValue !== "function") continue;
    assert.equal((facetValue as unknown as (view: unknown) => ReturnType<typeof fieldSetStub>)({ state: cleared }).size, 0);
  }
});

test("Task drag grip uses SPIRAL_TASK_DRAG_MIME and a floating capsule drag image", async () => {
  const md = "- TODO Ship release ^t1\n";
  const state = createInlineState(md, {
    getActiveFilePath: () => "2026-12-01.md",
    getActiveSessions: () => [],
    getDispatchJobs: () => [],
    onDispatchLine: () => undefined,
  });
  const doc = new TestDocument();
  const view = { dom: doc.createElement("div") };
  const grips = collectWidgetDoms(state, view, (dom) => dom.className.includes("spiral-day-cm-drag-grip"));
  assert.equal(grips.length, 1);
  const grip = grips[0]!.dom;
  assert.equal(grip.draggable, true);

  const payloads = new Map<string, string>();
  let dragImage: TestNode | undefined;
  grip.dispatch("dragstart", {
    dataTransfer: {
      setData: (type: string, value: string) => payloads.set(type, value),
      setDragImage: (node: TestNode) => {
        dragImage = node;
      },
    },
  });
  const payload = decodeTaskDragPayload(payloads.get(SPIRAL_TASK_DRAG_MIME) ?? "");
  assert.equal(payload?.lineNumber, 0);
  assert.equal(payload?.blockId, "t1");
  assert.equal(dragImage?.className, "spiral-day-cm-drag-ghost");
  assert.equal(dragImage?.textContent, "Ship release");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(doc.body.children.includes(dragImage!), false, "Drag ghost must be removed on the next frame");
});

test("agent-deck:// session links parse and intercept plain clicks", () => {
  assert.deepEqual(parseAgentDeckSessionHref("agent-deck://session/claude/sess-1"), {
    provider: "claude",
    sessionId: "sess-1",
  });
  assert.deepEqual(parseAgentDeckSessionHref("agent-deck://session/sess-1"), { sessionId: "sess-1" });
  assert.equal(parseAgentDeckSessionHref("https://example.com"), undefined);

  const opened: string[] = [];
  let prevented = 0;
  const anchor = {
    getAttribute: (name: string) => (name === "href" ? "agent-deck://session/claude/sess-9" : null),
  };
  const handled = interceptAgentDeckSessionLink(
    {
      target: { closest: () => anchor },
      button: 0,
      preventDefault: () => {
        prevented += 1;
      },
      stopPropagation: () => undefined,
    },
    (sessionId) => opened.push(sessionId),
  );
  assert.equal(handled, true);
  assert.equal(prevented, 1);
  assert.deepEqual(opened, ["sess-9"]);

  const modified = interceptAgentDeckSessionLink(
    {
      target: { closest: () => anchor },
      button: 0,
      metaKey: true,
      preventDefault: () => assert.fail("modified clicks must not be intercepted"),
      stopPropagation: () => undefined,
    },
    (sessionId) => opened.push(sessionId),
  );
  assert.equal(modified, false);
});

test("RecordViewStateStore defaults collapsed only when opted in, and renders - 💬 conclusions + multi-session chips", () => {
  const md = [
    "- DOING @claude 优化增量索引 ^task-idx",
    "  - 🔗 [Claude: 优化索引](agent-deck://session/claude/s1)",
    "  - 🔗 [Codex: 审计](agent-deck://session/codex/s2)",
    "  - ① **任务**：排查游标漂移；**结论**：定位 CRLF 📌 320k",
    "  - ② **任务**：补充边界测试；**结论**：覆盖截断 180k",
    "  - ③ **任务**：验证构建；**结论**：全部通过 250k",
    "  - 💬 [Claude] 已实现倒排索引 📌 42k",
    "  - 💬 最新结论：全部通过 10k",
  ].join("\n");
  const task = parseJournalDocument("2026-12-01.md", md).tasks[0]!;
  assert.equal(task.rounds.length, 3);
  assert.equal(task.conclusions?.length, 2);

  const legacy = new RecordViewStateStore();
  const optedIn = new RecordViewStateStore({ defaultMode: "table", defaultCollapsed: true });
  const legacyKey = RecordViewStateStore.keyFor("2026-12-01.md", task);
  assert.equal(legacy.getForTask(legacyKey, task).collapsed, false);
  assert.equal(optedIn.getForTask(legacyKey, task).collapsed, true);
  assert.equal(optedIn.defaultCollapsed, true);

  const doc = new TestDocument();
  const collapsedWidget = renderRecordViewWidget(doc as unknown as Document, {
    path: "2026-12-01.md",
    task,
    stateStore: optedIn,
    locale: "zh-CN",
  }) as unknown as TestNode;
  assert.equal(collapsedWidget.dataset.collapsed, "true");
  const collapsedRows = collapsedWidget.findAll((node) => node.tagName === "TR");
  assert.equal(collapsedRows.length, 1 + 2 + 2);
  assert.ok(collapsedWidget.findAll((node) => node.textContent.includes("最新结论")).length > 0);

  optedIn.toggleCollapsed(legacyKey);
  const expanded = renderRecordViewWidget(doc as unknown as Document, {
    path: "2026-12-01.md",
    task,
    stateStore: optedIn,
    locale: "zh-CN",
  }) as unknown as TestNode;
  assert.equal(expanded.findAll((node) => node.tagName === "TR").length, 1 + 3 + 2);

  const visibleConclusions = visibleConclusionsForCollapsedState(task.conclusions ?? [], true);
  assert.equal(visibleConclusions.length, 2);
  const chips = taskSessionChips(task);
  assert.equal(chips.length, 2);

  const focused: string[] = [];
  const outline = renderRecordViewWidget(doc as unknown as Document, {
    path: "2026-12-01.md",
    task,
    stateStore: new RecordViewStateStore({ defaultMode: "outline" }),
    locale: "zh-CN",
    onFocusSession: (sessionId) => focused.push(sessionId),
  }) as unknown as TestNode;
  const chipButtons = outline.findAll((node) => node.classList.contains("spiral-day-records__session-chip"));
  assert.equal(chipButtons.length, 2);
  chipButtons[0]!.dispatch("click");
  assert.deepEqual(focused, ["s1"]);
});

test("applySessionDropToMarkdown merge-default promotes TODO to DOING HH:MM, keeps 30m, binds idempotently, and removes the auto-log twin", () => {
  const md = [
    "- TODO [#A] 30m 整理用户访谈的录音 #访谈 ^t1",
    "",
    "- DOING 09:00 🤖 整理访谈 ^ad-claude-abc123",
    "  - 🔗 [Claude: 整理访谈](agent-deck://session/claude/sess-1)",
    "  - ① **任务**：转写录音；**结论**：完成 12k tok",
    "",
  ].join("\n");
  const result = applySessionDropToMarkdown(
    md,
    0,
    { sessionId: "sess-1", provider: "claude", title: "整理访谈" },
    { dropPolicy: "merge-default", startedAtHHMM: "20:14" },
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.meta?.mode, "merge-bind");
  assert.equal(result.meta?.removedDuplicateBlock, true);
  const lines = result.markdown.split("\n");
  assert.equal(lines[0], "- DOING [#A] 20:14 30m 整理用户访谈的录音 #访谈 ^t1");
  assert.equal(lines[1], "  - 🔗 [Claude: 整理访谈](agent-deck://session/claude/sess-1)");
  assert.ok(lines.some((line) => line.includes("① **任务**：转写录音")), "Rounds migrate to the merged task");
  assert.equal(result.markdown.includes("^ad-claude-abc123"), false, "Duplicate auto-log block is removed");

  const again = applySessionDropToMarkdown(result.markdown, 0, { sessionId: "sess-1", provider: "claude", title: "整理访谈" }, {
    dropPolicy: "merge-default",
    startedAtHHMM: "20:15",
  });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.changed, false, "Re-dropping the same session is idempotent");
  assert.equal(again.meta?.removedDuplicateBlock, false);

  const alt = applySessionDropToMarkdown(md, 0, { sessionId: "sess-1", provider: "claude", title: "整理访谈" }, {
    dropPolicy: "merge-default",
    altKey: true,
  });
  assert.equal(alt.ok, true);
  if (!alt.ok) return;
  assert.equal(alt.meta?.mode, "nest-child");
  assert.equal(alt.markdown.split("\n")[0], "- TODO [#A] 30m 整理用户访谈的录音 #访谈 ^t1");

  const delegated = applySessionDropToMarkdown(
    "- DELEGATED 20:10 已有派发任务 30m ^t9\n",
    0,
    { sessionId: "sess-9", provider: "claude", title: "继续" },
    { dropPolicy: "merge-default", startedAtHHMM: "21:00" },
  );
  assert.equal(delegated.ok, true);
  if (!delegated.ok) return;
  assert.equal(delegated.markdown.split("\n")[0], "- DOING 20:10 已有派发任务 30m ^t9");
});

test("applySessionDropToMarkdown merge-default never deletes an auto-log block that holds user prose", () => {
  const md = [
    "- TODO 30m 整理用户访谈",
    "",
    "- DOING 09:00 🤖 整理访谈 ^ad-claude-dup",
    "  - 🔗 [Claude: 整理访谈](agent-deck://session/claude/sess-2)",
    "  - 用户手动补充：保留这段话",
    "",
  ].join("\n");
  const result = applySessionDropToMarkdown(
    md,
    0,
    { sessionId: "sess-2", provider: "claude", title: "整理访谈" },
    { dropPolicy: "merge-default", startedAtHHMM: "21:00" },
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.meta?.removedDuplicateBlock, false);
  assert.match(result.markdown, /用户手动补充：保留这段话/);
  assert.match(result.markdown, /\^ad-claude-dup/);
});

test("Legacy drop policy keeps nest-child and Alt direct-bind semantics", () => {
  const md = ["- TODO 30m 待直接绑定", "- DOING 已有任务"].join("\n");
  const legacyNest = applySessionDropToMarkdown(md, 0, { sessionId: "s-legacy", provider: "claude", title: "T" });
  assert.equal(legacyNest.ok, true);
  if (legacyNest.ok) assert.equal(legacyNest.meta?.mode, "nest-child");
  const legacyBind = applySessionDropToMarkdown(md, 0, { sessionId: "s-legacy", provider: "claude", title: "T" }, { altKey: true });
  assert.equal(legacyBind.ok, true);
  if (legacyBind.ok) assert.equal(legacyBind.meta?.mode, "direct-bind");
});

test("DispatchModal defaults to continue on linked sessions, exposes parent context, drawers, and keyboard send", async () => {
  const doc = new TestDocument();
  const root = doc.createElement("div");
  const confirmed: DispatchModalConfirmPayload[] = [];
  let cancelled = 0;
  const handle = mountDispatchModalContent(root as unknown as HTMLElement, {
    provider: "claude",
    context: {
      sourcePath: "2026-12-01.md",
      taskLineNumber: 2,
      taskTitle: "给读书笔记 App 加全文搜索 45m",
      parentBreadcrumbs: ["知识库迭代"],
      parentContextBlocks: [
        { kind: "conclusion", label: "上一轮", content: "定位索引实现" },
        { kind: "note", label: "父任务", content: "保留 45m" },
      ],
      childBlocks: [],
      mountedSkills: [],
      injectedMemories: [],
      referencedNotes: [],
      resolvedCwd: "/Users/dev/notes",
      skippedPrivateCount: 0,
      skippedPrivatePaths: [],
    },
    initialPrompt: "给读书笔记 App 加全文搜索",
    sessions: [
      { sessionId: "sess-active", provider: "claude", title: "全文搜索", status: "running", linked: true, lastActiveAtEpochMs: 9 },
      { sessionId: "sess-old", provider: "claude", title: "旧会话", status: "completed", lastActiveAtEpochMs: 1 },
    ],
    onConfirm: (payload) => {
      confirmed.push(payload);
    },
    onCancel: () => {
      cancelled += 1;
    },
  });

  assert.equal(root.findAll((node) => node.dataset.sessionMode === "continue")[0]?.dataset.active, "true");
  assert.equal(root.findAll((node) => node.dataset.parentContextCount === "2").length, 1);
  const promptDrawer = root.findAll((node) => node.className.includes("spiral-day-dispatch-modal__prompt-drawer"))[0]!;
  assert.equal(promptDrawer.dataset.expanded, "false");
  root.findAll((node) => node.dataset.dispatchAction === "toggle-prompt")[0]!.dispatch("click");
  assert.equal(promptDrawer.dataset.expanded, "true");

  root.findAll((node) => node.dataset.modalAction === "send")[0]!.dispatch("click");
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0]!.dispatchMode, "continue");
  assert.equal(confirmed[0]!.resumeSessionId, "sess-active");
  handle.destroy();

  const redelegateRoot = doc.createElement("div");
  const redelegated: DispatchModalConfirmPayload[] = [];
  const handle2 = mountDispatchModalContent(redelegateRoot as unknown as HTMLElement, {
    provider: "claude",
    context: {
      sourcePath: "2026-12-01.md",
      taskLineNumber: 1,
      taskTitle: "Redelegate",
      parentBreadcrumbs: [],
      childBlocks: [],
      mountedSkills: [],
      injectedMemories: [],
      referencedNotes: [],
      skippedPrivateCount: 0,
      skippedPrivatePaths: [],
    },
    initialPrompt: "P",
    sessions: [{ sessionId: "sess-active", provider: "claude", title: "全文搜索", linked: true }],
    onConfirm: (payload) => {
      redelegated.push(payload);
    },
  });
  redelegateRoot.findAll((node) => node.dataset.sessionMode === "redelegate")[0]!.dispatch("click");
  redelegateRoot.dispatch("keydown", { key: "Enter", target: { tagName: "DIV" } });
  assert.equal(redelegated.length, 1);
  assert.equal(redelegated[0]!.dispatchMode, "redelegate");
  assert.equal(redelegated[0]!.resumeSessionId, undefined);
  handle2.destroy();

  const escapeRoot = doc.createElement("div");
  const handle3 = mountDispatchModalContent(escapeRoot as unknown as HTMLElement, {
    provider: "claude",
    context: {
      sourcePath: "2026-12-01.md",
      taskLineNumber: 0,
      taskTitle: "Esc",
      parentBreadcrumbs: [],
      childBlocks: [],
      mountedSkills: [],
      injectedMemories: [],
      referencedNotes: [],
      skippedPrivateCount: 0,
      skippedPrivatePaths: [],
    },
    initialPrompt: "P",
    onConfirm: () => undefined,
    onCancel: () => {
      cancelled += 1;
    },
  });
  escapeRoot.dispatch("keydown", { key: "Escape" });
  assert.equal(cancelled, 1);
  handle3.destroy();

  // Legacy surface stays intact: destination, 4 work modes, draft/privacy banners, folder chips.
  const legacyRoot = doc.createElement("div");
  const handle4 = mountDispatchModalContent(legacyRoot as unknown as HTMLElement, {
    provider: "codex",
    context: {
      sourcePath: "2026-12-01.md",
      taskLineNumber: 0,
      taskTitle: "Legacy",
      parentBreadcrumbs: [],
      childBlocks: [],
      mountedSkills: [],
      injectedMemories: [],
      referencedNotes: [],
      resolvedCwd: "/Users/dev/data/store.db",
      skippedPrivateCount: 2,
      skippedPrivatePaths: ["Secret.md"],
    },
    initialPrompt: "Hello",
    draftPath: "Draft.md",
    recentFolders: ["/Users/dev/data/store.db", "/repo/real-project"],
    onConfirm: () => undefined,
  });
  assert.equal(legacyRoot.findAll((node) => node.dataset.bannerKind === "draft").length, 1);
  assert.equal(legacyRoot.findAll((node) => node.dataset.bannerKind === "privacy").length, 1);
  assert.equal(legacyRoot.findAll((node) => node.dataset.permissionMode !== undefined).length, 4);
  assert.deepEqual(
    legacyRoot.findAll((node) => node.className === "spiral-day-dispatch-modal__chip").map((node) => node.textContent),
    ["/repo/real-project"],
  );
  assert.equal(legacyRoot.findAll((node) => node.tagName === "TEXTAREA").length, 1);
  handle4.destroy();
});

test("ArchiveModal previews the archivable count, toggles top/bottom order, and confirms or cancels", () => {
  const doc = new TestDocument();
  const root = doc.createElement("div");
  const confirmed: ArchiveModalConfirmPayload[] = [];
  let cancelled = 0;
  const handle = mountArchiveModalContent(root as unknown as HTMLElement, {
    completedCount: 3,
    initialTargetPath: "Archive/Agent Log.md",
    initialInsertOrder: "top",
    suggestions: ["Archive/Agent Log.md", "Archive/2026.md"],
    onConfirm: (payload) => {
      confirmed.push(payload);
    },
    onCancel: () => {
      cancelled += 1;
    },
  });
  assert.match(root.findAll((node) => node.dataset.archivePreview === "count")[0]?.textContent ?? "", /3/);
  assert.equal(root.findAll((node) => node.dataset.archiveOrder === "top")[0]?.dataset.active, "true");
  root.findAll((node) => node.dataset.archiveOrder === "bottom")[0]!.dispatch("click");
  root.findAll((node) => node.dataset.archiveAction === "confirm")[0]!.dispatch("click");
  assert.deepEqual(confirmed, [{ targetPath: "Archive/Agent Log.md", insertOrder: "bottom" }]);
  root.dispatch("keydown", { key: "Escape" });
  assert.equal(cancelled, 1);
  handle.destroy();

  const emptyRoot = doc.createElement("div");
  let emptyConfirmed = 0;
  const emptyHandle = mountArchiveModalContent(emptyRoot as unknown as HTMLElement, {
    completedCount: 0,
    onConfirm: () => {
      emptyConfirmed += 1;
    },
  });
  const emptyConfirm = emptyRoot.findAll((node) => node.dataset.archiveAction === "confirm")[0]!;
  assert.equal(emptyConfirm.disabled, true);
  emptyConfirm.dispatch("click");
  assert.equal(emptyConfirmed, 0);
  emptyHandle.destroy();
});

test("Wave 2A CSS ships semantic Light/Dark tokens, fixed 14ch bars, DONE/HITLIMIT styles, and reduced-motion guards", () => {
  const css = readFileSync("styles/cm6-widgets.css", "utf8");
  for (const token of [
    "--sd-status-hitlimit",
    "--sd-drop-bg",
    "--sd-drop-border",
    "--sd-progress-ok",
    "--sd-progress-overrun",
  ]) {
    assert.match(css, new RegExp(`${token}\\s*:`), `missing semantic token ${token}`);
    assert.match(css, new RegExp(`\\.theme-dark[^}]*${token}`), `missing dark value for ${token}`);
  }
  assert.match(css, /\.spiral-day-cm-progress-bar\s*\{[^}]*width:\s*14ch/);
  assert.match(css, /font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /\.spiral-day-cm-line-done/);
  assert.match(css, /data-tone="hitlimit"/);
  assert.match(css, /prefers-reduced-motion:[\s\S]*spiral-day-cm-progress-bar--indeterminate/);
});

function minimalDispatchContext(): Parameters<typeof mountDispatchModalContent>[1]["context"] {
  return {
    sourcePath: "2026-12-02.md",
    taskLineNumber: 1,
    taskTitle: "跨 Provider 继续会话",
    parentBreadcrumbs: [],
    childBlocks: [],
    mountedSkills: [],
    injectedMemories: [],
    referencedNotes: [],
    skippedPrivateCount: 0,
    skippedPrivatePaths: [],
  };
}

test("Wave 5 R-P1-1: DispatchModal never resumes a foreign-provider session", () => {
  const doc = new TestDocument();

  // Case A: only a Codex session is linked while the modal defaults to Claude.
  const rootA = doc.createElement("div");
  const confirmedA: DispatchModalConfirmPayload[] = [];
  const handleA = mountDispatchModalContent(rootA as unknown as HTMLElement, {
    provider: "claude",
    context: minimalDispatchContext(),
    initialPrompt: "continue",
    sessions: [{ sessionId: "codex-abc123", provider: "codex", title: "Codex work", linked: true }],
    initialDispatchMode: "continue",
    initialResumeSessionId: "codex-abc123",
    onConfirm: (payload) => {
      confirmedA.push(payload);
    },
  });
  assert.equal(rootA.findAll((node) => node.dataset.sessionMode === "continue")[0]?.disabled, true);
  rootA.findAll((node) => node.dataset.modalAction === "send")[0]!.dispatch("click");
  assert.equal(confirmedA.length, 1);
  assert.equal(confirmedA[0]!.provider, "claude");
  assert.equal(confirmedA[0]!.dispatchMode, "new");
  assert.equal(confirmedA[0]!.resumeSessionId, undefined);
  handleA.destroy();

  // Case B: Claude and Codex are both present; the foreign id must be replaced, not hidden.
  const rootB = doc.createElement("div");
  const confirmedB: DispatchModalConfirmPayload[] = [];
  const handleB = mountDispatchModalContent(rootB as unknown as HTMLElement, {
    provider: "claude",
    context: minimalDispatchContext(),
    initialPrompt: "continue",
    sessions: [
      { sessionId: "codex-abc123", provider: "codex", title: "Codex work", linked: true, lastActiveAtEpochMs: 9 },
      { sessionId: "claude-sess-1", provider: "claude", title: "Claude work", lastActiveAtEpochMs: 5 },
    ],
    initialDispatchMode: "continue",
    initialResumeSessionId: "codex-abc123",
    onConfirm: (payload) => {
      confirmedB.push(payload);
    },
  });
  rootB.findAll((node) => node.dataset.modalAction === "send")[0]!.dispatch("click");
  assert.equal(confirmedB.length, 1);
  assert.equal(confirmedB[0]!.provider, "claude");
  assert.equal(confirmedB[0]!.resumeSessionId, "claude-sess-1");
  assert.equal(confirmedB[0]!.resumeSessionProvider, "claude");
  handleB.destroy();

  // Switching the provider pill re-scopes the resume candidates to that provider.
  const rootC = doc.createElement("div");
  const confirmedC: DispatchModalConfirmPayload[] = [];
  const handleC = mountDispatchModalContent(rootC as unknown as HTMLElement, {
    provider: "claude",
    context: minimalDispatchContext(),
    initialPrompt: "continue",
    sessions: [
      { sessionId: "codex-abc123", provider: "codex", title: "Codex work", linked: true, lastActiveAtEpochMs: 9 },
      { sessionId: "claude-sess-1", provider: "claude", title: "Claude work", lastActiveAtEpochMs: 5 },
    ],
    initialDispatchMode: "continue",
    initialResumeSessionId: "claude-sess-1",
    onConfirm: (payload) => {
      confirmedC.push(payload);
    },
  });
  rootC.findAll((node) => node.dataset.providerPill === "codex")[0]!.dispatch("click");
  rootC.findAll((node) => node.dataset.modalAction === "send")[0]!.dispatch("click");
  assert.equal(confirmedC[0]!.provider, "codex");
  assert.equal(confirmedC[0]!.resumeSessionId, "codex-abc123");
  assert.equal(confirmedC[0]!.resumeSessionProvider, "codex");
  handleC.destroy();
});

test("Wave 5 R-P1-2: plain Enter on Cancel or a select never confirms; Cmd+Enter always sends", () => {
  const doc = new TestDocument();
  const root = doc.createElement("div");
  const confirmed: DispatchModalConfirmPayload[] = [];
  const handle = mountDispatchModalContent(root as unknown as HTMLElement, {
    provider: "claude",
    context: minimalDispatchContext(),
    initialPrompt: "Enter",
    onConfirm: (payload) => {
      confirmed.push(payload);
    },
  });
  const cancelBtn = root.findAll((node) => node.dataset.modalAction === "cancel")[0]!;
  root.dispatch("keydown", { key: "Enter", target: cancelBtn });
  assert.equal(confirmed.length, 0);
  const providerSelect = root.findAll((node) => node.dataset.dispatchField === "provider")[0]!;
  root.dispatch("keydown", { key: "Enter", target: providerSelect });
  assert.equal(confirmed.length, 0);
  const roleButton = doc.createElement("div");
  roleButton.setAttribute("role", "button");
  root.dispatch("keydown", { key: "Enter", target: roleButton });
  assert.equal(confirmed.length, 0);
  root.dispatch("keydown", { key: "Enter", target: { tagName: "DIV" } });
  assert.equal(confirmed.length, 1);
  handle.destroy();

  const cmdRoot = doc.createElement("div");
  const cmdConfirmed: DispatchModalConfirmPayload[] = [];
  const cmdHandle = mountDispatchModalContent(cmdRoot as unknown as HTMLElement, {
    provider: "claude",
    context: minimalDispatchContext(),
    initialPrompt: "Cmd+Enter",
    onConfirm: (payload) => {
      cmdConfirmed.push(payload);
    },
  });
  const cmdCancel = cmdRoot.findAll((node) => node.dataset.modalAction === "cancel")[0]!;
  cmdRoot.dispatch("keydown", { key: "Enter", target: cmdCancel, metaKey: true });
  assert.equal(cmdConfirmed.length, 1);
  cmdHandle.destroy();

  const archiveRoot = doc.createElement("div");
  const archived: ArchiveModalConfirmPayload[] = [];
  const archiveHandle = mountArchiveModalContent(archiveRoot as unknown as HTMLElement, {
    completedCount: 2,
    initialTargetPath: "Archive/Agent Log.md",
    onConfirm: (payload) => {
      archived.push(payload);
    },
  });
  const archiveCancel = archiveRoot.findAll((node) => node.dataset.archiveAction === "cancel")[0]!;
  archiveRoot.dispatch("keydown", { key: "Enter", target: archiveCancel });
  assert.equal(archived.length, 0);
  archiveRoot.dispatch("keydown", { key: "Enter", target: { tagName: "DIV" } });
  assert.equal(archived.length, 1);
  archiveHandle.destroy();
});

function collectWidgetInstances(
  state: EditorState,
  view: { dom: TestNode },
  predicate: (dom: TestNode) => boolean,
): Array<{ widget: { destroy?: (dom: unknown) => void }; dom: TestNode }> {
  const out: Array<{ widget: { destroy?: (dom: unknown) => void }; dom: TestNode }> = [];
  for (const facetValue of state.facet(EditorView.decorations)) {
    if (typeof facetValue === "function") continue;
    const iter = facetValue.iter();
    while (iter.value) {
      const spec = iter.value.spec as {
        widget?: { toDOM?: (view: unknown) => TestNode; destroy?: (dom: unknown) => void };
      };
      if (spec.widget?.toDOM) {
        const dom = spec.widget.toDOM(view);
        if (predicate(dom)) out.push({ widget: spec.widget, dom });
      }
      iter.next();
    }
  }
  return out;
}

test("Wave 5 QA-P1-2: the 7-state menu flips above the badge, clamps to the viewport, and closes on widget teardown", () => {
  const doc = new TestDocument();
  const originalInnerWidth = Object.getOwnPropertyDescriptor(globalThis, "innerWidth");
  const originalInnerHeight = Object.getOwnPropertyDescriptor(globalThis, "innerHeight");
  const setViewport = (width: number, height: number): void => {
    Object.defineProperty(globalThis, "innerWidth", { value: width, configurable: true, writable: true });
    Object.defineProperty(globalThis, "innerHeight", { value: height, configurable: true, writable: true });
  };
  try {
    const markdown = "- TODO [#A] 状态任务\n";
    const state = createInlineState(markdown, {
      getActiveFilePath: () => "2026-12-02.md",
      getActiveSessions: () => [],
      getDispatchJobs: () => [],
      onDispatchLine: () => undefined,
    });
    const view = { dom: doc.createElement("div"), state };
    const probes = collectWidgetInstances(state, view, (dom) => dom.className.includes("spiral-day-cm-badges"));
    assert.equal(probes.length, 1);
    const probe = probes[0]!;
    const badge = probe.dom.findAll((node) => node.className.includes("spiral-day-cm-status-badge"))[0]!;

    setViewport(300, 100);
    badge.dispatch("click");
    const menu = doc.body.findAll((node) => node.className.includes("spiral-day-cm-state-menu"))[0];
    assert.ok(menu, "state menu must attach to document.body");
    assert.equal(menu.style.top, "8px", "menu flips above and clamps to the top margin");
    assert.equal(doc.listeners.get("mousedown")?.size, 1);
    assert.equal(doc.listeners.get("keydown")?.size, 1);

    // Teardown closes the floating menu and removes both document listeners.
    probe.widget.destroy?.(probe.dom);
    assert.equal(doc.body.findAll((node) => node.className.includes("spiral-day-cm-state-menu")).length, 0);
    assert.equal(doc.listeners.get("mousedown")?.size ?? 0, 0);
    assert.equal(doc.listeners.get("keydown")?.size ?? 0, 0);

    // Horizontal clamp for a badge near the right edge.
    const state2 = createInlineState(markdown, {
      getActiveFilePath: () => "2026-12-02.md",
      getActiveSessions: () => [],
      getDispatchJobs: () => [],
      onDispatchLine: () => undefined,
    });
    const view2 = { dom: doc.createElement("div"), state: state2 };
    const probe2 = collectWidgetInstances(state2, view2, (dom) => dom.className.includes("spiral-day-cm-badges"))[0]!;
    const badge2 = probe2.dom.findAll((node) => node.className.includes("spiral-day-cm-status-badge"))[0]!;
    (badge2 as unknown as { getBoundingClientRect: () => Record<string, number> }).getBoundingClientRect = () => ({
      left: 950,
      top: 20,
      bottom: 34,
      right: 1100,
      width: 150,
      height: 14,
    });
    setViewport(300, 800);
    badge2.dispatch("click");
    const menu2 = doc.body.findAll((node) => node.className.includes("spiral-day-cm-state-menu"))[0]!;
    assert.equal(menu2.style.left, "112px", "menu clamps to innerWidth - menuWidth - 8");
    probe2.widget.destroy?.(probe2.dom);
  } finally {
    if (originalInnerWidth) Object.defineProperty(globalThis, "innerWidth", originalInnerWidth);
    else delete (globalThis as { innerWidth?: number }).innerWidth;
    if (originalInnerHeight) Object.defineProperty(globalThis, "innerHeight", originalInnerHeight);
    else delete (globalThis as { innerHeight?: number }).innerHeight;
  }
  const css = readFileSync("styles/cm6-widgets.css", "utf8");
  assert.match(css, /max-height:\s*min\(320px, calc\(100vh - 16px\)\)/);
  assert.match(css, /\.spiral-day-cm-state-menu\s*\{[^}]*overflow-y:\s*auto/s);
});

test("Wave 5 QA-P1-1: agent-deck session links resolve in Live Preview spans and Reading View anchors", () => {
  const lineText = "  - 🔗 [Claude: demo](agent-deck://session/claude/sess-demo-01)";
  const hrefOffset = lineText.indexOf("agent-deck://session/");
  const opened: string[] = [];
  let prevented = 0;
  const linkSpan = {
    closest: (selector: string) => (selector.includes("span.cm-underline") ? linkSpan : null),
  };
  const handled = interceptLivePreviewSessionLink(
    {
      target: linkSpan,
      button: 0,
      preventDefault: () => {
        prevented += 1;
      },
      stopPropagation: () => undefined,
    },
    {
      state: {
        doc: {
          lines: 1,
          lineAt: () => ({ number: 1, from: 0, text: lineText }),
        },
      },
      posAtCoords: () => hrefOffset + 4,
    },
    (sessionId) => opened.push(sessionId),
  );
  assert.equal(handled, true);
  assert.equal(prevented, 1);
  assert.deepEqual(opened, ["sess-demo-01"]);

  // Modified clicks stay with Obsidian's default handling.
  assert.equal(
    interceptLivePreviewSessionLink(
      {
        target: linkSpan,
        button: 0,
        metaKey: true,
        preventDefault: () => undefined,
        stopPropagation: () => undefined,
      },
      { state: { doc: { lines: 1, lineAt: () => ({ number: 1, from: 0, text: lineText }) } } },
      (sessionId) => opened.push(sessionId),
    ),
    false,
  );

  const doc = new TestDocument();
  const section = doc.createElement("div");
  attachReadingViewSessionLinkHandler(section as unknown as HTMLElement, (sessionId) => opened.push(sessionId));
  const anchor = {
    getAttribute: (name: string) => (name === "href" ? "agent-deck://session/codex/sess-read-1" : null),
    dataset: {},
  };
  section.dispatch("click", {
    target: { closest: (selector: string) => (selector.includes("a[href]") ? anchor : null) },
  });
  assert.deepEqual(opened, ["sess-demo-01", "sess-read-1"]);
});
