import assert from "node:assert/strict";
import test from "node:test";

import {
  formatCompactTokens,
  mapToExtendedDayMinute,
  packInnerAgentTracks,
  resolveDayCutoffConfig,
  resolveEffectiveLogicalDate,
  SCHEDULE_PRESETS,
  scheduleV2Day,
  summarizeAgentCollaboration,
} from "../../../src/core/spiral-v2.ts";
import type { InnerTrackSpan, JournalFixedEvent, JournalTaskNode } from "../../../src/core/v2-types.ts";

function makeTask(partial: Partial<JournalTaskNode> & Pick<JournalTaskNode, "id" | "title" | "lineNumber">): JournalTaskNode {
  return {
    path: "2026-12-01.md",
    endLineNumber: partial.lineNumber,
    indent: 0,
    bullet: "-",
    status: "TODO",
    rawFirstLine: `- TODO ${partial.title}`,
    progressPercent: 0,
    projectLinks: [],
    skillLinks: [],
    timingBlocks: [],
    sessionLinks: [],
    rounds: [],
    questions: [],
    answers: [],
    memoryBacklinks: [],
    mirrorRefs: [],
    children: [],
    isAiLinked: false,
    ...partial,
  };
}

test("schedule presets and late-night day cutoff attach 00:00-03:59 to previous logical date", () => {
  assert.equal(SCHEDULE_PRESETS["early-bird"].startHour, 6);
  assert.equal(SCHEDULE_PRESETS.standard.cutoffHour, 4);
  assert.equal(SCHEDULE_PRESETS["night-owl"].endHour, 26);

  const custom = resolveDayCutoffConfig("custom", { startHour: 9, endHour: 25, cutoffHour: 4 });
  assert.equal(custom.startHour, 9);
  assert.equal(custom.endHour, 25);

  const lateNight = resolveEffectiveLogicalDate({ year: 2026, month: 12, day: 1 }, 2, 4);
  assert.deepEqual(lateNight, { year: 2026, month: 11, day: 30 });

  const morning = resolveEffectiveLogicalDate({ year: 2026, month: 12, day: 1 }, 8, 4);
  assert.deepEqual(morning, { year: 2026, month: 12, day: 1 });

  assert.equal(mapToExtendedDayMinute(90, SCHEDULE_PRESETS["night-owl"]), 1530);
});

test("scheduleV2Day packs tasks in [#A] -> [#B] -> [#C] priority order around fixed events and tracks overflow/bias", () => {
  const fixed: readonly JournalFixedEvent[] = [
    {
      id: "f1",
      path: "2026-12-01.md",
      lineNumber: 2,
      title: "Standup",
      startMinutes: 10 * 60,
      endMinutes: 10 * 60 + 30,
      source: "journal",
      rawLine: "- 10:00-10:30 Standup",
    },
  ];
  const tasks: readonly JournalTaskNode[] = [
    makeTask({ id: "c1", title: "Low task", lineNumber: 3, priority: "C", estimateMinutes: 60 }),
    makeTask({ id: "a1", title: "Mainline task", lineNumber: 4, priority: "A", estimateMinutes: 60 }),
    makeTask({ id: "b1", title: "Medium task", lineNumber: 5, priority: "B", estimateMinutes: 90 }),
    makeTask({
      id: "done1",
      title: "Finished task",
      lineNumber: 6,
      status: "DONE",
      estimateMinutes: 30,
      timingBlocks: [{ startMinutes: 540, endMinutes: 585, durationMinutes: 45, lineNumber: 7, rawLine: "" }],
    }),
  ];

  // Window 09:00..12:00 (180m total, 30m fixed -> 150m available)
  // Expect: a1 (60m) -> 09:00-10:00, skip fixed 10:00-10:30, b1 (90m) -> 10:30-12:00, c1 -> wontFit!
  const result = scheduleV2Day({
    startMinutes: 9 * 60,
    endMinutes: 12 * 60,
    nowMinutes: 9 * 60,
    defaultDurationMinutes: 30,
    tasks,
    fixedEvents: fixed,
  });

  assert.deepEqual(
    result.plannedSlots.map((s) => [s.task.id, s.startMinutes, s.endMinutes]),
    [
      ["a1", 540, 600],
      ["b1", 630, 720],
    ],
  );
  assert.deepEqual(result.wontFit.map((item) => item.task.id), ["c1"]);
  assert.equal(result.availableMinutes, 150);
  assert.equal(result.overloadMinutes, 60);
  assert.equal(result.estimateVsActualBiasMinutes, 15);
  assert.equal(result.completedCount, 1);
  assert.equal(result.totalCount, 4);
});

test("packInnerAgentTracks packs concurrent agent spans onto non-overlapping lanes deterministically", () => {
  const spans: readonly InnerTrackSpan[] = [
    { id: "s1", sessionId: "1", provider: "claude", title: "A", startMinutes: 600, endMinutes: 660, status: "DONE", tokens: 1_200_000 },
    { id: "s2", sessionId: "2", provider: "codex", title: "B", startMinutes: 620, endMinutes: 680, status: "DOING" },
    { id: "s3", sessionId: "3", provider: "antigravity", title: "C", startMinutes: 660, endMinutes: 700, status: "DONE", tokens: 400_000 },
  ];

  const packed = packInnerAgentTracks(spans, { startMinutes: 480, endMinutes: 1380 });
  assert.equal(packed.length, 3);
  assert.equal(packed[0]!.laneCount, 2);

  // s1 [600,660] -> lane 0, s2 [620,680] -> lane 1, s3 [660,700] reuses lane 0!
  const laneById = new Map(packed.map((p) => [p.id, p.lane]));
  assert.equal(laneById.get("s1"), 0);
  assert.equal(laneById.get("s2"), 1);
  assert.equal(laneById.get("s3"), 0);

  // Deduplicated active union: [600, 700] = 100m, maxConcurrency = 2, totalTokens = 1.6M
  const summary = summarizeAgentCollaboration(spans);
  assert.equal(summary.dedupActiveMinutes, 100);
  assert.equal(summary.maxConcurrency, 2);
  assert.equal(summary.totalTokens, 1_600_000);
  assert.equal(formatCompactTokens(summary.totalTokens), "1.6M");

  // Honest null when no spans provide tokens
  const noTokenSummary = summarizeAgentCollaboration([spans[1]!]);
  assert.equal(noTokenSummary.totalTokens, null);
  assert.equal(formatCompactTokens(noTokenSummary.totalTokens), "用量未提供");
});
