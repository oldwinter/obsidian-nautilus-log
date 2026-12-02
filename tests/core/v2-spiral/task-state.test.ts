import assert from "node:assert/strict";
import test from "node:test";

import {
  checkMainlineRecommendation,
  cycleTaskStatus,
  formatClockHHMM,
  HUMAN_SETTABLE_STATUSES,
  isV2TaskStatus,
  MAX_RECOMMENDED_MAINLINES,
  normalizeFuzzyPriorityLine,
  parseInlineProgress,
  parsePriorityToken,
  planItemStatusFromV2,
  priorityRank,
  rewriteLinePriority,
  rewriteLineStatus,
  transitionLineToDoneWithRange,
  V2_STATUS_META,
  V2_TASK_STATUSES,
  v2StatusFromPlanItemStatus,
} from "../../../src/core/task-state.ts";
import type { JournalTaskNode } from "../../../src/core/v2-types.ts";

test("v2 task state defines all 11 semantic statuses (including HITLIMIT) and human-settable subset", () => {
  assert.equal(V2_TASK_STATUSES.length, 11);
  for (const status of V2_TASK_STATUSES) {
    assert.equal(isV2TaskStatus(status), true);
    assert.equal(V2_STATUS_META[status].status, status);
  }
  assert.equal(isV2TaskStatus("HITLIMIT"), true);
  assert.equal(V2_STATUS_META.HITLIMIT.icon, "◔");
  assert.equal(V2_STATUS_META.HITLIMIT.cssTone, "hitlimit");
  assert.equal(V2_STATUS_META.HITLIMIT.spiralColorVar, "--sd-status-hitlimit");
  assert.equal(V2_STATUS_META.HITLIMIT.kanbanLane, "REVIEW");
  assert.equal(V2_STATUS_META.HITLIMIT.organizerSection, "doing");
  assert.equal(V2_STATUS_META.HITLIMIT.isActive, true);
  assert.equal(V2_STATUS_META.HITLIMIT.isTerminal, false);
  assert.equal(V2_STATUS_META.HITLIMIT.isSchedulable, false);

  assert.equal(isV2TaskStatus("UNKNOWN"), false);
  assert.equal(HUMAN_SETTABLE_STATUSES.includes("DELEGATED"), false);
  assert.equal(HUMAN_SETTABLE_STATUSES.includes("NEEDOK?"), false);
  assert.equal(HUMAN_SETTABLE_STATUSES.includes("TODO"), true);
  assert.equal(HUMAN_SETTABLE_STATUSES.includes("DOING"), true);
  assert.equal(HUMAN_SETTABLE_STATUSES.includes("TOREVIEW"), true);
  assert.equal(HUMAN_SETTABLE_STATUSES.includes("DONE"), true);
  assert.equal(v2StatusFromPlanItemStatus("open"), "TODO");
  assert.equal(v2StatusFromPlanItemStatus("done"), "DONE");
  assert.equal(planItemStatusFromV2("DONE"), "done");
  assert.equal(planItemStatusFromV2("CANCELLED"), "done");
  assert.equal(planItemStatusFromV2("SUSPENDED"), "done");
  assert.equal(planItemStatusFromV2("TOREVIEW"), "open");
  assert.equal(planItemStatusFromV2("HITLIMIT"), "open");
});

test("priority parsing and ranking orders A < B < C < none", () => {
  assert.equal(parsePriorityToken("TODO [#A] Core refactor"), "A");
  assert.equal(parsePriorityToken("TODO [#b] Cleanup"), "B");
  assert.equal(parsePriorityToken("TODO [#c] Low prio"), "C");
  assert.equal(parsePriorityToken("TODO plain item"), undefined);
  assert.ok(priorityRank("A") < priorityRank("B"));
  assert.ok(priorityRank("B") < priorityRank("C"));
  assert.ok(priorityRank("C") < priorityRank(undefined));
});

test("fuzzy priority normalization rewrites explicit shorthand entries without corrupting lowercase English prose", () => {
  const cases = [
    ["- todo A Ship v2 spec", "- TODO [#A] Ship v2 spec", "A"],
    ["- todo [a] Ship v2 spec", "- TODO [#A] Ship v2 spec", "A"],
    ["- todo P0 Ship v2 spec", "- TODO [#A] Ship v2 spec", "A"],
    ["- todoa Ship v2 spec", "- TODO [#A] Ship v2 spec", "A"],
    ["- [ ] B Write tests", "- [ ] [#B] Write tests", "B"],
    ["- [ ] b. Write tests", "- [ ] [#B] Write tests", "B"],
    ["- DOING 14:05 C Polish CSS", "- DOING 14:05 [#C] Polish CSS", "C"],
    ["- DOING 14:05 #c Polish CSS", "- DOING 14:05 [#C] Polish CSS", "C"],
  ] as const;

  for (const [input, expected, priority] of cases) {
    const result = normalizeFuzzyPriorityLine(input);
    assert.equal(result.changed, true);
    assert.equal(result.line, expected);
    assert.equal(result.priority, priority);
  }

  // Bare lowercase a/b/c MUST NEVER be rewritten into [#A]/[#B]/[#C] (English "a quick follow-up")
  for (const safeLine of [
    "- [ ] a quick follow-up",
    "- TODO a new design",
    "- [ ] b side notes",
    "- DOING c language bindings",
  ]) {
    const res = normalizeFuzzyPriorityLine(safeLine, { underTodosSection: true });
    assert.equal(res.changed, false, `Must not corrupt: ${safeLine}`);
    assert.equal(res.line, safeLine);
  }

  const bareOutside = normalizeFuzzyPriorityLine("- A Bare item");
  assert.equal(bareOutside.changed, false);

  const bareUnderTodos = normalizeFuzzyPriorityLine("- A Bare item", { underTodosSection: true });
  assert.equal(bareUnderTodos.changed, true);
  assert.equal(bareUnderTodos.line, "- TODO [#A] Bare item");
  assert.equal(bareUnderTodos.priority, "A");

  const bareLowerUnderTodos = normalizeFuzzyPriorityLine("- a Bare item", { underTodosSection: true });
  assert.equal(bareLowerUnderTodos.changed, false);

  // Already canonical stays unchanged
  const canonical = normalizeFuzzyPriorityLine("- TODO [#A] Already canonical");
  assert.equal(canonical.changed, false);
});

test("mainline recommendation flags more than 3 active [#A] tasks", () => {
  const mkTask = (id: string, priority: "A" | "B" | undefined, status: "TODO" | "DONE"): JournalTaskNode => ({
    id,
    path: "2026-12-01.md",
    lineNumber: 1,
    endLineNumber: 1,
    indent: 0,
    bullet: "-",
    status,
    ...(priority ? { priority } : {}),
    title: id,
    rawFirstLine: `- ${status} ${id}`,
    progressPercent: status === "DONE" ? 100 : 0,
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
  });

  const threeActive = [
    mkTask("1", "A", "TODO"),
    mkTask("2", "A", "TODO"),
    mkTask("3", "A", "TODO"),
    mkTask("4", "A", "DONE"),
  ];
  const check3 = checkMainlineRecommendation(threeActive);
  assert.equal(check3.count, 3);
  assert.equal(check3.maxRecommended, MAX_RECOMMENDED_MAINLINES);
  assert.equal(check3.exceedsRecommended, false);

  const fourActive = [...threeActive, mkTask("5", "A", "TODO")];
  const check4 = checkMainlineRecommendation(fourActive);
  assert.equal(check4.count, 4);
  assert.equal(check4.exceedsRecommended, true);
});

test("inline progress parser supports dNN%, NN%, N/M fractions, and Chinese half markers", () => {
  assert.deepEqual(parseInlineProgress("Draft d40% 30m"), { rawText: "d40%", percent: 40, manual: false });
  assert.deepEqual(parseInlineProgress("Write docs 25%"), { rawText: "25%", percent: 25, manual: true });
  assert.deepEqual(parseInlineProgress("Review 1/3 chapters"), { rawText: "1/3", percent: 33, manual: true });
  assert.deepEqual(parseInlineProgress("完成了一半，继续"), { rawText: "一半", percent: 50, manual: true });
  assert.deepEqual(parseInlineProgress("半数 已处理"), { rawText: "半数", percent: 50, manual: true });
  assert.equal(parseInlineProgress("No progress here"), undefined);
});

test("status dot cycling and line rewriters preserve titles, manual progress, and block IDs", () => {
  assert.equal(cycleTaskStatus("TODO"), "DONE");
  assert.equal(cycleTaskStatus("DOING"), "DONE");
  assert.equal(cycleTaskStatus("DONE"), "SUSPENDED");
  assert.equal(cycleTaskStatus("SUSPENDED", "DOING"), "DOING");
  assert.equal(cycleTaskStatus("SUSPENDED", "DONE"), "TODO");
  assert.equal(cycleTaskStatus("CANCELLED"), "TODO");

  assert.equal(formatClockHHMM(9 * 60 + 5), "09:05");
  assert.equal(formatClockHHMM(25 * 60 + 10), "01:10");

  const reviewed = transitionLineToDoneWithRange(
    "- TOREVIEW [#A] 架构评审 50% @claude ^task-abc",
    10 * 60,
    10 * 60 + 45,
  );
  assert.equal(reviewed, "- DONE 10:00-10:45 [#A] 架构评审 50% @claude ^task-abc");

  assert.equal(
    rewriteLineStatus("- TODO [#A] Ship it ^x1", "PAUSED"),
    "- PAUSED [#A] Ship it ^x1",
  );
  assert.equal(
    rewriteLineStatus("- [ ] Ship it", "DONE"),
    "- [x] Ship it",
  );
  assert.equal(
    rewriteLinePriority("- TODO Ship it 30m ^x1", "A"),
    "- TODO [#A] Ship it 30m ^x1",
  );
  assert.equal(
    rewriteLinePriority("- TODO [#B] Ship it 30m ^x1", "A"),
    "- TODO [#A] Ship it 30m ^x1",
  );
  assert.equal(
    rewriteLinePriority("- TODO [#A] Ship it 30m ^x1", null),
    "- TODO Ship it 30m ^x1",
  );

  // HITLIMIT status cycling, fuzzy priority, and line rewriters
  assert.equal(cycleTaskStatus("HITLIMIT"), "DONE");
  assert.equal(
    rewriteLineStatus("- HITLIMIT [#A] 额度耗尽任务 ^h1", "DOING"),
    "- DOING [#A] 额度耗尽任务 ^h1",
  );
  assert.equal(
    rewriteLinePriority("- HITLIMIT 额度耗尽任务 ^h1", "A"),
    "- HITLIMIT [#A] 额度耗尽任务 ^h1",
  );
  assert.equal(
    transitionLineToDoneWithRange("- HITLIMIT 19:52 🤖 额度耗尽任务 ^h1", 19 * 60 + 50, 20 * 60 + 40),
    "- DONE 19:50-20:40 🤖 额度耗尽任务 ^h1",
  );
  const fuzzyHitlimit = normalizeFuzzyPriorityLine("- hitlimit A 恢复任务");
  assert.equal(fuzzyHitlimit.changed, true);
  assert.equal(fuzzyHitlimit.line, "- HITLIMIT [#A] 恢复任务");
});
