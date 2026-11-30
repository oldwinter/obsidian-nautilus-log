import { formatDurationCompact } from "../../core/pomo-rail";
import type { V2ScheduleResult } from "../../core/spiral-v2";
import {
  cycleTaskStatus,
  formatClockHHMM,
  HUMAN_SETTABLE_STATUSES,
  V2_STATUS_META,
} from "../../core/task-state";
import type {
  JournalFixedEvent,
  JournalTaskNode,
  PomodoroPreset,
  TaskPriority,
  V2TaskStatus,
} from "../../core/v2-types";
import type { Messages } from "../../i18n/types";
import { providerVisualMeta } from "./inner-tracks";

export type TaskContextMenuAction =
  | Readonly<{
      readonly kind: "start-pomodoro";
      readonly task: JournalTaskNode;
      readonly preset: PomodoroPreset;
      readonly customMinutes?: number;
    }>
  | Readonly<{ readonly kind: "stop-pomodoro" }>
  | Readonly<{ readonly kind: "set-status"; readonly task: JournalTaskNode; readonly status: V2TaskStatus }>
  | Readonly<{ readonly kind: "set-priority"; readonly task: JournalTaskNode; readonly priority: TaskPriority | null }>
  | Readonly<{ readonly kind: "jump-to-line"; readonly path: string; readonly lineNumber: number }>;

export interface DayListsRenderOptions {
  readonly messages: Messages;
  readonly tasks: readonly JournalTaskNode[];
  readonly fixedEvents: readonly JournalFixedEvent[];
  readonly schedule: V2ScheduleResult;
  readonly pomodoroActive: boolean;
  readonly onCycleStatus?: (task: JournalTaskNode, nextStatus: V2TaskStatus) => void;
  readonly onTaskAction?: (action: TaskContextMenuAction) => void;
  readonly onJumpToLine?: (path: string, lineNumber: number) => void;
}

export interface RenderedDayLists {
  readonly element: HTMLElement;
  readonly cleanup: () => void;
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
 * Pure accessible DOM context menu for Spiral Day task rows and outer arcs.
 * Uses zero Obsidian Menu runtime imports so it works identically in Obsidian and headless tests.
 */
export function openTaskContextMenu(
  doc: Document,
  anchor: Readonly<{ x: number; y: number }>,
  task: JournalTaskNode,
  pomodoroActive: boolean,
  messages: Messages,
  onAction: (action: TaskContextMenuAction) => void,
  onDismiss?: () => void,
): () => void {
  const menu = el(doc, "div", "spiral-day-v2__context-menu");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", task.title);
  menu.style.left = `${Math.max(8, Math.round(anchor.x))}px`;
  menu.style.top = `${Math.max(8, Math.round(anchor.y))}px`;

  const listeners: Array<() => void> = [];
  let closed = false;

  const close = (): void => {
    if (closed) return;
    closed = true;
    for (const fn of listeners.splice(0)) fn();
    menu.remove();
    onDismiss?.();
  };

  const addSectionLabel = (text: string): void => {
    const label = el(doc, "div", "spiral-day-v2__context-menu-label");
    label.textContent = text;
    menu.append(label);
  };

  const addItem = (label: string, action: TaskContextMenuAction, actionId: string): void => {
    const item = el(doc, "button", "spiral-day-v2__context-menu-item");
    item.type = "button";
    item.setAttribute("role", "menuitem");
    item.dataset.menuAction = actionId;
    item.textContent = label;
    const onClick = (): void => {
      close();
      onAction(action);
    };
    item.addEventListener("click", onClick);
    listeners.push(() => item.removeEventListener("click", onClick));
    menu.append(item);
  };

  // Pomodoro actions
  addSectionLabel(messages.t("planner", "v2.menuPomodoro"));
  if (task.estimateMinutes !== undefined && task.estimateMinutes >= 1) {
    addItem(
      messages.t("planner", "v2.menuPomoByEstimate", { minutes: task.estimateMinutes }),
      Object.freeze({ kind: "start-pomodoro", task, preset: "custom", customMinutes: task.estimateMinutes }),
      "pomo-estimate",
    );
  }
  addItem(
    messages.t("planner", "v2.menuPomo25"),
    Object.freeze({ kind: "start-pomodoro", task, preset: 25 }),
    "pomo-25",
  );
  addItem(
    messages.t("planner", "v2.menuPomo15"),
    Object.freeze({ kind: "start-pomodoro", task, preset: 15 }),
    "pomo-15",
  );
  if (pomodoroActive) {
    addItem(
      messages.t("planner", "v2.menuPomoStop"),
      Object.freeze({ kind: "stop-pomodoro" }),
      "pomo-stop",
    );
  }

  // Priority actions
  addSectionLabel(messages.t("planner", "v2.menuPriority"));
  for (const prio of ["A", "B", "C"] as const) {
    addItem(
      `[#${prio}]`,
      Object.freeze({ kind: "set-priority", task, priority: prio }),
      `priority-${prio}`,
    );
  }
  addItem(
    messages.t("planner", "v2.menuClearPriority"),
    Object.freeze({ kind: "set-priority", task, priority: null }),
    "priority-clear",
  );

  // Human-settable status actions
  addSectionLabel(messages.t("planner", "v2.menuStatus"));
  for (const status of HUMAN_SETTABLE_STATUSES) {
    const meta = V2_STATUS_META[status];
    addItem(
      `${meta.icon} ${status}`,
      Object.freeze({ kind: "set-status", task, status }),
      `status-${status}`,
    );
  }

  doc.body.append(menu);

  const onDocPointer = (event: Event): void => {
    if (!menu.contains(event.target as Node | null)) close();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };
  doc.addEventListener("pointerdown", onDocPointer, true);
  doc.addEventListener("keydown", onKeyDown, true);
  listeners.push(() => {
    doc.removeEventListener("pointerdown", onDocPointer, true);
    doc.removeEventListener("keydown", onKeyDown, true);
  });

  return close;
}

/**
 * Renders the collapsible grouped lower lists for Spiral Day v2:
 * `主线` / `固定事件` / `接下来` / `排不下` / `已完成` / `人机协作`,
 * plus the 7-day estimate-vs-actual bias footer.
 */
export function renderV2DayLists(
  doc: Document,
  options: DayListsRenderOptions,
): RenderedDayLists {
  const container = el(doc, "section", "spiral-day-v2__day-lists");
  const cleanups: Array<() => void> = [];
  let activeMenuClose: (() => void) | undefined;
  const { messages } = options;

  const dismissMenu = (): void => {
    activeMenuClose?.();
    activeMenuClose = undefined;
  };

  const renderTaskRow = (task: JournalTaskNode, metaText?: string): HTMLLIElement => {
    const row = el(doc, "li", "spiral-day-v2__task-row");
    const statusMeta = V2_STATUS_META[task.status];
    row.dataset.status = task.status;
    row.dataset.tone = statusMeta.cssTone;
    if (task.priority) row.dataset.priority = task.priority;
    row.dataset.taskId = task.id;

    const statusBtn = el(doc, "button", "spiral-day-v2__status-dot");
    statusBtn.type = "button";
    statusBtn.dataset.tone = statusMeta.cssTone;
    statusBtn.textContent = statusMeta.icon;
    statusBtn.setAttribute("aria-label", `${task.status} · ${task.title}`);
    const onDotClick = (event: MouseEvent): void => {
      event.stopPropagation();
      const nextStatus = cycleTaskStatus(task.status);
      options.onCycleStatus?.(task, nextStatus);
    };
    statusBtn.addEventListener("click", onDotClick);
    cleanups.push(() => statusBtn.removeEventListener("click", onDotClick));
    row.append(statusBtn);

    if (task.priority) {
      const badge = el(doc, "span", "spiral-day-v2__priority-pill");
      badge.dataset.priority = task.priority;
      badge.textContent = `[#${task.priority}]`;
      row.append(badge);
    }

    const title = el(doc, "span", "spiral-day-v2__task-title");
    title.textContent = task.title;
    row.append(title);

    if (task.mention) {
      const agentMeta = providerVisualMeta(task.mention.provider);
      const agentChip = el(doc, "span", "spiral-day-v2__task-agent");
      agentChip.dataset.provider = task.mention.provider;
      agentChip.textContent = `@${agentMeta.label}`;
      row.append(agentChip);
    }

    const actualMinutes = task.timingBlocks.reduce((sum, b) => sum + b.durationMinutes, 0);
    const metaParts: string[] = [];
    if (metaText) metaParts.push(metaText);
    if (task.estimateMinutes !== undefined) metaParts.push(formatDurationCompact(task.estimateMinutes));
    if (actualMinutes > 0) metaParts.push(`⏱${formatDurationCompact(actualMinutes)}`);
    if (task.progressPercent > 0 && task.progressPercent < 100) metaParts.push(`${task.progressPercent}%`);

    if (metaParts.length > 0) {
      const meta = el(doc, "span", "spiral-day-v2__task-meta");
      meta.textContent = metaParts.join(" · ");
      row.append(meta);
    }

    const onDblClick = (): void => {
      options.onJumpToLine?.(task.path, task.lineNumber);
    };
    const onContextMenu = (event: MouseEvent): void => {
      if (!options.onTaskAction) return;
      event.preventDefault();
      dismissMenu();
      activeMenuClose = openTaskContextMenu(
        doc,
        { x: event.clientX, y: event.clientY },
        task,
        options.pomodoroActive,
        messages,
        options.onTaskAction,
        () => {
          activeMenuClose = undefined;
        },
      );
    };
    row.addEventListener("dblclick", onDblClick);
    row.addEventListener("contextmenu", onContextMenu);
    cleanups.push(() => {
      row.removeEventListener("dblclick", onDblClick);
      row.removeEventListener("contextmenu", onContextMenu);
    });

    return row;
  };

  const appendGroup = (
    groupKey: string,
    title: string,
    items: readonly HTMLLIElement[],
    openByDefault: boolean,
  ): void => {
    if (items.length === 0) return;
    const details = el(doc, "details", "spiral-day-v2__list-group");
    details.dataset.group = groupKey;
    details.open = openByDefault;
    const summary = el(doc, "summary", "spiral-day-v2__list-summary");
    summary.textContent = `${title} (${items.length})`;
    const ul = el(doc, "ul", "spiral-day-v2__list-ul");
    for (const item of items) ul.append(item);
    details.append(summary, ul);
    container.append(details);
  };

  const mainlineRows = options.tasks
    .filter((t) => t.priority === "A" && t.status !== "CANCELLED")
    .map((t) => renderTaskRow(t));
  appendGroup("mainline", messages.t("planner", "v2.groupMainline"), mainlineRows, true);

  const fixedRows = options.fixedEvents.map((event) => {
    const row = el(doc, "li", "spiral-day-v2__fixed-row");
    row.dataset.eventId = event.id;
    const time = el(doc, "span", "spiral-day-v2__fixed-time");
    time.textContent = `${formatClockHHMM(event.startMinutes)}–${formatClockHHMM(event.endMinutes)}`;
    const title = el(doc, "span", "spiral-day-v2__fixed-title");
    title.textContent = event.title;
    row.append(time, title);
    const onDblClick = (): void => options.onJumpToLine?.(event.path, event.lineNumber);
    row.addEventListener("dblclick", onDblClick);
    cleanups.push(() => row.removeEventListener("dblclick", onDblClick));
    return row;
  });
  appendGroup("fixed", messages.t("planner", "v2.groupFixed"), fixedRows, true);

  const nextRows = options.schedule.plannedSlots.map((slot) =>
    renderTaskRow(slot.task, `${formatClockHHMM(slot.startMinutes)}–${formatClockHHMM(slot.endMinutes)}`),
  );
  appendGroup("next", messages.t("planner", "v2.groupNext"), nextRows, true);

  const overflowRows = options.schedule.wontFit.map((item) =>
    renderTaskRow(item.task, formatDurationCompact(item.durationMinutes)),
  );
  appendGroup("overflow", messages.t("planner", "v2.groupOverflow"), overflowRows, overflowRows.length > 0);

  const doneRows = options.tasks
    .filter((t) => t.status === "DONE")
    .map((t) => renderTaskRow(t));
  appendGroup("done", messages.t("planner", "v2.groupDone"), doneRows, false);

  const aiRows = options.tasks
    .filter((t) => t.isAiLinked)
    .map((t) => renderTaskRow(t));
  appendGroup("ai", messages.t("planner", "v2.groupAiCollab"), aiRows, false);

  // Footer with completion count & estimate-vs-actual bias
  const footer = el(doc, "footer", "spiral-day-v2__day-footer");
  const bias = options.schedule.estimateVsActualBiasMinutes;
  const biasText = bias === null
    ? ""
    : messages.t("planner", "v2.footerBias", {
        sign: bias >= 0 ? "+" : "-",
        duration: formatDurationCompact(Math.abs(bias)),
      });
  footer.textContent = messages.t("planner", "v2.footerSummary", {
    done: options.schedule.completedCount,
    total: options.schedule.totalCount,
    bias: biasText,
  });
  container.append(footer);

  return Object.freeze({
    element: container,
    cleanup: () => {
      dismissMenu();
      for (const fn of cleanups.splice(0)) fn();
    },
  });
}
