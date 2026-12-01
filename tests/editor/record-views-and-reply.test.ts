import assert from "node:assert/strict";
import test from "node:test";

import {
  exportRoundsByFormat,
  RecordViewStateStore,
  renderRecordViewWidget,
  toggleRoundPin,
  visibleRoundsForCollapsedState,
  type RecordExportFormat,
} from "../../src/editor/record-views.ts";
import {
  detectManualRepliesInMarkdown,
  ManualReplyWatcher,
  type DetectedManualReply,
} from "../../src/editor/reply-watcher.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
} from "../../src/workspace/block-write-queue.ts";
import { parseJournalDocument } from "../../src/workspace/journal-parser.ts";

class FakeDomNode {
  readonly tagName: string;
  readonly children: FakeDomNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly ownerDocument: FakeDocument;
  className = "";
  textContent = "";
  type = "";
  title = "";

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

test("4-View Record Display switches outline/table/cards/timeline and collapses with ZERO Markdown mutation, keeping latest + pinned", async () => {
  const md = [
    "- DOING @claude 优化增量索引 ^task-idx",
    "  - ① **任务**：排查游标漂移；**结论**：定位 CRLF 字节偏移 📌 320k",
    "  - ② **任务**：补充边界测试；**结论**：覆盖截断恢复 180k",
    "  - ③ **任务**：验证构建；**结论**：全部通过 250k",
  ].join("\n");

  const port = new MemoryJournalTextPort({ "2026-12-01.md": md });
  const queue = new BlockWriteQueue();
  const doc = parseJournalDocument("2026-12-01.md", md);
  const task = doc.tasks[0]!;
  assert.equal(task.rounds.length, 3);

  // Collapsed state retains pinned #1 and latest #3 (hiding unpinned #2)
  const collapsedRounds = visibleRoundsForCollapsedState(task.rounds, true);
  assert.deepEqual(
    collapsedRounds.map((r) => r.roundNumber),
    [1, 3],
  );

  const store = new RecordViewStateStore("outline");
  const key = RecordViewStateStore.keyFor("2026-12-01.md", task);
  const fakeDoc = new FakeDocument();

  for (const mode of ["outline", "table", "cards", "timeline"] as const) {
    store.setMode(key, mode);
    const widget = renderRecordViewWidget(fakeDoc as unknown as Document, {
      path: "2026-12-01.md",
      task,
      stateStore: store,
      locale: "zh-CN",
    }) as unknown as FakeDomNode;
    assert.equal(widget.dataset.viewMode, mode);
    if (mode === "table") {
      assert.equal(widget.findAll((n) => n.tagName === "table").length, 1);
      assert.equal(widget.findAll((n) => n.tagName === "tr").length, 4); // 1 header + 3 rows
    } else if (mode === "cards") {
      assert.equal(widget.findAll((n) => n.className === "spiral-day-records__card").length, 3);
    } else if (mode === "timeline") {
      assert.equal(widget.findAll((n) => n.className === "spiral-day-records__timeline-item").length, 3);
    } else {
      assert.equal(widget.findAll((n) => n.className === "spiral-day-records__outline-item").length, 3);
    }
  }

  // Collapse toggle via UI button still performs ZERO Markdown writes
  store.toggleCollapsed(key);
  const collapsedTable = renderRecordViewWidget(fakeDoc as unknown as Document, {
    path: "2026-12-01.md",
    task,
    stateStore: store,
  }) as unknown as FakeDomNode;
  assert.equal(collapsedTable.dataset.collapsed, "true");
  assert.equal(port.writeCount, 0);
  assert.equal(port.snapshot("2026-12-01.md"), md);

  // Explicit Pin toggle mutates ONLY target round line atomically via BlockWriteQueue
  const pinRes = await toggleRoundPin(queue, port, "2026-12-01.md", 2);
  assert.equal(pinRes.ok, true);
  assert.equal(pinRes.ok && pinRes.meta?.pinned, true);
  assert.match(port.snapshot("2026-12-01.md")!.split("\n")[2]!, /📌$/);

  const unpinRes = await toggleRoundPin(queue, port, "2026-12-01.md", 2);
  assert.equal(unpinRes.ok, true);
  assert.equal(unpinRes.ok && unpinRes.meta?.pinned, false);
  assert.doesNotMatch(port.snapshot("2026-12-01.md")!.split("\n")[2]!, /📌/);

  // All 5 export formats generate valid structured output
  const formats: readonly RecordExportFormat[] = ["markdown", "html", "json", "csv", "pdf-print-html"];
  for (const fmt of formats) {
    const exported = exportRoundsByFormat(task, fmt);
    assert.ok(exported.length > 30, `expected non-empty export for ${fmt}`);
    if (fmt === "json") {
      const parsed = JSON.parse(exported) as { rounds: unknown[] };
      assert.equal(parsed.rounds.length, 3);
    } else if (fmt === "csv") {
      assert.match(exported, /^round,provider,task,conclusion,tokens,pinned/m);
    } else if (fmt === "pdf-print-html") {
      assert.match(exported, /@media print/);
    }
  }
});

test("ManualReplyWatcher ignores pre-existing historical answers and emits only newly typed manual replies once", async () => {
  const initialMd = [
    "- DOING @claude 确认方案 ^t-1",
    "  - 🔗 [Claude: 确认方案](agent-deck://session/claude/sess-42)",
    "  - ❓ 第一问：要兼容旧格式吗？",
    "    - ✍️ 答: 保持兼容",
    "  - ❓ 第二问：导出 PDF 还是 HTML？",
  ].join("\n");

  assert.equal(detectManualRepliesInMarkdown("2026-12-01.md", initialMd).length, 1);

  const received: DetectedManualReply[] = [];
  const watcher = new ManualReplyWatcher({
    onNewManualReply: (reply) => {
      received.push(reply);
    },
  });

  // First observation seeds historical replies without emitting
  const seeded = await watcher.onDocumentChanged("2026-12-01.md", initialMd);
  assert.equal(seeded.length, 0);
  assert.equal(received.length, 0);

  // User types a new manual reply beneath question #2 inside the Daily Note
  const updatedMd = `${initialMd}\n    - ✍️ 答: 导出 PDF\n`;
  const fresh = await watcher.onDocumentChanged("2026-12-01.md", updatedMd);
  assert.equal(fresh.length, 1);
  assert.equal(received.length, 1);
  assert.equal(received[0]!.answer, "导出 PDF");
  assert.equal(received[0]!.sessionId, "sess-42");

  // Repeat edit elsewhere does not re-emit the same answer
  const repeat = await watcher.onDocumentChanged("2026-12-01.md", `${updatedMd}\n- TODO 其他事\n`);
  assert.equal(repeat.length, 0);
  assert.equal(received.length, 1);
  watcher.dispose();
});

test("Wave 5 R-P2-9: conclusion-only concise histories collapse to the latest 💬", () => {
  const md = [
    "- DOING @claude 简略任务 ^task-concise",
    "  - 💬 @claude 结论一",
    "  - 💬 @claude 结论二",
    "  - 💬 @claude 结论三",
  ].join("\n");
  const doc = parseJournalDocument("2026-12-02.md", md);
  const task = doc.tasks[0]!;
  assert.equal(task.rounds.length, 0);
  assert.equal(task.conclusions?.length, 3);

  const store = new RecordViewStateStore({ defaultMode: "outline", defaultCollapsed: true });
  const state = store.getForTask(RecordViewStateStore.keyFor("2026-12-02.md", task), task);
  assert.equal(state.collapsed, true, "a 3-item conclusion-only history must default to collapsed");
  assert.equal(
    task.conclusions!.filter((conclusion, index) => conclusion.pinned || index === 2).length,
    1,
    "collapsed view keeps the latest conclusion",
  );

  const dom = new FakeDocument();
  const widget = renderRecordViewWidget(dom as unknown as Document, {
    path: "2026-12-02.md",
    task,
    stateStore: store,
    locale: "zh-CN",
  }) as unknown as FakeDomNode;
  assert.equal(widget.dataset.collapsed, "true");
  const collapse = widget.findAll((node) => node.className.includes("spiral-day-records__collapse-btn"))[0];
  assert.match(collapse?.textContent ?? "", /3/);
});
