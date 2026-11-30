import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";

import type { DispatchJobRecord } from "../../src/agent-deck/dispatch/acp-dispatcher.ts";
import type { DeduplicatedSession } from "../../src/core/dedup.ts";
import {
  createFractalKanbanExtension,
  KanbanBoardStateStore,
  refreshFractalKanbanEffect,
} from "../../src/editor/fractal-kanban.ts";
import {
  createInlineWidgetsExtension,
  refreshInlineWidgetsEffect,
} from "../../src/editor/inline-widgets.ts";
import { createJournalDocField } from "../../src/editor/journal-doc-field.ts";
import {
  createRecordViewsExtension,
  RecordViewStateStore,
  refreshRecordViewsEffect,
} from "../../src/editor/record-views.ts";
import {
  ManualReplyWatcher,
  type DetectedManualReply,
} from "../../src/editor/reply-watcher.ts";

function collectDecorations(state: EditorState): Array<{ from: number; to: number; block: boolean }> {
  const providers = state.facet(EditorView.decorations);
  const found: Array<{ from: number; to: number; block: boolean }> = [];
  for (const provider of providers) {
    if (typeof provider === "function") continue;
    const set = provider as DecorationSet;
    const iter = set.iter();
    while (iter.value) {
      const spec = (iter.value.spec ?? {}) as { block?: boolean };
      found.push({ from: iter.from, to: iter.to, block: Boolean(spec.block) });
      iter.next();
    }
  }
  return found;
}

test("P0-1 & P2-1: all CM6 block widgets live in StateField (never ViewPlugin) and share journalDocField without reparsing on cursor moves", () => {
  const path = "2026-12-01.md";
  const markdown = [
    "# 2026-12-01",
    "- DOING [#A] @claude 重构核心模块 ^blk-parent",
    "  - 🔗 [Claude: 重构核心模块](agent-deck://session/claude/sess-1)",
    "  - ① **任务**：扫描依赖；**结论**：定位 2 处循环 120k tok 📌",
    "  - ② **任务**：拆分接口；**结论**：完成初稿 80k tok",
    "  - TODO 子任务 A ^blk-a",
    "  - DONE 子任务 B ^blk-b",
    "普通笔记行",
  ].join("\n");

  const activeSession: DeduplicatedSession = {
    sessionId: "sess-1",
    provider: "claude",
    title: "重构核心模块",
    status: "running",
    startedAtEpochMs: 1_760_000_000_000,
    lastActiveAtEpochMs: 1_760_000_600_000,
    activeMinutes: 10,
    usage: { totalTokens: 200_000 },
    rounds: [{ roundNumber: 1, userPrompt: "p", taskSummary: "拆分接口", conclusion: "", toolCalls: [] }],
    toolCalls: [],
    boundBlockId: "blk-parent",
    subsessionCount: 0,
    mergedSourceSessionIds: ["sess-1"],
  };
  const jobs: DispatchJobRecord[] = [];

  const kanbanStore = new KanbanBoardStateStore();
  const recordStore = new RecordViewStateStore("outline");
  let parseCount = 0;
  const journalDocField = createJournalDocField(
    () => path,
    () => {
      parseCount += 1;
    },
  );

  // Pre-expand Kanban & switch Record View to Table (both emit `block: true` widgets!)
  const kanbanKey = KanbanBoardStateStore.keyFor(path, { blockId: "blk-parent", lineNumber: 1 });
  const recordKey = RecordViewStateStore.keyFor(path, { blockId: "blk-parent", lineNumber: 1 });
  kanbanStore.setExpanded(kanbanKey, true);
  recordStore.setMode(recordKey, "table");

  const extensions = [
    journalDocField,
    createInlineWidgetsExtension({
      journalDocField,
      getActiveFilePath: () => path,
      getActiveSessions: () => [activeSession],
      getDispatchJobs: () => jobs,
      onDispatchLine: () => undefined,
    }),
    createFractalKanbanExtension({
      journalDocField,
      stateStore: kanbanStore,
      getActiveFilePath: () => path,
      getLocale: () => "zh-CN",
      onMoveCardStatus: () => undefined,
      onQuickAddChild: () => undefined,
      onBulkUpdateStatus: () => undefined,
    }),
    createRecordViewsExtension({
      journalDocField,
      stateStore: recordStore,
      getActiveFilePath: () => path,
      getLocale: () => "zh-CN",
      onTogglePin: () => undefined,
    }),
  ];

  // Real CM6 EditorState initialization with all 3 block-decoration StateFields
  let state = EditorState.create({ doc: markdown, extensions });
  assert.equal(parseCount, 1, "journalDocField should parse exactly once on create");

  const initialDecos = collectDecorations(state);
  const blockDecos = initialDecos.filter((d) => d.block);
  assert.equal(
    blockDecos.length,
    3,
    "ProgressStrip, expanded FractalKanban, and Table RecordView must all be emitted from StateField",
  );

  // Cursor-only movement across 5 lines must NEVER trigger journal re-parsing (P2-1)
  for (let lineIdx = 1; lineIdx <= state.doc.lines; lineIdx += 1) {
    const pos = state.doc.line(lineIdx).from;
    state = state.update({ selection: { anchor: pos } }).state;
  }
  assert.equal(parseCount, 1, "Cursor-only transactions must NOT reparse Markdown");

  // Effect refresh updates StateField cleanly without reparsing Markdown
  kanbanStore.setExpanded(kanbanKey, false);
  state = state.update({ effects: refreshFractalKanbanEffect.of(undefined) }).state;
  assert.equal(parseCount, 1);
  assert.equal(collectDecorations(state).filter((d) => d.block).length, 2);

  recordStore.setMode(recordKey, "outline");
  state = state.update({ effects: refreshRecordViewsEffect.of(undefined) }).state;
  assert.equal(collectDecorations(state).filter((d) => d.block).length, 1);

  state = state.update({ effects: refreshInlineWidgetsEffect.of(undefined) }).state;
  assert.equal(parseCount, 1);

  // Document edit triggers exactly one re-parse
  state = state.update({ changes: { from: state.doc.length, insert: "\n- TODO 新增任务" } }).state;
  assert.equal(parseCount, 2, "Document edit should trigger exactly one shared re-parse");

  kanbanStore.clear();
  recordStore.clear();
});

test("P0-6: ManualReplyWatcher buffers active keystrokes on answer line, debounces after cursor leaves, deduplicates per question, and clears timers on dispose", async () => {
  const path = "2026-12-01.md";
  const baseMd = [
    "- NEEDOK? @claude 确认导出格式 ^t-reply",
    "  - 🔗 [Claude: 确认导出格式](agent-deck://session/claude/sess-r1)",
    "  - ❓ 导出 PDF 还是 HTML？",
  ].join("\n");

  const dispatched: DetectedManualReply[] = [];
  const watcher = new ManualReplyWatcher({
    debounceMs: 30,
    onNewManualReply: (reply) => {
      dispatched.push(reply);
    },
  });

  // Seed initial note without answer
  await watcher.onDocumentChanged(path, baseMd, 2);
  assert.equal(dispatched.length, 0);

  // Simulate user typing character-by-character on line 3 (`cursorLine === 3`)
  await watcher.onDocumentChanged(path, `${baseMd}\n    - ✍️ 答: P`, 3);
  await watcher.onDocumentChanged(path, `${baseMd}\n    - ✍️ 答: PD`, 3);
  await watcher.onDocumentChanged(path, `${baseMd}\n    - ✍️ 答: PDF`, 3);
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(dispatched.length, 0, "Must NEVER fire while cursor is still on answer line");
  assert.equal(watcher.pendingCount, 1);

  // User presses Enter / moves cursor to line 4 -> fires ONCE after debounce with final text "PDF"
  await watcher.onCursorMoved(path, 4);
  await new Promise((resolve) => setTimeout(resolve, 70));

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]!.answer, "PDF");

  // Editing the already-dispatched answer line later must NOT re-dispatch the same question
  await watcher.onDocumentChanged(path, `${baseMd}\n    - ✍️ 答: PDF（带目录）`, 3);
  await watcher.onCursorMoved(path, 4);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(dispatched.length, 1, "Same question slot must not trigger duplicate resumes");

  // Pending timer is cleanly cancelled on dispose
  const watcher2 = new ManualReplyWatcher({
    debounceMs: 80,
    onNewManualReply: (reply) => {
      dispatched.push(reply);
    },
  });
  await watcher2.onDocumentChanged(path, baseMd, 0);
  await watcher2.onDocumentChanged(path, `${baseMd}\n    - ✍️ 答: HTML`, 4);
  watcher2.dispose();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(dispatched.length, 1, "Disposed watcher must never emit pending debounced callbacks");
  watcher.dispose();
});
