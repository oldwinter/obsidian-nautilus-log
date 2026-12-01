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

test("organizeJournalLayout supports status-detailed and rounds grouping modes and clean cross-mode switching", () => {
  const input = [
    "# 2026-12-02",
    "- DONE 已完成任务 ^done1",
    "  - ① **任务**：实现；**结论**：搞定",
    "- TODO [#B] 普通待办 ^todo1",
    "- DELEGATED [#A] 后台跑测试 @codex ^del1",
    "  - ① **任务**：首轮；**结论**：启动",
    "  - ② **任务**：二轮；**结论**：修 lint",
    "- HITLIMIT [#A] 额度受限任务 @claude ^hl1",
    "  - 💬 第1轮结论",
    "  - 💬 第2轮结论",
    "  - 💬 第3轮结论",
    "- NEEDOK? [#A] 等审批写文件 @claude ^need1",
    "- TOREVIEW [#B] 等审阅 PR @codex ^rev1",
    "  - ① **任务**：检查；**结论**：通过",
    "  - ② **任务**：单测；**结论**：全绿",
    "  - ③ **任务**：整理；**结论**：可合入",
    "  - ④ **任务**：复核；**结论**：无回归",
    "- DOING [#B] 手动编写文档 ^doing1",
  ].join("\n");

  // 1. status-detailed mode: 正在做 -> 等你确认 (NEEDOK?, HITLIMIT, TOREVIEW) -> 已委派 -> 待办 -> 已完成
  const detailed = organizeJournalLayout(input, { groupMode: "status-detailed" });
  assert.equal(detailed.changed, true);
  assert.equal(detailed.groupMode, "status-detailed");
  const idxDoing = detailed.markdown.indexOf("### 正在做");
  const idxAttention = detailed.markdown.indexOf("### 等你确认");
  const idxDelegated = detailed.markdown.indexOf("### 已委派");
  const idxTodo = detailed.markdown.indexOf("### 待办");
  const idxDone = detailed.markdown.indexOf("### 已完成");
  assert.ok(idxDoing > 0 && idxAttention > idxDoing && idxDelegated > idxAttention && idxTodo > idxDelegated && idxDone > idxTodo);
  // Inside 等你确认: [#A] NEEDOK? before [#A] HITLIMIT before [#B] TOREVIEW
  assert.ok(detailed.markdown.indexOf("^need1") < detailed.markdown.indexOf("^hl1"));
  assert.ok(detailed.markdown.indexOf("^hl1") < detailed.markdown.indexOf("^rev1"));
  assert.equal(detailed.sectionCounts?.attention, 3);
  assert.equal(detailed.sectionCounts?.delegated, 1);

  // Idempotent on second run
  const detailedAgain = organizeJournalLayout(detailed.markdown, { groupMode: "status-detailed" });
  assert.equal(detailedAgain.changed, false);

  // 2. Switch cleanly into rounds mode (no orphan status-detailed headings left behind!)
  const byRounds = organizeJournalLayout(detailed.markdown, { groupMode: "rounds" });
  assert.equal(byRounds.changed, true);
  assert.equal(byRounds.groupMode, "rounds");
  assert.equal(byRounds.markdown.includes("### 等你确认"), false);
  assert.equal(byRounds.markdown.includes("### 已委派"), false);
  const idxDeep = byRounds.markdown.indexOf("### 多轮深度对话 (≥3轮)");
  const idxActive = byRounds.markdown.indexOf("### 已开展对话 (1–2轮)");
  const idxNone = byRounds.markdown.indexOf("### 未开始对话");
  assert.ok(idxDeep > 0 && idxActive > idxDeep && idxNone > idxActive);
  // 4-round ^rev1 sorts ahead of 3-round ^hl1 in >=3 rounds bucket
  assert.ok(byRounds.markdown.indexOf("^rev1") < byRounds.markdown.indexOf("^hl1"));
  // 2-round ^del1 sorts ahead of 1-round ^done1 in 1-2 rounds bucket
  assert.ok(byRounds.markdown.indexOf("^del1") < byRounds.markdown.indexOf("^done1"));
  // Zero-round bucket sorts by priority: [#A] ^need1 ahead of [#B] ^todo1 / ^doing1
  assert.ok(byRounds.markdown.indexOf("^need1") < byRounds.markdown.indexOf("^todo1"));
  assert.equal(byRounds.sectionCounts?.deepRounds, 2);
  assert.equal(byRounds.sectionCounts?.activeRounds, 2);
  assert.equal(byRounds.sectionCounts?.noRounds, 3);

  // 3. Switch cleanly back to default status mode (no orphan rounds headings!)
  const backToStatus = organizeJournalLayout(byRounds.markdown, { groupMode: "status" });
  assert.equal(backToStatus.markdown.includes("### 多轮深度对话 (≥3轮)"), false);
  assert.equal(backToStatus.markdown.includes("### 已开展对话 (1–2轮)"), false);
  assert.equal(backToStatus.markdown.includes("### 未开始对话"), false);
  assert.ok(backToStatus.markdown.includes("### 正在做"));
  assert.ok(backToStatus.markdown.includes("### 待办"));
  assert.ok(backToStatus.markdown.includes("### 已完成"));
});

test("archiveCompletedAiTasks supports top insertOrder preserving frontmatter + H1, prepending matching date sections, and deduping ^blockId", () => {
  const existingArchive = [
    "---",
    "title: AI Archive",
    "tags: [archive]",
    "---",
    "",
    "# AI 协作归档日志",
    "",
    "## 2026-11-30 · 共 1 项 · 20m",
    "- DONE 14:00-14:20 昨日旧任务 @codex ^old-1",
    "  - ⏱ 14:00–14:20 · 共 20m",
    "",
  ].join("\n");

  const dailyFirst = [
    "- DONE 19:50-20:40 给读书笔记 App 加全文搜索 ^new-1",
    "  - ⏱ 19:50–20:40 · 共 50m · 734k tok · [Claude](agent-deck://session/claude/s1)",
  ].join("\n");

  // Insert 2026-12-01 at top: preserved frontmatter + H1, 2026-12-01 above 2026-11-30
  const top1 = archiveCompletedAiTasks(dailyFirst, "2026-12-01", existingArchive, {
    insertOrder: "top",
  });
  assert.equal(top1.archivedCount, 1);
  assert.equal(top1.totalMinutes, 50);
  assert.equal(top1.totalTokens, 734_000);
  assert.ok(top1.nextArchiveMarkdown.startsWith("---\ntitle: AI Archive\ntags: [archive]\n---\n\n# AI 协作归档日志\n\n## 2026-12-01 · 共 1 项 · 50m · 734k tok\n"));
  assert.ok(
    top1.nextArchiveMarkdown.indexOf("## 2026-12-01") < top1.nextArchiveMarkdown.indexOf("## 2026-11-30"),
  );

  // Archive a second task on the SAME date (2026-12-01) with insertOrder: "top" -> prepends into existing ## 2026-12-01 section!
  const dailySecond = [
    "- DONE 19:50-20:40 给读书笔记 App 加全文搜索 ^new-1",
    "  - ⏱ 19:50–20:40 · 共 50m · 734k tok · [Claude](agent-deck://session/claude/s1)",
    "- DONE 21:00-21:15 🤖 补充回归单测 ^new-2",
    "  - ⏱ 21:00–21:15 · 共 15m · 100k tok · [Codex](agent-deck://session/codex/s2)",
  ].join("\n");
  const top2 = archiveCompletedAiTasks(dailySecond, "2026-12-01", top1.nextArchiveMarkdown, {
    insertOrder: "top",
  });
  assert.equal(top2.archivedCount, 1); // ^new-1 deduplicated!
  assert.deepEqual(top2.archivedBlockIds, ["new-2"]);
  assert.equal((top2.nextArchiveMarkdown.match(/## 2026-12-01/g) ?? []).length, 1);
  assert.ok(top2.nextArchiveMarkdown.includes("## 2026-12-01 · 共 2 项 · 65m · 834k tok"));
  assert.ok(top2.nextArchiveMarkdown.indexOf("^new-2") < top2.nextArchiveMarkdown.indexOf("^new-1"));
  assert.ok(top2.nextArchiveMarkdown.indexOf("^new-1") < top2.nextArchiveMarkdown.indexOf("## 2026-11-30"));

  // Compare with bottom insertOrder: appends newest date section at the bottom
  const bottom = archiveCompletedAiTasks(dailyFirst, "2026-12-01", existingArchive, {
    insertOrder: "bottom",
  });
  assert.ok(
    bottom.nextArchiveMarkdown.indexOf("## 2026-11-30") < bottom.nextArchiveMarkdown.indexOf("## 2026-12-01"),
  );
});

test("Wave 5 R-P2-10: top insertOrder merges into an older date section that is not the first block", () => {
  const existingArchive = [
    "# AI 协作归档日志",
    "",
    "## 2026-12-02 · 共 1 项 · 10m",
    "- DONE 09:00-09:10 今日任务 ^today-1",
    "  - ⏱ 09:00–09:10 · 共 10m",
    "",
    "## 2026-12-01 · 共 1 项 · 20m",
    "- DONE 10:00-10:20 昨日任务 ^old-1",
    "  - ⏱ 10:00–10:20 · 共 20m",
    "",
  ].join("\n");
  const daily = [
    "- DONE 11:00-11:30 昨日补录任务 ^old-2",
    "  - ⏱ 11:00–11:30 · 共 30m · [Claude](agent-deck://session/claude/s9)",
  ].join("\n");
  const outcome = archiveCompletedAiTasks(daily, "2026-12-01", existingArchive, {
    insertOrder: "top",
  });
  assert.equal(outcome.archivedCount, 1);
  assert.equal((outcome.nextArchiveMarkdown.match(/## 2026-12-01/g) ?? []).length, 1);
  assert.ok(outcome.nextArchiveMarkdown.includes("## 2026-12-01 · 共 2 项 · 50m"));
  assert.ok(outcome.nextArchiveMarkdown.indexOf("^old-2") < outcome.nextArchiveMarkdown.indexOf("^old-1"));
  assert.ok(outcome.nextArchiveMarkdown.indexOf("^today-1") < outcome.nextArchiveMarkdown.indexOf("## 2026-12-01"));

  // Date headings inside fenced code blocks must never be used as merge targets.
  const fenced = [
    "# AI 协作归档日志",
    "",
    "## 2026-12-02 · 共 1 项",
    "- DONE x ^t1",
    "",
    "```markdown",
    "## 2026-12-01 · 共 0 项",
    "```",
    "",
  ].join("\n");
  const fencedOutcome = archiveCompletedAiTasks(daily, "2026-12-01", fenced, { insertOrder: "top" });
  let inFence = false;
  let topLevelDateHeadings = 0;
  for (const line of fencedOutcome.nextArchiveMarkdown.split("\n")) {
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^## 2026-12-01/.test(line)) topLevelDateHeadings += 1;
  }
  assert.equal(topLevelDateHeadings, 1, "only a real top-level heading is a merge/new-section target");
  assert.ok(fencedOutcome.nextArchiveMarkdown.includes("## 2026-12-01 · 共 0 项"));
  assert.ok(fencedOutcome.nextArchiveMarkdown.indexOf("^old-2") < fencedOutcome.nextArchiveMarkdown.indexOf("```markdown"));
});
