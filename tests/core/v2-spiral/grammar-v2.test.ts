import assert from "node:assert/strict";
import test from "node:test";

import {
  extractQuickOptions,
  normalizeProviderId,
  parseAgentMention,
  parseAnswerChild,
  parseConclusionChild,
  parseMemoryBacklinkChild,
  parseMirrorEmbed,
  parseQuestionChild,
  parseSessionLinkChild,
  parseStructuredRoundChild,
  parseTerminalBlockId,
  parseTimingChild,
  parseV2DurationMinutes,
  parseV2ListLine,
  parseV2TimeRange,
  parseWikiLinks,
} from "../../../src/core/grammar-v2.ts";

test("grammar-v2 normalizes providers, mentions, durations, and time ranges", () => {
  assert.equal(normalizeProviderId("Claude-Code"), "claude");
  assert.equal(normalizeProviderId("agy"), "antigravity");
  assert.equal(normalizeProviderId("custom-bot"), "acp:custom-bot");

  assert.deepEqual(parseAgentMention("Fix bug @claude/opus-4.6/xhigh 45m"), {
    provider: "claude",
    rawProvider: "claude",
    model: "opus-4.6",
    effort: "xhigh",
    rawText: "@claude/opus-4.6/xhigh",
  });
  assert.deepEqual(parseAgentMention("Draft @codex/gpt-5.4"), {
    provider: "codex",
    rawProvider: "codex",
    model: "gpt-5.4",
    rawText: "@codex/gpt-5.4",
  });
  assert.equal(parseAgentMention("Email test@example.com"), undefined);

  assert.deepEqual(parseV2DurationMinutes("Plan 45m"), { minutes: 45, rawText: "45m" });
  assert.deepEqual(parseV2DurationMinutes("Plan 30min"), { minutes: 30, rawText: "30min" });
  assert.deepEqual(parseV2DurationMinutes("Plan 1.5h"), { minutes: 90, rawText: "1.5h" });
  assert.deepEqual(parseV2DurationMinutes("Plan 1h30m"), { minutes: 90, rawText: "1h30m" });

  assert.deepEqual(parseV2TimeRange("09:30-10:45 Design sync"), {
    startMinutes: 570,
    endMinutes: 645,
    rawText: "09:30-10:45",
  });
  assert.deepEqual(parseV2TimeRange("14:00–15:15 评审"), {
    startMinutes: 840,
    endMinutes: 915,
    rawText: "14:00–15:15",
  });
});

test("grammar-v2 parses wikilinks, block IDs, and mirror embeds", () => {
  const links = parseWikiLinks("Work on [[项目A|Project A]] using [[技能/架构审查]] and [[记忆/偏好]]");
  assert.deepEqual(links.projectLinks, ["项目A"]);
  assert.deepEqual(links.skillLinks, ["技能/架构审查"]);

  assert.deepEqual(parseTerminalBlockId("Task body ^task-99"), {
    blockId: "task-99",
    withoutBlockId: "Task body",
  });
  assert.deepEqual(parseMirrorEmbed("  - ![[2026-12-01#^task-99]]", 12), {
    rawEmbed: "![[2026-12-01#^task-99]]",
    targetNote: "2026-12-01",
    targetBlockId: "task-99",
    lineNumber: 12,
  });
});

test("grammar-v2 parses all 6 structured AI child record types", () => {
  const timing = parseTimingChild("  - ⏱ 14:05–14:30 · 共 25m", 5);
  assert.ok(timing);
  assert.equal(timing.startMinutes, 845);
  assert.equal(timing.endMinutes, 870);
  assert.equal(timing.durationMinutes, 25);

  const session = parseSessionLinkChild(
    "  - 🔗 [Codex 会话](obsidian://spiral-day?session=ses_123)",
    6,
  );
  assert.ok(session);
  assert.equal(session.provider, "codex");
  assert.equal(session.sessionId, "ses_123");

  const round = parseStructuredRoundChild(
    "  - ① **任务**：重构解析器；**结论**：通过全部单测 12.5k tok 📌",
    7,
  );
  assert.ok(round);
  assert.equal(round.roundNumber, 1);
  assert.equal(round.taskSummary, "重构解析器");
  assert.equal(round.conclusion, "通过全部单测");
  assert.equal(round.pinned, true);
  assert.equal(round.tokens, 12_500);

  const opts = extractQuickOptions("确认方案？ (A: 保持兼容 / B: 全量重写)");
  assert.ok(opts.length >= 2);
  const question = parseQuestionChild("  - ❓ 选择缓存策略？(A: 内存 / B: 落盘) ^q-42", 8);
  assert.ok(question);
  assert.equal(question.questionId, "q-42");
  assert.ok(question.quickOptions.length >= 2);

  const answer = parseAnswerChild("  - ✍️ 答: 选方案 A，先落盘再校验", 9);
  assert.ok(answer);
  assert.equal(answer.answer, "选方案 A，先落盘再校验");

  const mem = parseMemoryBacklinkChild("  - ⬆️ [[记忆/架构原则|架构原则]]", 10);
  assert.ok(mem);
  assert.equal(mem.target, "记忆/架构原则");
  assert.equal(mem.title, "架构原则");
});

test("parseV2ListLine parses full task headers and excludes structured child lines", () => {
  const parsed = parseV2ListLine(
    "- TOREVIEW [#A] 实现 Spiral v2 @claude/sonnet/high [[项目/Spiral]] [[技能/TDD]] 1.5h 50% ^t-1",
  );
  assert.ok(parsed);
  assert.equal(parsed.status, "TOREVIEW");
  assert.equal(parsed.priority, "A");
  assert.equal(parsed.estimateMinutes, 90);
  assert.equal(parsed.mention?.provider, "claude");
  assert.equal(parsed.mention?.effort, "high");
  assert.deepEqual(parsed.projectLinks, ["项目/Spiral"]);
  assert.deepEqual(parsed.skillLinks, ["技能/TDD"]);
  assert.equal(parsed.blockId, "t-1");
  assert.equal(parsed.inlineProgress?.percent, 50);

  assert.equal(parseV2ListLine("  - ⏱ 10:00–10:25 · 共 25m"), undefined);
  assert.equal(parseV2ListLine("  - 🔗 [Claude](obsidian://spiral-day?session=1)"), undefined);
  assert.equal(parseV2ListLine("  - ❓ Need approval? ^q1"), undefined);
  assert.equal(parseV2ListLine("  - ✍️ 答: OK"), undefined);
  assert.equal(parseV2ListLine("  - ⬆️ [[记忆/foo]]"), undefined);
  assert.equal(parseV2ListLine("  - ![[Note#^id]]"), undefined);
  assert.equal(parseV2ListLine("  - 💬 Single-line conclusion"), undefined);
});

test("grammar-v2 parses HITLIMIT, 🤖 auto-record prefix, subagent session links, folded timing metadata, and 💬 conclusions", () => {
  // HITLIMIT status line
  const hitlimit = parseV2ListLine("- HITLIMIT [#A] 给读书笔记 App 加全文搜索 @claude 30m ^hl-1");
  assert.ok(hitlimit);
  assert.equal(hitlimit.status, "HITLIMIT");
  assert.equal(hitlimit.priority, "A");
  assert.equal(hitlimit.isAutoRecorded, false);
  assert.equal(hitlimit.title, "给读书笔记 App 加全文搜索");
  assert.equal(hitlimit.mention?.provider, "claude");
  assert.equal(hitlimit.estimateMinutes, 30);
  assert.equal(hitlimit.blockId, "hl-1");

  // Optional 🤖 auto-record prefix stripped cleanly from title while preserving @provider & timestamps
  const autoDoing = parseV2ListLine("- DOING 19:52 🤖 给读书笔记 App 加全文搜索 @claude ^ad-1");
  assert.ok(autoDoing);
  assert.equal(autoDoing.status, "DOING");
  assert.equal(autoDoing.isAutoRecorded, true);
  assert.equal(autoDoing.title, "给读书笔记 App 加全文搜索");
  assert.equal(autoDoing.mention?.provider, "claude");
  assert.equal(autoDoing.timeRange?.startMinutes, 19 * 60 + 52);

  const autoDoneSubagent = parseV2ListLine("  - DONE 19:50-20:05 🤖 扫描代码库 ^ad-sub-1");
  assert.ok(autoDoneSubagent);
  assert.equal(autoDoneSubagent.indent, 2);
  assert.equal(autoDoneSubagent.status, "DONE");
  assert.equal(autoDoneSubagent.isAutoRecorded, true);
  assert.equal(autoDoneSubagent.title, "扫描代码库");
  assert.deepEqual(autoDoneSubagent.timeRange, { startMinutes: 19 * 60 + 50, endMinutes: 20 * 60 + 5 });

  const autoLeading = parseV2ListLine("- HITLIMIT 🤖 Codex 配额耗尽 ^ad-2");
  assert.ok(autoLeading);
  assert.equal(autoLeading.status, "HITLIMIT");
  assert.equal(autoLeading.isAutoRecorded, true);
  assert.equal(autoLeading.title, "Codex 配额耗尽");

  // Mid-title 🤖 is NOT treated as auto-record marker; bare `- 🤖 ...` (no status) still returns undefined (P2-18)
  const midRobot = parseV2ListLine("- TODO Support 🤖 icon rendering");
  assert.ok(midRobot);
  assert.equal(midRobot.isAutoRecorded, false);
  assert.equal(midRobot.title, "Support 🤖 icon rendering");
  assert.equal(parseV2ListLine("- 🤖 Bare summary without status"), undefined);

  // Subagent session link shorthand (zh-CN + en + optional provider)
  const subZh = parseSessionLinkChild("    - 🔗 子代理 `a1b2c3`", 12);
  assert.ok(subZh);
  assert.equal(subZh.isSubagent, true);
  assert.equal(subZh.sessionId, "a1b2c3");
  assert.equal(subZh.label, "子代理 a1b2c3");

  const subEn = parseSessionLinkChild("    - 🔗 Subagent `sub-99` · Claude", 13);
  assert.ok(subEn);
  assert.equal(subEn.isSubagent, true);
  assert.equal(subEn.sessionId, "sub-99");
  assert.equal(subEn.provider, "claude");

  // Folded timing child with tokens + session link (including middle dot inside link label)
  const foldedTiming = parseTimingChild(
    "  - ⏱ 19:50–20:40 · 共 50m · 734k tok · [Claude](agent-deck://session/claude/sess_1)",
    20,
  );
  assert.ok(foldedTiming);
  assert.equal(foldedTiming.startMinutes, 19 * 60 + 50);
  assert.equal(foldedTiming.endMinutes, 20 * 60 + 40);
  assert.equal(foldedTiming.durationMinutes, 50);
  assert.equal(foldedTiming.tokensText, "734k tok");
  assert.equal(foldedTiming.tokens, 734_000);
  assert.equal(foldedTiming.sessionLink?.provider, "claude");
  assert.equal(foldedTiming.sessionLink?.sessionId, "sess_1");
  assert.equal(foldedTiming.sessionLink?.uri, "agent-deck://session/claude/sess_1");

  const dottedLabelTiming = parseTimingChild(
    "  - ⏱ 10:00–11:15 · 共 1h15m · 1.2M tok · [Codex · Search](agent-deck://session/codex/c_9)",
    21,
  );
  assert.ok(dottedLabelTiming);
  assert.equal(dottedLabelTiming.durationMinutes, 75);
  assert.equal(dottedLabelTiming.tokens, 1_200_000);
  assert.equal(dottedLabelTiming.sessionLink?.label, "Codex · Search");
  assert.equal(dottedLabelTiming.sessionLink?.provider, "codex");

  // Subagent timing child (zh-CN + en)
  const subTimingZh = parseTimingChild("    - ⏱ 19:52–19:57 · 共 5m · 42k tok · 子代理 `a1b2c3`", 22);
  assert.ok(subTimingZh);
  assert.equal(subTimingZh.durationMinutes, 5);
  assert.equal(subTimingZh.tokensText, "42k tok");
  assert.equal(subTimingZh.tokens, 42_000);
  assert.equal(subTimingZh.subagentId, "a1b2c3");

  const subTimingEn = parseTimingChild("    - ⏱ 19:52–19:57 · 共 5m · Subagent `sub-99`", 23);
  assert.ok(subTimingEn);
  assert.equal(subTimingEn.subagentId, "sub-99");

  // Reject unseparated trailing garbage on timing line
  assert.equal(parseTimingChild("  - ⏱ 19:50–20:40 garbage without dot", 24), undefined);

  // Single-line 💬 conclusion child
  const conclusionSimple = parseConclusionChild("  - 💬 已实现倒排索引并补充 12 个单测", 30);
  assert.ok(conclusionSimple);
  assert.equal(conclusionSimple.summary, "已实现倒排索引并补充 12 个单测");
  assert.equal(conclusionSimple.pinned, false);
  assert.equal(conclusionSimple.tokens, undefined);

  const conclusionRich = parseConclusionChild(
    "  - 💬 [Claude] 确认采用增量索引方案 · [[Agent Deck/长回复/r1|完整回复]] 42.5k tok 📌 ^c-1",
    31,
  );
  assert.ok(conclusionRich);
  assert.equal(conclusionRich.provider, "claude");
  assert.equal(conclusionRich.summary, "确认采用增量索引方案");
  assert.equal(conclusionRich.tokens, 42_500);
  assert.equal(conclusionRich.pinned, true);

  assert.equal(parseConclusionChild("  - 💬   ", 32), undefined);
});
