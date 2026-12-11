import assert from "node:assert/strict";
import test from "node:test";

import type { PlanItem } from "../../../src/core/model";
import { enExecution } from "../../../src/i18n/locales/en/execution";
import { zhCNExecution } from "../../../src/i18n/locales/zh-CN/execution";
import { createMessages, defineLocaleNamespace } from "../../../src/i18n/resolver";
import type { RuntimePlanItemSource } from "../../../src/runtime/projection-runtime";
import { primaryPlanSeed } from "../../../src/workspace/insert-primary-plan";
import { renderPlanView, type PlanViewOptions } from "../../../src/ui/execution/plan-view";

class ElementStub {
  className = "";
  textContent = "";
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: ElementStub[] = [];
  checked = false;
  max = 0;
  value = 0;
  readonly listeners = new Map<string, (event?: { shiftKey: boolean }) => void>();
  focus(): void { this.ownerDocument.activeElement = this; }
  fire(event: string): void { this.listeners.get(event)?.(); }

  constructor(readonly ownerDocument: DocumentStub) {}
  append(...children: ElementStub[]): void { this.children.push(...children); }
  replaceChildren(...children: ElementStub[]): void { this.children.splice(0, this.children.length, ...children); }
  querySelector(selector: string): ElementStub | null {
    if (selector.startsWith(".")) {
      const className = selector.slice(1);
      return this.children.find((child) => child.className === className)
        ?? this.children.map((child) => child.querySelector(selector)).find(Boolean) ?? null;
    }
    return null;
  }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  addEventListener(event: string, listener: (event?: { shiftKey: boolean }) => void): void { this.listeners.set(event, listener); }
}

class DocumentStub {
  activeElement: ElementStub | null = null;
  readonly elements: ElementStub[] = [];
  createElement(): ElementStub {
    const element = new ElementStub(this);
    this.elements.push(element);
    return element;
  }
}

const partialTask: PlanItem<RuntimePlanItemSource> = {
  kind: "flexible-task",
  status: "open",
  label: "Write a draft",
  durationMinutes: 60,
  progressPercent: 25,
  remainingDurationMinutes: 45,
  urgent: false,
  executionEligible: true,
  tokens: {},
  sourceOrder: 0,
  source: { path: "Daily/today.md", blockId: "task-1", sourceOrder: 0 },
};

function metadata(item = partialTask, locale = "en", scheduled = true, current = false): string[] {
  const document = new DocumentStub();
  const root = document.createElement();
  const messages = createMessages({
    locale,
    namespaces: { execution: defineLocaleNamespace("execution", enExecution, zhCNExecution) },
  });
  const interval = { startMinutes: 600, endMinutes: 645 };
  renderPlanView(root as unknown as HTMLElement, {
    nowEpochMs: 0,
    messages,
    pending: new Set(),
    renderIcon: () => {},
    dispatch: () => assert.fail("Rendering must not dispatch an execution intent"),
    navigateTask: () => assert.fail("Rendering must not navigate"),
    execution: {
      writeBlocked: false,
      ...(current ? { focused: { path: item.source.path, ownerId: item.source.blockId, sourceOrder: item.sourceOrder } } : {}),
    } as PlanViewOptions["execution"],
    snapshot: {
      state: "confirmed",
      projection: {
        items: [item],
        schedule: {
          fixedEvents: scheduled && item.kind === "fixed-event" ? [{ event: item, ...interval }] : [],
          plannedSlots: scheduled && item.kind === "flexible-task" ? [{ task: item, ...interval }] : [],
        },
      },
    } as unknown as NonNullable<PlanViewOptions["snapshot"]>,
  });
  const row = document.elements.find((element) => element.className === "spiral-day-execution__plan-row");
  assert.ok(row);
  return row.children[0]!.children
    .filter((element) => element.className === "spiral-day-execution__row-meta")
    .map((element) => element.textContent);
}

for (const [locale, expected] of [
  ["en", "45m remaining · 1h planned"],
  ["zh-CN", "剩余 45分钟 · 计划 1小时"],
]) {
  test(`scheduled partial tasks retain their time range and show projected durations in ${locale}`, () => {
    assert.deepEqual(metadata(partialTask, locale), ["10:00–10:45", expected]);
  });
}

test("Plan keeps unstarted and fixed-event rows concise", () => {
  assert.deepEqual(metadata({ ...partialTask, progressPercent: 0, remainingDurationMinutes: 60 }), ["10:00–10:45"]);
  assert.deepEqual(metadata({ ...partialTask, kind: "fixed-event", startMinutes: 600, endMinutes: 645 }), ["10:00–10:45"]);
});

test("Plan preserves current-task and unscheduled partial-task metadata", () => {
  assert.deepEqual(metadata(partialTask, "en", true, true), ["Current task"]);
  assert.deepEqual(metadata(partialTask, "zh-CN", true, true), ["当前任务"]);
  assert.deepEqual(metadata(partialTask, "en", false), ["45m remaining · 1h planned"]);
});

test("Plan displays the projected remaining duration without deriving it from the schedule", () => {
  assert.deepEqual(metadata({ ...partialTask, progressPercent: 33, remainingDurationMinutes: 40 }), ["10:00–10:45", "40m remaining · 1h planned"]);
});

function collectText(element: ElementStub): string[] {
  return [element.textContent, ...element.children.flatMap(collectText)].filter((value) => value !== "");
}

function dayProgress(
  items: readonly PlanItem<RuntimePlanItemSource>[],
  locale = "en",
): {
  readonly container: ElementStub;
  readonly count: ElementStub;
  readonly meter: ElementStub;
  readonly text: readonly string[];
} | null {
  const document = new DocumentStub();
  const root = document.createElement();
  const messages = createMessages({
    locale,
    namespaces: { execution: defineLocaleNamespace("execution", enExecution, zhCNExecution) },
  });
  renderPlanView(root as unknown as HTMLElement, {
    nowEpochMs: 0,
    messages,
    pending: new Set(),
    renderIcon: () => {},
    dispatch: () => assert.fail("Rendering must not dispatch an execution intent"),
    navigateTask: () => assert.fail("Rendering must not navigate"),
    execution: { writeBlocked: false } as PlanViewOptions["execution"],
    snapshot: {
      state: "confirmed",
      projection: {
        items,
        schedule: { fixedEvents: [], plannedSlots: [] },
      },
    } as unknown as NonNullable<PlanViewOptions["snapshot"]>,
  });
  const container = root.querySelector(".spiral-day-execution__day-progress");
  if (!container) return null;
  const count = container.querySelector(".spiral-day-execution__day-progress-count");
  const meter = container.querySelector(".spiral-day-execution__day-progress-meter");
  assert.ok(count);
  assert.ok(meter);
  return { container, count, meter, text: collectText(container) };
}

const doneTask: PlanItem<RuntimePlanItemSource> = {
  ...partialTask,
  status: "done",
  label: "Finished task",
  progressPercent: 100,
  remainingDurationMinutes: 0,
  executionEligible: false,
  sourceOrder: 1,
  source: { ...partialTask.source, sourceOrder: 1, blockId: "task-2" },
};

const plainTask: PlanItem<RuntimePlanItemSource> = {
  ...partialTask,
  kind: "fixed-event",
  status: "plain",
  label: "Plain event",
  progressPercent: 0,
  remainingDurationMinutes: 60,
  executionEligible: false,
  startMinutes: 600,
  endMinutes: 660,
  sourceOrder: 2,
  source: { ...partialTask.source, sourceOrder: 2, blockId: "task-3" },
};

for (const [locale, label, countText] of [
  ["en", "Day progress", "1 of 2 done"],
  ["zh-CN", "今日进度", "已完成 1/2"],
] as const) {
  test(`Plan summarizes completed checkbox items in ${locale}`, () => {
    const progress = dayProgress([partialTask, doneTask, plainTask], locale);
    assert.ok(progress);
    assert.equal(progress.container.dataset.completed, "1");
    assert.equal(progress.container.dataset.total, "2");
    assert.equal(progress.meter.value, 1);
    assert.equal(progress.meter.max, 2);
    assert.equal(progress.meter.attributes.get("aria-label"), label);
    assert.equal(progress.meter.attributes.get("aria-valuetext"), countText);
    assert.equal(progress.count.textContent, countText);
    assert.deepEqual(progress.text, [label, countText]);
  });
}

test("Plan reaches full day progress when every checkbox item is done", () => {
  const progress = dayProgress([doneTask, { ...doneTask, sourceOrder: 3, source: {
    ...doneTask.source,
    sourceOrder: 3,
    blockId: "task-4",
  } }]);
  assert.ok(progress);
  assert.equal(progress.meter.value, 2);
  assert.equal(progress.meter.max, 2);
  assert.equal(progress.count.textContent, "2 of 2 done");
});

test("Plan omits day progress when the plan has no checkbox items", () => {
  assert.equal(dayProgress([plainTask]), null);
});

test("Plan missing state shows the Primary Plan markers and next actions", () => {
  const document = new DocumentStub();
  const root = document.createElement();
  const messages = createMessages({
    locale: "en",
    namespaces: { execution: defineLocaleNamespace("execution", enExecution, zhCNExecution) },
  });
  renderPlanView(root as unknown as HTMLElement, {
    nowEpochMs: 0,
    messages,
    pending: new Set(),
    renderIcon: () => {},
    dispatch: () => assert.fail("Rendering must not dispatch an execution intent"),
    navigateTask: () => assert.fail("Rendering must not navigate"),
    execution: { writeBlocked: false } as PlanViewOptions["execution"],
    snapshot: { state: "missing" } as unknown as NonNullable<PlanViewOptions["snapshot"]>,
  });
  const text = collectText(root).join("\n");
  assert.match(text, /No Primary Plan was found today/);
  assert.match(text, /nautilus-log:plan\/v1/);
  assert.equal(text.includes(primaryPlanSeed("en")), true);
});

test("Plan unscheduled empty copy does not claim there are no unfinished tasks", () => {
  const document = new DocumentStub();
  const root = document.createElement();
  const messages = createMessages({
    locale: "en",
    namespaces: { execution: defineLocaleNamespace("execution", enExecution, zhCNExecution) },
  });
  renderPlanView(root as unknown as HTMLElement, {
    nowEpochMs: 0,
    messages,
    pending: new Set(),
    renderIcon: () => {},
    dispatch: () => assert.fail("Rendering must not dispatch an execution intent"),
    navigateTask: () => assert.fail("Rendering must not navigate"),
    execution: { writeBlocked: false } as PlanViewOptions["execution"],
    snapshot: {
      state: "confirmed",
      projection: {
        items: [partialTask],
        schedule: {
          fixedEvents: [],
          plannedSlots: [{ task: partialTask, startMinutes: 600, endMinutes: 645 }],
        },
      },
    } as unknown as NonNullable<PlanViewOptions["snapshot"]>,
  });
  const text = collectText(root).join("\n");
  assert.match(text, /Write a draft/);
  assert.match(text, /Every open flexible task is already on the schedule/);
  assert.equal(text.includes("No unfinished direct tasks are available"), false);
});

test("Plan scheduled-empty with existing items offers Copy sample task", () => {
  const document = new DocumentStub();
  const root = document.createElement();
  const messages = createMessages({
    locale: "en",
    namespaces: { execution: defineLocaleNamespace("execution", enExecution, zhCNExecution) },
  });
  const doneTask = {
    ...partialTask,
    status: "done" as const,
    progressPercent: 100,
    remainingDurationMinutes: 0,
    executionEligible: false,
  };
  renderPlanView(root as unknown as HTMLElement, {
    nowEpochMs: 0,
    messages,
    pending: new Set(),
    renderIcon: () => {},
    dispatch: () => assert.fail("Rendering must not dispatch an execution intent"),
    navigateTask: () => assert.fail("Rendering must not navigate"),
    execution: { writeBlocked: false } as PlanViewOptions["execution"],
    snapshot: {
      state: "confirmed",
      projection: {
        items: [doneTask],
        schedule: { fixedEvents: [], plannedSlots: [] },
      },
    } as unknown as NonNullable<PlanViewOptions["snapshot"]>,
  });
  const text = collectText(root).join("\n");
  assert.match(text, /No unfinished direct tasks are available/);
  assert.match(text, /Use Copy sample task/);
  assert.match(text, /Copy sample task/);
  assert.match(text, /- \[ \] Write the release note 45m/);
});

test("Plan confirmed empty region names Copy sample task", () => {
  const document = new DocumentStub();
  const root = document.createElement();
  const messages = createMessages({
    locale: "en",
    namespaces: { execution: defineLocaleNamespace("execution", enExecution, zhCNExecution) },
  });
  renderPlanView(root as unknown as HTMLElement, {
    nowEpochMs: 0,
    messages,
    pending: new Set(),
    renderIcon: () => {},
    dispatch: () => assert.fail("Rendering must not dispatch an execution intent"),
    navigateTask: () => assert.fail("Rendering must not navigate"),
    execution: { writeBlocked: false } as PlanViewOptions["execution"],
    snapshot: {
      state: "confirmed",
      projection: { items: [], schedule: { fixedEvents: [], plannedSlots: [] } },
    } as unknown as NonNullable<PlanViewOptions["snapshot"]>,
  });
  const text = collectText(root).join("\n");
  assert.match(text, /This Primary Plan has no list items/);
  assert.match(text, /Copy sample task/);
  assert.match(text, /- \[ \] Write the release note 45m/);
});

test("Plan error state names Settings and Planner", () => {
  const document = new DocumentStub();
  const root = document.createElement();
  const messages = createMessages({
    locale: "en",
    namespaces: { execution: defineLocaleNamespace("execution", enExecution, zhCNExecution) },
  });
  renderPlanView(root as unknown as HTMLElement, {
    nowEpochMs: 0,
    messages,
    pending: new Set(),
    renderIcon: () => {},
    dispatch: () => assert.fail("Rendering must not dispatch an execution intent"),
    navigateTask: () => assert.fail("Rendering must not navigate"),
    execution: { writeBlocked: false } as PlanViewOptions["execution"],
    snapshot: { state: "error" } as unknown as NonNullable<PlanViewOptions["snapshot"]>,
  });
  const text = collectText(root).join("\n");
  assert.match(text, /Today's plan is unavailable/);
  assert.match(text, /Settings → Spiral Day/);
  assert.match(text, /open Planner from the ribbon/);
});

for (const locale of ["en", "zh-CN"]) {
  test(`unscheduled quick-task sorting uses remaining time and preserves source targets in ${locale}`, () => {
    const document = new DocumentStub();
    const root = document.createElement();
    const makeTask = (label: string, sourceOrder: number, duration: number, remaining: number) => ({
      ...partialTask, label, sourceOrder, durationMinutes: duration, remainingDurationMinutes: remaining,
      source: { ...partialTask.source, sourceOrder, blockId: `task-${sourceOrder}` },
    });
    const items = Object.freeze([
      makeTask("Long task", 0, 30, 30),
      makeTask("Almost finished", 1, 60, 5),
      makeTask("Quick task", 2, 5, 5),
    ]);
    const navigated: unknown[] = [];
    const dispatched: unknown[] = [];
    let shortestFirst = false;
    const options: PlanViewOptions = {
      nowEpochMs: 0,
      messages: createMessages({ locale, namespaces: {
        execution: defineLocaleNamespace("execution", enExecution, zhCNExecution),
      } }),
      pending: new Set(), renderIcon: () => {},
      dispatch: (intent) => { dispatched.push(intent); },
      navigateTask: (target) => { navigated.push(target); },
      setShortestFirst: (enabled) => { shortestFirst = enabled; },
      execution: { writeBlocked: false } as PlanViewOptions["execution"],
      snapshot: { state: "confirmed", projection: {
        sourceFingerprint: "original", items,
        schedule: { fixedEvents: [], plannedSlots: [] },
      } } as unknown as NonNullable<PlanViewOptions["snapshot"]>,
    };
    const render = () => renderPlanView(root as unknown as HTMLElement, { ...options, shortestFirst });
    const titles = () => root.querySelector(".spiral-day-execution__unscheduled")!
      .querySelector(".spiral-day-execution__rows")!.children
      .map((row) => row.querySelector(".spiral-day-execution__task-title")!);
    render();
    assert.deepEqual(titles().map((title) => title.textContent), ["Long task", "Almost finished", "Quick task"]);
    const toggle = root.querySelector(".spiral-day-execution__shortest-first")!;
    toggle.focus();
    toggle.checked = true;
    toggle.fire("change");
    assert.equal(shortestFirst, true);
    assert.deepEqual(titles().map((title) => title.textContent), ["Almost finished", "Quick task", "Long task"]);
    assert.equal(document.activeElement, toggle);
    assert.deepEqual(dispatched, []);
    // Navigation keeps the original source reference after rows move.
    titles()[0]!.listeners.get("click")?.({ shiftKey: false });
    assert.deepEqual(navigated, [{ path: "Daily/today.md", ownerId: "task-1", sourceOrder: 1 }]);
    render();
    const refreshed = root.querySelector(".spiral-day-execution__shortest-first")!;
    assert.equal(refreshed.checked, true);
    assert.equal(document.activeElement, refreshed);
    refreshed.checked = false;
    refreshed.fire("change");
    assert.deepEqual(titles().map((title) => title.textContent), ["Long task", "Almost finished", "Quick task"]);
    assert.deepEqual(items.map((item) => item.label), ["Long task", "Almost finished", "Quick task"]);
    assert.ok(collectText(root).includes(locale === "en" ? "Shortest remaining first" : "剩余用时短的优先"));
  });
}

test("Plan rows expose a copy-link action for identified tasks", () => {
  const document = new DocumentStub();
  const root = document.createElement();
  const copied: unknown[] = [];
  const messages = createMessages({
    locale: "en",
    namespaces: { execution: defineLocaleNamespace("execution", enExecution, zhCNExecution) },
  });
  renderPlanView(root as unknown as HTMLElement, {
    nowEpochMs: 0,
    messages,
    pending: new Set(),
    renderIcon: () => {},
    dispatch: () => assert.fail("Rendering must not dispatch an execution intent"),
    navigateTask: () => assert.fail("Rendering must not navigate"),
    copyTaskLink: (target, label) => copied.push({ target, label }),
    execution: { writeBlocked: false } as PlanViewOptions["execution"],
    snapshot: {
      state: "confirmed",
      projection: {
        sourceFingerprint: "original",
        items: [partialTask],
        schedule: { fixedEvents: [], plannedSlots: [{ task: partialTask, startMinutes: 600, endMinutes: 645 }] },
      },
    } as unknown as NonNullable<PlanViewOptions["snapshot"]>,
  });
  const copy = document.elements.find((element) =>
    element.attributes.get("aria-label") === enExecution["action.copyTaskLink"]);
  assert.ok(copy);
  copy.fire("click");
  assert.deepEqual(copied, [{
    target: { path: "Daily/today.md", ownerId: "task-1", sourceOrder: 0 },
    label: "Write a draft",
  }]);
});
