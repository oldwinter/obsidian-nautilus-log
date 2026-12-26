import type { PlanItem } from "../../core/model";
import type {
  RuntimePlanItemSource,
  RuntimePlanProjection,
} from "../../runtime/projection-runtime";
import type { RuntimeSnapshot } from "../../runtime/snapshots";
import type {
  ExecutionApplicationIntent,
  ExecutionApplicationSnapshot,
  ExecutionTargetReference,
} from "../../runtime/execution/application";
import {
  appendCopySampleAction,
  renderEmptyPlanGuidance,
  renderPlanMissingGuidance,
} from "../onboarding/first-run";
import {
  executionElement,
  executionIconButton,
  formatExecutionClockMinute,
  type ExecutionIconRenderer,
  type ExecutionMessages,
} from "./shared-controls";

function formatMinutes(messages: ExecutionMessages, minutes: number): string {
  return messages.t("shared", "unit.duration", { minutes });
}

export interface PlanViewOptions {
  readonly nowEpochMs: number;
  readonly snapshot?: RuntimeSnapshot<RuntimePlanProjection>;
  readonly execution: ExecutionApplicationSnapshot;
  readonly pending: ReadonlySet<string>;
  readonly messages: ExecutionMessages;
  readonly renderIcon: ExecutionIconRenderer;
  readonly dispatch: (intent: ExecutionApplicationIntent) => void;
  readonly navigateTask: (
    target: { readonly path: string; readonly ownerId: string | null; readonly sourceOrder: number },
    location: "main" | "sidebar",
  ) => void;
  readonly copyTaskLink?: (
    target: { readonly path: string; readonly ownerId: string; readonly sourceOrder: number },
    label: string,
  ) => void;
  readonly shortestFirst?: boolean;
  readonly setShortestFirst?: (enabled: boolean) => void;
  readonly insertPrimaryPlan?: () => void | Promise<void>;
}

function targetReference(
  item: PlanItem<RuntimePlanItemSource>,
  projection: RuntimePlanProjection,
): ExecutionTargetReference {
  return Object.freeze({
    path: item.source.path,
    ownerId: item.source.blockId,
    sourceOrder: item.sourceOrder,
    sourceFingerprint: projection.sourceFingerprint,
  });
}

function taskKey(item: PlanItem<RuntimePlanItemSource>): string {
  return item.source.blockId ?? `${item.source.path}:${item.sourceOrder}`;
}

function appendDayProgress(
  parent: HTMLElement,
  projection: RuntimePlanProjection,
  messages: ExecutionMessages,
): void {
  const countable = projection.items.filter((item) => item.status !== "plain");
  if (countable.length === 0) return;
  const completed = countable.filter((item) => item.status === "done").length;
  const container = executionElement(
    parent.ownerDocument,
    "div",
    "spiral-day-execution__day-progress",
  );
  container.dataset.completed = String(completed);
  container.dataset.total = String(countable.length);
  const heading = executionElement(
    parent.ownerDocument,
    "div",
    "spiral-day-execution__day-progress-heading",
  );
  const label = executionElement(
    parent.ownerDocument,
    "span",
    "spiral-day-execution__section-label",
  );
  label.textContent = messages.t("execution", "plan.progress");
  const count = executionElement(
    parent.ownerDocument,
    "span",
    "spiral-day-execution__day-progress-count",
  );
  const countText = messages.t("execution", "plan.progressCount", {
    completed,
    total: countable.length,
  });
  count.textContent = countText;
  heading.append(label, count);
  const meter = executionElement(
    parent.ownerDocument,
    "progress",
    "spiral-day-execution__day-progress-meter",
  );
  meter.max = countable.length;
  meter.value = completed;
  meter.setAttribute("aria-label", messages.t("execution", "plan.progress"));
  meter.setAttribute("aria-valuetext", countText);
  container.append(heading, meter);
  parent.append(container);
}

export function isCurrentExecutionItem(
  item: PlanItem<RuntimePlanItemSource>,
  execution: ExecutionApplicationSnapshot,
): boolean {
  const focused = execution.focused;
  return focused !== undefined
    && focused.path === item.source.path
    && focused.ownerId === item.source.blockId
    && focused.sourceOrder === item.source.sourceOrder;
}

function appendTaskRow(
  parent: HTMLElement,
  item: PlanItem<RuntimePlanItemSource>,
  projection: RuntimePlanProjection,
  options: PlanViewOptions,
  range?: readonly [number, number],
): void {
  const key = taskKey(item);
  const current = isCurrentExecutionItem(item, options.execution);
  const row = executionElement(parent.ownerDocument, "li", "spiral-day-execution__plan-row");
  row.dataset.kind = item.kind;
  row.dataset.urgent = String(item.urgent);
  row.dataset.current = String(current);
  const body = executionElement(parent.ownerDocument, "div", "spiral-day-execution__plan-row-body");
  const title = executionElement(parent.ownerDocument, "button", "spiral-day-execution__task-title");
  title.type = "button";
  title.textContent = item.label;
  title.addEventListener("click", (event) => options.navigateTask({
    path: item.source.path,
    ownerId: item.source.blockId,
    sourceOrder: item.source.sourceOrder,
  }, event.shiftKey ? "sidebar" : "main"));
  body.append(title);
  const metadata = executionElement(parent.ownerDocument, "span", "spiral-day-execution__row-meta");
  if (current) {
    metadata.textContent = options.messages.t("execution", "timing.active");
  } else if (range) {
    metadata.textContent = options.messages.t("execution", "plan.range", {
      start: formatExecutionClockMinute(range[0]),
      end: formatExecutionClockMinute(range[1]),
    });
  } else if (item.progressPercent > 0) {
    metadata.textContent = options.messages.t("execution", "plan.remaining", {
      remaining: formatMinutes(options.messages, item.remainingDurationMinutes),
      planned: formatMinutes(options.messages, item.durationMinutes),
    });
  } else {
    metadata.textContent = formatMinutes(options.messages, item.durationMinutes);
  }
  body.append(metadata);
  if (range && !current && item.kind === "flexible-task" && item.status === "open" && item.progressPercent > 0) {
    const remaining = executionElement(parent.ownerDocument, "span", "spiral-day-execution__row-meta");
    remaining.textContent = options.messages.t("execution", "plan.remaining", {
      remaining: formatMinutes(options.messages, item.remainingDurationMinutes),
      planned: formatMinutes(options.messages, item.durationMinutes),
    });
    body.append(remaining);
  }

  const actions = executionElement(parent.ownerDocument, "div", "spiral-day-execution__row-actions");
  if (item.kind === "flexible-task" && item.status === "open" && item.executionEligible) {
    const target = targetReference(item, projection);
    const progress = executionIconButton({
      document: parent.ownerDocument,
      label: options.messages.t("execution", "action.complete"),
      icon: "check",
      renderIcon: options.renderIcon,
      className: "spiral-day-execution__icon-button",
      onActivate: () => options.dispatch({
        type: "advance-or-reopen-progress",
        intentId: `progress-${key}-${options.nowEpochMs}`,
        target,
      }),
    });
    const pending = options.pending.has(`task:${key}`);
    progress.disabled = pending || options.execution.writeBlocked;
    progress.setAttribute("aria-busy", String(pending));
    if (!current) {
      const clock = executionIconButton({
        document: parent.ownerDocument,
        label: options.messages.t("execution", "action.clockIn"),
        icon: "clock",
        renderIcon: options.renderIcon,
        className: "spiral-day-execution__icon-button",
        onActivate: () => options.dispatch({
          type: "clock-in",
          intentId: `clock-in-${key}-${options.nowEpochMs}`,
          target,
        }),
      });
      clock.disabled = pending || options.execution.writeBlocked;
      clock.setAttribute("aria-busy", String(pending));
      actions.append(clock);
    }
    actions.append(progress);
  }
  if (item.source.blockId && options.copyTaskLink) {
    const copy = executionIconButton({
      document: parent.ownerDocument,
      label: options.messages.t("execution", "action.copyTaskLink"),
      icon: "copy",
      renderIcon: options.renderIcon,
      className: "spiral-day-execution__icon-button",
      onActivate: () => options.copyTaskLink?.({
        path: item.source.path,
        ownerId: item.source.blockId!,
        sourceOrder: item.source.sourceOrder,
      }, item.label),
    });
    actions.append(copy);
  }
  row.append(body, actions);
  parent.append(row);
}

function appendState(root: HTMLElement, heading: string, detail: string): void {
  const state = executionElement(root.ownerDocument, "div", "spiral-day-execution__empty");
  const title = executionElement(root.ownerDocument, "strong");
  title.textContent = heading;
  const message = executionElement(root.ownerDocument, "p");
  message.textContent = detail;
  state.append(title, message);
  root.append(state);
}

export function renderPlanView(root: HTMLElement, options: PlanViewOptions): void {
  const previousSort = root.querySelector(".spiral-day-execution__shortest-first");
  const sortHadFocus = previousSort !== null && root.ownerDocument.activeElement === previousSort;
  const unscheduledOpen = root
    .querySelector<HTMLDetailsElement>(".spiral-day-execution__unscheduled")
    ?.open ?? false;
  root.replaceChildren();
  const snapshot = options.snapshot;
  if (!snapshot || snapshot.state === "loading" || snapshot.state === "hidden" || snapshot.state === "stale") {
    appendState(root, options.messages.t("execution", "plan.loading"), "");
    return;
  }
  if (snapshot.state === "missing") {
    appendState(
      root,
      options.messages.t("execution", "plan.noPrimary"),
      options.messages.t("execution", "plan.noPrimaryDetail"),
    );
    const empty = root.querySelector<HTMLElement>(".spiral-day-execution__empty");
    if (empty) {
      renderPlanMissingGuidance(empty, options.messages, {
        ...(options.insertPrimaryPlan ? { onInsertPrimaryPlan: options.insertPrimaryPlan } : {}),
      });
    }
    return;
  }
  if (snapshot.state !== "confirmed") {
    appendState(
      root,
      options.messages.t("execution", "plan.unavailable"),
      options.messages.t("execution", "plan.unavailableDetail"),
    );
    return;
  }
  const { projection } = snapshot;
  appendDayProgress(root, projection, options.messages);
  const scheduled = executionElement(root.ownerDocument, "section", "spiral-day-execution__plan-section");
  const heading = executionElement(root.ownerDocument, "h3");
  heading.textContent = options.messages.t("execution", "plan.scheduled");
  scheduled.append(heading);
  const list = executionElement(root.ownerDocument, "ul", "spiral-day-execution__rows");
  const placed = new Set<string>();
  const intervals = [
    ...projection.schedule.fixedEvents.map((entry) => ({
      item: entry.event,
      start: entry.startMinutes,
      end: entry.endMinutes,
    })),
    ...projection.schedule.plannedSlots.map((entry) => ({
      item: entry.task,
      start: entry.startMinutes,
      end: entry.endMinutes,
    })),
  ].sort((left, right) => left.start - right.start || left.item.sourceOrder - right.item.sourceOrder);
  for (const interval of intervals) {
    placed.add(taskKey(interval.item));
    appendTaskRow(list, interval.item, projection, options, [interval.start, interval.end]);
  }
  if (intervals.length === 0) {
    if (projection.items.length === 0) {
      const empty = executionElement(root.ownerDocument, "div", "spiral-day-execution__empty-plan");
      renderEmptyPlanGuidance(empty, options.messages);
      scheduled.append(empty);
    } else {
      const empty = executionElement(root.ownerDocument, "div", "spiral-day-execution__empty-plan");
      const detail = executionElement(root.ownerDocument, "p");
      detail.textContent = options.messages.t("execution", "plan.noTasks");
      empty.append(detail);
      appendCopySampleAction(empty, options.messages);
      scheduled.append(empty);
    }
  } else scheduled.append(list);

  const unscheduledItems = projection.items.filter((item) =>
    item.kind === "flexible-task"
    && item.status === "open"
    && !placed.has(taskKey(item)));
  const unscheduled = executionElement(root.ownerDocument, "details", "spiral-day-execution__unscheduled");
  unscheduled.open = unscheduledOpen;
  const summary = executionElement(root.ownerDocument, "summary");
  const summaryTitle = executionElement(root.ownerDocument, "span");
  summaryTitle.textContent = options.messages.t("execution", "plan.unscheduled");
  const summaryMeta = executionElement(root.ownerDocument, "span", "spiral-day-execution__row-meta");
  summaryMeta.textContent = options.messages.t("execution", "plan.unscheduledSummary", {
    count: unscheduledItems.length,
      duration: formatMinutes(options.messages, unscheduledItems.reduce(
      (total, item) => total + item.remainingDurationMinutes,
      0,
    )),
  });
  summary.append(summaryTitle, summaryMeta);
  unscheduled.append(summary);
  const unscheduledList = executionElement(root.ownerDocument, "ul", "spiral-day-execution__rows");
  const renderUnscheduled = (shortestFirst: boolean): void => {
    const ordered = shortestFirst
      ? [...unscheduledItems].sort((left, right) =>
          left.remainingDurationMinutes - right.remainingDurationMinutes
          || left.sourceOrder - right.sourceOrder)
      : unscheduledItems;
    unscheduledList.replaceChildren();
    for (const item of ordered) appendTaskRow(unscheduledList, item, projection, options);
  };
  let sortToggle: HTMLInputElement | undefined;
  if (unscheduledItems.length > 1) {
    const sortLabel = executionElement(root.ownerDocument, "label", "spiral-day-execution__sort");
    sortToggle = executionElement(root.ownerDocument, "input", "spiral-day-execution__shortest-first");
    sortToggle.type = "checkbox";
    sortToggle.checked = options.shortestFirst ?? false;
    const toggle = sortToggle;
    toggle.addEventListener("change", () => {
      options.setShortestFirst?.(toggle.checked);
      renderUnscheduled(toggle.checked);
    });
    const text = executionElement(root.ownerDocument, "span");
    text.textContent = options.messages.t("execution", "plan.shortestFirst");
    sortLabel.append(toggle, text);
    unscheduled.append(sortLabel);
  }
  renderUnscheduled(options.shortestFirst ?? false);
  if (unscheduledItems.length === 0) {
    const empty = executionElement(root.ownerDocument, "p", "spiral-day-execution__muted");
    empty.textContent = options.messages.t("execution", "plan.noUnscheduled");
    unscheduled.append(empty);
  } else unscheduled.append(unscheduledList);
  root.append(scheduled, unscheduled);
  if (sortHadFocus) (sortToggle ?? summary).focus();
}
