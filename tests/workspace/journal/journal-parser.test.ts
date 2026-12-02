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

test("parseJournalDocument surfaces HITLIMIT, 🤖 auto-record, folded timing metadata, subagent links, and 💬 conclusions", () => {
  const markdown = [
    "- HITLIMIT 19:52 🤖 给读书笔记 App 加全文搜索 @claude ^hl-core",
    "  - 🔗 [Claude: 主会话](agent-deck://session/claude/sess_main)",
    "  - 🔗 子代理 `sub-7`",
    "  - ⏱ 19:50–20:40 · 共 50m · 734k tok · [Claude](agent-deck://session/claude/sess_main)",
    "  - ⏱ 19:52–19:57 · 共 5m · 42k tok · 子代理 `sub-7`",
    "  - 💬 [Claude] 已完成倒排索引 42.5k tok 📌",
    "  - ① **任务**：实现搜索；**结论**：单测全绿 10k tok",
  ].join("\n");

  const doc = parseJournalDocument("2026-12-02.md", markdown);
  assert.equal(doc.tasks.length, 1);
  const task = doc.tasks[0]!;
  assert.equal(task.status, "HITLIMIT");
  assert.equal(task.isAutoRecorded, true);
  assert.equal(task.title, "给读书笔记 App 加全文搜索");
  assert.equal(task.mention?.provider, "claude");
  assert.equal(task.isAiLinked, true);

  assert.equal(task.sessionLinks.length, 2);
  assert.equal(task.sessionLinks[0]!.sessionId, "sess_main");
  assert.equal(task.sessionLinks[0]!.isSubagent, undefined);
  assert.equal(task.sessionLinks[1]!.isSubagent, true);
  assert.equal(task.sessionLinks[1]!.sessionId, "sub-7");
  assert.equal(task.sessionLinks[1]!.provider, "acp:subagent");

  assert.equal(task.timingBlocks.length, 2);
  assert.equal(task.timingBlocks[0]!.durationMinutes, 50);
  assert.equal(task.timingBlocks[0]!.tokensText, "734k tok");
  assert.equal(task.timingBlocks[0]!.tokens, 734_000);
  assert.equal(task.timingBlocks[0]!.sessionLink?.sessionId, "sess_main");
  assert.equal(task.timingBlocks[1]!.subagentId, "sub-7");
  assert.equal(task.timingBlocks[1]!.tokens, 42_000);

  assert.equal(task.conclusions?.length, 1);
  assert.equal(task.conclusions[0]!.provider, "claude");
  assert.equal(task.conclusions[0]!.summary, "已完成倒排索引");
  assert.equal(task.conclusions[0]!.tokens, 42_500);
  assert.equal(task.conclusions[0]!.pinned, true);

  // Round + conclusion tokens drive the node total; folded timing tokens are not double-counted.
  assert.equal(task.tokens, 52_500);

  const spans = extractInnerTrackSpansFromJournal(doc);
  assert.equal(spans.length, 2);
  assert.equal(spans[0]!.sessionId, "sess_main");
  assert.equal(spans[0]!.provider, "claude");
  assert.equal(spans[1]!.sessionId, "sub-7");
  assert.equal(spans[1]!.provider, "claude");

  // An auto-recorded task stays AI-linked even without links, rounds, or mentions.
  const autoOnly = parseJournalDocument(
    "2026-12-02.md",
    "- DOING 09:00 🤖 自动记录的普通任务 ^auto-only",
  ).tasks[0]!;
  assert.equal(autoOnly.status, "DOING");
  assert.equal(autoOnly.isAutoRecorded, true);
  assert.equal(autoOnly.title, "自动记录的普通任务");
  assert.equal(autoOnly.isAiLinked, true);
  assert.equal(autoOnly.tokens, undefined);
});
