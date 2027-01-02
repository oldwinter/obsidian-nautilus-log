import { deduplicateCollectedSessions, type DeduplicatedSession } from "../../core/dedup";
import {
  computeAgentDeckDayMetrics,
  computeFourteenDayHistory,
  computeSwimlaneTracks,
  extractSessionIntervals,
  type AgentDeckDayMetrics,
  type DailyProviderHistoryPoint,
  type SwimlaneHumanBlock,
  type SwimlaneTrack,
} from "../../core/metrics";
import {
  mapToExtendedDayMinute,
  resolveDayCutoffConfig,
  resolveEffectiveLogicalDate,
} from "../../core/spiral-v2";
import type {
  AgentProviderId,
  InnerTrackSpan,
  V2Settings,
} from "../../core/v2-types";
import {
  createCollectorRegistry,
  detectInstalledProviders,
  resolveCollectorScanWindows,
  type InstalledProviderStatus,
} from "../collectors/builtin-registry";
import { IncrementalJsonlCursorStore } from "../collectors/jsonl-cursor";
import type { LocalHostPort } from "../host/host-port";

export interface DailyHistorySummary {
  readonly dateKey: string;
  readonly dayStartEpochMs: number;
  readonly activeMinutes: number;
  readonly sessionCount: number;
  readonly totalTokens: number | null;
}

export interface AgentDeckRuntimeSnapshot {
  readonly scanning: boolean;
  readonly lastScanEpochMs: number | null;
  readonly deduplicatedCount: number;
  readonly installedProviders: readonly InstalledProviderStatus[];
  readonly allSessions: readonly DeduplicatedSession[];
  readonly todaySessions: readonly DeduplicatedSession[];
  readonly dayMetrics: AgentDeckDayMetrics;
  readonly innerTrackSpans: readonly InnerTrackSpan[];
  readonly sevenDayHistory: readonly DailyHistorySummary[];
  readonly fourteenDayHistory: readonly DailyProviderHistoryPoint[];
  readonly swimlaneTracks: readonly SwimlaneTrack[];
  readonly warnings: readonly string[];
}

export interface AgentDeckRuntimeDependencies {
  readonly host: LocalHostPort;
  readonly getSettings: () => V2Settings;
  readonly now?: () => number;
  readonly dayStartEpochMs?: (epochMs: number) => number;
  readonly formatDateKey?: (dayStartEpochMs: number) => string;
  readonly minutesOfDay?: (epochMs: number) => number;
  readonly humanBlocks?: () => readonly SwimlaneHumanBlock[];
}

function defaultDayStart(epochMs: number, cutoffHour = 0): number {
  const d = new Date(epochMs);
  const safeCutoff = Math.max(0, Math.min(12, Math.floor(cutoffHour)));
  const logical = safeCutoff > 0
    ? resolveEffectiveLogicalDate(
        { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() },
        d.getHours(),
        safeCutoff,
      )
    : { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
  return new Date(logical.year, logical.month - 1, logical.day, safeCutoff, 0, 0, 0).getTime();
}

function shiftLocalDayStart(dayStartEpochMs: number, deltaDays: number): number {
  const d = new Date(dayStartEpochMs);
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + deltaDays,
    d.getHours(),
    d.getMinutes(),
    0,
    0,
  ).getTime();
}

function defaultFormatDateKey(dayStartEpochMs: number): string {
  const d = new Date(dayStartEpochMs);
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function defaultMinutesOfDay(epochMs: number): number {
  const d = new Date(epochMs);
  return d.getHours() * 60 + d.getMinutes();
}

function parseDateKeyWindow(
  dateKey: string,
  cutoffHour: number,
): Readonly<{ readonly startMs: number; readonly endMs: number }> | undefined {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(dateKey.trim());
  if (!match) return undefined;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const safeCutoff = Math.max(0, Math.min(12, Math.floor(cutoffHour)));
  const startMs = new Date(year, month - 1, day, safeCutoff, 0, 0, 0).getTime();
  const endMs = new Date(year, month - 1, day + 1, safeCutoff, 0, 0, 0).getTime();
  return Object.freeze({ startMs, endMs });
}

function sessionOverlapsDayWindow(
  session: DeduplicatedSession,
  startMs: number,
  endMs: number,
): boolean {
  const intervals = extractSessionIntervals(session);
  if (intervals.length > 0) {
    return intervals.some((iv) => Math.min(endMs, iv.endMs) > Math.max(startMs, iv.startMs));
  }
  return session.lastActiveAtEpochMs >= startMs && session.lastActiveAtEpochMs < endMs;
}

function sessionMatchesQuery(session: DeduplicatedSession, lowerQuery: string): boolean {
  if (!lowerQuery) return true;
  if (session.sessionId.toLowerCase().includes(lowerQuery)) return true;
  if (session.mergedSourceSessionIds.some((id) => id.toLowerCase().includes(lowerQuery))) return true;
  if (session.title.toLowerCase().includes(lowerQuery)) return true;
  if (session.provider.toLowerCase().includes(lowerQuery)) return true;
  if (session.projectName?.toLowerCase().includes(lowerQuery)) return true;
  if (session.workspacePath?.toLowerCase().includes(lowerQuery)) return true;
  if (session.model?.toLowerCase().includes(lowerQuery)) return true;
  if (session.firstPrompt?.toLowerCase().includes(lowerQuery)) return true;
  return session.rounds.some(
    (round) =>
      round.taskSummary.toLowerCase().includes(lowerQuery)
      || round.conclusion.toLowerCase().includes(lowerQuery)
      || round.userPrompt.toLowerCase().includes(lowerQuery)
      || (round.assistantReply?.toLowerCase().includes(lowerQuery) ?? false),
  );
}

/**
 * Lazy, zero-leak background Agent Deck orchestrator.
 * - Performs ZERO disk/SQLite/process I/O in its constructor (preserving 10x onload zero-IO invariant).
 * - Scans installed 19+ local collectors + custom ACP incrementally using byte cursors.
 * - Respects `dayCutoffHour` / `schedulePreset`, uses DST-safe local day arithmetic,
 *   and averages 7 FULL prior days for the 7-day delta baseline.
 */
export class AgentDeckRuntime {
  readonly #deps: AgentDeckRuntimeDependencies;
  readonly #cursorStore = new IncrementalJsonlCursorStore();
  readonly #listeners = new Set<(snapshot: AgentDeckRuntimeSnapshot) => void>();
  #snapshot: AgentDeckRuntimeSnapshot;
  #initialTimer: ReturnType<typeof setTimeout> | undefined;
  #pollTimer: ReturnType<typeof setInterval> | undefined;
  #scanInFlight: Promise<AgentDeckRuntimeSnapshot> | undefined;
  #disposed = false;

  constructor(deps: AgentDeckRuntimeDependencies) {
    this.#deps = deps;
    const now = this.#now();
    const todayStart = this.#dayStart(now);
    const todayEnd = this.#nextDayStart(todayStart);
    this.#snapshot = Object.freeze({
      scanning: false,
      lastScanEpochMs: null,
      deduplicatedCount: 0,
      installedProviders: Object.freeze([]),
      allSessions: Object.freeze([]),
      todaySessions: Object.freeze([]),
      dayMetrics: computeAgentDeckDayMetrics([], {
        dayStartEpochMs: todayStart,
        dayEndEpochMs: todayEnd,
      }),
      innerTrackSpans: Object.freeze([]),
      sevenDayHistory: this.#buildHistoryDays([], todayStart, 7),
      fourteenDayHistory: this.#buildFourteenDayHistory([], todayStart),
      swimlaneTracks: Object.freeze([]),
      warnings: Object.freeze([]),
    });
  }

  get snapshot(): AgentDeckRuntimeSnapshot {
    return this.#snapshot;
  }

  subscribe(listener: (snapshot: AgentDeckRuntimeSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Schedules a lazy deferred scan (and optional periodic refresh) outside `onload()`.
   * Every timer is guaranteed to be cleared by `stopPolling()` / `dispose()`.
   */
  scheduleLazyStart(initialDelayMs = 1_500, pollIntervalMs = 30_000): void {
    if (this.#disposed || !this.#deps.host.isDesktop) return;
    if (this.#initialTimer !== undefined || this.#pollTimer !== undefined) return;
    this.#initialTimer = setTimeout(() => {
      this.#initialTimer = undefined;
      if (this.#disposed) return;
      void this.scanNow().catch(() => undefined);
      if (pollIntervalMs > 0 && !this.#disposed) {
        this.#pollTimer = setInterval(() => {
          if (this.#disposed) {
            this.#clearTimers();
            return;
          }
          void this.scanNow().catch(() => undefined);
        }, pollIntervalMs);
      }
    }, initialDelayMs);
  }

  stopPolling(): void {
    this.#clearTimers();
  }

  async scanNow(): Promise<AgentDeckRuntimeSnapshot> {
    if (this.#disposed) return this.#snapshot;
    if (this.#scanInFlight) return this.#scanInFlight;
    this.#scanInFlight = this.#executeScan().finally(() => {
      this.#scanInFlight = undefined;
    });
    return this.#scanInFlight;
  }

  /**
   * Rebuilds the swimlane tracks from the current session snapshot. Used when the human-block
   * source (today's V2 journal / Pomodoro settlement) changes without a collector rescan, so a
   * standalone Agent Deck can show the `人类 / Human` lane immediately.
   */
  refreshSwimlaneTracks(): void {
    if (this.#disposed || this.#snapshot.lastScanEpochMs === null) return;
    const todayStart = this.#dayStart(this.#now());
    const todayEnd = this.#nextDayStart(todayStart);
    this.#snapshot = Object.freeze({
      ...this.#snapshot,
      swimlaneTracks: this.#buildSwimlaneTracks(
        this.#snapshot.todaySessions,
        todayStart,
        todayEnd,
      ),
    });
    this.#emit();
  }

  searchSessions(
    query: string,
    windowDays: 7 | 30 | 120 = 7,
  ): readonly DeduplicatedSession[] {
    const lower = query.trim().toLowerCase();
    const cutoff = this.#shiftDay(this.#dayStart(this.#now()), -(windowDays - 1));
    return Object.freeze(
      this.#snapshot.allSessions.filter(
        (session) =>
          session.lastActiveAtEpochMs >= cutoff && sessionMatchesQuery(session, lower),
      ),
    );
  }

  #resolveWindowForDateKey(
    dateKey: string,
  ): Readonly<{ readonly startMs: number; readonly endMs: number }> | undefined {
    const entry =
      this.#snapshot.fourteenDayHistory.find((day) => day.dateKey === dateKey)
      ?? this.#snapshot.sevenDayHistory.find((day) => day.dateKey === dateKey);
    if (entry) {
      return { startMs: entry.dayStartEpochMs, endMs: this.#nextDayStart(entry.dayStartEpochMs) };
    }
    if (this.#deps.dayStartEpochMs) {
      const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(dateKey.trim());
      if (!match) return undefined;
      const targetUtcMs = Date.UTC(
        Number.parseInt(match[1]!, 10),
        Number.parseInt(match[2]!, 10) - 1,
        Number.parseInt(match[3]!, 10),
      );
      const todayStart = this.#dayStart(this.#now());
      const todayKey = this.#dateKey(todayStart);
      const todayMatch = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(todayKey.trim());
      if (todayMatch) {
        const todayUtcMs = Date.UTC(
          Number.parseInt(todayMatch[1]!, 10),
          Number.parseInt(todayMatch[2]!, 10) - 1,
          Number.parseInt(todayMatch[3]!, 10),
        );
        const offsetDays = Math.round((targetUtcMs - todayUtcMs) / 86_400_000);
        const startMs = this.#shiftDay(todayStart, offsetDays);
        return { startMs, endMs: this.#nextDayStart(startMs) };
      }
    }
    return parseDateKeyWindow(dateKey, this.#cutoffHour());
  }

  sessionsForDateKey(dateKey: string): readonly DeduplicatedSession[] {
    const window = this.#resolveWindowForDateKey(dateKey);
    if (!window) return Object.freeze([]);
    return Object.freeze(
      this.#snapshot.allSessions.filter((s) =>
        sessionOverlapsDayWindow(s, window.startMs, window.endMs),
      ),
    );
  }

  innerTrackSpansForDateKey(dateKey: string): readonly InnerTrackSpan[] {
    const window = this.#resolveWindowForDateKey(dateKey);
    if (!window) return Object.freeze([]);
    return this.#toInnerTrackSpans(this.sessionsForDateKey(dateKey), window.startMs, window.endMs);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#clearTimers();
    this.#listeners.clear();
    this.#cursorStore.clear();
  }

  #clearTimers(): void {
    if (this.#initialTimer !== undefined) {
      clearTimeout(this.#initialTimer);
      this.#initialTimer = undefined;
    }
    if (this.#pollTimer !== undefined) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = undefined;
    }
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : Date.now();
  }

  #cutoffHour(): number {
    const settings = this.#deps.getSettings();
    const cfg = resolveDayCutoffConfig(settings.schedulePreset, {
      startHour: settings.customStartHour,
      endHour: settings.customEndHour,
      cutoffHour: settings.dayCutoffHour,
    });
    return cfg.cutoffHour;
  }

  #dayStart(epochMs: number): number {
    if (this.#deps.dayStartEpochMs) return this.#deps.dayStartEpochMs(epochMs);
    return defaultDayStart(epochMs, this.#cutoffHour());
  }

  #shiftDay(dayStartEpochMs: number, deltaDays: number): number {
    if (this.#deps.dayStartEpochMs) return dayStartEpochMs + deltaDays * 86_400_000;
    return shiftLocalDayStart(dayStartEpochMs, deltaDays);
  }

  #nextDayStart(dayStartEpochMs: number): number {
    return this.#shiftDay(dayStartEpochMs, 1);
  }

  #dateKey(dayStartEpochMs: number): string {
    return this.#deps.formatDateKey
      ? this.#deps.formatDateKey(dayStartEpochMs)
      : defaultFormatDateKey(dayStartEpochMs);
  }

  #minutesOfDay(epochMs: number): number {
    return this.#deps.minutesOfDay
      ? this.#deps.minutesOfDay(epochMs)
      : defaultMinutesOfDay(epochMs);
  }

  #emit(): void {
    if (this.#disposed) return;
    for (const listener of [...this.#listeners]) listener(this.#snapshot);
  }

  #buildHistoryDays(
    sessions: readonly DeduplicatedSession[],
    todayStartEpochMs: number,
    count: number,
  ): readonly DailyHistorySummary[] {
    const days: DailyHistorySummary[] = [];
    for (let offset = count - 1; offset >= 0; offset -= 1) {
      const dayStart = this.#shiftDay(todayStartEpochMs, -offset);
      const dayEnd = this.#nextDayStart(dayStart);
      const metrics = computeAgentDeckDayMetrics(sessions, {
        dayStartEpochMs: dayStart,
        dayEndEpochMs: dayEnd,
        includeHourlyBuckets: false,
      });
      days.push(
        Object.freeze({
          dateKey: this.#dateKey(dayStart),
          dayStartEpochMs: dayStart,
          activeMinutes: metrics.dedupActiveMinutes,
          sessionCount: metrics.sessionCount,
          totalTokens: metrics.totalTokens,
        }),
      );
    }
    return Object.freeze(days);
  }

  #buildFourteenDayHistory(
    sessions: readonly DeduplicatedSession[],
    todayStartEpochMs: number,
  ): readonly DailyProviderHistoryPoint[] {
    const todayKey = this.#dateKey(todayStartEpochMs);
    const endLogicalDate = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(todayKey)
      ? todayKey
      : defaultFormatDateKey(todayStartEpochMs);
    const [endYear, endMonth, endDay] = endLogicalDate.split("-").map((part) => Number.parseInt(part, 10));
    const endUtcMs = Date.UTC(endYear ?? 1970, (endMonth ?? 1) - 1, endDay ?? 1);

    return computeFourteenDayHistory(sessions, endLogicalDate, 14, {
      cutoffHour: this.#cutoffHour(),
      resolveDayWindow: (date) => {
        const offsetDays = Math.round(
          (Date.UTC(date.year, date.month - 1, date.day) - endUtcMs) / 86_400_000,
        );
        const startMs = this.#shiftDay(todayStartEpochMs, offsetDays);
        return { startMs, endMs: this.#nextDayStart(startMs) };
      },
    });
  }

  #buildSwimlaneTracks(
    sessions: readonly DeduplicatedSession[],
    todayStartEpochMs: number,
    todayEndEpochMs: number,
  ): readonly SwimlaneTrack[] {
    const settings = this.#deps.getSettings();
    const cutoffConfig = resolveDayCutoffConfig(settings.schedulePreset, {
      startHour: settings.customStartHour,
      endHour: settings.customEndHour,
      cutoffHour: settings.dayCutoffHour,
    });
    const dayEndMinute = 1440 + cutoffConfig.cutoffHour * 60;
    return computeSwimlaneTracks(
      sessions,
      this.#deps.humanBlocks ? this.#deps.humanBlocks() : [],
      {
        dayStartEpochMs: todayStartEpochMs,
        dayEndEpochMs: todayEndEpochMs,
        cutoffHour: cutoffConfig.cutoffHour,
        startMinutes: cutoffConfig.cutoffHour * 60,
        endMinutes: dayEndMinute,
        epochMsToMinute: (epochMs) =>
          epochMs >= todayEndEpochMs
            ? dayEndMinute
            : mapToExtendedDayMinute(this.#minutesOfDay(epochMs), cutoffConfig),
      },
    );
  }

  #toInnerTrackSpans(
    sessions: readonly DeduplicatedSession[],
    dayStartEpochMs: number,
    dayEndEpochMs = this.#nextDayStart(dayStartEpochMs),
  ): readonly InnerTrackSpan[] {
    const settings = this.#deps.getSettings();
    const cutoffConfig = resolveDayCutoffConfig(settings.schedulePreset, {
      startHour: settings.customStartHour,
      endHour: settings.customEndHour,
      cutoffHour: settings.dayCutoffHour,
    });
    const dayEndMinute = 1440 + cutoffConfig.cutoffHour * 60;

    const spans: InnerTrackSpan[] = [];
    for (const session of sessions) {
      const rawIntervals = extractSessionIntervals(session);
      const totalSessionMs = rawIntervals.reduce((sum, iv) => sum + Math.max(0, iv.endMs - iv.startMs), 0);
      const clippedIntervals: Array<{ startMs: number; endMs: number }> = [];
      for (const iv of rawIntervals) {
        const startMs = Math.max(dayStartEpochMs, iv.startMs);
        const endMs = Math.min(dayEndEpochMs, iv.endMs);
        if (endMs > startMs) clippedIntervals.push({ startMs, endMs });
      }
      if (rawIntervals.length === 0) {
        const clippedStart = Math.max(dayStartEpochMs, session.startedAtEpochMs);
        const clippedEnd = Math.min(
          dayEndEpochMs,
          Math.max(clippedStart + 60_000, session.lastActiveAtEpochMs),
        );
        if (clippedEnd > clippedStart) clippedIntervals.push({ startMs: clippedStart, endMs: clippedEnd });
      }
      if (clippedIntervals.length === 0) continue;

      const sessionTotalTokens = session.usage.totalTokens;
      const status =
        session.status === "waiting-reply"
          ? ("NEEDOK?" as const)
          : session.status === "completed"
            ? ("DONE" as const)
            : session.status === "error"
              ? ("PAUSED" as const)
              : ("DOING" as const);

      for (let idx = 0; idx < clippedIntervals.length; idx += 1) {
        const iv = clippedIntervals[idx]!;
        const rawStartMin = this.#minutesOfDay(iv.startMs);
        const rawEndMin = this.#minutesOfDay(iv.endMs);
        const startMinutes = mapToExtendedDayMinute(rawStartMin, cutoffConfig);
        let endMinutes =
          iv.endMs >= dayEndEpochMs
            ? dayEndMinute
            : mapToExtendedDayMinute(rawEndMin, cutoffConfig);
        if (endMinutes <= startMinutes) {
          endMinutes = Math.min(dayEndMinute, startMinutes + Math.max(1, Math.round((iv.endMs - iv.startMs) / 60_000)));
        }
        if (endMinutes <= startMinutes) continue;

        const fraction = totalSessionMs > 0
          ? Math.max(0, Math.min(1, (iv.endMs - iv.startMs) / totalSessionMs))
          : 1 / clippedIntervals.length;
        const allocatedTokens =
          sessionTotalTokens !== undefined && Number.isFinite(sessionTotalTokens)
            ? Math.round(sessionTotalTokens * fraction)
            : undefined;

        spans.push(
          Object.freeze({
            id:
              clippedIntervals.length === 1
                ? `deck-${session.provider}-${session.sessionId}`
                : `deck-${session.provider}-${session.sessionId}-${idx}`,
            sessionId: session.sessionId,
            provider: session.provider,
            title: session.title,
            startMinutes,
            endMinutes,
            status,
            ...(allocatedTokens !== undefined ? { tokens: allocatedTokens } : {}),
            ...(session.boundBlockId ? { blockId: session.boundBlockId } : {}),
            ...(session.boundNotePath ? { sourcePath: session.boundNotePath } : {}),
          }),
        );
      }
    }
    return Object.freeze(spans);
  }

  async #executeScan(): Promise<AgentDeckRuntimeSnapshot> {
    this.#snapshot = Object.freeze({ ...this.#snapshot, scanning: true });
    this.#emit();

    let completed = false;
    try {
      const settings = this.#deps.getSettings();
      const nowEpochMs = this.#now();
      const todayStartEpochMs = this.#dayStart(nowEpochMs);
      const todayEndEpochMs = this.#nextDayStart(todayStartEpochMs);

      const collectors = createCollectorRegistry(settings.customAcpProviders);
      const installedProviders = await detectInstalledProviders(
        this.#deps.host,
        settings.customAcpProviders,
        settings.primaryAgents,
      );
      const installedIds = new Set<AgentProviderId>(
        installedProviders.filter((p) => p.installed).map((p) => p.catalog.id),
      );
      // Scan at least 8 calendar days so the 7-day delta averages 7 FULL prior days!
      const effectiveHistoryWindow = Math.max(8, settings.historyWindowDays);
      const fullHistorySince = this.#shiftDay(todayStartEpochMs, -(effectiveHistoryWindow - 1));
      const windows = resolveCollectorScanWindows(
        collectors.filter((c) => installedIds.has(c.catalog.id)),
        settings.primaryAgents,
        todayStartEpochMs,
        effectiveHistoryWindow,
        fullHistorySince,
      );

      const results = await Promise.all(
        windows.map((win) =>
          win.collector
            .scan(this.#deps.host, {
              nowEpochMs,
              sinceEpochMs: win.sinceEpochMs,
              cursorStore: this.#cursorStore,
            })
            .catch((error) =>
              Object.freeze({
                provider: win.collector.catalog.id,
                installed: true,
                sessions: Object.freeze([]),
                scannedFiles: 0,
                durationMs: 0,
                warning: error instanceof Error ? error.message : String(error),
              }),
            ),
        ),
      );

      if (this.#disposed) return this.#snapshot;

      // Prune cursor/session entries older than the active history window to keep long-lived heap bounded
      const pruneCutoffMs = this.#shiftDay(todayStartEpochMs, -(effectiveHistoryWindow + 1));
      this.#cursorStore.pruneStale(pruneCutoffMs);

      const rawSessions = results.flatMap((r) => [...r.sessions]);
      const warnings = results
        .map((r) => r.warning)
        .filter((w): w is string => typeof w === "string" && w.length > 0);

      const dedup = deduplicateCollectedSessions(rawSessions);
      // Compute 8 calendar days: prior 7 FULL days (`slice(0, 7)`) for 7-day baseline, latest 7 days (`slice(1)`) for UI pills
      const eightDayHistory = this.#buildHistoryDays(dedup.sessions, todayStartEpochMs, 8);
      const previousSevenFullDays = eightDayHistory.slice(0, 7).map((d) => d.activeMinutes);
      const sevenDayHistory = Object.freeze(eightDayHistory.slice(1));
      const dayMetrics = computeAgentDeckDayMetrics(dedup.sessions, {
        dayStartEpochMs: todayStartEpochMs,
        dayEndEpochMs: todayEndEpochMs,
        previousSevenDayDailyMinutes: previousSevenFullDays,
        hourOfEpochMs: (ms) => Math.floor(this.#minutesOfDay(ms) / 60),
      });
      const todaySessions = Object.freeze(
        dedup.sessions.filter((s) =>
          sessionOverlapsDayWindow(s, todayStartEpochMs, todayEndEpochMs),
        ),
      );
      const innerTrackSpans = this.#toInnerTrackSpans(todaySessions, todayStartEpochMs, todayEndEpochMs);
      const fourteenDayHistory = this.#buildFourteenDayHistory(dedup.sessions, todayStartEpochMs);
      const swimlaneTracks = this.#buildSwimlaneTracks(
        todaySessions,
        todayStartEpochMs,
        todayEndEpochMs,
      );

      this.#snapshot = Object.freeze({
        scanning: false,
        lastScanEpochMs: nowEpochMs,
        deduplicatedCount: dedup.deduplicatedCount,
        installedProviders,
        allSessions: dedup.sessions,
        todaySessions,
        dayMetrics,
        innerTrackSpans,
        sevenDayHistory,
        fourteenDayHistory,
        swimlaneTracks,
        warnings: Object.freeze(warnings),
      });
      completed = true;
      this.#emit();
      return this.#snapshot;
    } finally {
      if (!completed && this.#snapshot.scanning) {
        this.#snapshot = Object.freeze({ ...this.#snapshot, scanning: false });
        if (!this.#disposed) this.#emit();
      }
    }
  }
}
