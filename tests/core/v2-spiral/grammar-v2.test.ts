import assert from "node:assert/strict";
import test from "node:test";

import {
  extractQuickOptions,
  normalizeProviderId,
  parseAgentMention,
  parseAnswerChild,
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
});
