import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { EditorSelection, EditorState, RangeSet, StateField } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";
import {
  createFractalKanbanExtension,
  createFractalKanbanPostProcessor,
  KanbanBoardStateStore,
  reassignKanbanCardAgentInMarkdown,
  refreshFractalKanbanEffect,
} from "../../src/editor/fractal-kanban.ts";
import {
  createInlineWidgetsExtension,
  createInlineWidgetsPostProcessor,
} from "../../src/editor/inline-widgets.ts";
import { createJournalDocField } from "../../src/editor/journal-doc-field.ts";
import { sendReplyAndResume, type PendingReplyItem } from "../../src/agent-deck/dispatch/reply-router.ts";
import { MemoryHostPort } from "../../src/agent-deck/host/memory-host.ts";
import {
  createRecordViewsExtension,
  createRecordViewsPostProcessor,
  exportRoundsAsCsv,
  RecordViewStateStore,
  refreshRecordViewsEffect,
  renderRecordViewWidget,
} from "../../src/editor/record-views.ts";
import { buildAtSuggestCandidates } from "../../src/editor/at-suggest.ts";
import { ManualReplyWatcher, type DetectedManualReply } from "../../src/editor/reply-watcher.ts";
import { BlockWriteQueue, MemoryJournalTextPort } from "../../src/workspace/block-write-queue.ts";

class MiniNode {
  readonly nodeType: number;
  parentNode: MiniElement | null = null;
  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1]! : null;
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class MiniText extends MiniNode {
  textContent: string;
  constructor(text: string) {
    super(3);
    this.textContent = text;
  }
}

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly ownerDocument: MiniDocument;
  readonly childNodes: MiniNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  className = "";
  type = "";
  title = "";
  draggable = false;

  constructor(tagName: string, doc: MiniDocument) {
    super(1);
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
  }

  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement);
  }

  get classList() {
    const self = this;
    return {
      contains(cls: string): boolean {
        return self.className.split(/\s+/).includes(cls);
      },
      add(...names: string[]): void {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        self.className = [...set].join(" ");
      },
      remove(...names: string[]): void {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        self.className = [...set].join(" ");
      },
    };
  }

  get textContent(): string {
    return this.childNodes
      .map((n) => (n instanceof MiniText ? n.textContent : (n as MiniElement).textContent))
      .join("");
  }

  set textContent(value: string) {
    this.childNodes.splice(0);
    if (value.length > 0) {
      const t = new MiniText(value);
      t.parentNode = this;
      this.childNodes.push(t);
    }
  }

  append(...nodes: Array<MiniNode | string>): void {
    for (const n of nodes) {
      const child = typeof n === "string" ? new MiniText(n) : n;
      child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }

  prepend(...nodes: Array<MiniNode | string>): void {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const n = nodes[i]!;
      const child = typeof n === "string" ? new MiniText(n) : n;
      child.remove();
      child.parentNode = this;
      this.childNodes.unshift(child);
    }
  }

  insertBefore(newNode: MiniNode, refNode: MiniNode | null): MiniNode {
    newNode.remove();
    newNode.parentNode = this;
    const idx = refNode ? this.childNodes.indexOf(refNode) : -1;
    if (idx < 0) this.childNodes.push(newNode);
    else this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniElement): void => {
      for (const c of node.children) {
        if (matchesMini(c, selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesMini(el: MiniElement, selector: string): boolean {
  if (selector.startsWith(".")) return el.classList.contains(selector.slice(1));
  if (selector.includes(".")) {
    const [tag, cls] = selector.split(".");
    return (!tag || el.tagName === tag.toUpperCase()) && el.classList.contains(cls!);
  }
  return el.tagName === selector.toUpperCase();
}

class MiniDocument {
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string): MiniText {
    return new MiniText(text);
  }
}

function collectDecorations(
  state: EditorState,
): Array<{ from: number; to: number; block: boolean; isReplace: boolean }> {
  const out: Array<{ from: number; to: number; block: boolean; isReplace: boolean }> = [];
  for (const fieldOrFacet of state.facet(EditorView.decorations)) {
    const decoSet = typeof fieldOrFacet === "function" ? undefined : fieldOrFacet;
    if (!decoSet) continue;
    const iter = decoSet.iter();
    while (iter.value) {
      const spec = iter.value.spec as { block?: boolean };
      out.push({
        from: iter.from,
        to: iter.to,
        block: spec.block === true,
        isReplace: iter.to > iter.from,
      });
      iter.next();
    }
  }
  return out;
}

test("CM6 Live Preview replaces raw STATUS [#A] span when cursor is away and reveals raw markdown on cursor line", () => {
  const path = "2026-12-01.md";
  const markdown = [
    "### Today",
    "- TODO [#A] Draft release notes 25m ^t1",
    "- DONE 08:30-09:00 Morning reading",
  ].join("\n");

  const journalDocField = createJournalDocField(() => path);
  let state = EditorState.create({
    doc: markdown,
    selection: { anchor: 0 }, // Cursor on line 0 ("### Today")
    extensions: [
      journalDocField,
      createInlineWidgetsExtension({
        journalDocField,
        getActiveFilePath: () => path,
        getActiveSessions: () => [],
        getDispatchJobs: () => [],
        onDispatchLine: () => undefined,
      }),
    ],
  });

  const decosCursorAway = collectDecorations(state);
  const line2 = state.doc.line(2);
  const statusReplace = decosCursorAway.find((d) => d.isReplace && d.from >= line2.from && d.to <= line2.to);
  assert.ok(statusReplace, "Expected Decoration.replace covering raw `TODO [#A]` on non-cursor line");
  assert.equal(markdown.slice(statusReplace.from, statusReplace.to), "TODO [#A]");

  // Move cursor onto line 2 -> raw `TODO [#A]` must be revealed (no replace decoration on line 2)
  state = state.update({ selection: { anchor: line2.from + 4 } }).state;
  const decosCursorOnLine = collectDecorations(state);
  const replaceOnActiveLine = decosCursorOnLine.find((d) => d.isReplace && d.from >= line2.from && d.to <= line2.to);
  assert.equal(replaceOnActiveLine, undefined, "Active cursor line must reveal raw Markdown");
});

test("Reading View post-processor handles wikilink titles, nested lists, and Obsidian-tagified [#A] without duplication", () => {
  const doc = new MiniDocument();
  const container = doc.createElement("div");
  const ul = doc.createElement("ul");

  // 1. Parent <li> with wikilink <a> right after TOREVIEW and a nested <ul>
  const wikiLi = doc.createElement("li");
  const bullet1 = doc.createElement("span");
  bullet1.className = "list-bullet";
  const link = doc.createElement("a");
  link.className = "internal-link";
  link.textContent = "Demo App";
  const nestedUl = doc.createElement("ul");
  const nestedLi = doc.createElement("li");
  nestedLi.textContent = "Round 1";
  nestedUl.append(nestedLi);
  wikiLi.append(bullet1, doc.createTextNode("TOREVIEW "), link, doc.createTextNode(" Add search 45m"), nestedUl);

  // 2. <li> where Obsidian Reading View tagified `[#A]` into `[` + `<a class="tag">#A</a>` + `]`
  const prioLi = doc.createElement("li");
  const bullet2 = doc.createElement("span");
  bullet2.className = "list-bullet";
  const tagA = doc.createElement("a");
  tagA.className = "tag";
  tagA.textContent = "#A";
  prioLi.append(
    bullet2,
    doc.createTextNode("TODO ["),
    tagA,
    doc.createTextNode("] Draft release notes 25m"),
  );

  ul.append(wikiLi, prioLi);
  container.append(ul);

  const postProcessor = createInlineWidgetsPostProcessor();
  postProcessor(container as unknown as HTMLElement, {} as never);
  // Idempotent on second pass
  postProcessor(container as unknown as HTMLElement, {} as never);

  assert.equal(wikiLi.querySelectorAll(".spiral-day-cm-status-badge").length, 1);
  assert.equal(wikiLi.querySelector(".spiral-day-cm-status-badge")?.textContent, "👁 TOREVIEW");
  assert.equal(wikiLi.textContent.includes("TOREVIEW TOREVIEW"), false);

  assert.equal(prioLi.querySelectorAll(".spiral-day-cm-status-badge").length, 1);
  assert.equal(prioLi.querySelectorAll(".spiral-day-cm-priority-badge").length, 1);
  assert.equal(prioLi.querySelector(".spiral-day-cm-priority-badge")?.textContent, "A");
  assert.equal(prioLi.querySelector("a.tag"), null, "Tagified [#A] link must be stripped cleanly");
  assert.equal(prioLi.textContent.includes("[#A]"), false);
});

test("Fractal Kanban collapsed pill includes pending unhydrated mirror refs and RecordView uses block: true in outline mode", () => {
  const path = "2026-12-01.md";
  const markdown = [
    "- TODO Ship v2.0 ^parent-1",
    "  - DOING Align index fields @claude ^c1",
    "  - TODO Export PDF @codex ^c2",
    "  - TODO QA checklist ^c3",
    "  - ![[Spec#^mirror-1]]",
    "- TOREVIEW Add search ^parent-2",
    "  - ① Task one → Done · 120k tok",
  ].join("\n");

  const journalDocField = createJournalDocField(() => path);
  const kanbanStore = new KanbanBoardStateStore();
  const recordStore = new RecordViewStateStore();
  const state = EditorState.create({
    doc: markdown,
    extensions: [
      journalDocField,
      createFractalKanbanExtension({
        journalDocField,
        stateStore: kanbanStore,
        getActiveFilePath: () => path,
        getLocale: () => "en",
        onMoveCardStatus: () => undefined,
        onQuickAddChild: () => undefined,
        onBulkUpdateStatus: () => undefined,
      }),
      createRecordViewsExtension({
        journalDocField,
        stateStore: recordStore,
        getActiveFilePath: () => path,
        getLocale: () => "en",
        onTogglePin: () => undefined,
      }),
    ],
  });

  const doc = new MiniDocument();
  const fakeView = { dom: doc.createElement("div") };
  const origDoc = globalThis.document;
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  try {
    let foundPillText = "";
    let recordViewBlockCount = 0;
    for (const facetVal of state.facet(EditorView.decorations)) {
      const decoSet = typeof facetVal === "function" ? undefined : facetVal;
      if (!decoSet) continue;
      const iter = decoSet.iter();
      while (iter.value) {
        const spec = iter.value.spec as { block?: boolean; widget?: { toDOM?: (v: unknown) => MiniElement } };
        if (spec.widget?.toDOM) {
          const dom = spec.widget.toDOM(fakeView);
          const pillEl = dom.className.includes("spiral-day-kanban__toggle-pill")
            ? dom
            : dom.querySelector(".spiral-day-kanban__toggle-pill");
          if (pillEl) {
            foundPillText = pillEl.textContent.trim();
          }
          if (dom.className.includes("spiral-day-records") || dom.querySelector(".spiral-day-records")) {
            assert.equal(spec.block, true, "RecordView widget must render as block: true even in outline mode");
            recordViewBlockCount += 1;
          }
        }
        iter.next();
      }
    }
    assert.equal(foundPillText, "Board 4");
    assert.equal(recordViewBlockCount, 1);
  } finally {
    Object.defineProperty(globalThis, "document", { value: origDoc, configurable: true });
  }
});

test("P1-2: Reading View handles real Obsidian <div> list-bullet/collapse chrome and never deletes user text after <strong>/<a>", () => {
  const doc = new MiniDocument();
  const container = doc.createElement("div");
  const ul = doc.createElement("ul");

  // 1. Real Obsidian Reading View uses <div class="list-bullet"> and <div class="list-collapse-indicator">
  const divChromeLi = doc.createElement("li");
  const divBullet = doc.createElement("div");
  divBullet.className = "list-bullet";
  const divCollapse = doc.createElement("div");
  divCollapse.className = "list-collapse-indicator collapse-indicator";
  const link = doc.createElement("a");
  link.className = "internal-link";
  link.textContent = "Demo App";
  const nestedUl = doc.createElement("ul");
  const nestedLi = doc.createElement("li");
  nestedLi.textContent = "Nested child";
  nestedUl.append(nestedLi);
  divChromeLi.append(divBullet, divCollapse, doc.createTextNode("TOREVIEW "), link, doc.createTextNode(" Search 45m"), nestedUl);

  // 2. Leading <strong>TODO</strong> DOING something must NOT inject a badge or delete "DOING"
  const strongLi = doc.createElement("li");
  const divBullet2 = doc.createElement("div");
  divBullet2.className = "list-bullet";
  const strong = doc.createElement("strong");
  strong.textContent = "TODO";
  strongLi.append(divBullet2, strong, doc.createTextNode(" DOING something important"));

  // 3. Leading <a>TODO</a> DONE summary must NOT inject a badge or delete "DONE"
  const linkTodoLi = doc.createElement("li");
  const divBullet3 = doc.createElement("div");
  divBullet3.className = "list-bullet";
  const linkTodo = doc.createElement("a");
  linkTodo.className = "internal-link";
  linkTodo.textContent = "TODO";
  linkTodoLi.append(divBullet3, linkTodo, doc.createTextNode(" DONE summary"));

  ul.append(divChromeLi, strongLi, linkTodoLi);
  container.append(ul);

  const postProcessor = createInlineWidgetsPostProcessor();
  postProcessor(container as unknown as HTMLElement, {} as never);

  assert.equal(divChromeLi.querySelectorAll(".spiral-day-cm-status-badge").length, 1);
  assert.equal(divChromeLi.querySelector(".spiral-day-cm-status-badge")?.textContent, "👁 TOREVIEW");
  assert.equal(divChromeLi.textContent.includes("TOREVIEW TOREVIEW"), false);

  assert.equal(strongLi.querySelectorAll(".spiral-day-cm-status-badge").length, 0);
  assert.equal(strongLi.textContent, "TODO DOING something important");

  assert.equal(linkTodoLi.querySelectorAll(".spiral-day-cm-status-badge").length, 0);
  assert.equal(linkTodoLi.textContent, "TODO DONE summary");
});

test("P1-5 & P2-4: CM6 reveals raw Markdown across multi-line selection and multi-cursor ranges, and replaces lowercase [#a]", () => {
  const path = "2026-12-01.md";
  const markdown = [
    "### Today",
    "- TODO [#a] First task ^t1",
    "- DOING [#B] Second task ^t2",
    "- DONE Morning reading",
  ].join("\n");

  const journalDocField = createJournalDocField(() => path);
  let state = EditorState.create({
    doc: markdown,
    selection: { anchor: 0 },
    extensions: [
      EditorState.allowMultipleSelections.of(true),
      journalDocField,
      createInlineWidgetsExtension({
        journalDocField,
        getActiveFilePath: () => path,
        getActiveSessions: () => [],
        getDispatchJobs: () => [],
        onDispatchLine: () => undefined,
      }),
    ],
  });

  const l2 = state.doc.line(2);
  const l3 = state.doc.line(3);

  // P2-4: Lowercase [#a] is replaced cleanly when cursor is on line 1
  const initialL2 = collectDecorations(state).find((d) => d.isReplace && d.from >= l2.from && d.to <= l2.to);
  assert.ok(initialL2);
  assert.equal(markdown.slice(initialL2.from, initialL2.to), "TODO [#a]");

  // P1-5a: Multi-line selection anchored on line 2 with head on line 3 reveals BOTH lines
  state = state.update({
    selection: EditorSelection.single(l2.from + 2, l3.from + 5),
  }).state;
  const multiLineDecos = collectDecorations(state);
  assert.equal(multiLineDecos.find((d) => d.isReplace && d.from >= l2.from && d.to <= l2.to), undefined);
  assert.equal(multiLineDecos.find((d) => d.isReplace && d.from >= l3.from && d.to <= l3.to), undefined);

  // P1-5b: Multi-cursor on line 2 and line 4 reveals BOTH cursor lines while line 3 stays replaced
  const l4 = state.doc.line(4);
  state = state.update({
    selection: EditorSelection.create([EditorSelection.cursor(l2.from), EditorSelection.cursor(l4.from)]),
  }).state;
  const multiCursorDecos = collectDecorations(state);
  assert.equal(multiCursorDecos.find((d) => d.isReplace && d.from >= l2.from && d.to <= l2.to), undefined);
  assert.ok(multiCursorDecos.find((d) => d.isReplace && d.from >= l3.from && d.to <= l3.to));
  assert.equal(multiCursorDecos.find((d) => d.isReplace && d.from >= l4.from && d.to <= l4.to), undefined);
});

test("Part 3 & P2-3: In-place CM6 Fractal Kanban and zero-duplication Record Views replace child lines cleanly, merge via RangeSet.spans, and reveal on cursor overlap", () => {
  const path = "2026-12-01.md";
  const markdown = [
    "### Today",
    "- TOREVIEW Add search ^parent-rounds",
    "  - ⏱ 09:05–09:40 · 共 35m",
    "  - ① Task 1 → Done 1 · 100k tok",
    "  - ② Task 2 → Done 2 · 120k tok",
    "- TODO Ship v2.0 ^parent-kanban",
    "  - DOING Align fields @claude ^c1",
    "  - TODO Export PDF @codex ^c2",
    "  - ![[Spec#^m1]]",
  ].join("\n");

  const journalDocField = createJournalDocField(() => path);
  const kanbanStore = new KanbanBoardStateStore();
  const recordStore = new RecordViewStateStore();

  const kanbanKey = KanbanBoardStateStore.keyFor(path, { blockId: "parent-kanban", lineNumber: 5 });
  const recordKey = RecordViewStateStore.keyFor(path, { blockId: "parent-rounds", lineNumber: 1 });
  kanbanStore.setExpanded(kanbanKey, true);

  let state = EditorState.create({
    doc: markdown,
    selection: { anchor: 0 }, // Cursor on line 1 ("### Today")
    extensions: [
      journalDocField,
      createInlineWidgetsExtension({
        journalDocField,
        getActiveFilePath: () => path,
        getActiveSessions: () => [],
        getDispatchJobs: () => [],
        onDispatchLine: () => undefined,
      }),
      createFractalKanbanExtension({
        journalDocField,
        stateStore: kanbanStore,
        getActiveFilePath: () => path,
        getLocale: () => "en",
        onMoveCardStatus: () => undefined,
        onQuickAddChild: () => undefined,
        onBulkUpdateStatus: () => undefined,
      }),
      createRecordViewsExtension({
        journalDocField,
        stateStore: recordStore,
        getActiveFilePath: () => path,
        getLocale: () => "en",
        onTogglePin: () => undefined,
      }),
    ],
  });

  // 1. Expanded Kanban replaces lines 7..9 in-place (`Decoration.replace({ block: true })`)
  const childStart = state.doc.line(7).from;
  const childEnd = state.doc.line(9).to;
  const initialDecos = collectDecorations(state);
  const kanbanReplace = initialDecos.find((d) => d.block && d.isReplace && d.from === childStart && d.to === childEnd);
  assert.ok(kanbanReplace, "Expanded Fractal Kanban must replace child lines in-place");

  // 2. Real CM6 RangeSet.spans merges InlineWidgets + FractalKanban + RecordViews cleanly with zero crash
  const sets = state.facet(EditorView.decorations).filter((v): v is DecorationSet => typeof v !== "function");
  const points: Array<{ from: number; to: number; block: boolean }> = [];
  RangeSet.spans(sets, 0, state.doc.length, {
    span() {},
    point(from, to, value) {
      points.push({ from, to, block: (value.spec as { block?: boolean }).block === true });
    },
  });
  assert.ok(points.some((p) => p.from === childStart && p.to === childEnd && p.block === true));

  // 3. In Outline expanded mode, RecordView renders toolbarOnly (zero duplicate outline rows) and keeps ①/② raw lines
  const doc = new MiniDocument();
  const fakeView = { dom: doc.createElement("div") };
  let outlineToolbarOnly = false;
  let outlineItemCount = 0;
  for (const s of sets) {
    const it = s.iter();
    while (it.value) {
      const spec = it.value.spec as { widget?: { toDOM?: (v: unknown) => MiniElement } };
      if (spec.widget?.toDOM) {
        const el = spec.widget.toDOM(fakeView);
        if (el.className.includes("spiral-day-records")) {
          outlineToolbarOnly = el.dataset.toolbarOnly === "true";
          outlineItemCount = el.querySelectorAll(".spiral-day-records__outline-item").length;
        }
      }
      it.next();
    }
  }
  assert.equal(outlineToolbarOnly, true);
  assert.equal(outlineItemCount, 0, "Outline expanded mode must NOT duplicate ①/② lines inside the widget");

  // 4. Switching RecordView to Table replaces lines 4..5 (①/②) in-place while keeping line 3 (⏱) visible!
  recordStore.setMode(recordKey, "table");
  state = state.update({ effects: refreshRecordViewsEffect.of(undefined) }).state;
  const roundStart = state.doc.line(4).from;
  const roundEnd = state.doc.line(5).to;
  const tableReplace = collectDecorations(state).find((d) => d.block && d.isReplace && d.from === roundStart && d.to === roundEnd);
  assert.ok(tableReplace, "Table mode must replace raw ①/② lines in-place while preserving ⏱ line above");

  // 5. Moving cursor into Kanban child line 7 reveals raw child Markdown immediately!
  state = state.update({ selection: { anchor: childStart + 4 } }).state;
  const afterCursorKanban = collectDecorations(state).find((d) => d.block && d.isReplace && d.from === childStart && d.to === childEnd);
  assert.equal(afterCursorKanban, undefined, "Moving cursor into Kanban children must restore raw child lines");

  // 6. P2-3: Adding a second unhydrated mirror ref updates collapsed pill widget signature (`Board 3` -> `Board 4`)
  kanbanStore.setExpanded(kanbanKey, false);
  state = state.update({
    selection: { anchor: 0 },
    effects: refreshFractalKanbanEffect.of(undefined),
  }).state;
  const beforeAddState = state;
  state = state.update({
    changes: { from: state.doc.length, insert: "\n  - ![[Spec#^m2]]" },
  }).state;
  const readPillText = (st: EditorState): string => {
    for (const f of st.facet(EditorView.decorations)) {
      if (typeof f === "function") continue;
      const it = f.iter();
      while (it.value) {
        const spec = it.value.spec as { widget?: { toDOM?: (v: unknown) => MiniElement } };
        if (spec.widget?.toDOM) {
          const dom = spec.widget.toDOM(fakeView);
          const pill = dom.className.includes("spiral-day-kanban__toggle-pill")
            ? dom
            : dom.querySelector(".spiral-day-kanban__toggle-pill");
          if (pill) return pill.textContent.trim();
        }
        it.next();
      }
    }
    return "";
  };
  assert.equal(readPillText(beforeAddState), "Board 3");
  assert.equal(readPillText(state), "Board 4");
});

test("Reply Inbox record-only writeback suppresses ManualReplyWatcher send-and-resume while manual editor typing still dispatches", async () => {
  const path = "2026-12-01.md";
  const initialMd = [
    "- NEEDOK? Export PDF module @codex ^codex-export",
    "  - 🔗 [Codex: Export PDF module](agent-deck://session/codex/sess-demo-02)",
    "  - ❓ Default export format PDF or HTML? ^q-pdf",
    "- NEEDOK? Choose cache backend @claude ^claude-cache",
    "  - 🔗 [Claude: Choose cache backend](agent-deck://session/claude/sess-demo-03)",
    "  - ❓ Use SQLite or JSON index? ^q-cache",
  ].join("\n");

  const textPort = new MemoryJournalTextPort({ [path]: initialMd });
  const queue = new BlockWriteQueue();
  const host = new MemoryHostPort({ homedir: "/home/tester", platform: "darwin" });
  const spawnedCommands: string[] = [];
  host.setSpawnHandler((cmd) => {
    spawnedCommands.push(cmd);
    return { ok: true, exitCode: 0, stdout: "resumed", stderr: "", timedOut: false };
  });

  const watcherEvents: DetectedManualReply[] = [];
  const watcher = new ManualReplyWatcher({
    debounceMs: 0,
    onNewManualReply: (reply) => {
      watcherEvents.push(reply);
    },
  });
  watcher.seedDocument(path, initialMd);

  // 1. User clicks "Record Answer" (`record-only`) in Reply Inbox for ^codex-export
  const inboxItem: PendingReplyItem = {
    id: "reply-1",
    sessionId: "sess-demo-02",
    provider: "codex",
    title: "Export PDF module",
    question: "Default export format PDF or HTML?",
    quickOptions: ["PDF", "HTML"],
    sourcePath: path,
    lineNumber: 0,
    blockId: "codex-export",
    questionLineNumber: 2,
  };
  const suppressedKeys = watcher.markQuestionHandled(inboxItem);
  assert.ok(suppressedKeys.length >= 1);

  const outcome = await sendReplyAndResume(
    { host, queue, textPort },
    inboxItem,
    "PDF",
    "record-only",
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.wroteJournal, true);
  assert.equal(outcome.resumedAgent, false);
  assert.equal(spawnedCommands.length, 0, "record-only must NEVER spawn local CLI");

  // Simulate Obsidian firing `editor-change` right after programmatic vault.modify
  const afterRecordMd = (await textPort.read(path)) ?? "";
  assert.match(afterRecordMd, /✍️ 答: PDF/);
  await watcher.onDocumentChanged(path, afterRecordMd, 0);
  watcher.seedDocument(path, afterRecordMd);
  await watcher.flushPending(path);
  assert.equal(
    watcherEvents.length,
    0,
    "Programmatic Reply Inbox record-only write MUST NOT trigger ManualReplyWatcher send-and-resume",
  );

  // 2. Manual user editing directly in Markdown editor on the second question STILL triggers watcher once
  const manualTypedMd = afterRecordMd.replace(
    "  - ❓ Use SQLite or JSON index? ^q-cache",
    "  - ❓ Use SQLite or JSON index? ^q-cache\n  - ✍️ 答: SQLite",
  );
  await watcher.onDocumentChanged(path, manualTypedMd, 0);
  assert.equal(watcherEvents.length, 1);
  assert.equal(watcherEvents[0]?.parentBlockId, "claude-cache");
  assert.equal(watcherEvents[0]?.answer, "SQLite");

  // 3. Rollback helper unmarkQuestionKeys re-enables detection when a programmatic write fails
  const failedItem: PendingReplyItem = {
    id: "reply-fail",
    sessionId: "sess-demo-04",
    provider: "claude",
    title: "Another task",
    question: "Retry question?",
    quickOptions: [],
    sourcePath: path,
    lineNumber: 10,
    blockId: "blk-retry",
  };
  const rollbackKeys = watcher.markQuestionHandled(failedItem);
  assert.ok(rollbackKeys.length >= 1);
  watcher.unmarkQuestionKeys(rollbackKeys);
  const retryMd = `${manualTypedMd}\n- NEEDOK? Another task @claude ^blk-retry\n  - ❓ Retry question?\n  - ✍️ 答: Yes`;
  await watcher.onDocumentChanged(path, retryMd, 0);
  assert.equal(watcherEvents.length, 2);
  assert.equal(watcherEvents[1]?.answer, "Yes");

  watcher.dispose();
});

test("Wave 4: Source Mode suppresses all CM6 inline/kanban/record decorations; Live Preview hides ➤ on terminal/metadata lines and renders dimmed ^block-id", () => {
  const path = "2026-12-01.md";
  const markdown = [
    "- TODO [#A] Ship release ^parent-1",
    "  - DOING Subtask one @claude ^c1",
    "  - DONE Subtask done ^c2",
    "  - CANCELLED Subtask cancelled ^c3",
    "  - ① Round one → ok · 10k tok",
    "  - ❓ Any blockers?",
    "  - ⏱ 09:00-09:25",
  ].join("\n");

  const journalDocField = createJournalDocField(() => path);
  const kanbanStore = new KanbanBoardStateStore();
  const recordStore = new RecordViewStateStore();

  const makeLivePreviewField = (isLivePreview: boolean): StateField<boolean> =>
    StateField.define<boolean>({
      create: () => isLivePreview,
      update: (v) => v,
    });

  // 1. Source Mode (`livePreviewField` = false) -> ZERO decorations from all 3 CM6 extensions!
  const sourceField = makeLivePreviewField(false);
  const sourceState = EditorState.create({
    doc: markdown,
    selection: { anchor: 0 },
    extensions: [
      sourceField,
      journalDocField,
      createInlineWidgetsExtension({
        journalDocField,
        livePreviewField: sourceField,
        getActiveFilePath: () => path,
        getActiveSessions: () => [],
        getDispatchJobs: () => [],
        onDispatchLine: () => undefined,
      }),
      createFractalKanbanExtension({
        journalDocField,
        livePreviewField: sourceField,
        stateStore: kanbanStore,
        getActiveFilePath: () => path,
        getLocale: () => "en",
        onMoveCardStatus: () => undefined,
        onQuickAddChild: () => undefined,
        onBulkUpdateStatus: () => undefined,
      }),
      createRecordViewsExtension({
        journalDocField,
        livePreviewField: sourceField,
        stateStore: recordStore,
        getActiveFilePath: () => path,
        getLocale: () => "en",
        onTogglePin: () => undefined,
      }),
    ],
  });
  assert.equal(collectDecorations(sourceState).length, 0, "Source Mode must emit zero CM6 decorations");

  // 2. Live Preview (`livePreviewField` = true) -> decorations active, ➤ omitted on DONE/CANCELLED/round/question/timing lines, ^block-id dimmed
  const liveField = makeLivePreviewField(true);
  const liveState = EditorState.create({
    doc: markdown,
    selection: { anchor: markdown.length },
    extensions: [
      liveField,
      journalDocField,
      createInlineWidgetsExtension({
        journalDocField,
        livePreviewField: liveField,
        getActiveFilePath: () => path,
        getActiveSessions: () => [],
        getDispatchJobs: () => [],
        onDispatchLine: () => undefined,
        onCycleStatus: () => undefined,
      }),
    ],
  });

  const doc = new MiniDocument();
  const fakeView = { dom: doc.createElement("div") };
  const origDoc = globalThis.document;
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  try {
    const dispatchLines: number[] = [];
    let blockIdMarks = 0;
    for (const facetVal of liveState.facet(EditorView.decorations)) {
      const decoSet = typeof facetVal === "function" ? undefined : facetVal;
      if (!decoSet) continue;
      const iter = decoSet.iter();
      while (iter.value) {
        const spec = iter.value.spec as {
          class?: string;
          widget?: { toDOM?: (v: unknown) => MiniElement };
        };
        if (spec.class?.includes("spiral-day-cm-block-id")) blockIdMarks += 1;
        if (spec.widget?.toDOM) {
          const dom = spec.widget.toDOM(fakeView);
          if (dom.className.includes("spiral-day-cm-dispatch-handle")) {
            dispatchLines.push(liveState.doc.lineAt(iter.from).number);
          }
        }
        iter.next();
      }
    }
    // Lines 1-3 (TODO/DOING/DONE) carry ➤; DONE keeps a subtle re-send handle (Scene 10).
    // Lines 4..7 (CANCELLED/①/❓/⏱) must NOT get a dispatch handle.
    assert.deepEqual(dispatchLines, [1, 2, 3]);
    assert.ok(blockIdMarks >= 4, "Expected dimmed ^block-id marks on anchored lines");
  } finally {
    Object.defineProperty(globalThis, "document", { value: origDoc, configurable: true });
  }
});

test("Wave 4: By-Agent Kanban drag-drop reassignment and Reading View live MarkdownRenderChild anchoring", () => {
  const markdown = [
    "- TODO Ship v2.0 ^parent-1",
    "  - DOING Backend API @claude ^c1",
    "  - TODO Frontend polish ^c2",
    "  - ① Round one → Done · 50k tok",
  ].join("\n");

  // 1. Reassign @claude -> @codex, add @opencode to unassigned, then clear @codex
  const r1 = reassignKanbanCardAgentInMarkdown(markdown, { blockId: "c1", lineNumber: 1 }, "codex");
  assert.equal(r1.ok, true);
  assert.match(r1.ok ? r1.markdown : "", /Backend API @codex \^c1/);

  const r2 = reassignKanbanCardAgentInMarkdown(r1.ok ? r1.markdown : markdown, { blockId: "c2", lineNumber: 2 }, "opencode");
  assert.equal(r2.ok, true);
  assert.match(r2.ok ? r2.markdown : "", /Frontend polish @opencode \^c2/);

  const r3 = reassignKanbanCardAgentInMarkdown(r2.ok ? r2.markdown : markdown, { blockId: "c1", lineNumber: 1 }, undefined);
  assert.equal(r3.ok, true);
  assert.match(r3.ok ? r3.markdown : "", /Backend API \^c1/);
  assert.doesNotMatch(r3.ok ? r3.markdown : "", /@codex/);

  // 2. Reading View Kanban + Records post-processors anchor inside parent <li> and react live to store changes
  const kanbanStore = new KanbanBoardStateStore();
  const recordStore = new RecordViewStateStore();
  const childrenCreated: Array<{ load: () => void; unload: () => void }> = [];
  const createRenderChild = (_el: HTMLElement, onLoad: () => void, onUnload: () => void) => {
    const child = { load: onLoad, unload: onUnload };
    childrenCreated.push(child);
    return child as never;
  };

  const doc = new MiniDocument();
  const container = doc.createElement("div");
  const ul = doc.createElement("ul");
  const parentLi = doc.createElement("li");
  const childUl = doc.createElement("ul");
  const childLi1 = doc.createElement("li");
  childLi1.append(doc.createTextNode("DOING Backend API @claude"));
  const childLiRound = doc.createElement("li");
  childLiRound.append(doc.createTextNode("① Round one → Done · 50k tok"));
  childUl.append(childLi1, childLiRound);
  parentLi.append(doc.createTextNode("TODO Ship v2.0"), childUl);
  ul.append(parentLi);
  container.append(ul);

  const ctx = {
    sourcePath: "2026-12-01.md",
    getSectionInfo: () => ({ text: markdown, lineStart: 0, lineEnd: 3 }),
    addChild: (child: { load?: () => void }) => child.load?.(),
  } as never;

  const kanbanPP = createFractalKanbanPostProcessor(kanbanStore, () => "en", undefined, createRenderChild);
  const recordPP = createRecordViewsPostProcessor(recordStore, () => "en", createRenderChild);
  kanbanPP(container as unknown as HTMLElement, ctx);
  recordPP(container as unknown as HTMLElement, ctx);

  // Both hosts must be anchored inside parentLi (not dumped below the root list)
  assert.equal(parentLi.querySelectorAll(".spiral-day-rv-kanban-host").length, 1);
  assert.equal(parentLi.querySelectorAll(".spiral-day-rv-records-host").length, 1);
  assert.equal(childrenCreated.length, 2);

  // Expanding kanban via stateStore live-updates Reading View and hides task children while keeping round line
  kanbanStore.toggleExpanded(KanbanBoardStateStore.keyFor("2026-12-01.md", { blockId: "parent-1", lineNumber: 0 }));
  assert.ok(parentLi.querySelector(".spiral-day-kanban__board"), "Expanded Kanban board should re-render live in Reading View");
  assert.equal(childLi1.className.includes("spiral-day-rv-hidden"), true);

  // Unloading render children cleans up subscriptions without throwing
  for (const child of childrenCreated) child.unload();

  // 3. @suggest English badges have zero CJK characters
  const enCandidates = buildAtSuggestCandidates([], [], "", "en");
  assert.ok(enCandidates.length > 0);
  for (const cand of enCandidates) {
    assert.doesNotMatch(cand.badge ?? "", /[\u4e00-\u9fff]/, `Unexpected CJK in EN @suggest badge: ${cand.badge}`);
  }
});

test("Wave 5C (5A P2-5/P2-6 & 5B P1-1/P2-2/P2-3): CSV leading-space/newline neutralization, Reading View live locale refresh, omitted Actions column, ProgressStrip inner flex, and zero blocking print iframe", () => {
  // 1. 5A P2-5: Leading space and leading newline before formula prefix are neutralized in CSV export
  const csv = exportRoundsAsCsv({
    id: "t1",
    path: "2026-12-01.md",
    lineNumber: 0,
    endLineNumber: 2,
    indent: 0,
    bullet: "-" as const,
    rawFirstLine: "- DOING Formula test ^t1",
    status: "DOING",
    title: "Formula test",
    progressPercent: 0,
    isAiLinked: false,
    projectLinks: [],
    skillLinks: [],
    timingBlocks: [],
    sessionLinks: [],
    questions: [],
    answers: [],
    memoryBacklinks: [],
    mirrorRefs: [],
    children: [],
    rounds: [
      {
        roundNumber: 1,
        lineNumber: 1,
        rawLine: "  - ① test",
        taskSummary: " =SUM(A1:A2)",
        conclusion: "\n=1+1",
        pinned: false,
      },
    ],
  });
  assert.match(csv, /' =SUM\(A1:A2\)/);
  assert.match(csv, /"\n=1\+1"|'\n=1\+1/);
  assert.ok(csv.includes("'\n=1+1"), "Leading newline formula trigger must be neutralized with leading apostrophe");

  // 2. 5B P2-3: Reading View Table omits empty Actions/操作 column when no row action callbacks exist
  const doc = new MiniDocument();
  const recordStore = new RecordViewStateStore();
  const taskWithRound = {
    id: "t-rv",
    path: "2026-12-01.md",
    lineNumber: 0,
    endLineNumber: 1,
    indent: 0,
    bullet: "-" as const,
    rawFirstLine: "- TOREVIEW Search ^t-rv",
    status: "TOREVIEW" as const,
    title: "Search",
    progressPercent: 0,
    isAiLinked: false,
    projectLinks: [],
    skillLinks: [],
    timingBlocks: [],
    sessionLinks: [],
    questions: [],
    answers: [],
    memoryBacklinks: [],
    mirrorRefs: [],
    children: [],
    rounds: [
      {
        roundNumber: 1,
        lineNumber: 1,
        rawLine: "  - ① Task → Done · 50k tok",
        taskSummary: "Task",
        conclusion: "Done",
        tokens: 50_000,
        pinned: false,
      },
    ],
  };
  recordStore.setMode(RecordViewStateStore.keyFor("2026-12-01.md", taskWithRound), "table");
  const roWidget = renderRecordViewWidget(doc as unknown as Document, {
    path: "2026-12-01.md",
    task: taskWithRound,
    stateStore: recordStore,
    locale: "en",
    readOnly: true,
  }) as unknown as MiniElement;
  const roHeaders = roWidget.querySelectorAll("th").map((th) => th.textContent);
  assert.deepEqual(roHeaders, ["#", "Task", "Conclusion", "Tokens"]);

  // 3. 5A P2-6: Reading View MarkdownRenderChild hosts re-localize live when subscribeLocale fires & cleanly unsubscribe
  const markdown = [
    "- TODO Ship v2.0 ^parent-loc",
    "  - DOING Backend API @claude ^c1",
    "  - TODO Frontend polish @codex ^c2",
    "  - ① Round one → Done · 50k tok",
  ].join("\n");
  let currentLocale = "zh-CN";
  const localeListeners = new Set<() => void>();
  const subscribeLocale = (fn: () => void) => {
    localeListeners.add(fn);
    return () => localeListeners.delete(fn);
  };
  const children: Array<{ load: () => void; unload: () => void }> = [];
  const createRenderChild = (_el: HTMLElement, onLoad: () => void, onUnload: () => void) => {
    const c = { load: onLoad, unload: onUnload };
    children.push(c);
    return c as never;
  };
  const rvContainer = doc.createElement("div");
  const rvUl = doc.createElement("ul");
  const rvLi = doc.createElement("li");
  rvLi.append(doc.createTextNode("TODO Ship v2.0"));
  rvUl.append(rvLi);
  rvContainer.append(rvUl);
  const rvCtx = {
    sourcePath: "2026-12-01.md",
    getSectionInfo: () => ({ text: markdown, lineStart: 0, lineEnd: 3 }),
    addChild: (c: { load?: () => void }) => c.load?.(),
  } as never;

  const kanbanStore = new KanbanBoardStateStore();
  const rvRecordStore = new RecordViewStateStore();
  createFractalKanbanPostProcessor(kanbanStore, () => currentLocale, undefined, createRenderChild, subscribeLocale)(
    rvContainer as unknown as HTMLElement,
    rvCtx,
  );
  createRecordViewsPostProcessor(rvRecordStore, () => currentLocale, createRenderChild, undefined, subscribeLocale)(
    rvContainer as unknown as HTMLElement,
    rvCtx,
  );
  assert.match(rvLi.textContent, /看板/);
  assert.match(rvLi.textContent, /大纲/);
  currentLocale = "en";
  for (const fn of [...localeListeners]) fn();
  assert.match(rvLi.textContent, /Board/);
  assert.match(rvLi.textContent, /Outline/);
  for (const c of children) c.unload();
  assert.equal(localeListeners.size, 0, "Reading View locale listeners must unsubscribe cleanly on unload");

  // 4. 5B P2-2: ProgressStripWidget wraps children in `.spiral-day-cm-progress-strip__inner`
  const mainTsSource = readFileSync("src/main.ts", "utf8");
  assert.equal(mainTsSource.includes("contentWindow?.print"), false, "5B P1-1: Must NEVER call blocking iframe.contentWindow.print()");
  assert.equal(mainTsSource.includes("iframe.srcdoc"), false, "5B P1-1: Must NOT spawn hidden print iframe.srcdoc");

  const journalDocField = createJournalDocField(() => "2026-12-01.md");
  const stripState = EditorState.create({
    doc: "- DOING Active task ^blk-strip\n",
    selection: { anchor: 0 },
    extensions: [
      journalDocField,
      createInlineWidgetsExtension({
        journalDocField,
        getActiveFilePath: () => "2026-12-01.md",
        getActiveSessions: () => [
          {
            sessionId: "s-strip",
            provider: "claude",
            title: "Active task",
            status: "running",
            boundBlockId: "blk-strip",
            startedAtEpochMs: 1_000,
            lastActiveAtEpochMs: 2_000,
            activeMinutes: 1,
            usage: { totalTokens: 540_000 },
            rounds: [{ roundNumber: 1, userPrompt: "run", taskSummary: "18ms", conclusion: "18ms", toolCalls: [] }],
            toolCalls: [],
            mergedSourceSessionIds: ["s-strip"],
            subsessionCount: 0,
          },
        ],
        getDispatchJobs: () => [],
        onDispatchLine: () => undefined,
      }),
    ],
  });
  const fakeView = { dom: doc.createElement("div") };
  const origDoc = globalThis.document;
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  try {
    let foundInnerFlex = false;
    for (const facetVal of stripState.facet(EditorView.decorations)) {
      const decoSet = typeof facetVal === "function" ? undefined : facetVal;
      if (!decoSet) continue;
      const iter = decoSet.iter();
      while (iter.value) {
        const spec = iter.value.spec as { widget?: { toDOM?: (v: unknown) => MiniElement } };
        if (spec.widget?.toDOM) {
          const dom = spec.widget.toDOM(fakeView);
          if (dom.className.includes("spiral-day-cm-progress-strip") && dom.querySelector(".spiral-day-cm-progress-strip__inner")) {
            foundInnerFlex = true;
          }
        }
        iter.next();
      }
    }
    assert.equal(foundInnerFlex, true, "ProgressStripWidget must render .spiral-day-cm-progress-strip__inner");
  } finally {
    Object.defineProperty(globalThis, "document", { value: origDoc, configurable: true });
  }
});

test("Wave 7 R2-P2-1: concise - 💬 conclusions are hidden behind the Reading View widget", () => {
  const markdown = [
    "- DOING @claude 简略任务 ^task-concise",
    "  - 💬 @claude 结论一",
    "  - 💬 @claude 结论二",
    "  - 💬 @claude 结论三",
  ].join("\n");

  const doc = new MiniDocument();
  const container = doc.createElement("div");
  const ul = doc.createElement("ul");
  const parentLi = doc.createElement("li");
  const childUl = doc.createElement("ul");
  const conclusionLis = ["💬 @claude 结论一", "💬 @claude 结论二", "💬 @claude 结论三"].map((text) => {
    const li = doc.createElement("li");
    li.append(doc.createTextNode(text));
    return li;
  });
  childUl.append(...conclusionLis);
  parentLi.append(doc.createTextNode("DOING @claude 简略任务"), childUl);
  ul.append(parentLi);
  container.append(ul);

  const store = new RecordViewStateStore({ defaultMode: "outline", defaultCollapsed: true });
  const postProcessor = createRecordViewsPostProcessor(store, () => "zh-CN");
  const ctx = {
    sourcePath: "2026-12-02.md",
    getSectionInfo: () => ({ text: markdown, lineStart: 0, lineEnd: 3 }),
  } as never;
  postProcessor(container as unknown as HTMLElement, ctx);

  assert.equal(parentLi.querySelectorAll(".spiral-day-rv-records-host").length, 1);
  for (const li of conclusionLis) {
    assert.equal(
      li.className.includes("spiral-day-rv-hidden"),
      true,
      "every raw `- 💬` list item must be hidden so conclusions are not rendered twice",
    );
  }

  // Expanding back to Outline reveals the raw conclusion lines alongside the toolbar.
  const key = RecordViewStateStore.keyFor("2026-12-02.md", {
    blockId: "task-concise",
    lineNumber: 0,
  });
  store.toggleCollapsed(key);
  // The post-processor renders once per section; re-running it observes the new state.
  postProcessor(container as unknown as HTMLElement, ctx);
  for (const li of conclusionLis) {
    assert.equal(li.className.includes("spiral-day-rv-hidden"), false);
  }
});
