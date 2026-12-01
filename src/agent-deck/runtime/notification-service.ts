import type {
  AgentProviderId,
  SessionProgressSnapshot,
  SessionStatus,
} from "../../core/v2-types";

export type NotificationPermissionState = "granted" | "denied" | "default" | "unsupported";

export interface NotificationSessionView {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly title: string;
  readonly status: SessionStatus;
  readonly lastActiveAtEpochMs?: number;
  readonly progress?: SessionProgressSnapshot;
  readonly boundNotePath?: string;
  readonly boundLineNumber?: number;
  readonly latestConclusion?: string;
}

export interface NotificationJumpTarget {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly filePath?: string;
  readonly line?: number;
}

export interface NotificationHandle {
  onclick: ((event: unknown) => void) | null;
  close(): void;
}

export interface NotificationFactory {
  isSupported(): boolean;
  getPermission(): NotificationPermissionState;
  requestPermission?(): Promise<NotificationPermissionState>;
  create(
    title: string,
    options: Readonly<{ body: string; tag?: string }>,
  ): NotificationHandle | undefined;
}

export interface NotificationServiceSettings {
  readonly notifyOnWaiting: boolean;
  readonly notifyOnReview: boolean;
  readonly notifyOnHitLimit?: boolean;
}

export interface NotificationServiceDependencies {
  readonly getSettings: () => NotificationServiceSettings;
  readonly onJump: (target: NotificationJumpTarget) => void;
  readonly createFactory?: () => NotificationFactory;
  readonly locale?: "zh-CN" | "en";
  readonly now?: () => number;
  readonly maxDedupEntries?: number;
}

export type NotificationTransitionStatus = "waiting-reply" | "completed" | "rate-limited";

export interface FiredNotification {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly status: NotificationTransitionStatus;
  readonly title: string;
  readonly body: string;
  readonly target: NotificationJumpTarget;
}

interface WebNotificationInstance {
  onclick: ((event: unknown) => void) | null;
  close(): void;
}

interface WebNotificationConstructor {
  readonly permission: string;
  requestPermission?(): Promise<string>;
  new (
    title: string,
    options?: Readonly<{ body?: string; tag?: string }>,
  ): WebNotificationInstance;
}

function getWebNotificationConstructor(): WebNotificationConstructor | undefined {
  if (typeof globalThis === "undefined") return undefined;
  const candidate = (globalThis as unknown as { Notification?: unknown }).Notification;
  return typeof candidate === "function" ? (candidate as WebNotificationConstructor) : undefined;
}

function normalizePermission(raw: string | undefined): NotificationPermissionState {
  return raw === "granted" || raw === "denied" || raw === "default" ? raw : "unsupported";
}

class WebNotificationHandle implements NotificationHandle {
  readonly #native: WebNotificationInstance;
  #onclick: ((event: unknown) => void) | null = null;

  constructor(native: WebNotificationInstance) {
    this.#native = native;
  }

  get onclick(): ((event: unknown) => void) | null {
    return this.#onclick;
  }

  set onclick(handler: ((event: unknown) => void) | null) {
    this.#onclick = handler;
    this.#native.onclick = handler
      ? (event: unknown) => {
          try {
            handler(event);
          } finally {
            this.close();
          }
        }
      : null;
  }

  close(): void {
    try {
      this.#native.close();
    } catch {
      // Native handle already closed
    }
  }
}

/**
 * Browser Web `Notification` factory (renderer-global only, zero `electron`/network imports).
 * Never constructs a notification until `create()` is called with permission already granted.
 */
export function createWebNotificationFactory(): NotificationFactory {
  return Object.freeze({
    isSupported(): boolean {
      return getWebNotificationConstructor() !== undefined;
    },
    getPermission(): NotificationPermissionState {
      const ctor = getWebNotificationConstructor();
      return ctor ? normalizePermission(ctor.permission) : "unsupported";
    },
    async requestPermission(): Promise<NotificationPermissionState> {
      const ctor = getWebNotificationConstructor();
      if (!ctor?.requestPermission) return normalizePermission(ctor?.permission);
      try {
        return normalizePermission(await ctor.requestPermission());
      } catch {
        return "denied";
      }
    },
    create(title: string, options: Readonly<{ body: string; tag?: string }>): NotificationHandle | undefined {
      const ctor = getWebNotificationConstructor();
      if (!ctor || ctor.permission !== "granted") return undefined;
      try {
        const native = new ctor(title, {
          body: options.body,
          ...(options.tag ? { tag: options.tag } : {}),
        });
        return new WebNotificationHandle(native);
      } catch {
        return undefined;
      }
    },
  });
}

function providerLabel(provider: AgentProviderId): string {
  const labels: Readonly<Record<string, string>> = {
    claude: "Claude Code",
    codex: "Codex",
    antigravity: "Antigravity",
    cursor: "Cursor",
    "gemini-cli": "Gemini CLI",
    opencode: "OpenCode",
    hermes: "Hermes",
    "grok-bot": "Grok Bot",
    "t3-code": "T3 Code",
    muse: "Muse",
    "deepseek-harness": "DeepSeek Harness",
    "minimax-code": "MiniMax Code",
    qwenwork: "QwenWork",
    qoder: "Qoder",
    workbuddy: "WorkBuddy",
    "kimi-code": "Kimi Code",
    "doubao-work": "Doubao Work",
    teleagent: "TeleAgent",
    cindy: "Cindy",
    orca: "Orca",
    trae: "Trae",
  };
  return labels[provider] ?? (provider.startsWith("acp:") ? provider.slice(4) : provider);
}

function buildJumpTarget(session: NotificationSessionView): NotificationJumpTarget {
  return Object.freeze({
    sessionId: session.sessionId,
    provider: session.provider,
    ...(session.boundNotePath ? { filePath: session.boundNotePath } : {}),
    ...(session.boundLineNumber !== undefined ? { line: session.boundLineNumber } : {}),
  });
}

interface TransitionNotification {
  readonly status: NotificationTransitionStatus;
  readonly title: string;
  readonly body: string;
}

/**
 * Lazily started, transition-driven OS notification service.
 *
 * - Zero side effects on construction/`onload()`: no factory lookup, permission request,
 *   notification construction, timer, or DOM access until a real transition needs delivery.
 * - The first snapshot after `resetBaseline()` records baseline statuses and fires nothing.
 * - Only transitions into `waiting-reply` (approval/question or review), `completed` (review),
 *   and `rate-limited` fire, deduplicated per `(sessionId, status, action, lastActive)`.
 * - Completely browser-safe: no `node:*`, no `electron`, no network primitives.
 */
export class NotificationService {
  readonly #deps: NotificationServiceDependencies;
  readonly #previousStatuses = new Map<string, SessionStatus>();
  readonly #dedupKeys = new Map<string, number>();
  readonly #liveHandles = new Set<NotificationHandle>();
  #factory: NotificationFactory | undefined;
  #baselineEstablished = false;
  #disposed = false;
  #requestedPermission = false;

  constructor(deps: NotificationServiceDependencies) {
    this.#deps = deps;
  }

  get baselineEstablished(): boolean {
    return this.#baselineEstablished;
  }

  /**
   * Explicit permission request, only ever invoked by an intentional user action.
   * Never called automatically during construction or the first snapshot.
   */
  async requestPermission(): Promise<NotificationPermissionState> {
    if (this.#disposed) return "unsupported";
    const factory = this.#ensureFactory();
    if (!factory.isSupported() || !factory.requestPermission) return factory.getPermission();
    this.#requestedPermission = true;
    return factory.requestPermission();
  }

  get permissionRequested(): boolean {
    return this.#requestedPermission;
  }

  resetBaseline(): void {
    this.#previousStatuses.clear();
    this.#baselineEstablished = false;
  }

  /**
   * Consumes one runtime snapshot. The first call establishes the baseline and fires zero
   * notifications; later calls fire only for genuine status transitions.
   */
  notifySnapshot(sessions: readonly NotificationSessionView[]): readonly FiredNotification[] {
    if (this.#disposed) return Object.freeze([]);
    const nextStatuses = new Map<string, SessionStatus>();
    for (const session of sessions) {
      nextStatuses.set(session.sessionId, session.status);
    }

    if (!this.#baselineEstablished) {
      this.#baselineEstablished = true;
      this.#replacePreviousStatuses(nextStatuses);
      return Object.freeze([]);
    }

    const now = this.#deps.now ? this.#deps.now() : Date.now();
    const fired: FiredNotification[] = [];
    for (const session of sessions) {
      const previous = this.#previousStatuses.get(session.sessionId);
      if (previous === undefined || previous === session.status) continue;
      const notification = this.#buildTransitionNotification(session);
      if (!notification) continue;

      const dedupKey = this.#dedupKey(session, notification.status);
      if (this.#dedupKeys.has(dedupKey)) continue;

      const target = buildJumpTarget(session);
      if (!this.#deliver(notification, target, session.sessionId)) continue;
      this.#rememberDedupKey(dedupKey, now);
      fired.push(
        Object.freeze({
          sessionId: session.sessionId,
          provider: session.provider,
          status: notification.status,
          title: notification.title,
          body: notification.body,
          target,
        }),
      );
    }

    this.#replacePreviousStatuses(nextStatuses);
    return Object.freeze(fired);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const handle of this.#liveHandles) handle.close();
    this.#liveHandles.clear();
    this.#dedupKeys.clear();
    this.#previousStatuses.clear();
    this.#factory = undefined;
  }

  #replacePreviousStatuses(next: Map<string, SessionStatus>): void {
    this.#previousStatuses.clear();
    for (const [sessionId, status] of next) this.#previousStatuses.set(sessionId, status);
  }

  #ensureFactory(): NotificationFactory {
    this.#factory ??= this.#deps.createFactory
      ? this.#deps.createFactory()
      : createWebNotificationFactory();
    return this.#factory;
  }

  #dedupKey(session: NotificationSessionView, status: NotificationTransitionStatus): string {
    const tool = session.progress?.pendingApprovalTool ?? "";
    const target = session.progress?.pendingApprovalTarget ?? "";
    const lastActive = session.lastActiveAtEpochMs ?? 0;
    const steps = session.progress?.completedSteps ?? -1;
    return `${session.sessionId}:${status}:${tool}:${target}:${lastActive}:${steps}`;
  }

  #rememberDedupKey(key: string, now: number): void {
    const limit = Math.max(16, this.#deps.maxDedupEntries ?? 500);
    if (this.#dedupKeys.size >= limit) {
      const oldest = this.#dedupKeys.keys().next();
      if (!oldest.done) this.#dedupKeys.delete(oldest.value);
    }
    this.#dedupKeys.set(key, now);
  }

  #buildTransitionNotification(
    session: NotificationSessionView,
  ): TransitionNotification | undefined {
    const settings = this.#deps.getSettings();
    const locale = this.#deps.locale ?? "zh-CN";
    const label = providerLabel(session.provider);

    if (session.status === "rate-limited") {
      if (settings.notifyOnHitLimit === false) return undefined;
      return Object.freeze({
        status: "rate-limited" as const,
        title: locale === "en" ? "Spiral Day · Rate limit reached" : "Spiral Day · 撞限额",
        body: `${label} · ${session.title}`,
      });
    }

    if (session.status === "waiting-reply") {
      if (settings.notifyOnWaiting === false) return undefined;
      const tool = session.progress?.pendingApprovalTool;
      const target = session.progress?.pendingApprovalTarget;
      if (tool) {
        const clickHint = locale === "en" ? "Click to jump" : "点击跳转";
        return Object.freeze({
          status: "waiting-reply" as const,
          title: locale === "en" ? `${label} needs approval` : `${label} 等你允许`,
          body: `${tool}${target ? `: ${target}` : ""} · ${clickHint}`,
        });
      }
      const conclusion = session.latestConclusion?.trim();
      return Object.freeze({
        status: "waiting-reply" as const,
        title: locale === "en" ? "Spiral Day · Waiting for your reply" : "Spiral Day · 等你回复",
        body: conclusion ? `${session.title} · ${conclusion}` : session.title,
      });
    }

    if (session.status === "completed") {
      if (settings.notifyOnReview === false) return undefined;
      const conclusion = session.latestConclusion?.trim();
      return Object.freeze({
        status: "completed" as const,
        title: locale === "en" ? "Spiral Day · Ready for review" : "Spiral Day · 等你回复",
        body: conclusion ? `${session.title} · ${conclusion}` : session.title,
      });
    }

    return undefined;
  }

  #deliver(
    notification: TransitionNotification,
    target: NotificationJumpTarget,
    sessionId: string,
  ): boolean {
    const factory = this.#ensureFactory();
    if (!factory.isSupported() || factory.getPermission() !== "granted") return false;
    const handle = factory.create(notification.title, {
      body: notification.body,
      tag: `${sessionId}:${notification.status}`,
    });
    if (!handle) return false;
    handle.onclick = () => {
      this.#liveHandles.delete(handle);
      this.#deps.onJump(target);
      handle.close();
    };
    this.#liveHandles.add(handle);
    return true;
  }
}
