import type { CollectedSession } from "../agent-deck/collectors/collector-types";
import {
  combineTaskSessionMetrics,
  computeHourlyConcurrencyBuckets,
  extractSessionIntervals,
  formatMetricTokens,
  type HourlyConcurrencyBucket,
  type TimeRangeInterval,
} from "./metrics";
import { formatDurationCompact } from "./pomo-rail";
import { resolveEffectiveLogicalDate } from "./spiral-v2";
import type { AgentProviderId } from "./v2-types";

export type DashboardRangePreset = "7d" | "30d" | "90d" | "365d" | "custom";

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

function parseCalendarDateKey(dateKey?: string): CalendarDayTuple | undefined {
  if (!dateKey) return undefined;
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(dateKey.trim());
  if (!match) return undefined;
  return Object.freeze({
    year: Number.parseInt(match[1]!, 10),
    month: Number.parseInt(match[2]!, 10),
    day: Number.parseInt(match[3]!, 10),
  });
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
      options.preset === "7d"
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
  const daySlots: Array<{
    readonly dateKey: string;
    readonly dayStartEpochMs: number;
    readonly dayEndEpochMs: number;
  }> = [];
  for (let offset = 0; offset < 400; offset += 1) {
    const cur = shiftCalendarDay(startCal, offset);
    const next = shiftCalendarDay(startCal, offset + 1);
    daySlots.push({
      dateKey: formatCalendarDateKey(cur),
      dayStartEpochMs: dayBoundaryEpochMs(cur, cutoffHour),
      dayEndEpochMs: dayBoundaryEpochMs(next, cutoffHour),
    });
    if (compareCalendarDays(cur, endCal) >= 0) break;
  }

  const rangeStartMs = daySlots[0]!.dayStartEpochMs;
  const rangeEndMs = daySlots[daySlots.length - 1]!.dayEndEpochMs;
  const rangeWindow: TimeRangeInterval = { startMs: rangeStartMs, endMs: rangeEndMs };
  const startDateKey = daySlots[0]!.dateKey;
  const endDateKey = daySlots[daySlots.length - 1]!.dateKey;

  const filtered = allSessions.filter((s) => {
    if (s.lastActiveAtEpochMs < rangeStartMs || s.startedAtEpochMs >= rangeEndMs) return false;
    if (options.filterProvider && s.provider !== options.filterProvider) return false;
    if (options.filterModel && (s.model?.trim() || unknownModelLabel) !== options.filterModel) return false;
    return true;
  });

  // 1. Headline KPIs (strictly clipped to rangeWindow)
  const combined = combineTaskSessionMetrics(filtered, { window: rangeWindow });
  const totalTokens = combined.totalTokens;
  const tokenDataAvailable = totalTokens !== null;

  // 2. Daily Token Heatmap across every DST-safe day slot (intervals clipped strictly per day!)
  const rawDayCells: Array<{
    dateKey: string;
    dayStartEpochMs: number;
    totalTokens: number | null;
    activeMinutes: number;
    sessionCount: number;
  }> = [];

  for (const slot of daySlots) {
    const daySessions = filtered.filter(
      (s) => s.lastActiveAtEpochMs >= slot.dayStartEpochMs && s.startedAtEpochMs < slot.dayEndEpochMs,
    );
    const dayMetrics = combineTaskSessionMetrics(daySessions, {
      window: { startMs: slot.dayStartEpochMs, endMs: slot.dayEndEpochMs },
    });
    rawDayCells.push({
      dateKey: slot.dateKey,
      dayStartEpochMs: slot.dayStartEpochMs,
      totalTokens: dayMetrics.totalTokens,
      activeMinutes: dayMetrics.dedupActiveMinutes,
      sessionCount: daySessions.length,
    });
  }

  // Uniform unit normalization (P1-11): NEVER mix tokens & activeMinutes on the same denominator!
  const maxDailyTokens = rawDayCells.reduce(
    (max, c) => (c.totalTokens !== null && c.totalTokens > 0 ? Math.max(max, c.totalTokens) : max),
    0,
  );
  const maxDailyMinutes = rawDayCells.reduce((max, c) => Math.max(max, c.activeMinutes), 0);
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

  const activeDays = heatmap.filter((c) => c.sessionCount > 0).length;

  // 3. 24-hour rhythm & concurrency profile aggregated across all DST-safe day slots
  const aggHours = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    activeMinutes: 0,
    concurrentMinutes: 0,
    peakConcurrency: 0,
    providers: new Set<AgentProviderId>(),
  }));
  for (const slot of daySlots) {
    const daySessions = filtered.filter(
      (s) => s.lastActiveAtEpochMs >= slot.dayStartEpochMs && s.startedAtEpochMs < slot.dayEndEpochMs,
    );
    if (daySessions.length === 0) continue;
    const dayBuckets = computeHourlyConcurrencyBuckets(
      daySessions,
      slot.dayStartEpochMs,
      slot.dayEndEpochMs,
    );
    for (const b of dayBuckets) {
      const target = aggHours[b.hour]!;
      target.activeMinutes += b.activeMinutes;
      target.concurrentMinutes += b.concurrentMinutes;
      if (b.peakConcurrency > target.peakConcurrency) target.peakConcurrency = b.peakConcurrency;
      for (const p of b.providers) target.providers.add(p);
    }
  }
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
    const list = byModel.get(modelKey) ?? [];
    list.push(s);
    byModel.set(modelKey, list);
  }
  const models: DashboardModelDistributionRow[] = [...byModel.entries()]
    .map(([model, list]) => {
      const m = combineTaskSessionMetrics(list, { window: rangeWindow });
      const roundCount = list.reduce((sum, s) => sum + s.rounds.length, 0);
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
    const list = byProject.get(proj) ?? [];
    list.push(s);
    byProject.set(proj, list);
  }

  const projectsRaw: DashboardProjectDistributionRow[] = [...byProject.entries()].map(
    ([projectName, list]) => {
      const m = combineTaskSessionMetrics(list, { window: rangeWindow });
      const workspacePath = list.find((s) => s.workspacePath)?.workspacePath;

      const dayGroups: ProjectDrilldownDayGroup[] = [];
      for (const slot of [...daySlots].reverse()) {
        const dayWin: TimeRangeInterval = {
          startMs: slot.dayStartEpochMs,
          endMs: slot.dayEndEpochMs,
        };
        const overlappingSessions: CollectedSession[] = [];
        const refs: ProjectDrilldownSessionRef[] = [];
        for (const s of list) {
          if (s.lastActiveAtEpochMs < dayWin.startMs || s.startedAtEpochMs >= dayWin.endMs) continue;
          const intervals = extractSessionIntervals(s);
          const hasOverlap = intervals.some(
            (iv) => Math.min(dayWin.endMs, iv.endMs) > Math.max(dayWin.startMs, iv.startMs),
          );
          const sm = combineTaskSessionMetrics([s], { window: dayWin });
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
        const dm = combineTaskSessionMetrics(overlappingSessions, { window: dayWin });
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
