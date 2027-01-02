import type { CollectedSession } from "../agent-deck/collectors/collector-types";
import {
  accumulateDayHourlyConcurrency,
  combineTaskSessionMetrics,
  extractSessionIntervals,
  formatMetricTokens,
  summarizeSingleSessionWindow,
  summarizeWindowMetrics,
  type HourlyConcurrencyBucket,
  type TimeRangeInterval,
} from "./metrics";
import { formatDurationCompact } from "./pomo-rail";
import { resolveEffectiveLogicalDate } from "./spiral-v2";
import type { AgentProviderId } from "./v2-types";

export type DashboardRangePreset = "today" | "7d" | "30d" | "90d" | "365d" | "custom";

export type ProjectSortField = "tokens" | "duration" | "sessions" | "name";
export type SortDirection = "asc" | "desc";

export interface DashboardQueryOptions {
  readonly preset: DashboardRangePreset;
  readonly nowEpochMs?: number;
  readonly customStartDate?: string; // YYYY-MM-DD
  readonly customEndDate?: string;   // YYYY-MM-DD
  readonly filterProvider?: AgentProviderId;
  readonly filterModel?: string;
  readonly projectAttributionOverrides?: Readonly<Record<string, string>>;
  readonly projectSortField?: ProjectSortField;
  readonly projectSortDirection?: SortDirection;
  /** Optional late-night cutoff hour (0..12, default 0 = midnight). */
  readonly dayCutoffHour?: number;
  /** Optional locale for unassigned labels (`"en"` vs `"zh-CN"`). */
  readonly locale?: string;
}

export interface DailyTokenHeatmapCell {
  readonly dateKey: string;
  readonly dayStartEpochMs: number;
  readonly totalTokens: number | null;
  readonly tokenDataAvailable: boolean;
  readonly activeMinutes: number;
  readonly sessionCount: number;
  readonly intensityLevel: 0 | 1 | 2 | 3 | 4;
}

export interface DashboardAgentDistributionRow {
  readonly provider: AgentProviderId;
  readonly totalTokens: number | null;
  readonly tokenDataAvailable: boolean;
  readonly sharePercent: number | null;
  readonly dedupActiveMinutes: number;
  readonly sessionCount: number;
}

export interface DashboardModelDistributionRow {
  readonly model: string;
  readonly totalTokens: number | null;
  readonly tokenDataAvailable: boolean;
  readonly roundCount: number;
  readonly cacheHitRatePercent: number | null;
  readonly dedupActiveMinutes: number;
  readonly sessionCount: number;
}

export interface ProjectDrilldownSessionRef {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly title: string;
  readonly dateKey: string;
  readonly activeMinutes: number;
  readonly tokens: number | null;
  readonly boundNotePath?: string;
  readonly boundBlockId?: string;
  readonly workspacePath?: string;
}

export interface ProjectDrilldownDayGroup {
  readonly dateKey: string;
  readonly activeMinutes: number;
  readonly tokens: number | null;
  readonly sessions: readonly ProjectDrilldownSessionRef[];
}

export interface DashboardProjectDistributionRow {
  readonly projectName: string;
  readonly totalTokens: number | null;
  readonly tokenDataAvailable: boolean;
  readonly dedupActiveMinutes: number;
  readonly sessionCount: number;
  readonly workspacePath?: string;
  readonly dayGroups: readonly ProjectDrilldownDayGroup[];
}

export interface DashboardRhythmProfile {
  readonly hourlyBuckets: readonly HourlyConcurrencyBucket[];
  readonly peakHour: number | null;
  readonly peakHourLabel: string;
  readonly totalParallelMinutes: number;
  readonly peakConcurrency: number;
}

export interface CollaborationDashboardReport {
  readonly preset: DashboardRangePreset;
  readonly startDateKey: string;
  readonly endDateKey: string;
  readonly totalTokens: number | null;
  readonly tokenDataAvailable: boolean;
  readonly dedupedActiveMinutes: number;
  readonly sessionCount: number;
  readonly activeDays: number;
  readonly heatmap: readonly DailyTokenHeatmapCell[];
  readonly rhythm: DashboardRhythmProfile;
  readonly agents: readonly DashboardAgentDistributionRow[];
  readonly models: readonly DashboardModelDistributionRow[];
  readonly projects: readonly DashboardProjectDistributionRow[];
}

interface CalendarDayTuple {
  readonly year: number;
  readonly month: number; // 1..12
  readonly day: number;   // 1..31
}

function isEnglishLocale(locale?: string): boolean {
  return typeof locale === "string" && locale.toLowerCase().startsWith("en");
}

function formatCalendarDateKey(day: CalendarDayTuple): string {
  return `${String(day.year).padStart(4, "0")}-${String(day.month).padStart(2, "0")}-${String(day.day).padStart(2, "0")}`;
}

function isCalendarLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function calendarDaysInMonth(year: number, month: number): number {
  if (month === 2) return isCalendarLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function parseCalendarDateKey(dateKey?: string): CalendarDayTuple | undefined {
  if (!dateKey) return undefined;
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(dateKey.trim());
  if (!match) return undefined;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > calendarDaysInMonth(year, month)) {
    return undefined;
  }
  return Object.freeze({ year, month, day });
}

function shiftCalendarDay(base: CalendarDayTuple, deltaDays: number): CalendarDayTuple {
  // Pure local calendar arithmetic — never drifts across 23h/25h DST transitions!
  const d = new Date(base.year, base.month - 1, base.day + deltaDays);
  return Object.freeze({
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
  });
}

function dayBoundaryEpochMs(day: CalendarDayTuple, cutoffHour: number): number {
  return new Date(day.year, day.month - 1, day.day, cutoffHour, 0, 0, 0).getTime();
}

function effectiveLogicalDayAt(epochMs: number, cutoffHour: number): CalendarDayTuple {
  const d = new Date(epochMs);
  const local = Object.freeze({
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
  });
  return cutoffHour > 0 ? resolveEffectiveLogicalDate(local, d.getHours(), cutoffHour) : local;
}

function compareCalendarDays(left: CalendarDayTuple, right: CalendarDayTuple): number {
  return left.year - right.year || left.month - right.month || left.day - right.day;
}

function resolveProjectName(
  session: CollectedSession,
  overrides: Readonly<Record<string, string>> | undefined,
  unassignedLabel: string,
): string {
  if (overrides?.[session.sessionId]) return overrides[session.sessionId]!;
  if (session.workspacePath && overrides?.[session.workspacePath]) {
    return overrides[session.workspacePath]!;
  }
  return session.projectName?.trim() || unassignedLabel;
}

function computeIntensityLevel(
  value: number,
  maxValue: number,
): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || maxValue <= 0) return 0;
  const ratio = value / maxValue;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

interface DashboardDaySlot {
  readonly dateKey: string;
  readonly dayStartEpochMs: number;
  readonly dayEndEpochMs: number;
}

/** First slot index `i` where `daySlots[i].dayEndEpochMs > startedAtEpochMs`, or `daySlots.length`. */
function findFirstSlotIndex(slots: readonly DashboardDaySlot[], startedAtEpochMs: number): number {
  let lo = 0;
  let hi = slots.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (slots[mid]!.dayEndEpochMs > startedAtEpochMs) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Last slot index `i` where `daySlots[i].dayStartEpochMs <= lastActiveAtEpochMs`, or `-1`. */
function findLastSlotIndex(slots: readonly DashboardDaySlot[], lastActiveAtEpochMs: number): number {
  let lo = 0;
  let hi = slots.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (slots[mid]!.dayStartEpochMs <= lastActiveAtEpochMs) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Pure offline aggregation engine for the AI Collaboration Review Dashboard (`M15`).
 * - DST-safe local calendar day stepping (respecting `dayCutoffHour`).
 * - Strictly clips cross-midnight session intervals and attributes tokens proportionally per day.
 * - Uses uniform heatmap units (token-normalized when any day has tokens; duration fallback only when zero days have tokens).
 * - Enforces Honest Data Policy: missing token usage is represented as `null` (`tokenDataAvailable: false`).
 */
export function buildCollaborationDashboard(
  allSessions: readonly CollectedSession[],
  options: DashboardQueryOptions,
): CollaborationDashboardReport {
  const nowEpochMs = options.nowEpochMs ?? Date.now();
  const cutoffHour = Math.max(0, Math.min(12, Math.floor(options.dayCutoffHour ?? 0)));
  const todayLogical = effectiveLogicalDayAt(nowEpochMs, cutoffHour);
  const unassignedLabel = isEnglishLocale(options.locale) ? "Unassigned workspace" : "未归属工作区";
  const unknownModelLabel = isEnglishLocale(options.locale) ? "Unknown model" : "未知模型";

  let startCal: CalendarDayTuple;
  let endCal: CalendarDayTuple;

  if (options.preset === "custom") {
    const parsedStart = parseCalendarDateKey(options.customStartDate) ?? shiftCalendarDay(todayLogical, -6);
    const parsedEnd = parseCalendarDateKey(options.customEndDate) ?? todayLogical;
    if (compareCalendarDays(parsedStart, parsedEnd) <= 0) {
      startCal = parsedStart;
      endCal = parsedEnd;
    } else {
      startCal = parsedEnd;
      endCal = parsedStart;
    }
  } else {
    const days =
      options.preset === "today"
        ? 1
        : options.preset === "7d"
          ? 7
          : options.preset === "30d"
            ? 30
            : options.preset === "90d"
              ? 90
              : 365;
    startCal = shiftCalendarDay(todayLogical, -(days - 1));
    endCal = todayLogical;
  }

  // Build exact DST-safe calendar day sequence [startCal .. endCal] inclusive
  const daySlots: DashboardDaySlot[] = [];
  let cur = startCal;
  let curStartMs = dayBoundaryEpochMs(cur, cutoffHour);
  for (let offset = 0; offset < 400; offset += 1) {
    const next = shiftCalendarDay(startCal, offset + 1);
    const nextStartMs = dayBoundaryEpochMs(next, cutoffHour);
    daySlots.push({
      dateKey: formatCalendarDateKey(cur),
      dayStartEpochMs: curStartMs,
      dayEndEpochMs: nextStartMs,
    });
    if (compareCalendarDays(cur, endCal) >= 0) break;
    cur = next;
    curStartMs = nextStartMs;
  }

  const rangeStartMs = daySlots[0]!.dayStartEpochMs;
  const rangeEndMs = daySlots[daySlots.length - 1]!.dayEndEpochMs;
  const rangeWindow: TimeRangeInterval = { startMs: rangeStartMs, endMs: rangeEndMs };
  const startDateKey = daySlots[0]!.dateKey;
  const endDateKey = daySlots[daySlots.length - 1]!.dateKey;

  // Precompute merged intervals once per session and bucket sessions strictly onto overlapping DST-safe day slots.
  const intervalCache = new Map<CollectedSession, readonly TimeRangeInterval[]>();
  const daySessionsBySlot: Array<CollectedSession[] | undefined> = new Array(daySlots.length);
  const sessionSlotRange = new Map<CollectedSession, readonly [number, number]>();
  const filtered: CollectedSession[] = [];

  for (let i = 0; i < allSessions.length; i += 1) {
    const s = allSessions[i]!;
    if (options.filterProvider && s.provider !== options.filterProvider) continue;
    if (options.filterModel && (s.model?.trim() || unknownModelLabel) !== options.filterModel) continue;

    const intervals = extractSessionIntervals(s);
    intervalCache.set(s, intervals);

    let minMatchedSlot = daySlots.length;
    let maxMatchedSlot = -1;
    if (intervals.length > 0) {
      let lastAddedSlot = -1;
      for (let ivIdx = 0; ivIdx < intervals.length; ivIdx += 1) {
        const iv = intervals[ivIdx]!;
        if (iv.endMs <= rangeStartMs || iv.startMs >= rangeEndMs) continue;
        const firstIdx = findFirstSlotIndex(daySlots, iv.startMs);
        const lastIdx = findLastSlotIndex(daySlots, iv.endMs - 1);
        for (let slotIdx = firstIdx; slotIdx <= lastIdx; slotIdx += 1) {
          const slot = daySlots[slotIdx]!;
          if (Math.min(slot.dayEndEpochMs, iv.endMs) <= Math.max(slot.dayStartEpochMs, iv.startMs)) {
            continue;
          }
          if (slotIdx > lastAddedSlot) {
            let bucket = daySessionsBySlot[slotIdx];
            if (!bucket) {
              bucket = [];
              daySessionsBySlot[slotIdx] = bucket;
            }
            bucket.push(s);
            lastAddedSlot = slotIdx;
          }
          if (slotIdx < minMatchedSlot) minMatchedSlot = slotIdx;
          if (slotIdx > maxMatchedSlot) maxMatchedSlot = slotIdx;
        }
      }
    } else if (s.lastActiveAtEpochMs >= rangeStartMs && s.lastActiveAtEpochMs < rangeEndMs) {
      const slotIdx = findFirstSlotIndex(daySlots, s.lastActiveAtEpochMs);
      if (slotIdx < daySlots.length && daySlots[slotIdx]!.dayStartEpochMs <= s.lastActiveAtEpochMs) {
        let bucket = daySessionsBySlot[slotIdx];
        if (!bucket) {
          bucket = [];
          daySessionsBySlot[slotIdx] = bucket;
        }
        bucket.push(s);
        minMatchedSlot = slotIdx;
        maxMatchedSlot = slotIdx;
      }
    }

    if (minMatchedSlot <= maxMatchedSlot) {
      filtered.push(s);
      sessionSlotRange.set(s, [minMatchedSlot, maxMatchedSlot]);
    }
  }

  // 1. Headline KPIs (strictly clipped to rangeWindow)
  const combined = combineTaskSessionMetrics(filtered, { window: rangeWindow, intervalCache });
  const totalTokens = combined.totalTokens;
  const tokenDataAvailable = totalTokens !== null;

  // 2 & 3. Single pass over DST-safe day slots for both Daily Token Heatmap and 24-hour Rhythm Profile
  const rawDayCells: Array<{
    dateKey: string;
    dayStartEpochMs: number;
    totalTokens: number | null;
    activeMinutes: number;
    sessionCount: number;
  }> = new Array(daySlots.length);
  const aggHours = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    activeMinutes: 0,
    concurrentMinutes: 0,
    peakConcurrency: 0,
    providers: new Set<AgentProviderId>(),
  }));
  let maxDailyTokens = 0;
  let maxDailyMinutes = 0;
  let activeDays = 0;

  for (let slotIdx = 0; slotIdx < daySlots.length; slotIdx += 1) {
    const slot = daySlots[slotIdx]!;
    const daySessions = daySessionsBySlot[slotIdx];
    if (!daySessions || daySessions.length === 0) {
      rawDayCells[slotIdx] = {
        dateKey: slot.dateKey,
        dayStartEpochMs: slot.dayStartEpochMs,
        totalTokens: null,
        activeMinutes: 0,
        sessionCount: 0,
      };
      continue;
    }

    activeDays += 1;
    const dayWindow: TimeRangeInterval = { startMs: slot.dayStartEpochMs, endMs: slot.dayEndEpochMs };
    const dayMetrics = summarizeWindowMetrics(daySessions, dayWindow, intervalCache);
    if (dayMetrics.totalTokens !== null && dayMetrics.totalTokens > maxDailyTokens) {
      maxDailyTokens = dayMetrics.totalTokens;
    }
    if (dayMetrics.dedupActiveMinutes > maxDailyMinutes) {
      maxDailyMinutes = dayMetrics.dedupActiveMinutes;
    }
    rawDayCells[slotIdx] = {
      dateKey: slot.dateKey,
      dayStartEpochMs: slot.dayStartEpochMs,
      totalTokens: dayMetrics.totalTokens,
      activeMinutes: dayMetrics.dedupActiveMinutes,
      sessionCount: daySessions.length,
    };

    accumulateDayHourlyConcurrency(
      daySessions,
      slot.dayStartEpochMs,
      slot.dayEndEpochMs,
      aggHours,
      undefined,
      intervalCache,
    );
  }

  // Uniform unit normalization (P1-11): NEVER mix tokens & activeMinutes on the same denominator!
  const useTokenScale = maxDailyTokens > 0;
  const heatmap: DailyTokenHeatmapCell[] = rawDayCells.map((c) => {
    const score = useTokenScale ? (c.totalTokens ?? 0) : c.activeMinutes;
    const denominator = useTokenScale ? maxDailyTokens : maxDailyMinutes;
    return Object.freeze({
      dateKey: c.dateKey,
      dayStartEpochMs: c.dayStartEpochMs,
      totalTokens: c.totalTokens,
      tokenDataAvailable: c.totalTokens !== null,
      activeMinutes: c.activeMinutes,
      sessionCount: c.sessionCount,
      intensityLevel: computeIntensityLevel(score, denominator),
    });
  });

  const hourlyBuckets: HourlyConcurrencyBucket[] = aggHours.map((h) =>
    Object.freeze({
      hour: h.hour,
      activeMinutes: h.activeMinutes,
      concurrentMinutes: h.concurrentMinutes,
      peakConcurrency: h.peakConcurrency,
      providers: Object.freeze([...h.providers].sort()),
    }),
  );
  let peakHour: number | null = null;
  let peakMinutes = 0;
  let totalParallelMinutes = 0;
  let peakConcurrency = 0;
  for (const h of hourlyBuckets) {
    totalParallelMinutes += h.concurrentMinutes;
    if (h.peakConcurrency > peakConcurrency) peakConcurrency = h.peakConcurrency;
    if (h.activeMinutes > peakMinutes) {
      peakMinutes = h.activeMinutes;
      peakHour = h.hour;
    }
  }
  const rhythm: DashboardRhythmProfile = Object.freeze({
    hourlyBuckets: Object.freeze(hourlyBuckets),
    peakHour,
    peakHourLabel:
      peakHour !== null
        ? `${String(peakHour).padStart(2, "0")}:00–${String((peakHour + 1) % 24).padStart(2, "0")}:00`
        : "—",
    totalParallelMinutes,
    peakConcurrency,
  });

  // 4. Agent Distribution (honest missing-data flags)
  const agents: DashboardAgentDistributionRow[] = combined.providers.map((p) => {
    const sharePercent =
      p.totalTokens !== null && totalTokens !== null && totalTokens > 0
        ? Math.round((p.totalTokens / totalTokens) * 1000) / 10
        : null;
    return Object.freeze({
      provider: p.provider,
      totalTokens: p.totalTokens,
      tokenDataAvailable: p.totalTokens !== null,
      sharePercent,
      dedupActiveMinutes: p.dedupActiveMinutes,
      sessionCount: p.sessionCount,
    });
  });

  // 5. Model Distribution (with cache hit rate %)
  const byModel = new Map<string, CollectedSession[]>();
  for (const s of filtered) {
    const modelKey = s.model?.trim() || unknownModelLabel;
    let list = byModel.get(modelKey);
    if (!list) {
      list = [];
      byModel.set(modelKey, list);
    }
    list.push(s);
  }
  const models: DashboardModelDistributionRow[] = [...byModel.entries()]
    .map(([model, list]) => {
      const m = combineTaskSessionMetrics(list, { window: rangeWindow, intervalCache });
      let roundCount = 0;
      for (let i = 0; i < list.length; i += 1) roundCount += list[i]!.rounds.length;
      return Object.freeze({
        model,
        totalTokens: m.totalTokens,
        tokenDataAvailable: m.totalTokens !== null,
        roundCount,
        cacheHitRatePercent: m.cacheHitRate !== null ? Math.round(m.cacheHitRate * 1000) / 10 : null,
        dedupActiveMinutes: m.dedupActiveMinutes,
        sessionCount: list.length,
      });
    })
    .sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1) || b.dedupActiveMinutes - a.dedupActiveMinutes);

  // 6. Project Effort Distribution with manual attribution overrides & clipped active intervals (no idle-gap inflation!)
  const byProject = new Map<string, CollectedSession[]>();
  for (const s of filtered) {
    const proj = resolveProjectName(s, options.projectAttributionOverrides, unassignedLabel);
    let list = byProject.get(proj);
    if (!list) {
      list = [];
      byProject.set(proj, list);
    }
    list.push(s);
  }

  const projectsRaw: DashboardProjectDistributionRow[] = [...byProject.entries()].map(
    ([projectName, list]) => {
      const m = summarizeWindowMetrics(list, rangeWindow, intervalCache);
      const workspacePath = list.find((s) => s.workspacePath)?.workspacePath;

      // Bucket project sessions directly onto their overlapping day slots instead of scanning all 365 days × list.
      const projectBySlot = new Map<number, CollectedSession[]>();
      for (let i = 0; i < list.length; i += 1) {
        const s = list[i]!;
        const range = sessionSlotRange.get(s);
        if (!range) continue;
        for (let slotIdx = range[0]; slotIdx <= range[1]; slotIdx += 1) {
          let bucket = projectBySlot.get(slotIdx);
          if (!bucket) {
            bucket = [];
            projectBySlot.set(slotIdx, bucket);
          }
          bucket.push(s);
        }
      }

      const sortedSlotIndices = [...projectBySlot.keys()].sort((a, b) => b - a);
      const dayGroups: ProjectDrilldownDayGroup[] = [];
      for (let k = 0; k < sortedSlotIndices.length; k += 1) {
        const slotIdx = sortedSlotIndices[k]!;
        const slot = daySlots[slotIdx]!;
        const slotSessions = projectBySlot.get(slotIdx)!;
        const dayWin: TimeRangeInterval = {
          startMs: slot.dayStartEpochMs,
          endMs: slot.dayEndEpochMs,
        };
        const overlappingSessions: CollectedSession[] = [];
        const refs: ProjectDrilldownSessionRef[] = [];
        for (let i = 0; i < slotSessions.length; i += 1) {
          const s = slotSessions[i]!;
          const intervals = intervalCache.get(s) ?? extractSessionIntervals(s);
          let hasOverlap = false;
          for (let ivIdx = 0; ivIdx < intervals.length; ivIdx += 1) {
            const iv = intervals[ivIdx]!;
            if (Math.min(dayWin.endMs, iv.endMs) > Math.max(dayWin.startMs, iv.startMs)) {
              hasOverlap = true;
              break;
            }
          }
          const sm = summarizeSingleSessionWindow(s, dayWin, intervalCache);
          if (!hasOverlap && sm.dedupActiveMinutes <= 0) continue;
          overlappingSessions.push(s);
          refs.push(
            Object.freeze({
              sessionId: s.sessionId,
              provider: s.provider,
              title: s.title,
              dateKey: slot.dateKey,
              activeMinutes: sm.dedupActiveMinutes,
              tokens: sm.totalTokens,
              ...(s.boundNotePath ? { boundNotePath: s.boundNotePath } : {}),
              ...(s.boundBlockId ? { boundBlockId: s.boundBlockId } : {}),
              ...(s.workspacePath ? { workspacePath: s.workspacePath } : {}),
            }),
          );
        }
        if (refs.length === 0) continue;
        const dm =
          overlappingSessions.length === 1
            ? { dedupActiveMinutes: refs[0]!.activeMinutes, totalTokens: refs[0]!.tokens }
            : summarizeWindowMetrics(overlappingSessions, dayWin, intervalCache);
        dayGroups.push(
          Object.freeze({
            dateKey: slot.dateKey,
            activeMinutes: dm.dedupActiveMinutes,
            tokens: dm.totalTokens,
            sessions: Object.freeze(refs),
          }),
        );
      }

      return Object.freeze({
        projectName,
        totalTokens: m.totalTokens,
        tokenDataAvailable: m.totalTokens !== null,
        dedupActiveMinutes: m.dedupActiveMinutes,
        sessionCount: list.length,
        ...(workspacePath ? { workspacePath } : {}),
        dayGroups: Object.freeze(dayGroups),
      });
    },
  );

  const sortField = options.projectSortField ?? "duration";
  const sortDir = options.projectSortDirection ?? "desc";
  const mul = sortDir === "asc" ? 1 : -1;
  const projects = [...projectsRaw].sort((a, b) => {
    if (sortField === "name") return mul * a.projectName.localeCompare(b.projectName);
    if (sortField === "tokens") return mul * ((a.totalTokens ?? -1) - (b.totalTokens ?? -1));
    if (sortField === "sessions") return mul * (a.sessionCount - b.sessionCount);
    return mul * (a.dedupActiveMinutes - b.dedupActiveMinutes);
  });

  return Object.freeze({
    preset: options.preset,
    startDateKey,
    endDateKey,
    totalTokens,
    tokenDataAvailable,
    dedupedActiveMinutes: combined.dedupActiveMinutes,
    sessionCount: filtered.length,
    activeDays,
    heatmap: Object.freeze(heatmap),
    rhythm,
    agents: Object.freeze(agents),
    models: Object.freeze(models),
    projects: Object.freeze(projects),
  });
}

/**
 * Generates a structured Markdown Collaboration Brief for `[复制简报]` (`M15`).
 */
export function formatCollaborationBrief(
  report: CollaborationDashboardReport,
  locale = "zh-CN",
): string {
  const en = isEnglishLocale(locale);
  const unavailable = en ? "Usage unavailable" : "用量未提供";
  const tokenText = report.tokenDataAvailable ? formatMetricTokens(report.totalTokens, unavailable) : unavailable;

  if (en) {
    return [
      `# AI Collaboration Brief (${report.startDateKey} ~ ${report.endDateKey})`,
      "",
      `- **Active Collaboration (deduped)**: ${formatDurationCompact(report.dedupedActiveMinutes)}`,
      `- **Total Tokens**: ${tokenText}`,
      `- **Sessions**: ${report.sessionCount} (${report.activeDays} active days)`,
      `- **Peak Concurrency**: ${report.rhythm.peakConcurrency}x · Parallel ${formatDurationCompact(report.rhythm.totalParallelMinutes)} · Peak ${report.rhythm.peakHourLabel}`,
      "",
      "## Agent Distribution",
      ...report.agents.map((a) => {
        const tok = a.tokenDataAvailable ? formatMetricTokens(a.totalTokens, unavailable) : unavailable;
        const pct = a.sharePercent !== null ? ` (${a.sharePercent}%)` : "";
        return `- **${a.provider}**: ${formatDurationCompact(a.dedupActiveMinutes)} · ${tok}${pct} · ${a.sessionCount} sessions`;
      }),
      "",
      "## Project Effort",
      ...report.projects.map((p) => {
        const tok = p.tokenDataAvailable ? formatMetricTokens(p.totalTokens, unavailable) : unavailable;
        return `- **[[${p.projectName}]]**: ${formatDurationCompact(p.dedupActiveMinutes)} · ${tok} · ${p.sessionCount} sessions`;
      }),
      "",
    ].join("\n");
  }

  const lines: string[] = [
    `# AI 协作简报（${report.startDateKey} ~ ${report.endDateKey}）`,
    "",
    `- **协作时长（去重）**：${formatDurationCompact(report.dedupedActiveMinutes)}`,
    `- **总 Token**：${tokenText}`,
    `- **会话总数**：${report.sessionCount}（活跃 ${report.activeDays} 天）`,
    `- **并发峰值**：${report.rhythm.peakConcurrency} 路并行 · 累计并行 ${formatDurationCompact(report.rhythm.totalParallelMinutes)} · 高峰时段 ${report.rhythm.peakHourLabel}`,
    "",
    "## Agent 分布",
    ...report.agents.map((a) => {
      const tok = a.tokenDataAvailable ? formatMetricTokens(a.totalTokens, unavailable) : unavailable;
      const pct = a.sharePercent !== null ? ` (${a.sharePercent}%)` : "";
      return `- **${a.provider}**：${formatDurationCompact(a.dedupActiveMinutes)} · ${tok}${pct} · ${a.sessionCount} 会话`;
    }),
    "",
    "## 项目投入",
    ...report.projects.map((p) => {
      const tok = p.tokenDataAvailable ? formatMetricTokens(p.totalTokens, unavailable) : unavailable;
      return `- **[[${p.projectName}]]**：${formatDurationCompact(p.dedupActiveMinutes)} · ${tok} · ${p.sessionCount} 会话`;
    }),
    "",
  ];
  return lines.join("\n");
}
