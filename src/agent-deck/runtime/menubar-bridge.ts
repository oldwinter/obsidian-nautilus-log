import type { DeduplicatedSession } from "../../core/dedup";
import type { AgentProviderId, SessionStatus } from "../../core/v2-types";
import type { LocalHostPort } from "../host/host-port";
import type {
  AgentDeckRuntime,
  AgentDeckRuntimeSnapshot,
} from "./agent-deck-runtime";

export interface MenubarAgentPill {
  readonly provider: AgentProviderId;
  readonly displayName?: string;
  readonly colorHex?: string;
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
  readonly currentAction?: string;
  readonly pendingApprovalTool?: string;
  readonly isBound?: boolean;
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
  readonly hitLimitCount?: number;
  readonly locale?: "zh-CN" | "en";
  readonly agentPills: readonly MenubarAgentPill[];
  readonly sessions: readonly MenubarSessionEntry[];
}

export const MENUBAR_MAX_SESSIONS = 20;
/** Refresh `updatedAt` at least this often so the companion's 90 s freshness check stays green. */
export const MENUBAR_HEARTBEAT_INTERVAL_MS = 60_000;

const DEFAULT_PROVIDER_COLOR_HEX = "#64748B";

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  "gemini-cli": "Gemini",
  opencode: "OpenCode",
  hermes: "Hermes",
  openclaw: "OpenClaw",
  goose: "Goose",
  "grok-bot": "Grok Bot",
  "t3-code": "T3 Code",
  muse: "Muse",
  "deepseek-harness": "DeepSeek Harness",
  "minimax-code": "MiniMax",
  qwenwork: "QwenWork",
  qoder: "Qoder",
  workbuddy: "WorkBuddy",
  "kimi-code": "Kimi Code",
  "doubao-work": "Doubao",
  teleagent: "TeleAgent",
  cindy: "Cindy",
  orca: "Orca",
  trae: "Trae",
});

const PROVIDER_COLOR_HEX: Readonly<Record<string, string>> = Object.freeze({
  claude: "#EA6A3B",
  codex: "#3B82F6",
  workbuddy: "#10B981",
  "deepseek-harness": "#6366F1",
  qoder: "#8B5CF6",
  opencode: "#06B6D4",
});

/** Action urgency for menu bar ordering: needs-attention first, then live, then the rest. */
const SESSION_URGENCY_RANK: Readonly<Record<SessionStatus, number>> = Object.freeze({
  "waiting-reply": 0,
  "rate-limited": 0,
  running: 1,
  unclaimed: 2,
  completed: 2,
  error: 2,
});

function menubarDisplayName(provider: AgentProviderId): string {
  const known = PROVIDER_DISPLAY_NAMES[provider];
  if (known) return known;
  const label = provider.startsWith("acp:") ? provider.slice(4) : provider;
  if (!label) return "Agent";
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function menubarProviderColorHex(provider: AgentProviderId): string {
  return PROVIDER_COLOR_HEX[provider] ?? DEFAULT_PROVIDER_COLOR_HEX;
}

function trimmedOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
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

export interface MenubarBridgeFlushOptions {
  /**
   * Write even when the semantic payload is unchanged. Used when the setting is
   * toggled ON so the companion sees a snapshot immediately instead of waiting
   * for the next scan.
   */
  readonly force?: boolean;
}

export function buildObsidianDeepLink(
  vaultName: string,
  action:
    | "open-deck"
    | "rescan"
    | "open-dashboard"
    | "open-workbench"
    | "jump"
    | "focus-session",
  extra: Readonly<{ readonly file?: string; readonly line?: number; readonly sessionId?: string }> = {},
): string {
  const params = new URLSearchParams();
  if (vaultName) params.set("vault", vaultName);
  params.set("action", action);
  if (extra.file) params.set("file", extra.file);
  if (extra.line !== undefined) params.set("line", String(extra.line));
  if (extra.sessionId) params.set("sessionId", extra.sessionId);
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
      displayName: menubarDisplayName(p.provider),
      colorHex: menubarProviderColorHex(p.provider),
      activeMinutes: p.dedupActiveMinutes,
      doingCount: p.runningCount,
      waitingCount: p.waitingCount,
    }),
  );

  const orderedSessions = [...snapshot.todaySessions]
    .sort((a, b) => {
      const byUrgency = SESSION_URGENCY_RANK[a.status] - SESSION_URGENCY_RANK[b.status];
      if (byUrgency !== 0) return byUrgency;
      return b.lastActiveAtEpochMs - a.lastActiveAtEpochMs;
    })
    .slice(0, MENUBAR_MAX_SESSIONS);

  const sessions: MenubarSessionEntry[] = orderedSessions.map((s: DeduplicatedSession) => {
    const lastRound = s.rounds[s.rounds.length - 1];
    const summary = lastRound?.conclusion || lastRound?.taskSummary || s.firstPrompt || s.title;
    const boundNotePath = s.boundNotePath;
    const lineKey = boundNotePath ? `${boundNotePath}#${s.boundBlockId ?? ""}` : "";
    const resolvedLine = lineKey ? (options.resolvedLines?.get(lineKey) ?? 0) : 0;
    const isBound = Boolean(boundNotePath);
    const deepLink = boundNotePath
      ? buildObsidianDeepLink(vaultName, "jump", { file: boundNotePath, line: resolvedLine })
      : s.sessionId
        ? buildObsidianDeepLink(vaultName, "focus-session", { sessionId: s.sessionId })
        : buildObsidianDeepLink(vaultName, "open-deck");
    const currentAction = trimmedOrUndefined(s.progress?.currentAction);
    const pendingApprovalTool = trimmedOrUndefined(s.progress?.pendingApprovalTool);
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
      ...(currentAction ? { currentAction } : {}),
      ...(pendingApprovalTool ? { pendingApprovalTool } : {}),
      isBound,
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
    hitLimitCount: snapshot.dayMetrics.hitLimitCount,
    locale: isZh ? "zh-CN" : "en",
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
  #lastWriteEpochMs = 0;
  #flushGeneration = 0;
  #writeTail: Promise<void> = Promise.resolve();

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

  async flushNow(
    snapshot = this.#deps.runtime.snapshot,
    options: MenubarBridgeFlushOptions = {},
  ): Promise<boolean> {
    if (this.#disposed || !this.#deps.host.isDesktop || !this.#deps.isEnabled()) return false;
    this.#clearTimer();
    const generation = ++this.#flushGeneration;
    const now = this.#deps.now ? this.#deps.now() : Date.now();
    const resolvedLines = new Map<string, number>();
    if (this.#deps.resolveLineNumber) {
      for (const s of snapshot.todaySessions) {
        if (this.#disposed || generation !== this.#flushGeneration) return false;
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
    if (this.#disposed || generation !== this.#flushGeneration) return false;
    const locale = this.#deps.getLocale?.();
    const payload = buildMenubarBridgePayload(snapshot, this.#deps.getVaultName(), now, {
      ...(locale ? { locale } : {}),
      resolvedLines,
    });
    // Exclude volatile `updatedAt` timestamp so identical idle polls perform zero disk writes,
    // but refresh it at least every 60 s while enabled: the Swift companion treats snapshots
    // older than 90 s as "Obsidian not running".
    const { updatedAt: _ignoredUpdatedAt, ...semanticBody } = payload;
    const semanticSignature = JSON.stringify(semanticBody);
    const json = `${JSON.stringify(payload, null, 2)}\n`;

    const operation = this.#writeTail.catch(() => undefined).then(async () => {
      if (this.#disposed || generation !== this.#flushGeneration) return false;
      const heartbeatDue =
        this.#lastWriteEpochMs > 0 && now - this.#lastWriteEpochMs >= MENUBAR_HEARTBEAT_INTERVAL_MS;
      if (!options.force && !heartbeatDue && semanticSignature === this.#lastSemanticSignature) {
        return false;
      }
      const written = await this.#deps.host.writeTextAtomic(this.#statePath, json);
      if (written && !this.#disposed && generation === this.#flushGeneration) {
        this.#lastSemanticSignature = semanticSignature;
        this.#lastWriteEpochMs = now;
      }
      return written;
    });
    this.#writeTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#flushGeneration += 1;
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
