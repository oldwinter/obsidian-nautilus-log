import { deduplicateCollectedSessions, type DeduplicatedSession } from "../../core/dedup";
import {
  computeAgentDeckDayMetrics,
  type AgentDeckDayMetrics,
} from "../../core/metrics";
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
  readonly warnings: readonly string[];
}

export interface AgentDeckRuntimeDependencies {
  readonly host: LocalHostPort;
  readonly getSettings: () => V2Settings;
  readonly now?: () => number;
  readonly dayStartEpochMs?: (epochMs: number) => number;
  readonly formatDateKey?: (dayStartEpochMs: number) => string;
  readonly minutesOfDay?: (epochMs: number) => number;
}

function defaultDayStart(epochMs: number): number {
  const d = new Date(epochMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function defaultFormatDateKey(dayStartEpochMs: number): string {
  const d = new Date(dayStartEpochMs);
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function defaultMinutesOfDay(epochMs: number): number {
  const d = new Date(epochMs);
  return d.getHours() * 60 + d.getMinutes();
}

function sessionMatchesQuery(session: DeduplicatedSession, lowerQuery: string): boolean {
  if (!lowerQuery) return true;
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
 * - Runs container deduplication (`dedup.ts`) and interval-union metrics (`metrics.ts`).
 * - Emits live `InnerTrackSpan[]` for Spiral Day and full KPI/session snapshots for Agent Deck Sidebar.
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
    this.#snapshot = Object.freeze({
      scanning: false,
      lastScanEpochMs: null,
      deduplicatedCount: 0,
      installedProviders: Object.freeze([]),
      allSessions: Object.freeze([]),
      todaySessions: Object.freeze([]),
      dayMetrics: computeAgentDeckDayMetrics([], { dayStartEpochMs: todayStart }),
      innerTrackSpans: Object.freeze([]),
      sevenDayHistory: this.#buildSevenDayHistory([], todayStart),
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
   * Every timer is guaranteed to be cleared by `dispose()`.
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

  async scanNow(): Promise<AgentDeckRuntimeSnapshot> {
    if (this.#disposed) return this.#snapshot;
    if (this.#scanInFlight) return this.#scanInFlight;
    this.#scanInFlight = this.#executeScan().finally(() => {
      this.#scanInFlight = undefined;
    });
    return this.#scanInFlight;
  }

  searchSessions(
    query: string,
    windowDays: 7 | 30 | 120 = 7,
  ): readonly DeduplicatedSession[] {
    const lower = query.trim().toLowerCase();
    const cutoff = this.#dayStart(this.#now()) - (windowDays - 1) * 86_400_000;
    return Object.freeze(
      this.#snapshot.allSessions.filter(
        (session) =>
          session.lastActiveAtEpochMs >= cutoff && sessionMatchesQuery(session, lower),
      ),
    );
  }

  sessionsForDateKey(dateKey: string): readonly DeduplicatedSession[] {
    const entry = this.#snapshot.sevenDayHistory.find((day) => day.dateKey === dateKey);
    if (!entry) return Object.freeze([]);
    const end = entry.dayStartEpochMs + 86_400_000;
    return Object.freeze(
      this.#snapshot.allSessions.filter(
        (s) => s.lastActiveAtEpochMs >= entry.dayStartEpochMs && s.startedAtEpochMs < end,
      ),
    );
  }

  innerTrackSpansForDateKey(dateKey: string): readonly InnerTrackSpan[] {
    const entry = this.#snapshot.sevenDayHistory.find((day) => day.dateKey === dateKey);
    if (!entry) return Object.freeze([]);
    return this.#toInnerTrackSpans(this.sessionsForDateKey(dateKey), entry.dayStartEpochMs);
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

  #dayStart(epochMs: number): number {
    return this.#deps.dayStartEpochMs ? this.#deps.dayStartEpochMs(epochMs) : defaultDayStart(epochMs);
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

  #buildSevenDayHistory(
    sessions: readonly DeduplicatedSession[],
    todayStartEpochMs: number,
  ): readonly DailyHistorySummary[] {
    const days: DailyHistorySummary[] = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      const dayStart = todayStartEpochMs - offset * 86_400_000;
      const metrics = computeAgentDeckDayMetrics(sessions, { dayStartEpochMs: dayStart });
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

  #toInnerTrackSpans(
    sessions: readonly DeduplicatedSession[],
    dayStartEpochMs: number,
  ): readonly InnerTrackSpan[] {
    const dayEnd = dayStartEpochMs + 86_400_000;
    const spans: InnerTrackSpan[] = [];
    for (const session of sessions) {
      const clippedStart = Math.max(dayStartEpochMs, session.startedAtEpochMs);
      const clippedEnd = Math.min(dayEnd, Math.max(clippedStart + 60_000, session.lastActiveAtEpochMs));
      const startMinutes = this.#minutesOfDay(clippedStart);
      let endMinutes = this.#minutesOfDay(clippedEnd);
      if (clippedEnd >= dayEnd) endMinutes = 1440;
      if (endMinutes <= startMinutes) endMinutes = Math.min(1440, startMinutes + Math.max(1, session.activeMinutes));
      if (endMinutes <= startMinutes) continue;

      spans.push(
        Object.freeze({
          id: `deck-${session.provider}-${session.sessionId}`,
          sessionId: session.sessionId,
          provider: session.provider,
          title: session.title,
          startMinutes,
          endMinutes,
          status:
            session.status === "waiting-reply"
              ? "NEEDOK?"
              : session.status === "completed"
                ? "DONE"
                : session.status === "error"
                  ? "PAUSED"
                  : "DOING",
          ...(session.usage.totalTokens !== undefined ? { tokens: session.usage.totalTokens } : {}),
          ...(session.boundBlockId ? { blockId: session.boundBlockId } : {}),
          ...(session.boundNotePath ? { sourcePath: session.boundNotePath } : {}),
        }),
      );
    }
    return Object.freeze(spans);
  }

  async #executeScan(): Promise<AgentDeckRuntimeSnapshot> {
    const settings = this.#deps.getSettings();
    const nowEpochMs = this.#now();
    const todayStartEpochMs = this.#dayStart(nowEpochMs);
    this.#snapshot = Object.freeze({ ...this.#snapshot, scanning: true });
    this.#emit();

    const collectors = createCollectorRegistry(settings.customAcpProviders);
    const installedProviders = await detectInstalledProviders(
      this.#deps.host,
      settings.customAcpProviders,
      settings.primaryAgents,
    );
    const installedIds = new Set<AgentProviderId>(
      installedProviders.filter((p) => p.installed).map((p) => p.catalog.id),
    );
    const windows = resolveCollectorScanWindows(
      collectors.filter((c) => installedIds.has(c.catalog.id)),
      settings.primaryAgents,
      todayStartEpochMs,
      settings.historyWindowDays,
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

    const rawSessions = results.flatMap((r) => [...r.sessions]);
    const warnings = results
      .map((r) => r.warning)
      .filter((w): w is string => typeof w === "string" && w.length > 0);

    const dedup = deduplicateCollectedSessions(rawSessions);
    const sevenDayHistory = this.#buildSevenDayHistory(dedup.sessions, todayStartEpochMs);
    const previousSixToSeven = sevenDayHistory.slice(0, 6).map((d) => d.activeMinutes);
    const dayMetrics = computeAgentDeckDayMetrics(dedup.sessions, {
      dayStartEpochMs: todayStartEpochMs,
      previousSevenDayDailyMinutes: previousSixToSeven,
    });
    const todayEnd = todayStartEpochMs + 86_400_000;
    const todaySessions = Object.freeze(
      dedup.sessions.filter(
        (s) => s.lastActiveAtEpochMs >= todayStartEpochMs && s.startedAtEpochMs < todayEnd,
      ),
    );
    const innerTrackSpans = this.#toInnerTrackSpans(todaySessions, todayStartEpochMs);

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
      warnings: Object.freeze(warnings),
    });
    this.#emit();
    return this.#snapshot;
  }
}
