import type { LogicalDate } from "./day";
import { priorityRank, V2_STATUS_META } from "./task-state";
import type {
  AgentProviderId,
  CollaborationAgentBreakdown,
  CollaborationDaySummary,
  DayCutoffConfig,
  InnerTrackSpan,
  JournalFixedEvent,
  JournalTaskNode,
  PackedInnerTrackSpan,
  SchedulePresetId,
} from "./v2-types";

export const SCHEDULE_PRESETS: Readonly<
  Record<Exclude<SchedulePresetId, "custom">, DayCutoffConfig>
> = Object.freeze({
  "early-bird": Object.freeze({
    preset: "early-bird",
    startHour: 6,
    endHour: 21,
    cutoffHour: 3,
  }),
  standard: Object.freeze({
    preset: "standard",
    startHour: 8,
    endHour: 23,
    cutoffHour: 4,
  }),
  "night-owl": Object.freeze({
    preset: "night-owl",
    startHour: 10,
    endHour: 26, // 02:00 next day
    cutoffHour: 5,
  }),
});

export function resolveDayCutoffConfig(
  preset: SchedulePresetId,
  custom?: Readonly<{ startHour: number; endHour: number; cutoffHour: number }>,
): DayCutoffConfig {
  if (preset !== "custom") return SCHEDULE_PRESETS[preset];
  const startHour = clampInt(custom?.startHour ?? 8, 0, 22);
  const endHour = clampInt(custom?.endHour ?? 23, startHour + 1, 28);
  const cutoffHour = clampInt(custom?.cutoffHour ?? 4, 0, 12);
  return Object.freeze({ preset: "custom", startHour, endHour, cutoffHour });
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function previousLogicalDate(date: LogicalDate): LogicalDate {
  const utc = new Date(Date.UTC(date.year, date.month - 1, date.day - 1));
  return Object.freeze({
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate(),
  });
}

/**
 * Resolves the effective logical workday accounting for late-night cutoff (e.g. cutoffHour = 4
 * keeps 00:00–03:59 attached to yesterday's journal instead of prematurely rolling to a new day).
 */
export function resolveEffectiveLogicalDate(
  localDate: LogicalDate,
  localHour: number,
  cutoffHour: number,
): LogicalDate {
  const safeCutoff = clampInt(cutoffHour, 0, 12);
  if (safeCutoff > 0 && localHour >= 0 && localHour < safeCutoff) {
    return previousLogicalDate(localDate);
  }
  return Object.freeze({ ...localDate });
}

/**
 * Maps a wall-clock minute-of-day (0..1439) into the extended day timeline
 * (e.g., 01:30 with cutoffHour=4 -> 1530 when day runs 10:00..26:00).
 */
export function mapToExtendedDayMinute(
  minuteOfDay: number,
  config: DayCutoffConfig,
): number {
  const cutoffMin = Math.max(0, config.cutoffHour) * 60;
  if (cutoffMin > 0 && minuteOfDay >= 0 && minuteOfDay < cutoffMin) {
    return minuteOfDay + 1440;
  }
  return minuteOfDay;
}

/**
 * Maps a wall-clock start/end pair into the extended day, rolling the end past midnight only when
 * it is strictly before the start. Returns `undefined` for zero-length and inverted-within-a-day
 * ranges (for example `10:00-10:00`), so callers never inflate them into a near-24h block.
 */
export function resolveHumanBlockSpan(
  startMinuteOfDay: number,
  endMinuteOfDay: number,
  config: DayCutoffConfig,
): Readonly<{ start: number; end: number }> | undefined {
  const start = mapToExtendedDayMinute(startMinuteOfDay, config);
  let end = mapToExtendedDayMinute(endMinuteOfDay, config);
  if (end < start) end += 1440;
  return end <= start ? undefined : Object.freeze({ start, end });
}

export interface V2ScheduledSlot {
  readonly task: JournalTaskNode;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly durationMinutes: number;
}

export interface V2OverflowItem {
  readonly task: JournalTaskNode;
  readonly durationMinutes: number;
}

export interface V2ScheduleInput {
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly nowMinutes: number;
  readonly defaultDurationMinutes: number;
  readonly tasks: readonly JournalTaskNode[];
  readonly fixedEvents: readonly JournalFixedEvent[];
  readonly historicalBiasMinutes?: number;
}

export interface V2ScheduleResult {
  readonly cursorMinutes: number;
  readonly fixedEvents: readonly JournalFixedEvent[];
  readonly plannedSlots: readonly V2ScheduledSlot[];
  readonly wontFit: readonly V2OverflowItem[];
  readonly mainlineTasks: readonly JournalTaskNode[];
  readonly plannedMinutes: number;
  readonly fixedMinutes: number;
  readonly availableMinutes: number;
  readonly spareMinutes: number;
  readonly overloadMinutes: number;
  readonly remainingPercent: number;
  readonly completedCount: number;
  readonly totalCount: number;
  readonly estimateVsActualBiasMinutes: number | null;
}

interface SimpleInterval {
  readonly start: number;
  readonly end: number;
}

function mergeSimpleIntervals(intervals: readonly SimpleInterval[]): readonly SimpleInterval[] {
  const valid = intervals
    .filter((i) => Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SimpleInterval[] = [];
  for (const current of valid) {
    const prev = merged[merged.length - 1];
    if (prev && current.start <= prev.end) {
      merged[merged.length - 1] = Object.freeze({
        start: prev.start,
        end: Math.max(prev.end, current.end),
      });
    } else {
      merged.push(Object.freeze({ start: current.start, end: current.end }));
    }
  }
  return Object.freeze(merged);
}

function remainingTaskMinutes(task: JournalTaskNode, defaultDurationMinutes: number): number {
  const base = task.estimateMinutes ?? defaultDurationMinutes;
  if (base <= 0) return 0;
  const pct = Math.max(0, Math.min(100, task.progressPercent));
  return Math.floor((base * (100 - pct)) / 100 + 0.5);
}

/**
 * Priority-first gap auto-scheduler for Spiral v2:
 * - Fixed & calendar events lock their time slots.
 * - Open schedulable tasks sort by `[#A] -> [#B] -> [#C] -> none`, then source line order.
 * - Placed atomically into gaps between fixed reservations starting at `cursor = clamp(now, start, end)`.
 * - Computes estimate-vs-actual bias from tasks carrying `- ⏱` timing logs.
 */
export function scheduleV2Day(input: V2ScheduleInput): V2ScheduleResult {
  const { startMinutes, endMinutes, defaultDurationMinutes } = input;
  const cursorMinutes = Math.min(endMinutes, Math.max(startMinutes, input.nowMinutes));

  const activeFixed = input.fixedEvents.filter(
    (event) =>
      event.status !== "DONE"
      && event.status !== "CANCELLED"
      && event.endMinutes > event.startMinutes,
  );
  const futureFixedMerged = mergeSimpleIntervals(
    activeFixed.map((event) => ({
      start: Math.max(cursorMinutes, event.startMinutes),
      end: Math.min(endMinutes, event.endMinutes),
    })),
  );
  const fixedMinutes = futureFixedMerged.reduce((sum, interval) => sum + (interval.end - interval.start), 0);
  const availableMinutes = Math.max(0, endMinutes - cursorMinutes - fixedMinutes);

  const schedulable = input.tasks
    .filter((task) => V2_STATUS_META[task.status].isSchedulable && !task.timeRange)
    .slice()
    .sort((left, right) => {
      const rankDiff = priorityRank(left.priority) - priorityRank(right.priority);
      if (rankDiff !== 0) return rankDiff;
      return left.lineNumber - right.lineNumber;
    });

  const plannedSlots: V2ScheduledSlot[] = [];
  const wontFit: V2OverflowItem[] = [];
  let cursor = cursorMinutes;
  let fixedIndex = 0;

  for (const task of schedulable) {
    const durationMinutes = remainingTaskMinutes(task, defaultDurationMinutes);
    if (durationMinutes <= 0) continue;

    let placed = false;
    while (cursor < endMinutes && !placed) {
      while (
        fixedIndex < futureFixedMerged.length
        && futureFixedMerged[fixedIndex]!.end <= cursor
      ) {
        fixedIndex += 1;
      }
      const nextFixed = futureFixedMerged[fixedIndex];
      if (!nextFixed) {
        if (cursor + durationMinutes <= endMinutes) {
          plannedSlots.push(
            Object.freeze({
              task,
              startMinutes: cursor,
              endMinutes: cursor + durationMinutes,
              durationMinutes,
            }),
          );
          cursor += durationMinutes;
          placed = true;
        } else {
          cursor = endMinutes;
        }
      } else if (nextFixed.start > cursor && cursor + durationMinutes <= nextFixed.start) {
        plannedSlots.push(
          Object.freeze({
            task,
            startMinutes: cursor,
            endMinutes: cursor + durationMinutes,
            durationMinutes,
          }),
        );
        cursor += durationMinutes;
        placed = true;
      } else {
        cursor = Math.max(cursor, nextFixed.end);
      }
    }
    if (!placed) {
      wontFit.push(Object.freeze({ task, durationMinutes }));
    }
  }

  const plannedMinutes = [...plannedSlots, ...wontFit].reduce(
    (sum, entry) => sum + entry.durationMinutes,
    0,
  );
  const overloadMinutes = Math.max(0, plannedMinutes - availableMinutes);
  const spareMinutes = Math.max(0, availableMinutes - plannedMinutes);
  const totalDaySpan = Math.max(1, endMinutes - startMinutes);
  const remainingPercent = Math.max(
    0,
    Math.min(100, Math.round(((endMinutes - cursorMinutes) / totalDaySpan) * 100)),
  );

  const mainlineTasks = input.tasks.filter((task) => task.priority === "A");
  const completedCount = input.tasks.filter((task) => task.status === "DONE").length;
  const totalCount = input.tasks.filter((task) => task.status !== "CANCELLED").length;

  let estimateVsActualBiasMinutes: number | null = input.historicalBiasMinutes ?? null;
  if (estimateVsActualBiasMinutes === null) {
    let biasSum = 0;
    let compared = 0;
    for (const task of input.tasks) {
      if (task.status !== "DONE" || task.estimateMinutes === undefined || task.timingBlocks.length === 0) {
        continue;
      }
      const actual = task.timingBlocks.reduce((sum, block) => sum + block.durationMinutes, 0);
      biasSum += actual - task.estimateMinutes;
      compared += 1;
    }
    if (compared > 0) estimateVsActualBiasMinutes = biasSum;
  }

  return Object.freeze({
    cursorMinutes,
    fixedEvents: Object.freeze([...input.fixedEvents]),
    plannedSlots: Object.freeze(plannedSlots),
    wontFit: Object.freeze(wontFit),
    mainlineTasks: Object.freeze(mainlineTasks),
    plannedMinutes,
    fixedMinutes,
    availableMinutes,
    spareMinutes,
    overloadMinutes,
    remainingPercent,
    completedCount,
    totalCount,
    estimateVsActualBiasMinutes,
  });
}

/**
 * Deterministic greedy interval-graph lane packer for concentric inner-ring AI tracks.
 * Guarantees no two concurrent agent spans share the same radial lane.
 */
export function packInnerAgentTracks(
  spans: readonly InnerTrackSpan[],
  bounds: Readonly<{ startMinutes: number; endMinutes: number }>,
): readonly PackedInnerTrackSpan[] {
  const clipped = spans
    .flatMap((span) => {
      const startMinutes = Math.max(bounds.startMinutes, span.startMinutes);
      const endMinutes = Math.min(bounds.endMinutes, span.endMinutes);
      if (!Number.isFinite(startMinutes) || !Number.isFinite(endMinutes) || endMinutes <= startMinutes) {
        return [];
      }
      return [Object.freeze({ ...span, startMinutes, endMinutes })];
    })
    .sort(
      (left, right) =>
        left.startMinutes - right.startMinutes
        || right.endMinutes - left.endMinutes
        || left.provider.localeCompare(right.provider)
        || left.id.localeCompare(right.id),
    );

  if (clipped.length === 0) return Object.freeze([]);

  const laneEnds: number[] = [];
  const assigned: Array<{ readonly span: InnerTrackSpan; readonly lane: number }> = [];

  for (const span of clipped) {
    let chosenLane = -1;
    for (let index = 0; index < laneEnds.length; index += 1) {
      if (laneEnds[index]! <= span.startMinutes) {
        chosenLane = index;
        break;
      }
    }
    if (chosenLane < 0) {
      chosenLane = laneEnds.length;
      laneEnds.push(span.endMinutes);
    } else {
      laneEnds[chosenLane] = span.endMinutes;
    }
    assigned.push({ span, lane: chosenLane });
  }

  const laneCount = laneEnds.length;
  return Object.freeze(
    assigned.map(({ span, lane }) =>
      Object.freeze({
        ...span,
        lane,
        laneCount,
      }),
    ),
  );
}

/**
 * Computes deduplicated interval-union active collaboration time, max concurrency,
 * and honest total tokens across multi-agent spans.
 */
export function summarizeAgentCollaboration(
  spans: readonly InnerTrackSpan[],
): CollaborationDaySummary {
  const valid = spans.filter(
    (s) => Number.isFinite(s.startMinutes) && Number.isFinite(s.endMinutes) && s.endMinutes > s.startMinutes,
  );
  if (valid.length === 0) {
    return Object.freeze({
      dedupActiveMinutes: 0,
      totalTokens: null,
      maxConcurrency: 0,
      agents: Object.freeze([]),
    });
  }

  const mergedAll = mergeSimpleIntervals(
    valid.map((s) => ({ start: s.startMinutes, end: s.endMinutes })),
  );
  const dedupActiveMinutes = Math.round(
    mergedAll.reduce((sum, interval) => sum + (interval.end - interval.start), 0),
  );

  // Sweep line for exact max concurrency
  const events: Array<{ readonly minute: number; readonly delta: 1 | -1 }> = [];
  for (const span of valid) {
    events.push({ minute: span.startMinutes, delta: 1 });
    events.push({ minute: span.endMinutes, delta: -1 });
  }
  events.sort((a, b) => a.minute - b.minute || a.delta - b.delta);
  let active = 0;
  let maxConcurrency = 0;
  for (const event of events) {
    active += event.delta;
    if (active > maxConcurrency) maxConcurrency = active;
  }

  const byProvider = new Map<AgentProviderId, InnerTrackSpan[]>();
  let anyTokens = false;
  let totalTokensSum = 0;
  for (const span of valid) {
    const list = byProvider.get(span.provider) ?? [];
    list.push(span);
    byProvider.set(span.provider, list);
    if (span.tokens !== undefined && Number.isFinite(span.tokens)) {
      anyTokens = true;
      totalTokensSum += span.tokens;
    }
  }

  const agents: CollaborationAgentBreakdown[] = [];
  for (const [provider, providerSpans] of byProvider.entries()) {
    const merged = mergeSimpleIntervals(
      providerSpans.map((s) => ({ start: s.startMinutes, end: s.endMinutes })),
    );
    const activeMinutes = Math.round(
      merged.reduce((sum, interval) => sum + (interval.end - interval.start), 0),
    );
    let hasTokens = false;
    let tokens = 0;
    for (const s of providerSpans) {
      if (s.tokens !== undefined && Number.isFinite(s.tokens)) {
        hasTokens = true;
        tokens += s.tokens;
      }
    }
    agents.push(
      Object.freeze({
        provider,
        activeMinutes,
        tokens: hasTokens ? tokens : null,
        spanCount: providerSpans.length,
      }),
    );
  }
  agents.sort((a, b) => b.activeMinutes - a.activeMinutes || a.provider.localeCompare(b.provider));

  return Object.freeze({
    dedupActiveMinutes,
    totalTokens: anyTokens ? totalTokensSum : null,
    maxConcurrency,
    agents: Object.freeze(agents),
  });
}

export function formatCompactTokens(tokens: number | null, unavailableLabel = "用量未提供"): string {
  if (tokens === null || !Number.isFinite(tokens)) return unavailableLabel;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}
