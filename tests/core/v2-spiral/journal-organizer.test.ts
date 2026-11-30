import assert from "node:assert/strict";
import test from "node:test";

import {
  archiveCompletedAiTasks,
  organizeJournalLayout,
} from "../../../src/core/journal-organizer.ts";

test("organizeJournalLayout groups Doing -> Todo -> Done sorted by priority, preserves subtrees/frontmatter/fixed events, and is idempotent", () => {
  const input = [
    "---",
    "date: 2026-12-01",
    "---",
    "# 今日笔记",
    "- 09:30-10:00 晨会",
    "- DONE 已完成任务 ^d1",
    "  - ⏱ 09:00–09:20 · 共 20m",
    "- TODO [#C] 低优先级待办 ^c1",
    "- TODO [#A] 核心主线 ^a1",
    "  - 子步骤说明",
    "- DOING [#B] 正在推进 ^b1",
    "- DELEGATED [#A] Agent 调研 @claude ^ai1",
    "  - 🔗 [Claude](obsidian://spiral-day?session=s1)",
    "```md",
    "- TODO 代码块里的示例行不应被移动",
    "```",
  ].join("\n");

  const first = organizeJournalLayout(input);
  assert.equal(first.changed, true);
  assert.deepEqual(first.counts, { doing: 2, todo: 2, done: 1 });

  // Verify section ordering and priority ordering inside sections
  const idxDoing = first.markdown.indexOf("### 正在做");
  const idxTodo = first.markdown.indexOf("### 待办");
  const idxDone = first.markdown.indexOf("### 已完成");
  assert.ok(idxDoing > 0 && idxTodo > idxDoing && idxDone > idxTodo);

  // [#A] DELEGATED before [#B] DOING inside ### 正在做
  assert.ok(first.markdown.indexOf("^ai1") < first.markdown.indexOf("^b1"));
  // [#A] TODO before [#C] TODO inside ### 待办
  assert.ok(first.markdown.indexOf("^a1") < first.markdown.indexOf("^c1"));
  // Subtree lines preserved with parent
  assert.ok(first.markdown.includes("- TODO [#A] 核心主线 ^a1\n  - 子步骤说明"));
  assert.ok(first.markdown.includes("- 09:30-10:00 晨会"));
  assert.ok(first.markdown.includes("- TODO 代码块里的示例行不应被移动"));

  // Second run must be strictly idempotent!
  const second = organizeJournalLayout(first.markdown);
  assert.equal(second.changed, false);
  assert.equal(second.markdown, first.markdown);
});

test("archiveCompletedAiTasks archives only DONE AI-linked subtrees, computes totals, and deduplicates by blockId", () => {
  const daily = [
    "### 已完成",
    "- DONE 普通人类任务 ^human1",
    "  - ⏱ 09:00–09:15 · 共 15m",
    "- DONE [#A] 架构分析 @claude ^ai-done-1",
    "  - ⏱ 10:00–10:30 · 共 30m",
    "  - ① **任务**：分析架构；**结论**：输出蓝图 12k tok 📌",
    "- DOING 进行中的 AI 任务 @codex ^ai-doing-1",
  ].join("\n");

  const first = archiveCompletedAiTasks(daily, "2026-12-01", "");
  assert.equal(first.archivedCount, 1);
  assert.equal(first.totalMinutes, 30);
  assert.equal(first.totalTokens, 12_000);
  assert.deepEqual(first.archivedBlockIds, ["ai-done-1"]);

  // Human DONE task & active AI task remain in daily note; archived AI task removed
  assert.ok(first.nextSourceMarkdown.includes("^human1"));
  assert.ok(first.nextSourceMarkdown.includes("^ai-doing-1"));
  assert.equal(first.nextSourceMarkdown.includes("^ai-done-1"), false);

  // Archive contains date heading + archived subtree
  assert.ok(first.nextArchiveMarkdown.includes("## 2026-12-01"));
  assert.ok(first.nextArchiveMarkdown.includes("^ai-done-1"));

  // Re-archiving the original daily against existing archive deduplicates by ^block-id!
  const retry = archiveCompletedAiTasks(daily, "2026-12-01", first.nextArchiveMarkdown);
  assert.equal(retry.archivedCount, 0);
  assert.equal(retry.nextArchiveMarkdown, first.nextArchiveMarkdown);
});
