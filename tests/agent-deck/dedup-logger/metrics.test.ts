import assert from "node:assert/strict";
import test from "node:test";

import type { CollectedSession } from "../../../src/agent-deck/collectors/collector-types.ts";
import {
  combineTaskSessionMetrics,
  computeAgentDeckDayMetrics,
  computeHourlyConcurrencyBuckets,
  computeSevenDayDeltaPercent,
  computeTokenCylinders,
  formatMetricTokens,
  mergeTimeIntervals,
  sumUnionMinutes,
} from "../../../src/core/metrics.ts";

test("interval-union duration, cache hit rate, cylinder gauge, compact tokens, and 7d delta are exact", () => {
  const base = Date.UTC(2026, 11, 1, 9, 0, 0);
  // Two overlapping 60m sessions: 09:00-10:00 and 09:30-10:30 -> union = 90m (NOT 120m!)
  const merged = mergeTimeIntervals([
    { startMs: base, endMs: base + 60 * 60_000 },
    { startMs: base + 30 * 60_000, endMs: base + 90 * 60_000 },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(sumUnionMinutes(merged), 90);

  assert.equal(computeTokenCylinders(null), 0);
  assert.equal(computeTokenCylinders(42_000), 1);
  assert.equal(computeTokenCylinders(350_000), 2);
  assert.equal(computeTokenCylinders(1_400_000), 3);
  assert.equal(computeTokenCylinders(5_000_000), 4);
  assert.equal(computeTokenCylinders(20_000_000), 5);
  assert.equal(computeTokenCylinders(8_800_000_000), 6);

  assert.equal(formatMetricTokens(42_000), "42k");
  assert.equal(formatMetricTokens(1_400_000), "1.4M");
  assert.equal(formatMetricTokens(8_800_000_000), "8.8B");
  assert.equal(formatMetricTokens(null), "用量未提供");

  assert.equal(computeSevenDayDeltaPercent(120, [100, 100, 100]), 20);
  assert.equal(computeSevenDayDeltaPercent(75, [100, 100]), -25);
  assert.equal(computeSevenDayDeltaPercent(60, [0, 0, 0]), null);
});

test("multi-session combiner and 24h concurrency buckets compute exact overlap minutes and peak concurrency", () => {
  const dayStart = new Date(2026, 11, 1, 0, 0, 0).getTime();
  const h = (hour: number, min = 0) => dayStart + (hour * 60 + min) * 60_000;

  const sessions: readonly CollectedSession[] = [
    {
      sessionId: "s1",
      provider: "claude",
      title: "Core",
      status: "running",
      startedAtEpochMs: h(10, 0),
      lastActiveAtEpochMs: h(10, 45),
      activeMinutes: 45,
      usage: { inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 300_000, totalTokens: 420_000 },
      rounds: [],
      toolCalls: [],
    },
    {
      sessionId: "s2",
      provider: "codex",
      title: "Tests",
      status: "waiting-reply",
      startedAtEpochMs: h(10, 15),
      lastActiveAtEpochMs: h(10, 50),
      activeMinutes: 35,
      usage: { inputTokens: 50_000, outputTokens: 10_000, totalTokens: 60_000 },
      rounds: [],
      toolCalls: [],
    },
    {
      // Back-to-back after s2 at 10:50..11:00 -> MUST NOT count as concurrent!
      sessionId: "s3",
      provider: "antigravity",
      title: "Docs",
      status: "completed",
      startedAtEpochMs: h(10, 50),
      lastActiveAtEpochMs: h(11, 0),
      activeMinutes: 10,
      usage: { totalTokens: 20_000 },
      rounds: [],
      toolCalls: [],
    },
  ];

  const combined = combineTaskSessionMetrics(sessions);
  assert.equal(combined.sessionCount, 3);
  assert.equal(combined.dedupActiveMinutes, 60); // 10:00..11:00 union
  assert.equal(combined.totalTokens, 500_000);
  assert.equal(combined.cacheHitRate, Number((300_000 / (150_000 + 300_000)).toFixed(4)));
  assert.equal(combined.tokenCylinders, 3);

  const buckets = computeHourlyConcurrencyBuckets(sessions, dayStart);
  assert.equal(buckets.length, 24);
  const hour10 = buckets[10]!;
  assert.equal(hour10.activeMinutes, 60);
  assert.equal(hour10.concurrentMinutes, 30); // 10:15..10:45 overlap
  assert.equal(hour10.peakConcurrency, 2);

  const dayMetrics = computeAgentDeckDayMetrics(sessions, {
    dayStartEpochMs: dayStart,
    previousSevenDayDailyMinutes: [40, 60, 80], // avg = 60 -> 0% delta
  });
  assert.equal(dayMetrics.dedupActiveMinutes, 60);
  assert.equal(dayMetrics.sevenDayDeltaPercent, 0);
  assert.equal(dayMetrics.runningCount, 1);
  assert.equal(dayMetrics.waitingCount, 1);
  assert.equal(dayMetrics.maxConcurrency, 2);
});
