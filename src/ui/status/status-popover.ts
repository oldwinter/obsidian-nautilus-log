import type { AgentDeckRuntime } from "../../agent-deck/runtime/agent-deck-runtime";
import { menubarProviderColorHex } from "../../agent-deck/runtime/menubar-bridge";
import type { DeduplicatedSession } from "../../core/dedup";
import { formatMetricTokens } from "../../core/metrics";
import { formatDurationCompact } from "../../core/pomo-rail";
import type { DeckGroupMode } from "../../core/v2-types";
import { createMessages } from "../../i18n/resolver";
import { insightsNamespace, type InsightsMessages } from "../dreaming/memory-review-modal";
import { providerVisualMeta } from "../planner/inner-tracks";

export interface StatusPopoverOptions {
  readonly statusItemEl: HTMLElement;
  readonly popoverHostEl: HTMLElement;
  readonly runtime: AgentDeckRuntime;
  readonly locale?: string;
  readonly getPendingReplyCount?: () => number;
  readonly onOpenDeck: () => void | Promise<void>;
  readonly onRescan: () => void | Promise<void>;
  readonly onSelectSession: (session: DeduplicatedSession) => void | Promise<void>;
  readonly onFocusSession?: (sessionId: string) => void | Promise<void>;
}

export interface StatusBarPopoverController {
  toggleOpen(): void;
  setOpen(open: boolean): void;
  setPinned(pinned: boolean): void;
  isOpen(): boolean;
  isPinned(): boolean;
  setLocale(locale: string): void;
  destroy(): void;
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

/**
 * Formats the compact Obsidian Status Bar indicator text (`M17`):
 * e.g. `🤖 3h44m · 1.4M · 2跑 1等`
 */
export function formatStatusBarSummaryText(
  activeMinutes: number,
  totalTokens: number | null,
  runningCount: number,
  waitingCount: number,
  locale?: string,
): string {
  const dur = formatDurationCompact(activeMinutes);
  const tok = totalTokens !== null ? formatMetricTokens(totalTokens) : "—";
  const m = createMessages({
    locale: locale ?? "zh-CN",
    namespaces: { insights: insightsNamespace },
  }) as unknown as InsightsMessages;
  return m.t("insights", "popover.statusBarCompact", {
    duration: dur,
    tokens: tok,
    running: runningCount,
    waiting: waitingCount,
  });
}

/**
 * Cross-platform Obsidian Status Bar indicator + floating Pin-on-Top Popover (`M17`).
 * - Zero writes during construction; attaches cleanly to provided elements and removes every
 *   DOM node and listener on `destroy()`.
 */
export function mountStatusBarPopover(options: StatusPopoverOptions): StatusBarPopoverController {
  const doc = options.statusItemEl.ownerDocument;
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { insights: insightsNamespace },
  }) as unknown as InsightsMessages;

  let open = false;
  let pinned = false;
  let groupMode: DeckGroupMode = "project";
  let destroyed = false;

  const popoverCleanups: Array<() => void> = [];
  const clearPopoverCleanups = (): void => {
    for (const fn of popoverCleanups.splice(0)) fn();
  };

  const bindPop = (target: HTMLElement, type: string, fn: (e: Event) => void): void => {
    target.addEventListener(type, fn);
    popoverCleanups.push(() => target.removeEventListener(type, fn));
  };

  const indicatorBtn = el(doc, "button", "spiral-day-status-indicator");
  indicatorBtn.type = "button";
  indicatorBtn.dataset.statusAction = "toggle-popover";
  options.statusItemEl.replaceChildren(indicatorBtn);

  const popoverEl = el(doc, "div", "spiral-day-status-popover");
  popoverEl.dataset.open = "false";
  popoverEl.dataset.pinned = "false";
  popoverEl.style.display = "none";

  let popoverMounted = false;
  const ensurePopoverMounted = (): void => {
    if (!popoverMounted && !destroyed) {
      options.popoverHostEl.append(popoverEl);
      popoverMounted = true;
    }
  };
  const detachPopover = (): void => {
    if (popoverMounted) {
      popoverEl.remove?.();
      popoverMounted = false;
    }
  };

  const effectiveWaitingCount = (): number =>
    Math.max(
      options.runtime.snapshot.dayMetrics.waitingCount,
      options.getPendingReplyCount?.() ?? 0,
    );

  const renderIndicator = (): void => {
    if (destroyed) return;
    const m = options.runtime.snapshot.dayMetrics;
    const dur = formatDurationCompact(m.dedupActiveMinutes);
    const tok = m.totalTokens !== null ? formatMetricTokens(m.totalTokens) : "—";
    indicatorBtn.textContent = messages.t("insights", "popover.statusBarCompact", {
      duration: dur,
      tokens: tok,
      running: m.runningCount,
      waiting: effectiveWaitingCount(),
    });
  };

  const renderPopover = (): void => {
    if (destroyed) return;
    clearPopoverCleanups();
    popoverEl.replaceChildren();
    popoverEl.dataset.open = String(open);
    popoverEl.dataset.pinned = String(pinned);

    if (!open) {
      popoverEl.style.display = "none";
      return;
    }

    ensurePopoverMounted();
    popoverEl.style.display = "flex";

    const snap = options.runtime.snapshot;
    const m = snap.dayMetrics;

    // Header: KPI summary + Pin-on-Top toggle (draggable handle!)
    const header = el(doc, "div", "spiral-day-status-popover__header");
    header.dataset.dragHandle = "true";
    const kpiLine = el(doc, "strong", "spiral-day-status-popover__kpi");
    const tokStr = m.totalTokens !== null ? formatMetricTokens(m.totalTokens) : "—";
    const countStr = messages.t("insights", "popover.sessionCount", { count: m.sessionCount });
    kpiLine.textContent = `${formatDurationCompact(m.dedupActiveMinutes)} · ${tokStr} · ${countStr}`;

    const pinBtn = el(doc, "button", "spiral-day-status-popover__pin-btn");
    pinBtn.type = "button";
    pinBtn.dataset.popoverAction = "toggle-pin";
    pinBtn.dataset.pinned = String(pinned);
    pinBtn.textContent = messages.t(
      "insights",
      pinned ? "popover.pinnedOn" : "popover.pinnedOff",
    );
    bindPop(pinBtn, "click", () => {
      pinned = !pinned;
      renderPopover();
    });

    const deltaChip = el(doc, "span", "spiral-day-status-popover__counter");
    deltaChip.dataset.counter = "delta";
    if (m.sevenDayDeltaPercent !== null) {
      const delta = m.sevenDayDeltaPercent;
      deltaChip.dataset.trend = delta >= 0 ? "up" : "down";
      deltaChip.textContent = `${delta >= 0 ? "▲" : "▼"} ${Math.abs(delta)}%`;
      deltaChip.style.color = delta >= 0 ? "#16a34a" : "#d97706";
      deltaChip.style.border = "1px solid currentColor";
      deltaChip.style.borderRadius = "999px";
      deltaChip.style.padding = "0 6px";
      deltaChip.style.fontSize = "0.75em";
      header.append(kpiLine, deltaChip, pinBtn);
    } else {
      header.append(kpiLine, pinBtn);
    }

    // Drag header to reposition popover away from Right sidebar
    const win = doc.defaultView;
    if (win && typeof popoverEl.getBoundingClientRect === "function") {
      bindPop(header, "mousedown", (rawEvent) => {
        const event = rawEvent as MouseEvent;
        if ((event.target as HTMLElement | null)?.closest?.("button")) return;
        event.preventDefault();
        const rect = popoverEl.getBoundingClientRect();
        const offsetX = event.clientX - rect.left;
        const offsetY = event.clientY - rect.top;
        const onMove = (moveEvt: MouseEvent): void => {
          const maxLeft = Math.max(8, win.innerWidth - rect.width - 8);
          const maxTop = Math.max(8, win.innerHeight - rect.height - 8);
          const nextLeft = Math.max(8, Math.min(maxLeft, moveEvt.clientX - offsetX));
          const nextTop = Math.max(8, Math.min(maxTop, moveEvt.clientY - offsetY));
          popoverEl.style.left = `${Math.round(nextLeft)}px`;
          popoverEl.style.top = `${Math.round(nextTop)}px`;
          popoverEl.style.right = "auto";
          popoverEl.style.bottom = "auto";
        };
        const onUp = (): void => {
          win.removeEventListener("mousemove", onMove);
          win.removeEventListener("mouseup", onUp);
          win.removeEventListener("blur", onUp);
          const idx = popoverCleanups.indexOf(onUp);
          if (idx >= 0) popoverCleanups.splice(idx, 1);
        };
        win.addEventListener("mousemove", onMove);
        win.addEventListener("mouseup", onUp);
        win.addEventListener("blur", onUp);
        popoverCleanups.push(onUp);
      });
    }
    popoverEl.append(header);

    // Close on Escape when unpinned
    if (typeof doc.addEventListener === "function") {
      const onKeyDown = (rawEvent: Event): void => {
        const keyEvt = rawEvent as KeyboardEvent;
        if (keyEvt.key === "Escape" && open && !pinned) {
          keyEvt.preventDefault();
          open = false;
          renderPopover();
        }
      };
      doc.addEventListener("keydown", onKeyDown);
      popoverCleanups.push(() => doc.removeEventListener("keydown", onKeyDown));
    }

    // DOING / WAITING counters + Agent chips
    const counters = el(doc, "div", "spiral-day-status-popover__counters");
    const doingChip = el(doc, "span", "spiral-day-status-popover__counter");
    doingChip.dataset.counter = "doing";
    doingChip.textContent = `${messages.t("insights", "popover.doing")} ${m.runningCount}`;
    const waitChip = el(doc, "span", "spiral-day-status-popover__counter");
    waitChip.dataset.counter = "waiting";
    waitChip.textContent = `${messages.t("insights", "popover.waiting")} ${effectiveWaitingCount()}`;
    counters.append(doingChip, waitChip);

    if (m.hitLimitCount > 0) {
      const hitLimitChip = el(doc, "span", "spiral-day-status-popover__counter");
      hitLimitChip.dataset.counter = "hitlimit";
      hitLimitChip.textContent = `HITLIMIT ${m.hitLimitCount}`;
      hitLimitChip.style.color = "#e11d48";
      counters.append(hitLimitChip);
    }

    for (const p of m.providers.slice(0, 5)) {
      const chip = el(doc, "span", "spiral-day-status-popover__agent-chip");
      chip.dataset.provider = p.provider;
      const dot = el(doc, "span", "spiral-day-status-popover__dot");
      dot.dataset.provider = p.provider;
      dot.setAttribute("aria-hidden", "true");
      dot.style.display = "inline-block";
      dot.style.width = "6px";
      dot.style.height = "6px";
      dot.style.borderRadius = "50%";
      dot.style.marginRight = "4px";
      dot.style.backgroundColor = menubarProviderColorHex(p.provider);
      const label = el(doc, "span");
      label.textContent = `${providerVisualMeta(p.provider).label} ${formatDurationCompact(p.dedupActiveMinutes)}`;
      chip.append(dot, label);
      counters.append(chip);
    }
    popoverEl.append(counters);

    // Tabs (`按项目 / 按状态 / 列表`)
    const tabs = el(doc, "div", "spiral-day-status-popover__tabs");
    const tabDefs: readonly [DeckGroupMode, "popover.tabProject" | "popover.tabStatus" | "popover.tabList"][] = [
      ["project", "popover.tabProject"],
      ["status", "popover.tabStatus"],
      ["list", "popover.tabList"],
    ];
    for (const [mode, key] of tabDefs) {
      const btn = el(doc, "button", "spiral-day-status-popover__tab");
      btn.type = "button";
      btn.dataset.popoverTab = mode;
      btn.dataset.active = String(groupMode === mode);
      btn.textContent = messages.t("insights", key);
      bindPop(btn, "click", () => {
        groupMode = mode;
        renderPopover();
      });
      tabs.append(btn);
    }
    popoverEl.append(tabs);

    // Session list body (real groups in project/status modes + status indicator dots)
    const listWrap = el(doc, "div", "spiral-day-status-popover__list");
    const sessions = snap.todaySessions;
    const renderSessionButton = (s: DeduplicatedSession): HTMLButtonElement => {
      const card = el(doc, "button", "spiral-day-status-popover__session");
      card.type = "button";
      card.dataset.sessionId = s.sessionId;
      card.dataset.status = s.status;
      const dot = el(doc, "span", "spiral-day-status-popover__dot");
      dot.dataset.status = s.status;
      dot.setAttribute("aria-hidden", "true");
      const label = el(doc, "span", "spiral-day-status-popover__session-text");
      const currentAction = s.progress?.currentAction?.trim();
      const approvalTool = currentAction ? "" : s.progress?.pendingApprovalTool?.trim();
      const actionSuffix = currentAction
        ? ` · ${currentAction}`
        : approvalTool
          ? ` · NEEDOK ${approvalTool}`
          : "";
      label.textContent = `[${providerVisualMeta(s.provider).label}] ${s.title}${groupMode !== "project" && s.projectName ? ` · ${s.projectName}` : ""}${actionSuffix}`;
      card.append(dot, label);
      bindPop(card, "click", () => {
        if (!s.boundNotePath && options.onFocusSession) {
          void options.onFocusSession(s.sessionId);
        } else {
          void options.onSelectSession(s);
        }
        if (!pinned) {
          open = false;
          renderPopover();
        }
      });
      return card;
    };

    if (sessions.length === 0) {
      const empty = el(doc, "p", "spiral-day-status-popover__empty");
      empty.textContent = messages.t("insights", "popover.empty");
      listWrap.append(empty);
    } else if (groupMode === "project") {
      const groups = new Map<string, DeduplicatedSession[]>();
      const unassigned = messages.t("insights", "popover.groupUnassigned");
      for (const s of sessions) {
        const key = s.projectName?.trim() || unassigned;
        const list = groups.get(key) ?? [];
        list.push(s);
        groups.set(key, list);
      }
      let shown = 0;
      for (const [groupName, list] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
        if (shown >= 12) break;
        const head = el(doc, "div", "spiral-day-status-popover__group-head");
        head.textContent = `${groupName} (${list.length})`;
        listWrap.append(head);
        for (const s of list) {
          if (shown >= 12) break;
          listWrap.append(renderSessionButton(s));
          shown += 1;
        }
      }
    } else if (groupMode === "status") {
      const order: readonly DeduplicatedSession["status"][] = [
        "waiting-reply",
        "running",
        "unclaimed",
        "error",
        "completed",
      ];
      let shown = 0;
      for (const st of order) {
        if (shown >= 12) break;
        const list = sessions.filter((s) => s.status === st);
        if (list.length === 0) continue;
        const head = el(doc, "div", "spiral-day-status-popover__group-head");
        head.dataset.status = st;
        head.textContent = `${st.toUpperCase()} (${list.length})`;
        listWrap.append(head);
        for (const s of list) {
          if (shown >= 12) break;
          listWrap.append(renderSessionButton(s));
          shown += 1;
        }
      }
    } else {
      const sorted = [...sessions].sort((a, b) => b.lastActiveAtEpochMs - a.lastActiveAtEpochMs);
      for (const s of sorted.slice(0, 12)) {
        listWrap.append(renderSessionButton(s));
      }
    }
    popoverEl.append(listWrap);

    // Footer (`[打开面板]` `[重新扫描]` `[隐藏]`)
    const footer = el(doc, "div", "spiral-day-status-popover__footer");

    const openDeckBtn = el(doc, "button", "spiral-day-status-popover__footer-btn");
    openDeckBtn.type = "button";
    openDeckBtn.dataset.popoverAction = "open-deck";
    openDeckBtn.textContent = messages.t("insights", "popover.openDeck");
    bindPop(openDeckBtn, "click", () => void options.onOpenDeck());

    const rescanBtn = el(doc, "button", "spiral-day-status-popover__footer-btn");
    rescanBtn.type = "button";
    rescanBtn.dataset.popoverAction = "rescan";
    rescanBtn.textContent = messages.t("insights", "popover.rescan");
    bindPop(rescanBtn, "click", () => void options.onRescan());

    const hideBtn = el(doc, "button", "spiral-day-status-popover__footer-btn");
    hideBtn.type = "button";
    hideBtn.dataset.popoverAction = "hide";
    hideBtn.textContent = messages.t("insights", "popover.hide");
    bindPop(hideBtn, "click", () => {
      open = false;
      pinned = false;
      renderPopover();
    });

    footer.append(openDeckBtn, rescanBtn, hideBtn);
    popoverEl.append(footer);
  };

  const onIndicatorClick = (): void => {
    open = !open;
    renderPopover();
  };
  indicatorBtn.addEventListener("click", onIndicatorClick);

  const unsubRuntime = options.runtime.subscribe(() => {
    renderIndicator();
    if (open) renderPopover();
  });
  const unsubLocale = messages.subscribe(() => {
    renderIndicator();
    if (open) renderPopover();
  });

  renderIndicator();

  return Object.freeze({
    toggleOpen() {
      if (destroyed) return;
      open = !open;
      renderPopover();
    },
    setOpen(next: boolean) {
      if (destroyed) return;
      open = next;
      renderPopover();
    },
    setPinned(next: boolean) {
      if (destroyed) return;
      pinned = next;
      if (next) open = true;
      renderPopover();
    },
    isOpen() {
      return open;
    },
    isPinned() {
      return pinned;
    },
    setLocale(locale: string) {
      if (!destroyed) messages.setLocale(locale);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      indicatorBtn.removeEventListener("click", onIndicatorClick);
      unsubRuntime();
      unsubLocale();
      clearPopoverCleanups();
      popoverEl.replaceChildren();
      detachPopover();
      options.statusItemEl.replaceChildren();
    },
  });
}
