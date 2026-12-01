import type { CollectedSession } from "../agent-deck/collectors/collector-types";
import type { AgentProviderId } from "./v2-types";

export interface TimeRangeInterval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface ProviderMetricSummary {
  readonly provider: AgentProviderId;
  readonly sessionCount: number;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly dedupActiveMinutes: number;
  readonly totalTokens: number | null;
}

export interface CombinedTaskMetrics {
  readonly sessionCount: number;
  readonly dedupActiveMinutes: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly totalTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly tokenCylinders: number;
  readonly providers: readonly ProviderMetricSummary[];
}

export interface HourlyConcurrencyBucket {
  readonly hour: number;
  readonly activeMinutes: number;
  readonly concurrentMinutes: number;
  readonly peakConcurrency: number;
  readonly providers: readonly AgentProviderId[];
}

export interface AgentDeckDayMetrics {
  readonly dedupActiveMinutes: number;
  readonly sevenDayDeltaPercent: number | null;
  readonly totalTokens: number | null;
  readonly tokenCylinders: number;
  readonly sessionCount: number;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly maxConcurrency: number;
  readonly providers: readonly ProviderMetricSummary[];
  readonly hourlyBuckets: readonly HourlyConcurrencyBucket[];
}

const EMPTY_INTERVALS: readonly TimeRangeInterval[] = Object.freeze([]);
const EMPTY_PROVIDERS: readonly ProviderMetricSummary[] = Object.freeze([]);
const EMPTY_PROVIDER_IDS: readonly AgentProviderId[] = Object.freeze([]);
const EMPTY_HOURLY_BUCKETS: readonly HourlyConcurrencyBucket[] = Object.freeze([]);
const ZERO_HOURLY_BUCKETS: readonly HourlyConcurrencyBucket[] = Object.freeze(
  Array.from({ length: 24 }, (_, hour) =>
    Object.freeze({
      hour,
      activeMinutes: 0,
      concurrentMinutes: 0,
      peakConcurrency: 0,
      providers: EMPTY_PROVIDER_IDS,
    }),
  ),
);
const EMPTY_COMBINED_METRICS: CombinedTaskMetrics = Object.freeze({
  sessionCount: 0,
  dedupActiveMinutes: 0,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  totalTokens: null,
  cacheHitRate: null,
  tokenCylinders: 0,
  providers: EMPTY_PROVIDERS,
});

/**
 * Merges overlapping or adjacent `[startMs, endMs]` intervals into disjoint sorted ranges.
 */
export function mergeTimeIntervals(
  intervals: readonly TimeRangeInterval[],
): readonly TimeRangeInterval[] {
  if (intervals.length === 0) return EMPTY_INTERVALS;
  if (intervals.length === 1) {
    const only = intervals[0]!;
    if (!Number.isFinite(only.startMs) || !Number.isFinite(only.endMs) || only.endMs <= only.startMs) {
      return EMPTY_INTERVALS;
    }
    return Object.freeze([Object.freeze({ startMs: only.startMs, endMs: only.endMs })]);
  }
  const valid: TimeRangeInterval[] = [];
  for (let i = 0; i < intervals.length; i += 1) {
    const item = intervals[i]!;
    if (Number.isFinite(item.startMs) && Number.isFinite(item.endMs) && item.endMs > item.startMs) {
      valid.push(item);
    }
  }
  if (valid.length === 0) return EMPTY_INTERVALS;
  valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const merged: Array<{ startMs: number; endMs: number }> = [];
  let lastStart = valid[0]!.startMs;
  let lastEnd = valid[0]!.endMs;
  for (let i = 1; i < valid.length; i += 1) {
    const current = valid[i]!;
    if (current.startMs <= lastEnd) {
      if (current.endMs > lastEnd) lastEnd = current.endMs;
    } else {
      merged.push(Object.freeze({ startMs: lastStart, endMs: lastEnd }));
      lastStart = current.startMs;
      lastEnd = current.endMs;
    }
  }
  merged.push(Object.freeze({ startMs: lastStart, endMs: lastEnd }));
  return Object.freeze(merged);
}

/**
 * Sums deduplicated interval-union duration in minutes (rounded to nearest minute, >= 0).
 */
export function sumUnionMinutes(intervals: readonly TimeRangeInterval[]): number {
  if (intervals.length === 0) return 0;
  if (intervals.length === 1) {
    const only = intervals[0]!;
    if (!Number.isFinite(only.startMs) || !Number.isFinite(only.endMs) || only.endMs <= only.startMs) {
      return 0;
    }
    return Math.round((only.endMs - only.startMs) / 60_000);
  }
  const merged = mergeTimeIntervals(intervals);
  let totalMs = 0;
  for (let i = 0; i < merged.length; i += 1) {
    totalMs += merged[i]!.endMs - merged[i]!.startMs;
  }
  return Math.round(totalMs / 60_000);
}

export function extractSessionIntervals(session: CollectedSession): readonly TimeRangeInterval[] {
  if (session.intervals && session.intervals.length > 0) {
    return mergeTimeIntervals(session.intervals);
  }
  const roundIntervals: TimeRangeInterval[] = [];
  for (const round of session.rounds) {
    if (
      round.startedAtEpochMs !== undefined
      && round.endedAtEpochMs !== undefined
      && round.endedAtEpochMs > round.startedAtEpochMs
    ) {
      roundIntervals.push({ startMs: round.startedAtEpochMs, endMs: round.endedAtEpochMs });
    }
  }
  if (roundIntervals.length > 0) return mergeTimeIntervals(roundIntervals);
  if (session.activeMinutes > 0) {
    const activeMs = session.activeMinutes * 60_000;
    if (session.lastActiveAtEpochMs > session.startedAtEpochMs) {
      const rawSpanMs = session.lastActiveAtEpochMs - session.startedAtEpochMs;
      // Avoid counting multi-hour idle gaps as active duration when activeMinutes is strictly smaller;
      // anchor capped intervals at the recent end (`lastActiveAtEpochMs - activeMs`) so today's activity is preserved.
      const startMs =
        rawSpanMs > activeMs
          ? Math.max(session.startedAtEpochMs, session.lastActiveAtEpochMs - activeMs)
          : session.startedAtEpochMs;
      return [{ startMs, endMs: session.lastActiveAtEpochMs }];
    }
    return [{ startMs: session.startedAtEpochMs, endMs: session.startedAtEpochMs + activeMs }];
  }
  if (session.lastActiveAtEpochMs > session.startedAtEpochMs) {
    return [{ startMs: session.startedAtEpochMs, endMs: session.lastActiveAtEpochMs }];
  }
  return [];
}

function clipIntervalsToWindow(
  intervals: readonly TimeRangeInterval[],
  window?: TimeRangeInterval,
): readonly TimeRangeInterval[] {
  if (!window) return intervals;
  const clipped: TimeRangeInterval[] = [];
  for (const iv of intervals) {
    const startMs = Math.max(window.startMs, iv.startMs);
    const endMs = Math.min(window.endMs, iv.endMs);
    if (endMs > startMs) clipped.push({ startMs, endMs });
  }
  return clipped;
}

function sumSortedDisjointMs(intervals: readonly TimeRangeInterval[]): number {
  let totalMs = 0;
  for (let i = 0; i < intervals.length; i += 1) {
    const iv = intervals[i]!;
    if (iv.endMs > iv.startMs) totalMs += iv.endMs - iv.startMs;
  }
  return totalMs;
}

function sessionWindowTokenFraction(
  session: CollectedSession,
  rawIntervals: readonly TimeRangeInterval[],
  clippedIntervals: readonly TimeRangeInterval[],
  window?: TimeRangeInterval,
): number {
  if (!window) return 1;
  const totalMs = sumSortedDisjointMs(rawIntervals);
  if (totalMs <= 0) {
    return session.lastActiveAtEpochMs >= window.startMs && session.lastActiveAtEpochMs < window.endMs ? 1 : 0;
  }
  const clippedMs = sumSortedDisjointMs(clippedIntervals);
  if (clippedMs >= totalMs) return 1;
  return Math.max(0, Math.min(1, clippedMs / totalMs));
}

function resolvedSessionTotalTokens(session: CollectedSession): number | null {
  const { totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = session.usage;
  if (totalTokens !== undefined && Number.isFinite(totalTokens)) return totalTokens;
  let hasUsagePart = false;
  let usageSum = 0;
  if (inputTokens !== undefined && Number.isFinite(inputTokens)) {
    hasUsagePart = true;
    usageSum += inputTokens;
  }
  if (outputTokens !== undefined && Number.isFinite(outputTokens)) {
    hasUsagePart = true;
    usageSum += outputTokens;
  }
  if (cacheReadTokens !== undefined && Number.isFinite(cacheReadTokens)) {
    hasUsagePart = true;
    usageSum += cacheReadTokens;
  }
  if (cacheWriteTokens !== undefined && Number.isFinite(cacheWriteTokens)) {
    hasUsagePart = true;
    usageSum += cacheWriteTokens;
  }
  if (hasUsagePart) return usageSum;
  let hasRoundTokens = false;
  let roundSum = 0;
  for (let i = 0; i < session.rounds.length; i += 1) {
    const tokens = session.rounds[i]!.tokens;
    if (tokens !== undefined && Number.isFinite(tokens)) {
      hasRoundTokens = true;
      roundSum += tokens;
    }
  }
  return hasRoundTokens ? roundSum : null;
}

/**
 * Token cylinder gauge count (`0..6`) proportional to token magnitude:
 * 0 = none/unavailable, 1 = <100k, 2 = <500k, 3 = <2M, 4 = <10M, 5 = <50M, 6 = >=50M.
 */
export function computeTokenCylinders(totalTokens: number | null): number {
  if (totalTokens === null || !Number.isFinite(totalTokens) || totalTokens <= 0) return 0;
  if (totalTokens < 100_000) return 1;
  if (totalTokens < 500_000) return 2;
  if (totalTokens < 2_000_000) return 3;
  if (totalTokens < 10_000_000) return 4;
  if (totalTokens < 50_000_000) return 5;
  return 6;
}

/**
 * Compact human-readable token formatter (`42k`, `1.4M`, `8.8B`, or `用量未提供`).
 */
export function formatMetricTokens(
  totalTokens: number | null,
  unavailableLabel = "用量未提供",
): string {
  if (totalTokens === null || !Number.isFinite(totalTokens)) return unavailableLabel;
  if (totalTokens >= 1_000_000_000) return `${(totalTokens / 1_000_000_000).toFixed(1)}B`;
  if (totalTokens >= 1_000_000) return `${(totalTokens / 1_000_000).toFixed(1)}M`;
  if (totalTokens >= 1_000) return `${Math.round(totalTokens / 1_000)}k`;
  return String(Math.round(totalTokens));
}

/**
 * Compares today's active collaboration minutes against the rolling 7-day average (`较 7 日均 ±X%`).
 * Returns `null` when prior 7-day history has zero baseline activity.
 */
export function computeSevenDayDeltaPercent(
  todayMinutes: number,
  previousSevenDayDailyMinutes: readonly number[],
): number | null {
  const validDays = previousSevenDayDailyMinutes.filter((m) => Number.isFinite(m) && m > 0);
  if (validDays.length === 0) return null;
  const average = validDays.reduce((sum, m) => sum + m, 0) / validDays.length;
  if (average <= 0) return null;
  return Math.round(((todayMinutes - average) / average) * 100);
}

export interface CombineMetricsOptions {
  readonly window?: TimeRangeInterval;
  readonly intervalCache?: ReadonlyMap<CollectedSession, readonly TimeRangeInterval[]>;
}

/**
 * Combines deduplicated duration, token totals, cache hit rate, cylinder count,
 * and per-provider breakdown across multiple sessions attached to a task or day.
 * When `options.window` is provided, intervals are clipped strictly to `[startMs, endMs]`
 * and cross-boundary session tokens are attributed proportionally to clipped active time.
 */
export function combineTaskSessionMetrics(
  sessions: readonly CollectedSession[],
  options: CombineMetricsOptions = {},
): CombinedTaskMetrics {
  if (sessions.length === 0) return EMPTY_COMBINED_METRICS;

  const window = options.window;
  const intervalCache = options.intervalCache;

  const allIntervals: TimeRangeInterval[] = [];
  let hasInput = false;
  let hasOutput = false;
  let hasCacheRead = false;
  let hasCacheWrite = false;
  let hasTotal = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalTokens = 0;

  interface MutableProviderAcc {
    sessionCount: number;
    runningCount: number;
    waitingCount: number;
    hasTokens: boolean;
    tokens: number;
    readonly intervals: TimeRangeInterval[];
  }
  const byProvider = new Map<AgentProviderId, MutableProviderAcc>();

  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    const raw = intervalCache?.get(session) ?? extractSessionIntervals(session);
    const clipped = clipIntervalsToWindow(raw, window);
    const fraction = sessionWindowTokenFraction(session, raw, clipped, window);

    for (let j = 0; j < clipped.length; j += 1) {
      allIntervals.push(clipped[j]!);
    }

    let acc = byProvider.get(session.provider);
    if (!acc) {
      acc = {
        sessionCount: 0,
        runningCount: 0,
        waitingCount: 0,
        hasTokens: false,
        tokens: 0,
        intervals: [],
      };
      byProvider.set(session.provider, acc);
    }
    acc.sessionCount += 1;
    if (session.status === "running") acc.runningCount += 1;
    if (session.status === "waiting-reply") acc.waitingCount += 1;
    for (let j = 0; j < clipped.length; j += 1) {
      acc.intervals.push(clipped[j]!);
    }

    if (session.usage.inputTokens !== undefined && Number.isFinite(session.usage.inputTokens)) {
      hasInput = true;
      inputTokens += Math.round(session.usage.inputTokens * fraction);
    }
    if (session.usage.outputTokens !== undefined && Number.isFinite(session.usage.outputTokens)) {
      hasOutput = true;
      outputTokens += Math.round(session.usage.outputTokens * fraction);
    }
    if (session.usage.cacheReadTokens !== undefined && Number.isFinite(session.usage.cacheReadTokens)) {
      hasCacheRead = true;
      cacheReadTokens += Math.round(session.usage.cacheReadTokens * fraction);
    }
    if (session.usage.cacheWriteTokens !== undefined && Number.isFinite(session.usage.cacheWriteTokens)) {
      hasCacheWrite = true;
      cacheWriteTokens += Math.round(session.usage.cacheWriteTokens * fraction);
    }
    const resolvedTotal = resolvedSessionTotalTokens(session);
    if (resolvedTotal !== null) {
      const scaledTotal = Math.round(resolvedTotal * fraction);
      hasTotal = true;
      totalTokens += scaledTotal;
      acc.hasTokens = true;
      acc.tokens += scaledTotal;
    }
  }

  const dedupActiveMinutes = sumUnionMinutes(allIntervals);
  const cacheDenominator = (hasInput ? inputTokens : 0) + (hasCacheRead ? cacheReadTokens : 0);
  const cacheHitRate =
    hasCacheRead && cacheDenominator > 0
      ? Number((cacheReadTokens / cacheDenominator).toFixed(4))
      : null;

  const providers: ProviderMetricSummary[] = [];
  const singleProvider = byProvider.size === 1;
  for (const [provider, acc] of byProvider.entries()) {
    providers.push(
      Object.freeze({
        provider,
        sessionCount: acc.sessionCount,
        runningCount: acc.runningCount,
        waitingCount: acc.waitingCount,
        dedupActiveMinutes: singleProvider ? dedupActiveMinutes : sumUnionMinutes(acc.intervals),
        totalTokens: acc.hasTokens ? acc.tokens : null,
      }),
    );
  }
  if (providers.length > 1) {
    providers.sort(
      (a, b) => b.dedupActiveMinutes - a.dedupActiveMinutes || a.provider.localeCompare(b.provider),
    );
  }

  const finalTotal = hasTotal ? totalTokens : null;
  return Object.freeze({
    sessionCount: sessions.length,
    dedupActiveMinutes,
    inputTokens: hasInput ? inputTokens : null,
    outputTokens: hasOutput ? outputTokens : null,
    cacheReadTokens: hasCacheRead ? cacheReadTokens : null,
    cacheWriteTokens: hasCacheWrite ? cacheWriteTokens : null,
    totalTokens: finalTotal,
    cacheHitRate,
    tokenCylinders: computeTokenCylinders(finalTotal),
    providers: Object.freeze(providers),
  });
}

function sweepWindowStats(
  intervals: readonly TimeRangeInterval[],
): Readonly<{ activeMs: number; concurrentMs: number; peakConcurrency: number }> {
  if (intervals.length === 0) {
    return Object.freeze({ activeMs: 0, concurrentMs: 0, peakConcurrency: 0 });
  }
  if (intervals.length === 1) {
    const only = intervals[0]!;
    const activeMs = Math.max(0, only.endMs - only.startMs);
    return { activeMs, concurrentMs: 0, peakConcurrency: activeMs > 0 ? 1 : 0 };
  }
  const events: Array<{ readonly ts: number; readonly delta: 1 | -1 }> = [];
  for (const interval of intervals) {
    if (interval.endMs <= interval.startMs) continue;
    events.push({ ts: interval.startMs, delta: 1 });
    events.push({ ts: interval.endMs, delta: -1 });
  }
  // Process ends (-1) before starts (+1) at exact same timestamp so back-to-back spans don't inflate concurrency
  events.sort((a, b) => a.ts - b.ts || a.delta - b.delta);

  let active = 0;
  let peakConcurrency = 0;
  let activeMs = 0;
  let concurrentMs = 0;
  let lastTs = events[0]?.ts ?? 0;

  for (const event of events) {
    const dt = event.ts - lastTs;
    if (dt > 0) {
      if (active >= 1) activeMs += dt;
      if (active >= 2) concurrentMs += dt;
    }
    active += event.delta;
    if (active > peakConcurrency) peakConcurrency = active;
    lastTs = event.ts;
  }

  return Object.freeze({ activeMs, concurrentMs, peakConcurrency });
}

/**
 * Computes 24 hourly stacked concurrency buckets (`0..23`) for a calendar/logical day:
 * - `activeMinutes`: union active duration within the hour.
 * - `concurrentMinutes`: minutes within the hour where `>= 2` sessions ran simultaneously.
 * - `peakConcurrency`: maximum simultaneous sessions in that hour.
 */
export function computeHourlyConcurrencyBuckets(
  sessions: readonly CollectedSession[],
  dayStartEpochMs: number,
  dayEndEpochMs = dayStartEpochMs + 24 * 3_600_000,
  hourOfEpochMs: (epochMs: number) => number = (ms) => new Date(ms).getHours(),
  intervalCache?: ReadonlyMap<CollectedSession, readonly TimeRangeInterval[]>,
): readonly HourlyConcurrencyBucket[] {
  if (sessions.length === 0) return ZERO_HOURLY_BUCKETS;

  const safeEnd = Math.max(dayStartEpochMs + 3_600_000, dayEndEpochMs);
  const slotCount = Math.ceil((safeEnd - dayStartEpochMs) / 3_600_000);
  const slotClipped: Array<TimeRangeInterval[] | undefined> = new Array(slotCount);
  const slotProviders: Array<Set<AgentProviderId> | undefined> = new Array(slotCount);

  for (let sIdx = 0; sIdx < sessions.length; sIdx += 1) {
    const session = sessions[sIdx]!;
    const intervals = intervalCache?.get(session) ?? extractSessionIntervals(session);
    for (let ivIdx = 0; ivIdx < intervals.length; ivIdx += 1) {
      const iv = intervals[ivIdx]!;
      const clippedStart = Math.max(dayStartEpochMs, iv.startMs);
      const clippedEnd = Math.min(safeEnd, iv.endMs);
      if (clippedEnd <= clippedStart) continue;
      const firstSlot = Math.floor((clippedStart - dayStartEpochMs) / 3_600_000);
      const lastSlot = Math.min(
        slotCount - 1,
        Math.floor((clippedEnd - 1 - dayStartEpochMs) / 3_600_000),
      );
      for (let slot = firstSlot; slot <= lastSlot; slot += 1) {
        const hourStart = dayStartEpochMs + slot * 3_600_000;
        const hourEnd = Math.min(safeEnd, hourStart + 3_600_000);
        const segStart = Math.max(hourStart, clippedStart);
        const segEnd = Math.min(hourEnd, clippedEnd);
        if (segEnd <= segStart) continue;
        let list = slotClipped[slot];
        if (!list) {
          list = [];
          slotClipped[slot] = list;
        }
        list.push({ startMs: segStart, endMs: segEnd });
        let pSet = slotProviders[slot];
        if (!pSet) {
          pSet = new Set<AgentProviderId>();
          slotProviders[slot] = pSet;
        }
        pSet.add(session.provider);
      }
    }
  }

  const byHour = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    activeMs: 0,
    concurrentMs: 0,
    peakConcurrency: 0,
    providers: undefined as Set<AgentProviderId> | undefined,
  }));

  for (let slot = 0; slot < slotCount; slot += 1) {
    const clipped = slotClipped[slot];
    if (!clipped || clipped.length === 0) continue;
    const hourStart = dayStartEpochMs + slot * 3_600_000;
    const wallHour = ((Math.floor(hourOfEpochMs(hourStart)) % 24) + 24) % 24;
    const target = byHour[wallHour]!;
    const stats = sweepWindowStats(clipped);
    target.activeMs += stats.activeMs;
    target.concurrentMs += stats.concurrentMs;
    if (stats.peakConcurrency > target.peakConcurrency) {
      target.peakConcurrency = stats.peakConcurrency;
    }
    const pSet = slotProviders[slot];
    if (pSet) {
      if (!target.providers) {
        target.providers = new Set(pSet);
      } else {
        for (const p of pSet) target.providers.add(p);
      }
    }
  }

  return Object.freeze(
    byHour.map((h) =>
      Object.freeze({
        hour: h.hour,
        activeMinutes: Math.round(h.activeMs / 60_000),
        concurrentMinutes: Math.round(h.concurrentMs / 60_000),
        peakConcurrency: h.peakConcurrency,
        providers: h.providers ? Object.freeze([...h.providers].sort()) : EMPTY_PROVIDER_IDS,
      }),
    ),
  );
}

export interface WindowMetricsSummary {
  readonly dedupActiveMinutes: number;
  readonly totalTokens: number | null;
}

/**
 * Lightweight single-session metrics clipped to `window` (avoids per-provider Maps & frozen summaries).
 */
export function summarizeSingleSessionWindow(
  session: CollectedSession,
  window: TimeRangeInterval,
  intervalCache?: ReadonlyMap<CollectedSession, readonly TimeRangeInterval[]>,
): WindowMetricsSummary {
  const raw = intervalCache?.get(session) ?? extractSessionIntervals(session);
  const clipped = clipIntervalsToWindow(raw, window);
  const clippedMs = sumSortedDisjointMs(clipped);
  const dedupActiveMinutes = clippedMs > 0 ? Math.round(clippedMs / 60_000) : 0;
  const resolvedTotal = resolvedSessionTotalTokens(session);
  if (resolvedTotal === null) {
    return { dedupActiveMinutes, totalTokens: null };
  }
  const fraction = sessionWindowTokenFraction(session, raw, clipped, window);
  return {
    dedupActiveMinutes,
    totalTokens: Math.round(resolvedTotal * fraction),
  };
}

/**
 * Lightweight multi-session metrics clipped to `window` when only `dedupActiveMinutes` & `totalTokens` are needed.
 */
export function summarizeWindowMetrics(
  sessions: readonly CollectedSession[],
  window: TimeRangeInterval,
  intervalCache?: ReadonlyMap<CollectedSession, readonly TimeRangeInterval[]>,
): WindowMetricsSummary {
  if (sessions.length === 0) return { dedupActiveMinutes: 0, totalTokens: null };
  if (sessions.length === 1) {
    return summarizeSingleSessionWindow(sessions[0]!, window, intervalCache);
  }
  const allIntervals: TimeRangeInterval[] = [];
  let hasTotal = false;
  let totalTokens = 0;
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    const raw = intervalCache?.get(session) ?? extractSessionIntervals(session);
    const clipped = clipIntervalsToWindow(raw, window);
    for (let j = 0; j < clipped.length; j += 1) {
      allIntervals.push(clipped[j]!);
    }
    const resolvedTotal = resolvedSessionTotalTokens(session);
    if (resolvedTotal !== null) {
      const fraction = sessionWindowTokenFraction(session, raw, clipped, window);
      hasTotal = true;
      totalTokens += Math.round(resolvedTotal * fraction);
    }
  }
  return {
    dedupActiveMinutes: sumUnionMinutes(allIntervals),
    totalTokens: hasTotal ? totalTokens : null,
  };
}

export interface MutableHourlyConcurrencyAccumulator {
  readonly hour: number;
  activeMinutes: number;
  concurrentMinutes: number;
  peakConcurrency: number;
  readonly providers: Set<AgentProviderId>;
}

/**
 * Accumulates one calendar/logical day's hourly concurrency directly into a 24-element accumulator
 * without allocating 24 intermediate frozen `HourlyConcurrencyBucket` objects per day.
 */
export function accumulateDayHourlyConcurrency(
  sessions: readonly CollectedSession[],
  dayStartEpochMs: number,
  dayEndEpochMs: number,
  targetByHour: readonly MutableHourlyConcurrencyAccumulator[],
  hourOfEpochMs: (epochMs: number) => number = (ms) => new Date(ms).getHours(),
  intervalCache?: ReadonlyMap<CollectedSession, readonly TimeRangeInterval[]>,
): void {
  if (sessions.length === 0) return;
  const safeEnd = Math.max(dayStartEpochMs + 3_600_000, dayEndEpochMs);
  const slotCount = Math.ceil((safeEnd - dayStartEpochMs) / 3_600_000);
  const slotClipped: Array<TimeRangeInterval[] | undefined> = new Array(slotCount);
  const slotProviders: Array<Set<AgentProviderId> | undefined> = new Array(slotCount);

  for (let sIdx = 0; sIdx < sessions.length; sIdx += 1) {
    const session = sessions[sIdx]!;
    const intervals = intervalCache?.get(session) ?? extractSessionIntervals(session);
    for (let ivIdx = 0; ivIdx < intervals.length; ivIdx += 1) {
      const iv = intervals[ivIdx]!;
      const clippedStart = Math.max(dayStartEpochMs, iv.startMs);
      const clippedEnd = Math.min(safeEnd, iv.endMs);
      if (clippedEnd <= clippedStart) continue;
      const firstSlot = Math.floor((clippedStart - dayStartEpochMs) / 3_600_000);
      const lastSlot = Math.min(
        slotCount - 1,
        Math.floor((clippedEnd - 1 - dayStartEpochMs) / 3_600_000),
      );
      for (let slot = firstSlot; slot <= lastSlot; slot += 1) {
        const hourStart = dayStartEpochMs + slot * 3_600_000;
        const hourEnd = Math.min(safeEnd, hourStart + 3_600_000);
        const segStart = Math.max(hourStart, clippedStart);
        const segEnd = Math.min(hourEnd, clippedEnd);
        if (segEnd <= segStart) continue;
        let list = slotClipped[slot];
        if (!list) {
          list = [];
          slotClipped[slot] = list;
        }
        list.push({ startMs: segStart, endMs: segEnd });
        let pSet = slotProviders[slot];
        if (!pSet) {
          pSet = new Set<AgentProviderId>();
          slotProviders[slot] = pSet;
        }
        pSet.add(session.provider);
      }
    }
  }

  // On a 25-hour DST fall-back day, two distinct slots can map to the same wallHour;
  // accumulate raw ms per wallHour within the day before rounding to minutes to preserve exact parity.
  let hasDupWallHour = slotCount > 24;
  if (!hasDupWallHour) {
    for (let slot = 0; slot < slotCount; slot += 1) {
      const clipped = slotClipped[slot];
      if (!clipped || clipped.length === 0) continue;
      const hourStart = dayStartEpochMs + slot * 3_600_000;
      const wallHour = ((Math.floor(hourOfEpochMs(hourStart)) % 24) + 24) % 24;
      const stats = sweepWindowStats(clipped);
      const target = targetByHour[wallHour]!;
      target.activeMinutes += Math.round(stats.activeMs / 60_000);
      target.concurrentMinutes += Math.round(stats.concurrentMs / 60_000);
      if (stats.peakConcurrency > target.peakConcurrency) {
        target.peakConcurrency = stats.peakConcurrency;
      }
      const pSet = slotProviders[slot];
      if (pSet) {
        for (const p of pSet) target.providers.add(p);
      }
    }
    return;
  }

  const dayBuckets = computeHourlyConcurrencyBuckets(
    sessions,
    dayStartEpochMs,
    dayEndEpochMs,
    hourOfEpochMs,
    intervalCache,
  );
  for (let h = 0; h < dayBuckets.length; h += 1) {
    const b = dayBuckets[h]!;
    if (b.activeMinutes === 0 && b.concurrentMinutes === 0 && b.peakConcurrency === 0 && b.providers.length === 0) {
      continue;
    }
    const target = targetByHour[b.hour]!;
    target.activeMinutes += b.activeMinutes;
    target.concurrentMinutes += b.concurrentMinutes;
    if (b.peakConcurrency > target.peakConcurrency) target.peakConcurrency = b.peakConcurrency;
    for (const p of b.providers) target.providers.add(p);
  }
}

export interface AgentDeckDayMetricsOptions {
  readonly dayStartEpochMs: number;
  readonly dayEndEpochMs?: number;
  readonly previousSevenDayDailyMinutes?: readonly number[];
  readonly hourOfEpochMs?: (epochMs: number) => number;
  readonly includeHourlyBuckets?: boolean;
}

export function computeAgentDeckDayMetrics(
  sessions: readonly CollectedSession[],
  options: AgentDeckDayMetricsOptions,
): AgentDeckDayMetrics {
  const dayEndEpochMs = options.dayEndEpochMs ?? (options.dayStartEpochMs + 24 * 3_600_000);
  const window: TimeRangeInterval = { startMs: options.dayStartEpochMs, endMs: dayEndEpochMs };
  const todaySessions = sessions.filter(
    (s) => s.lastActiveAtEpochMs >= options.dayStartEpochMs && s.startedAtEpochMs < dayEndEpochMs,
  );
  const combined = combineTaskSessionMetrics(todaySessions, { window });
  const includeHourlyBuckets = options.includeHourlyBuckets ?? true;
  const hourlyBuckets = includeHourlyBuckets
    ? computeHourlyConcurrencyBuckets(
        todaySessions,
        options.dayStartEpochMs,
        dayEndEpochMs,
        options.hourOfEpochMs,
      )
    : EMPTY_HOURLY_BUCKETS;
  const maxConcurrency = includeHourlyBuckets
    ? hourlyBuckets.reduce((max, b) => Math.max(max, b.peakConcurrency), 0)
    : 0;
  let runningCount = 0;
  let waitingCount = 0;
  for (let i = 0; i < todaySessions.length; i += 1) {
    const status = todaySessions[i]!.status;
    if (status === "running") runningCount += 1;
    else if (status === "waiting-reply") waitingCount += 1;
  }

  return Object.freeze({
    dedupActiveMinutes: combined.dedupActiveMinutes,
    sevenDayDeltaPercent: computeSevenDayDeltaPercent(
      combined.dedupActiveMinutes,
      options.previousSevenDayDailyMinutes ?? [],
    ),
    totalTokens: combined.totalTokens,
    tokenCylinders: combined.tokenCylinders,
    sessionCount: todaySessions.length,
    runningCount,
    waitingCount,
    maxConcurrency,
    providers: combined.providers,
    hourlyBuckets,
  });
}
