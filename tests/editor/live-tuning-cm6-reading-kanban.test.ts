import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  createFractalKanbanExtension,
  KanbanBoardStateStore,
} from "../../src/editor/fractal-kanban.ts";
import {
  createInlineWidgetsExtension,
  createInlineWidgetsPostProcessor,
} from "../../src/editor/inline-widgets.ts";
import { createJournalDocField } from "../../src/editor/journal-doc-field.ts";
import {
  createRecordViewsExtension,
  RecordViewStateStore,
} from "../../src/editor/record-views.ts";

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
