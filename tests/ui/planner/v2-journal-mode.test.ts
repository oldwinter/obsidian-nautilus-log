import assert from "node:assert/strict";
import test from "node:test";
import type { LogicalDate } from "../../../src/core/day.ts";
import { createIdlePomodoroState } from "../../../src/core/pomo-rail.ts";
import {
  createProjectionRevision,
  missingSnapshot,
} from "../../../src/runtime/snapshots.ts";
import {
  mountPlannerSurface,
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
  addEventListener(): void {}
  removeEventListener(): void {}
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
  addEventListener(): void {}
  removeEventListener(): void {}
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
      "- DELEGATED @claude Review PR 25m ^blk-del",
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
  const itemGroups = root.findAll((n) => n.className.includes("spiral-day-planner__item"));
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
