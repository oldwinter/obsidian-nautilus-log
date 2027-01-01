import {
  decodeTaskDragPayload,
  encodeSessionDragPayload,
  SPIRAL_SESSION_DRAG_MIME,
  SPIRAL_TASK_DRAG_MIME,
  type TaskDragPayload,
} from "../../adapters/drag-drop-bridge";
import { validateCustomAcpConfig } from "../../agent-deck/collectors/acp-collector";
import { MAX_PRIMARY_AGENTS } from "../../agent-deck/collectors/builtin-registry";
import {
  collectPendingReplies,
  type PendingReplyItem,
  type ReplyActionMode,
} from "../../agent-deck/dispatch/reply-router";
import type {
  AgentDeckRuntime,
  AgentDeckRuntimeSnapshot,
} from "../../agent-deck/runtime/agent-deck-runtime";
import { renderReplyInboxSection } from "./reply-inbox";
import { renderSwimlaneTimeline } from "./swimlane-timeline";
import {
  renderHistoryChart,
  type DeckStatusFilter,
} from "./history-chart";
import type { DeduplicatedSession } from "../../core/dedup";
import { formatMetricTokens } from "../../core/metrics";
import { formatDurationCompact } from "../../core/pomo-rail";
import { resolveDayCutoffConfig } from "../../core/spiral-v2";
import type {
  AgentProviderId,
  CustomAcpProviderEntry,
  DeckGroupMode,
  OrganizeGroupMode,
  SessionStatus,
  V2Settings,
} from "../../core/v2-types";
import { enAgentDeck, type AgentDeckCatalog } from "../../i18n/locales/en/agent-deck";
import { zhCNAgentDeck } from "../../i18n/locales/zh-CN/agent-deck";
import { createMessages, defineLocaleNamespace } from "../../i18n/resolver";
import type { Messages } from "../../i18n/types";
import { providerVisualMeta } from "../planner/inner-tracks";

export const agentDeckNamespace = defineLocaleNamespace(
  "agentDeck",
  enAgentDeck,
  zhCNAgentDeck,
);

export type AgentDeckMessages = Messages<{ readonly agentDeck: AgentDeckCatalog }>;

export interface AgentDeckSurfaceOptions {
  readonly runtime: AgentDeckRuntime;
  readonly getSettings: () => V2Settings;
  readonly locale?: string;
  readonly renderIcon?: (button: HTMLElement, iconName: string) => void;
  readonly onOrganizeLayout?: () => void | Promise<void>;
  /** Additive organizer entry point carrying the selected grouping mode (Wave 1A). */
  readonly onOrganizeJournal?: (mode: OrganizeGroupMode) => void | Promise<void>;
  readonly onArchiveCompleted?: () => void | Promise<void>;
  readonly onJumpToDoing?: () => void | Promise<void>;
  readonly onSelectSession?: (session: DeduplicatedSession) => void | Promise<void>;
  readonly onOpenWorkspaceFolder?: (workspacePath: string) => void | Promise<void>;
  readonly onOpenWorkbench?: () => void | Promise<void>;
  readonly onOpenDashboard?: () => void | Promise<void>;
  readonly onOpenSettings?: () => void | Promise<void>;
  readonly onTogglePrimaryAgent?: (provider: AgentProviderId) => void | Promise<void>;
  readonly onAddCustomAcp?: (config: CustomAcpProviderEntry) => void | Promise<void>;
  readonly onTogglePassiveAutoLog?: (enabled: boolean) => void | Promise<void>;
  readonly onSelectHistoryDate?: (dateKey: string) => void | Promise<void>;
  readonly getPendingReplies?: () => readonly PendingReplyItem[];
  readonly onJumpToSource?: (path: string, lineNumber: number) => void | Promise<void>;
  readonly onSubmitReply?: (
    item: PendingReplyItem,
    answerText: string,
    mode: ReplyActionMode,
  ) => void | Promise<void>;
  readonly onTaskDroppedOnAgent?: (
    payload: TaskDragPayload,
    provider: AgentProviderId,
    shiftKey: boolean,
  ) => void | Promise<void>;
}

export interface AgentDeckSurface {
  setLocale(locale: string): void;
  focusSession?(sessionId: string): boolean;
  rerender(): void;
  destroy(): void;
}

type RecentStackMode = "agent" | "project";

/**
 * Deck-specific labels introduced in Wave 2B. Kept local (instead of the shared i18n catalogs,
 * which Wave 3 owns) while staying fully bilingual at runtime.
 */
export interface DeckLocalText {
  calls(count: number): string;
  prompts(count: number): string;
  sevenDayAverage(sign: string, percent: number): string;
  statusRateLimited: string;
  manage: string;
  tracking: string;
  track: string;
  scan: string;
  open: string;
  jumpToSession: string;
  approvalPrefix: string;
  delegateTo(agent: string, cwd: string): string;
  organizeMode: string;
  organizeStatus: string;
  organizeStatusDetailed: string;
  organizeRounds: string;
}

export function createDeckLocalText(locale: string): DeckLocalText {
  const messages = createMessages({
    locale,
    namespaces: { agentDeck: agentDeckNamespace },
  }) as unknown as AgentDeckMessages;
  return Object.freeze({
    calls: (count: number) => messages.t("agentDeck", "deck.calls", { count }),
    prompts: (count: number) => messages.t("agentDeck", "deck.prompts", { count }),
    sevenDayAverage: (sign: string, percent: number) =>
      messages.t("agentDeck", "deck.sevenDayAverage", { sign, percent }),
    statusRateLimited: messages.t("agentDeck", "deck.statusRateLimited"),
    manage: messages.t("agentDeck", "deck.manage"),
    tracking: messages.t("agentDeck", "deck.tracking"),
    track: messages.t("agentDeck", "deck.track"),
    scan: messages.t("agentDeck", "deck.scan"),
    open: messages.t("agentDeck", "deck.open"),
    jumpToSession: messages.t("agentDeck", "deck.jumpToSession"),
    approvalPrefix: messages.t("agentDeck", "deck.approvalPrefix"),
    delegateTo: (agent: string, cwd: string) =>
      messages.t("agentDeck", "deck.delegateTo", { agent, cwd }),
    organizeMode: messages.t("agentDeck", "deck.organizeMode"),
    organizeStatus: messages.t("agentDeck", "deck.organizeStatus"),
    organizeStatusDetailed: messages.t("agentDeck", "deck.organizeStatusDetailed"),
    organizeRounds: messages.t("agentDeck", "deck.organizeRounds"),
  });
}

function matchesStatusFilter(status: SessionStatus, filter: DeckStatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "running") return status === "running";
  if (filter === "waiting") return status === "waiting-reply" || status === "unclaimed";
  return status === "rate-limited";
}

function projectBasenameOf(session: DeduplicatedSession): string | undefined {
  const path = session.workspacePath?.replace(/\/+$/, "");
  if (path) {
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (base.length > 0) return base;
  }
  return session.projectName;
}

/** Maps a wall-clock epoch into the extended logical day (`cutoffHour` may push past 1440). */
function extendedNowMinutes(lastScanEpochMs: number | null, cutoffHour: number): number | undefined {
  if (lastScanEpochMs === null || !Number.isFinite(lastScanEpochMs)) return undefined;
  const date = new Date(lastScanEpochMs);
  const raw = date.getHours() * 60 + date.getMinutes();
  const cutoffMinutes = Math.max(0, Math.min(12, Math.floor(cutoffHour))) * 60;
  return raw < cutoffMinutes ? raw + 1440 : raw;
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

const STATUS_ORDER: readonly SessionStatus[] = [
  "waiting-reply",
  "rate-limited",
  "unclaimed",
  "running",
  "error",
  "completed",
];

function statusLabelKey(status: SessionStatus): keyof AgentDeckCatalog | undefined {
  if (status === "waiting-reply") return "status.waiting";
  if (status === "unclaimed") return "status.unclaimed";
  if (status === "running") return "status.running";
  if (status === "error") return "status.error";
  if (status === "rate-limited") return undefined;
  return "status.completed";
}

function statusLabel(
  messages: AgentDeckMessages,
  text: DeckLocalText,
  status: SessionStatus,
): string {
  const key = statusLabelKey(status);
  return key === undefined
    ? text.statusRateLimited
    : messages.t("agentDeck", key as "status.running");
}

function sessionTreeKey(session: Readonly<{ readonly provider: string; readonly sessionId: string }>): string {
  return `${session.provider}::${session.sessionId}`;
}

export function buildSessionTree(
  sessions: readonly DeduplicatedSession[],
): readonly Readonly<{ readonly session: DeduplicatedSession; readonly depth: number }>[] {
  const byKey = new Map<string, DeduplicatedSession>();
  const keysBySessionId = new Map<string, string[]>();
  for (const s of sessions) {
    const key = sessionTreeKey(s);
    if (!byKey.has(key)) {
      byKey.set(key, s);
      const list = keysBySessionId.get(s.sessionId) ?? [];
      list.push(key);
      keysBySessionId.set(s.sessionId, list);
    }
  }

  const resolveParentKey = (session: DeduplicatedSession): string | undefined => {
    const pid = session.parentSessionId;
    if (!pid || pid === session.sessionId) return undefined;
    const selfKey = sessionTreeKey(session);
    const sameProviderKey = `${session.provider}::${pid}`;
    if (sameProviderKey !== selfKey && byKey.has(sameProviderKey)) {
      return sameProviderKey;
    }
    const candidates = (keysBySessionId.get(pid) ?? []).filter((k) => k !== selfKey);
    return candidates.length === 1 ? candidates[0] : undefined;
  };

  const childrenMap = new Map<string, DeduplicatedSession[]>();
  const roots: DeduplicatedSession[] = [];
  const uniqueSessions = [...byKey.values()];

  for (const session of uniqueSessions) {
    const parentKey = resolveParentKey(session);
    if (parentKey) {
      const list = childrenMap.get(parentKey) ?? [];
      list.push(session);
      childrenMap.set(parentKey, list);
    } else {
      roots.push(session);
    }
  }

  const ordered: Array<{ readonly session: DeduplicatedSession; readonly depth: number }> = [];
  const visited = new Set<string>();
  const visit = (node: DeduplicatedSession, depth: number, stack: Set<string>): void => {
    const key = sessionTreeKey(node);
    if (visited.has(key) || stack.has(key)) return;
    visited.add(key);
    stack.add(key);
    ordered.push(Object.freeze({ session: node, depth }));
    for (const child of childrenMap.get(key) ?? []) {
      visit(child, Math.min(3, depth + 1), stack);
    }
    stack.delete(key);
  };

  for (const root of roots) {
    visit(root, 0, new Set<string>());
  }

  // Promote any unvisited cyclic components (e.g. A <-> B) so no sessions are silently dropped (`P1-18`)
  for (const session of uniqueSessions) {
    const key = sessionTreeKey(session);
    if (!visited.has(key)) {
      visit(session, 0, new Set<string>());
    }
  }

  return Object.freeze(ordered);
}

/**
 * Pure DOM surface controller for the Agent Deck right-hand sidebar (`M03`, `M08`, `M10`, `M19`).
 */
export function mountAgentDeckSurface(
  root: HTMLElement,
  options: AgentDeckSurfaceOptions,
): AgentDeckSurface {
  const doc = root.ownerDocument;
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { agentDeck: agentDeckNamespace },
  }) as unknown as AgentDeckMessages;

  let searchQuery = "";
  let isComposingSearch = false;
  let activeTab: DeckGroupMode = "project";
  let recentWindow: 7 | 30 | 120 = options.getSettings().historyWindowDays;
  let recentStackMode: RecentStackMode = "agent";
  let selectedDateKey: string | undefined;
  let highlightedSessionId: string | undefined;
  let showAcpForm = false;
  let justOpenedAcpForm = false;
  let acpDraft = {
    slug: "",
    name: "",
    mode: "command" as "command" | "sessionDir",
    target: "",
    ssh: "",
    error: "",
  };
  const replyDrafts = new Map<string, string>();
  let passiveToggleInFlight = false;
  let destroyed = false;
  let text = createDeckLocalText(options.locale ?? "zh-CN");
  let providerFilter: AgentProviderId | null = null;
  let statusFilter: DeckStatusFilter = "all";
  let organizeMode: OrganizeGroupMode | undefined;
  let focusPulseTimer: ReturnType<typeof setTimeout> | undefined;

  const permanentCleanups: Array<() => void> = [];
  const renderCleanups: Array<() => void> = [];
  const clearRenderCleanups = (): void => {
    for (const fn of renderCleanups.splice(0)) fn();
  };

  root.classList.add("spiral-day-deck");

  const bindPermanent = (
    target: HTMLElement,
    type: string,
    handler: (event: Event) => void,
  ): void => {
    target.addEventListener(type, handler);
    permanentCleanups.push(() => target.removeEventListener(type, handler));
  };

  const bind = (
    target: HTMLElement,
    type: string,
    handler: (event: Event) => void,
  ): void => {
    target.addEventListener(type, handler);
    renderCleanups.push(() => target.removeEventListener(type, handler));
  };

  // Persistent Top Bar (`searchInput` never torn down across keystrokes or background scans!)
  const topBar = el(doc, "div", "spiral-day-deck__topbar");
  const searchWrap = el(doc, "div", "spiral-day-deck__search-wrap");
  const searchInput = el(doc, "input", "spiral-day-deck__search");
  searchInput.type = "search";
  searchInput.value = searchQuery;
  const searchClearBtn = el(doc, "button", "spiral-day-deck__search-clear");
  searchClearBtn.type = "button";
  searchClearBtn.dataset.deckAction = "clear-search";
  searchClearBtn.textContent = "×";
  searchClearBtn.hidden = searchQuery.length === 0;
  searchWrap.append(searchInput, searchClearBtn);
  topBar.append(searchWrap);

  const iconActions = el(doc, "div", "spiral-day-deck__top-actions");
  const topButtons: Array<{ btn: HTMLButtonElement; titleKey: keyof AgentDeckCatalog }> = [];
  const addTopBtn = (
    actionId: string,
    iconName: string,
    fallbackGlyph: string,
    titleKey: keyof AgentDeckCatalog,
    cb: () => void,
  ): void => {
    const btn = el(doc, "button", "clickable-icon spiral-day-deck__icon-btn");
    btn.type = "button";
    btn.dataset.deckAction = actionId;
    if (options.renderIcon) {
      options.renderIcon(btn, iconName);
    } else {
      btn.textContent = fallbackGlyph;
    }
    bindPermanent(btn, "click", cb);
    topButtons.push({ btn, titleKey });
    iconActions.append(btn);
  };
  addTopBtn("refresh", "refresh-cw", "↻", "action.refresh", () => void options.runtime.scanNow());
  if (options.onOpenWorkbench) {
    addTopBtn("workbench", "users", "⌘", "action.workbench", () => void options.onOpenWorkbench?.());
  }
  if (options.onOpenDashboard) {
    addTopBtn("dashboard", "bar-chart-2", "▤", "action.dashboard", () => void options.onOpenDashboard?.());
  }
  if (options.onOpenSettings) {
    addTopBtn("settings", "settings", "⚙", "action.settings", () => void options.onOpenSettings?.());
  }
  topBar.append(iconActions);

  const bodyRoot = el(doc, "div", "spiral-day-deck__body");
  root.replaceChildren(topBar, bodyRoot);

  const syncTopBarLocale = (): void => {
    const placeholder = messages.t("agentDeck", "search.placeholder");
    searchInput.placeholder = placeholder;
    searchInput.setAttribute("aria-label", placeholder);
    const clearLabel = messages.t("agentDeck", "search.clear");
    searchClearBtn.title = clearLabel;
    searchClearBtn.setAttribute("aria-label", clearLabel);
    searchClearBtn.hidden = searchQuery.length === 0;
    for (const item of topButtons) {
      const label = messages.t("agentDeck", item.titleKey as "action.refresh");
      item.btn.title = label;
      item.btn.setAttribute("aria-label", label);
    }
  };

  bindPermanent(searchClearBtn, "click", () => {
    searchQuery = "";
    searchInput.value = "";
    searchClearBtn.hidden = true;
    searchInput.focus?.();
    render();
  });
  bindPermanent(searchInput, "keydown", (rawEvent) => {
    const keyEvt = rawEvent as KeyboardEvent;
    if (keyEvt.key === "Escape" && searchQuery.length > 0) {
      keyEvt.preventDefault();
      searchQuery = "";
      searchInput.value = "";
      searchClearBtn.hidden = true;
      render();
    }
  });
  bindPermanent(searchInput, "compositionstart", () => {
    isComposingSearch = true;
  });
  bindPermanent(searchInput, "compositionend", () => {
    isComposingSearch = false;
    searchQuery = searchInput.value;
    searchClearBtn.hidden = searchQuery.length === 0;
    render();
  });
  bindPermanent(searchInput, "input", () => {
    searchQuery = searchInput.value;
    searchClearBtn.hidden = searchQuery.length === 0;
    if (!isComposingSearch) render();
  });

  const renderSessionRow = (session: DeduplicatedSession, depth: number): HTMLLIElement => {
    const isLive = session.status === "running"
      || session.status === "waiting-reply"
      || session.status === "rate-limited"
      || session.status === "unclaimed";
    const row = el(doc, "li", "spiral-day-deck__session-row");
    row.dataset.sessionId = session.sessionId;
    row.dataset.provider = session.provider;
    row.dataset.status = session.status;
    row.dataset.depth = String(depth);
    row.setAttribute("role", "button");
    row.tabIndex = 0;
    row.setAttribute(
      "aria-label",
      `${session.title} · ${statusLabel(messages, text, session.status)}`,
    );
    if (isLive) {
      row.classList.add("spiral-day-deck__session-row--live");
      row.dataset.live = "true";
    }
    if (highlightedSessionId === session.sessionId) {
      row.dataset.highlighted = "true";
    }
    if (depth > 0) row.style.paddingLeft = `${depth * 14 + 6}px`;

    const meta = providerVisualMeta(session.provider);
    const dot = el(doc, "span", "spiral-day-deck__provider-dot");
    dot.style.backgroundColor = `var(${meta.colorVar}, ${meta.fallbackColor})`;
    dot.setAttribute("aria-hidden", "true");

    const main = el(doc, "div", "spiral-day-deck__session-main");
    const title = el(doc, "span", "spiral-day-deck__session-title");
    title.textContent = session.title;

    const subParts = [meta.label];
    const projectName = projectBasenameOf(session);
    if (projectName) subParts.push(projectName);
    subParts.push(formatDurationCompact(session.activeMinutes));
    if (session.hostedBy) {
      subParts.push(
        messages.t("agentDeck", "session.hostedBy", {
          container: providerVisualMeta(session.hostedBy).label,
        }),
      );
    }
    if (session.subsessionCount > 0) {
      subParts.push(
        messages.t("agentDeck", "session.subagents", { count: session.subsessionCount }),
      );
    }
    const sub = el(doc, "span", "spiral-day-deck__session-meta");
    sub.textContent = subParts.join(" · ");
    main.append(title, sub);

    const liveAction = session.progress?.pendingApprovalTool
      ?? session.progress?.currentAction;
    if (liveAction) {
      const live = el(doc, "span", "spiral-day-deck__session-live");
      const approvalTool = session.progress?.pendingApprovalTool;
      live.dataset.tone = approvalTool ? "approval" : "action";
      const target = session.progress?.pendingApprovalTarget;
      live.textContent = approvalTool
        ? `${text.approvalPrefix}${liveAction}${target ? ` ${target}` : ""}`
        : liveAction;
      live.title = live.textContent;
      main.append(live);
    }

    const right = el(doc, "div", "spiral-day-deck__session-right");
    if (session.usage.totalTokens !== undefined && session.usage.totalTokens !== null) {
      const tokens = el(doc, "span", "spiral-day-deck__session-tokens");
      tokens.textContent = `${formatMetricTokens(session.usage.totalTokens)} tok`;
      right.append(tokens);
    }
    const statusBadge = el(doc, "span", "spiral-day-deck__status-badge");
    statusBadge.dataset.status = session.status;
    statusBadge.textContent = statusLabel(messages, text, session.status);
    right.append(statusBadge);

    const jumpBtn = el(doc, "button", "spiral-day-deck__jump-btn");
    jumpBtn.type = "button";
    jumpBtn.dataset.deckAction = "jump-session";
    jumpBtn.textContent = "↗";
    jumpBtn.title = text.jumpToSession;
    jumpBtn.setAttribute("aria-label", text.jumpToSession);
    bind(jumpBtn, "click", (event) => {
      event.stopPropagation();
      void options.onSelectSession?.(session);
    });
    right.append(jumpBtn);

    row.append(dot, main, right);
    row.draggable = true;
    bind(row, "dragstart", (event) => {
      const dt = (event as unknown as { dataTransfer?: DataTransfer }).dataTransfer;
      dt?.setData(
        SPIRAL_SESSION_DRAG_MIME,
        encodeSessionDragPayload({
          sessionId: session.sessionId,
          provider: session.provider,
          title: session.title,
          ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
        }),
      );
      dt?.setData("text/plain", session.title);
    });
    bind(row, "keydown", (event) => {
      const keyEvent = event as KeyboardEvent;
      if (keyEvent.target && keyEvent.target !== row) return;
      if (keyEvent.key !== "Enter" && keyEvent.key !== " ") return;
      keyEvent.preventDefault();
      void options.onSelectSession?.(session);
    });
    bind(row, "click", () => void options.onSelectSession?.(session));
    return row;
  };

  const render = (): void => {
    if (destroyed) return;
    syncTopBarLocale();
    text = createDeckLocalText(messages.locale);

    // Capture focus & selection state for dynamic inputs inside `bodyRoot` so 30s background
    // rescans never drop user edits or caret position in Reply Inbox or Custom ACP form.
    type SavedFocus =
      | Readonly<{ kind: "reply"; id: string; start: number | null; end: number | null }>
      | Readonly<{ kind: "acp"; id: string; start: number | null; end: number | null }>;
    let savedFocus: SavedFocus | undefined;
    const activeEl = doc.activeElement as
      | (HTMLElement & { selectionStart?: number | null; selectionEnd?: number | null })
      | null;
    if (activeEl && bodyRoot.contains(activeEl)) {
      const replyId = activeEl.dataset?.replyInputId;
      const acpField = activeEl.dataset?.acpField;
      if (replyId) {
        savedFocus = {
          kind: "reply",
          id: replyId,
          start: typeof activeEl.selectionStart === "number" ? activeEl.selectionStart : null,
          end: typeof activeEl.selectionEnd === "number" ? activeEl.selectionEnd : null,
        };
      } else if (acpField) {
        savedFocus = {
          kind: "acp",
          id: acpField,
          start: typeof activeEl.selectionStart === "number" ? activeEl.selectionStart : null,
          end: typeof activeEl.selectionEnd === "number" ? activeEl.selectionEnd : null,
        };
      }
    }

    clearRenderCleanups();
    bodyRoot.replaceChildren();

    const snap: AgentDeckRuntimeSnapshot = options.runtime.snapshot;
    const settings = options.getSettings();

    // 2. Three Quick-Action Pills (wired to Wave 1 organizer & archive!) + organize-mode picker
    const pillsRow = el(doc, "div", "spiral-day-deck__pills");
    const addPill = (id: string, key: "pill.organizeLayout" | "pill.archiveCompleted" | "pill.jumpDoing", cb?: () => void | Promise<void>): void => {
      const btn = el(doc, "button", "spiral-day-deck__pill");
      btn.type = "button";
      btn.dataset.deckPill = id;
      btn.textContent = messages.t("agentDeck", key);
      bind(btn, "click", () => void cb?.());
      pillsRow.append(btn);
    };
    if (organizeMode === undefined) organizeMode = settings.defaultOrganizeGroupMode;
    const organizeChoice = organizeMode;
    addPill("organize", "pill.organizeLayout", () => {
      if (options.onOrganizeJournal) return options.onOrganizeJournal(organizeChoice);
      return options.onOrganizeLayout?.();
    });
    addPill("archive", "pill.archiveCompleted", options.onArchiveCompleted);
    addPill("jump-doing", "pill.jumpDoing", options.onJumpToDoing);

    const organizeSelect = el(doc, "select", "spiral-day-deck__organize-mode");
    organizeSelect.dataset.organizeMode = organizeChoice;
    organizeSelect.setAttribute("aria-label", text.organizeMode);
    organizeSelect.title = text.organizeMode;
    const organizeOptions: readonly [OrganizeGroupMode, string][] = [
      ["status", text.organizeStatus],
      ["status-detailed", text.organizeStatusDetailed],
      ["rounds", text.organizeRounds],
    ];
    for (const [mode, label] of organizeOptions) {
      const option = el(doc, "option");
      option.value = mode;
      option.textContent = label;
      organizeSelect.append(option);
    }
    organizeSelect.value = organizeChoice;
    bind(organizeSelect, "change", () => {
      const next = organizeSelect.value;
      organizeMode = next === "status-detailed" || next === "rounds" ? next : "status";
      organizeSelect.dataset.organizeMode = organizeMode;
      render();
    });
    pillsRow.append(organizeSelect);
    bodyRoot.append(pillsRow);

    // 3. Hero KPI Card + 24h Horizontal Concurrency Track Bar
    const hero = el(doc, "section", "spiral-day-deck__hero");
    const kpiGrid = el(doc, "div", "spiral-day-deck__kpi-grid");

    const durCard = el(doc, "div", "spiral-day-deck__kpi-card");
    const durLabel = el(doc, "span", "spiral-day-deck__kpi-label");
    durLabel.textContent = messages.t("agentDeck", "kpi.collabDuration");
    const durVal = el(doc, "strong", "spiral-day-deck__kpi-value");
    durVal.textContent = formatDurationCompact(snap.dayMetrics.dedupActiveMinutes);
    const durDelta = el(doc, "span", "spiral-day-deck__kpi-sub spiral-day-deck__kpi-delta");
    if (snap.dayMetrics.sevenDayDeltaPercent !== null) {
      const sign = snap.dayMetrics.sevenDayDeltaPercent >= 0 ? "+" : "-";
      const deltaText = text.sevenDayAverage(sign, Math.abs(snap.dayMetrics.sevenDayDeltaPercent));
      durDelta.textContent = deltaText;
      durDelta.title = deltaText;
      durDelta.dataset.tone = snap.dayMetrics.sevenDayDeltaPercent > 0
        ? "up"
        : snap.dayMetrics.sevenDayDeltaPercent < 0
          ? "down"
          : "flat";
    } else {
      const baselineText = messages.t("agentDeck", "kpi.sevenDayBaselineNone");
      durDelta.textContent = baselineText;
      durDelta.title = baselineText;
      durDelta.dataset.tone = "flat";
    }
    durCard.append(durLabel, durVal, durDelta);

    const tokCard = el(doc, "div", "spiral-day-deck__kpi-card");
    const tokLabel = el(doc, "span", "spiral-day-deck__kpi-label");
    tokLabel.textContent = messages.t("agentDeck", "kpi.tokens");
    const tokVal = el(doc, "strong", "spiral-day-deck__kpi-value");
    tokVal.textContent = snap.dayMetrics.totalTokens !== null
      ? formatMetricTokens(snap.dayMetrics.totalTokens)
      : messages.t("agentDeck", "kpi.tokensUnavailable");
    const tokCyl = el(doc, "span", "spiral-day-deck__kpi-sub");
    const cylinders = snap.dayMetrics.tokenCylinders > 0
      ? ` · ${"🟣".repeat(Math.min(5, snap.dayMetrics.tokenCylinders))}`
      : "";
    tokCyl.textContent = `${text.calls(snap.dayMetrics.totalCalls)}${cylinders}`;
    tokCard.append(tokLabel, tokVal, tokCyl);

    const sesCard = el(doc, "div", "spiral-day-deck__kpi-card");
    const sesLabel = el(doc, "span", "spiral-day-deck__kpi-label");
    sesLabel.textContent = messages.t("agentDeck", "kpi.sessions");
    const sesVal = el(doc, "strong", "spiral-day-deck__kpi-value");
    sesVal.textContent = String(snap.dayMetrics.sessionCount);
    const sesSub = el(doc, "span", "spiral-day-deck__kpi-sub");
    sesSub.textContent = text.prompts(snap.dayMetrics.totalPrompts);
    sesCard.append(sesLabel, sesVal, sesSub);

    kpiGrid.append(durCard, tokCard, sesCard);
    hero.append(kpiGrid);

    // 24-hour horizontal concurrency track bar
    const trackWrap = el(doc, "div", "spiral-day-deck__concurrency-wrap");
    const trackTitle = el(doc, "div", "spiral-day-deck__concurrency-label");
    trackTitle.textContent = messages.t("agentDeck", "kpi.concurrencyTrack");
    const trackBar = el(doc, "div", "spiral-day-deck__concurrency-bar");
    for (const bucket of snap.dayMetrics.hourlyBuckets) {
      const cell = el(doc, "div", "spiral-day-deck__hour-bar");
      cell.dataset.hour = String(bucket.hour);
      cell.dataset.concurrent = String(bucket.concurrentMinutes > 0);
      const heightPct = Math.min(100, Math.round((bucket.activeMinutes / 60) * 100));
      cell.style.height = `${Math.max(bucket.activeMinutes > 0 ? 15 : 4, heightPct)}%`;
      cell.title = messages.t("agentDeck", "kpi.hourTooltip", {
        hour: bucket.hour,
        active: bucket.activeMinutes,
        concurrent: bucket.concurrentMinutes,
        peak: bucket.peakConcurrency,
      });
      trackBar.append(cell);
    }
    trackWrap.append(trackTitle, trackBar);
    hero.append(trackWrap);
    bodyRoot.append(hero);

    // 3a. Multi-Agent Horizontal Swimlane Timeline (Scene 11) — pure DOM/SVG, zero deps
    const cutoffConfig = resolveDayCutoffConfig(settings.schedulePreset, {
      startHour: settings.customStartHour,
      endHour: settings.customEndHour,
      cutoffHour: settings.dayCutoffHour,
    });
    const swimlaneNow = extendedNowMinutes(snap.lastScanEpochMs, cutoffConfig.cutoffHour);
    const swimlaneTracks = providerFilter === null
      ? snap.swimlaneTracks
      : snap.swimlaneTracks.filter((track) => track.provider === providerFilter);
    const swimlane = renderSwimlaneTimeline(doc, {
      tracks: swimlaneTracks,
      locale: messages.locale,
      rangeStartMinutes: cutoffConfig.cutoffHour * 60,
      rangeEndMinutes: 24 * 60 + cutoffConfig.cutoffHour * 60,
      ...(swimlaneNow === undefined ? {} : { nowMinutes: swimlaneNow }),
      onSelectSession: (sessionId) => {
        const target = snap.allSessions.find((session) => session.sessionId === sessionId);
        if (target) void options.onSelectSession?.(target);
      },
    });
    renderCleanups.push(swimlane.destroy);
    bodyRoot.append(swimlane.element);

    // 3b. Sidebar Reply Inbox (`NEEDOK?` waiting items with quick-choice pills & `[原文]` jump)
    const pendingReplies = options.getPendingReplies
      ? options.getPendingReplies()
      : collectPendingReplies(snap.allSessions);
    const replyInboxEl = renderReplyInboxSection(doc, {
      items: pendingReplies,
      locale: messages.locale,
      drafts: replyDrafts,
      ...(options.onJumpToSource ? { onJumpToSource: options.onJumpToSource } : {}),
      ...(options.onSubmitReply ? { onSubmitReply: options.onSubmitReply } : {}),
    });
    if (replyInboxEl) bodyRoot.append(replyInboxEl);

    // 4. Active Sessions Header + 3 View Tabs (`按项目` | `按状态` | `列表`)
    const filteredSessions = options.runtime
      .searchSessions(searchQuery, recentWindow)
      .filter((session) =>
        (providerFilter === null || session.provider === providerFilter)
        && matchesStatusFilter(session.status, statusFilter));
    const activeSessions = filteredSessions.filter(
      (s) => s.status === "running" || s.status === "waiting-reply" || s.status === "unclaimed" || s.status === "error",
    );
    const activeParentIds = new Set(activeSessions.map((s) => s.sessionId));
    const activeWithSubagents = activeSessions.length > 0
      ? filteredSessions.filter(
          (s) =>
            activeParentIds.has(s.sessionId)
            || (s.parentSessionId !== undefined && activeParentIds.has(s.parentSessionId)),
        )
      : activeSessions;
    const activeSection = el(doc, "section", "spiral-day-deck__section");
    const activeHeader = el(doc, "div", "spiral-day-deck__section-header");
    const activeCountLabel = el(doc, "strong", "spiral-day-deck__active-summary");
    activeCountLabel.textContent = messages.t("agentDeck", "active.header", {
      running: snap.dayMetrics.runningCount,
      waiting: Math.max(snap.dayMetrics.waitingCount, pendingReplies.length),
    });
    activeHeader.append(activeCountLabel);

    const tabs = el(doc, "div", "spiral-day-deck__tabs");
    tabs.setAttribute("role", "tablist");
    const tabDefs: readonly [DeckGroupMode, "tab.byProject" | "tab.byStatus" | "tab.list"][] = [
      ["project", "tab.byProject"],
      ["status", "tab.byStatus"],
      ["list", "tab.list"],
    ];
    for (const [mode, key] of tabDefs) {
      const btn = el(doc, "button", "spiral-day-deck__tab");
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.dataset.tab = mode;
      btn.dataset.active = String(activeTab === mode);
      btn.textContent = messages.t("agentDeck", key);
      bind(btn, "click", () => {
        activeTab = mode;
        render();
      });
      tabs.append(btn);
    }
    activeHeader.append(tabs);
    activeSection.append(activeHeader);

    const hasSearchQuery = searchQuery.trim().length > 0;
    const displayPool = hasSearchQuery
      ? filteredSessions
      : activeWithSubagents.length > 0
        ? activeWithSubagents
        : snap.todaySessions;

    if (displayPool.length === 0) {
      const empty = el(doc, "p", "spiral-day-deck__empty");
      empty.textContent = messages.t(
        "agentDeck",
        hasSearchQuery ? "search.noMatches" : "active.empty",
      );
      activeSection.append(empty);
    } else if (activeTab === "project") {
      const byProject = new Map<string, DeduplicatedSession[]>();
      for (const s of displayPool) {
        const key = s.projectName ?? messages.t("agentDeck", "project.unassigned");
        const list = byProject.get(key) ?? [];
        list.push(s);
        byProject.set(key, list);
      }
      for (const [projectName, list] of byProject.entries()) {
        const group = el(doc, "div", "spiral-day-deck__project-group");
        group.dataset.project = projectName;
        const header = el(doc, "div", "spiral-day-deck__project-header");
        const titleEl = el(doc, "span", "spiral-day-deck__project-name");
        titleEl.textContent = projectName;
        const activeInGroup = list.filter((s) => s.status === "running" || s.status === "waiting-reply").length;
        const badge = el(doc, "span", "spiral-day-deck__project-badge");
        badge.textContent = messages.t("agentDeck", "project.activeCount", { count: activeInGroup });
        header.append(titleEl, badge);

        const wsPath = list.find((s) => s.workspacePath)?.workspacePath;
        if (wsPath && options.onOpenWorkspaceFolder) {
          const folderBtn = el(doc, "button", "spiral-day-deck__folder-btn");
          folderBtn.type = "button";
          folderBtn.textContent = "📂";
          folderBtn.title = messages.t("agentDeck", "project.openFolder");
          folderBtn.setAttribute("aria-label", messages.t("agentDeck", "project.openFolder"));
          bind(folderBtn, "click", (event) => {
            event.stopPropagation();
            void options.onOpenWorkspaceFolder?.(wsPath);
          });
          header.append(folderBtn);
        }

        const ul = el(doc, "ul", "spiral-day-deck__session-list");
        for (const item of buildSessionTree(list)) ul.append(renderSessionRow(item.session, item.depth));
        group.append(header, ul);
        activeSection.append(group);
      }
    } else if (activeTab === "status") {
      for (const status of STATUS_ORDER) {
        const list = displayPool.filter((s) => s.status === status);
        if (list.length === 0) continue;
        const group = el(doc, "div", "spiral-day-deck__status-group");
        group.dataset.statusGroup = status;
        const header = el(doc, "div", "spiral-day-deck__group-label");
        header.textContent = `${statusLabel(messages, text, status)} (${list.length})`;
        const ul = el(doc, "ul", "spiral-day-deck__session-list");
        for (const item of buildSessionTree(list)) ul.append(renderSessionRow(item.session, item.depth));
        group.append(header, ul);
        activeSection.append(group);
      }
    } else {
      const ul = el(doc, "ul", "spiral-day-deck__session-list");
      for (const item of buildSessionTree(displayPool)) ul.append(renderSessionRow(item.session, item.depth));
      activeSection.append(ul);
    }
    bodyRoot.append(activeSection);

    // 5. Recent Sessions Filter (`7天 / 30天 / 120天`) + Stack Toggle
    const recentSection = el(doc, "section", "spiral-day-deck__section");
    const recentHeader = el(doc, "div", "spiral-day-deck__section-header");
    const recentTitle = el(doc, "strong", "spiral-day-deck__section-title");
    recentTitle.textContent = messages.t("agentDeck", "recent.title");
    const windowBtns = el(doc, "div", "spiral-day-deck__window-controls");
    const winDefs: readonly [7 | 30 | 120, "recent.window7" | "recent.window30" | "recent.window120"][] = [
      [7, "recent.window7"],
      [30, "recent.window30"],
      [120, "recent.window120"],
    ];
    for (const [days, key] of winDefs) {
      const btn = el(doc, "button", "spiral-day-deck__mini-btn");
      btn.type = "button";
      btn.dataset.windowDays = String(days);
      btn.dataset.active = String(recentWindow === days);
      btn.textContent = messages.t("agentDeck", key);
      bind(btn, "click", () => {
        recentWindow = days;
        render();
      });
      windowBtns.append(btn);
    }
    const stackBtn = el(doc, "button", "spiral-day-deck__mini-btn");
    stackBtn.type = "button";
    stackBtn.dataset.stackToggle = recentStackMode;
    stackBtn.textContent = messages.t(
      "agentDeck",
      recentStackMode === "agent" ? "recent.stackByAgent" : "recent.stackByProject",
    );
    bind(stackBtn, "click", () => {
      recentStackMode = recentStackMode === "agent" ? "project" : "agent";
      render();
    });
    windowBtns.append(stackBtn);
    recentHeader.append(recentTitle, windowBtns);
    recentSection.append(recentHeader);

    if (filteredSessions.length === 0) {
      const empty = el(doc, "p", "spiral-day-deck__empty");
      empty.textContent = messages.t("agentDeck", "recent.empty");
      recentSection.append(empty);
    } else {
      const bucketMap = new Map<string, number>();
      for (const s of filteredSessions) {
        const bucketKey = recentStackMode === "agent"
          ? providerVisualMeta(s.provider).label
          : s.projectName ?? messages.t("agentDeck", "project.unassigned");
        bucketMap.set(bucketKey, (bucketMap.get(bucketKey) ?? 0) + s.activeMinutes);
      }
      const bars = el(doc, "div", "spiral-day-deck__recent-bars");
      const totalMins = Math.max(1, [...bucketMap.values()].reduce((a, b) => a + b, 0));
      for (const [label, mins] of [...bucketMap.entries()].sort((a, b) => b[1] - a[1])) {
        const chip = el(doc, "div", "spiral-day-deck__recent-row");
        const name = el(doc, "span", "spiral-day-deck__recent-name");
        name.textContent = `${label} · ${formatDurationCompact(mins)} (${Math.round((mins / totalMins) * 100)}%)`;
        chip.append(name);
        bars.append(chip);
      }
      recentSection.append(bars);
    }
    bodyRoot.append(recentSection);

    // 6. 2-Column Agents Matrix (installed/configured + star toggle for max 2 primaries + `+ 自定义 ACP`)
    const matrixSection = el(doc, "section", "spiral-day-deck__section");
    const matrixHeader = el(doc, "div", "spiral-day-deck__section-header");
    const matrixTitle = el(doc, "strong", "spiral-day-deck__section-title");
    matrixTitle.textContent = messages.t("agentDeck", "matrix.title");
    const addAcpBtn = el(doc, "button", "spiral-day-deck__mini-btn");
    addAcpBtn.type = "button";
    addAcpBtn.dataset.deckAction = "add-acp";
    addAcpBtn.textContent = messages.t("agentDeck", "matrix.addCustomAcp");
    bind(addAcpBtn, "click", () => {
      showAcpForm = !showAcpForm;
      justOpenedAcpForm = showAcpForm;
      render();
    });
    const manageBtn = el(doc, "button", "spiral-day-deck__mini-btn");
    manageBtn.type = "button";
    manageBtn.dataset.deckAction = "manage-agents";
    manageBtn.textContent = text.manage;
    bind(manageBtn, "click", () => {
      if (options.onOpenSettings) {
        void options.onOpenSettings();
        return;
      }
      showAcpForm = true;
      justOpenedAcpForm = true;
      render();
    });
    matrixHeader.append(matrixTitle, addAcpBtn, manageBtn);
    matrixSection.append(matrixHeader);

    const matrixHint = el(doc, "p", "spiral-day-deck__hint");
    matrixHint.textContent = `${messages.t("agentDeck", "matrix.primaryHint")} (${settings.primaryAgents.length}/${MAX_PRIMARY_AGENTS})`;
    matrixSection.append(matrixHint);

    if (showAcpForm) {
      const form = el(doc, "div", "spiral-day-deck__acp-form");
      const slugIn = el(doc, "input", "spiral-day-deck__acp-input");
      slugIn.dataset.acpField = "slug";
      slugIn.value = acpDraft.slug;
      slugIn.placeholder = messages.t("agentDeck", "matrix.acpSlugPlaceholder");
      bind(slugIn, "input", () => {
        acpDraft.slug = slugIn.value;
        acpDraft.error = "";
      });

      const nameIn = el(doc, "input", "spiral-day-deck__acp-input");
      nameIn.dataset.acpField = "name";
      nameIn.value = acpDraft.name;
      nameIn.placeholder = messages.t("agentDeck", "matrix.acpNamePlaceholder");
      bind(nameIn, "input", () => {
        acpDraft.name = nameIn.value;
        acpDraft.error = "";
      });

      const modeSelect = el(doc, "select", "spiral-day-deck__acp-select");
      modeSelect.dataset.acpField = "mode";
      const optCmd = el(doc, "option");
      optCmd.value = "command";
      optCmd.textContent = messages.t("agentDeck", "matrix.acpModeCommand");
      const optDir = el(doc, "option");
      optDir.value = "sessionDir";
      optDir.textContent = messages.t("agentDeck", "matrix.acpModeSessionDir");
      modeSelect.append(optCmd, optDir);
      modeSelect.value = acpDraft.mode;

      const cmdIn = el(doc, "input", "spiral-day-deck__acp-input");
      cmdIn.dataset.acpField = "target";
      cmdIn.value = acpDraft.target;
      cmdIn.placeholder =
        acpDraft.mode === "sessionDir"
          ? messages.t("agentDeck", "matrix.acpSessionDirPlaceholder")
          : messages.t("agentDeck", "matrix.acpCommandInputPlaceholder");
      bind(modeSelect, "change", () => {
        acpDraft.mode = modeSelect.value === "sessionDir" ? "sessionDir" : "command";
        acpDraft.error = "";
        cmdIn.placeholder =
          acpDraft.mode === "sessionDir"
            ? messages.t("agentDeck", "matrix.acpSessionDirPlaceholder")
            : messages.t("agentDeck", "matrix.acpCommandInputPlaceholder");
      });
      bind(cmdIn, "input", () => {
        acpDraft.target = cmdIn.value;
        acpDraft.error = "";
      });

      const sshIn = el(doc, "input", "spiral-day-deck__acp-input");
      sshIn.dataset.acpField = "ssh";
      sshIn.value = acpDraft.ssh;
      sshIn.placeholder = messages.t("agentDeck", "matrix.acpSshPlaceholder");
      bind(sshIn, "input", () => {
        acpDraft.ssh = sshIn.value;
        acpDraft.error = "";
      });

      const errorEl = el(doc, "div", "spiral-day-deck__acp-error");
      errorEl.setAttribute("role", "alert");
      errorEl.textContent = acpDraft.error;
      errorEl.style.display = acpDraft.error ? "block" : "none";

      const submitAcp = (): void => {
        const rawTarget = cmdIn.value.trim();
        const isDir = acpDraft.mode === "sessionDir";
        const valid = validateCustomAcpConfig({
          id: slugIn.value.trim(),
          displayName: nameIn.value.trim() || slugIn.value.trim(),
          ...(isDir ? { sessionDir: rawTarget } : { command: rawTarget }),
          ...(sshIn.value.trim() ? { sshHost: sshIn.value.trim() } : {}),
          enabled: true,
        });
        if (!valid) {
          acpDraft.error = messages.t("agentDeck", "matrix.acpInvalidError");
          errorEl.textContent = acpDraft.error;
          errorEl.style.display = "block";
          return;
        }
        acpDraft = { slug: "", name: "", mode: "command", target: "", ssh: "", error: "" };
        showAcpForm = false;
        void options.onAddCustomAcp?.(valid);
        render();
      };
      const cancelAcp = (): void => {
        acpDraft.error = "";
        showAcpForm = false;
        render();
      };
      const onAcpKeyDown = (rawEvent: Event): void => {
        const keyEvt = rawEvent as KeyboardEvent;
        if (keyEvt.key === "Enter") {
          keyEvt.preventDefault();
          submitAcp();
        } else if (keyEvt.key === "Escape") {
          keyEvt.preventDefault();
          cancelAcp();
        }
      };
      for (const fieldEl of [slugIn, nameIn, cmdIn, sshIn]) {
        bind(fieldEl, "keydown", onAcpKeyDown);
      }

      const saveBtn = el(doc, "button", "spiral-day-deck__mini-btn spiral-day-deck__mini-btn--primary mod-cta");
      saveBtn.type = "button";
      saveBtn.dataset.acpAction = "save";
      saveBtn.textContent = messages.t("agentDeck", "matrix.acpSave");
      bind(saveBtn, "click", submitAcp);
      const cancelBtn = el(doc, "button", "spiral-day-deck__mini-btn");
      cancelBtn.type = "button";
      cancelBtn.textContent = messages.t("agentDeck", "matrix.acpCancel");
      bind(cancelBtn, "click", cancelAcp);
      const btnRow = el(doc, "div", "spiral-day-deck__acp-actions");
      btnRow.append(saveBtn, cancelBtn);
      form.append(slugIn, nameIn, modeSelect, cmdIn, sshIn, errorEl, btnRow);
      matrixSection.append(form);
      if (justOpenedAcpForm) {
        justOpenedAcpForm = false;
        (form as HTMLElement & { scrollIntoView?(opts?: { block?: string }): void }).scrollIntoView?.({
          block: "nearest",
        });
        slugIn.focus?.();
      }
    }

    const metricsByProvider = new Map(snap.dayMetrics.providers.map((p) => [p.provider, p]));
    const matrixGrid = el(doc, "div", "spiral-day-deck__matrix-grid");
    const primarySet = new Set(settings.primaryAgents);
    const visibleProviders = snap.installedProviders.filter(
      (entry) => entry.installed || primarySet.has(entry.catalog.id) || entry.catalog.group === "acp",
    );
    const cardsToShow = visibleProviders.length > 0 ? visibleProviders : snap.installedProviders.slice(0, 6);

    for (const entry of cardsToShow) {
      const card = el(doc, "div", "spiral-day-deck__agent-card");
      card.dataset.provider = entry.catalog.id;
      card.dataset.installed = String(entry.installed);
      const isPrimary = primarySet.has(entry.catalog.id);
      card.dataset.primary = String(isPrimary);
      const cardMeta = providerVisualMeta(entry.catalog.id);

      const head = el(doc, "div", "spiral-day-deck__agent-card-head");
      const cardDot = el(doc, "span", "spiral-day-deck__provider-dot");
      cardDot.style.backgroundColor = `var(${cardMeta.colorVar}, ${cardMeta.fallbackColor})`;
      cardDot.setAttribute("aria-hidden", "true");
      const name = el(doc, "span", "spiral-day-deck__agent-card-name");
      name.textContent = entry.catalog.displayName;
      const starBtn = el(doc, "button", "spiral-day-deck__star-btn");
      starBtn.type = "button";
      starBtn.dataset.starProvider = entry.catalog.id;
      starBtn.textContent = isPrimary ? "★" : "☆";
      starBtn.setAttribute("aria-pressed", String(isPrimary));
      starBtn.setAttribute("aria-label", messages.t("agentDeck", "matrix.starPrimary"));
      bind(starBtn, "click", () => void options.onTogglePrimaryAgent?.(entry.catalog.id));
      head.append(cardDot, name, starBtn);

      const stats = metricsByProvider.get(entry.catalog.id);
      const body = el(doc, "div", "spiral-day-deck__agent-card-stats");
      if (!entry.installed && !stats) {
        body.textContent = messages.t("agentDeck", "matrix.notInstalled");
      } else {
        const parts = [
          formatDurationCompact(stats?.dedupActiveMinutes ?? 0),
          stats?.totalTokens !== null && stats?.totalTokens !== undefined
            ? formatMetricTokens(stats.totalTokens)
            : "—",
        ];
        if (stats && stats.runningCount > 0) parts.push(`● ${stats.runningCount}`);
        if (stats && stats.waitingCount > 0) parts.push(`◐ ${stats.waitingCount}`);
        body.textContent = parts.join(" · ");
      }

      // Inline 14-day mini sparkline (pure DOM bars, no dependencies)
      const sparkline = el(doc, "div", "spiral-day-deck__sparkline");
      sparkline.dataset.provider = entry.catalog.id;
      sparkline.setAttribute("aria-hidden", "true");
      const sparkValues = snap.fourteenDayHistory.map((day) =>
        day.byProvider.find((entryDay) => entryDay.provider === entry.catalog.id)?.activeMinutes ?? 0);
      const sparkMax = Math.max(1, ...sparkValues);
      for (const minutes of sparkValues) {
        const bar = el(doc, "span", "spiral-day-deck__spark-bar");
        bar.dataset.minutes = String(minutes);
        bar.style.height = `${Math.max(minutes > 0 ? 12 : 4, Math.round((minutes / sparkMax) * 100))}%`;
        bar.style.backgroundColor = `var(${cardMeta.colorVar}, ${cardMeta.fallbackColor})`;
        sparkline.append(bar);
      }

      const actions = el(doc, "div", "spiral-day-deck__agent-actions");
      const trackBtn = el(doc, "button", "spiral-day-deck__mini-btn");
      trackBtn.type = "button";
      trackBtn.dataset.agentAction = "track";
      trackBtn.dataset.active = String(isPrimary);
      trackBtn.textContent = isPrimary ? text.tracking : text.track;
      bind(trackBtn, "click", () => void options.onTogglePrimaryAgent?.(entry.catalog.id));
      const scanBtn = el(doc, "button", "spiral-day-deck__mini-btn");
      scanBtn.type = "button";
      scanBtn.dataset.agentAction = "scan";
      scanBtn.textContent = text.scan;
      bind(scanBtn, "click", () => void options.runtime.scanNow());
      const openBtn = el(doc, "button", "spiral-day-deck__mini-btn");
      openBtn.type = "button";
      openBtn.dataset.agentAction = "open";
      openBtn.textContent = text.open;
      const agentWorkspace = snap.allSessions.find(
        (session) => session.provider === entry.catalog.id && session.workspacePath,
      )?.workspacePath;
      if (agentWorkspace && options.onOpenWorkspaceFolder) {
        bind(openBtn, "click", () => void options.onOpenWorkspaceFolder?.(agentWorkspace));
      } else {
        openBtn.disabled = true;
      }
      actions.append(trackBtn, scanBtn, openBtn);

      card.append(head, body, sparkline, actions);

      if (options.onTaskDroppedOnAgent) {
        const defaultCwd = agentWorkspace ?? "~";
        const overlay = el(doc, "div", "spiral-day-deck__drop-overlay");
        overlay.textContent = text.delegateTo(entry.catalog.displayName, defaultCwd);
        overlay.setAttribute("aria-hidden", "true");
        card.append(overlay);

        // Scene 03: per-card enter/leave depth counter so moving across child elements never
        // flickers the drop highlight, and dragover only accepts the Spiral task MIME.
        let dragDepth = 0;
        let successTimer: ReturnType<typeof setTimeout> | undefined;
        const acceptsTaskDrag = (event: Event): boolean => {
          const dataTransfer = (event as unknown as {
            readonly dataTransfer?: { readonly types?: unknown };
          }).dataTransfer;
          const types = dataTransfer?.types;
          if (!types) return false;
          if (Array.isArray(types)) return types.includes(SPIRAL_TASK_DRAG_MIME);
          const typed = types as { includes?: (value: string) => boolean; contains?: (value: string) => boolean };
          if (typeof typed.includes === "function") return typed.includes(SPIRAL_TASK_DRAG_MIME);
          if (typeof typed.contains === "function") return typed.contains(SPIRAL_TASK_DRAG_MIME);
          return false;
        };
        bind(card, "dragenter", (event) => {
          if (!acceptsTaskDrag(event)) return;
          event.preventDefault();
          dragDepth += 1;
          card.dataset.dropHover = "true";
        });
        bind(card, "dragover", (event) => {
          if (!acceptsTaskDrag(event)) return;
          event.preventDefault();
          card.dataset.dropHover = "true";
        });
        bind(card, "dragleave", () => {
          // Leave events may arrive without `dataTransfer.types` in some browsers; always unwind
          // the per-card depth so the highlight can never stick.
          dragDepth = Math.max(0, dragDepth - 1);
          if (dragDepth === 0) delete card.dataset.dropHover;
        });
        bind(card, "drop", (event) => {
          event.preventDefault();
          dragDepth = 0;
          delete card.dataset.dropHover;
          const dragEvt = event as unknown as { dataTransfer?: DataTransfer; shiftKey?: boolean };
          const raw = dragEvt.dataTransfer?.getData(SPIRAL_TASK_DRAG_MIME);
          if (!raw) return;
          const payload = decodeTaskDragPayload(raw);
          if (!payload) return;
          void options.onTaskDroppedOnAgent?.(payload, entry.catalog.id, Boolean(dragEvt.shiftKey));
          if (successTimer !== undefined) clearTimeout(successTimer);
          card.dataset.dropSuccess = "true";
          successTimer = setTimeout(() => {
            delete card.dataset.dropSuccess;
          }, 720);
          renderCleanups.push(() => {
            if (successTimer !== undefined) clearTimeout(successTimer);
          });
        });
      }
      matrixGrid.append(card);
    }
    matrixSection.append(matrixGrid);
    bodyRoot.append(matrixSection);

    // 7. Zero-Config Passive Mode (`M19`) 3-Step Guide + 7-Day Spiral History Switcher
    const passiveSection = el(doc, "section", "spiral-day-deck__passive-card");
    const passiveHeader = el(doc, "div", "spiral-day-deck__section-header");
    const passiveTitle = el(doc, "strong", "spiral-day-deck__section-title");
    passiveTitle.textContent = messages.t("agentDeck", "passive.title");
    const passiveToggle = el(doc, "button", "spiral-day-deck__mini-btn");
    passiveToggle.type = "button";
    passiveToggle.disabled = passiveToggleInFlight;
    passiveToggle.dataset.passiveToggle = String(settings.passiveAutoLogEnabled);
    passiveToggle.textContent = messages.t(
      "agentDeck",
      settings.passiveAutoLogEnabled ? "passive.toggleOn" : "passive.toggleOff",
    );
    bind(passiveToggle, "click", () => {
      if (passiveToggleInFlight) return;
      passiveToggleInFlight = true;
      passiveToggle.disabled = true;
      void Promise.resolve(options.onTogglePassiveAutoLog?.(!settings.passiveAutoLogEnabled))
        .catch(() => undefined)
        .finally(() => {
          passiveToggleInFlight = false;
          if (!destroyed) {
            passiveToggle.disabled = false;
            render();
          }
        });
    });
    passiveHeader.append(passiveTitle, passiveToggle);
    passiveSection.append(passiveHeader);

    const steps = el(doc, "ol", "spiral-day-deck__passive-steps");
    const stepDefs = [
      ["passive.step1Num", "passive.step1Text"],
      ["passive.step2Num", "passive.step2Text"],
      ["passive.step3Num", "passive.step3Text"],
    ] as const;
    for (const [numKey, textKey] of stepDefs) {
      const li = el(doc, "li", "spiral-day-deck__passive-step");
      const num = el(doc, "span", "spiral-day-deck__step-num");
      num.textContent = messages.t("agentDeck", numKey);
      const txt = el(doc, "span", "spiral-day-deck__step-text");
      txt.textContent = messages.t("agentDeck", textKey);
      li.append(num, txt);
      steps.append(li);
    }
    passiveSection.append(steps);

    // 7-day spiral history switcher bar
    const historyWrap = el(doc, "div", "spiral-day-deck__history-bar");
    const historyLabel = el(doc, "span", "spiral-day-deck__history-label");
    historyLabel.textContent = messages.t("agentDeck", "history.title");
    const historyPills = el(doc, "div", "spiral-day-deck__history-pills");
    const lastIdx = snap.sevenDayHistory.length - 1;
    snap.sevenDayHistory.forEach((day, idx) => {
      const pill = el(doc, "button", "spiral-day-deck__history-pill");
      pill.type = "button";
      pill.dataset.dateKey = day.dateKey;
      const isSelected = selectedDateKey ? selectedDateKey === day.dateKey : idx === lastIdx;
      pill.dataset.selected = String(isSelected);
      const shortLabel = idx === lastIdx ? messages.t("agentDeck", "history.today") : day.dateKey.slice(5);
      pill.textContent = `${shortLabel}${day.activeMinutes > 0 ? ` · ${formatDurationCompact(day.activeMinutes)}` : ""}`;
      bind(pill, "click", () => {
        selectedDateKey = day.dateKey;
        void options.onSelectHistoryDate?.(day.dateKey);
        render();
      });
      historyPills.append(pill);
    });
    historyWrap.append(historyLabel, historyPills);
    passiveSection.append(historyWrap);
    bodyRoot.append(passiveSection);

    // 8. Bottom 14-Day Stacked Bar Chart + Agent/Status Filter Pills (`Scene 11`)
    const todayProviderIds = snap.dayMetrics.providers
      .filter((provider) => provider.dedupActiveMinutes > 0 || provider.sessionCount > 0)
      .map((provider) => provider.provider);
    const historyChart = renderHistoryChart(doc, {
      history: snap.fourteenDayHistory,
      locale: messages.locale,
      ...(todayProviderIds.length > 0 ? { activeProviders: todayProviderIds } : {}),
      filter: { provider: providerFilter, status: statusFilter },
      onFilterChange: (next) => {
        providerFilter = next.provider;
        statusFilter = next.status;
        render();
      },
    });
    renderCleanups.push(historyChart.destroy);
    bodyRoot.append(historyChart.element);

    // Restore focus & caret selection inside dynamic Reply Inbox / Custom ACP fields
    if (savedFocus) {
      const selector =
        savedFocus.kind === "reply"
          ? `[data-reply-input-id="${savedFocus.id.replaceAll('"', '\\"')}"]`
          : `[data-acp-field="${savedFocus.id.replaceAll('"', '\\"')}"]`;
      const target = bodyRoot.querySelector(selector) as
        | (HTMLElement & { setSelectionRange?(start: number, end: number): void; focus?(): void })
        | null;
      if (target) {
        target.focus?.();
        if (
          savedFocus.start !== null
          && savedFocus.end !== null
          && typeof target.setSelectionRange === "function"
        ) {
          try {
            target.setSelectionRange(savedFocus.start, savedFocus.end);
          } catch {
            // ignore inputs that don't support setSelectionRange
          }
        }
      }
    }
  };

  const unsubscribeRuntime = options.runtime.subscribe(() => render());
  const unsubscribeLocale = messages.subscribe(() => render());
  render();

  return Object.freeze({
    setLocale(locale: string) {
      if (!destroyed) messages.setLocale(locale);
    },
    /**
     * Scrolls the matching session card into view with a short accent pulse. Clears search and
     * provider/status filters when they would hide the target (Wave 3 wires this to
     * `obsidian://spiral-day?action=focus-session` and `agent-deck://` link clicks).
     */
    focusSession(sessionId: string): boolean {
      if (destroyed) return false;
      const session = options.runtime.snapshot.allSessions.find(
        (candidate) => candidate.sessionId === sessionId,
      );
      if (!session) return false;
      highlightedSessionId = sessionId;
      const rowSelector = `.spiral-day-deck__session-row[data-session-id="${sessionId.replaceAll('"', '\\"')}"]`;
      const findRow = (): (HTMLElement & {
        scrollIntoView?(opts?: { block?: string; behavior?: string }): void;
      }) | null => {
        if (typeof bodyRoot.querySelector !== "function") return null;
        try {
          return bodyRoot.querySelector(rowSelector) as
            | (HTMLElement & { scrollIntoView?(opts?: { block?: string; behavior?: string }): void })
            | null;
        } catch {
          return null;
        }
      };
      render();
      let targetRow = findRow();
      if (!targetRow && (searchQuery.length > 0 || providerFilter !== null || statusFilter !== "all")) {
        searchQuery = "";
        searchInput.value = "";
        searchClearBtn.hidden = true;
        providerFilter = null;
        statusFilter = "all";
        if (recentWindow < 120) recentWindow = 120;
        render();
        targetRow = findRow();
      }
      if (!targetRow) {
        // Test doubles without `querySelector` still count as a successful focus by session id.
        return typeof bodyRoot.querySelector !== "function";
      }
      targetRow.scrollIntoView?.({ block: "center", behavior: "smooth" });
      targetRow.dataset.focusPulse = "true";
      if (focusPulseTimer !== undefined) clearTimeout(focusPulseTimer);
      focusPulseTimer = setTimeout(() => {
        delete targetRow.dataset.focusPulse;
      }, 1_400);
      return true;
    },
    rerender() {
      render();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (focusPulseTimer !== undefined) {
        clearTimeout(focusPulseTimer);
        focusPulseTimer = undefined;
      }
      unsubscribeRuntime();
      unsubscribeLocale();
      clearRenderCleanups();
      for (const fn of permanentCleanups.splice(0)) fn();
      root.replaceChildren();
      root.classList.remove("spiral-day-deck");
    },
  });
}
