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

/**
 * Merges overlapping or adjacent `[startMs, endMs]` intervals into disjoint sorted ranges.
 */
export function mergeTimeIntervals(
  intervals: readonly TimeRangeInterval[],
): readonly TimeRangeInterval[] {
  const valid = intervals
    .filter((i) => Number.isFinite(i.startMs) && Number.isFinite(i.endMs) && i.endMs > i.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: TimeRangeInterval[] = [];
  for (const current of valid) {
    const prev = merged[merged.length - 1];
    if (prev && current.startMs <= prev.endMs) {
      merged[merged.length - 1] = Object.freeze({
        startMs: prev.startMs,
        endMs: Math.max(prev.endMs, current.endMs),
      });
    } else {
      merged.push(Object.freeze({ startMs: current.startMs, endMs: current.endMs }));
    }
  }
  return Object.freeze(merged);
}

/**
 * Sums deduplicated interval-union duration in minutes (rounded to nearest minute, >= 0).
 */
export function sumUnionMinutes(intervals: readonly TimeRangeInterval[]): number {
  const merged = mergeTimeIntervals(intervals);
  const totalMs = merged.reduce((sum, interval) => sum + (interval.endMs - interval.startMs), 0);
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

function sumIntervalMs(intervals: readonly TimeRangeInterval[]): number {
  const merged = mergeTimeIntervals(intervals);
  return merged.reduce((sum, iv) => sum + (iv.endMs - iv.startMs), 0);
}

function sessionWindowTokenFraction(
  session: CollectedSession,
  rawIntervals: readonly TimeRangeInterval[],
  clippedIntervals: readonly TimeRangeInterval[],
  window?: TimeRangeInterval,
): number {
  if (!window) return 1;
  const totalMs = sumIntervalMs(rawIntervals);
  if (totalMs <= 0) {
    return session.lastActiveAtEpochMs >= window.startMs && session.lastActiveAtEpochMs < window.endMs ? 1 : 0;
  }
  const clippedMs = sumIntervalMs(clippedIntervals);
  if (clippedMs >= totalMs) return 1;
  return Math.max(0, Math.min(1, clippedMs / totalMs));
}

function resolvedSessionTotalTokens(session: CollectedSession): number | null {
  const { totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = session.usage;
  if (totalTokens !== undefined && Number.isFinite(totalTokens)) return totalTokens;
  const parts = [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].filter(
    (v): v is number => v !== undefined && Number.isFinite(v),
  );
  if (parts.length > 0) return parts.reduce((sum, v) => sum + v, 0);
  const roundTokens = session.rounds
    .map((r) => r.tokens)
    .filter((v): v is number => v !== undefined && Number.isFinite(v));
  if (roundTokens.length > 0) return roundTokens.reduce((sum, v) => sum + v, 0);
  return null;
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
  const window = options.window;
  const sessionEntries = sessions.map((session) => {
    const raw = extractSessionIntervals(session);
    const clipped = clipIntervalsToWindow(raw, window);
    const fraction = sessionWindowTokenFraction(session, raw, clipped, window);
    return { session, clipped, fraction };
  });

  const allIntervals = sessionEntries.flatMap((e) => e.clipped);
  const dedupActiveMinutes = sumUnionMinutes(allIntervals);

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

  const byProvider = new Map<AgentProviderId, typeof sessionEntries>();
  for (const entry of sessionEntries) {
    const { session, fraction } = entry;
    const group = byProvider.get(session.provider) ?? [];
    group.push(entry);
    byProvider.set(session.provider, group);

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
      hasTotal = true;
      totalTokens += Math.round(resolvedTotal * fraction);
    }
  }

  const cacheDenominator = (hasInput ? inputTokens : 0) + (hasCacheRead ? cacheReadTokens : 0);
  const cacheHitRate =
    hasCacheRead && cacheDenominator > 0
      ? Number((cacheReadTokens / cacheDenominator).toFixed(4))
      : null;

  const providers: ProviderMetricSummary[] = [];
  for (const [provider, list] of byProvider.entries()) {
    const providerIntervals = list.flatMap((e) => e.clipped);
    let pHasTokens = false;
    let pTokens = 0;
    let runningCount = 0;
    let waitingCount = 0;
    for (const { session: s, fraction } of list) {
      if (s.status === "running") runningCount += 1;
      if (s.status === "waiting-reply") waitingCount += 1;
      const t = resolvedSessionTotalTokens(s);
      if (t !== null) {
        pHasTokens = true;
        pTokens += Math.round(t * fraction);
      }
    }
    providers.push(
      Object.freeze({
        provider,
        sessionCount: list.length,
        runningCount,
        waitingCount,
        dedupActiveMinutes: sumUnionMinutes(providerIntervals),
        totalTokens: pHasTokens ? pTokens : null,
      }),
    );
  }
  providers.sort(
    (a, b) => b.dedupActiveMinutes - a.dedupActiveMinutes || a.provider.localeCompare(b.provider),
  );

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
): readonly HourlyConcurrencyBucket[] {
  const perSessionIntervals = sessions.map((session) => ({
    provider: session.provider,
    intervals: mergeTimeIntervals(extractSessionIntervals(session)),
  }));

  const byHour = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    activeMs: 0,
    concurrentMs: 0,
    peakConcurrency: 0,
    providers: new Set<AgentProviderId>(),
  }));

  const safeEnd = Math.max(dayStartEpochMs + 3_600_000, dayEndEpochMs);
  for (let hourStart = dayStartEpochMs; hourStart < safeEnd; hourStart += 3_600_000) {
    const hourEnd = Math.min(safeEnd, hourStart + 3_600_000);
    const clipped: TimeRangeInterval[] = [];
    const providerSet = new Set<AgentProviderId>();

    for (const entry of perSessionIntervals) {
      for (const interval of entry.intervals) {
        const startMs = Math.max(hourStart, interval.startMs);
        const endMs = Math.min(hourEnd, interval.endMs);
        if (endMs > startMs) {
          clipped.push({ startMs, endMs });
          providerSet.add(entry.provider);
        }
      }
    }

    const wallHour = ((Math.floor(hourOfEpochMs(hourStart)) % 24) + 24) % 24;
    const target = byHour[wallHour]!;
    const stats = sweepWindowStats(clipped);
    target.activeMs += stats.activeMs;
    target.concurrentMs += stats.concurrentMs;
    if (stats.peakConcurrency > target.peakConcurrency) {
      target.peakConcurrency = stats.peakConcurrency;
    }
    for (const p of providerSet) target.providers.add(p);
  }

  return Object.freeze(
    byHour.map((h) =>
      Object.freeze({
        hour: h.hour,
        activeMinutes: Math.round(h.activeMs / 60_000),
        concurrentMinutes: Math.round(h.concurrentMs / 60_000),
        peakConcurrency: h.peakConcurrency,
        providers: Object.freeze([...h.providers].sort()),
      }),
    ),
  );
}

export interface AgentDeckDayMetricsOptions {
  readonly dayStartEpochMs: number;
  readonly dayEndEpochMs?: number;
  readonly previousSevenDayDailyMinutes?: readonly number[];
  readonly hourOfEpochMs?: (epochMs: number) => number;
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
  const hourlyBuckets = computeHourlyConcurrencyBuckets(
    todaySessions,
    options.dayStartEpochMs,
    dayEndEpochMs,
    options.hourOfEpochMs,
  );
  const maxConcurrency = hourlyBuckets.reduce((max, b) => Math.max(max, b.peakConcurrency), 0);
  const runningCount = todaySessions.filter((s) => s.status === "running").length;
  const waitingCount = todaySessions.filter((s) => s.status === "waiting-reply").length;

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
