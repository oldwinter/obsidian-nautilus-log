import type { DeduplicatedSession } from "../../core/dedup";
import type { AgentProviderId, SessionStatus } from "../../core/v2-types";
import type { LocalHostPort } from "../host/host-port";
import type {
  AgentDeckRuntime,
  AgentDeckRuntimeSnapshot,
} from "./agent-deck-runtime";

export interface MenubarAgentPill {
  readonly provider: AgentProviderId;
  readonly activeMinutes: number;
  readonly doingCount: number;
  readonly waitingCount: number;
}

export interface MenubarSessionEntry {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly project: string;
  readonly status: SessionStatus;
  readonly title: string;
  readonly summary: string;
  readonly activeMinutes: number;
  readonly tokens: number | null;
  readonly deepLink: string;
}

export interface MenubarBridgePayload {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly vaultName: string;
  readonly todayDurationMinutes: number;
  readonly todayTokens: number | null;
  readonly sessionCount: number;
  readonly delta7dPercent: number | null;
  readonly doingCount: number;
  readonly waitingCount: number;
  readonly agentPills: readonly MenubarAgentPill[];
  readonly sessions: readonly MenubarSessionEntry[];
}

export interface MenubarBridgeDependencies {
  readonly host: LocalHostPort;
  readonly runtime: AgentDeckRuntime;
  readonly getVaultName: () => string;
  readonly isEnabled: () => boolean;
  readonly getLocale?: () => string;
  readonly resolveLineNumber?: (path: string, blockId?: string) => Promise<number> | number;
  readonly debounceMs?: number;
  readonly stateFilePath?: string;
  readonly now?: () => number;
}

export interface MenubarBridgeBuildOptions {
  readonly locale?: string;
  readonly resolvedLines?: ReadonlyMap<string, number>;
}

export function buildObsidianDeepLink(
  vaultName: string,
  action: "open-deck" | "rescan" | "open-dashboard" | "open-workbench" | "jump",
  extra: Readonly<{ readonly file?: string; readonly line?: number }> = {},
): string {
  const params = new URLSearchParams();
  if (vaultName) params.set("vault", vaultName);
  params.set("action", action);
  if (extra.file) params.set("file", extra.file);
  if (extra.line !== undefined) params.set("line", String(extra.line));
  return `obsidian://spiral-day?${params.toString()}`;
}

/**
 * Pure serializer mapping an `AgentDeckRuntimeSnapshot` into `~/.spiral-day/menubar-state.json`.
 */
export function buildMenubarBridgePayload(
  snapshot: AgentDeckRuntimeSnapshot,
  vaultName: string,
  nowEpochMs: number,
  options: MenubarBridgeBuildOptions = {},
): MenubarBridgePayload {
  const isZh = (options.locale ?? "zh-CN").toLowerCase().startsWith("zh");
  const unassignedLabel = isZh ? "未归属工作区" : "Unassigned Workspace";
  const agentPills: MenubarAgentPill[] = snapshot.dayMetrics.providers.map((p) =>
    Object.freeze({
      provider: p.provider,
      activeMinutes: p.dedupActiveMinutes,
      doingCount: p.runningCount,
      waitingCount: p.waitingCount,
    }),
  );

  const sessions: MenubarSessionEntry[] = snapshot.todaySessions.map((s: DeduplicatedSession) => {
    const lastRound = s.rounds[s.rounds.length - 1];
    const summary = lastRound?.conclusion || lastRound?.taskSummary || s.firstPrompt || s.title;
    const lineKey = s.boundNotePath ? `${s.boundNotePath}#${s.boundBlockId ?? ""}` : "";
    const resolvedLine = lineKey ? (options.resolvedLines?.get(lineKey) ?? 0) : 0;
    const deepLink = s.boundNotePath
      ? buildObsidianDeepLink(vaultName, "jump", { file: s.boundNotePath, line: resolvedLine })
      : buildObsidianDeepLink(vaultName, "open-deck");
    return Object.freeze({
      sessionId: s.sessionId,
      provider: s.provider,
      project: s.projectName ?? unassignedLabel,
      status: s.status,
      title: s.title,
      summary: summary.slice(0, 140),
      activeMinutes: s.activeMinutes,
      tokens: s.usage.totalTokens ?? null,
      deepLink,
    });
  });

  return Object.freeze({
    schemaVersion: 1,
    updatedAt: new Date(nowEpochMs).toISOString(),
    vaultName,
    todayDurationMinutes: snapshot.dayMetrics.dedupActiveMinutes,
    todayTokens: snapshot.dayMetrics.totalTokens,
    sessionCount: snapshot.dayMetrics.sessionCount,
    delta7dPercent: snapshot.dayMetrics.sevenDayDeltaPercent,
    doingCount: snapshot.dayMetrics.runningCount,
    waitingCount: snapshot.dayMetrics.waitingCount,
    agentPills: Object.freeze(agentPills),
    sessions: Object.freeze(sessions),
  });
}

/**
 * Lazy macOS/Desktop Menu Bar JSON State Bridge (`M17`):
 * - Performs ZERO disk writes during construction/`onload()`.
 * - Debounces runtime snapshot changes and atomically writes `~/.spiral-day/menubar-state.json`
 *   through `LocalHostPort.writeTextAtomic`.
 * - Disposes timer and runtime subscription cleanly on `dispose()`.
 */
export class MenubarBridge {
  readonly #deps: MenubarBridgeDependencies;
  readonly #debounceMs: number;
  readonly #statePath: string;
  #unsubscribe: (() => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #disposed = false;
  #lastSemanticSignature = "";

  constructor(deps: MenubarBridgeDependencies) {
    this.#deps = deps;
    this.#debounceMs = Math.max(0, deps.debounceMs ?? 300);
    this.#statePath =
      deps.stateFilePath ?? deps.host.joinPath(deps.host.homedir(), ".spiral-day", "menubar-state.json");
  }

  get statePath(): string {
    return this.#statePath;
  }

  start(): void {
    if (this.#disposed || this.#unsubscribe) return;
    this.#unsubscribe = this.#deps.runtime.subscribe((snap) => {
      if (this.#disposed || !this.#deps.host.isDesktop || !this.#deps.isEnabled()) return;
      if (snap.lastScanEpochMs === null) return;
      this.#scheduleWrite(snap);
    });
  }

  stop(): void {
    this.#clearTimer();
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }

  async flushNow(snapshot = this.#deps.runtime.snapshot): Promise<boolean> {
    if (this.#disposed || !this.#deps.host.isDesktop || !this.#deps.isEnabled()) return false;
    this.#clearTimer();
    const now = this.#deps.now ? this.#deps.now() : Date.now();
    const resolvedLines = new Map<string, number>();
    if (this.#deps.resolveLineNumber) {
      for (const s of snapshot.todaySessions) {
        if (!s.boundNotePath) continue;
        const key = `${s.boundNotePath}#${s.boundBlockId ?? ""}`;
        if (resolvedLines.has(key)) continue;
        try {
          const line = await this.#deps.resolveLineNumber(s.boundNotePath, s.boundBlockId);
          if (Number.isInteger(line) && line >= 0) resolvedLines.set(key, line);
        } catch {
          // keep 0 fallback on lookup failure
        }
      }
    }
    const locale = this.#deps.getLocale?.();
    const payload = buildMenubarBridgePayload(snapshot, this.#deps.getVaultName(), now, {
      ...(locale ? { locale } : {}),
      resolvedLines,
    });
    // Exclude volatile `updatedAt` timestamp so identical idle polls perform zero disk writes
    const { updatedAt: _ignoredUpdatedAt, ...semanticBody } = payload;
    const semanticSignature = JSON.stringify(semanticBody);
    if (semanticSignature === this.#lastSemanticSignature) return false;
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    const written = await this.#deps.host.writeTextAtomic(this.#statePath, json);
    if (written) this.#lastSemanticSignature = semanticSignature;
    return written;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#clearTimer();
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }

  #scheduleWrite(snapshot: AgentDeckRuntimeSnapshot): void {
    this.#clearTimer();
    if (this.#debounceMs === 0) {
      void this.flushNow(snapshot).catch(() => undefined);
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#disposed) return;
      void this.flushNow(snapshot).catch(() => undefined);
    }, this.#debounceMs);
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }
}
