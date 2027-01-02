import assert from "node:assert/strict";
import test from "node:test";

import {
  parseV2DurationMinutes,
  parseV2ListLine,
} from "../../../src/core/grammar-v2.ts";
import {
  archiveCompletedAiTasks,
  organizeJournalLayout,
} from "../../../src/core/journal-organizer.ts";
import { normalizeFuzzyPriorityLine } from "../../../src/core/task-state.ts";
import { matchFenceOpen } from "../../../src/core/text-lines.ts";
import {
  exportRoundsAsCsv,
  exportRoundsAsMarkdown,
} from "../../../src/editor/record-views.ts";
import {
  BlockWriteQueue,
  MemoryJournalTextPort,
  normalizeQueuePath,
} from "../../../src/workspace/block-write-queue.ts";
import { parseJournalDocument } from "../../../src/workspace/journal-parser.ts";
import {
  applyArchiveCompletedAiTasks,
  normalizeFuzzyPriorityInMarkdown,
} from "../../../src/workspace/journal-writer.ts";
import {
  applyMemoryReviewDecision,
  DEFAULT_MEMORY_BASE_FILENAME,
  ensureMemoryBaseFile,
  mergeMemoryNoteMarkdown,
  parseMemoryNoteMarkdown,
  renderMemoryNoteMarkdown,
  saveMemoryNote,
} from "../../../src/workspace/memory-store.ts";

// ---------------------------------------------------------------------------
// Group 5 (P1-3, P1-4, P1-14, P1-16, P2-7, 1B B11): Parser, Organizer, Archive & Export
// ---------------------------------------------------------------------------

test("Group 5 P1-3: normalizeFuzzyPriority rejects bare lowercase a/b/c, skips frontmatter & code fences, and honors expectedLineText", () => {
  // Bare lowercase a/b/c MUST NEVER be corrupted
  assert.equal(normalizeFuzzyPriorityLine("- TODO a bug in auth").line, "- TODO a bug in auth");
  assert.equal(normalizeFuzzyPriorityLine("- TODO b branch merge").line, "- TODO b branch merge");
  assert.equal(normalizeFuzzyPriorityLine("- TODO c compiler flag").line, "- TODO c compiler flag");

  // Explicit fuzzy forms STILL normalize cleanly
  assert.equal(normalizeFuzzyPriorityLine("- TODO A urgent fix").line, "- TODO [#A] urgent fix");
  assert.equal(normalizeFuzzyPriorityLine("- TODO [b] medium task").line, "- TODO [#B] medium task");
  assert.equal(normalizeFuzzyPriorityLine("- TODO #c low task").line, "- TODO [#C] low task");
  assert.equal(normalizeFuzzyPriorityLine("- TODO P0 blocker").line, "- TODO [#A] blocker");
  assert.equal(normalizeFuzzyPriorityLine("- todoa fused").line, "- TODO [#A] fused");

  // Markdown transform skips YAML frontmatter & fenced code blocks
  const md = [
    "---",
    "- TODO A in frontmatter",
    "---",
    "```markdown",
    "- TODO A in fence",
    "```",
    "- TODO A real task",
  ].join("\n");

  const fmRes = normalizeFuzzyPriorityInMarkdown(md, 1);
  assert.equal(fmRes.ok && fmRes.changed, false, "Frontmatter line must never be normalized");

  const fenceRes = normalizeFuzzyPriorityInMarkdown(md, 4);
  assert.equal(fenceRes.ok && fenceRes.changed, false, "Code fence line must never be normalized");

  const realRes = normalizeFuzzyPriorityInMarkdown(md, 6, {
    expectedLineText: "- TODO A real task",
  });
  assert.equal(realRes.ok && realRes.changed, true);
  if (realRes.ok) assert.match(realRes.markdown, /^- TODO \[#A\] real task$/m);

  // Stale expectedLineText fails closed
  const staleRes = normalizeFuzzyPriorityInMarkdown(md, 6, {
    expectedLineText: "- TODO A different",
  });
  assert.equal(staleRes.ok, false);
  if (!staleRes.ok) assert.equal(staleRes.code, "source-changed");
});

test("Group 5 P1-4: organizeJournalLayout preserves v1 Plan Regions, loose lists, active-child parents, and archive dedups trailing whitespace", async () => {
  const md = [
    "<!-- spiral-day:plan:v1:start -->",
    "- [ ] TODO Keep v1 plan intact",
    "<!-- spiral-day:plan:v1:end -->",
    "",
    "<!-- nautilus-log:plan/v1 -->",
    "- [ ] TODO Keep upstream plan marker intact",
    "<!-- /nautilus-log:plan -->",
    "",
    "- TODO Parent with active child ^p-act",
    "  - DOING Nested active work",
    "",
    "  - Note after blank line in loose list",
    "",
    "- TODO Standalone backlog ^p-todo",
    "  - #100 **任务**：高轮次；**结论**：通过",
  ].join("\n");

  const organized = organizeJournalLayout(md);
  assert.equal(organized.changed, true);
  // Both v1 plan regions must remain intact and NOT moved into ### sections
  assert.match(
    organized.markdown,
    /<!-- spiral-day:plan:v1:start -->\n- \[ \] TODO Keep v1 plan intact\n<!-- spiral-day:plan:v1:end -->/,
  );
  assert.match(
    organized.markdown,
    /<!-- nautilus-log:plan\/v1 -->\n- \[ \] TODO Keep upstream plan marker intact\n<!-- \/nautilus-log:plan -->/,
  );
  // Parent with DOING descendant must be placed in ### 正在做, carrying its loose-list child!
  const doingIdx = organized.markdown.indexOf("### 正在做");
  const todoIdx = organized.markdown.indexOf("### 待办");
  const parentIdx = organized.markdown.indexOf("- TODO Parent with active child ^p-act");
  const looseChildIdx = organized.markdown.indexOf("  - Note after blank line in loose list");
  assert.ok(doingIdx >= 0 && todoIdx > doingIdx);
  assert.ok(parentIdx > doingIdx && parentIdx < todoIdx, "Parent with active child must stay in 正在做");
  assert.ok(looseChildIdx > parentIdx && looseChildIdx < todoIdx, "Loose-list indented child must travel with parent");

  // Archive deduplication with trailing whitespace & path normalization
  const srcWithTrailing = "- DONE @claude Finished task ^arch-1   \n  - ① **任务**：实现；**结论**：完成\n";
  const existingArchive = "- DONE @claude Finished task ^arch-1\n";
  const archRes = archiveCompletedAiTasks(srcWithTrailing, "2026-12-01", existingArchive);
  assert.equal(archRes.archivedCount, 0, "Already-archived ^arch-1 with trailing whitespace must be deduplicated");
  assert.equal(archRes.nextSourceMarkdown.includes("^arch-1"), false, "Source task should still be cleared");
  const archMatches = archRes.nextArchiveMarkdown.match(/\^arch-1/g) ?? [];
  assert.equal(archMatches.length, 1, "Trailing spaces must NOT cause duplicate archive entry");

  // BlockWriteQueue path normalization + self-archive rejection across slash variants
  assert.equal(normalizeQueuePath("/Notes\\2026-12-01.md"), "Notes/2026-12-01.md");
  const queue = new BlockWriteQueue();
  const port = new MemoryJournalTextPort({ "Notes/2026-12-01.md": srcWithTrailing });
  const selfArchive = await applyArchiveCompletedAiTasks(
    queue,
    port,
    "/Notes/2026-12-01.md",
    "Notes\\2026-12-01.md",
    "2026-12-01",
  );
  assert.equal(selfArchive.ok, false);
  if (!selfArchive.ok) assert.equal(selfArchive.code, "write-failed");
});

test("Group 5 P1-14/P1-16/P2-7/1B-B11: tab width 4, loose-list parsing, 2M duration guard, timestamp+[#A], and safe CSV/MD export", () => {
  // Tab width unified at 4
  assert.equal(matchFenceOpen("\t```ts")?.indent, 4);
  assert.equal(matchFenceOpen("  \t```ts")?.indent, 4);

  // Loose list keeps parent-child hierarchy across blank lines
  const looseMd = [
    "- DOING Parent task ^lp-1",
    "  - TODO Child 1",
    "",
    "  - TODO Child 2 after blank line",
  ].join("\n");
  const looseDoc = parseJournalDocument("2026-12-01.md", looseMd);
  assert.equal(looseDoc.tasks.length, 1);
  assert.equal(looseDoc.tasks[0]!.children.length, 2);

  // Duration rejects standalone uppercase M (`2M` tokens/millions), accepts `2m` / `2h` / `2H`
  assert.equal(parseV2DurationMinutes("2M"), undefined);
  assert.equal(parseV2DurationMinutes("2m")?.minutes, 2);
  assert.equal(parseV2DurationMinutes("2min")?.minutes, 2);
  assert.equal(parseV2DurationMinutes("2h")?.minutes, 120);
  assert.equal(parseV2DurationMinutes("2H")?.minutes, 120);
  assert.equal(parseV2DurationMinutes("30分")?.minutes, 30);

  // Timestamp + [#A] in either order
  const tsThenPrio = parseV2ListLine("- TODO 09:00 [#A] Standup");
  assert.equal(tsThenPrio?.status, "TODO");
  assert.equal(tsThenPrio?.priority, "A");
  assert.equal(tsThenPrio?.title, "Standup");

  const rangeThenPrio = parseV2ListLine("- TODO 09:00-10:30 [#B] Deep review");
  assert.equal(rangeThenPrio?.priority, "B");
  assert.equal(rangeThenPrio?.title, "Deep review");
  const parsedRangeDoc = parseJournalDocument("2026-12-01.md", "- TODO 09:00-10:30 [#B] Deep review");
  assert.equal(parsedRangeDoc.fixedEvents.length, 1);
  assert.equal(parsedRangeDoc.fixedEvents[0]!.startMinutes, 540);
  assert.equal(parsedRangeDoc.fixedEvents[0]!.endMinutes, 630);

  // CSV formula neutralization & Markdown newline escaping
  const taskDoc = parseJournalDocument(
    "2026-12-01.md",
    [
      "- DOING @claude Export safety ^exp-1",
      '  - ① **任务**：=HYPERLINK("http://evil","click")；**结论**：+SUM(A1:A2)',
    ].join("\n"),
  );
  const task = taskDoc.tasks[0]!;
  const csv = exportRoundsAsCsv(task);
  assert.ok(csv.includes(`"'=HYPERLINK`), "CSV must neutralize leading = with single quote");
  assert.ok(csv.includes(`'+SUM(A1:A2)`), "CSV must neutralize leading + with single quote");

  const taskWithNewline = Object.freeze({
    ...task,
    rounds: Object.freeze([
      Object.freeze({
        ...task.rounds[0]!,
        taskSummary: "Line A\nLine B",
        conclusion: "Result 1\r\nResult 2",
      }),
    ]),
  });
  const mdTable = exportRoundsAsMarkdown(taskWithNewline, "en");
  assert.ok(mdTable.includes("Line A<br>Line B"), "Markdown table must escape newlines as <br>");
  assert.ok(mdTable.includes("Result 1<br>Result 2"));
});

// ---------------------------------------------------------------------------
// Group 7 (P2-1): Memory Store Preserves Custom User Data
// ---------------------------------------------------------------------------

test("Group 7 P2-1: ensureMemoryBaseFile is create-if-missing and saveMemoryNote preserves custom YAML properties and CRLF", async () => {
  const customBase = "filters:\n  and:\n    - file.inFolder(\"记忆\")\n# user custom column layout\n";
  const existingNote = [
    "---",
    "title: Cache rule",
    "type: 偏好",
    "state: 待审阅",
    "date: 2026-12-01",
    "aliases:",
    "  - cache-alias",
    "tags:",
    "  - engineering",
    "custom_owner: team-alpha",
    "fingerprint: fp-123",
    "---",
    "",
    "# Cache rule",
    "",
    "Prefer local cache.",
    "",
  ].join("\r\n");

  const port = new MemoryJournalTextPort({
    [DEFAULT_MEMORY_BASE_FILENAME]: customBase,
    "记忆/cache-rule.md": existingNote,
  });
  const queue = new BlockWriteQueue();

  // 1. ensureMemoryBaseFile must NEVER overwrite existing customized 记忆.base
  assert.equal(await ensureMemoryBaseFile(queue, port, "记忆"), true);
  assert.equal(port.snapshot(DEFAULT_MEMORY_BASE_FILENAME), customBase);

  // 2. saveMemoryNote updates `state` while preserving `aliases`, `tags`, `custom_owner`, and CRLF!
  const saved = await saveMemoryNote(queue, port, {
    slug: "cache-rule",
    path: "记忆/cache-rule.md",
    title: "Cache rule",
    type: "偏好",
    state: "有效",
    date: "2026-12-01",
    body: "Prefer local cache.",
    fingerprint: "fp-123",
  });
  assert.equal(saved, true);
  const updated = port.snapshot("记忆/cache-rule.md")!;
  assert.ok(updated.includes("\r\n"), "CRLF line endings must be preserved");
  assert.match(updated, /^state: 有效\r?$/m);
  assert.match(updated, /^aliases:\r?\n  - cache-alias/m);
  assert.match(updated, /^tags:\r?\n  - engineering/m);
  assert.match(updated, /^custom_owner: team-alpha\r?$/m);

  // Direct merge helper also works cleanly
  const merged = mergeMemoryNoteMarkdown(existingNote, {
    slug: "cache-rule",
    path: "记忆/cache-rule.md",
    title: "Cache rule",
    type: "偏好",
    state: "拒绝",
    date: "2026-12-01",
    body: "Prefer local cache.",
    fingerprint: "fp-123",
  });
  assert.match(merged, /^state: 拒绝\r?$/m);
  assert.match(merged, /custom_owner: team-alpha/);
});

test("memory-store round-trips without heading duplication, preserves custom body on review, and grammar-v2/archive edge cases stay safe", async () => {
  // 1. parseMemoryNoteMarkdown strips leading blank line + `# Title` cleanly on round-trip
  const entry = {
    slug: "cache-rule",
    path: "记忆/cache-rule.md",
    title: "Cache rule",
    type: "偏好" as const,
    state: "待审阅" as const,
    date: "2026-12-01",
    body: "Prefer local cache.",
    fingerprint: "fp-rt-1",
  };
  const rendered = renderMemoryNoteMarkdown(entry);
  const parsed = parseMemoryNoteMarkdown(entry.path, rendered);
  assert.equal(parsed?.body, "Prefer local cache.");
  assert.equal(renderMemoryNoteMarkdown(parsed!), rendered);

  // Appended custom body notes survive review state transitions when body matches parsed body
  const withUserNotes = `${rendered}\n## User extra notes\nKeep this section!\n`;
  const mergedWithNotes = mergeMemoryNoteMarkdown(withUserNotes, {
    ...entry,
    state: "有效",
    body: parseMemoryNoteMarkdown(entry.path, withUserNotes)!.body,
  });
  assert.match(mergedWithNotes, /^state: 有效$/m);
  assert.ok(mergedWithNotes.includes("Keep this section!"), "custom user body must be preserved");

  // Failed saveMemoryNote (read-only port without create) must NOT write a dangling Daily Note backlink
  const readOnlyPort = {
    async read(p: string) {
      return p === "2026-12-01.md" ? "- DONE Ship cache ^src-1\n" : undefined;
    },
    async write() {
      return { ok: false as const, code: "write-failed" as const };
    },
  };
  let backlinkWrites = 0;
  const spyPort = {
    ...readOnlyPort,
    async write() {
      backlinkWrites += 1;
      return { ok: true as const, hash: "h" };
    },
  };
  const reviewRes = await applyMemoryReviewDecision(
    new BlockWriteQueue(),
    spyPort,
    { ...entry, sourceLink: "[[2026-12-01#^src-1]]" },
    "有效",
  );
  assert.equal(reviewRes.noteSaved, false);
  assert.equal(backlinkWrites, 0, "failed memory save must not write a dangling backlink");

  // 2. Grammar v2 Chinese half progress markers & email boundary safety
  assert.equal(parseV2ListLine("- TODO 完成了一半")?.inlineProgress?.percent, 50);
  assert.equal(parseV2ListLine("- TODO 半数已完成")?.inlineProgress?.percent, 50);
  assert.equal(
    parseV2ListLine("- TODO Email foo@claude.com and ask @claude to fix it")?.title,
    "Email foo@claude.com and ask to fix it",
  );

  // 3. Archive dedup ignores fenced ^blockId and non-space caret^blockId, and prose "2M rows" does not hijack token totals
  const daily = "- DONE Migrate 2M rows @claude ^dup1\n  - ⏱ 09:00–10:00 · 共 1h · 50k tok\n";
  const fencedArchive = "# Archive\n\n~~~md\n- DONE Example ^dup1\n~~~\n- DONE Something with caret^dup1\n";
  const arch = archiveCompletedAiTasks(daily, "2026-12-01", fencedArchive);
  assert.equal(arch.archivedCount, 1, "fenced or joined ^dup1 must NOT suppress archiving");
  assert.equal(arch.totalTokens, 50_000, "prose '2M rows' must not override timing 50k tok");
  assert.ok(arch.nextArchiveMarkdown.includes("- DONE Migrate 2M rows @claude ^dup1"));
});
