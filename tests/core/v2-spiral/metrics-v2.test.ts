import assert from "node:assert/strict";
import test from "node:test";

import type { CollectedSession } from "../../../src/agent-deck/collectors/collector-types.ts";
import type { DeduplicatedSession } from "../../../src/core/dedup.ts";
import {
  buildSessionIndex,
  computeAgentDeckDayMetrics,
  computeFourteenDayHistory,
  computeSwimlaneTracks,
  resolveTaskSessions,
  type DayCollaborationMetrics,
} from "../../../src/core/metrics.ts";
import type { JournalTaskNode } from "../../../src/core/v2-types.ts";
import { parseJournalDocument } from "../../../src/workspace/journal-parser.ts";

function makeSession(
  overrides: Partial<DeduplicatedSession> & Pick<DeduplicatedSession, "sessionId" | "provider">,
): DeduplicatedSession {
  const baseStart = new Date(2026, 11, 1, 10, 0, 0).getTime();
  return Object.freeze({
    title: overrides.sessionId,
    status: "completed" as const,
    startedAtEpochMs: baseStart,
    lastActiveAtEpochMs: baseStart + 15 * 60_000,
    activeMinutes: 15,
    usage: {},
    rounds: [],
    toolCalls: [],
    subsessionCount: 0,
    mergedSourceSessionIds: Object.freeze([overrides.sessionId]),
    ...overrides,
  });
}

test("resolveTaskSessions aggregates multi-session links, subagents, tokens, and status priority", () => {
  const doc = parseJournalDocument(
    "2026-12-01.md",
    [
      "- TOREVIEW 给读书笔记 App 加全文搜索 ^t-search",
      "  - 🔗 [Claude: 主会话](agent-deck://session/claude/s-main)",
      "  - 🔗 [Codex: 补单测](agent-deck://session/codex/s-codex)",
    ].join("\n"),
  );
  const task: JournalTaskNode = doc.tasks[0]!;

  const sMain = makeSession({
    sessionId: "s-main",
    provider: "claude",
    status: "completed",
    lastActiveAtEpochMs: 1_000,
    usage: { totalTokens: 120_000 },
  });
  const sCodex = makeSession({
    sessionId: "s-codex",
    provider: "codex",
    status: "running",
    lastActiveAtEpochMs: 2_000,
    usage: { totalTokens: 80_000 },
  });
  const sub1 = makeSession({
    sessionId: "sub-1",
    provider: "claude",
    parentSessionId: "s-main",
    status: "completed",
    lastActiveAtEpochMs: 1_500,
    usage: { totalTokens: 42_000 },
  });
  const unrelated = makeSession({
    sessionId: "s-other",
    provider: "workbuddy",
    status: "waiting-reply",
    usage: { totalTokens: 999_000 },
  });

  // 1. running beats TOREVIEW & completed; subagents & tokens roll up cleanly
  const idxRunning = buildSessionIndex([sMain, sCodex, sub1, unrelated]);
  const resRunning = resolveTaskSessions(task, idxRunning);
  assert.equal(resRunning.matchedSessions.length, 2);
  assert.equal(resRunning.primarySession?.sessionId, "s-codex");
  assert.equal(resRunning.subagents.length, 1);
  assert.equal(resRunning.subagents[0]!.sessionId, "sub-1");
  assert.equal(resRunning.aggregatedTokens, 242_000);
  assert.equal(resRunning.aggregateStatus, "running");

  // 2. HITLIMIT beats running
  const sCodexHitLimit = makeSession({
    ...sCodex,
    status: "rate-limited",
  });
  const resHitLimit = resolveTaskSessions(task, buildSessionIndex([sMain, sCodexHitLimit, sub1]));
  assert.equal(resHitLimit.primarySession?.sessionId, "s-codex");
  assert.equal(resHitLimit.aggregateStatus, "HITLIMIT");

  // 3. NEEDOK? (including from a child subagent!) beats HITLIMIT
  const subWaiting = makeSession({
    ...sub1,
    status: "waiting-reply",
  });
  const resWaiting = resolveTaskSessions(task, buildSessionIndex([sMain, sCodexHitLimit, subWaiting]));
  assert.equal(resWaiting.aggregateStatus, "NEEDOK?");

  // 4. All sessions completed on a TOREVIEW task -> aggregateStatus === "TOREVIEW"
  const sCodexDone = makeSession({ ...sCodex, status: "completed" });
  const resReview = resolveTaskSessions(task, buildSessionIndex([sMain, sCodexDone, sub1]));
  assert.equal(resReview.aggregateStatus, "TOREVIEW");

  // 5. All sessions completed on a DONE task -> aggregateStatus === "completed"
  const doneDoc = parseJournalDocument(
    "2026-12-01.md",
    [
      "- DONE 19:50-20:40 给读书笔记 App 加全文搜索 ^t-done",
      "  - ⏱ 19:50–20:40 · 共 50m · 242k tok · [Claude](agent-deck://session/claude/s-main)",
    ].join("\n"),
  );
  const resDone = resolveTaskSessions(doneDoc.tasks[0]!, buildSessionIndex([sMain, sub1]));
  assert.equal(resDone.matchedSessions.length, 1);
  assert.equal(resDone.subagents.length, 1);
  assert.equal(resDone.aggregatedTokens, 162_000);
  assert.equal(resDone.aggregateStatus, "completed");

  // 6. Block-ID binding fallback & empty match returns null aggregateStatus
  const boundOnly = makeSession({
    sessionId: "s-bound",
    provider: "opencode",
    status: "running",
    boundBlockId: "t-search",
    boundNotePath: "2026-12-01.md",
  });
  const resBound = resolveTaskSessions(task, [boundOnly]);
  assert.equal(resBound.matchedSessions.length, 1);
  assert.equal(resBound.primarySession?.sessionId, "s-bound");
  assert.equal(resBound.aggregatedTokens, null);
  assert.equal(resBound.aggregateStatus, "running");

  const resEmpty = resolveTaskSessions(task, new Map());
  assert.equal(resEmpty.matchedSessions.length, 0);
  assert.equal(resEmpty.primarySession, undefined);
  assert.equal(resEmpty.aggregatedTokens, null);
  assert.equal(resEmpty.aggregateStatus, null);
});

test("DayCollaborationMetrics exposes totalCalls, totalPrompts, and hitLimitCount", () => {
  const dayStart = new Date(2026, 11, 1, 0, 0, 0).getTime();
  const h = (hour: number, min = 0) => dayStart + (hour * 60 + min) * 60_000;

  const sessions: readonly CollectedSession[] = [
    {
      sessionId: "s1",
      provider: "claude",
      title: "Explicit counters",
      status: "running",
      startedAtEpochMs: h(9, 0),
      lastActiveAtEpochMs: h(9, 30),
      activeMinutes: 30,
      usage: { totalTokens: 150_000 },
      toolCallCount: 42,
      userPromptCount: 7,
      rounds: [],
      toolCalls: [],
    },
    {
      sessionId: "s2",
      provider: "codex",
      title: "Progress counters",
      status: "rate-limited",
      startedAtEpochMs: h(10, 0),
      lastActiveAtEpochMs: h(10, 20),
      activeMinutes: 20,
      usage: { totalTokens: 60_000 },
      progress: {
        completedSteps: 3,
        totalSteps: 5,
        currentAction: "Running tests",
        toolCallCount: 18,
        userPromptCount: 3,
      },
      rounds: [],
      toolCalls: [],
    },
    {
      sessionId: "s3",
      provider: "workbuddy",
      title: "Fallback from toolCalls & rounds",
      status: "completed",
      startedAtEpochMs: h(11, 0),
      lastActiveAtEpochMs: h(11, 15),
      activeMinutes: 15,
      usage: { totalTokens: 20_000 },
      rounds: [
        {
          roundNumber: 1,
          userPrompt: "Analyze logs",
          taskSummary: "Analyze",
          conclusion: "Done",
          toolCalls: [{ name: "Read" }, { name: "Grep" }],
        },
        {
          roundNumber: 2,
          userPrompt: "Write patch",
          taskSummary: "Patch",
          conclusion: "Patched",
          toolCalls: [{ name: "Edit" }],
        },
      ],
      toolCalls: [{ name: "Read" }, { name: "Grep" }, { name: "Edit" }],
    },
  ];

  const metrics: DayCollaborationMetrics = computeAgentDeckDayMetrics(sessions, {
    dayStartEpochMs: dayStart,
  });
  assert.equal(metrics.totalCalls, 42 + 18 + 3);
  assert.equal(metrics.totalPrompts, 7 + 3 + 2);
  assert.equal(metrics.hitLimitCount, 1);
  assert.equal(metrics.runningCount, 1);
  const codexProvider = metrics.providers.find((p) => p.provider === "codex");
  assert.equal(codexProvider?.hitLimitCount, 1);
});

test("computeFourteenDayHistory returns 14 chronological days with per-provider stacked breakdown", () => {
  const mkDayMs = (day: number, hour: number, min = 0) =>
    new Date(2026, 10, day, hour, min, 0).getTime(); // Nov 2026 (month 10)

  const sessions: readonly CollectedSession[] = [
    // Nov 1 (outside 14-day window ending Nov 20 -> Nov 7..Nov 20)
    makeSession({
      sessionId: "old",
      provider: "claude",
      startedAtEpochMs: mkDayMs(1, 10, 0),
      lastActiveAtEpochMs: mkDayMs(1, 11, 0),
      activeMinutes: 60,
      usage: { totalTokens: 500_000 },
    }),
    // Nov 19: Claude 60m + Codex 30m overlapping 15m -> union 75m
    makeSession({
      sessionId: "n19-c",
      provider: "claude",
      startedAtEpochMs: mkDayMs(19, 10, 0),
      lastActiveAtEpochMs: mkDayMs(19, 11, 0),
      activeMinutes: 60,
      usage: { totalTokens: 200_000 },
    }),
    makeSession({
      sessionId: "n19-x",
      provider: "codex",
      startedAtEpochMs: mkDayMs(19, 10, 45),
      lastActiveAtEpochMs: mkDayMs(19, 11, 15),
      activeMinutes: 30,
      usage: { totalTokens: 100_000 },
    }),
    // Nov 20: WorkBuddy 25m
    makeSession({
      sessionId: "n20-w",
      provider: "workbuddy",
      startedAtEpochMs: mkDayMs(20, 14, 0),
      lastActiveAtEpochMs: mkDayMs(20, 14, 25),
      activeMinutes: 25,
      usage: { totalTokens: 50_000 },
    }),
  ];

  const history = computeFourteenDayHistory(sessions, "2026-11-20");
  assert.equal(history.length, 14);
  assert.equal(history[0]!.dateKey, "2026-11-07");
  assert.equal(history[13]!.dateKey, "2026-11-20");

  // Empty day check
  assert.equal(history[0]!.totalMinutes, 0);
  assert.equal(history[0]!.totalTokens, null);
  assert.deepEqual(history[0]!.byProvider, []);

  // Nov 19 stacked breakdown
  const nov19 = history[12]!;
  assert.equal(nov19.dateKey, "2026-11-19");
  assert.equal(nov19.totalMinutes, 75);
  assert.equal(nov19.totalTokens, 300_000);
  assert.equal(nov19.byProvider.length, 2);
  assert.equal(nov19.byProvider[0]!.provider, "claude");
  assert.equal(nov19.byProvider[0]!.activeMinutes, 60);
  assert.equal(nov19.byProvider[1]!.provider, "codex");
  assert.equal(nov19.byProvider[1]!.activeMinutes, 30);

  // Nov 20 + LogicalDate object input with custom day count
  const last7 = computeFourteenDayHistory(sessions, { year: 2026, month: 11, day: 20 }, 7);
  assert.equal(last7.length, 7);
  assert.equal(last7[0]!.dateKey, "2026-11-14");
  assert.equal(last7[6]!.totalMinutes, 25);
  assert.equal(last7[6]!.byProvider[0]!.provider, "workbuddy");
});

test("computeSwimlaneTracks produces normalized provider lanes + optional human row and merges <= 2m micro-gaps", () => {
  const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
  const atMin = (minutes: number) => dayStart + minutes * 60_000;

  const sessions: readonly CollectedSession[] = [
    // Claude: 09:00-09:30 and 09:32-10:00 (2m micro-gap -> merged into 1 visual segment 09:00-10:00, unionMinutes = 58!)
    makeSession({
      sessionId: "c1",
      provider: "claude",
      title: "Build index",
      startedAtEpochMs: atMin(9 * 60),
      lastActiveAtEpochMs: atMin(9 * 60 + 30),
      activeMinutes: 30,
      usage: { totalTokens: 100_000 },
    }),
    makeSession({
      sessionId: "c2",
      provider: "claude",
      title: "Refine index",
      startedAtEpochMs: atMin(9 * 60 + 32),
      lastActiveAtEpochMs: atMin(10 * 60),
      activeMinutes: 28,
      usage: { totalTokens: 80_000 },
    }),
    // Claude later: 11:00-11:20 (60m gap -> distinct segment)
    makeSession({
      sessionId: "c3",
      provider: "claude",
      title: "Docs",
      startedAtEpochMs: atMin(11 * 60),
      lastActiveAtEpochMs: atMin(11 * 60 + 20),
      activeMinutes: 20,
      usage: { totalTokens: 40_000 },
    }),
    // Codex: 10:00-10:30
    makeSession({
      sessionId: "x1",
      provider: "codex",
      title: "Tests",
      startedAtEpochMs: atMin(10 * 60),
      lastActiveAtEpochMs: atMin(10 * 60 + 30),
      activeMinutes: 30,
      usage: { totalTokens: 50_000 },
    }),
  ];

  const humanBlocks = [
    { id: "pomo-1", title: "Deep focus", startMinutes: 9 * 60, endMinutes: 9 * 60 + 25 },
    { id: "pomo-2", title: "Review", startMinutes: 9 * 60 + 26, endMinutes: 9 * 60 + 45 }, // 1m gap -> merged!
  ];

  const tracks = computeSwimlaneTracks(sessions, humanBlocks, {
    dayStartEpochMs: dayStart,
    startMinutes: 8 * 60, // 08:00
    endMinutes: 20 * 60,  // 20:00 (span = 720m)
  });

  assert.equal(tracks.length, 3);
  assert.equal(tracks[0]!.key, "claude");
  assert.equal(tracks[0]!.totalMinutes, 78); // 30 + 28 + 20 exact union minutes
  assert.equal(tracks[0]!.totalTokens, 220_000);
  assert.equal(tracks[0]!.segments.length, 2); // micro-gap merged into 2 visual segments!
  assert.equal(tracks[0]!.segments[0]!.startMinutes, 9 * 60);
  assert.equal(tracks[0]!.segments[0]!.endMinutes, 10 * 60);
  assert.deepEqual(tracks[0]!.segments[0]!.sessionIds, ["c1", "c2"]);
  assert.ok(Math.abs(tracks[0]!.segments[0]!.startRatio - 60 / 720) < 1e-6);
  assert.ok(Math.abs(tracks[0]!.segments[0]!.widthRatio - 60 / 720) < 1e-6);

  assert.equal(tracks[1]!.key, "codex");
  assert.equal(tracks[1]!.totalMinutes, 30);
  assert.equal(tracks[1]!.segments.length, 1);

  // Human lane is placed last when present
  assert.equal(tracks[2]!.key, "human");
  assert.equal(tracks[2]!.kind, "human");
  assert.equal(tracks[2]!.totalMinutes, 44); // 25 + 19 exact union
  assert.equal(tracks[2]!.segments.length, 1); // 1m gap merged into 1 bar (09:00..09:45)
  assert.equal(tracks[2]!.segments[0]!.startMinutes, 9 * 60);
  assert.equal(tracks[2]!.segments[0]!.endMinutes, 9 * 60 + 45);

  // Without human blocks, human row is omitted
  const noHuman = computeSwimlaneTracks(sessions, [], {
    dayStartEpochMs: dayStart,
    startMinutes: 8 * 60,
    endMinutes: 20 * 60,
  });
  assert.equal(noHuman.length, 2);
  assert.equal(noHuman.some((t) => t.key === "human"), false);
});

test("back-to-back intervals keep peakConcurrency=1, idle intermediate days stay null, and swimlane segments ending at dayEndEpochMs survive", () => {
  const dayStart = Date.UTC(2026, 11, 1, 0, 0, 0);
  const dayEnd = Date.UTC(2026, 11, 2, 0, 0, 0);
  const atMin = (minutes: number) => dayStart + minutes * 60_000;

  // 1. Touching intervals [10:00..10:30] and [10:30..11:00] must NOT inflate peakConcurrency to 2
  const touching: readonly CollectedSession[] = [
    makeSession({
      sessionId: "touch-1",
      provider: "claude",
      startedAtEpochMs: atMin(10 * 60),
      lastActiveAtEpochMs: atMin(10 * 60 + 30),
      activeMinutes: 30,
      usage: { totalTokens: 10_000 },
    }),
    makeSession({
      sessionId: "touch-2",
      provider: "codex",
      startedAtEpochMs: atMin(10 * 60 + 30),
      lastActiveAtEpochMs: atMin(11 * 60),
      activeMinutes: 30,
      usage: { totalTokens: 20_000 },
    }),
  ];
  const touchMetrics = computeAgentDeckDayMetrics(touching, {
    dayStartEpochMs: dayStart,
    dayEndEpochMs: dayEnd,
    hourOfEpochMs: (ms) => new Date(ms).getUTCHours(),
  });
  assert.equal(touchMetrics.maxConcurrency, 1);
  assert.equal(touchMetrics.hourlyBuckets[10]!.peakConcurrency, 1);
  assert.equal(touchMetrics.hourlyBuckets[10]!.concurrentMinutes, 0);
  assert.equal(touchMetrics.hourlyBuckets[10]!.activeMinutes, 60);

  // 2. Multi-burst session (Nov 27 + Dec 1) must report sessionCount=0 and totalTokens=null on idle day Nov 29
  const multiBurst = makeSession({
    sessionId: "multi-burst",
    provider: "claude",
    startedAtEpochMs: Date.UTC(2026, 10, 27, 9, 0),
    lastActiveAtEpochMs: Date.UTC(2026, 11, 1, 10, 15),
    activeMinutes: 25,
    intervals: [
      { startMs: Date.UTC(2026, 10, 27, 9, 0), endMs: Date.UTC(2026, 10, 27, 9, 10) },
      { startMs: Date.UTC(2026, 11, 1, 10, 0), endMs: Date.UTC(2026, 11, 1, 10, 15) },
    ],
    usage: { totalTokens: 50_000 },
  });
  const idleDay = computeAgentDeckDayMetrics([multiBurst], {
    dayStartEpochMs: Date.UTC(2026, 10, 29, 0, 0),
    dayEndEpochMs: Date.UTC(2026, 10, 30, 0, 0),
  });
  assert.equal(idleDay.sessionCount, 0);
  assert.equal(idleDay.dedupActiveMinutes, 0);
  assert.equal(idleDay.totalTokens, null);

  // 3. Session ending at exact midnight [Nov 30 23:30 .. Dec 1 00:00] must not spill onto Dec 1
  const exactMidnight = makeSession({
    sessionId: "exact-midnight",
    provider: "claude",
    startedAtEpochMs: dayStart - 30 * 60_000,
    lastActiveAtEpochMs: dayStart,
    activeMinutes: 30,
    usage: { totalTokens: 12_000 },
  });
  const nextDay = computeAgentDeckDayMetrics([exactMidnight], {
    dayStartEpochMs: dayStart,
    dayEndEpochMs: dayEnd,
  });
  assert.equal(nextDay.sessionCount, 0);
  assert.equal(nextDay.totalTokens, null);

  // 4. Swimlane segment running right up to dayEndEpochMs (e.g. 23:00..24:00) must NOT be dropped
  const lateSession = makeSession({
    sessionId: "late-midnight",
    provider: "claude",
    startedAtEpochMs: atMin(23 * 60),
    lastActiveAtEpochMs: dayEnd,
    activeMinutes: 60,
    usage: { totalTokens: 30_000 },
  });
  const lateTracks = computeSwimlaneTracks([lateSession], [], {
    dayStartEpochMs: dayStart,
    dayEndEpochMs: dayEnd,
    startMinutes: 0,
    endMinutes: 1440,
    epochMsToMinute: (ms) => {
      const d = new Date(ms);
      return d.getUTCHours() * 60 + d.getUTCMinutes();
    },
  });
  assert.equal(lateTracks.length, 1);
  assert.equal(lateTracks[0]!.segments[0]!.startMinutes, 23 * 60);
  assert.equal(lateTracks[0]!.segments[0]!.endMinutes, 24 * 60);
});
