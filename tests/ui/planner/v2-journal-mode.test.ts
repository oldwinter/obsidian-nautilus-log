import assert from "node:assert/strict";
import test from "node:test";
import type { LogicalDate } from "../../../src/core/day.ts";
import {
  createIdlePomodoroState,
  pausePomodoro,
  projectPomodoro,
  resumePomodoro,
  settlePomodoro,
  startPomodoro,
} from "../../../src/core/pomo-rail.ts";
import {
  resolveDayCutoffConfig,
  resolveEffectiveLogicalDate,
} from "../../../src/core/spiral-v2.ts";
import {
  createProjectionRevision,
  missingSnapshot,
} from "../../../src/runtime/snapshots.ts";
import { DEFAULT_V2_SETTINGS } from "../../../src/runtime/v2-settings.ts";
import { formatClockMinute } from "../../../src/ui/planner/diagnostics.ts";
import { validatePlannerTimeBounds } from "../../../src/ui/planner/geometry.ts";
import { createPlannerPlayback } from "../../../src/ui/planner/playback.ts";
import {
  mountPlannerSurface,
  validatePlannerViewContext,
  type PlannerRuntimePort,
  type PlannerV2Snapshot,
} from "../../../src/ui/planner/view.ts";
import { parseJournalDocument } from "../../../src/workspace/journal-parser.ts";

class MiniNode {
  readonly tagName: string;
  readonly ownerDocument: MiniDocument;
  className = "";
  textContent = "";
  hidden = false;
  tabIndex = 0;
  open = false;
  isConnected = true;
  clientWidth = 900;
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, unknown> & {
    setProperty(k: string, v: string): void;
    removeProperty(k: string): void;
  } = {
    setProperty(k: string, v: string): void {
      this[k] = v;
    },
    removeProperty(k: string): void {
      delete this[k];
    },
  };
  readonly attributes = new Map<string, string>();
  readonly children: MiniNode[] = [];
  parentElement: MiniNode | null = null;
  readonly classList = {
    add: (...classes: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const c of classes) set.add(c);
      this.className = [...set].join(" ");
    },
    remove: (...classes: string[]) => {
      const rm = new Set(classes);
      this.className = this.className.split(/\s+/).filter((c) => c && !rm.has(c)).join(" ");
    },
    toggle: (cls: string, force?: boolean) => {
      const has = this.className.split(/\s+/).includes(cls);
      const next = force ?? !has;
      if (next) this.classList.add(cls);
      else this.classList.remove(cls);
      return next;
    },
    contains: (cls: string) => this.className.split(/\s+/).includes(cls),
  };

  constructor(tagName: string, ownerDocument: MiniDocument) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
  }

  append(...nodes: Array<MiniNode | string>): void {
    for (const n of nodes) {
      if (typeof n === "string") {
        const textNode = new MiniNode("#text", this.ownerDocument);
        textNode.textContent = n;
        textNode.parentElement = this;
        this.children.push(textNode);
      } else {
        n.parentElement = this;
        this.children.push(n);
      }
    }
  }
  prepend(...nodes: Array<MiniNode | string>): void {
    const wrapped = nodes.map((n) => {
      if (typeof n === "string") {
        const textNode = new MiniNode("#text", this.ownerDocument);
        textNode.textContent = n;
        textNode.parentElement = this;
        return textNode;
      }
      n.parentElement = this;
      return n;
    });
    this.children.unshift(...wrapped);
  }
  appendChild(node: MiniNode): MiniNode {
    this.append(node);
    return node;
  }
  insertBefore(node: MiniNode, ref: MiniNode | null): MiniNode {
    node.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    return node;
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  replaceChildren(...nodes: Array<MiniNode | string>): void {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }
  setAttribute(k: string, v: string): void {
    if (k === "class") this.className = v;
    this.attributes.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k: string): void {
    this.attributes.delete(k);
  }
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  addEventListener(type: string, fn: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(payload);
  }
  getClientRects(): readonly object[] {
    return [{}];
  }
  getBoundingClientRect() {
    return { width: 900, height: 600, top: 0, left: 0, right: 900, bottom: 600 };
  }
  getContext() {
    return null;
  }
  findAll(predicate: (node: MiniNode) => boolean): MiniNode[] {
    const out: MiniNode[] = [];
    const walk = (n: MiniNode): void => {
      if (predicate(n)) out.push(n);
      for (const c of n.children) walk(c);
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): MiniNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): MiniNode[] {
    const cls = selector.startsWith(".") ? selector.slice(1) : "";
    if (cls) return this.findAll((n) => n.className.split(/\s+/).includes(cls));
    return [];
  }
  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((c) => c.contains(target));
  }
  focus(): void {}
}

class MiniDocument {
  hidden = false;
  activeElement: MiniNode | null = null;
  readonly documentElement: MiniNode;
  readonly head: MiniNode;
  readonly body: MiniNode;
  readonly defaultView = null;
  constructor() {
    this.documentElement = new MiniNode("html", this);
    this.head = new MiniNode("head", this);
    this.body = new MiniNode("body", this);
  }
  createElement(tag: string): MiniNode {
    return new MiniNode(tag, this);
  }
  createElementNS(_ns: string, tag: string): MiniNode {
    return new MiniNode(tag, this);
  }
  getElementById(): MiniNode | null {
    return null;
  }
  querySelector(): MiniNode | null {
    return null;
  }
  querySelectorAll(): MiniNode[] {
    return [];
  }
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  addEventListener(type: string, fn: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(payload);
  }
}

test("P1-8: Pure v2 Daily Note renders full Spiral V2 without legacy plan markers, applies 5-color semantic fills, matches by blockId, and isolates historical dates", () => {
  const doc = new MiniDocument();
  const root = doc.createElement("div");

  const todayDate: LogicalDate = { year: 2026, month: 12, day: 1 };
  const yesterdayDate: LogicalDate = { year: 2026, month: 11, day: 30 };

  const todayJournal = parseJournalDocument(
    "2026-12-01.md",
    [
      "# 2026-12-01",
      "- DOING [#A] Review PR 30m ^blk-doing",
      "- DELEGATED 11:00-11:30 @claude Review PR ^blk-del",
      "- DONE 09:00-09:30 Morning standup ^blk-done",
    ].join("\n"),
  );
  const yesterdayJournal = parseJournalDocument(
    "2026-11-30.md",
    [
      "# 2026-11-30",
      "- DONE 10:00-10:45 Historical yesterday task ^blk-hist",
    ].join("\n"),
  );

  const requestedDates: string[] = [];
  const snapshotByKey = new Map<string, PlannerV2Snapshot>([
    [
      "2026-12-01",
      {
        journal: todayJournal,
        innerTracks: [
          {
            id: "span-today-1",
            sessionId: "today-s1",
            provider: "claude",
            title: "Today Claude Session",
            status: "DONE",
            startMinutes: 600,
            endMinutes: 630,
            tokens: 12_000,
          },
        ],
        pomodoroState: createIdlePomodoroState(),
        nowEpochMs: new Date(2026, 11, 1, 10, 0, 0).getTime(),
        defaultDurationMinutes: 25,
        defaultCustomPomodoroMinutes: 25,
        journalModeEnabled: true,
        schedulePreset: "standard",
        dayCutoffHour: 4,
      },
    ],
    [
      "2026-11-30",
      {
        journal: yesterdayJournal,
        innerTracks: [
          {
            id: "span-hist-1",
            sessionId: "hist-s1",
            provider: "codex",
            title: "Yesterday Codex Session",
            status: "DONE",
            startMinutes: 600,
            endMinutes: 645,
            tokens: 8_000,
          },
        ],
        pomodoroState: createIdlePomodoroState(),
        nowEpochMs: new Date(2026, 11, 1, 10, 0, 0).getTime(),
        defaultDurationMinutes: 25,
        defaultCustomPomodoroMinutes: 25,
        journalModeEnabled: true,
        schedulePreset: "standard",
        dayCutoffHour: 4,
      },
    ],
  ]);

  let currentListener: ((snap: ReturnType<typeof missingSnapshot>) => void) | undefined;
  const runtime: PlannerRuntimePort = {
    state: "ready",
    connect(ctx, listener) {
      currentListener = listener;
      const rev = createProjectionRevision({
        generation: 1,
        path: `${ctx.logicalDate.year}-${String(ctx.logicalDate.month).padStart(2, "0")}-${String(ctx.logicalDate.day).padStart(2, "0")}.md`,
        sourceFingerprint: "missing",
        settingsVersion: 1,
        logicalDate: ctx.logicalDate,
        minuteBucket: 1,
        timeZone: "UTC",
        grammarVersion: "v1",
      });
      listener(missingSnapshot(rev));
      return {
        setContext(nextCtx) {
          const nextRev = createProjectionRevision({
            generation: 2,
            path: `${nextCtx.logicalDate.year}-${String(nextCtx.logicalDate.month).padStart(2, "0")}-${String(nextCtx.logicalDate.day).padStart(2, "0")}.md`,
            sourceFingerprint: "missing",
            settingsVersion: 1,
            logicalDate: nextCtx.logicalDate,
            minuteBucket: 2,
            timeZone: "UTC",
            grammarVersion: "v1",
          });
          currentListener?.(missingSnapshot(nextRev));
        },
        setVisible() {},
        refresh() {},
        disconnect() {},
      };
    },
  };

  const surface = mountPlannerSurface(
    root as unknown as HTMLElement,
    runtime,
    {
      logicalDate: todayDate,
      bounds: { startMinutes: 8 * 60, endMinutes: 23 * 60 },
      hostContext: "main",
    },
    {
      locale: "en",
      v2: {
        getSnapshot: (logicalDate) => {
          const d = logicalDate ?? todayDate;
          const key = `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
          requestedDates.push(key);
          return snapshotByKey.get(key);
        },
      },
    },
  );

  // Must NOT show legacy missing-plan guidance; MUST render full Spiral SVG + V2 header stack + Day Lists!
  assert.equal(root.findAll((n) => n.className.includes("spiral-day-planner__status")).length, 0);
  assert.equal(root.findAll((n) => n.tagName === "svg").length, 1);
  assert.equal(root.findAll((n) => n.className.includes("spiral-day-v2__header-stack")).length, 1);
  assert.equal(root.findAll((n) => n.className.includes("spiral-day-v2__day-lists")).length, 1);

  // Duplicate-titled tasks ("Review PR") must match individually by blockId and receive distinct 5-color semantic fills!
  const itemGroups = root.findAll((n) =>
    n.className.split(/\s+/).includes("spiral-day-planner__item"),
  );
  const doingArc = itemGroups.find((g) => g.dataset.v2Status === "DOING");
  const delegatedArc = itemGroups.find((g) => g.dataset.v2Status === "DELEGATED");
  assert.ok(doingArc, "Expected DOING outer arc matched by blockId");
  assert.ok(delegatedArc, "Expected DELEGATED outer arc matched by blockId (not colliding on title)");
  const doingPath = doingArc.findAll((n) => n.className === "spiral-day-planner__item-path")[0];
  const delPath = delegatedArc.findAll((n) => n.className === "spiral-day-planner__item-path")[0];
  assert.equal(doingPath?.style.fill, "var(--spiral-day-v2-doing)");
  assert.equal(delPath?.style.fill, "var(--spiral-day-v2-delegated)");

  // Switch Planner surface to historical date (2026-11-30): must isolate historical tasks & inner tracks!
  surface.setContext({
    logicalDate: yesterdayDate,
    bounds: { startMinutes: 8 * 60, endMinutes: 23 * 60 },
    hostContext: "main",
  });
  assert.ok(requestedDates.includes("2026-11-30"));
  const textAfterSwitch = root.findAll(() => true).map((n) => n.textContent).join(" ");
  assert.match(textAfterSwitch, /Historical yesterday task/);
  assert.doesNotMatch(textAfterSwitch, /Morning standup/);

  surface.destroy();
});

test("NEW-P1-2: Pure-V2 synthetic projection never duplicates timed tasks, marks DONE fixed events done, and excludes non-schedulable tasks", () => {
  const doc = new MiniDocument();
  const root = doc.createElement("div");
  const todayDate: LogicalDate = { year: 2026, month: 12, day: 1 };

  const journal = parseJournalDocument(
    "2026-12-01.md",
    [
      "# 2026-12-01",
      "- TODO 09:00-09:30 Stand-up ^blk-standup",
      "- DONE 10:00-11:00 Review ^blk-review",
      "- WAITING Blocked on vendor ^blk-wait",
      "- PAUSED Deferred idea ^blk-pause",
      "- SUSPENDED Dropped exploration ^blk-susp",
      "- CANCELLED 11:30-12:00 Cancelled sync ^blk-canc-meet",
      "- CANCELLED Dropped task ^blk-canc",
      "- TODO Write docs 30m ^blk-docs",
    ].join("\n"),
  );

  const v2Snap: PlannerV2Snapshot = {
    journal,
    innerTracks: [],
    pomodoroState: createIdlePomodoroState(),
    nowEpochMs: new Date(2026, 11, 1, 8, 30, 0).getTime(),
    defaultDurationMinutes: 25,
    defaultCustomPomodoroMinutes: 25,
    journalModeEnabled: true,
    schedulePreset: "standard",
    dayCutoffHour: 4,
  };

  const runtime: PlannerRuntimePort = {
    state: "ready",
    connect(ctx, listener) {
      const rev = createProjectionRevision({
        generation: 1,
        path: "2026-12-01.md",
        sourceFingerprint: "missing",
        settingsVersion: 1,
        logicalDate: ctx.logicalDate,
        minuteBucket: 1,
        timeZone: "UTC",
        grammarVersion: "v1",
      });
      listener(missingSnapshot(rev));
      return {
        setContext() {},
        setVisible() {},
        refresh() {},
        disconnect() {},
      };
    },
  };

  const surface = mountPlannerSurface(
    root as unknown as HTMLElement,
    runtime,
    {
      logicalDate: todayDate,
      bounds: { startMinutes: 8 * 60, endMinutes: 23 * 60 },
      hostContext: "main",
    },
    {
      locale: "en",
      v2: { getSnapshot: () => v2Snap },
    },
  );

  const itemGroups = root.findAll((n) =>
    n.className.split(/\s+/).includes("spiral-day-planner__item"),
  );
  // Exactly 3 items: Stand-up (fixed), Review (fixed DONE), Write docs (flexible TODO) — ZERO duplicates and ZERO WAITING/PAUSED/SUSPENDED/CANCELLED!
  assert.equal(itemGroups.length, 3);

  const names = itemGroups.map((g) => g.findAll((c) => c.tagName === "title")[0]?.textContent ?? "");
  assert.equal(names.filter((label) => label.includes("Stand-up")).length, 1);
  assert.equal(names.filter((label) => label.includes("Review")).length, 1);
  assert.equal(names.filter((label) => label.includes("Write docs")).length, 1);
  assert.equal(names.some((label) => label.includes("Blocked on vendor")), false);
  assert.equal(names.some((label) => label.includes("Deferred idea")), false);
  assert.equal(names.some((label) => label.includes("Dropped exploration")), false);
  assert.equal(names.some((label) => label.includes("Cancelled sync")), false);
  assert.equal(names.some((label) => label.includes("Dropped task")), false);

  const reviewGroup = itemGroups.find((g) =>
    (g.findAll((c) => c.tagName === "title")[0]?.textContent ?? "").includes("Review"),
  );
  assert.equal(reviewGroup?.dataset.v2Status, "DONE");
  assert.equal(reviewGroup?.dataset.tone, "completed");

  surface.destroy();
});

test("NEW-P1-1 & P2 #6: night-owl (10:00–26:00) renders without RangeError, custom preserves v1 bounds, 02:00 cutoff resolves consistently, and Pomodoro overlap tooltip is localized", () => {
  // 1. Default V2 schedulePreset is "custom" so v1 chartStartHour/chartEndHour are preserved
  assert.equal(DEFAULT_V2_SETTINGS.schedulePreset, "custom");
  const v1Preserved = resolveDayCutoffConfig(DEFAULT_V2_SETTINGS.schedulePreset, {
    startHour: 5,
    endHour: 21,
    cutoffHour: DEFAULT_V2_SETTINGS.dayCutoffHour,
  });
  assert.equal(v1Preserved.startHour, 5);
  assert.equal(v1Preserved.endHour, 21);

  // 2. night-owl (10:00..26:00) passes all bounds validators & formats extended clock minutes cleanly
  const nightOwl = resolveDayCutoffConfig("night-owl");
  assert.equal(nightOwl.startHour, 10);
  assert.equal(nightOwl.endHour, 26);
  assert.equal(nightOwl.cutoffHour, 5);
  const nightBounds = { startMinutes: nightOwl.startHour * 60, endMinutes: nightOwl.endHour * 60 };
  assert.doesNotThrow(() => validatePlannerTimeBounds(nightBounds));
  assert.doesNotThrow(() =>
    validatePlannerViewContext({
      logicalDate: { year: 2026, month: 12, day: 1 },
      bounds: nightBounds,
      hostContext: "main",
    }),
  );
  assert.equal(formatClockMinute(24 * 60), "24:00");
  assert.equal(formatClockMinute(25 * 60 + 30), "01:30");
  assert.equal(formatClockMinute(26 * 60), "02:00");

  // Playback also accepts night-owl extended bounds cleanly
  const playback = createPlannerPlayback({
    onFrame() {},
    scheduler: {
      now: () => 0,
      requestFrame: () => 1,
      cancelFrame() {},
    },
  });
  assert.equal(playback.start(nightBounds), true);
  playback.destroy();

  // 3. 02:00 with dayCutoffHour: 4 resolves to yesterday, whereas dayCutoffHour: 0 stays today
  const rawDate: LogicalDate = { year: 2026, month: 12, day: 1 };
  assert.deepEqual(resolveEffectiveLogicalDate(rawDate, 2, 4), { year: 2026, month: 11, day: 30 });
  assert.deepEqual(resolveEffectiveLogicalDate(rawDate, 2, 0), { year: 2026, month: 12, day: 1 });

  // 4. Mount full Planner surface with night-owl bounds + active overlapping Pomodoro in EN locale (P2 #6)
  const doc = new MiniDocument();
  const root = doc.createElement("div");
  const nowMs = new Date(2026, 11, 1, 14, 0, 0).getTime();
  const journal = parseJournalDocument(
    "2026-12-01.md",
    [
      "# 2026-12-01",
      "- TODO 14:10-14:40 Architecture sync ^blk-sync",
      "- TODO Deep work 45m ^blk-deep",
    ].join("\n"),
  );
  const activePomo = startPomodoro(createIdlePomodoroState(), {
    preset: 25,
    startedAtEpochMs: nowMs,
    startMinutesOfDay: 14 * 60,
  });
  const v2Snap: PlannerV2Snapshot = {
    journal,
    innerTracks: [],
    pomodoroState: activePomo,
    nowEpochMs: nowMs + 5 * 60_000,
    defaultDurationMinutes: 25,
    defaultCustomPomodoroMinutes: 25,
    journalModeEnabled: true,
    schedulePreset: "night-owl",
    dayCutoffHour: 5,
  };
  const runtime: PlannerRuntimePort = {
    state: "ready",
    connect(ctx, listener) {
      const rev = createProjectionRevision({
        generation: 1,
        path: "2026-12-01.md",
        sourceFingerprint: "missing",
        settingsVersion: 1,
        logicalDate: ctx.logicalDate,
        minuteBucket: 1,
        timeZone: "UTC",
        grammarVersion: "v1",
      });
      listener(missingSnapshot(rev));
      return {
        setContext() {},
        setVisible() {},
        refresh() {},
        disconnect() {},
      };
    },
  };

  const surface = mountPlannerSurface(
    root as unknown as HTMLElement,
    runtime,
    {
      logicalDate: rawDate,
      bounds: nightBounds,
      hostContext: "main",
    },
    {
      locale: "en",
      v2: { getSnapshot: () => v2Snap },
    },
  );

  assert.equal(root.findAll((n) => n.tagName === "svg").length, 1);
  const pomoEndDot = root.findAll((n) => n.className.includes("spiral-day-v2__pomo-end-dot"))[0];
  assert.ok(pomoEndDot, "Expected active Pomodoro end dot");
  const dotTooltip = pomoEndDot.findAll((n) => n.tagName === "title")[0]?.textContent ?? "";
  assert.match(dotTooltip, /Overlaps fixed event: Architecture sync/);
  assert.doesNotMatch(dotTooltip, /[\u4e00-\u9fff]/, "EN Pomodoro overlap tooltip must not leak Chinese text");

  surface.destroy();
});

test("Wave 3 incremental v2 patching skips full SVG rebuild on unchanged notifies and patches active Pomodoro 1s ticks in place", () => {
  const doc = new MiniDocument();
  const root = doc.createElement("div");
  const date: LogicalDate = { year: 2026, month: 12, day: 1 };
  const bounds = validatePlannerTimeBounds({ startMinutes: 6 * 60, endMinutes: 23 * 60 });
  const nowMs = new Date(2026, 11, 1, 14, 0, 0).getTime();
  const journal = parseJournalDocument(
    "2026-12-01.md",
    [
      "# 2026-12-01",
      "- TODO 14:10-14:40 Architecture sync ^blk-sync",
      "- TODO Deep work 45m ^blk-deep",
    ].join("\n"),
  );
  const activePomo = startPomodoro(createIdlePomodoroState(), {
    preset: 25,
    startedAtEpochMs: nowMs,
    startMinutesOfDay: 14 * 60,
  });

  let currentNowMs = nowMs + 60_000; // 24:00 remaining
  let triggerV2: (() => void) | undefined;
  const runtime: PlannerRuntimePort = {
    state: "ready",
    connect(ctx, listener) {
      const rev = createProjectionRevision({
        generation: 1,
        path: "2026-12-01.md",
        sourceFingerprint: "missing",
        settingsVersion: 1,
        logicalDate: ctx.logicalDate,
        minuteBucket: 1,
        timeZone: "UTC",
        grammarVersion: "v1",
      });
      listener(missingSnapshot(rev));
      return {
        setContext() {},
        setVisible() {},
        refresh() {},
        disconnect() {},
      };
    },
  };

  const surface = mountPlannerSurface(
    root as unknown as HTMLElement,
    runtime,
    { logicalDate: date, bounds, hostContext: "main" },
    {
      locale: "en",
      v2: {
        getSnapshot: (): PlannerV2Snapshot => ({
          journal,
          innerTracks: [],
          pomodoroState: activePomo,
          nowEpochMs: currentNowMs,
          defaultDurationMinutes: 25,
          defaultCustomPomodoroMinutes: 25,
          journalModeEnabled: true,
        }),
        subscribe: (listener) => {
          triggerV2 = listener;
          return () => {
            triggerV2 = undefined;
          };
        },
      },
    },
  );

  const initialSvg = root.findAll((n) => n.tagName === "svg")[0];
  assert.ok(initialSvg, "Expected initial SVG");
  const countdownEl = root.findAll((n) => n.className.includes("spiral-day-v2__pomo-countdown"))[0];
  assert.ok(countdownEl, "Expected Pomodoro countdown element");
  assert.match(countdownEl.textContent, /24:00/);

  // 1. Unchanged notify must NOT rebuild the SVG
  triggerV2?.();
  assert.equal(root.findAll((n) => n.tagName === "svg")[0], initialSvg);
  assert.match(countdownEl.textContent, /24:00/);

  // 2. 1-second Pomodoro tick patches countdown in place without tearing down SVG
  currentNowMs = nowMs + 61_000;
  triggerV2?.();
  assert.equal(root.findAll((n) => n.tagName === "svg")[0], initialSvg, "SVG instance must stay intact across 1s tick");
  assert.match(countdownEl.textContent, /23:59/);

  surface.destroy();
});

test("Wave 4: Pomodoro pause/resume freezes countdown and excludes paused duration on settle", () => {
  const t0 = new Date(2026, 11, 1, 14, 0, 0).getTime();
  const active = startPomodoro(createIdlePomodoroState(), {
    preset: 25,
    startedAtEpochMs: t0,
    startMinutesOfDay: 14 * 60,
  });

  // Pause after 5 minutes (20:00 remaining)
  const paused = pausePomodoro(active, t0 + 5 * 60_000);
  assert.equal(paused.paused, true);
  // 10 minutes pass while paused -> remaining must STILL be 20:00!
  const duringPause = projectPomodoro(paused, t0 + 15 * 60_000);
  assert.equal(duringPause.paused, true);
  assert.equal(duringPause.countdownLabel, "20:00");
  assert.equal(duringPause.elapsedMinutes, 5);

  // Resume at t0 + 15m, then work 7 more minutes (total active = 12m) and settle
  const resumed = resumePomodoro(paused, t0 + 15 * 60_000);
  assert.equal(resumed.paused, false);
  const settled = settlePomodoro(resumed, t0 + 22 * 60_000);
  assert.equal(settled.elapsedMinutes, 12);
  assert.equal((settled.endMinutes ?? 0) - (settled.startMinutes ?? 0), 12);
});

test("Wave 4: V2 planner uses single-source collaborationSummary, suppresses legacy v1 schedule disclosure, and exposes Pause/Resume button", () => {
  const doc = new MiniDocument();
  const root = doc.createElement("div");
  const date: LogicalDate = { year: 2026, month: 12, day: 1 };
  const bounds = { startMinutes: 8 * 60, endMinutes: 23 * 60 };
  const t0 = new Date(2026, 11, 1, 14, 0, 0).getTime();

  const journal = parseJournalDocument(
    "2026-12-01.md",
    [
      "# 2026-12-01",
      "- DOING Focus work 25m ^blk-focus",
    ].join("\n"),
  );
  let pomo = startPomodoro(createIdlePomodoroState(), {
    preset: 25,
    startedAtEpochMs: t0,
    startMinutesOfDay: 14 * 60,
  });
  let pauseToggled = 0;

  const runtime: PlannerRuntimePort = {
    state: "ready",
    connect(ctx, listener) {
      const rev = createProjectionRevision({
        generation: 1,
        path: "2026-12-01.md",
        sourceFingerprint: "missing",
        settingsVersion: 1,
        logicalDate: ctx.logicalDate,
        minuteBucket: 1,
        timeZone: "UTC",
        grammarVersion: "v1",
      });
      listener(missingSnapshot(rev));
      return { setContext() {}, setVisible() {}, refresh() {}, disconnect() {} };
    },
  };

  const surface = mountPlannerSurface(
    root as unknown as HTMLElement,
    runtime,
    { logicalDate: date, bounds, hostContext: "main" },
    {
      locale: "en",
      v2: {
        getSnapshot: (): PlannerV2Snapshot => ({
          journal,
          innerTracks: [],
          collaborationSummary: {
            dedupActiveMinutes: 137,
            totalTokens: 2_450_000,
            maxConcurrency: 2,
            agents: [],
          },
          pomodoroState: pomo,
          nowEpochMs: t0 + 60_000,
          defaultDurationMinutes: 25,
          defaultCustomPomodoroMinutes: 25,
          journalModeEnabled: true,
        }),
        onTogglePausePomodoro: () => {
          pauseToggled += 1;
          pomo = pausePomodoro(pomo, t0 + 60_000);
        },
      },
    },
  );

  // Single-source collaboration summary values appear in the compact strip
  const allText = root.findAll(() => true).map((n) => n.textContent).join(" ");
  assert.match(allText, /2h17m/);
  assert.match(allText, /2\.5M|2\.45M/);
  // Legacy v1 schedule disclosure must NOT render in v2 journal mode
  assert.equal(root.findAll((n) => n.className.includes("spiral-day-planner__schedule")).length, 0);
  // Pause button is wired
  const pauseBtn = root.findAll((n) => n.dataset.pomoAction === "pause")[0];
  assert.ok(pauseBtn, "Expected Pause Pomodoro button when active");
  pauseBtn.dispatch("click");
  assert.equal(pauseToggled, 1);

  surface.destroy();
});

test("Wave 5C (5A P1-4 & P2-4): minute rollover advances center clock & needle, late-night 00:30 overlap stays consistent, and paused reservedArc stays remainingMinutes", () => {
  // 1. 5A P2-4: Pausing a 25m Pomodoro for 10m after 5m work keeps reservedArc at exact 20m ([605..625]), NOT 30m
  const tStart = new Date(2026, 11, 1, 10, 0, 0).getTime();
  const active = startPomodoro(createIdlePomodoroState(), {
    preset: 25,
    startedAtEpochMs: tStart,
    startMinutesOfDay: 10 * 60,
  });
  const paused = pausePomodoro(active, tStart + 5 * 60_000);
  const pausedProj = projectPomodoro(paused, tStart + 15 * 60_000, [], { startMinutes: 8 * 60, endMinutes: 23 * 60 });
  assert.equal(pausedProj.elapsedArc?.startMinutes, 600);
  assert.equal(pausedProj.elapsedArc?.endMinutes, 605);
  assert.equal(pausedProj.reservedArc?.startMinutes, 605);
  assert.equal(pausedProj.reservedArc?.endMinutes, 625, "Paused reservedArc must match remaining 20m, not stretch to 30m");

  // 2. 5A P1-4: Active Pomodoro + Idle v2 Journal Mode advance center clock & needle on minute rollover
  const doc = new MiniDocument();
  const root = doc.createElement("div");
  const date: LogicalDate = { year: 2026, month: 12, day: 1 };
  const bounds = { startMinutes: 8 * 60, endMinutes: 23 * 60 };
  const journal = parseJournalDocument("2026-12-01.md", "# 2026-12-01\n- DOING Focus work 25m ^blk-f\n");

  let nowMs = tStart;
  let pomoState = active;
  let notifyV2: (() => void) | undefined;
  const runtime: PlannerRuntimePort = {
    state: "ready",
    connect(ctx, listener) {
      const rev = createProjectionRevision({
        generation: 1,
        path: "2026-12-01.md",
        sourceFingerprint: "missing",
        settingsVersion: 1,
        logicalDate: ctx.logicalDate,
        minuteBucket: 1,
        timeZone: "UTC",
        grammarVersion: "v1",
      });
      listener(missingSnapshot(rev));
      return { setContext() {}, setVisible() {}, refresh() {}, disconnect() {} };
    },
  };

  const surface = mountPlannerSurface(
    root as unknown as HTMLElement,
    runtime,
    { logicalDate: date, bounds, hostContext: "main" },
    {
      locale: "en",
      v2: {
        getSnapshot: (): PlannerV2Snapshot => ({
          journal,
          innerTracks: [],
          pomodoroState: pomoState,
          nowEpochMs: nowMs,
          defaultDurationMinutes: 25,
          defaultCustomPomodoroMinutes: 25,
          journalModeEnabled: true,
        }),
        subscribe: (fn) => {
          notifyV2 = fn;
          return () => {
            notifyV2 = undefined;
          };
        },
      },
    },
  );

  const clockText = () => root.findAll((n) => n.className.includes("spiral-day-planner__center-time"))[0]?.textContent;
  assert.equal(clockText(), "10:00");
  // Same-minute +1s tick stays zero-teardown
  const svgAt1000 = root.findAll((n) => n.tagName === "svg")[0];
  nowMs = tStart + 1_000;
  notifyV2?.();
  assert.equal(root.findAll((n) => n.tagName === "svg")[0], svgAt1000);
  // Minute rollover +10m refreshes center clock to 10:10
  nowMs = tStart + 10 * 60_000;
  notifyV2?.();
  assert.equal(clockText(), "10:10");

  // Idle pure-v2 Journal Mode also advances across minute rollover (10:10 -> 10:20)
  pomoState = createIdlePomodoroState();
  notifyV2?.();
  nowMs = tStart + 20 * 60_000;
  notifyV2?.();
  assert.equal(clockText(), "10:20");
  surface.destroy();

  // 3. 5A P2-4: Late-night 00:30 Pomodoro under night-owl keeps overlap badge across initial render AND 1s tick
  const nightDoc = new MiniDocument();
  const nightRoot = nightDoc.createElement("div");
  const nightJournal = parseJournalDocument("2026-12-01.md", "# 2026-12-01\n- 00:40-01:00 Late deploy\n");
  const nightT0 = new Date(2026, 11, 2, 0, 30, 0).getTime();
  let nightNow = nightT0;
  const nightPomo = startPomodoro(createIdlePomodoroState(), {
    preset: 25,
    startedAtEpochMs: nightT0,
    startMinutesOfDay: 30,
  });
  let notifyNight: (() => void) | undefined;
  const nightSurface = mountPlannerSurface(
    nightRoot as unknown as HTMLElement,
    runtime,
    { logicalDate: date, bounds: { startMinutes: 10 * 60, endMinutes: 26 * 60 }, hostContext: "main" },
    {
      locale: "en",
      v2: {
        getSnapshot: (): PlannerV2Snapshot => ({
          journal: nightJournal,
          innerTracks: [],
          pomodoroState: nightPomo,
          nowEpochMs: nightNow,
          defaultDurationMinutes: 25,
          defaultCustomPomodoroMinutes: 25,
          journalModeEnabled: true,
          schedulePreset: "night-owl",
          dayCutoffHour: 5,
        }),
        subscribe: (fn) => {
          notifyNight = fn;
          return () => {
            notifyNight = undefined;
          };
        },
      },
    },
  );
  assert.ok(
    nightRoot.findAll((n) => n.className.includes("spiral-day-v2__pomo-overlap-badge")).length >= 1,
    "Expected late-night 00:30 overlap warning on initial render",
  );
  nightNow = nightT0 + 1_000;
  notifyNight?.();
  const allNightText = nightRoot.findAll(() => true).map((n) => n.textContent).join(" ");
  assert.match(allNightText, /Late deploy/, "Expected late-night overlap warning to survive 1s tick");
  nightSurface.destroy();
});
