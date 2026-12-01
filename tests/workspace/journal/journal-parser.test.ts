import assert from "node:assert/strict";
import test from "node:test";

import {
  extractInnerTrackSpansFromJournal,
  parseJournalDocument,
} from "../../../src/workspace/journal-parser.ts";

test("parseJournalDocument parses frontmatter, headings, fixed events, nested subtasks, structured AI children, and ignores code fences", () => {
  const markdown = [
    "---",
    "date: 2026-12-01",
    "---",
    "# 2026-12-01",
    "### 日程",
    "- 09:30-10:00 晨会",
    "### 正在做",
    "- DOING [#A] 实现 Spiral v2 核心 @claude/opus-4.6/high [[项目/Spiral]] [[技能/TDD]] 1.5h ^t-core",
    "  - ⏱ 10:15–10:40 · 共 25m",
    "  - ⏱ 11:00–11:30 · 共 30m",
    "  - 🔗 [Claude 会话](obsidian://spiral-day?session=ses_abc)",
    "  - ① **任务**：实现解析器；**结论**：核心单测全绿 45k tok 📌",
    "  - ❓ 需要迁移旧配置吗？(A: 兼容 / B: 重置) ^q-1",
    "  - ✍️ 答: 保持向后兼容",
    "  - ⬆️ [[记忆/架构原则|架构原则]]",
    "  - ![[架构说明#^ref-1]]",
    "  - DONE 完成类型定义 ^t-sub1",
    "  - TODO 补齐 UI 接线 ^t-sub2",
    "```markdown",
    "- TODO [#A] 代码块中假任务不应被解析",
    "```",
    "### 待办",
    "- TODO [#A] 主线二 45m ^t-m2",
    "- TODO [#A] 主线三 30m ^t-m3",
    "- TODO [#A] 主线四 30m ^t-m4",
  ].join("\n");

  const doc = parseJournalDocument("2026-12-01.md", markdown);
  assert.equal(doc.frontmatter, "date: 2026-12-01");
  assert.equal(doc.frontmatterEndLine, 2);
  assert.equal(doc.sections.length, 4);
  assert.equal(doc.fixedEvents.length, 1);
  assert.equal(doc.fixedEvents[0]!.title, "晨会");

  // 4 top-level tasks (fenced fake task excluded!)
  assert.equal(doc.tasks.length, 4);
  assert.equal(doc.mainlineTasks.length, 4);
  assert.equal(doc.mainlineExceedsRecommended, true);

  const core = doc.tasks[0]!;
  assert.equal(core.blockId, "t-core");
  assert.equal(core.status, "DOING");
  assert.equal(core.priority, "A");
  assert.equal(core.estimateMinutes, 90);
  assert.equal(core.mention?.provider, "claude");
  assert.deepEqual(core.projectLinks, ["项目/Spiral"]);
  assert.deepEqual(core.skillLinks, ["技能/TDD"]);
  assert.equal(core.timingBlocks.length, 2);
  assert.equal(core.sessionLinks.length, 1);
  assert.equal(core.rounds.length, 1);
  assert.equal(core.questions.length, 1);
  assert.equal(core.answers.length, 1);
  assert.equal(core.memoryBacklinks.length, 1);
  assert.equal(core.mirrorRefs.length, 1);
  assert.equal(core.children.length, 2);
  assert.equal(core.progressPercent, 50); // 1 of 2 child subtasks DONE
  assert.equal(core.isAiLinked, true);
  assert.equal(core.tokens, 45_000);

  // Extract inner AI tracks without double-counting tokens across timing blocks
  const spans = extractInnerTrackSpansFromJournal(doc);
  assert.equal(spans.length, 2);
  assert.equal(spans[0]!.provider, "claude");
  assert.equal(spans[0]!.sessionId, "ses_abc");
  assert.equal(spans[0]!.startMinutes, 10 * 60 + 15);
  assert.equal(spans[0]!.endMinutes, 10 * 60 + 40);
  assert.equal(spans[0]!.tokens, 45_000);
  assert.equal(spans[1]!.tokens, undefined);
  assert.equal(spans[0]!.lineNumber, core.lineNumber);
});
