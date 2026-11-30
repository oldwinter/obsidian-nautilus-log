import assert from "node:assert/strict";
import test from "node:test";

import {
  appendKanbanChild,
  extractKanbanParentNodes,
  KanbanBoardStateStore,
  renderFractalKanbanBoard,
  type KanbanCardModel,
} from "../../src/editor/fractal-kanban.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../src/workspace/block-write-queue.ts";
import { parseJournalDocument } from "../../src/workspace/journal-parser.ts";
import {
  resolveMirrorCards,
  syncMirrorCardStatus,
} from "../../src/workspace/mirror-sync.ts";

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
  value = "";
  placeholder = "";
  title = "";
  draggable = false;

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName;
    this.ownerDocument = doc;
  }

  append(...nodes: FakeDomNode[]): void {
    this.children.push(...nodes);
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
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

test("Fractal Kanban extracts nested parents, switches open/group/zoom with ZERO Markdown mutations, and renders Mirror Cards", async () => {
  const dailyMd = [
    "- DOING [#A] [[Spiral Day]] Wave 3 交付 ^root-w3",
    "  - TODO [B1] @codex 实现分发器 ^sub-1",
    "  - DOING [B2] @claude 看板组件 ^sub-2",
    "    - TODO 卡片拖拽 ^leaf-1",
    "    - DONE 进度条 ^leaf-2",
    "  - ![[Backlog#^mirror-99]]",
  ].join("\n");
  const backlogMd = [
    "# Backlog",
    "- TOREVIEW [#B] @antigravity 跨笔记镜像卡 ^mirror-99",
    "  - ① **任务**：实现同步；**结论**：支持双向回写",
  ].join("\n");

  const port = new MemoryJournalTextPort({
    "2026-12-01.md": dailyMd,
    "Backlog.md": backlogMd,
  });
  const doc = parseJournalDocument("2026-12-01.md", dailyMd);
  const parents = extractKanbanParentNodes(doc);
  // Fractal nesting: both root-w3 (3 children + mirror) and sub-2 (2 leaves) qualify!
  assert.equal(parents.length, 2);
  assert.equal(parents[0]!.blockId, "root-w3");
  assert.equal(parents[1]!.blockId, "sub-2");

  const mirrors = await resolveMirrorCards(port, parents[0]!.mirrorRefs);
  assert.equal(mirrors.length, 1);
  assert.equal(mirrors[0]!.available, true);
  assert.equal(mirrors[0]!.status, "TOREVIEW");

  const store = new KanbanBoardStateStore();
  const fakeDoc = new FakeDocument();
  const key = KanbanBoardStateStore.keyFor("2026-12-01.md", parents[0]!);

  // Collapsed pill first
  const collapsedEl = renderFractalKanbanBoard(fakeDoc as unknown as Document, {
    path: "2026-12-01.md",
    parentNode: parents[0]!,
    resolvedMirrors: mirrors,
    stateStore: store,
    locale: "zh-CN",
  }) as unknown as FakeDomNode;
  const toggleBtn = collapsedEl.findAll((n) => n.dataset.kanbanAction === "toggle")[0]!;
  assert.equal(toggleBtn.textContent, "看板 3");
  assert.equal(collapsedEl.findAll((n) => n.className === "spiral-day-kanban__board").length, 0);

  // Toggle open -> group by agent -> change zoom: ZERO Markdown writes!
  toggleBtn.dispatch("click");
  assert.equal(store.get(key).expanded, true);

  const expandedEl = renderFractalKanbanBoard(fakeDoc as unknown as Document, {
    path: "2026-12-01.md",
    parentNode: parents[0]!,
    resolvedMirrors: mirrors,
    stateStore: store,
    locale: "zh-CN",
  }) as unknown as FakeDomNode;
  const columns = expandedEl.findAll((n) => n.className === "spiral-day-kanban__column");
  assert.equal(columns.length, 4);
  assert.equal(
    expandedEl.findAll((n) => n.className === "spiral-day-kanban__mirror-badge").length,
    1,
  );
  assert.equal(
    expandedEl.findAll((n) => n.className === "spiral-day-kanban__batch-badge").length,
    2,
  );

  // Switch group-by to agent & zoom to compact -> still zero writes!
  expandedEl.findAll((n) => n.dataset.kanbanAction === "group-toggle")[0]!.dispatch("click");
  expandedEl.findAll((n) => n.dataset.kanbanZoom === "compact")[0]!.dispatch("click");
  assert.equal(store.get(key).groupBy, "agent");
  assert.equal(store.get(key).zoom, "compact");
  assert.equal(port.writeCount, 0);
  assert.equal(port.snapshot("2026-12-01.md"), dailyMd);
  assert.equal(port.snapshot("Backlog.md"), backlogMd);
});

test("Dragging a Mirror Card to DONE syncs status bidirectionally to source note, and Quick-Add inserts child via BlockWriteQueue", async () => {
  const dailyMd = [
    "- DOING [[Project]] 主任务 ^p-1",
    "  - TODO 子任务 1 ^c-1",
    "  - ![[ProjectNote#^m-1]]",
  ].join("\n");
  const projectMd = "- TODO 原始镜像任务 ^m-1\n";

  const port = new MemoryJournalTextPort({
    "2026-12-01.md": dailyMd,
    "ProjectNote.md": projectMd,
  });
  const queue = new BlockWriteQueue();
  const doc = parseJournalDocument("2026-12-01.md", dailyMd);
  const parentNode = extractKanbanParentNodes(doc)[0]!;
  const mirrors = await resolveMirrorCards(port, parentNode.mirrorRefs);
  const store = new KanbanBoardStateStore();
  store.setExpanded(KanbanBoardStateStore.keyFor("2026-12-01.md", parentNode), true);

  const moved: Array<{ card: KanbanCardModel; status: string }> = [];
  const fakeDoc = new FakeDocument();
  const board = renderFractalKanbanBoard(fakeDoc as unknown as Document, {
    path: "2026-12-01.md",
    parentNode,
    resolvedMirrors: mirrors,
    stateStore: store,
    onMoveCardStatus: async (card, nextStatus) => {
      moved.push({ card, status: nextStatus });
      if (card.isMirror && card.mirrorCard) {
        await syncMirrorCardStatus(queue, port, card.mirrorCard, nextStatus);
      }
    },
    onQuickAddChild: async (parent, title, provider) => {
      await appendKanbanChild(
        queue,
        port,
        parent.path,
        { blockId: parent.blockId ?? "", lineNumber: parent.lineNumber },
        title,
        provider,
      );
    },
  }) as unknown as FakeDomNode;

  // Simulate dragging mirror card into DONE column
  const mirrorCardEl = board.findAll((n) => n.dataset.mirror === "true")[0]!;
  const doneCol = board.findAll((n) => n.dataset.lane === "DONE")[0]!;
  doneCol.dispatch("drop", {
    dataTransfer: { getData: () => mirrorCardEl.dataset.cardId! },
  });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(moved.length, 1);
  assert.equal(moved[0]!.status, "DONE");
  // Bidirectional write updated ProjectNote.md while Daily Note mirror embed remained intact!
  assert.match(port.snapshot("ProjectNote.md")!, /^- DONE 原始镜像任务 \^m-1/m);
  assert.match(port.snapshot("2026-12-01.md")!, /!\[\[ProjectNote#\^m-1\]\]/);

  // Simulate Quick-Add child card
  const quickIn = board.findAll((n) => n.className === "spiral-day-kanban__quick-input")[0]!;
  const quickSel = board.findAll((n) => n.className === "spiral-day-kanban__quick-select")[0]!;
  const quickBtn = board.findAll((n) => n.dataset.kanbanAction === "quick-add")[0]!;
  quickIn.value = "补充端到端验证";
  quickSel.value = "codex";
  quickBtn.dispatch("click");
  await new Promise((r) => setTimeout(r, 10));

  assert.match(port.snapshot("2026-12-01.md")!, /^  - TODO @codex 补充端到端验证$/m);
});
