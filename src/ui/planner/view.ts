import { calculateCapacity } from "../../core/capacity";
import { projectDay, type LogicalDate } from "../../core/day";
import type { ParserDiagnosticCode } from "../../core/diagnostics";
import type { PlanItem } from "../../core/model";
import { projectPomodoro } from "../../core/pomo-rail";
import { schedulePlan } from "../../core/scheduler";
import {
  mapToExtendedDayMinute,
  packInnerAgentTracks,
  resolveDayCutoffConfig,
  resolveEffectiveLogicalDate,
  scheduleV2Day,
  summarizeAgentCollaboration,
} from "../../core/spiral-v2";
import { V2_STATUS_META } from "../../core/task-state";
import type {
  AgentProviderId,
  CollaborationDaySummary,
  InnerTrackSpan,
  JournalDocument,
  JournalFixedEvent,
  JournalTaskNode,
  PackedInnerTrackSpan,
  PomodoroBoundTask,
  PomodoroPreset,
  PomodoroReservationState,
  SchedulePresetId,
  V2TaskStatus,
} from "../../core/v2-types";
import { createMessages } from "../../i18n/resolver";
import type {
  Messages,
  PlannerLimitKind,
} from "../../i18n/types";
import type {
  RuntimeConnection,
  RuntimePlanItemSource,
  RuntimePlanProjection,
  RuntimeSnapshotListener,
  RuntimeViewContext,
} from "../../runtime/projection-runtime";
import { isRevisionNewer, type RuntimeSnapshot } from "../../runtime/snapshots";
import type { PlanRegionDiagnosticCode } from "../../workspace/plan-region";
import { formatClockMinute, plannerOverflow } from "./diagnostics";
import {
  spiralBandPath,
  spiralNeedlePath,
  spiralViewBox,
  type PlannerTimeBounds,
  type SpiralGeometry,
} from "./geometry";
import {
  bindPlannerProgressTarget,
  createPlannerControls,
  type PlannerCollapseStore,
  type PlannerCompletedVisibilityStore,
  type PlannerControlsController,
  type PlannerProgressIntent,
  type PlannerProgressTarget,
} from "./controls";
import {
  openTaskContextMenu,
  renderV2DayLists,
  type TaskContextMenuAction,
} from "./day-lists";
import {
  bindPlannerDisclosure,
  createPlannerDisclosures,
  initialPlannerDisclosureState,
  type PlannerDisclosuresController,
} from "./disclosures";
import {
  bindPlannerTooltip,
  createPlannerFocusManager,
  createPlannerLiveAnnouncer,
  plannerFocusKeyAfterLayoutTransition,
  type PlannerFocusManager,
  type PlannerLiveAnnouncer,
} from "./focus";
import {
  renderInnerAiTracksLayer,
  renderInnerTrackLegend,
  renderPomodoroRailLayer,
} from "./inner-tracks";
import {
  PLANNER_PLAYBACK_DURATION_MILLISECONDS,
  createPlannerPlayback,
  type PlannerPlaybackController,
  type PlannerPlaybackFrame,
} from "./playback";
import {
  renderV2HeaderStack,
  type RenderedV2HeaderStack,
} from "./pomo-bar";
import {
  observePlannerContainer,
  plannerContainerWidth,
  plannerLayoutForWidth,
  type PlannerHostContext,
  type PlannerResponsiveLayout,
  type PlannerResizeSubscription,
} from "./responsive-layout";
import {
  buildPlannerSpiralModel,
  plannerRailLabelMaxWidth,
  type PlannerSpiralModel,
  type PlannerTimelineItem,
} from "./spiral";
import {
  formatPlannerSummary,
  type PlannerSummaryCopyOutcome,
} from "./summary";
import { renderEmptyPlanGuidance, renderPlanMissingGuidance } from "../onboarding/first-run";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const RUNTIME_PROBE_MILLISECONDS = 5_000;

export interface PlannerRuntimePort {
  readonly state: "unloaded" | "starting" | "ready" | "stopping";
  connect(
    context: RuntimeViewContext,
    listener: RuntimeSnapshotListener,
    visible?: boolean,
  ): RuntimeConnection;
}

export interface PlannerViewContext {
  readonly logicalDate: LogicalDate;
  readonly bounds: PlannerTimeBounds;
  readonly hostContext: PlannerHostContext;
}

export type PlannerIconName = "collapse" | "copy" | "debug" | "expand" | "hide-completed" | "open-note" | "show-completed" | "play" | "refresh";
export type PlannerIconRenderer = (element: HTMLElement, icon: PlannerIconName) => void;

export interface PlannerV2Snapshot {
  readonly journal: JournalDocument;
  readonly innerTracks: readonly InnerTrackSpan[];
  readonly collaborationSummary?: CollaborationDaySummary;
  readonly pomodoroState: PomodoroReservationState;
  readonly nowEpochMs: number;
  readonly defaultDurationMinutes: number;
  readonly defaultCustomPomodoroMinutes: number;
  readonly historicalBiasMinutes?: number;
  readonly journalModeEnabled?: boolean;
  readonly schedulePreset?: SchedulePresetId;
  readonly dayCutoffHour?: number;
}

export interface PlannerV2SurfaceOptions {
  readonly getSnapshot: (logicalDate?: LogicalDate) => PlannerV2Snapshot | undefined;
  readonly subscribe?: (listener: () => void) => () => void;
  readonly onStartPomodoro?: (
    preset: PomodoroPreset,
    customMinutes?: number,
    boundTask?: PomodoroBoundTask,
  ) => void | Promise<void>;
  readonly onTogglePausePomodoro?: () => void | Promise<void>;
  readonly onStopPomodoro?: () => void | Promise<void>;
  readonly onJumpToLine?: (path: string, lineNumber: number) => void | Promise<void>;
  readonly onCycleStatus?: (task: JournalTaskNode, nextStatus: V2TaskStatus) => void | Promise<void>;
  readonly onTaskAction?: (action: TaskContextMenuAction) => void | Promise<void>;
  readonly onSelectSession?: (span: PackedInnerTrackSpan) => void;
}

export interface PlannerSurfaceOptions {
  readonly collapseStore?: PlannerCollapseStore;
  readonly completedVisibilityStore?: PlannerCompletedVisibilityStore;
  readonly debugControl?: boolean;
  readonly instanceId?: string;
  readonly locale?: string;
  readonly messages?: Messages;
  readonly onCopySummary?: (summary: string) => PlannerSummaryCopyOutcome | Promise<PlannerSummaryCopyOutcome>;
  readonly onNavigateDate?: (target: -1 | 1 | "today", current: LogicalDate) => void | Promise<void>;
  readonly onInsertPrimaryPlan?: () => void | Promise<void>;
  readonly onOpenPrimary?: (path: string) => void | Promise<void>;
  readonly onProgressIntent?: (intent: PlannerProgressIntent) => void | Promise<void>;
  readonly renderIcon?: PlannerIconRenderer;
  readonly reducedMotion?: boolean;
  readonly v2?: PlannerV2SurfaceOptions;
}

export interface PlannerSurface {
  setContext(context: PlannerViewContext): void;
  setLocale(locale: string): void;
  setReducedMotion(reducedMotion: boolean): void;
  measure(): void;
  probeRuntimeNow(): void;
  destroy(): void;
}

export interface PlannerSurfaceStateModel {
  readonly state: RuntimeSnapshot<RuntimePlanProjection>["state"] | "runtime-unavailable";
  readonly authoritative: boolean;
  readonly heading: string;
  readonly message: string;
  readonly hierarchy: readonly string[];
  readonly mutationEnabled: false;
}

function copyDate(date: LogicalDate): LogicalDate {
  if (!Number.isInteger(date.year) || !Number.isInteger(date.month) || !Number.isInteger(date.day)) {
    throw new RangeError("Planner view requires a valid logical date");
  }
  return Object.freeze({ ...date });
}

function sameLogicalDate(left: LogicalDate, right: LogicalDate): boolean {
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

function snapshotAdmissionPhase(snapshot: RuntimeSnapshot<RuntimePlanProjection>): number {
  return snapshot.state === "loading" || snapshot.state === "stale" || snapshot.state === "hidden"
    ? 0
    : 1;
}

function snapshotFollows(
  candidate: RuntimeSnapshot<RuntimePlanProjection>,
  current: RuntimeSnapshot<RuntimePlanProjection>,
): boolean {
  if (!sameLogicalDate(candidate.revision.logicalDate, current.revision.logicalDate)) return true;
  if (isRevisionNewer(candidate.revision, current.revision)) return true;
  return candidate.revision.generation === current.revision.generation
    && snapshotAdmissionPhase(candidate) > snapshotAdmissionPhase(current);
}

export function validatePlannerViewContext(context: PlannerViewContext): PlannerViewContext {
  if (context.bounds.startMinutes < 0 || context.bounds.endMinutes > 28 * 60
    || context.bounds.endMinutes <= context.bounds.startMinutes
    || context.bounds.endMinutes - context.bounds.startMinutes > 24 * 60) {
    throw new RangeError("Planner view requires valid same-day chart bounds");
  }
  return Object.freeze({
    logicalDate: copyDate(context.logicalDate),
    bounds: Object.freeze({ ...context.bounds }),
    hostContext: context.hostContext,
  });
}

export function plannerSurfaceStateModel(
  snapshot: RuntimeSnapshot<RuntimePlanProjection> | undefined,
  layout: PlannerResponsiveLayout,
  messages: Messages = createMessages(),
): PlannerSurfaceStateModel {
  if (!snapshot) {
    return Object.freeze({
      state: "runtime-unavailable",
      authoritative: false,
      heading: messages.t("shared", "status.unavailable"),
      message: messages.t("planner", "status.unavailableDetail"),
      hierarchy: Object.freeze(["status"]),
      mutationEnabled: false,
    });
  }
  if (snapshot.state === "confirmed") {
    const hierarchy = ["capacity-controls-legend", "spiral"];
    if (layout.showCompactOverview) hierarchy.push("overview");
    if (layout.showCompactSchedule) hierarchy.push("schedule");
    hierarchy.push("overflow", "warnings");
    return Object.freeze({
      state: "confirmed",
      authoritative: true,
      heading: messages.t("planner", "surface.name"),
      message: "",
      hierarchy: Object.freeze(hierarchy),
      mutationEnabled: false,
    });
  }
  const limitKinds: readonly PlannerLimitKind[] = [
    "active-note-bytes",
    "list-depth",
    "plan-item-bytes",
    "plan-items",
    "plan-region-bytes",
  ];
  const overLimitMessage = snapshot.state === "over-limit"
    ? limitKinds.includes(snapshot.overLimit.kind as PlannerLimitKind)
      ? messages.t("planner", "status.overLimitDetail", {
        actual: snapshot.overLimit.actual,
        kind: snapshot.overLimit.kind as PlannerLimitKind,
        limit: snapshot.overLimit.limit,
      })
      : messages.t("planner", "status.overLimitUnknownDetail", {
        actual: snapshot.overLimit.actual,
        limit: snapshot.overLimit.limit,
      })
    : "";
  const copy = snapshot.state === "loading"
    ? [messages.t("shared", "status.loading"), messages.t("planner", "status.loadingDetail")]
    : snapshot.state === "missing"
      ? [messages.t("shared", "status.missing"), messages.t("planner", "status.missingDetail")]
      : snapshot.state === "over-limit"
        ? [messages.t("shared", "status.overLimit"), overLimitMessage]
        : snapshot.state === "stale"
          ? [messages.t("shared", "status.stale"), messages.t("planner", "status.staleDetail")]
          : snapshot.state === "hidden"
            ? [messages.t("shared", "status.hidden"), messages.t("planner", "status.hiddenDetail")]
            : [messages.t("shared", "status.error"), messages.t("planner", "status.errorDetail")];
  return Object.freeze({
    state: snapshot.state,
    authoritative: false,
    heading: copy[0]!,
    message: copy[1]!,
    hierarchy: Object.freeze(["status"]),
    mutationEnabled: false,
  });
}

function svgElement<K extends keyof SVGElementTagNameMap>(
  document: Document,
  name: K,
  className?: string,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NAMESPACE, name);
  if (className) element.setAttribute("class", className);
  return element;
}

function element<K extends keyof HTMLElementTagNameMap>(
  document: Document,
  name: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const created = document.createElement(name);
  if (className) created.className = className;
  return created;
}

function defaultIconRenderer(button: HTMLElement, icon: PlannerIconName): void {
  button.dataset.icon = icon;
  const fallback = {
    collapse: "-",
    copy: "=",
    debug: "#",
    expand: "+",
    "hide-completed": "o",
    "open-note": "↗",
    "show-completed": "x",
    play: ">",
    refresh: "↻",
  }[icon];
  const glyph = element(button.ownerDocument, "span", "spiral-day-planner__fallback-icon");
  glyph.textContent = fallback;
  glyph.setAttribute("aria-hidden", "true");
  button.append(glyph);
}

function appendMetric(
  parent: HTMLElement,
  messages: Messages,
  kind: string,
  minutes: number,
  percent: number | null,
  burning: boolean,
): void {
  const metric = element(parent.ownerDocument, "div", "spiral-day-planner__metric");
  metric.dataset.metric = kind;
  if (burning) metric.dataset.burning = "true";
  const value = element(parent.ownerDocument, "span", "spiral-day-planner__metric-value");
  value.textContent = messages.t("shared", "unit.duration", { minutes });
  const label = element(parent.ownerDocument, "span", "spiral-day-planner__metric-label");
  label.textContent = kind === "events"
    ? messages.t("planner", "metric.fixedTime")
    : kind === "available"
      ? messages.t("planner", "metric.availableTime")
      : kind === "planned"
        ? messages.t("planner", "metric.scheduledTime")
        : messages.t("planner", "metric.flexibleTime");
  metric.append(value, label);
  if (percent !== null) {
    const total = element(parent.ownerDocument, "span", "spiral-day-planner__metric-percent");
    total.textContent = `${percent}%`;
    metric.append(total);
  }
  parent.append(metric);
}

function appendMetrics(parent: HTMLElement, projection: RuntimePlanProjection, messages: Messages): void {
  parent.setAttribute("role", "status");
  parent.setAttribute(
    "aria-label",
    projection.capacity.metrics
      .map((metric) => `${metric.kind === "events"
        ? messages.t("planner", "metric.fixedTime")
        : metric.kind === "available"
          ? messages.t("planner", "metric.availableTime")
          : metric.kind === "planned"
            ? messages.t("planner", "metric.scheduledTime")
            : messages.t("planner", "metric.flexibleTime")} ${messages.t("shared", "unit.duration", { minutes: metric.minutes })}`)
      .join(", "),
  );
  for (const metric of projection.capacity.metrics) {
    appendMetric(parent, messages, metric.kind, metric.minutes, metric.percent, metric.burning);
  }
}

function appendLegend(parent: HTMLElement, messages: Messages): void {
  const entries = [
    ["urgent", messages.t("planner", "legend.urgent")],
    ["event", messages.t("planner", "legend.event")],
    ["task", messages.t("planner", "legend.task")],
  ] as const;
  parent.setAttribute("aria-label", entries.map(([, label]) => label).join(", "));
  for (const [tone, label] of entries) {
    const item = element(parent.ownerDocument, "span", "spiral-day-planner__legend-item");
    const swatch = element(parent.ownerDocument, "span", "spiral-day-planner__legend-swatch");
    swatch.dataset.tone = tone;
    swatch.setAttribute("aria-hidden", "true");
    item.append(swatch, label);
    parent.append(item);
  }
}

function appendDisclosureRows(
  details: HTMLDetailsElement,
  rows: readonly { readonly title: string; readonly meta: string; readonly tone?: string }[],
): void {
  const list = element(details.ownerDocument, "ul", "spiral-day-planner__disclosure-list");
  for (const row of rows) {
    const item = element(details.ownerDocument, "li", "spiral-day-planner__disclosure-row");
    if (row.tone) item.dataset.tone = row.tone;
    const title = element(details.ownerDocument, "span", "spiral-day-planner__row-title");
    title.textContent = row.title;
    const meta = element(details.ownerDocument, "span", "spiral-day-planner__row-meta");
    meta.textContent = row.meta;
    item.append(title, meta);
    list.append(item);
  }
  details.append(list);
}

function timelineKind(messages: Messages, item: PlannerTimelineItem): string {
  return item.kind === "event"
    ? messages.t("planner", "item.fixedEvent")
    : messages.t("planner", item.tone === "urgent" ? "item.urgentTask" : "item.task");
}

function timelineStates(messages: Messages, item: PlannerTimelineItem): string {
  const states = [];
  if (item.tone === "urgent") states.push(messages.t("shared", "state.urgent"));
  if (item.completed) states.push(messages.t("shared", "state.completed"));
  if (item.current) states.push(messages.t("shared", "state.current"));
  if (item.conflict) states.push(messages.t("shared", "state.conflict"));
  return states.join(", ");
}

function timelineAccessibleName(messages: Messages, item: PlannerTimelineItem): string {
  return messages.t("planner", "item.accessibleName", {
    kind: timelineKind(messages, item),
    title: item.title,
    start: formatClockMinute(item.startMinutes),
    end: formatClockMinute(item.endMinutes),
    duration: messages.t("shared", "unit.duration", { minutes: item.durationMinutes }),
    states: timelineStates(messages, item),
  });
}

function timelineTooltipText(messages: Messages, item: PlannerTimelineItem): string {
  return messages.t("planner", "tooltip.item", {
    kind: timelineKind(messages, item),
    title: item.title,
    start: formatClockMinute(item.startMinutes),
    end: formatClockMinute(item.endMinutes),
    duration: messages.t("shared", "unit.duration", { minutes: item.durationMinutes }),
  });
}

let plannerSurfaceSequence = 0;
const PLANNER_PATTERN_SEQUENCE = Symbol.for("spiral-day.planner.pattern-sequence");
const PLANNER_TOOLTIP_SEQUENCE = Symbol.for("spiral-day.planner.tooltip-sequence");
const PLANNER_PATTERN_RESERVATION = "data-spiral-day-pattern-id-reservation";
const PLANNER_TOOLTIP_RESERVATION = "data-spiral-day-tooltip-id-reservation";

interface PlannerPatternIdAllocation {
  readonly dots: string;
  readonly hatch: string;
  release(): void;
}

interface PlannerTooltipIdAllocation {
  readonly id: string;
  release(): void;
}

function storedDocumentSequence(document: Document, key: symbol): number {
  try {
    const stored = Reflect.get(document, key);
    return Number.isSafeInteger(stored) && (stored as number) >= 0 ? stored as number : 0;
  } catch {
    return 0;
  }
}

function persistDocumentSequence(document: Document, key: symbol, sequence: number): void {
  try {
    Reflect.set(document, key, sequence);
  } catch {
    // The sequence expando is an optimization; DOM collision checks remain authoritative.
  }
}

function nextDocumentSequence(sequence: number): number {
  return sequence >= Number.MAX_SAFE_INTEGER ? 1 : sequence + 1;
}

function plannerPatternIdUnavailable(document: Document, id: string): boolean {
  return document.getElementById(id) !== null
    || document.querySelector(`[${PLANNER_PATTERN_RESERVATION}="${id}"]`) !== null;
}

function generatedBlockerCount(
  document: Document,
  prefixes: readonly string[],
  reservationAttribute: string,
): number {
  const blocked = new Set<string>();
  for (const element of document.querySelectorAll<HTMLElement>(`[id], [${reservationAttribute}]`)) {
    for (const value of [element.id, element.getAttribute(reservationAttribute) ?? ""]) {
      if (prefixes.some((prefix) => value.startsWith(prefix))) blocked.add(value);
    }
  }
  return blocked.size;
}

function reservePlannerPatternIds(
  document: Document,
  dots: string,
  hatch: string,
): PlannerPatternIdAllocation {
  const owner = document.head ?? document.documentElement;
  if (!owner) throw new Error("Planner pattern IDs require an owning document element");
  const reservations = [dots, hatch].map((id) => {
    const reservation = document.createElement("meta");
    reservation.setAttribute(PLANNER_PATTERN_RESERVATION, id);
    return reservation;
  });
  try {
    owner.append(...reservations);
  } catch (error) {
    for (const reservation of reservations) reservation.remove();
    throw error;
  }
  return Object.freeze({
    dots,
    hatch,
    release: () => {
      for (const reservation of reservations) reservation.remove();
    },
  });
}

const PLANNER_TOOLTIP_RESERVATION_SET = Symbol.for("spiral-day.planner.tooltip-reservations");
const fallbackTooltipReservations = new WeakMap<Document, Set<string>>();

function tooltipReservationSet(document: Document): Set<string> {
  try {
    const existing = Reflect.get(document, PLANNER_TOOLTIP_RESERVATION_SET);
    if (existing instanceof Set) return existing as Set<string>;
    const fresh = new Set<string>();
    Reflect.set(document, PLANNER_TOOLTIP_RESERVATION_SET, fresh);
    return fresh;
  } catch {
    let set = fallbackTooltipReservations.get(document);
    if (!set) {
      set = new Set<string>();
      fallbackTooltipReservations.set(document, set);
    }
    return set;
  }
}

function allocatePlannerPatternIds(document: Document): PlannerPatternIdAllocation {
  let sequence = storedDocumentSequence(document, PLANNER_PATTERN_SEQUENCE);
  // O(1) fast path: check monotonic sequence with getElementById before scanning DOM
  const fastLimit = 32;
  for (let attempt = 0; attempt < fastLimit; attempt += 1) {
    sequence = nextDocumentSequence(sequence);
    const dots = `spiral-day-planner-dots-${sequence}`;
    const hatch = `spiral-day-planner-hatch-${sequence}`;
    if (plannerPatternIdUnavailable(document, dots)
      || plannerPatternIdUnavailable(document, hatch)) continue;
    const allocation = reservePlannerPatternIds(document, dots, hatch);
    persistDocumentSequence(document, PLANNER_PATTERN_SEQUENCE, sequence);
    return allocation;
  }
  const occupiedCount = generatedBlockerCount(document, [
    "spiral-day-planner-dots-",
    "spiral-day-planner-hatch-",
  ], PLANNER_PATTERN_RESERVATION);
  for (let attempt = 0; attempt <= occupiedCount; attempt += 1) {
    sequence = nextDocumentSequence(sequence);
    const dots = `spiral-day-planner-dots-${sequence}`;
    const hatch = `spiral-day-planner-hatch-${sequence}`;
    if (plannerPatternIdUnavailable(document, dots)
      || plannerPatternIdUnavailable(document, hatch)) continue;
    const allocation = reservePlannerPatternIds(document, dots, hatch);
    persistDocumentSequence(document, PLANNER_PATTERN_SEQUENCE, sequence);
    return allocation;
  }
  throw new Error("Planner pattern ID allocation exhausted its bounded scan");
}

function allocatePlannerTooltipId(document: Document): PlannerTooltipIdAllocation {
  let sequence = storedDocumentSequence(document, PLANNER_TOOLTIP_SEQUENCE);
  const reserved = tooltipReservationSet(document);
  // O(1) fast path using document.getElementById + shared per-document reservation Set
  // (avoids 195× full-DOM querySelectorAll scans and <meta> mutations per render while
  // staying reentrancy-safe across nested mounts and module reloads).
  const fastLimit = Math.max(64, reserved.size + 64);
  for (let attempt = 0; attempt <= fastLimit; attempt += 1) {
    sequence = nextDocumentSequence(sequence);
    const id = `spiral-day-planner-tooltip-${sequence}`;
    if (reserved.has(id) || document.getElementById(id) !== null) continue;
    reserved.add(id);
    try {
      persistDocumentSequence(document, PLANNER_TOOLTIP_SEQUENCE, sequence);
    } catch (error) {
      reserved.delete(id);
      throw error;
    }
    return Object.freeze({ id, release: () => { reserved.delete(id); } });
  }
  const occupiedCount = generatedBlockerCount(
    document,
    ["spiral-day-planner-tooltip-"],
    PLANNER_TOOLTIP_RESERVATION,
  );
  for (let attempt = 0; attempt <= occupiedCount; attempt += 1) {
    sequence = nextDocumentSequence(sequence);
    const id = `spiral-day-planner-tooltip-${sequence}`;
    if (reserved.has(id) || document.getElementById(id) !== null) continue;
    reserved.add(id);
    try {
      persistDocumentSequence(document, PLANNER_TOOLTIP_SEQUENCE, sequence);
    } catch (error) {
      reserved.delete(id);
      throw error;
    }
    return Object.freeze({ id, release: () => { reserved.delete(id); } });
  }
  throw new Error("Planner tooltip ID allocation exhausted its bounded scan");
}

interface RenderLookupMaps {
  readonly sourceItemByOrder: ReadonlyMap<number, PlanItem<RuntimePlanItemSource>>;
  readonly v2TaskByBlockId: ReadonlyMap<string, JournalTaskNode>;
  readonly v2TaskByPathLine: ReadonlyMap<string, JournalTaskNode>;
  readonly v2TaskByTitle: ReadonlyMap<string, JournalTaskNode>;
}

interface RenderedIncrementalState {
  readonly snapshot: RuntimeSnapshot<RuntimePlanProjection> | undefined;
  readonly layoutMode: PlannerResponsiveLayout["mode"];
  readonly layoutNarrow: boolean;
  readonly layoutSuppress: boolean;
  readonly containerWidth: number;
  readonly locale: string;
  readonly collapsed: boolean;
  readonly showCompleted: boolean;
  readonly debugEnabled: boolean;
  readonly playbackRunning: boolean;
  readonly playbackHeld: boolean;
  readonly playbackPaused: boolean;
  readonly playbackSpeed: number;
  readonly boundsStart: number;
  readonly boundsEnd: number;
  readonly v2Journal: JournalDocument | undefined;
  readonly v2InnerTracks: readonly InnerTrackSpan[] | undefined;
  readonly v2CollabDedupMinutes: number | undefined;
  readonly v2CollabTotalTokens: number | null | undefined;
  readonly v2JournalModeEnabled: boolean | undefined;
  readonly v2SchedulePreset: SchedulePresetId | undefined;
  readonly v2DayCutoffHour: number | undefined;
  readonly v2DefaultDurationMinutes: number | undefined;
  readonly v2DefaultCustomPomodoroMinutes: number | undefined;
  readonly v2HistoricalBiasMinutes: number | undefined;
  readonly v2PomoActive: boolean | undefined;
  readonly v2PomoPaused: boolean | undefined;
  readonly v2PomoPausedAccumulatedMs: number | undefined;
  readonly v2PomoStartMinutesOfDay: number | null | undefined;
  readonly v2PomoDurationMinutes: number | undefined;
  readonly v2PomoStartedAtEpochMs: number | null | undefined;
  readonly v2PomoBoundTaskTitle: string | undefined;
  readonly v2PomoCompletedArcs: PomodoroReservationState["completedArcs"] | undefined;
  readonly scheduleFingerprint: string;
  readonly projection: RuntimePlanProjection;
  readonly geometry: SpiralGeometry;
  readonly displayPomoState: PomodoroReservationState | undefined;
  readonly displayFixedEvents: readonly JournalFixedEvent[] | undefined;
  readonly v2HeaderStack: RenderedV2HeaderStack | undefined;
  readonly svg: SVGSVGElement;
  readonly itemTargets: readonly Readonly<{
    readonly el: SVGGElement;
    readonly startMinutes: number;
    readonly endMinutes: number;
    readonly kind: PlannerTimelineItem["kind"];
  }>[];
  readonly needleEl: SVGPathElement | undefined;
  readonly elapsedEl: SVGPathElement | undefined;
  readonly centerTimeEl: SVGTextElement | undefined;
  readonly playbackScrubberEl: HTMLInputElement | undefined;
  readonly playbackClockEl: HTMLSpanElement | undefined;
  readonly debugEl: HTMLPreElement | undefined;
  readonly headerMetricsEl: HTMLElement | undefined;
  readonly overviewMetricsEl: HTMLElement | undefined;
  readonly labelTargets: readonly Readonly<{
    readonly el: SVGGElement;
    readonly startMinutes: number;
    readonly endMinutes: number;
    readonly kind: PlannerTimelineItem["kind"];
  }>[];
  pomoLayer: SVGGElement | undefined;
  innerLayer: SVGGElement | undefined;
  innerLayerCleanup: (() => void) | undefined;
  nowEpochMs: number | undefined;
  playbackMinute: number | undefined;
}

function sameInnerTracks(
  left: readonly InnerTrackSpan[] | undefined,
  right: readonly InnerTrackSpan[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a !== b
      && (a.id !== b.id
        || a.startMinutes !== b.startMinutes
        || a.endMinutes !== b.endMinutes
        || a.status !== b.status
        || a.provider !== b.provider
        || a.tokens !== b.tokens
        || a.title !== b.title)
    ) {
      return false;
    }
  }
  return true;
}

function sameCompletedArcs(
  left: PomodoroReservationState["completedArcs"] | undefined,
  right: PomodoroReservationState["completedArcs"] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a !== b && (a.startMinutes !== b.startMinutes || a.endMinutes !== b.endMinutes)) {
      return false;
    }
  }
  return true;
}

function scheduleSlotsFingerprint(projection: RuntimePlanProjection): string {
  const slots = projection.schedule.plannedSlots;
  if (slots.length === 0) return "";
  let out = "";
  for (let i = 0; i < slots.length; i += 1) {
    const s = slots[i]!;
    out += `${s.task.sourceOrder}:${s.startMinutes}-${s.endMinutes};`;
  }
  return out;
}

class PlannerSurfaceController implements PlannerSurface {
  readonly #root: HTMLElement;
  readonly #content: HTMLElement;
  readonly #runtime: PlannerRuntimePort;
  readonly #renderIcon: PlannerIconRenderer;
  readonly #messages: Messages;
  readonly #onCopySummary: PlannerSurfaceOptions["onCopySummary"];
  readonly #onInsertPrimaryPlan: PlannerSurfaceOptions["onInsertPrimaryPlan"];
  readonly #onOpenPrimary: PlannerSurfaceOptions["onOpenPrimary"];
  readonly #onNavigateDate: PlannerSurfaceOptions["onNavigateDate"];
  readonly #onProgressIntent: ((intent: PlannerProgressIntent) => void | Promise<void>) | undefined;
  readonly #v2: PlannerV2SurfaceOptions | undefined;
  readonly #controls: PlannerControlsController;
  readonly #disclosures: PlannerDisclosuresController;
  readonly #focus: PlannerFocusManager;
  readonly #live: PlannerLiveAnnouncer;
  readonly #playback: PlannerPlaybackController;
  readonly #patternIds: PlannerPatternIdAllocation;
  #context: PlannerViewContext;
  #connection: RuntimeConnection | undefined;
  #connectionToken: object | undefined;
  readonly #retiredRuntimeConnections: RuntimeConnection[] = [];
  #lastAdmittedSnapshot: RuntimeSnapshot<RuntimePlanProjection> | undefined;
  #snapshot: RuntimeSnapshot<RuntimePlanProjection> | undefined;
  #snapshotTransaction: {
    readonly logicalDate: LogicalDate;
    snapshot?: RuntimeSnapshot<RuntimePlanProjection>;
  } | undefined;
  #layout: PlannerResponsiveLayout;
  #resize: PlannerResizeSubscription | undefined;
  #visibilityObserver: MutationObserver | undefined;
  #topologyObserver: MutationObserver | undefined;
  #visibilityAncestors: readonly HTMLElement[] = [];
  #documentVisibilityListener: (() => void) | undefined;
  #probeTimer: number | undefined;
  #localeUnsubscribe: (() => void) | undefined;
  #v2Unsubscribe: (() => void) | undefined;
  #motionPreference: MediaQueryList | undefined;
  #motionPreferenceListener: ((event: MediaQueryListEvent) => void) | undefined;
  #playbackFrame: PlannerPlaybackFrame | null = null;
  #playbackHeldFrame: PlannerPlaybackFrame | null = null;
  readonly #renderCleanups: Array<() => void> = [];
  #destroyCleanupActions: Array<() => void> | undefined;
  #measureCanvas: HTMLCanvasElement | null = null;
  #measureCtx: CanvasRenderingContext2D | null = null;
  #measureFont: string | null = null;
  readonly #labelWidthCache = new Map<string, number>();
  #lastRendered: RenderedIncrementalState | undefined;
  /** Highlight hook of the currently mounted inner AI-track layer (replaced each playback frame). */
  #liveInnerHighlight: ((provider: AgentProviderId | null) => void) | undefined;
  /** Legend hover selection, re-applied to every inner layer swapped in during 60fps playback. */
  #highlightedProvider: AgentProviderId | null = null;
  #topologyObservingDocument = false;
  #visible = true;
  #destroyed = false;

  constructor(
    root: HTMLElement,
    runtime: PlannerRuntimePort,
    context: PlannerViewContext,
    options: PlannerSurfaceOptions,
  ) {
    this.#root = root;
    this.#runtime = runtime;
    this.#context = validatePlannerViewContext(context);
    this.#renderIcon = options.renderIcon ?? defaultIconRenderer;
    this.#messages = options.messages ?? (options.locale === undefined
      ? createMessages()
      : createMessages({ locale: options.locale }));
    this.#onCopySummary = options.onCopySummary;
    this.#onInsertPrimaryPlan = options.onInsertPrimaryPlan;
    this.#onOpenPrimary = options.onOpenPrimary;
    this.#onNavigateDate = options.onNavigateDate;
    this.#onProgressIntent = options.onProgressIntent;
    this.#v2 = options.v2;
    const acquisitions: Array<() => void> = [];
    try {
      this.#patternIds = allocatePlannerPatternIds(root.ownerDocument);
      acquisitions.push(() => this.#patternIds.release());
      this.#layout = plannerLayoutForWidth(plannerContainerWidth(root), context.hostContext);
      acquisitions.push(() => {
        this.#root.replaceChildren();
        this.#root.classList.remove("spiral-day-planner");
        this.#root.hidden = false;
        this.#root.removeAttribute("aria-label");
        delete this.#root.dataset.layout;
        delete this.#root.dataset.narrow;
        delete this.#root.dataset.reducedMotion;
      });
      root.classList.add("spiral-day-planner");
      root.setAttribute("aria-label", this.#messages.t("planner", "surface.name"));
      this.#content = element(root.ownerDocument, "div", "spiral-day-planner__content");
      root.replaceChildren(this.#content);
      this.#focus = createPlannerFocusManager(root);
      this.#live = createPlannerLiveAnnouncer(root);
      acquisitions.push(() => this.#live.destroy());
      this.#disclosures = createPlannerDisclosures({
        ...initialPlannerDisclosureState(),
        schedule: this.#layout.scheduleInitiallyOpen,
      });
      this.#controls = createPlannerControls({
        instanceId: options.instanceId ?? `planner-${++plannerSurfaceSequence}`,
        ...(options.collapseStore ? { collapseStore: options.collapseStore } : {}),
        ...(options.completedVisibilityStore
          ? { completedVisibilityStore: options.completedVisibilityStore }
          : {}),
        debugControl: options.debugControl ?? false,
        onChange: () => this.#render(),
      });
      acquisitions.push(() => this.#controls.destroy());
      const view = root.ownerDocument.defaultView;
      this.#motionPreference = view?.matchMedia("(prefers-reduced-motion: reduce)");
      const reducedMotion = options.reducedMotion ?? this.#motionPreference?.matches ?? false;
      this.#root.dataset.reducedMotion = String(reducedMotion);
      this.#playback = createPlannerPlayback({
        reducedMotion,
        onStart: () => {
          this.#playbackHeldFrame = null;
          // Seed the first frame so the playback bar/scrubber is part of the one full render at
          // playback start; every later rAF tick then patches it in place at 60fps.
          if (this.#playbackFrame === null) {
            this.#playbackFrame = Object.freeze({
              elapsedMilliseconds: 0,
              minute: this.#context.bounds.startMinutes,
              progress: 0,
            });
          }
          this.#controls.startPlayback();
          this.#live.announce(this.#messages.t("planner", "announcement.playbackStarted"));
        },
        onFrame: (frame) => {
          this.#playbackFrame = frame;
          this.#onPlaybackFrame(frame);
        },
        onFinish: (reason) => {
          this.#playbackHeldFrame = reason === "completed" && this.#v2
            ? Object.freeze({
                elapsedMilliseconds: PLANNER_PLAYBACK_DURATION_MILLISECONDS,
                minute: this.#context.bounds.endMinutes,
                progress: 1,
              })
            : null;
          this.#playbackFrame = null;
          this.#controls.finishPlayback();
          if (reason === "completed") {
            this.#live.announce(this.#messages.t("planner", "announcement.playbackFinished"));
          }
        },
      });
      acquisitions.push(() => this.#playback.destroy());
      this.#motionPreferenceListener = (event) => this.setReducedMotion(event.matches);
      acquisitions.push(() => {
        if (this.#motionPreferenceListener) {
          this.#motionPreference?.removeEventListener("change", this.#motionPreferenceListener);
        }
      });
      this.#motionPreference?.addEventListener("change", this.#motionPreferenceListener);
      this.#localeUnsubscribe = this.#messages.subscribe(() => {
        this.#root.setAttribute("aria-label", this.#messages.t("planner", "surface.name"));
        this.#live.clear();
        this.#render();
      });
      acquisitions.push(() => this.#localeUnsubscribe?.());
      if (this.#v2?.subscribe) {
        this.#v2Unsubscribe = this.#v2.subscribe(() => this.#onV2Updated());
        acquisitions.push(() => this.#v2Unsubscribe?.());
      }
      this.#visible = this.#elementVisible();
      this.#playback.setVisible(this.#visible);
      acquisitions.push(() => {
        if (this.#documentVisibilityListener) {
          this.#root.ownerDocument.removeEventListener(
            "visibilitychange",
            this.#documentVisibilityListener,
          );
        }
        this.#visibilityObserver?.disconnect();
        this.#topologyObserver?.disconnect();
      });
      this.#observeVisibility();
      this.#resize = observePlannerContainer(root, context.hostContext, (layout) => {
        this.#applyLayout(layout);
        this.#render();
      });
      acquisitions.push(() => this.#resize?.disconnect());
      acquisitions.push(() => this.#clearRenderBindings());
      acquisitions.push(() => this.#clearProbe());
      acquisitions.push(() => {
        this.#connectionToken = undefined;
        const connections = [
          ...(this.#connection ? [this.#connection] : []),
          ...this.#retiredRuntimeConnections.splice(0),
        ];
        this.#connection = undefined;
        const errors: unknown[] = [];
        for (const connection of connections) {
          try {
            connection.disconnect();
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length > 0) {
          throw new AggregateError(errors, "Planner construction connection cleanup failed");
        }
      });
      this.probeRuntimeNow();
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      for (const cleanup of acquisitions.reverse()) {
        try {
          cleanup();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [error, ...cleanupErrors],
          "Planner surface construction and rollback failed",
        );
      }
      throw error;
    }
  }

  setContext(context: PlannerViewContext): void {
    if (this.#destroyed) return;
    const validated = validatePlannerViewContext(context);
    this.#retryRetiredRuntimeConnections();
    const previous = this.#context;
    const contextChanged = validated.logicalDate.year !== this.#context.logicalDate.year
      || validated.logicalDate.month !== this.#context.logicalDate.month
      || validated.logicalDate.day !== this.#context.logicalDate.day
      || validated.bounds.startMinutes !== this.#context.bounds.startMinutes
      || validated.bounds.endMinutes !== this.#context.bounds.endMinutes
      || validated.hostContext !== this.#context.hostContext;
    const runtimeContextChanged = validated.logicalDate.year !== previous.logicalDate.year
      || validated.logicalDate.month !== previous.logicalDate.month
      || validated.logicalDate.day !== previous.logicalDate.day;
    const connection = this.#connection;
    let nextSnapshot = this.#snapshot;
    if (runtimeContextChanged && connection) {
      const forward: {
        readonly logicalDate: LogicalDate;
        snapshot?: RuntimeSnapshot<RuntimePlanProjection>;
      } = { logicalDate: validated.logicalDate };
      this.#snapshotTransaction = forward;
      try {
        connection.setContext({ logicalDate: validated.logicalDate });
      } catch (error) {
        const rollback: {
          readonly logicalDate: LogicalDate;
          snapshot?: RuntimeSnapshot<RuntimePlanProjection>;
        } = { logicalDate: previous.logicalDate };
        this.#snapshotTransaction = rollback;
        try {
          connection.setContext({ logicalDate: previous.logicalDate });
        } catch (rollbackError) {
          this.#snapshotTransaction = undefined;
          const disconnectError = this.#retireRuntimeConnection(connection);
          this.#snapshot = undefined;
          this.#playback.cancel("cancelled");
          this.#render();
          this.#scheduleProbe();
          throw new AggregateError(
            disconnectError === undefined
              ? [error, rollbackError]
              : [error, rollbackError, disconnectError],
            "Planner runtime context transition and rollback both failed",
          );
        }
        this.#snapshotTransaction = undefined;
        if (rollback.snapshot) this.#publishSnapshot(rollback.snapshot);
        const disconnectError = this.#retireRuntimeConnection(connection);
        this.probeRuntimeNow();
        if (disconnectError !== undefined) {
          throw new AggregateError(
            [error, disconnectError],
            "Planner runtime context transition failed and connection retirement failed",
          );
        }
        throw error;
      }
      this.#snapshotTransaction = undefined;
      nextSnapshot = forward.snapshot;
    } else if (runtimeContextChanged) {
      nextSnapshot = undefined;
    }

    if (contextChanged) {
      this.#playbackHeldFrame = null;
      this.#playback.cancel("cancelled");
    }
    const wasReplica = previous.hostContext === "replica";
    const hostChanged = validated.hostContext !== previous.hostContext;
    this.#context = validated;
    this.#snapshot = nextSnapshot;
    if (nextSnapshot && nextSnapshot.state !== "confirmed") this.#playback.cancel("cancelled");
    if (hostChanged) {
      this.#resize?.disconnect();
      this.#applyLayout(plannerLayoutForWidth(plannerContainerWidth(this.#root), validated.hostContext));
      this.#resize = observePlannerContainer(this.#root, validated.hostContext, (layout) => {
        this.#applyLayout(layout);
        this.#render();
      });
    }
    if (wasReplica && validated.hostContext !== "replica") {
      this.#root.hidden = false;
      this.#publishVisibility();
    }
    this.#render();
  }

  setLocale(locale: string): void {
    if (!this.#destroyed) this.#messages.setLocale(locale);
  }

  setReducedMotion(reducedMotion: boolean): void {
    if (this.#destroyed) return;
    this.#root.dataset.reducedMotion = String(reducedMotion);
    this.#playback.setReducedMotion(reducedMotion);
  }

  measure(): void {
    this.#resize?.measure();
  }

  probeRuntimeNow(): void {
    if (this.#destroyed) return;
    this.#scheduleProbe();
    this.#retryRetiredRuntimeConnections();
    if (this.#retiredRuntimeConnections.length > 0) return;
    if (this.#runtime.state === "ready") {
      if (this.#connection) return;
      const token = {};
      this.#lastAdmittedSnapshot = undefined;
      this.#connectionToken = token;
      try {
        this.#connection = this.#runtime.connect(
          { logicalDate: this.#context.logicalDate },
          (snapshot) => {
            if (this.#destroyed || this.#connectionToken !== token) return;
            const admittedDate = this.#snapshotTransaction?.logicalDate ?? this.#context.logicalDate;
            if (!sameLogicalDate(snapshot.revision.logicalDate, admittedDate)) return;
            if (this.#lastAdmittedSnapshot
              && !snapshotFollows(snapshot, this.#lastAdmittedSnapshot)) return;
            this.#lastAdmittedSnapshot = snapshot;
            if (this.#snapshotTransaction) {
              this.#snapshotTransaction.snapshot = snapshot;
              return;
            }
            this.#publishSnapshot(snapshot);
          },
          this.#visible,
        );
      } catch {
        if (this.#connectionToken === token) this.#connectionToken = undefined;
        this.#connection = undefined;
        this.#lastAdmittedSnapshot = undefined;
        this.#snapshot = undefined;
        this.#render();
      }
    } else {
      const connection = this.#connection;
      if (connection) this.#retireRuntimeConnection(connection);
      this.#lastAdmittedSnapshot = undefined;
      this.#snapshot = undefined;
      this.#playback.cancel("cancelled");
      this.#render();
    }
  }

  destroy(): void {
    if (!this.#destroyed) {
      this.#destroyed = true;
      const connection = this.#connection;
      const retiredRuntimeConnections = this.#retiredRuntimeConnections.splice(0);
      const resize = this.#resize;
      const visibilityObserver = this.#visibilityObserver;
      const topologyObserver = this.#topologyObserver;
      const documentVisibilityListener = this.#documentVisibilityListener;
      const localeUnsubscribe = this.#localeUnsubscribe;
      const v2Unsubscribe = this.#v2Unsubscribe;
      const motionPreference = this.#motionPreference;
      const motionPreferenceListener = this.#motionPreferenceListener;
      const probeTimer = this.#probeTimer;
      const renderCleanups = this.#renderCleanups.splice(0);
      this.#connection = undefined;
      this.#connectionToken = undefined;
      this.#lastAdmittedSnapshot = undefined;
      this.#snapshot = undefined;
      this.#snapshotTransaction = undefined;
      this.#resize = undefined;
      this.#visibilityObserver = undefined;
      this.#topologyObserver = undefined;
      this.#visibilityAncestors = [];
      this.#documentVisibilityListener = undefined;
      this.#localeUnsubscribe = undefined;
      this.#v2Unsubscribe = undefined;
      this.#motionPreference = undefined;
      this.#motionPreferenceListener = undefined;
      this.#probeTimer = undefined;
      this.#measureCanvas = null;
      this.#measureCtx = null;
      this.#measureFont = null;
      this.#labelWidthCache.clear();
      this.#lastRendered = undefined;
      this.#liveInnerHighlight = undefined;
      this.#highlightedProvider = null;
      this.#destroyCleanupActions = [
        ...(connection ? [() => connection.disconnect()] : []),
        ...retiredRuntimeConnections.map((retired) => () => retired.disconnect()),
        ...(resize ? [() => resize.disconnect()] : []),
        ...(visibilityObserver ? [() => visibilityObserver.disconnect()] : []),
        ...(topologyObserver ? [() => topologyObserver.disconnect()] : []),
        ...(documentVisibilityListener
          ? [() => this.#root.ownerDocument.removeEventListener(
            "visibilitychange",
            documentVisibilityListener,
          )]
          : []),
        ...(localeUnsubscribe ? [localeUnsubscribe] : []),
        ...(v2Unsubscribe ? [v2Unsubscribe] : []),
        ...(motionPreference && motionPreferenceListener
          ? [() => motionPreference.removeEventListener("change", motionPreferenceListener)]
          : []),
        ...(probeTimer === undefined
          ? []
          : [() => this.#root.ownerDocument.defaultView?.clearInterval(probeTimer)]),
        () => this.#patternIds.release(),
        () => this.#playback.destroy(),
        () => this.#controls.destroy(),
        ...renderCleanups,
        () => this.#live.destroy(),
        () => this.#root.replaceChildren(),
        () => this.#root.classList.remove("spiral-day-planner"),
        () => { this.#root.hidden = false; },
        () => this.#root.removeAttribute("aria-label"),
        () => { delete this.#root.dataset.layout; },
        () => { delete this.#root.dataset.narrow; },
        () => { delete this.#root.dataset.reducedMotion; },
      ];
    }

    const actions = this.#destroyCleanupActions?.splice(0) ?? [];
    if (actions.length === 0) return;
    const failures: Array<{ readonly action: () => void; readonly error: unknown }> = [];
    for (const action of actions) {
      try {
        action();
      } catch (error) {
        failures.push({ action, error });
      }
    }
    this.#destroyCleanupActions?.push(...failures.map(({ action }) => action));
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map(({ error }) => error),
        "Planner surface teardown did not complete",
      );
    }
    this.#destroyCleanupActions = undefined;
  }

  #scheduleProbe(): void {
    if (this.#probeTimer !== undefined || this.#destroyed) return;
    const view = this.#root.ownerDocument.defaultView;
    if (!view) return;
    this.#probeTimer = view.setInterval(() => this.probeRuntimeNow(), RUNTIME_PROBE_MILLISECONDS);
  }

  #publishSnapshot(snapshot: RuntimeSnapshot<RuntimePlanProjection>): void {
    if (snapshot.state !== "confirmed") this.#playback.cancel("cancelled");
    this.#snapshot = snapshot;
    this.#render();
  }

  #retireRuntimeConnection(connection: RuntimeConnection): unknown {
    if (this.#connection === connection) {
      this.#connection = undefined;
      this.#connectionToken = undefined;
      this.#lastAdmittedSnapshot = undefined;
    }
    try {
      connection.disconnect();
      return undefined;
    } catch (error) {
      if (!this.#retiredRuntimeConnections.includes(connection)) {
        this.#retiredRuntimeConnections.push(connection);
      }
      return error;
    }
  }

  #retryRetiredRuntimeConnections(): void {
    const retired = this.#retiredRuntimeConnections.splice(0);
    for (const connection of retired) {
      try {
        connection.disconnect();
      } catch {
        if (!this.#retiredRuntimeConnections.includes(connection)) {
          this.#retiredRuntimeConnections.push(connection);
        }
      }
    }
  }

  #clearProbe(): void {
    if (this.#probeTimer === undefined) return;
    this.#root.ownerDocument.defaultView?.clearInterval(this.#probeTimer);
    this.#probeTimer = undefined;
  }

  #elementVisible(): boolean {
    const document = this.#root.ownerDocument;
    if (document.hidden || !this.#root.isConnected) return false;
    const isShown = (this.#root as HTMLElement & { readonly isShown?: () => boolean }).isShown;
    return isShown ? isShown.call(this.#root) : this.#root.getClientRects().length > 0;
  }

  #observeVisibility(): void {
    const publish = (): void => this.#publishVisibility();
    this.#documentVisibilityListener = publish;
    this.#root.ownerDocument.addEventListener("visibilitychange", publish);
    const ViewMutationObserver = this.#root.ownerDocument.defaultView?.MutationObserver;
    if (ViewMutationObserver) {
      this.#visibilityObserver = new ViewMutationObserver(publish);
      this.#topologyObserver = new ViewMutationObserver(() => {
        const ancestors = this.#currentVisibilityAncestors();
        const changed = ancestors.length !== this.#visibilityAncestors.length
          || ancestors.some((ancestor, index) => ancestor !== this.#visibilityAncestors[index])
          || this.#topologyObservingDocument !== !this.#root.isConnected;
        if (changed) this.#rebuildVisibilityObservation(ancestors);
        publish();
      });
      this.#rebuildVisibilityObservation(this.#currentVisibilityAncestors());
    }
  }

  #currentVisibilityAncestors(): readonly HTMLElement[] {
    const ancestors: HTMLElement[] = [];
    let ancestor: HTMLElement | null = this.#root;
    while (ancestor) {
      ancestors.push(ancestor);
      ancestor = ancestor.parentElement;
    }
    return ancestors;
  }

  #rebuildVisibilityObservation(ancestors: readonly HTMLElement[]): void {
    this.#visibilityObserver?.disconnect();
    this.#topologyObserver?.disconnect();
    this.#visibilityAncestors = ancestors;
    for (const ancestor of ancestors) {
      this.#visibilityObserver?.observe(ancestor, {
        attributes: true,
        attributeFilter: ["class", "hidden", "style"],
      });
    }
    if (this.#topologyObserver) {
      if (this.#root.isConnected) {
        // Observe only direct childList on each ancestor while connected (no document-wide subtree)
        this.#topologyObservingDocument = false;
        for (let i = 1; i < ancestors.length; i += 1) {
          this.#topologyObserver.observe(ancestors[i]!, { childList: true });
        }
      } else {
        // Detached: temporarily observe documentElement subtree to detect reparenting
        this.#topologyObservingDocument = true;
        this.#topologyObserver.observe(this.#root.ownerDocument.documentElement, {
          childList: true,
          subtree: true,
        });
      }
    }
  }

  #publishVisibility(): void {
    if (this.#destroyed) return;
    const visible = this.#elementVisible();
    if (visible === this.#visible) return;
    this.#visible = visible;
    this.#connection?.setVisible(visible);
    this.#playback.setVisible(visible);
    if (!visible) this.#clearRenderBindings();
    else this.#render();
    if (visible && !this.#connection) this.probeRuntimeNow();
  }

  #applyLayout(layout: PlannerResponsiveLayout): void {
    const resetDisclosureDefaults = this.#layout.mode !== layout.mode
      || this.#layout.hostContext !== layout.hostContext;
    this.#layout = layout;
    if (resetDisclosureDefaults) {
      this.#disclosures.setOpen("overview", false);
      this.#disclosures.setOpen("schedule", layout.scheduleInitiallyOpen);
    }
  }

  #matchesStructuralState(
    prev: RenderedIncrementalState,
    v2Snap: PlannerV2Snapshot | undefined,
    nextLayout: PlannerResponsiveLayout,
  ): boolean {
    const controls = this.#controls.state;
    const pomo = v2Snap?.pomodoroState;
    return (
      prev.snapshot === this.#snapshot
      && prev.layoutMode === nextLayout.mode
      && prev.layoutNarrow === nextLayout.narrow
      && prev.layoutSuppress === nextLayout.suppressSurface
      && prev.containerWidth === nextLayout.containerWidth
      && prev.locale === this.#messages.locale
      && prev.collapsed === controls.collapsed
      && prev.showCompleted === controls.showCompleted
      && prev.debugEnabled === controls.debugEnabled
      && prev.playbackRunning === controls.playbackRunning
      && prev.playbackHeld === (this.#playbackHeldFrame !== null)
      && prev.playbackPaused === this.#playback.paused
      && prev.playbackSpeed === this.#playback.speed
      && prev.boundsStart === this.#context.bounds.startMinutes
      && prev.boundsEnd === this.#context.bounds.endMinutes
      && prev.v2Journal === v2Snap?.journal
      && sameInnerTracks(prev.v2InnerTracks, v2Snap?.innerTracks)
      && prev.v2CollabDedupMinutes === v2Snap?.collaborationSummary?.dedupActiveMinutes
      && prev.v2CollabTotalTokens === v2Snap?.collaborationSummary?.totalTokens
      && prev.v2JournalModeEnabled === v2Snap?.journalModeEnabled
      && prev.v2SchedulePreset === v2Snap?.schedulePreset
      && prev.v2DayCutoffHour === v2Snap?.dayCutoffHour
      && prev.v2DefaultDurationMinutes === v2Snap?.defaultDurationMinutes
      && prev.v2DefaultCustomPomodoroMinutes === v2Snap?.defaultCustomPomodoroMinutes
      && prev.v2HistoricalBiasMinutes === v2Snap?.historicalBiasMinutes
      && prev.v2PomoActive === pomo?.active
      && prev.v2PomoPaused === pomo?.paused
      && prev.v2PomoPausedAccumulatedMs === pomo?.pausedAccumulatedMs
      && prev.v2PomoStartMinutesOfDay === pomo?.startMinutesOfDay
      && prev.v2PomoDurationMinutes === pomo?.plannedDurationMinutes
      && prev.v2PomoStartedAtEpochMs === pomo?.startedAtEpochMs
      && prev.v2PomoBoundTaskTitle === pomo?.boundTask?.title
      && sameCompletedArcs(prev.v2PomoCompletedArcs, pomo?.completedArcs)
      && (
        (prev.nowEpochMs === undefined && v2Snap?.nowEpochMs === undefined)
        || (
          prev.nowEpochMs !== undefined
          && v2Snap?.nowEpochMs !== undefined
          && Math.floor(prev.nowEpochMs / 60_000) === Math.floor(v2Snap.nowEpochMs / 60_000)
        )
      )
    );
  }

  #resolveDisplayPomodoroInputs(
    v2Snapshot: PlannerV2Snapshot,
    bounds: PlannerTimeBounds,
  ): Readonly<{
    readonly displayPomoState: PomodoroReservationState;
    readonly displayFixedEvents: readonly JournalFixedEvent[];
  }> {
    const preset = v2Snapshot.schedulePreset ?? "standard";
    const cutoffCfg = resolveDayCutoffConfig(preset, {
      startHour: Math.floor(bounds.startMinutes / 60),
      endHour: Math.ceil(bounds.endMinutes / 60),
      cutoffHour: v2Snapshot.dayCutoffHour ?? 4,
    });
    if (cutoffCfg.cutoffHour <= 0) {
      return Object.freeze({
        displayPomoState: v2Snapshot.pomodoroState,
        displayFixedEvents: v2Snapshot.journal.fixedEvents,
      });
    }
    const displayPomoState: PomodoroReservationState = Object.freeze({
      ...v2Snapshot.pomodoroState,
      startMinutesOfDay:
        v2Snapshot.pomodoroState.startMinutesOfDay !== null
          ? mapToExtendedDayMinute(v2Snapshot.pomodoroState.startMinutesOfDay, cutoffCfg)
          : null,
      completedArcs: Object.freeze(
        v2Snapshot.pomodoroState.completedArcs.map((arc) => {
          const mappedStart = mapToExtendedDayMinute(arc.startMinutes, cutoffCfg);
          const rawEnd = mapToExtendedDayMinute(arc.endMinutes, cutoffCfg);
          const mappedEnd = rawEnd <= mappedStart ? mappedStart + arc.durationMinutes : rawEnd;
          return Object.freeze({ ...arc, startMinutes: mappedStart, endMinutes: mappedEnd });
        }),
      ),
    });
    const displayFixedEvents: readonly JournalFixedEvent[] = Object.freeze(
      v2Snapshot.journal.fixedEvents.map((ev) => {
        const mappedStart = mapToExtendedDayMinute(ev.startMinutes, cutoffCfg);
        const rawEnd = mapToExtendedDayMinute(ev.endMinutes, cutoffCfg);
        const duration = Math.max(1, ev.endMinutes - ev.startMinutes);
        const mappedEnd = rawEnd <= mappedStart ? mappedStart + duration : rawEnd;
        return Object.freeze({ ...ev, startMinutes: mappedStart, endMinutes: mappedEnd });
      }),
    );
    return Object.freeze({ displayPomoState, displayFixedEvents });
  }

  #onV2Updated(): void {
    if (this.#destroyed || !this.#visible) return;
    const prev = this.#lastRendered;
    if (prev && this.#playbackFrame === null && this.#playbackHeldFrame === null) {
      const nextLayout = plannerLayoutForWidth(
        plannerContainerWidth(this.#root),
        this.#context.hostContext,
      );
      const v2Snap = this.#v2?.getSnapshot(this.#context.logicalDate);
      if (this.#matchesStructuralState(prev, v2Snap, nextLayout)) {
        if (!v2Snap?.pomodoroState.active || v2Snap.pomodoroState.paused || v2Snap.nowEpochMs === prev.nowEpochMs) {
          return;
        }
        // Fast incremental Pomodoro 1s tick patch: update only countdown text & Pomodoro SVG layer
        const pomoProjection = projectPomodoro(
          prev.displayPomoState ?? v2Snap.pomodoroState,
          v2Snap.nowEpochMs,
          prev.displayFixedEvents ?? v2Snap.journal.fixedEvents,
          prev.geometry.bounds,
        );
        prev.v2HeaderStack?.updatePomodoroCountdown?.(pomoProjection);
        if (prev.pomoLayer && prev.displayPomoState) {
          const nextPomoLayer = renderPomodoroRailLayer(this.#root.ownerDocument, prev.geometry, {
            projection: pomoProjection,
            completedArcs: prev.displayPomoState.completedArcs,
            formatOverlapNote: (titles) =>
              this.#messages.t("planner", "v2.pomoOverlapDetail", { titles }),
          });
          if (typeof prev.pomoLayer.replaceWith === "function") {
            prev.pomoLayer.replaceWith(nextPomoLayer);
          } else if (prev.pomoLayer.parentElement) {
            prev.pomoLayer.parentElement.insertBefore(nextPomoLayer, prev.pomoLayer);
            prev.pomoLayer.remove();
          }
          prev.pomoLayer = nextPomoLayer;
        }
        prev.nowEpochMs = v2Snap.nowEpochMs;
        return;
      }
    }
    this.#render();
  }

  #onPlaybackFrame(frame: PlannerPlaybackFrame): void {
    if (this.#destroyed || !this.#visible) return;
    const prev = this.#lastRendered;
    if (prev && prev.playbackRunning && !prev.collapsed) {
      const nextLayout = plannerLayoutForWidth(
        plannerContainerWidth(this.#root),
        this.#context.hostContext,
      );
      const v2Snap = this.#v2?.getSnapshot(this.#context.logicalDate);
      if (this.#matchesStructuralState(prev, v2Snap, nextLayout)) {
        const displayedProjection = this.#playbackProjection(prev.projection, frame.minute);
        // The compact v1 schedule disclosure is the only minute-dependent surface we cannot
        // patch in place, so it keeps the full-render fallback. V2 journal mode suppresses it.
        const suppressLegacySchedule = Boolean(
          this.#v2 && v2Snap && v2Snap.journalModeEnabled !== false,
        );
        if (scheduleSlotsFingerprint(displayedProjection) === prev.scheduleFingerprint
          && (!nextLayout.showCompactSchedule || suppressLegacySchedule)) {
          const minute = frame.minute;
          const geom = prev.geometry;
          if (prev.needleEl) {
            prev.needleEl.setAttribute("d", spiralNeedlePath(minute, geom));
          }
          if (prev.elapsedEl) {
            const elapsedPath = minute > geom.bounds.startMinutes
              ? spiralBandPath(geom.bounds.startMinutes, minute, geom)
              : "";
            prev.elapsedEl.setAttribute("d", elapsedPath);
          }
          if (prev.centerTimeEl) {
            prev.centerTimeEl.textContent = formatClockMinute(minute);
          }
          if (prev.playbackScrubberEl) {
            prev.playbackScrubberEl.value = String(Math.round(frame.progress * 1000));
          }
          if (prev.playbackClockEl) {
            prev.playbackClockEl.textContent = formatClockMinute(minute);
          }
          for (let i = 0; i < prev.itemTargets.length; i += 1) {
            const target = prev.itemTargets[i]!;
            const isPast = displayedProjection.day.relation === "past"
              || (displayedProjection.day.relation === "today" && target.endMinutes <= minute);
            const isCurrent = target.kind === "task" && target.startMinutes <= minute && minute < target.endMinutes;
            target.el.dataset.past = String(isPast);
            target.el.dataset.current = String(isCurrent);
          }
          for (let i = 0; i < prev.labelTargets.length; i += 1) {
            const label = prev.labelTargets[i]!;
            const isCurrent = label.kind === "task" && label.startMinutes <= minute && minute < label.endMinutes;
            if (isCurrent) label.el.setAttribute("aria-current", "true");
            else label.el.removeAttribute("aria-current");
          }
          if (prev.headerMetricsEl) {
            prev.headerMetricsEl.replaceChildren();
            appendMetrics(prev.headerMetricsEl, displayedProjection, this.#messages);
          }
          if (prev.overviewMetricsEl) {
            prev.overviewMetricsEl.replaceChildren();
            appendMetrics(prev.overviewMetricsEl, displayedProjection, this.#messages);
          }
          if (this.#v2 && v2Snap) {
            this.#patchV2PlaybackLayers(prev, v2Snap, minute);
          }
          if (prev.debugEl) {
            prev.debugEl.textContent = this.#messages.t("planner", "debug.geometry", {
              width: Math.round(geom.width),
              height: Math.round(geom.height),
              innerRadius: Math.round(geom.innerRadius),
              outerRadius: Math.round(geom.outerRadius),
              bandWidth: Math.round(geom.bandWidth),
              centerX: Math.round(geom.center.x),
              centerY: Math.round(geom.center.y),
              minute: Math.round(minute),
            });
          }
          prev.playbackMinute = minute;
          return;
        }
      }
    }
    this.#render();
  }

  /**
   * 60fps V2 playback fast path: swaps ONLY the Pomodoro rail and inner AI track `<g>` layers
   * (clipped at `playbackMinute`) instead of rebuilding the whole Planner DOM. The SVG, header,
   * scroll position, focus and listeners all stay intact.
   */
  #patchV2PlaybackLayers(
    prev: RenderedIncrementalState,
    v2Snap: PlannerV2Snapshot,
    minute: number,
  ): void {
    const geom = prev.geometry;
    const doc = this.#root.ownerDocument;
    if (prev.pomoLayer && prev.displayPomoState) {
      const pomoProjection = projectPomodoro(
        prev.displayPomoState,
        v2Snap.nowEpochMs,
        prev.displayFixedEvents ?? v2Snap.journal.fixedEvents,
        geom.bounds,
      );
      const nextPomoLayer = renderPomodoroRailLayer(doc, geom, {
        projection: pomoProjection,
        completedArcs: prev.displayPomoState.completedArcs,
        playbackMinute: minute,
        formatOverlapNote: (titles) =>
          this.#messages.t("planner", "v2.pomoOverlapDetail", { titles }),
      });
      if (typeof prev.pomoLayer.replaceWith === "function") {
        prev.pomoLayer.replaceWith(nextPomoLayer);
      } else if (prev.pomoLayer.parentElement) {
        prev.pomoLayer.parentElement.insertBefore(nextPomoLayer, prev.pomoLayer);
        prev.pomoLayer.remove();
      }
      prev.pomoLayer = nextPomoLayer;
    }

    prev.innerLayerCleanup?.();
    prev.innerLayerCleanup = undefined;
    const packedTracks = packInnerAgentTracks(v2Snap.innerTracks, geom.bounds);
    let nextInnerLayer: SVGGElement | undefined;
    if (packedTracks.length > 0) {
      const inner = renderInnerAiTracksLayer(doc, geom, {
        spans: packedTracks,
        playbackMinute: minute,
        locale: this.#messages.locale,
        onHoverSpan: (span) => prev.v2HeaderStack?.updateHoveredSpan(span),
        ...(this.#v2?.onJumpToLine
          ? { onJumpToLine: (path, line) => void this.#v2?.onJumpToLine?.(path, line) }
          : {}),
        ...(this.#v2?.onSelectSession ? { onSelectSession: this.#v2.onSelectSession } : {}),
      });
      nextInnerLayer = inner.group;
      prev.innerLayerCleanup = inner.cleanup;
      this.#liveInnerHighlight = inner.setHighlightedProvider;
      if (this.#highlightedProvider) {
        inner.setHighlightedProvider(this.#highlightedProvider);
      }
    } else {
      this.#liveInnerHighlight = undefined;
    }
    const previousInner = prev.innerLayer;
    if (nextInnerLayer) {
      if (previousInner && typeof previousInner.replaceWith === "function") {
        previousInner.replaceWith(nextInnerLayer);
      } else if (previousInner?.parentElement) {
        previousInner.parentElement.insertBefore(nextInnerLayer, previousInner);
        previousInner.remove();
      } else {
        prev.svg.append(nextInnerLayer);
      }
    } else if (previousInner) {
      previousInner.remove();
    }
    prev.innerLayer = nextInnerLayer;
  }

  #render(): void {
    if (this.#destroyed || !this.#visible) return;
    if (this.#context.hostContext !== "replica") this.#root.hidden = false;
    const renderedLayout = this.#root.dataset.layout === "compact"
      || this.#root.dataset.layout === "wide"
      ? this.#root.dataset.layout
      : undefined;
    const focusedKey = this.#focus.capture();
    const nextLayout = plannerLayoutForWidth(
      plannerContainerWidth(this.#root),
      this.#context.hostContext,
    );
    this.#applyLayout(nextLayout);
    const restoreKey = plannerFocusKeyAfterLayoutTransition(
      focusedKey,
      renderedLayout ?? nextLayout.mode,
      nextLayout.mode,
    );
    if (restoreKey?.startsWith("row-") && nextLayout.mode === "compact") {
      this.#disclosures.setOpen("schedule", true);
    }
    this.#clearRenderBindings();
    this.#content.replaceChildren();
    this.#root.dataset.layout = this.#layout.mode;
    this.#root.dataset.narrow = String(this.#layout.narrow);
    if (this.#layout.suppressSurface) {
      this.#root.hidden = true;
      return;
    }
    this.#root.hidden = false;

    if (!this.#snapshot) {
      this.#renderRuntimeState();
      if (restoreKey) this.#focus.restore(restoreKey, "status");
      return;
    }
    if (this.#snapshot.state !== "confirmed") {
      const v2Snap = this.#v2?.getSnapshot(this.#context.logicalDate);
      if (
        (this.#snapshot.state === "missing"
          || this.#snapshot.state === "stale"
          || this.#snapshot.state === "loading")
        && v2Snap
        && v2Snap.journalModeEnabled !== false
        && (v2Snap.journal.tasks.length > 0
          || v2Snap.journal.fixedEvents.length > 0
          || v2Snap.innerTracks.length > 0)
      ) {
        this.#renderConfirmed(this.#buildV2SyntheticProjection(v2Snap), v2Snap);
        if (restoreKey) this.#focus.restore(restoreKey, "control-completed");
        return;
      }
      this.#renderSnapshotState(this.#snapshot);
      if (restoreKey) this.#focus.restore(restoreKey, "status");
      return;
    }
    this.#renderConfirmed(this.#snapshot.projection);
    if (restoreKey) this.#focus.restore(restoreKey, "control-completed");
  }

  #buildV2SyntheticProjection(v2Snap: PlannerV2Snapshot): RuntimePlanProjection {
    const items: PlanItem<RuntimePlanItemSource>[] = [];
    for (const fixed of v2Snap.journal.fixedEvents) {
      if (fixed.status === "CANCELLED") continue;
      const isDone = fixed.status === "DONE";
      const durationMinutes = Math.max(1, fixed.endMinutes - fixed.startMinutes);
      items.push(
        Object.freeze({
          kind: "fixed-event" as const,
          source: Object.freeze({
            path: fixed.path,
            blockId: fixed.blockId ?? null,
            sourceOrder: fixed.lineNumber,
          }),
          sourceOrder: fixed.lineNumber,
          status: isDone ? ("done" as const) : ("plain" as const),
          label: fixed.title,
          startMinutes: fixed.startMinutes,
          endMinutes: fixed.endMinutes,
          durationMinutes,
          progressPercent: isDone ? 100 : 0,
          remainingDurationMinutes: isDone ? 0 : durationMinutes,
          urgent: false,
          executionEligible: false,
          tokens: Object.freeze({}),
        }),
      );
    }
    for (const task of v2Snap.journal.tasks) {
      if (task.status === "CANCELLED") continue;
      if (task.timeRange) continue;
      const isDone = task.status === "DONE";
      if (!isDone && !V2_STATUS_META[task.status].isSchedulable) continue;
      const durationMinutes = Math.max(1, task.estimateMinutes ?? v2Snap.defaultDurationMinutes);
      const progressPercent = isDone ? 100 : Math.max(0, Math.min(100, task.progressPercent));
      const remainingDurationMinutes = isDone
        ? 0
        : Math.max(1, Math.round(durationMinutes * (1 - progressPercent / 100)));
      const lastTiming = task.timingBlocks[task.timingBlocks.length - 1];
      const completionAnchorMinutes = isDone
        ? lastTiming?.endMinutes
        : undefined;
      items.push(
        Object.freeze({
          kind: "flexible-task" as const,
          source: Object.freeze({
            path: task.path,
            blockId: task.blockId ?? null,
            sourceOrder: task.lineNumber,
          }),
          sourceOrder: task.lineNumber,
          status: isDone ? ("done" as const) : ("open" as const),
          label: task.title,
          durationMinutes,
          progressPercent,
          remainingDurationMinutes,
          urgent: task.priority === "A",
          executionEligible: !isDone,
          tokens: Object.freeze({}),
          ...(completionAnchorMinutes !== undefined ? { completionAnchorMinutes } : {}),
        }),
      );
    }
    items.sort((a, b) => a.sourceOrder - b.sourceOrder);

    const nowDate = new Date(v2Snap.nowEpochMs);
    const preset = v2Snap.schedulePreset ?? "standard";
    const cutoffConfig = resolveDayCutoffConfig(preset, {
      startHour: Math.floor(this.#context.bounds.startMinutes / 60),
      endHour: Math.ceil(this.#context.bounds.endMinutes / 60),
      cutoffHour: v2Snap.dayCutoffHour ?? 4,
    });
    const rawToday: LogicalDate = Object.freeze({
      year: nowDate.getFullYear(),
      month: nowDate.getMonth() + 1,
      day: nowDate.getDate(),
    });
    const today = resolveEffectiveLogicalDate(rawToday, nowDate.getHours(), cutoffConfig.cutoffHour);
    const rawNowMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();
    const extendedNow = mapToExtendedDayMinute(rawNowMinutes, cutoffConfig);
    const day = projectDay({
      displayedDate: this.#context.logicalDate,
      today,
      startMinutes: this.#context.bounds.startMinutes,
      endMinutes: this.#context.bounds.endMinutes,
      nowMinutes: extendedNow,
    });
    const scheduleInput = {
      startMinutes: this.#context.bounds.startMinutes,
      endMinutes: this.#context.bounds.endMinutes,
      nowMinutes: day.scheduleFromMinutes,
      items,
    };
    const dateKey = `${String(this.#context.logicalDate.year).padStart(4, "0")}-${String(this.#context.logicalDate.month).padStart(2, "0")}-${String(this.#context.logicalDate.day).padStart(2, "0")}`;
    return Object.freeze({
      contextKey: `v2-journal:${dateKey}`,
      sourcePath: v2Snap.journal.path,
      sourceFingerprint: `v2:${v2Snap.journal.path}:${items.length}`,
      displayedDate: this.#context.logicalDate,
      today,
      items: Object.freeze(items),
      diagnostics: Object.freeze([]),
      day,
      schedule: schedulePlan(scheduleInput),
      capacity: calculateCapacity(scheduleInput),
    });
  }

  #clearRenderBindings(): void {
    this.#lastRendered?.innerLayerCleanup?.();
    this.#lastRendered = undefined;
    this.#liveInnerHighlight = undefined;
    this.#highlightedProvider = null;
    for (const cleanup of this.#renderCleanups.splice(0)) cleanup();
  }

  #renderRuntimeState(): void {
    const pending = this.#runtime.state === "starting";
    this.#renderStatus(
      pending ? "loading" : "unavailable",
      this.#messages.t("shared", pending ? "status.loading" : "status.unavailable"),
      "",
    );
  }

  #renderSnapshotState(snapshot: Exclude<RuntimeSnapshot<RuntimePlanProjection>, { state: "confirmed" }>): void {
    const model = plannerSurfaceStateModel(snapshot, this.#layout, this.#messages);
    this.#renderStatus(snapshot.state, model.heading, model.message);
  }

  #renderStatus(state: string, headingText: string, messageText: string): void {
    const status = element(this.#root.ownerDocument, "section", "spiral-day-planner__status");
    status.dataset.state = state;
    status.dataset.plannerFocusKey = "status";
    status.tabIndex = -1;
    status.setAttribute("role", state === "loading" ? "status" : "alert");
    status.setAttribute("aria-live", state === "loading" ? "polite" : "assertive");
    const heading = element(this.#root.ownerDocument, "strong", "spiral-day-planner__status-heading");
    heading.textContent = headingText;
    status.append(heading);
    if (state === "missing") {
      renderPlanMissingGuidance(status, this.#messages, {
        ...(this.#onInsertPrimaryPlan ? { onInsertPrimaryPlan: this.#onInsertPrimaryPlan } : {}),
      });
    } else {
      const message = element(this.#root.ownerDocument, "span", "spiral-day-planner__status-message");
      message.textContent = messageText;
      status.append(message);
    }
    this.#content.append(status);
  }

  #createIconButton(icon: PlannerIconName, label: string, action: () => void): HTMLButtonElement {
    const button = element(this.#root.ownerDocument, "button", "clickable-icon spiral-day-planner__icon-button");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.dataset.control = icon === "collapse" || icon === "expand"
      ? "collapse"
      : icon === "hide-completed" || icon === "show-completed"
        ? "completed"
        : icon;
    button.dataset.plannerFocusKey = icon === "collapse" || icon === "expand"
      ? "control-collapse"
      : icon === "hide-completed" || icon === "show-completed"
        ? "control-completed"
        : icon === "debug"
          ? "control-debug"
          : icon === "copy"
            ? "control-copy"
            : icon === "open-note"
              ? "control-open-note"
              : icon === "refresh"
                ? "control-refresh"
                : "control-play";
    this.#renderIcon(button, icon);
    button.addEventListener("click", () => {
      if (button.getAttribute("aria-disabled") !== "true") action();
    });
    return button;
  }

  #renderDateNavigator(): HTMLElement {
    const doc = this.#root.ownerDocument;
    const nav = element(doc, "div", "spiral-day-planner__date-nav");
    const makeButton = (
      target: -1 | 1 | "today",
      label: string,
      glyph: string,
      className: string,
    ): HTMLButtonElement => {
      const button = element(doc, "button", className);
      button.type = "button";
      button.dataset.dateNav = String(target);
      button.setAttribute("aria-label", label);
      button.textContent = glyph;
      button.addEventListener("click", () => {
        void Promise.resolve(this.#onNavigateDate?.(target, this.#context.logicalDate)).catch(() => undefined);
      });
      return button;
    };
    const { year, month, day } = this.#context.logicalDate;
    const value = element(doc, "span", "spiral-day-planner__date-value");
    value.textContent = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const todayLabel = this.#messages.t("planner", "v2.dateToday");
    nav.append(
      makeButton(-1, this.#messages.t("planner", "v2.datePrevious"), "‹", "spiral-day-planner__date-step"),
      value,
      makeButton(1, this.#messages.t("planner", "v2.dateNext"), "›", "spiral-day-planner__date-step"),
      makeButton("today", todayLabel, todayLabel, "spiral-day-planner__date-today"),
    );
    return nav;
  }

  #renderConfirmed(projection: RuntimePlanProjection, v2SnapshotOverride?: PlannerV2Snapshot): void {
    const controlsState = this.#controls.state;
    if (controlsState.collapsed) {
      const expand = this.#createIconButton("expand", this.#messages.t("planner", "control.expand"), () => {
        try {
          if (this.#controls.toggleCollapsed()) {
            this.#live.announce(this.#messages.t("planner", "announcement.expanded"));
          }
        } catch {
          this.#live.announce(this.#messages.t("planner", "status.errorDetail"), "assertive");
        }
      });
      expand.classList.add("spiral-day-planner__collapsed-control");
      this.#content.append(expand);
      return;
    }

    const activePlaybackFrame = this.#playbackFrame ?? this.#playbackHeldFrame;
    const playbackMinute = activePlaybackFrame?.minute;
    this.#syncMeasureFont();
    const displayedProjection = playbackMinute === undefined
      ? projection
      : this.#playbackProjection(projection, playbackMinute);
    const spiral = buildPlannerSpiralModel(displayedProjection, this.#context.bounds, {
      mode: this.#layout.mode,
      showCompleted: controlsState.showCompleted,
      ...(playbackMinute === undefined ? {} : { playbackMinute }),
      measureLabel: (label) => this.#measureLabel(label),
      labelMaxWidth: plannerRailLabelMaxWidth(this.#layout.containerWidth),
    });

    const header = element(this.#root.ownerDocument, "header", "spiral-day-planner__header");
    if (this.#onNavigateDate) {
      header.append(this.#renderDateNavigator());
    }
    let headerMetricsEl: HTMLElement | undefined;
    if (this.#layout.showWideHeader) {
      const metrics = element(this.#root.ownerDocument, "div", "spiral-day-planner__metrics");
      appendMetrics(metrics, displayedProjection, this.#messages);
      headerMetricsEl = metrics;
      header.append(metrics);
    }
    const headerEnd = element(this.#root.ownerDocument, "div", "spiral-day-planner__header-end");
    const controls = element(this.#root.ownerDocument, "div", "spiral-day-planner__controls");
    controls.append(
      ...(this.#onOpenPrimary
        ? [this.#createIconButton("open-note", this.#messages.t("planner", "control.openNote"), () => {
          void Promise.resolve(this.#onOpenPrimary?.(projection.sourcePath)).catch(() => {
            this.#live.announce(this.#messages.t("planner", "announcement.openNoteFailed"), "assertive");
          });
        })]
        : []),
      this.#createIconButton("refresh", this.#messages.t("planner", "control.refresh"), () => {
        this.probeRuntimeNow();
        this.#live.announce(this.#messages.t("planner", "announcement.refreshRequested"));
      }),
      this.#createIconButton("collapse", this.#messages.t("planner", "control.collapse"), () => {
        try {
          this.#playback.cancel("hidden");
          if (this.#controls.toggleCollapsed()) {
            this.#live.announce(this.#messages.t("planner", "announcement.collapsed"));
          }
        } catch {
          this.#live.announce(this.#messages.t("planner", "status.errorDetail"), "assertive");
        }
      }),
      this.#createIconButton(
        controlsState.showCompleted ? "hide-completed" : "show-completed",
        this.#messages.t("planner", controlsState.showCompleted ? "control.hideCompleted" : "control.showCompleted"),
        () => {
          if (!this.#controls.toggleCompleted()) return;
          this.#live.announce(this.#messages.t(
            "planner",
            this.#controls.state.showCompleted
              ? "announcement.completedShown"
              : "announcement.completedHidden",
          ));
        },
      ),
    );
    if (this.#onCopySummary) {
      let copyButton: HTMLButtonElement;
      copyButton = this.#createIconButton(
        "copy",
        this.#messages.t("planner", "control.copySummary"),
        () => {
          copyButton.setAttribute("aria-busy", "true");
          copyButton.setAttribute("aria-disabled", "true");
          void Promise.resolve(this.#onCopySummary?.(formatPlannerSummary(
            projection,
            this.#context.bounds,
            this.#messages,
          ))).then((outcome) => {
            if (this.#destroyed) return;
            this.#live.announce(this.#messages.t(
              "planner",
              outcome === "copied" ? "announcement.summaryCopied" : "announcement.summaryCopyFailed",
            ), outcome === "copied" ? "polite" : "assertive");
          }).catch(() => {
            if (this.#destroyed) return;
            this.#live.announce(this.#messages.t("planner", "announcement.summaryCopyFailed"), "assertive");
          }).finally(() => {
            if (this.#destroyed) return;
            copyButton.removeAttribute("aria-busy");
            copyButton.removeAttribute("aria-disabled");
          });
        },
      );
      controls.append(copyButton);
    }
    const play = this.#createIconButton(
      "play",
      this.#messages.t("planner", controlsState.playbackRunning ? "control.playbackRunning" : "control.play"),
      () => this.#startPlayback(),
    );
    if (controlsState.playbackRunning) play.setAttribute("aria-disabled", "true");
    controls.append(play);
    if (this.#controls.debugControl) {
      controls.classList.add("spiral-day-planner__controls--debug");
      const debugStateText = this.#messages.t(
        "planner",
        controlsState.debugEnabled ? "control.debugDisable" : "control.debugEnable",
      );
      const debug = this.#createIconButton(
        "debug",
        debugStateText,
        () => {
          if (!this.#controls.toggleDebug()) return;
          this.#live.announce(this.#messages.t(
            "planner",
            this.#controls.state.debugEnabled ? "announcement.debugOn" : "announcement.debugOff",
          ));
        },
      );
      debug.setAttribute("aria-pressed", String(controlsState.debugEnabled));
      debug.querySelector("svg")?.setAttribute("aria-hidden", "true");
      const debugText = element(this.#root.ownerDocument, "span", "spiral-day-planner__debug-state-text");
      debugText.textContent = debugStateText;
      debug.append(debugText);
      controls.append(debug);
    }
    headerEnd.append(controls);
    if (this.#layout.showWideHeader) {
      const legend = element(this.#root.ownerDocument, "div", "spiral-day-planner__legend");
      appendLegend(legend, this.#messages);
      headerEnd.append(legend);
    }
    header.append(headerEnd);
    this.#content.append(header);
    const v2Snapshot = v2SnapshotOverride ?? this.#v2?.getSnapshot(this.#context.logicalDate);
    let v2HeaderStack: RenderedV2HeaderStack | undefined;
    if (this.#v2 && v2Snapshot) {
      const collabSummary = v2Snapshot.collaborationSummary
        ?? summarizeAgentCollaboration(v2Snapshot.innerTracks);
      const { displayPomoState, displayFixedEvents } = this.#resolveDisplayPomodoroInputs(
        v2Snapshot,
        this.#context.bounds,
      );
      const pomoProjection = projectPomodoro(
        displayPomoState,
        v2Snapshot.nowEpochMs,
        displayFixedEvents,
        this.#context.bounds,
      );
      v2HeaderStack = renderV2HeaderStack(this.#root.ownerDocument, {
        messages: this.#messages,
        mainlineTasks: v2Snapshot.journal.mainlineTasks,
        mainlineExceedsRecommended: v2Snapshot.journal.mainlineExceedsRecommended,
        collaboration: collabSummary,
        pomodoro: pomoProjection,
        defaultCustomMinutes: v2Snapshot.defaultCustomPomodoroMinutes,
        ...(this.#v2.onStartPomodoro
          ? { onStartPomodoro: (preset, custom) => void this.#v2?.onStartPomodoro?.(preset, custom) }
          : {}),
        ...(this.#v2.onTogglePausePomodoro
          ? { onTogglePausePomodoro: () => void this.#v2?.onTogglePausePomodoro?.() }
          : {}),
        ...(this.#v2.onStopPomodoro
          ? { onStopPomodoro: () => void this.#v2?.onStopPomodoro?.() }
          : {}),
        ...(this.#v2.onJumpToLine
          ? { onJumpToLine: (path, line) => void this.#v2?.onJumpToLine?.(path, line) }
          : {}),
        ...(this.#v2.onSelectSession ? { onSelectSession: this.#v2.onSelectSession } : {}),
      });
      this.#renderCleanups.push(() => v2HeaderStack?.cleanup());
      this.#content.append(v2HeaderStack.element);
    }
    const lookupMaps = this.#buildLookupMaps(projection, v2Snapshot);
    let playbackBarRefs:
      | Readonly<{ readonly bar: HTMLElement; readonly scrubber: HTMLInputElement; readonly clockLabel: HTMLSpanElement }>
      | undefined;
    if (this.#v2 && activePlaybackFrame) {
      const heldAtEnd = !this.#playback.running && this.#playbackHeldFrame !== null;
      playbackBarRefs = this.#renderV2PlaybackBar(activePlaybackFrame, heldAtEnd);
      this.#content.append(playbackBarRefs.bar);
    }
    if (projection.items.length === 0) {
      const empty = element(this.#root.ownerDocument, "div", "spiral-day-planner__empty-plan");
      renderEmptyPlanGuidance(empty, this.#messages);
      this.#content.append(empty);
    }

    let overviewMetricsEl: HTMLElement | undefined;
    if (this.#layout.showCompactOverview) {
      const overview = this.#renderOverview(displayedProjection);
      overviewMetricsEl = overview.metrics;
      this.#content.append(overview.element);
    }
    const spiralRender = this.#renderSpiral(spiral, projection, lookupMaps, v2Snapshot, v2HeaderStack);
    this.#content.append(spiralRender.svg);
    if (spiralRender.innerLegend) {
      this.#content.append(spiralRender.innerLegend);
    }
    const suppressLegacySchedule = Boolean(
      this.#v2 && v2Snapshot && v2Snapshot.journalModeEnabled !== false,
    );
    if (this.#layout.showCompactSchedule && !suppressLegacySchedule) {
      this.#content.append(this.#renderSchedule(spiral, projection, lookupMaps));
    }
    this.#appendDiagnostics(displayedProjection);
    if (this.#v2 && v2Snapshot) {
      const v2Schedule = scheduleV2Day({
        startMinutes: this.#context.bounds.startMinutes,
        endMinutes: this.#context.bounds.endMinutes,
        // Keep day-list scheduling anchored to the real plan during playback (matching the
        // frozen spiral arcs) instead of sliding tasks with every playback frame.
        nowMinutes: projection.day.scheduleFromMinutes,
        defaultDurationMinutes: v2Snapshot.defaultDurationMinutes,
        tasks: v2Snapshot.journal.tasks,
        fixedEvents: v2Snapshot.journal.fixedEvents,
        ...(v2Snapshot.historicalBiasMinutes !== undefined
          ? { historicalBiasMinutes: v2Snapshot.historicalBiasMinutes }
          : {}),
      });
      const dayLists = renderV2DayLists(this.#root.ownerDocument, {
        messages: this.#messages,
        tasks: v2Snapshot.journal.tasks,
        fixedEvents: v2Snapshot.journal.fixedEvents,
        schedule: v2Schedule,
        pomodoroActive: v2Snapshot.pomodoroState.active,
        ...(this.#v2.onCycleStatus
          ? { onCycleStatus: (task, next) => void this.#v2?.onCycleStatus?.(task, next) }
          : {}),
        ...(this.#v2.onTaskAction
          ? { onTaskAction: (action) => void this.#v2?.onTaskAction?.(action) }
          : {}),
        ...(this.#v2.onJumpToLine
          ? { onJumpToLine: (path, line) => void this.#v2?.onJumpToLine?.(path, line) }
          : {}),
      });
      this.#renderCleanups.push(() => dayLists.cleanup());
      this.#content.append(dayLists.element);
    }
    let debugEl: HTMLPreElement | undefined;
    if (this.#controls.debugControl && controlsState.debugEnabled) {
      const debug = element(this.#root.ownerDocument, "pre", "spiral-day-planner__debug-overlay");
      debug.textContent = this.#messages.t("planner", "debug.geometry", {
        width: Math.round(spiral.geometry.width),
        height: Math.round(spiral.geometry.height),
        innerRadius: Math.round(spiral.geometry.innerRadius),
        outerRadius: Math.round(spiral.geometry.outerRadius),
        bandWidth: Math.round(spiral.geometry.bandWidth),
        centerX: Math.round(spiral.geometry.center.x),
        centerY: Math.round(spiral.geometry.center.y),
        minute: Math.round(playbackMinute ?? projection.day.elapsedUntilMinutes ?? this.#context.bounds.startMinutes),
      });
      debugEl = debug;
      this.#content.append(debug);
    }
    this.#lastRendered = {
      snapshot: this.#snapshot,
      layoutMode: this.#layout.mode,
      layoutNarrow: this.#layout.narrow,
      layoutSuppress: this.#layout.suppressSurface,
      containerWidth: this.#layout.containerWidth,
      locale: this.#messages.locale,
      collapsed: controlsState.collapsed,
      showCompleted: controlsState.showCompleted,
      debugEnabled: controlsState.debugEnabled,
      playbackRunning: controlsState.playbackRunning,
      playbackHeld: this.#playbackHeldFrame !== null,
      playbackPaused: this.#playback.paused,
      playbackSpeed: this.#playback.speed,
      boundsStart: this.#context.bounds.startMinutes,
      boundsEnd: this.#context.bounds.endMinutes,
      v2Journal: v2Snapshot?.journal,
      v2InnerTracks: v2Snapshot?.innerTracks,
      v2CollabDedupMinutes: v2Snapshot?.collaborationSummary?.dedupActiveMinutes,
      v2CollabTotalTokens: v2Snapshot?.collaborationSummary?.totalTokens,
      v2JournalModeEnabled: v2Snapshot?.journalModeEnabled,
      v2SchedulePreset: v2Snapshot?.schedulePreset,
      v2DayCutoffHour: v2Snapshot?.dayCutoffHour,
      v2DefaultDurationMinutes: v2Snapshot?.defaultDurationMinutes,
      v2DefaultCustomPomodoroMinutes: v2Snapshot?.defaultCustomPomodoroMinutes,
      v2HistoricalBiasMinutes: v2Snapshot?.historicalBiasMinutes,
      v2PomoActive: v2Snapshot?.pomodoroState.active,
      v2PomoPaused: v2Snapshot?.pomodoroState.paused,
      v2PomoPausedAccumulatedMs: v2Snapshot?.pomodoroState.pausedAccumulatedMs,
      v2PomoStartMinutesOfDay: v2Snapshot?.pomodoroState.startMinutesOfDay,
      v2PomoDurationMinutes: v2Snapshot?.pomodoroState.plannedDurationMinutes,
      v2PomoStartedAtEpochMs: v2Snapshot?.pomodoroState.startedAtEpochMs,
      v2PomoBoundTaskTitle: v2Snapshot?.pomodoroState.boundTask?.title,
      v2PomoCompletedArcs: v2Snapshot?.pomodoroState.completedArcs,
      scheduleFingerprint: scheduleSlotsFingerprint(displayedProjection),
      projection,
      geometry: spiral.geometry,
      displayPomoState: spiralRender.displayPomoState,
      displayFixedEvents: spiralRender.displayFixedEvents,
      v2HeaderStack,
      svg: spiralRender.svg,
      itemTargets: spiralRender.itemTargets,
      needleEl: spiralRender.needleEl,
      elapsedEl: spiralRender.elapsedEl,
      centerTimeEl: spiralRender.centerTimeEl,
      playbackScrubberEl: playbackBarRefs?.scrubber,
      playbackClockEl: playbackBarRefs?.clockLabel,
      debugEl,
      headerMetricsEl,
      overviewMetricsEl,
      labelTargets: spiralRender.labelTargets,
      pomoLayer: spiralRender.pomoLayer,
      innerLayer: spiralRender.innerLayer,
      innerLayerCleanup: spiralRender.innerLayerCleanup,
      nowEpochMs: v2Snapshot?.nowEpochMs,
      playbackMinute,
    };
  }

  #buildLookupMaps(
    projection: RuntimePlanProjection,
    v2Snapshot?: PlannerV2Snapshot,
  ): RenderLookupMaps {
    const sourceItemByOrder = new Map<number, PlanItem<RuntimePlanItemSource>>();
    for (let i = 0; i < projection.items.length; i += 1) {
      const item = projection.items[i]!;
      if (!sourceItemByOrder.has(item.sourceOrder)) {
        sourceItemByOrder.set(item.sourceOrder, item);
      }
    }
    const v2TaskByBlockId = new Map<string, JournalTaskNode>();
    const v2TaskByPathLine = new Map<string, JournalTaskNode>();
    const v2TaskByTitle = new Map<string, JournalTaskNode>();
    if (v2Snapshot) {
      for (let i = 0; i < v2Snapshot.journal.tasks.length; i += 1) {
        const task = v2Snapshot.journal.tasks[i]!;
        if (task.blockId && !v2TaskByBlockId.has(task.blockId)) {
          v2TaskByBlockId.set(task.blockId, task);
        }
        const pathLineKey = `${task.path}\0${task.lineNumber}`;
        if (!v2TaskByPathLine.has(pathLineKey)) {
          v2TaskByPathLine.set(pathLineKey, task);
        }
        if (!v2TaskByTitle.has(task.title)) {
          v2TaskByTitle.set(task.title, task);
        }
      }
    }
    return { sourceItemByOrder, v2TaskByBlockId, v2TaskByPathLine, v2TaskByTitle };
  }

  #syncMeasureFont(): void {
    const style = this.#root.ownerDocument.defaultView?.getComputedStyle(this.#root);
    const font = `${style?.fontSize ?? "14px"} ${style?.fontFamily ?? "sans-serif"}`;
    if (font !== this.#measureFont) {
      this.#measureFont = font;
      this.#labelWidthCache.clear();
    }
  }

  /**
   * Playback replays the day as it was planned: only the day clock (elapsed band, needle and
   * past/current flags) advances, while the schedule stays anchored. Re-planning flexible tasks
   * every frame would slide their arcs along the spiral and force a full DOM rebuild — this keeps
   * the schedule fingerprint stable so the 60fps incremental path can patch in place.
   */
  #playbackProjection(
    projection: RuntimePlanProjection,
    playbackMinute: number,
  ): RuntimePlanProjection {
    const day = projectDay({
      displayedDate: projection.displayedDate,
      today: projection.today,
      startMinutes: this.#context.bounds.startMinutes,
      endMinutes: this.#context.bounds.endMinutes,
      nowMinutes: playbackMinute,
      playbackMinutes: playbackMinute,
    });
    return Object.freeze({
      ...projection,
      day,
    });
  }

  #measureLabel(label: string): number {
    const cached = this.#labelWidthCache.get(label);
    if (cached !== undefined) return cached;
    if (!this.#measureCanvas) {
      this.#measureCanvas = this.#root.ownerDocument.createElement("canvas");
      this.#measureCtx = this.#measureCanvas.getContext("2d");
    }
    const context = this.#measureCtx;
    const width = context
      ? (() => {
          if (!this.#measureFont) this.#syncMeasureFont();
          context.font = this.#measureFont ?? "14px sans-serif";
          return context.measureText(label).width + 4;
        })()
      : [...label].length * 7.2;
    if (this.#labelWidthCache.size >= 512) {
      this.#labelWidthCache.clear();
    }
    this.#labelWidthCache.set(label, width);
    return width;
  }

  #renderOverview(projection: RuntimePlanProjection): Readonly<{
    readonly element: HTMLDetailsElement;
    readonly metrics: HTMLElement;
  }> {
    const details = element(this.#root.ownerDocument, "details", "spiral-day-planner__disclosure spiral-day-planner__overview");
    const summary = element(this.#root.ownerDocument, "summary", "spiral-day-planner__disclosure-summary");
    summary.textContent = this.#messages.t("planner", "disclosure.overview");
    summary.dataset.plannerFocusKey = "disclosure-overview";
    summary.setAttribute(
      "aria-label",
      `${this.#messages.t("planner", "disclosure.overview")}, ${this.#messages.t("planner", "metric.availableTime")} ${this.#messages.t("shared", "unit.duration", { minutes: projection.capacity.availableMinutes })}`,
    );
    const body = element(this.#root.ownerDocument, "div", "spiral-day-planner__overview-body");
    const metrics = element(this.#root.ownerDocument, "div", "spiral-day-planner__metrics");
    appendMetrics(metrics, projection, this.#messages);
    const legend = element(this.#root.ownerDocument, "div", "spiral-day-planner__legend");
    appendLegend(legend, this.#messages);
    body.append(metrics, legend);
    details.append(summary, body);
    this.#renderCleanups.push(bindPlannerDisclosure(details, "overview", this.#disclosures));
    return Object.freeze({ element: details, metrics });
  }

  #renderSchedule(
    spiral: PlannerSpiralModel,
    projection: RuntimePlanProjection,
    lookupMaps: RenderLookupMaps,
  ): HTMLDetailsElement {
    const details = element(this.#root.ownerDocument, "details", "spiral-day-planner__disclosure spiral-day-planner__schedule");
    const summary = element(this.#root.ownerDocument, "summary", "spiral-day-planner__disclosure-summary");
    summary.textContent = this.#messages.t("planner", "disclosure.schedule", { count: spiral.items.length });
    summary.dataset.plannerFocusKey = "disclosure-schedule";
    summary.setAttribute("aria-label", summary.textContent);
    const list = element(details.ownerDocument, "ul", "spiral-day-planner__disclosure-list");
    for (const item of spiral.items) {
      const row = element(details.ownerDocument, "li", "spiral-day-planner__disclosure-row spiral-day-planner__interactive-item");
      row.dataset.tone = item.tone;
      row.dataset.completed = String(item.completed);
      row.dataset.conflict = String(item.conflict);
      row.dataset.current = String(item.current);
      row.dataset.itemId = item.id;
      row.dataset.plannerFocusKey = `row-${item.id}`;
      const name = timelineAccessibleName(this.#messages, item);
      row.setAttribute("aria-label", name);
      const dot = element(details.ownerDocument, "span", "spiral-day-planner__interactive-item-dot");
      dot.setAttribute("aria-hidden", "true");
      const title = element(details.ownerDocument, "span", "spiral-day-planner__interactive-item-title");
      title.textContent = item.title;
      const meta = element(details.ownerDocument, "span", "spiral-day-planner__interactive-item-meta");
      meta.textContent = `${formatClockMinute(item.startMinutes)}-${formatClockMinute(item.endMinutes)}`;
      const state = element(details.ownerDocument, "span", "spiral-day-planner__interactive-item-state");
      state.textContent = [timelineKind(this.#messages, item), timelineStates(this.#messages, item)]
        .filter(Boolean).join(" | ");
      row.append(dot, title, meta, state);
      this.#bindProgressTarget(row, item, projection, lookupMaps);
      list.append(row);
    }
    details.append(summary, list);
    this.#renderCleanups.push(bindPlannerDisclosure(details, "schedule", this.#disclosures));
    return details;
  }

  #appendDiagnostics(projection: RuntimePlanProjection): void {
    const overflow = plannerOverflow(projection);
    if (overflow.length > 0) {
      const details = element(this.#root.ownerDocument, "details", "spiral-day-planner__disclosure spiral-day-planner__overflow");
      const summary = element(this.#root.ownerDocument, "summary", "spiral-day-planner__disclosure-summary");
      const total = overflow.reduce((sum, row) => sum + row.durationMinutes, 0);
      summary.textContent = this.#messages.t("planner", "disclosure.overflow", {
        count: overflow.length,
        duration: this.#messages.t("shared", "unit.duration", { minutes: total }),
      });
      summary.dataset.plannerFocusKey = "disclosure-overflow";
      summary.setAttribute("aria-label", summary.textContent);
      details.append(summary);
      appendDisclosureRows(details, overflow.map((row) => ({
        title: row.title,
        meta: this.#messages.t("shared", "unit.duration", { minutes: row.durationMinutes }),
        tone: "warning",
      })));
      this.#renderCleanups.push(bindPlannerDisclosure(details, "overflow", this.#disclosures));
      this.#content.append(details);
    }
    const labels = new Map(projection.items.map((item) => [item.sourceOrder, item.label]));
    const warningKeys = Object.freeze({
      "duplicate-plan-region": "warning.planRegionDuplicate",
      "empty-plan-item": "warning.emptyPlanItem",
      "invalid-time-range": "warning.invalidTimeRange",
      "nested-plan-region": "warning.planRegionNested",
      "overnight-truncated": "warning.overnightTruncated",
      "same-time": "warning.sameTime",
      "unclosed-plan-region": "warning.planRegionUnclosed",
      "unsupported-plan-version": "warning.planVersionUnsupported",
    } as const satisfies Readonly<Record<ParserDiagnosticCode | PlanRegionDiagnosticCode, string>>);
    const warnings = projection.diagnostics.flatMap((diagnostic) => {
      const key = warningKeys[diagnostic.code as keyof typeof warningKeys];
      if (!key) return [];
      return [Object.freeze({
        title: diagnostic.sourceOrder === null
          ? this.#messages.t("planner", "warning.plan")
          : labels.get(diagnostic.sourceOrder)
            ?? this.#messages.t("planner", "warning.itemFallback", { index: diagnostic.sourceOrder + 1 }),
        message: this.#messages.t("planner", key),
      })];
    });
    if (warnings.length > 0) {
      const details = element(this.#root.ownerDocument, "details", "spiral-day-planner__disclosure spiral-day-planner__warnings");
      const summary = element(this.#root.ownerDocument, "summary", "spiral-day-planner__disclosure-summary");
      summary.textContent = this.#messages.t("planner", "disclosure.warnings", { count: warnings.length });
      summary.dataset.plannerFocusKey = "disclosure-warnings";
      summary.setAttribute("aria-label", summary.textContent);
      details.append(summary);
      appendDisclosureRows(details, warnings.map((row) => ({
        title: row.title,
        meta: row.message,
        tone: "warning",
      })));
      this.#renderCleanups.push(bindPlannerDisclosure(details, "warnings", this.#disclosures));
      this.#content.append(details);
    }
  }

  #renderV2PlaybackBar(
    frame: PlannerPlaybackFrame,
    heldAtEnd = false,
  ): Readonly<{
    readonly bar: HTMLElement;
    readonly scrubber: HTMLInputElement;
    readonly clockLabel: HTMLSpanElement;
  }> {
    const doc = this.#root.ownerDocument;
    const bar = element(doc, "div", "spiral-day-v2__playback-bar");
    bar.dataset.held = String(heldAtEnd);

    const toggleBtn = element(doc, "button", "spiral-day-v2__playback-btn");
    toggleBtn.type = "button";
    toggleBtn.dataset.playbackControl = heldAtEnd ? "replay" : "toggle-pause";
    toggleBtn.textContent = heldAtEnd
      ? this.#messages.t("planner", "v2.playbackReplay")
      : this.#playback.paused
        ? this.#messages.t("planner", "v2.playbackResume")
        : this.#messages.t("planner", "v2.playbackPause");
    const onToggle = (): void => {
      if (heldAtEnd) {
        this.#startPlayback();
        return;
      }
      if (this.#playback.paused) this.#playback.resume();
      else this.#playback.pause();
      this.#render();
    };
    toggleBtn.addEventListener("click", onToggle);

    const speedBtn = element(doc, "button", "spiral-day-v2__playback-btn");
    speedBtn.type = "button";
    speedBtn.dataset.playbackControl = "speed";
    speedBtn.dataset.active = String(this.#playback.speed === 2);
    speedBtn.textContent = `${this.#playback.speed}x`;
    const onSpeed = (): void => {
      this.#playback.setSpeed(this.#playback.speed === 1 ? 2 : 1);
      this.#render();
    };
    speedBtn.addEventListener("click", onSpeed);

    const scrubber = element(doc, "input", "spiral-day-v2__playback-scrubber");
    scrubber.type = "range";
    scrubber.min = "0";
    scrubber.max = "1000";
    scrubber.value = String(Math.round(frame.progress * 1000));
    scrubber.setAttribute("aria-label", this.#messages.t("planner", "v2.playbackScrub"));
    const onScrub = (): void => {
      const value = Number.parseInt(scrubber.value, 10);
      if (!Number.isFinite(value)) return;
      const ratio = Math.max(0, Math.min(1, value / 1000));
      if (heldAtEnd) {
        const { startMinutes, endMinutes } = this.#context.bounds;
        this.#playbackHeldFrame = Object.freeze({
          elapsedMilliseconds: Math.round(ratio * PLANNER_PLAYBACK_DURATION_MILLISECONDS),
          minute: startMinutes + ratio * (endMinutes - startMinutes),
          progress: ratio,
        });
        this.#render();
        return;
      }
      this.#playback.seekProgress(ratio);
    };
    scrubber.addEventListener("input", onScrub);

    const clockLabel = element(doc, "span", "spiral-day-v2__playback-time");
    clockLabel.textContent = formatClockMinute(frame.minute);

    const stopBtn = element(doc, "button", "spiral-day-v2__playback-btn");
    stopBtn.type = "button";
    stopBtn.dataset.playbackControl = "stop";
    stopBtn.textContent = this.#messages.t("planner", "v2.playbackStop");
    const onStop = (): void => {
      if (heldAtEnd) {
        this.#playbackHeldFrame = null;
        this.#render();
        return;
      }
      this.#playback.cancel("cancelled");
    };
    stopBtn.addEventListener("click", onStop);

    this.#renderCleanups.push(() => {
      toggleBtn.removeEventListener("click", onToggle);
      speedBtn.removeEventListener("click", onSpeed);
      scrubber.removeEventListener("input", onScrub);
      stopBtn.removeEventListener("click", onStop);
    });

    bar.append(toggleBtn, speedBtn, scrubber, clockLabel, stopBtn);
    return { bar, scrubber, clockLabel };
  }

  #renderSpiral(
    model: PlannerSpiralModel,
    projection: RuntimePlanProjection,
    lookupMaps: RenderLookupMaps,
    v2Snapshot?: PlannerV2Snapshot,
    v2HeaderStack?: RenderedV2HeaderStack,
  ): Readonly<{
    readonly svg: SVGSVGElement;
    readonly pomoLayer: SVGGElement | undefined;
    readonly displayPomoState: PomodoroReservationState | undefined;
    readonly displayFixedEvents: readonly JournalFixedEvent[] | undefined;
    readonly needleEl: SVGPathElement | undefined;
    readonly elapsedEl: SVGPathElement | undefined;
    readonly centerTimeEl: SVGTextElement | undefined;
    readonly innerLayer: SVGGElement | undefined;
    readonly innerLayerCleanup: (() => void) | undefined;
    readonly innerLegend: HTMLElement | undefined;
    readonly itemTargets: readonly Readonly<{
      readonly el: SVGGElement;
      readonly startMinutes: number;
      readonly endMinutes: number;
      readonly kind: PlannerTimelineItem["kind"];
    }>[];
    readonly labelTargets: readonly Readonly<{
      readonly el: SVGGElement;
      readonly startMinutes: number;
      readonly endMinutes: number;
      readonly kind: PlannerTimelineItem["kind"];
    }>[];
  }> {
    const document = this.#root.ownerDocument;
    const svg = svgElement(document, "svg", "spiral-day-planner__spiral");
    const viewBox = spiralViewBox(model.geometry, model.labels);
    svg.setAttribute("viewBox", `${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`);
    svg.setAttribute("role", "group");
    svg.dataset.mode = model.mode;
    const surfaceTitle = svgElement(document, "title");
    surfaceTitle.textContent = this.#messages.t("planner", "surface.name");
    svg.append(surfaceTitle);

    const defs = svgElement(document, "defs");
    const hatch = svgElement(document, "pattern");
    hatch.id = this.#patternIds.hatch;
    hatch.setAttribute("width", "6");
    hatch.setAttribute("height", "6");
    hatch.setAttribute("patternUnits", "userSpaceOnUse");
    hatch.setAttribute("patternTransform", "rotate(35)");
    const hatchLine = svgElement(document, "line");
    hatchLine.setAttribute("x1", "0");
    hatchLine.setAttribute("y1", "0");
    hatchLine.setAttribute("x2", "0");
    hatchLine.setAttribute("y2", "6");
    hatchLine.setAttribute("class", "spiral-day-planner__hatch-line");
    hatch.append(hatchLine);
    const dots = svgElement(document, "pattern");
    dots.id = this.#patternIds.dots;
    dots.setAttribute("width", "5");
    dots.setAttribute("height", "5");
    dots.setAttribute("patternUnits", "userSpaceOnUse");
    const dot = svgElement(document, "circle");
    dot.setAttribute("cx", "1.5");
    dot.setAttribute("cy", "1.5");
    dot.setAttribute("r", "1");
    dot.setAttribute("class", "spiral-day-planner__progress-dot");
    dots.append(dot);
    defs.append(hatch, dots);
    svg.append(defs);

    const fullGrid = svgElement(document, "path", "spiral-day-planner__grid-band");
    fullGrid.setAttribute("d", this.#fullSpiralPath(model));
    svg.append(fullGrid);
    let elapsedEl: SVGPathElement | undefined;
    if (model.elapsedPath) {
      const elapsed = svgElement(document, "path", "spiral-day-planner__elapsed");
      elapsed.setAttribute("d", model.elapsedPath);
      elapsed.style.fill = `url(\"#${this.#patternIds.hatch}\")`;
      elapsedEl = elapsed;
      svg.append(elapsed);
    }
    for (const tick of model.ticks) {
      const line = svgElement(document, "line", "spiral-day-planner__tick");
      line.setAttribute("x1", String(tick.inner.x));
      line.setAttribute("y1", String(tick.inner.y));
      line.setAttribute("x2", String(tick.outer.x));
      line.setAttribute("y2", String(tick.outer.y));
      const label = svgElement(document, "text", "spiral-day-planner__hour");
      label.setAttribute("x", String(tick.labelPoint.x));
      label.setAttribute("y", String(tick.labelPoint.y));
      label.textContent = tick.label;
      svg.append(line, label);
    }
    for (const slot of model.availableSlots) {
      const group = svgElement(document, "g", "spiral-day-planner__target spiral-day-planner__available");
      const path = svgElement(document, "path");
      path.setAttribute("d", slot.path);
      if (model.mode === "wide") {
        const availableName = this.#messages.t("planner", "item.availableName", {
          start: formatClockMinute(slot.startMinutes),
          end: formatClockMinute(slot.endMinutes),
          duration: this.#messages.t("shared", "unit.duration", { minutes: slot.durationMinutes }),
          states: slot.availableNow ? this.#messages.t("shared", "state.current") : "",
        });
        const title = svgElement(document, "title");
        title.textContent = availableName;
        group.append(title);
        group.setAttribute("role", "img");
        group.setAttribute("tabindex", "0");
        group.setAttribute("focusable", "true");
        group.dataset.plannerFocusKey = `available-${slot.id}`;
        this.#bindTooltip(group, availableName);
      } else {
        group.setAttribute("aria-hidden", "true");
      }
      group.append(path);
      svg.append(group);
    }
    const itemTargets: Array<{
      readonly el: SVGGElement;
      readonly startMinutes: number;
      readonly endMinutes: number;
      readonly kind: PlannerTimelineItem["kind"];
    }> = [];
    for (const item of model.items) {
      const targetEl = this.#renderTimelineTarget(item, model.mode, projection, lookupMaps, v2Snapshot);
      itemTargets.push({
        el: targetEl,
        startMinutes: item.startMinutes,
        endMinutes: item.endMinutes,
        kind: item.kind,
      });
      svg.append(targetEl);
    }
    let pomoLayer: SVGGElement | undefined;
    let displayPomoState: PomodoroReservationState | undefined;
    let displayFixedEvents: readonly JournalFixedEvent[] | undefined;
    let innerLayer: SVGGElement | undefined;
    let innerLayerCleanup: (() => void) | undefined;
    let innerLegend: HTMLElement | undefined;
    if (this.#v2 && v2Snapshot) {
      const activePlaybackFrame = this.#playbackFrame ?? this.#playbackHeldFrame;
      const playbackMinute = activePlaybackFrame?.minute;
      const mappedPomo = this.#resolveDisplayPomodoroInputs(v2Snapshot, model.geometry.bounds);
      displayPomoState = mappedPomo.displayPomoState;
      displayFixedEvents = mappedPomo.displayFixedEvents;
      const pomoProjection = projectPomodoro(
        displayPomoState,
        v2Snapshot.nowEpochMs,
        displayFixedEvents,
        model.geometry.bounds,
      );
      pomoLayer = renderPomodoroRailLayer(document, model.geometry, {
        projection: pomoProjection,
        completedArcs: displayPomoState.completedArcs,
        ...(playbackMinute !== undefined ? { playbackMinute } : {}),
        formatOverlapNote: (titles) =>
          this.#messages.t("planner", "v2.pomoOverlapDetail", { titles }),
      });
      svg.append(pomoLayer);
      const packedTracks = packInnerAgentTracks(v2Snapshot.innerTracks, model.geometry.bounds);
      if (packedTracks.length > 0) {
        const renderedInner = renderInnerAiTracksLayer(document, model.geometry, {
          spans: packedTracks,
          locale: this.#messages.locale,
          ...(playbackMinute !== undefined ? { playbackMinute } : {}),
          // Styled floating tooltips only on the static path — the 60fps playback patch swaps
          // `<g>` layers without allocating tooltips/listeners every frame.
          ...(playbackMinute === undefined && this.#layout.mountHoverSurface
            ? { bindTooltip: (target: SVGElement, text: string) => this.#bindTooltip(target, text) }
            : {}),
          onHoverSpan: (span) => v2HeaderStack?.updateHoveredSpan(span),
          ...(this.#v2.onJumpToLine
            ? { onJumpToLine: (path, line) => void this.#v2?.onJumpToLine?.(path, line) }
            : {}),
          ...(this.#v2.onSelectSession ? { onSelectSession: this.#v2.onSelectSession } : {}),
        });
        innerLayerCleanup = renderedInner.cleanup;
        this.#renderCleanups.push(renderedInner.cleanup);
        innerLayer = renderedInner.group;
        this.#liveInnerHighlight = renderedInner.setHighlightedProvider;
        if (this.#highlightedProvider) {
          renderedInner.setHighlightedProvider(this.#highlightedProvider);
        }
        svg.append(renderedInner.group);
        const legend = renderInnerTrackLegend(document, {
          spans: packedTracks,
          locale: this.#messages.locale,
          // Resolve the live layer through the field: 60fps playback swaps the `<g>` layer and
          // a captured closure would dim a detached group. Persist the selection as well so
          // every newly swapped layer is re-dimmed on the next frame.
          onHighlight: (provider) => {
            this.#highlightedProvider = provider;
            this.#liveInnerHighlight?.(provider);
          },
        });
        if (legend) {
          this.#renderCleanups.push(legend.cleanup);
          innerLegend = legend.element;
        }
      }
    }
    const labelTargets: Array<{
      readonly el: SVGGElement;
      readonly startMinutes: number;
      readonly endMinutes: number;
      readonly kind: PlannerTimelineItem["kind"];
    }> = [];
    for (const label of model.labels) {
      const connector = svgElement(document, "path", "spiral-day-planner__connector");
      connector.dataset.tone = label.timelineItem.tone;
      connector.setAttribute(
        "d",
        `M ${label.anchor.x.toFixed(2)} ${label.anchor.y.toFixed(2)} `
          + `L ${label.connectorEnd.x.toFixed(2)} ${label.connectorEnd.y.toFixed(2)}`,
      );
      const group = svgElement(document, "g", "spiral-day-planner__external-label");
      group.dataset.tone = label.timelineItem.tone;
      const accessibleName = timelineAccessibleName(this.#messages, label.timelineItem);
      group.setAttribute("role", "img");
      group.setAttribute("tabindex", "0");
      group.setAttribute("focusable", "true");
      group.dataset.plannerFocusKey = `label-${label.timelineItem.id}`;
      if (label.timelineItem.current) group.setAttribute("aria-current", "true");
      labelTargets.push({
        el: group,
        startMinutes: label.timelineItem.startMinutes,
        endMinutes: label.timelineItem.endMinutes,
        kind: label.timelineItem.kind,
      });
      const text = svgElement(document, "text");
      text.setAttribute("x", String(label.side === "left" ? label.box.x + label.box.width : label.box.x));
      text.setAttribute("y", String(label.box.y + label.box.height - 3));
      text.setAttribute("text-anchor", label.side === "left" ? "end" : "start");
      text.textContent = label.visibleText;
      const title = svgElement(document, "title");
      title.textContent = accessibleName;
      group.append(title, text);
      this.#bindTooltip(group, timelineTooltipText(this.#messages, label.timelineItem), connector);
      svg.append(connector, group);
    }
    let needleEl: SVGPathElement | undefined;
    if (model.needlePath) {
      const needle = svgElement(document, "path", "spiral-day-planner__needle");
      needle.setAttribute("d", model.needlePath);
      needle.setAttribute("aria-hidden", "true");
      needleEl = needle;
      svg.append(needle);
    }
    const center = svgElement(document, "g", "spiral-day-planner__center");
    center.setAttribute("aria-hidden", "true");
    const title = svgElement(document, "text", "spiral-day-planner__center-title");
    title.setAttribute("x", String(model.geometry.center.x));
    title.setAttribute("y", String(model.geometry.center.y - 3));
    title.textContent = model.title;
    center.append(title);
    let centerTimeEl: SVGTextElement | undefined;
    if (model.centerTime) {
      const time = svgElement(document, "text", "spiral-day-planner__center-time");
      time.setAttribute("x", String(model.geometry.center.x));
      time.setAttribute("y", String(model.geometry.center.y + 15));
      time.textContent = model.centerTime;
      centerTimeEl = time;
      center.append(time);
    }
    svg.append(center);
    if (this.#controls.debugControl && this.#controls.state.debugEnabled) {
      const debugGeometry = svgElement(document, "g", "spiral-day-planner__debug-geometry");
      debugGeometry.dataset.debugGeometry = "true";
      debugGeometry.setAttribute("aria-hidden", "true");
      const canvasBounds = svgElement(document, "rect", "spiral-day-planner__debug-rectangle");
      canvasBounds.dataset.debugMarker = "canvas-bounds";
      canvasBounds.setAttribute("x", "0.5");
      canvasBounds.setAttribute("y", "0.5");
      canvasBounds.setAttribute("width", String(model.geometry.width - 1));
      canvasBounds.setAttribute("height", String(model.geometry.height - 1));
      const radialBounds = svgElement(document, "rect", "spiral-day-planner__debug-rectangle");
      radialBounds.dataset.debugMarker = "radial-bounds";
      radialBounds.setAttribute("x", String(model.geometry.center.x - model.geometry.outerRadius));
      radialBounds.setAttribute("y", String(model.geometry.center.y - model.geometry.outerRadius));
      radialBounds.setAttribute("width", String(model.geometry.outerRadius * 2));
      radialBounds.setAttribute("height", String(model.geometry.outerRadius * 2));
      const guideCircle = svgElement(document, "circle", "spiral-day-planner__debug-guide-circle");
      guideCircle.dataset.debugMarker = "guide-circle";
      guideCircle.setAttribute("cx", String(model.geometry.center.x));
      guideCircle.setAttribute("cy", String(model.geometry.center.y));
      guideCircle.setAttribute("r", String(model.geometry.outerRadius + model.geometry.bandWidth / 2));
      const centerMarker = svgElement(document, "circle", "spiral-day-planner__debug-center-marker");
      centerMarker.dataset.debugMarker = "center";
      centerMarker.setAttribute("cx", String(model.geometry.center.x));
      centerMarker.setAttribute("cy", String(model.geometry.center.y));
      centerMarker.setAttribute("r", "7");
      debugGeometry.append(canvasBounds, radialBounds, guideCircle, centerMarker);
      svg.append(debugGeometry);
    }
    return {
      svg,
      pomoLayer,
      displayPomoState,
      displayFixedEvents,
      needleEl,
      elapsedEl,
      centerTimeEl,
      innerLayer,
      innerLayerCleanup,
      innerLegend,
      itemTargets,
      labelTargets,
    };
  }

  #fullSpiralPath(model: PlannerSpiralModel): string {
    const { startMinutes, endMinutes } = model.geometry.bounds;
    const start = spiralBandPath(startMinutes, endMinutes, model.geometry);
    return start;
  }

  #renderTimelineTarget(
    item: PlannerTimelineItem,
    mode: PlannerSpiralModel["mode"],
    projection: RuntimePlanProjection,
    lookupMaps: RenderLookupMaps,
    v2Snapshot?: PlannerV2Snapshot,
  ): SVGGElement {
    const group = svgElement(this.#root.ownerDocument, "g", "spiral-day-planner__target spiral-day-planner__item");
    group.dataset.tone = item.tone;
    group.dataset.conflict = String(item.conflict);
    group.dataset.current = String(item.current);
    group.dataset.past = String(item.past);
    const path = svgElement(this.#root.ownerDocument, "path", "spiral-day-planner__item-path");
    path.setAttribute("d", item.path);
    group.append(path);
    if (item.progressPercent > 0 && !item.completed) {
      const progress = svgElement(this.#root.ownerDocument, "path", "spiral-day-planner__progress");
      progress.setAttribute("d", item.path);
      progress.style.fill = `url(\"#${this.#patternIds.dots}\")`;
      group.append(progress);
    }
    const accessibleName = timelineAccessibleName(this.#messages, item);
    const title = svgElement(this.#root.ownerDocument, "title");
    title.textContent = accessibleName;
    group.append(title);
    if (mode === "wide") {
      group.setAttribute("focusable", "true");
      group.dataset.plannerFocusKey = `slice-${item.id}`;
      if (item.current) group.setAttribute("aria-current", "true");
      this.#bindProgressTarget(group, item, projection, lookupMaps);
      this.#bindTooltip(group, timelineTooltipText(this.#messages, item));
    } else {
      group.setAttribute("aria-hidden", "true");
    }
    if (this.#v2 && v2Snapshot) {
      const sourceItem = lookupMaps.sourceItemByOrder.get(item.sourceOrder);
      const matchedTask =
        (sourceItem?.source.blockId ? lookupMaps.v2TaskByBlockId.get(sourceItem.source.blockId) : undefined)
        ?? (sourceItem
          ? lookupMaps.v2TaskByPathLine.get(`${sourceItem.source.path}\0${sourceItem.source.sourceOrder}`)
          : undefined)
        ?? lookupMaps.v2TaskByTitle.get(item.title);
      if (matchedTask) {
        const statusMeta = V2_STATUS_META[matchedTask.status];
        group.dataset.v2Status = matchedTask.status;
        group.dataset.v2Tone = statusMeta.cssTone;
        // Preserve the distinct urgent coral/red arc color for open [#A] mainline tasks.
        if (!(item.tone === "urgent" && matchedTask.status === "TODO")) {
          path.style.fill = `var(${statusMeta.spiralColorVar})`;
        }
        if (this.#v2.onJumpToLine) {
          const onDblClick = (): void => {
            void this.#v2?.onJumpToLine?.(matchedTask.path, matchedTask.lineNumber);
          };
          group.addEventListener("dblclick", onDblClick);
          this.#renderCleanups.push(() => group.removeEventListener("dblclick", onDblClick));
        }
        if (this.#v2.onTaskAction) {
          let closeMenu: (() => void) | undefined;
          const onContextMenu = (event: MouseEvent): void => {
            event.preventDefault();
            closeMenu?.();
            closeMenu = openTaskContextMenu(
              this.#root.ownerDocument,
              { x: event.clientX, y: event.clientY },
              matchedTask,
              v2Snapshot.pomodoroState.active,
              this.#messages,
              (action) => void this.#v2?.onTaskAction?.(action),
              () => {
                closeMenu = undefined;
              },
            );
          };
          group.addEventListener("contextmenu", onContextMenu);
          this.#renderCleanups.push(() => {
            closeMenu?.();
            group.removeEventListener("contextmenu", onContextMenu);
          });
        }
      }
    }
    return group;
  }

  #bindProgressTarget(
    target: HTMLElement | SVGElement,
    item: PlannerTimelineItem,
    projection: RuntimePlanProjection,
    lookupMaps: RenderLookupMaps,
  ): void {
    const source = lookupMaps.sourceItemByOrder.get(item.sourceOrder);
    if (source) target.dataset.itemId = source.source.blockId ?? item.id;
    if (!source || !this.#onProgressIntent) {
      target.setAttribute("role", "img");
      target.setAttribute("tabindex", "0");
      return;
    }
    const progressTarget = (): PlannerProgressTarget => Object.freeze({
      authoritative: true,
      blockId: source.source.blockId,
      dayRelation: projection.day.relation,
      executionEligible: source.executionEligible,
      itemId: source.source.blockId ?? item.id,
      kind: source.kind,
      path: source.source.path,
      progress: Object.freeze({
        present: "unknown" as const,
        projectedPercent: source.progressPercent,
      }),
      sourceOrder: source.sourceOrder,
      status: source.status,
      title: source.label,
    });
    this.#renderCleanups.push(bindPlannerProgressTarget(
      target,
      progressTarget,
      (dispatch) => {
        this.#live.announce(this.#messages.t("planner", "announcement.progressPending", {
          title: dispatch.target.title,
        }));
        try {
          const result = this.#onProgressIntent?.(dispatch.intent);
          if (result && "catch" in result) {
            void result.catch(() => {
              this.#live.announce(this.#messages.t("planner", "status.errorDetail"), "assertive");
            });
          }
        } catch {
          this.#live.announce(this.#messages.t("planner", "status.errorDetail"), "assertive");
        }
      },
    ));
  }

  #bindTooltip(target: SVGElement, text: string, companion?: SVGElement): void {
    if (!this.#layout.mountHoverSurface) return;
    const tooltip = element(this.#root.ownerDocument, "div", "spiral-day-planner__tooltip");
    const tooltipId = allocatePlannerTooltipId(this.#root.ownerDocument);
    try {
      tooltip.id = tooltipId.id;
      this.#root.ownerDocument.body.append(tooltip);
    } finally {
      tooltipId.release();
    }
    const emphasize = (): void => {
      companion?.classList.add("is-emphasized");
      target.classList.add("is-emphasized");
    };
    const deemphasize = (): void => {
      companion?.classList.remove("is-emphasized");
      target.classList.remove("is-emphasized");
    };
    target.addEventListener("mouseenter", emphasize);
    target.addEventListener("mouseleave", deemphasize);
    target.addEventListener("focus", emphasize);
    target.addEventListener("blur", deemphasize);
    const unbindTooltip = bindPlannerTooltip(target, tooltip, text);
    this.#renderCleanups.push(() => {
      unbindTooltip();
      target.removeEventListener("mouseenter", emphasize);
      target.removeEventListener("mouseleave", deemphasize);
      target.removeEventListener("focus", emphasize);
      target.removeEventListener("blur", deemphasize);
      deemphasize();
      tooltip.remove();
    });
  }

  #startPlayback(): void {
    this.#playback.start(this.#context.bounds);
  }
}

export function mountPlannerSurface(
  root: HTMLElement,
  runtime: PlannerRuntimePort,
  context: PlannerViewContext,
  options: PlannerSurfaceOptions = {},
): PlannerSurface {
  return new PlannerSurfaceController(root, runtime, context, options);
}
