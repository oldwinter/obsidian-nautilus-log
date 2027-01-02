import type { CollectedSession } from "../agent-deck/collectors/collector-types";
import type { LogicalDate } from "./day";
import type { DeduplicatedSession } from "./dedup";
import type { AgentProviderId, JournalTaskNode, SessionStatus } from "./v2-types";

export interface TimeRangeInterval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface ProviderMetricSummary {
  readonly provider: AgentProviderId;
  readonly sessionCount: number;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly hitLimitCount: number;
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
  readonly totalCalls: number;
  readonly totalPrompts: number;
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
  readonly hitLimitCount: number;
  readonly totalCalls: number;
  readonly totalPrompts: number;
  readonly maxConcurrency: number;
  readonly providers: readonly ProviderMetricSummary[];
  readonly hourlyBuckets: readonly HourlyConcurrencyBucket[];
}

export type DayCollaborationMetrics = AgentDeckDayMetrics;

export type TaskAggregateSessionStatus =
  | "NEEDOK?"
  | "HITLIMIT"
  | "running"
  | "TOREVIEW"
  | "completed";

export interface ResolvedTaskSessions {
  readonly matchedSessions: readonly DeduplicatedSession[];
  readonly primarySession: DeduplicatedSession | undefined;
  readonly aggregatedTokens: number | null;
  readonly subagents: readonly DeduplicatedSession[];
  readonly aggregateStatus: TaskAggregateSessionStatus | null;
}

export interface DailyProviderHistoryBreakdown {
  readonly provider: AgentProviderId;
  readonly activeMinutes: number;
  readonly totalTokens: number | null;
  readonly sessionCount: number;
}

export interface DailyProviderHistoryPoint {
  readonly dateKey: string;
  readonly dayStartEpochMs: number;
  readonly totalMinutes: number;
  readonly totalTokens: number | null;
  readonly sessionCount: number;
  readonly byProvider: readonly DailyProviderHistoryBreakdown[];
}

export interface FourteenDayHistoryOptions {
  readonly cutoffHour?: number;
  readonly resolveDayWindow?: (date: LogicalDate) => TimeRangeInterval;
}

export interface SwimlaneHumanBlock {
  readonly id?: string;
  readonly title?: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly blockId?: string;
  readonly sourcePath?: string;
  readonly lineNumber?: number;
}

export interface SwimlaneDayBounds {
  readonly dayStartEpochMs: number;
  readonly dayEndEpochMs?: number;
  readonly cutoffHour?: number;
  readonly startMinutes?: number;
  readonly endMinutes?: number;
  readonly epochMsToMinute?: (epochMs: number) => number;
  readonly mergeGapMinutes?: number;
}

export type SwimlaneTrackKey = AgentProviderId | "human";

export interface SwimlaneSegment {
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly durationMinutes: number;
  readonly startRatio: number;
  readonly widthRatio: number;
  readonly title: string;
  readonly sessionIds: readonly string[];
  readonly blockId?: string;
  readonly sourcePath?: string;
  readonly lineNumber?: number;
}

export interface SwimlaneTrack {
  readonly key: SwimlaneTrackKey;
  readonly kind: "agent" | "human";
  readonly provider?: AgentProviderId;
  readonly totalMinutes: number;
  readonly sessionCount: number;
  readonly totalTokens: number | null;
  readonly segments: readonly SwimlaneSegment[];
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
  totalCalls: 0,
  totalPrompts: 0,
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

function nextLocalDayBoundary(dayStartEpochMs: number): number {
  const d = new Date(dayStartEpochMs);
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + 1,
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
    d.getMilliseconds(),
  ).getTime();
}

function sessionOverlapsWindow(
  session: CollectedSession,
  window: TimeRangeInterval,
  intervalCache?: ReadonlyMap<CollectedSession, readonly TimeRangeInterval[]>,
): boolean {
  const raw = intervalCache?.get(session) ?? extractSessionIntervals(session);
  if (raw.length > 0) {
    for (let i = 0; i < raw.length; i += 1) {
      const iv = raw[i]!;
      if (Math.min(window.endMs, iv.endMs) > Math.max(window.startMs, iv.startMs)) {
        return true;
      }
    }
    return false;
  }
  return session.lastActiveAtEpochMs >= window.startMs && session.lastActiveAtEpochMs < window.endMs;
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

function resolveSessionCallCount(session: CollectedSession): number {
  if (session.toolCallCount !== undefined && Number.isFinite(session.toolCallCount) && session.toolCallCount >= 0) {
    return Math.round(session.toolCallCount);
  }
  const progressCalls = session.progress?.toolCallCount;
  if (progressCalls !== undefined && Number.isFinite(progressCalls) && progressCalls >= 0) {
    return Math.round(progressCalls);
  }
  if (session.toolCalls.length > 0) return session.toolCalls.length;
  let roundToolSum = 0;
  for (let i = 0; i < session.rounds.length; i += 1) {
    roundToolSum += session.rounds[i]!.toolCalls.length;
  }
  if (roundToolSum > 0) return roundToolSum;
  return session.rounds.length;
}

function resolveSessionPromptCount(session: CollectedSession): number {
  if (session.userPromptCount !== undefined && Number.isFinite(session.userPromptCount) && session.userPromptCount >= 0) {
    return Math.round(session.userPromptCount);
  }
  const progressPrompts = session.progress?.userPromptCount;
  if (progressPrompts !== undefined && Number.isFinite(progressPrompts) && progressPrompts >= 0) {
    return Math.round(progressPrompts);
  }
  let promptCount = 0;
  for (let i = 0; i < session.rounds.length; i += 1) {
    if (session.rounds[i]!.userPrompt.trim().length > 0) promptCount += 1;
  }
  if (promptCount > 0) return promptCount;
  if (session.rounds.length > 0) return session.rounds.length;
  return session.firstPrompt && session.firstPrompt.trim().length > 0 ? 1 : 0;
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
  let totalCalls = 0;
  let totalPrompts = 0;

  interface MutableProviderAcc {
    sessionCount: number;
    runningCount: number;
    waitingCount: number;
    hitLimitCount: number;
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
    if (window && fraction <= 0 && clipped.length === 0) continue;

    for (let j = 0; j < clipped.length; j += 1) {
      allIntervals.push(clipped[j]!);
    }

    let acc = byProvider.get(session.provider);
    if (!acc) {
      acc = {
        sessionCount: 0,
        runningCount: 0,
        waitingCount: 0,
        hitLimitCount: 0,
        hasTokens: false,
        tokens: 0,
        intervals: [],
      };
      byProvider.set(session.provider, acc);
    }
    acc.sessionCount += 1;
    if (session.status === "running") acc.runningCount += 1;
    if (session.status === "waiting-reply") acc.waitingCount += 1;
    if (session.status === "rate-limited") acc.hitLimitCount += 1;
    for (let j = 0; j < clipped.length; j += 1) {
      acc.intervals.push(clipped[j]!);
    }

    totalCalls += Math.round(resolveSessionCallCount(session) * fraction);
    totalPrompts += Math.round(resolveSessionPromptCount(session) * fraction);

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

  let matchedSessionCount = 0;
  for (const acc of byProvider.values()) matchedSessionCount += acc.sessionCount;
  if (matchedSessionCount === 0) return EMPTY_COMBINED_METRICS;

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
        hitLimitCount: acc.hitLimitCount,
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
    sessionCount: matchedSessionCount,
    dedupActiveMinutes,
    inputTokens: hasInput ? inputTokens : null,
    outputTokens: hasOutput ? outputTokens : null,
    cacheReadTokens: hasCacheRead ? cacheReadTokens : null,
    cacheWriteTokens: hasCacheWrite ? cacheWriteTokens : null,
    totalTokens: finalTotal,
    cacheHitRate,
    tokenCylinders: computeTokenCylinders(finalTotal),
    totalCalls,
    totalPrompts,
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
  dayEndEpochMs = nextLocalDayBoundary(dayStartEpochMs),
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
  const fraction = sessionWindowTokenFraction(session, raw, clipped, window);
  if (fraction <= 0 && clipped.length === 0) {
    return { dedupActiveMinutes: 0, totalTokens: null };
  }
  const resolvedTotal = resolvedSessionTotalTokens(session);
  if (resolvedTotal === null) {
    return { dedupActiveMinutes, totalTokens: null };
  }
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
    const fraction = sessionWindowTokenFraction(session, raw, clipped, window);
    if (fraction <= 0 && clipped.length === 0) continue;
    for (let j = 0; j < clipped.length; j += 1) {
      allIntervals.push(clipped[j]!);
    }
    const resolvedTotal = resolvedSessionTotalTokens(session);
    if (resolvedTotal !== null) {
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
  const dayEndEpochMs = options.dayEndEpochMs ?? nextLocalDayBoundary(options.dayStartEpochMs);
  const window: TimeRangeInterval = { startMs: options.dayStartEpochMs, endMs: dayEndEpochMs };
  const intervalCache = new Map<CollectedSession, readonly TimeRangeInterval[]>();
  const todaySessions: CollectedSession[] = [];
  for (let i = 0; i < sessions.length; i += 1) {
    const s = sessions[i]!;
    const raw = extractSessionIntervals(s);
    intervalCache.set(s, raw);
    if (sessionOverlapsWindow(s, window, intervalCache)) {
      todaySessions.push(s);
    }
  }
  const combined = combineTaskSessionMetrics(todaySessions, { window, intervalCache });
  const includeHourlyBuckets = options.includeHourlyBuckets ?? true;
  const hourlyBuckets = includeHourlyBuckets
    ? computeHourlyConcurrencyBuckets(
        todaySessions,
        options.dayStartEpochMs,
        dayEndEpochMs,
        options.hourOfEpochMs,
        intervalCache,
      )
    : EMPTY_HOURLY_BUCKETS;
  const maxConcurrency = includeHourlyBuckets
    ? hourlyBuckets.reduce((max, b) => Math.max(max, b.peakConcurrency), 0)
    : 0;
  let runningCount = 0;
  let waitingCount = 0;
  let hitLimitCount = 0;
  for (let i = 0; i < todaySessions.length; i += 1) {
    const status = todaySessions[i]!.status;
    if (status === "running") runningCount += 1;
    else if (status === "waiting-reply") waitingCount += 1;
    else if (status === "rate-limited") hitLimitCount += 1;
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
    hitLimitCount,
    totalCalls: combined.totalCalls,
    totalPrompts: combined.totalPrompts,
    maxConcurrency,
    providers: combined.providers,
    hourlyBuckets,
  });
}

function sessionPriorityRank(status: SessionStatus): number {
  switch (status) {
    case "waiting-reply":
      return 0;
    case "rate-limited":
      return 1;
    case "running":
      return 2;
    case "error":
      return 3;
    case "unclaimed":
      return 4;
    case "completed":
      return 5;
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function compareResolvedSessions(left: DeduplicatedSession, right: DeduplicatedSession): number {
  const rankDiff = sessionPriorityRank(left.status) - sessionPriorityRank(right.status);
  if (rankDiff !== 0) return rankDiff;
  if (right.lastActiveAtEpochMs !== left.lastActiveAtEpochMs) {
    return right.lastActiveAtEpochMs - left.lastActiveAtEpochMs;
  }
  return left.provider.localeCompare(right.provider) || left.sessionId.localeCompare(right.sessionId);
}

/**
 * Builds a fast lookup index mapping each session's canonical and merged IDs to its `DeduplicatedSession`.
 */
export function buildSessionIndex(
  sessions: readonly DeduplicatedSession[],
): ReadonlyMap<string, DeduplicatedSession> {
  const index = new Map<string, DeduplicatedSession>();
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    index.set(session.sessionId, session);
    for (const mergedId of session.mergedSourceSessionIds) {
      if (mergedId && !index.has(mergedId)) index.set(mergedId, session);
    }
    if (session.nativeSessionId && !index.has(session.nativeSessionId)) {
      index.set(session.nativeSessionId, session);
    }
    if (session.sessionUuid && !index.has(session.sessionUuid)) {
      index.set(session.sessionUuid, session);
    }
  }
  return index;
}

/**
 * Resolves all sessions bound to a task (across multiple `- 🔗` links, folded `- ⏱` links,
 * and `^blockId` bindings), rolls up their child subagents, sums tokens without double-counting,
 * and computes aggregate attention priority (`NEEDOK? > HITLIMIT > running > TOREVIEW > completed`).
 */
export function resolveTaskSessions(
  task: JournalTaskNode,
  sessionIndex: ReadonlyMap<string, DeduplicatedSession> | readonly DeduplicatedSession[],
): ResolvedTaskSessions {
  const uniqueByKey = new Map<string, DeduplicatedSession>();
  const allSessions: DeduplicatedSession[] = [];
  const collectUnique = (session: DeduplicatedSession): void => {
    const key = `${session.provider}::${session.sessionId}`;
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, session);
      allSessions.push(session);
    }
  };
  if (Array.isArray(sessionIndex)) {
    for (let i = 0; i < sessionIndex.length; i += 1) collectUnique(sessionIndex[i]!);
  } else {
    for (const session of (sessionIndex as ReadonlyMap<string, DeduplicatedSession>).values()) {
      collectUnique(session);
    }
  }

  const linkedIds = new Set<string>();
  for (let i = 0; i < task.sessionLinks.length; i += 1) {
    const id = task.sessionLinks[i]!.sessionId;
    if (id) linkedIds.add(id);
  }
  for (let i = 0; i < task.timingBlocks.length; i += 1) {
    const timing = task.timingBlocks[i]!;
    if (timing.sessionLink?.sessionId) linkedIds.add(timing.sessionLink.sessionId);
    if (timing.subagentId) linkedIds.add(timing.subagentId);
  }

  const matchedKeys = new Set<string>();
  const matched: DeduplicatedSession[] = [];
  const addMatched = (session: DeduplicatedSession): void => {
    const key = `${session.provider}::${session.sessionId}`;
    if (matchedKeys.has(key)) return;
    matchedKeys.add(key);
    matched.push(session);
  };

  if (!Array.isArray(sessionIndex)) {
    const indexMap = sessionIndex as ReadonlyMap<string, DeduplicatedSession>;
    for (const id of linkedIds) {
      const hit = indexMap.get(id);
      if (hit) addMatched(hit);
    }
  }

  for (let i = 0; i < allSessions.length; i += 1) {
    const session = allSessions[i]!;
    const key = `${session.provider}::${session.sessionId}`;
    if (matchedKeys.has(key)) continue;

    let isHit =
      linkedIds.has(session.sessionId)
      || (session.nativeSessionId !== undefined && linkedIds.has(session.nativeSessionId))
      || (session.sessionUuid !== undefined && linkedIds.has(session.sessionUuid))
      || session.mergedSourceSessionIds.some((id) => linkedIds.has(id));

    if (
      !isHit
      && task.blockId !== undefined
      && session.boundBlockId === task.blockId
      && (!session.boundNotePath || !task.path || session.boundNotePath === task.path)
    ) {
      isHit = true;
    }

    if (isHit) addMatched(session);
  }

  if (matched.length === 0) {
    return Object.freeze({
      matchedSessions: Object.freeze([]),
      primarySession: undefined,
      aggregatedTokens: null,
      subagents: Object.freeze([]),
      aggregateStatus: null,
    });
  }

  matched.sort(compareResolvedSessions);

  const parentIdPool = new Set<string>();
  for (let i = 0; i < matched.length; i += 1) {
    const session = matched[i]!;
    parentIdPool.add(session.sessionId);
    if (session.nativeSessionId) parentIdPool.add(session.nativeSessionId);
    if (session.sessionUuid) parentIdPool.add(session.sessionUuid);
    for (const mergedId of session.mergedSourceSessionIds) {
      if (mergedId) parentIdPool.add(mergedId);
    }
  }

  const subagents: DeduplicatedSession[] = [];
  for (let i = 0; i < allSessions.length; i += 1) {
    const candidate = allSessions[i]!;
    const key = `${candidate.provider}::${candidate.sessionId}`;
    if (matchedKeys.has(key)) continue;
    if (
      candidate.parentSessionId
      && candidate.parentSessionId !== candidate.sessionId
      && parentIdPool.has(candidate.parentSessionId)
    ) {
      subagents.push(candidate);
    }
  }
  subagents.sort(compareResolvedSessions);

  let hasTokens = false;
  let tokenSum = 0;
  let hasWaitingReply = false;
  let hasRateLimited = false;
  let hasRunning = false;

  const allCombined = [...matched, ...subagents];
  for (let i = 0; i < allCombined.length; i += 1) {
    const session = allCombined[i]!;
    const resolvedTokens = resolvedSessionTotalTokens(session);
    if (resolvedTokens !== null) {
      hasTokens = true;
      tokenSum += resolvedTokens;
    }
    if (session.status === "waiting-reply") hasWaitingReply = true;
    else if (session.status === "rate-limited") hasRateLimited = true;
    else if (session.status === "running") hasRunning = true;
  }

  let aggregateStatus: TaskAggregateSessionStatus;
  if (hasWaitingReply) aggregateStatus = "NEEDOK?";
  else if (hasRateLimited) aggregateStatus = "HITLIMIT";
  else if (hasRunning) aggregateStatus = "running";
  else if (task.status === "TOREVIEW") aggregateStatus = "TOREVIEW";
  else aggregateStatus = "completed";

  return Object.freeze({
    matchedSessions: Object.freeze(matched),
    primarySession: matched[0],
    aggregatedTokens: hasTokens ? tokenSum : null,
    subagents: Object.freeze(subagents),
    aggregateStatus,
  });
}

function parseLogicalDateInput(input: LogicalDate | string): LogicalDate {
  if (typeof input !== "string") {
    return Object.freeze({ year: input.year, month: input.month, day: input.day });
  }
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(input.trim());
  if (!match) {
    throw new RangeError(`Invalid logical date string: ${input}`);
  }
  return Object.freeze({
    year: Number.parseInt(match[1]!, 10),
    month: Number.parseInt(match[2]!, 10),
    day: Number.parseInt(match[3]!, 10),
  });
}

function shiftLogicalDate(date: LogicalDate, deltaDays: number): LogicalDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + deltaDays));
  return Object.freeze({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  });
}

function formatLogicalDateKey(date: LogicalDate): string {
  return `${String(date.year).padStart(4, "0")}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
}

/**
 * Computes a chronological multi-day (default 14-day) stacked provider history series ending at `endLogicalDate`,
 * powering both the Agent Deck 14-day stacked bar chart and per-agent mini sparklines.
 */
export function computeFourteenDayHistory(
  sessions: readonly CollectedSession[],
  endLogicalDate: LogicalDate | string,
  days = 14,
  options: FourteenDayHistoryOptions = {},
): readonly DailyProviderHistoryPoint[] {
  const endDate = parseLogicalDateInput(endLogicalDate);
  const dayCount = Math.max(1, Math.min(365, Math.floor(Number.isFinite(days) ? days : 14)));
  const safeCutoff = Math.max(0, Math.min(12, Math.floor(options.cutoffHour ?? 0)));

  const dayWindows: Array<{ readonly dateKey: string; readonly window: TimeRangeInterval }> = [];
  for (let offset = -(dayCount - 1); offset <= 0; offset += 1) {
    const date = shiftLogicalDate(endDate, offset);
    const window: TimeRangeInterval = options.resolveDayWindow
      ? options.resolveDayWindow(date)
      : {
          startMs: new Date(date.year, date.month - 1, date.day, safeCutoff, 0, 0, 0).getTime(),
          endMs: new Date(date.year, date.month - 1, date.day + 1, safeCutoff, 0, 0, 0).getTime(),
        };
    dayWindows.push({ dateKey: formatLogicalDateKey(date), window });
  }

  const overallStartMs = dayWindows[0]!.window.startMs;
  const overallEndMs = dayWindows[dayWindows.length - 1]!.window.endMs;
  const overallWindow: TimeRangeInterval = { startMs: overallStartMs, endMs: overallEndMs };
  const intervalCache = new Map<CollectedSession, readonly TimeRangeInterval[]>();
  const relevantSessions: CollectedSession[] = [];
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    const raw = extractSessionIntervals(session);
    intervalCache.set(session, raw);
    if (!sessionOverlapsWindow(session, overallWindow, intervalCache)) {
      continue;
    }
    relevantSessions.push(session);
  }

  const points: DailyProviderHistoryPoint[] = [];
  for (let i = 0; i < dayWindows.length; i += 1) {
    const { dateKey, window } = dayWindows[i]!;
    const daySessions = relevantSessions.filter(
      (s) => sessionOverlapsWindow(s, window, intervalCache),
    );
    if (daySessions.length === 0) {
      points.push(
        Object.freeze({
          dateKey,
          dayStartEpochMs: window.startMs,
          totalMinutes: 0,
          totalTokens: null,
          sessionCount: 0,
          byProvider: Object.freeze([]),
        }),
      );
      continue;
    }
    const combined = combineTaskSessionMetrics(daySessions, { window, intervalCache });
    const byProvider: DailyProviderHistoryBreakdown[] = combined.providers.map((p) =>
      Object.freeze({
        provider: p.provider,
        activeMinutes: p.dedupActiveMinutes,
        totalTokens: p.totalTokens,
        sessionCount: p.sessionCount,
      }),
    );
    points.push(
      Object.freeze({
        dateKey,
        dayStartEpochMs: window.startMs,
        totalMinutes: combined.dedupActiveMinutes,
        totalTokens: combined.totalTokens,
        sessionCount: daySessions.length,
        byProvider: Object.freeze(byProvider),
      }),
    );
  }

  return Object.freeze(points);
}

interface RawSwimlanePiece {
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly title: string;
  readonly sessionId?: string;
  readonly blockId?: string;
  readonly sourcePath?: string;
  readonly lineNumber?: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function mergeSwimlanePieces(
  pieces: readonly RawSwimlanePiece[],
  rangeStart: number,
  rangeEnd: number,
  mergeGapMinutes: number,
): Readonly<{ readonly segments: readonly SwimlaneSegment[]; readonly unionMinutes: number }> {
  const span = Math.max(1, rangeEnd - rangeStart);
  const clipped: RawSwimlanePiece[] = [];
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i]!;
    if (!Number.isFinite(piece.startMinutes) || !Number.isFinite(piece.endMinutes)) continue;
    const startMinutes = Math.max(rangeStart, piece.startMinutes);
    const endMinutes = Math.min(rangeEnd, piece.endMinutes);
    if (endMinutes <= startMinutes) continue;
    clipped.push({
      ...piece,
      startMinutes,
      endMinutes,
    });
  }
  if (clipped.length === 0) {
    return Object.freeze({ segments: Object.freeze([]), unionMinutes: 0 });
  }

  clipped.sort((a, b) => a.startMinutes - b.startMinutes || a.endMinutes - b.endMinutes);

  // Exact interval-union active minutes (without bridging micro-gaps)
  let unionStart = clipped[0]!.startMinutes;
  let unionEnd = clipped[0]!.endMinutes;
  let unionTotal = 0;
  for (let i = 1; i < clipped.length; i += 1) {
    const cur = clipped[i]!;
    if (cur.startMinutes <= unionEnd) {
      if (cur.endMinutes > unionEnd) unionEnd = cur.endMinutes;
    } else {
      unionTotal += unionEnd - unionStart;
      unionStart = cur.startMinutes;
      unionEnd = cur.endMinutes;
    }
  }
  unionTotal += unionEnd - unionStart;

  // Visual swimlane segments bridging micro-gaps <= mergeGapMinutes
  interface MutableMergedSeg {
    startMinutes: number;
    endMinutes: number;
    dominantDuration: number;
    title: string;
    readonly sessionIds: string[];
    readonly sessionIdSet: Set<string>;
    blockId?: string;
    sourcePath?: string;
    lineNumber?: number;
  }

  const merged: MutableMergedSeg[] = [];
  for (let i = 0; i < clipped.length; i += 1) {
    const cur = clipped[i]!;
    const curDur = cur.endMinutes - cur.startMinutes;
    const prev = merged[merged.length - 1];
    if (prev && cur.startMinutes - prev.endMinutes <= mergeGapMinutes) {
      if (cur.endMinutes > prev.endMinutes) prev.endMinutes = cur.endMinutes;
      if (cur.sessionId && !prev.sessionIdSet.has(cur.sessionId)) {
        prev.sessionIdSet.add(cur.sessionId);
        prev.sessionIds.push(cur.sessionId);
      }
      if (curDur > prev.dominantDuration && cur.title) {
        prev.dominantDuration = curDur;
        prev.title = cur.title;
        if (cur.blockId !== undefined) prev.blockId = cur.blockId;
        if (cur.sourcePath !== undefined) prev.sourcePath = cur.sourcePath;
        if (cur.lineNumber !== undefined) prev.lineNumber = cur.lineNumber;
      }
    } else {
      const sessionIdSet = new Set<string>();
      const sessionIds: string[] = [];
      if (cur.sessionId) {
        sessionIdSet.add(cur.sessionId);
        sessionIds.push(cur.sessionId);
      }
      merged.push({
        startMinutes: cur.startMinutes,
        endMinutes: cur.endMinutes,
        dominantDuration: curDur,
        title: cur.title,
        sessionIds,
        sessionIdSet,
        ...(cur.blockId !== undefined ? { blockId: cur.blockId } : {}),
        ...(cur.sourcePath !== undefined ? { sourcePath: cur.sourcePath } : {}),
        ...(cur.lineNumber !== undefined ? { lineNumber: cur.lineNumber } : {}),
      });
    }
  }

  const segments: SwimlaneSegment[] = merged.map((seg) => {
    const startRatio = clamp01((seg.startMinutes - rangeStart) / span);
    const endRatio = clamp01((seg.endMinutes - rangeStart) / span);
    return Object.freeze({
      startMinutes: seg.startMinutes,
      endMinutes: seg.endMinutes,
      durationMinutes: Math.round(seg.endMinutes - seg.startMinutes),
      startRatio,
      widthRatio: Math.max(0, endRatio - startRatio),
      title: seg.title,
      sessionIds: Object.freeze(seg.sessionIds),
      ...(seg.blockId !== undefined ? { blockId: seg.blockId } : {}),
      ...(seg.sourcePath !== undefined ? { sourcePath: seg.sourcePath } : {}),
      ...(seg.lineNumber !== undefined ? { lineNumber: seg.lineNumber } : {}),
    });
  });

  return Object.freeze({
    segments: Object.freeze(segments),
    unionMinutes: Math.round(unionTotal),
  });
}

/**
 * Computes normalized horizontal swimlane tracks per active AI provider plus an optional
 * bottom `"human"` track from Pomodoro/human timing blocks, merging micro-gaps (`<= 2m` by default).
 */
export function computeSwimlaneTracks(
  sessions: readonly CollectedSession[],
  humanBlocks: readonly SwimlaneHumanBlock[],
  dayBounds: SwimlaneDayBounds,
): readonly SwimlaneTrack[] {
  const dayStartMs = dayBounds.dayStartEpochMs;
  const dayEndMs = dayBounds.dayEndEpochMs ?? nextLocalDayBoundary(dayStartMs);
  const safeCutoffMin = Math.max(0, Math.min(12, Math.floor(dayBounds.cutoffHour ?? 0))) * 60;
  const rangeStart = dayBounds.startMinutes ?? safeCutoffMin;
  const rangeEnd = dayBounds.endMinutes ?? (safeCutoffMin + 1440);
  if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) {
    return Object.freeze([]);
  }

  const mergeGapMinutes = Math.max(0, dayBounds.mergeGapMinutes ?? 2);
  const customToMinute = dayBounds.epochMsToMinute;
  const startDate = new Date(dayStartMs);
  const isLocalDayStart =
    startDate.getHours() * 60 + startDate.getMinutes() === safeCutoffMin
    && startDate.getSeconds() === 0
    && startDate.getMilliseconds() === 0;
  const defaultToMinute = (epochMs: number): number => {
    if (epochMs >= dayEndMs) return rangeEnd;
    if (epochMs <= dayStartMs) return rangeStart;
    if (isLocalDayStart) {
      const d = new Date(epochMs);
      const localMin = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
      return safeCutoffMin > 0 && localMin < safeCutoffMin ? localMin + 1440 : localMin;
    }
    return safeCutoffMin + (epochMs - dayStartMs) / 60_000;
  };
  const toStartMinute = (epochMs: number): number =>
    customToMinute ? customToMinute(epochMs) : defaultToMinute(epochMs);
  const toEndMinute = (epochMs: number): number => {
    if (epochMs >= dayEndMs) return rangeEnd;
    return customToMinute ? customToMinute(epochMs) : defaultToMinute(epochMs);
  };
  const window: TimeRangeInterval = { startMs: dayStartMs, endMs: dayEndMs };

  interface MutableAgentLane {
    readonly pieces: RawSwimlanePiece[];
    readonly sessionIds: Set<string>;
    hasTokens: boolean;
    totalTokens: number;
  }
  const byProvider = new Map<AgentProviderId, MutableAgentLane>();

  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    const rawIntervals = extractSessionIntervals(session);
    const clippedIntervals = clipIntervalsToWindow(rawIntervals, window);
    if (clippedIntervals.length === 0) continue;

    let lane = byProvider.get(session.provider);
    if (!lane) {
      lane = {
        pieces: [],
        sessionIds: new Set<string>(),
        hasTokens: false,
        totalTokens: 0,
      };
      byProvider.set(session.provider, lane);
    }

    let addedForSession = false;
    for (let j = 0; j < clippedIntervals.length; j += 1) {
      const iv = clippedIntervals[j]!;
      const startMin = toStartMinute(iv.startMs);
      let endMin = toEndMinute(iv.endMs);
      if (endMin <= startMin && iv.endMs > iv.startMs) {
        endMin = Math.min(rangeEnd, startMin + (iv.endMs - iv.startMs) / 60_000);
      }
      if (endMin <= rangeStart || startMin >= rangeEnd || endMin <= startMin) continue;
      addedForSession = true;
      lane.pieces.push({
        startMinutes: startMin,
        endMinutes: endMin,
        title: session.title,
        sessionId: session.sessionId,
        ...(session.boundBlockId !== undefined ? { blockId: session.boundBlockId } : {}),
        ...(session.boundNotePath !== undefined ? { sourcePath: session.boundNotePath } : {}),
      });
    }

    if (addedForSession) {
      lane.sessionIds.add(session.sessionId);
      const resolvedTotal = resolvedSessionTotalTokens(session);
      if (resolvedTotal !== null) {
        const fraction = sessionWindowTokenFraction(session, rawIntervals, clippedIntervals, window);
        lane.hasTokens = true;
        lane.totalTokens += Math.round(resolvedTotal * fraction);
      }
    }
  }

  const agentTracks: SwimlaneTrack[] = [];
  for (const [provider, lane] of byProvider.entries()) {
    const { segments, unionMinutes } = mergeSwimlanePieces(
      lane.pieces,
      rangeStart,
      rangeEnd,
      mergeGapMinutes,
    );
    if (segments.length === 0) continue;
    agentTracks.push(
      Object.freeze({
        key: provider,
        kind: "agent" as const,
        provider,
        totalMinutes: unionMinutes,
        sessionCount: lane.sessionIds.size,
        totalTokens: lane.hasTokens ? lane.totalTokens : null,
        segments,
      }),
    );
  }
  agentTracks.sort(
    (left, right) => right.totalMinutes - left.totalMinutes || left.key.localeCompare(right.key),
  );

  const humanPieces: RawSwimlanePiece[] = [];
  for (let i = 0; i < humanBlocks.length; i += 1) {
    const block = humanBlocks[i]!;
    if (!Number.isFinite(block.startMinutes) || !Number.isFinite(block.endMinutes)) continue;
    if (block.endMinutes <= block.startMinutes) continue;
    humanPieces.push({
      startMinutes: block.startMinutes,
      endMinutes: block.endMinutes,
      title: block.title ?? "",
      ...(block.id !== undefined ? { sessionId: block.id } : {}),
      ...(block.blockId !== undefined ? { blockId: block.blockId } : {}),
      ...(block.sourcePath !== undefined ? { sourcePath: block.sourcePath } : {}),
      ...(block.lineNumber !== undefined ? { lineNumber: block.lineNumber } : {}),
    });
  }

  const tracks: SwimlaneTrack[] = [...agentTracks];
  if (humanPieces.length > 0) {
    const { segments, unionMinutes } = mergeSwimlanePieces(
      humanPieces,
      rangeStart,
      rangeEnd,
      mergeGapMinutes,
    );
    if (segments.length > 0) {
      tracks.push(
        Object.freeze({
          key: "human",
          kind: "human" as const,
          totalMinutes: unionMinutes,
          sessionCount: humanPieces.filter(
            (p) => Math.min(rangeEnd, p.endMinutes) > Math.max(rangeStart, p.startMinutes),
          ).length,
          totalTokens: null,
          segments,
        }),
      );
    }
  }

  return Object.freeze(tracks);
}
