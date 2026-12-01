import assert from "node:assert/strict";
import test from "node:test";

import { EditorState } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";
import {
  computeMinimalTextDiff,
  editorPositionAtOffset,
  ObsidianJournalTextPort,
  type JournalEditorTransaction,
  type VaultFileLike,
} from "../../src/adapters/obsidian-journal-port.ts";
import {
  collectPendingReplies,
  writeAnswerInMarkdown,
} from "../../src/agent-deck/dispatch/reply-router.ts";
import {
  createFractalKanbanExtension,
  KanbanBoardStateStore,
  refreshFractalKanbanEffect,
} from "../../src/editor/fractal-kanban.ts";
import {
  createInlineWidgetsExtension,
  collectInlineDecorationsModel,
} from "../../src/editor/inline-widgets.ts";
import { createJournalDocField } from "../../src/editor/journal-doc-field.ts";
import {
  createRecordViewsExtension,
  RecordViewStateStore,
  refreshRecordViewsEffect,
  toggleRoundPinInMarkdown,
} from "../../src/editor/record-views.ts";
import {
  ManualReplyWatcher,
  type DetectedManualReply,
} from "../../src/editor/reply-watcher.ts";
import { parseJournalDocument } from "../../src/workspace/journal-parser.ts";

// ---------------------------------------------------------------------------
// Group 1 (P0-1, P1-5): Editor Writeback Safety & Widget Signatures
// ---------------------------------------------------------------------------

test("Group 1 P0-1: ObsidianJournalTextPort applies minimal editor.transaction diff (never setValue), handles CRLF/emoji, and fails closed on read-only editor", async () => {
  // Pure diff helper tests: LF, CRLF, and UTF-16 emoji surrogate pairs
  const lfBefore = "line 0\n- TODO alpha\nline 2";
  const lfAfter = "line 0\n- DOING alpha\nline 2";
  const lfDiff = computeMinimalTextDiff(lfBefore, lfAfter);
  assert.ok(lfDiff);
  assert.deepEqual(editorPositionAtOffset(lfBefore, lfDiff.fromOffset), { line: 1, ch: 2 });
  assert.deepEqual(editorPositionAtOffset(lfBefore, lfDiff.toOffset), { line: 1, ch: 6 });
  assert.equal(lfDiff.text, "DOING");

  // CRLF boundary must never split `\r\n`
  const crlfBefore = "head\r\n- TODO one\r\nfoot";
  const crlfAfter = "head\r\n- DONE one\r\nfoot";
  const crlfDiff = computeMinimalTextDiff(crlfBefore, crlfAfter);
  assert.ok(crlfDiff);
  assert.deepEqual(editorPositionAtOffset(crlfBefore, crlfDiff.fromOffset), { line: 1, ch: 2 });
  assert.deepEqual(editorPositionAtOffset(crlfBefore, crlfDiff.toOffset), { line: 1, ch: 6 });
  assert.equal(crlfDiff.text, "DONE");

  // Surrogate pair emoji safety: changing 🚀 -> 🎉 must never split high/low surrogate
  const emojiBefore = "- TODO 🚀 launch";
  const emojiAfter = "- TODO 🎉 launch";
  const emojiDiff = computeMinimalTextDiff(emojiBefore, emojiAfter);
  assert.ok(emojiDiff);
  assert.equal(emojiDiff.text, "🎉");
  assert.deepEqual(editorPositionAtOffset(emojiBefore, 7), { line: 0, ch: 7 });

  // Live ObsidianJournalTextPort uses editor.transaction, NOT setValue
  let editorBuf = lfBefore;
  let diskBuf = lfBefore;
  let setValueCalls = 0;
  const transactions: JournalEditorTransaction[] = [];

  const applyChange = (
    doc: string,
    from: { line: number; ch: number },
    to: { line: number; ch: number },
    text: string,
  ): string => {
    const lines = doc.split("\n");
    let fromOff = 0;
    for (let i = 0; i < from.line; i += 1) fromOff += lines[i]!.length + 1;
    fromOff += from.ch;
    let toOff = 0;
    for (let i = 0; i < to.line; i += 1) toOff += lines[i]!.length + 1;
    toOff += to.ch;
    return doc.slice(0, fromOff) + text + doc.slice(toOff);
  };

  const makeVault = (onWrite: (next: string) => void) => ({
    getAbstractFileByPath: (p: string): VaultFileLike | null =>
      p === "2026-12-01.md" ? { path: p, extension: "md" } : null,
    read: async () => diskBuf,
    process: async (_f: VaultFileLike, fn: (d: string) => string) => {
      const next = fn(diskBuf);
      onWrite(next);
      return next;
    },
    create: async () => undefined,
    createFolder: async () => undefined,
  });

  const isFile = (entry: unknown): entry is VaultFileLike =>
    typeof entry === "object" && entry !== null && "extension" in entry;

  const port = new ObsidianJournalTextPort({
    vault: makeVault((next) => {
      diskBuf = next;
    }),
    isFile,
    editorForPath: (p) =>
      p === "2026-12-01.md"
        ? {
            getValue: () => editorBuf,
            transaction: (tx) => {
              transactions.push(tx);
              for (const ch of tx.changes ?? []) {
                editorBuf = applyChange(editorBuf, ch.from, ch.to ?? ch.from, ch.text);
              }
            },
            setValue: () => {
              setValueCalls += 1;
            },
          }
        : undefined,
  });

  const writeRes = await port.write("2026-12-01.md", lfBefore, lfAfter);
  assert.equal(writeRes.ok, true);
  assert.equal(setValueCalls, 0, "setValue must NEVER be called when editor.transaction exists");
  assert.equal(transactions.length, 1);
  assert.equal(editorBuf, lfAfter);
  assert.equal(diskBuf, lfBefore, "Disk should not be bypassed behind open editor");

  // Open editor lacking BOTH transaction and setValue must fail closed (`source-changed`) without mutating disk!
  let diskWrites = 0;
  const failClosedPort = new ObsidianJournalTextPort({
    vault: makeVault(() => {
      diskWrites += 1;
    }),
    isFile,
    editorForPath: () => ({
      getValue: () => lfBefore,
    }),
  });
  const blocked = await failClosedPort.write("2026-12-01.md", lfBefore, lfAfter);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, "source-changed");
  assert.equal(diskWrites, 0, "Must never mutate disk behind an open unwritable editor");
});

test("Group 1 P1-5: toggleRoundPinInMarkdown preserves ^block-id & interior 📌 and honors expectedLineText", () => {
  const md = [
    "- DOING @claude Review pins ^task-1",
    "  - ① **任务**：整理 📌 清单；**结论**：已完成 ^rnd-1",
  ].join("\n");

  // Pinning must insert ` 📌` BEFORE trailing `^rnd-1`
  const pinned = toggleRoundPinInMarkdown(md, 1, "  - ① **任务**：整理 📌 清单；**结论**：已完成 ^rnd-1");
  assert.equal(pinned.ok, true);
  if (pinned.ok) {
    assert.equal(pinned.meta?.pinned, true);
    assert.match(pinned.markdown, /结论\*\*：已完成 📌 \^rnd-1$/m);
    assert.match(pinned.markdown, /整理 📌 清单/, "Interior 📌 must be preserved on pin");

    // Unpinning must strip ONLY trailing ` 📌` and preserve BOTH `^rnd-1` and interior `📌`
    const pinnedLine = pinned.markdown.split("\n")[1]!;
    const unpinned = toggleRoundPinInMarkdown(pinned.markdown, 1, pinnedLine);
    assert.equal(unpinned.ok, true);
    if (unpinned.ok) {
      assert.equal(unpinned.meta?.pinned, false);
      assert.equal(unpinned.markdown, md);
    }
  }

  // Stale expectedLineText must fail closed with source-changed
  const stale = toggleRoundPinInMarkdown(md, 1, "  - ① stale line");
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "source-changed");
});

test("Group 1 P1-5: FractalKanbanWidget & RecordViewWidget update when lineNumber or locale changes, and inline-widgets handles timestamp + [#A]", () => {
  const docA = [
    "- DOING @claude Parent ^p1",
    "  - TODO Child A ^c1",
    "  - DOING Child B ^c2",
    "  - ① **任务**：调研；**结论**：完成",
    "",
    "Cursor resting line",
  ].join("\n");
  const docShifted = `\n${docA}`;

  let locale = "zh-CN";
  const docField = createJournalDocField(() => "2026-12-01.md");
  const kanbanStore = new KanbanBoardStateStore();
  const recordStore = new RecordViewStateStore("outline");

  const kanbanExt = createFractalKanbanExtension({
    journalDocField: docField,
    stateStore: kanbanStore,
    getActiveFilePath: () => "2026-12-01.md",
    getLocale: () => locale,
    onMoveCardStatus: () => undefined,
    onQuickAddChild: () => undefined,
    onBulkUpdateStatus: () => undefined,
  });
  const recordExt = createRecordViewsExtension({
    journalDocField: docField,
    stateStore: recordStore,
    getActiveFilePath: () => "2026-12-01.md",
    getLocale: () => locale,
    onTogglePin: () => undefined,
    onExport: () => undefined,
  });

  const collectWidgets = (state: EditorState): readonly { eq(other: unknown): boolean }[] => {
    const out: { eq(other: unknown): boolean }[] = [];
    for (const set of state.facet(EditorView.decorations)) {
      if (typeof set === "function") continue;
      const iter = (set as DecorationSet).iter();
      while (iter.value) {
        const w = (iter.value.spec as { widget?: { eq(other: unknown): boolean } } | undefined)?.widget;
        if (w) out.push(w);
        iter.next();
      }
    }
    return out;
  };

  const state1 = EditorState.create({
    doc: docA,
    selection: { anchor: docA.length },
    extensions: [docField, kanbanExt, recordExt],
  });
  const widgets1 = collectWidgets(state1);
  assert.equal(widgets1.length, 2, "Expected 1 kanban widget + 1 record view widget");

  // Shifting line numbers by inserting a blank line at top must invalidate .eq() on BOTH widgets
  const stateShifted = EditorState.create({
    doc: docShifted,
    selection: { anchor: docShifted.length },
    extensions: [docField, kanbanExt, recordExt],
  });
  const widgetsShifted = collectWidgets(stateShifted);
  assert.equal(widgetsShifted.length, 2);
  assert.equal(widgets1[0]!.eq(widgetsShifted[0]), false, "Kanban widget .eq() must detect lineNumber shift");
  assert.equal(widgets1[1]!.eq(widgetsShifted[1]), false, "Record widget .eq() must detect lineNumber shift");

  // Changing locale + refresh effect must invalidate .eq() on BOTH widgets
  locale = "en";
  const stateEn = state1.update({
    effects: [refreshFractalKanbanEffect.of(), refreshRecordViewsEffect.of()],
  }).state;
  const widgetsEn = collectWidgets(stateEn);
  assert.equal(widgetsEn.length, 2);
  assert.equal(widgets1[0]!.eq(widgetsEn[0]), false, "Kanban widget .eq() must detect locale change");
  assert.equal(widgets1[1]!.eq(widgetsEn[1]), false, "Record widget .eq() must detect locale change");

  // Inline widgets extension builds cleanly with docField and handles timestamp + [#A]
  const inlineExt = createInlineWidgetsExtension({
    journalDocField: docField,
    getActiveFilePath: () => "OTHER.md",
    getActiveSessions: () => [],
    getDispatchJobs: () => [],
    onDispatchLine: () => undefined,
  });
  const tsMd = "- TODO 09:00 [#A] Standup\n- TODO 09:30-10:00 [#B] Review";
  const tsState = EditorState.create({ doc: tsMd, extensions: [docField, inlineExt] });
  const parsed = tsState.field(docField);
  const inlineModel = collectInlineDecorationsModel("2026-12-01.md", tsMd, {
    parsedDoc: parsed,
    locale: "en",
  });
  assert.equal(inlineModel.length, 2);
  assert.equal(inlineModel[0]!.priority, "A");
  assert.equal(inlineModel[1]!.priority, "B");
});

// ---------------------------------------------------------------------------
// Group 3 (P0-3, P1-2): ManualReplyWatcher & Multi-Question Reply Routing
// ---------------------------------------------------------------------------

test("Group 3 P0-3: ManualReplyWatcher resists line shifts without blockId, retries after failure, and deduplicates in-flight", async () => {
  const deliveries: DetectedManualReply[] = [];
  let shouldFail = true;
  let releaseInFlight: (() => void) | undefined;
  let blockSecond = false;

  const watcher = new ManualReplyWatcher({
    debounceMs: 0,
    onNewManualReply: async (reply) => {
      deliveries.push(reply);
      if (blockSecond) {
        await new Promise<void>((resolve) => {
          releaseInFlight = resolve;
        });
      }
      if (shouldFail) return false;
      return true;
    },
  });

  // 1. Seed document that ALREADY has an answered question on a non-blockId task -> 0 dispatches
  const initialMd = [
    "- NEEDOK? @claude Implement parser",
    "  - ❓ Use strict mode?",
    "  - ✍️ 答: Yes",
  ].join("\n");
  await watcher.onDocumentChanged("2026-12-01.md", initialMd, 0);
  assert.equal(deliveries.length, 0, "Pre-existing answered line must NOT auto-dispatch");

  // 2. Insert 3 lines ABOVE the non-blockId task -> line numbers shift, still 0 spurious dispatches!
  const shiftedMd = `line 1\nline 2\nline 3\n${initialMd}`;
  await watcher.onDocumentChanged("2026-12-01.md", shiftedMd, 0);
  assert.equal(deliveries.length, 0, "Line-number shift above non-blockId task must NOT trigger spurious reply");

  // 3. Add a NEW answered task; first attempt returns false (transient failure)
  const withNewQuestion = [
    shiftedMd,
    "- NEEDOK? @codex Fix race",
    "  - ❓ Retry strategy?",
    "  - ✍️ 答: Exponential",
  ].join("\n");
  await watcher.onDocumentChanged("2026-12-01.md", withNewQuestion, 0);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.answer, "Exponential");

  // Same failed text without edit must NOT storm in a loop
  await watcher.onDocumentChanged("2026-12-01.md", withNewQuestion, 0);
  assert.equal(deliveries.length, 1);

  // 4. User edits the answer after failure -> must RETRY cleanly, and while in-flight prevent duplicate dispatch!
  shouldFail = false;
  blockSecond = true;
  const editedRetry = withNewQuestion.replace("Exponential", "Linear backoff");
  const p1 = watcher.onDocumentChanged("2026-12-01.md", editedRetry, 0);
  const p2 = watcher.onDocumentChanged("2026-12-01.md", editedRetry, 0);
  releaseInFlight?.();
  await Promise.all([p1, p2]);
  assert.equal(deliveries.length, 2, "In-flight guard must prevent concurrent duplicate dispatch");
  assert.equal(deliveries[1]!.answer, "Linear backoff");

  watcher.dispose();
});

test("Group 3 P1-2: writeAnswerInMarkdown scopes to questionLineNumber window and collectPendingReplies emits all unanswered questions", () => {
  const md = [
    "- NEEDOK? @claude Multi-question task ^mq-1",
    "  - 🔗 [claude: Multi-question](agent-deck://session/claude/s-mq)",
    "  - ❓ First question: pick 1 or 2",
    "  - ❓ Second question: pick 1 or 2",
  ].join("\n");

  // 1. Both unanswered questions are emitted by collectPendingReplies
  const doc0 = parseJournalDocument("2026-12-01.md", md);
  const pending0 = collectPendingReplies([], doc0);
  assert.equal(pending0.length, 2);
  assert.equal(pending0[0]!.questionLineNumber, 2);
  assert.equal(pending0[1]!.questionLineNumber, 3);

  // 2. Answer Q1 with "1" -> inserts strictly under line 2 (between Q1 and Q2)
  const afterQ1 = writeAnswerInMarkdown(md, { blockId: "mq-1" }, "1", 2);
  assert.equal(afterQ1.ok, true);
  assert.equal(afterQ1.ok && afterQ1.changed, true);
  const md1 = afterQ1.ok ? afterQ1.markdown : md;
  const lines1 = md1.split("\n");
  assert.equal(lines1[2], "  - ❓ First question: pick 1 or 2");
  assert.equal(lines1[3], "    - ✍️ 答: 1");
  assert.equal(lines1[4], "  - ❓ Second question: pick 1 or 2");

  // 3. Now ONLY Q2 remains pending
  const doc1 = parseJournalDocument("2026-12-01.md", md1);
  const pending1 = collectPendingReplies([], doc1);
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0]!.questionLineNumber, 4);
  assert.match(pending1[0]!.question, /Second question/);

  // 4. Answering Q2 with the SAME answer "1" must SUCCEED (Q1's answer must NOT falsely trigger duplicate check on Q2!)
  const afterQ2 = writeAnswerInMarkdown(md1, { blockId: "mq-1" }, "1", 4);
  assert.equal(afterQ2.ok, true);
  assert.equal(afterQ2.ok && afterQ2.changed, true);
  const md2 = afterQ2.ok ? afterQ2.markdown : md1;
  const lines2 = md2.split("\n");
  assert.equal(lines2[4], "  - ❓ Second question: pick 1 or 2");
  assert.equal(lines2[5], "    - ✍️ 答: 1");

  // 5. Re-answering Q2 with "1" IS idempotent (changed: false)
  const dupQ2 = writeAnswerInMarkdown(md2, { blockId: "mq-1" }, "1", 4);
  assert.equal(dupQ2.ok, true);
  assert.equal(dupQ2.ok && dupQ2.changed, false);

  // 6. Zero pending replies remain
  const doc2 = parseJournalDocument("2026-12-01.md", md2);
  assert.equal(collectPendingReplies([], doc2).length, 0);
});
