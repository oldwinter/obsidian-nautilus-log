import type { CollectedSession } from "../agent-deck/collectors/collector-types";
import {
  combineTaskSessionMetrics,
  computeHourlyConcurrencyBuckets,
  formatMetricTokens,
  sumUnionMinutes,
  type HourlyConcurrencyBucket,
} from "./metrics";
import { formatDurationCompact } from "./pomo-rail";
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

function formatDateKeyLocal(epochMs: number): string {
  const d = new Date(epochMs);
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function startOfDayLocal(epochMs: number): number {
  const d = new Date(epochMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function parseDateKeyLocal(dateKey?: string): number | undefined {
  if (!dateKey) return undefined;
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(dateKey.trim());
  if (!match) return undefined;
  return new Date(
    Number.parseInt(match[1]!, 10),
    Number.parseInt(match[2]!, 10) - 1,
    Number.parseInt(match[3]!, 10),
  ).getTime();
}

function resolveProjectName(
  session: CollectedSession,
  overrides?: Readonly<Record<string, string>>,
): string {
  if (overrides?.[session.sessionId]) return overrides[session.sessionId]!;
  if (session.workspacePath && overrides?.[session.workspacePath]) {
    return overrides[session.workspacePath]!;
  }
  return session.projectName?.trim() || "未归属工作区";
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
 * Enforces Honest Data Policy: missing token usage is represented as `null` (`tokenDataAvailable: false`)
 * and rendered as `用量未提供` — never fabricated.
 */
export function buildCollaborationDashboard(
  allSessions: readonly CollectedSession[],
  options: DashboardQueryOptions,
): CollaborationDashboardReport {
  const nowEpochMs = options.nowEpochMs ?? Date.now();
  const todayStart = startOfDayLocal(nowEpochMs);

  let rangeStartMs: number;
  let rangeEndMs: number;

  if (options.preset === "custom") {
    const parsedStart = parseDateKeyLocal(options.customStartDate) ?? (todayStart - 6 * 86_400_000);
    const parsedEnd = parseDateKeyLocal(options.customEndDate) ?? todayStart;
    rangeStartMs = Math.min(parsedStart, parsedEnd);
    rangeEndMs = Math.max(parsedStart, parsedEnd) + 86_400_000;
  } else {
    const days =
      options.preset === "7d"
        ? 7
        : options.preset === "30d"
          ? 30
          : options.preset === "90d"
            ? 90
            : 365;
    rangeStartMs = todayStart - (days - 1) * 86_400_000;
    rangeEndMs = todayStart + 86_400_000;
  }

  const startDateKey = formatDateKeyLocal(rangeStartMs);
  const endDateKey = formatDateKeyLocal(rangeEndMs - 1);

  const filtered = allSessions.filter((s) => {
    if (s.lastActiveAtEpochMs < rangeStartMs || s.startedAtEpochMs >= rangeEndMs) return false;
    if (options.filterProvider && s.provider !== options.filterProvider) return false;
    if (options.filterModel && (s.model ?? "未知模型") !== options.filterModel) return false;
    return true;
  });

  // 1. Headline KPIs
  const combined = combineTaskSessionMetrics(filtered);
  const totalTokens = combined.totalTokens;
  const tokenDataAvailable = totalTokens !== null;

  // 2. Daily Token Heatmap across every day in range
  const dayCount = Math.max(1, Math.round((rangeEndMs - rangeStartMs) / 86_400_000));
  const rawDayCells: Array<{
    dateKey: string;
    dayStartEpochMs: number;
    totalTokens: number | null;
    activeMinutes: number;
    sessionCount: number;
  }> = [];

  for (let i = 0; i < dayCount; i += 1) {
    const dayStart = rangeStartMs + i * 86_400_000;
    const dayEnd = dayStart + 86_400_000;
    const daySessions = filtered.filter(
      (s) => s.lastActiveAtEpochMs >= dayStart && s.startedAtEpochMs < dayEnd,
    );
    const dayMetrics = combineTaskSessionMetrics(daySessions);
    rawDayCells.push({
      dateKey: formatDateKeyLocal(dayStart),
      dayStartEpochMs: dayStart,
      totalTokens: dayMetrics.totalTokens,
      activeMinutes: dayMetrics.dedupActiveMinutes,
      sessionCount: daySessions.length,
    });
  }

  const maxMetricForHeat = rawDayCells.reduce((max, c) => {
    const score = c.totalTokens !== null && c.totalTokens > 0 ? c.totalTokens : c.activeMinutes;
    return Math.max(max, score);
  }, 0);

  const heatmap: DailyTokenHeatmapCell[] = rawDayCells.map((c) => {
    const score = c.totalTokens !== null && c.totalTokens > 0 ? c.totalTokens : c.activeMinutes;
    return Object.freeze({
      dateKey: c.dateKey,
      dayStartEpochMs: c.dayStartEpochMs,
      totalTokens: c.totalTokens,
      tokenDataAvailable: c.totalTokens !== null,
      activeMinutes: c.activeMinutes,
      sessionCount: c.sessionCount,
      intensityLevel: computeIntensityLevel(score, maxMetricForHeat),
    });
  });

  const activeDays = heatmap.filter((c) => c.sessionCount > 0).length;

  // 3. 24-hour rhythm & concurrency profile aggregated across all days in range
  const aggHours = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    activeMinutes: 0,
    concurrentMinutes: 0,
    peakConcurrency: 0,
    providers: new Set<AgentProviderId>(),
  }));
  for (let i = 0; i < dayCount; i += 1) {
    const dayStart = rangeStartMs + i * 86_400_000;
    const dayEnd = dayStart + 86_400_000;
    const daySessions = filtered.filter(
      (s) => s.lastActiveAtEpochMs >= dayStart && s.startedAtEpochMs < dayEnd,
    );
    if (daySessions.length === 0) continue;
    const dayBuckets = computeHourlyConcurrencyBuckets(daySessions, dayStart);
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
    const modelKey = s.model?.trim() || "未知模型";
    const list = byModel.get(modelKey) ?? [];
    list.push(s);
    byModel.set(modelKey, list);
  }
  const models: DashboardModelDistributionRow[] = [...byModel.entries()]
    .map(([model, list]) => {
      const m = combineTaskSessionMetrics(list);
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

  // 6. Project Effort Distribution with manual attribution overrides & date-grouped drill-down
  const byProject = new Map<string, CollectedSession[]>();
  for (const s of filtered) {
    const proj = resolveProjectName(s, options.projectAttributionOverrides);
    const list = byProject.get(proj) ?? [];
    list.push(s);
    byProject.set(proj, list);
  }

  const projectsRaw: DashboardProjectDistributionRow[] = [...byProject.entries()].map(
    ([projectName, list]) => {
      const m = combineTaskSessionMetrics(list);
      const workspacePath = list.find((s) => s.workspacePath)?.workspacePath;

      const byDate = new Map<string, CollectedSession[]>();
      for (const s of list) {
        const key = formatDateKeyLocal(s.startedAtEpochMs);
        const group = byDate.get(key) ?? [];
        group.push(s);
        byDate.set(key, group);
      }

      const dayGroups: ProjectDrilldownDayGroup[] = [...byDate.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([dateKey, dayList]) => {
          const dm = combineTaskSessionMetrics(dayList);
          const refs: ProjectDrilldownSessionRef[] = dayList.map((s) => {
            const sm = combineTaskSessionMetrics([s]);
            return Object.freeze({
              sessionId: s.sessionId,
              provider: s.provider,
              title: s.title,
              dateKey,
              activeMinutes: Math.max(
                s.activeMinutes,
                sumUnionMinutes([{ startMs: s.startedAtEpochMs, endMs: s.lastActiveAtEpochMs }]),
              ),
              tokens: sm.totalTokens,
              ...(s.boundNotePath ? { boundNotePath: s.boundNotePath } : {}),
              ...(s.boundBlockId ? { boundBlockId: s.boundBlockId } : {}),
              ...(s.workspacePath ? { workspacePath: s.workspacePath } : {}),
            });
          });
          return Object.freeze({
            dateKey,
            activeMinutes: dm.dedupActiveMinutes,
            tokens: dm.totalTokens,
            sessions: Object.freeze(refs),
          });
        });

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
export function formatCollaborationBrief(report: CollaborationDashboardReport): string {
  const tokenText = report.tokenDataAvailable ? formatMetricTokens(report.totalTokens) : "用量未提供";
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
      const tok = a.tokenDataAvailable ? formatMetricTokens(a.totalTokens) : "用量未提供";
      const pct = a.sharePercent !== null ? ` (${a.sharePercent}%)` : "";
      return `- **${a.provider}**：${formatDurationCompact(a.dedupActiveMinutes)} · ${tok}${pct} · ${a.sessionCount} 会话`;
    }),
    "",
    "## 项目投入",
    ...report.projects.map((p) => {
      const tok = p.tokenDataAvailable ? formatMetricTokens(p.totalTokens) : "用量未提供";
      return `- **[[${p.projectName}]]**：${formatDurationCompact(p.dedupActiveMinutes)} · ${tok} · ${p.sessionCount} 会话`;
    }),
    "",
  ];
  return lines.join("\n");
}
