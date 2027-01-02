import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import type { MarkdownPostProcessor } from "obsidian";
import {
  decodeSessionDragPayload,
  encodeTaskDragPayload,
  SPIRAL_SESSION_DRAG_MIME,
  SPIRAL_TASK_DRAG_MIME,
  type SessionDragPayload,
  type TaskDragPayload,
} from "../adapters/drag-drop-bridge";
import type { DispatchJobRecord } from "../agent-deck/dispatch/acp-dispatcher";
import type { DeduplicatedSession } from "../core/dedup";
import { parseV2ListLine } from "../core/grammar-v2";
import { computeTokenCylinders, formatMetricTokens, resolveTaskSessions } from "../core/metrics";
import { V2_STATUS_META } from "../core/task-state";
import type { JournalDocument, JournalTaskNode, TaskPriority, V2TaskStatus } from "../core/v2-types";
import { enWave2aInline } from "../i18n/locales/en/wave2a";
import { zhCNWave2aInline } from "../i18n/locales/zh-CN/wave2a";
import { createMessages, defineLocaleNamespace } from "../i18n/resolver";
import { normalizeLocale, type MessageArguments, type SupportedLocale } from "../i18n/types";
import { kanbanNamespace, type KanbanMessages } from "./fractal-kanban";
import { parseJournalDocumentCached } from "../workspace/journal-parser";
import {
  createJournalDocField,
  refreshJournalWidgetsEffect,
  setJournalPathEffect,
} from "./journal-doc-field";

export const refreshInlineWidgetsEffect = StateEffect.define<void>();

const wave2aInlineNamespace = defineLocaleNamespace("wave2aInline", enWave2aInline, zhCNWave2aInline);
type Wave2aInlineCatalog = typeof enWave2aInline;
interface Wave2aInlineMessages {
  t<Key extends keyof Wave2aInlineCatalog>(
    namespace: "wave2aInline",
    key: Key,
    ...arguments_: MessageArguments<Wave2aInlineCatalog[Key]>
  ): string;
}

const INLINE_WAVE2A_CACHE = new Map<SupportedLocale, Wave2aInlineMessages>();

function inlineWave2aMessages(locale?: string): Wave2aInlineMessages {
  const normalized = normalizeLocale(locale ?? "zh-CN");
  let cached = INLINE_WAVE2A_CACHE.get(normalized);
  if (!cached) {
    cached = createMessages({
      locale: normalized,
      namespaces: { wave2aInline: wave2aInlineNamespace },
    }) as unknown as Wave2aInlineMessages;
    INLINE_WAVE2A_CACHE.set(normalized, cached);
  }
  return cached;
}

export type InlineProgressStripKind =
  | "steps"
  | "budget"
  | "indeterminate"
  | "review"
  | "waiting"
  | "hitlimit"
  | "failed"
  | "job";

export type InlineProgressStripStatus = "running" | "waiting-reply" | "hitlimit" | "review" | "failed";

export interface InlineProgressSubagentBadge {
  readonly sessionId: string;
  readonly title: string;
  readonly status: string;
}

export interface InlineProgressStripModel {
  readonly lineNumber: number;
  readonly text: string;
  readonly status: InlineProgressStripStatus;
  readonly badgeLabel: string;
  readonly step: string;
  readonly tokens?: number;
  readonly cylinders: number;
  readonly hoverBreakdown: string;
  readonly jobId?: string;
  readonly canCancel: boolean;
  readonly canRetry: boolean;
  readonly canDismiss: boolean;
  readonly kind?: InlineProgressStripKind;
  readonly bar?: string;
  readonly percentText?: string;
  readonly counterText?: string;
  readonly statusText?: string;
  readonly actionText?: string;
  readonly overrunMinutes?: number;
  readonly subagents?: readonly InlineProgressSubagentBadge[];
  readonly aggregateTokens?: number;
}

const PROGRESS_BAR_WIDTH = 14;

/**
 * Renders a fixed-width ASCII bar (`[######--------]`) so percentages and counters never jitter.
 */
export function formatProgressBar(percent: number, width = PROGRESS_BAR_WIDTH): string {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const filled = Math.max(0, Math.min(width, Math.round((clamped / 100) * width)));
  return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
}

export const PRIMARY_TASK_STATUSES: readonly V2TaskStatus[] = Object.freeze([
  "TODO",
  "DOING",
  "DELEGATED",
  "NEEDOK?",
  "HITLIMIT",
  "TOREVIEW",
  "DONE",
]);

export interface AgentDeckSessionHref {
  readonly provider?: string;
  readonly sessionId: string;
}

/**
 * Parses `agent-deck://session/<id>` and `agent-deck://session/<provider>/<id>` links.
 */
export function parseAgentDeckSessionHref(href: string): AgentDeckSessionHref | undefined {
  const match = /^agent-deck:\/\/session\/([^/?#\s]+)(?:\/([^/?#\s]+))?\/?$/i.exec(href.trim());
  if (!match?.[1]) return undefined;
  let first: string;
  let second: string | undefined;
  try {
    first = decodeURIComponent(match[1]);
    second = match[2] === undefined ? undefined : decodeURIComponent(match[2]);
  } catch {
    return undefined;
  }
  return second === undefined
    ? Object.freeze({ sessionId: first })
    : Object.freeze({ provider: first, sessionId: second });
}

export interface SessionLinkClickEvent {
  readonly target?: unknown;
  readonly defaultPrevented?: boolean;
  readonly button?: number;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

/**
 * Intercepts a plain left click on an `agent-deck://session/...` anchor and routes it to
 * `onOpenSessionLink`, leaving modified clicks to Obsidian's default behavior.
 */
export function interceptAgentDeckSessionLink(
  event: SessionLinkClickEvent,
  onOpenSessionLink?: (sessionId: string) => void,
): boolean {
  if (!onOpenSessionLink) return false;
  if (event.defaultPrevented) return false;
  if (event.button !== undefined && event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const target = event.target as {
    closest?: (selector: string) => { getAttribute?: (name: string) => string | null } | null;
  } | null | undefined;
  const anchor = target?.closest?.("a[href]");
  const href = anchor?.getAttribute?.("href") ?? undefined;
  if (!href) return false;
  const parsed = parseAgentDeckSessionHref(href);
  if (!parsed) return false;
  event.preventDefault();
  event.stopPropagation();
  onOpenSessionLink(parsed.sessionId);
  return true;
}

const LIVE_PREVIEW_LINK_SPAN_SELECTOR = "span.cm-underline, span.cm-link, span.cm-url";
const AGENT_DECK_MARKDOWN_LINK_RE = /\[[^\]]*\]\((agent-deck:\/\/session\/[^)\s]+)\)/g;
const LIVE_PREVIEW_MARKDOWN_LINK_RE = /\[\[[^\]]*\]\]|\[[^\]]*\]\([^)]*\)/g;

/**
 * Live Preview renders Markdown links as CM6 `span.cm-underline`/`cm-link`/`cm-url` tokens with
 * no `<a href>`. This intercepts a plain click by resolving the clicked document offset back to
 * the `[...](agent-deck://session/...)` link covering that offset (or on that line).
 */
export function interceptLivePreviewSessionLink(
  event: SessionLinkClickEvent & Readonly<{ clientX?: number; clientY?: number }>,
  view: Readonly<{
    state?: { doc: { lines: number; lineAt(pos: number): { number: number; from: number; text: string } } };
    posAtCoords?: (coords: Readonly<{ x: number; y: number }>) => number | null;
    posAtDOM?: (node: Node, offset?: number) => number;
  }>,
  onOpenSessionLink?: (sessionId: string) => void,
): boolean {
  if (!onOpenSessionLink) return false;
  if (event.defaultPrevented) return false;
  if (event.button !== undefined && event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const target = event.target as {
    closest?: (selector: string) => { textContent?: string | null } | null;
  } | null | undefined;
  const span = target?.closest?.(LIVE_PREVIEW_LINK_SPAN_SELECTOR);
  if (!span) return false;
  const doc = view.state?.doc;
  if (!doc) return false;

  let pos: number | null | undefined;
  if (view.posAtCoords) {
    pos = view.posAtCoords({ x: event.clientX ?? 0, y: event.clientY ?? 0 });
  }
  if ((pos === null || pos === undefined) && view.posAtDOM) {
    try {
      pos = view.posAtDOM(span as unknown as Node, 0);
    } catch {
      pos = undefined;
    }
  }
  if (pos === null || pos === undefined) return false;
  const line = doc.lineAt(pos);
  const column = Math.max(0, pos - line.from);

  let covering: AgentDeckSessionHref | undefined;
  const agentLinks: Array<{
    readonly parsed: AgentDeckSessionHref;
    readonly start: number;
    readonly end: number;
    readonly label: string;
  }> = [];
  for (const match of line.text.matchAll(AGENT_DECK_MARKDOWN_LINK_RE)) {
    const href = match[1];
    const parsed = href ? parseAgentDeckSessionHref(href) : undefined;
    if (!parsed) continue;
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const labelEnd = match[0].indexOf("](");
    agentLinks.push({
      parsed,
      start,
      end,
      label: labelEnd > 0 ? match[0].slice(1, labelEnd) : "",
    });
    if (column >= start && column <= end) covering = parsed;
  }
  // Never route a click that lands inside a different Markdown link or wikilink on the same line.
  if (!covering) {
    for (const match of line.text.matchAll(LIVE_PREVIEW_MARKDOWN_LINK_RE)) {
      const start = match.index ?? 0;
      if (column >= start && column <= start + match[0].length) return false;
    }
  }
  const clickedText = typeof span.textContent === "string" ? span.textContent.trim() : "";
  const resolved = covering
    ?? (clickedText.length > 0
      ? agentLinks.find((link) => link.label.trim() === clickedText)?.parsed
      : undefined);
  if (!resolved) return false;
  event.preventDefault();
  event.stopPropagation();
  onOpenSessionLink(resolved.sessionId);
  return true;
}

/**
 * Reading View renders `agent-deck://session/...` as a real anchor. A delegated click handler on
 * the rendered section routes it to the Deck without registering any plugin-global listener.
 */
export function attachReadingViewSessionLinkHandler(
  element: HTMLElement,
  onOpenSessionLink?: (sessionId: string) => void,
): void {
  if (!onOpenSessionLink) return;
  const withMarker = element as HTMLElement & { dataset?: DOMStringMap };
  if (withMarker.dataset?.sdSessionLinkHandler === "1") return;
  if (withMarker.dataset) withMarker.dataset.sdSessionLinkHandler = "1";
  element.addEventListener("click", (event) => {
    const mouse = event as MouseEvent;
    if (mouse.defaultPrevented) return;
    if (typeof mouse.button === "number" && mouse.button !== 0) return;
    if (mouse.metaKey || mouse.ctrlKey || mouse.shiftKey || mouse.altKey) return;
    const target = mouse.target as {
      closest?: (selector: string) => {
        getAttribute?: (name: string) => string | null;
        dataset?: { href?: string };
      } | null;
    } | null;
    const anchor = target?.closest?.("a[href], a[data-href]");
    const href = anchor?.getAttribute?.("href") ?? anchor?.dataset?.href ?? undefined;
    if (!href) return;
    const parsed = parseAgentDeckSessionHref(href);
    if (!parsed) return;
    event.preventDefault();
    event.stopPropagation();
    onOpenSessionLink(parsed.sessionId);
  });
}

export interface DropTargetLineState {
  readonly lineNumber: number;
  readonly altKey: boolean;
  readonly locale?: SupportedLocale;
}

export const setDropTargetLineEffect = StateEffect.define<DropTargetLineState | null>();

const dropTargetLineDecoration = Decoration.line({ class: "spiral-day-cm-drop-target" });

/**
 * CM6 `StateField` highlighting the hovered editor line during a session drag-over (Scene 05).
 */
export const dropTargetLineField = StateField.define<DropTargetLineState | null>({
  create() {
    return null;
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDropTargetLineEffect)) return effect.value;
    }
    if (tr.docChanged && value) {
      const lineNumber = Math.min(value.lineNumber, Math.max(0, tr.state.doc.lines - 1));
      return { lineNumber, altKey: value.altKey, ...(value.locale ? { locale: value.locale } : {}) };
    }
    return value;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (value) => (view) => {
      if (!value) return Decoration.none;
      const state = view.state;
      const oneBased = value.lineNumber + 1;
      if (oneBased < 1 || oneBased > state.doc.lines) return Decoration.none;
      const line = state.doc.line(oneBased);
      const messages = inlineWave2aMessages(value.locale ?? "zh-CN");
      const label = value.altKey
        ? messages.t("wave2aInline", "dropNest")
        : messages.t("wave2aInline", "dropMerge");
      return Decoration.set([
        dropTargetLineDecoration.range(line.from),
        Decoration.widget({
          widget: new DropTargetPillWidget(label, value.altKey),
          side: 4,
        }).range(line.to),
      ]);
    }),
});

const METADATA_CHILD_LINE_RE =
  /^[-+*][ \t]+(?:⏱|🔗|✍️|⬆️|❓|🤖|…[ \t]+已折叠|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,4}[ \t]|!\[\[|LOGBOOK::|CLOCK:)/i;

const TRAILING_BLOCK_ID_RE = /[ \t]+\^[A-Za-z0-9-]+$/;

export function nextCycledTaskStatus(current: V2TaskStatus): V2TaskStatus {
  if (current === "TODO") return "DOING";
  if (current === "DOING") return "TOREVIEW";
  if (current === "TOREVIEW") return "DONE";
  if (current === "DONE" || current === "SUSPENDED" || current === "CANCELLED") return "TODO";
  return "DOING";
}

function isSourceMode(state: EditorState, livePreviewField?: StateField<boolean>): boolean {
  if (!livePreviewField) return false;
  return state.field(livePreviewField, false) === false;
}

function stripBadgeLabel(
  m: KanbanMessages,
  status: "running" | "waiting-reply" | "review" | "failed",
): string {
  if (status === "running") return m.t("kanban", "inline.badgeRunning");
  if (status === "waiting-reply") return m.t("kanban", "inline.badgeWaiting");
  if (status === "review") return m.t("kanban", "inline.badgeReview");
  return m.t("kanban", "inline.badgeError");
}

export interface InlineLineDecorationModel {
  readonly lineNumber: number;
  readonly status?: V2TaskStatus;
  readonly statusTone?: string;
  readonly statusIcon?: string;
  readonly priority?: TaskPriority;
  readonly title: string;
  readonly blockId?: string;
  readonly showDispatchHandle: boolean;
  readonly isWritebackLine: boolean;
  readonly progressStrip?: InlineProgressStripModel;
}

const INLINE_MESSAGES_CACHE = new Map<SupportedLocale, KanbanMessages>();

function inlineMessages(locale?: string): KanbanMessages {
  const normalized = normalizeLocale(locale ?? "zh-CN");
  let cached = INLINE_MESSAGES_CACHE.get(normalized);
  if (!cached) {
    cached = createMessages({
      locale: normalized,
      namespaces: { kanban: kanbanNamespace },
    }) as unknown as KanbanMessages;
    INLINE_MESSAGES_CACHE.set(normalized, cached);
  }
  return cached;
}

function formatAsciiProgressStripWithMessages(
  m: KanbanMessages,
  status: "running" | "waiting-reply" | "review" | "failed",
  step: string,
  tokens?: number,
  cylinders = 0,
): string {
  const cleanStep = step.trim() || m.t("kanban", "inline.runningDefault");
  const bar =
    status === "running"
      ? m.t("kanban", "inline.stripRunning")
      : status === "waiting-reply"
        ? m.t("kanban", "inline.stripWaiting")
        : status === "review"
          ? m.t("kanban", "inline.stripReview")
          : m.t("kanban", "inline.stripError");
  const tokenPart = tokens !== undefined && tokens > 0
    ? `   ${formatMetricTokens(tokens, m.t("kanban", "inline.usageUnavailable"))}${cylinders > 0 ? ` ${"🛢".repeat(Math.min(5, cylinders))}` : ""}`
    : "";
  return `${bar} · ${cleanStep}${tokenPart}`;
}

/**
 * Formats the live single-line ASCII progress strip rendered beneath active/delegated tasks (`M01`):
 * e.g. `[  ###  ] 在跑 · 扫描 JSONL 游标   1.4M 🛢🛢`
 */
export function formatAsciiProgressStrip(
  status: "running" | "waiting-reply" | "review" | "failed",
  step: string,
  tokens?: number,
  cylinders = 0,
  locale?: string,
): string {
  return formatAsciiProgressStripWithMessages(inlineMessages(locale), status, step, tokens, cylinders);
}

function walkTasks(
  tasks: readonly JournalTaskNode[],
  visitor: (task: JournalTaskNode) => void,
): void {
  for (const task of tasks) {
    visitor(task);
    if (task.children.length > 0) walkTasks(task.children, visitor);
  }
}

export interface CollectInlineDecorationsOptions {
  readonly activeSessions?: readonly DeduplicatedSession[];
  readonly dispatchJobs?: readonly DispatchJobRecord[];
  readonly activeCursorLine?: number;
  readonly parsedDoc?: JournalDocument;
  readonly locale?: string;
  readonly nowMinutes?: number;
}

function currentMinutesOfDay(): number {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

function isLiveSession(session: DeduplicatedSession): boolean {
  return session.status === "running"
    || session.status === "waiting-reply"
    || session.status === "rate-limited"
    || session.status === "error";
}

function findProgressSnapshot(
  sessions: readonly DeduplicatedSession[],
): { readonly session: DeduplicatedSession; readonly completedSteps: number; readonly totalSteps: number; readonly currentAction?: string; readonly pendingApprovalTool?: string } | undefined {
  let fallback: DeduplicatedSession | undefined;
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    const progress = session.progress;
    if (!progress) continue;
    fallback ??= session;
    const totalSteps = progress.totalSteps ?? 0;
    const completedSteps = Math.max(0, Math.min(totalSteps, progress.completedSteps ?? 0));
    if (totalSteps > 0) {
      return {
        session,
        completedSteps,
        totalSteps,
        ...(progress.currentAction ? { currentAction: progress.currentAction } : {}),
        ...(progress.pendingApprovalTool ? { pendingApprovalTool: progress.pendingApprovalTool } : {}),
      };
    }
  }
  if (!fallback) return undefined;
  const progress = fallback.progress!;
  return {
    session: fallback,
    completedSteps: 0,
    totalSteps: 0,
    ...(progress.currentAction ? { currentAction: progress.currentAction } : {}),
    ...(progress.pendingApprovalTool ? { pendingApprovalTool: progress.pendingApprovalTool } : {}),
  };
}

function minutesSince(startMinutes: number | undefined, nowMinutes: number | undefined): number | undefined {
  if (startMinutes === undefined || nowMinutes === undefined) return undefined;
  if (!Number.isFinite(startMinutes) || !Number.isFinite(nowMinutes)) return undefined;
  return Math.max(0, Math.round(nowMinutes - startMinutes));
}

function subagentBadges(
  subagents: readonly DeduplicatedSession[],
): readonly InlineProgressSubagentBadge[] {
  return Object.freeze(
    subagents.map((session) =>
      Object.freeze({
        sessionId: session.sessionId,
        title: session.title,
        status: session.status,
      }),
    ),
  );
}

function collectTaskInlineModels(
  doc: JournalDocument,
  sessions: readonly DeduplicatedSession[],
  jobs: readonly DispatchJobRecord[],
  m: KanbanMessages,
  locale: string,
  nowMinutes: number | undefined,
): Map<number, InlineLineDecorationModel> {
  const sessionByBlock = new Map<string, DeduplicatedSession>();
  for (let i = 0; i < sessions.length; i += 1) {
    const s = sessions[i]!;
    if (s.boundBlockId && !sessionByBlock.has(s.boundBlockId)) sessionByBlock.set(s.boundBlockId, s);
  }
  const jobByBlock = new Map<string, DispatchJobRecord>();
  for (let i = 0; i < jobs.length; i += 1) {
    const j = jobs[i]!;
    if (j.blockId && !jobByBlock.has(j.blockId)) jobByBlock.set(j.blockId, j);
  }

  const wave2a = inlineWave2aMessages(locale);
  const modelsByLine = new Map<number, InlineLineDecorationModel>();

  walkTasks(doc.tasks, (task) => {
    const meta = V2_STATUS_META[task.status];
    const resolved = resolveTaskSessions(task, sessions);
    const matchedSession =
      resolved.primarySession
      ?? (task.blockId ? sessionByBlock.get(task.blockId) : undefined);
    const matchedJob = task.blockId ? jobByBlock.get(task.blockId) : undefined;
    const aggregateTokens = resolved.aggregatedTokens ?? task.tokens;

    let progressStrip: InlineProgressStripModel | undefined;
    if (
      matchedJob
      && (matchedJob.state === "running"
        || matchedJob.state === "queued"
        || matchedJob.state === "failed"
        || matchedJob.state === "cancelled")
    ) {
      const stripStatus = matchedJob.state === "failed" || matchedJob.state === "cancelled" ? "failed" : "running";
      const step = matchedJob.state === "failed"
        ? (matchedJob.errorReason ?? m.t("kanban", "inline.jobFailed"))
        : matchedJob.state === "cancelled"
          ? m.t("kanban", "inline.jobCancelled")
          : m.t("kanban", "inline.jobRunning", { provider: matchedJob.provider });
      const tokens = aggregateTokens;
      const cylinders = computeTokenCylinders(tokens ?? null);
      const hoverBreakdown = buildHoverBreakdown(matchedSession, tokens, m);
      progressStrip = Object.freeze({
        lineNumber: task.lineNumber,
        text: formatAsciiProgressStripWithMessages(m, stripStatus, step, tokens, cylinders),
        status: stripStatus,
        badgeLabel: stripBadgeLabel(m, stripStatus),
        step,
        ...(tokens !== undefined ? { tokens } : {}),
        cylinders,
        hoverBreakdown,
        jobId: matchedJob.jobId,
        canCancel: matchedJob.state === "running" || matchedJob.state === "queued",
        canRetry: matchedJob.state === "failed" || matchedJob.state === "cancelled",
        canDismiss: matchedJob.state === "failed" || matchedJob.state === "cancelled",
        kind: stripStatus === "failed" ? "failed" : "job",
        ...(stripStatus === "failed" ? {} : { statusText: m.t("kanban", "inline.badgeRunning") }),
        actionText: step,
        ...(aggregateTokens !== undefined ? { aggregateTokens } : {}),
        subagents: subagentBadges(resolved.subagents),
      });
    } else {
      const liveSessions = resolved.matchedSessions.filter(isLiveSession);
      const progress = findProgressSnapshot(liveSessions.length > 0 ? liveSessions : resolved.matchedSessions);
      const lastRound = matchedSession?.rounds[matchedSession.rounds.length - 1];
      const aggregateStatus = resolved.aggregateStatus;
      const waiting = aggregateStatus === "NEEDOK?" || task.status === "NEEDOK?";
      const hitlimit = aggregateStatus === "HITLIMIT" || task.status === "HITLIMIT";
      const review = aggregateStatus === "TOREVIEW" || task.status === "TOREVIEW";
      const hasSessionWork =
        matchedSession !== undefined
        && (matchedSession.status === "running" || matchedSession.status === "waiting-reply" || task.status === "DELEGATED");
      const manualBudget =
        task.status === "DOING"
        && task.estimateMinutes !== undefined
        && task.estimateMinutes > 0;

      if (hasSessionWork || waiting || hitlimit || review || manualBudget) {
        const stripStatus: InlineProgressStripStatus = hitlimit
          ? "hitlimit"
          : waiting
            ? "waiting-reply"
            : review && !hasSessionWork
              ? "review"
              : "running";
        const currentAction =
          progress?.currentAction
          ?? lastRound?.taskSummary
          ?? matchedSession?.title
          ?? task.title;
        const pendingTool = progress?.pendingApprovalTool;
        const tokens = aggregateTokens;
        const cylinders = computeTokenCylinders(tokens ?? null);
        const hoverBreakdown = buildHoverBreakdown(matchedSession, tokens, m);
        const totalSteps = progress?.totalSteps ?? 0;
        const completedSteps = progress?.completedSteps ?? 0;
        const elapsed = minutesSince(task.timeRange?.startMinutes, nowMinutes);
        const estimate = task.estimateMinutes;
        const canUseBudget =
          estimate !== undefined
          && estimate > 0
          && elapsed !== undefined
          && (task.status === "DOING" || task.status === "DELEGATED")
          && totalSteps === 0;

        let kind: InlineProgressStripKind;
        let bar: string | undefined;
        let percentText: string | undefined;
        let counterText: string | undefined;
        let statusText: string | undefined;
        let overrunMinutes: number | undefined;

        if (hitlimit) {
          kind = "hitlimit";
          statusText = "HITLIMIT";
        } else if (waiting) {
          kind = "waiting";
          statusText = pendingTool
            ? wave2a.t("wave2aInline", "waitingApproval", { tool: pendingTool })
            : wave2a.t("wave2aInline", "waitingApprovalGeneric");
          if (totalSteps > 0) {
            const percent = Math.round((completedSteps / totalSteps) * 100);
            bar = formatProgressBar(percent);
            percentText = `${percent}%`;
            counterText = wave2a.t("wave2aInline", "stepCounter", { done: completedSteps, total: totalSteps });
          }
        } else if (totalSteps > 0) {
          kind = "steps";
          const percent = Math.round((completedSteps / totalSteps) * 100);
          bar = formatProgressBar(percent);
          percentText = `${percent}%`;
          counterText = wave2a.t("wave2aInline", "stepCounter", { done: completedSteps, total: totalSteps });
          statusText = m.t("kanban", "inline.badgeRunning");
        } else if (canUseBudget) {
          kind = "budget";
          const overrun = elapsed! - estimate!;
          const percent = Math.min(100, Math.round((elapsed! / estimate!) * 100));
          bar = formatProgressBar(percent);
          percentText = `${percent}%`;
          counterText = wave2a.t("wave2aInline", "budgetCounter", { elapsed: elapsed!, estimate: estimate! });
          statusText = m.t("kanban", "inline.badgeRunning");
          if (overrun > 0) overrunMinutes = overrun;
        } else if (review && !hasSessionWork) {
          kind = "review";
        } else {
          kind = "indeterminate";
          statusText = m.t("kanban", "inline.badgeRunning");
        }

        const legacyStep =
          task.status === "NEEDOK?" && !hasSessionWork
            ? (task.questions[task.questions.length - 1]?.question ?? m.t("kanban", "inline.waitingConfirm"))
            : review && !hasSessionWork
              ? (task.rounds[task.rounds.length - 1]?.conclusion || m.t("kanban", "inline.waitingReview"))
              : currentAction;
        const legacyText = hitlimit
          ? `${wave2a.t("wave2aInline", "hitlimitStrip")} · ${legacyStep}${tokens !== undefined && tokens > 0 ? `   ${formatMetricTokens(tokens, m.t("kanban", "inline.usageUnavailable"))}` : ""}`
          : formatAsciiProgressStripWithMessages(
            m,
            stripStatus === "hitlimit" ? "running" : stripStatus,
            legacyStep,
            tokens,
            cylinders,
          );

        progressStrip = Object.freeze({
          lineNumber: task.lineNumber,
          text: legacyText,
          status: stripStatus,
          badgeLabel: stripStatus === "hitlimit"
            ? wave2a.t("wave2aInline", "hitlimitBadge")
            : stripBadgeLabel(m, stripStatus),
          step: legacyStep,
          ...(tokens !== undefined ? { tokens } : {}),
          cylinders,
          hoverBreakdown,
          canCancel: false,
          canRetry: false,
          canDismiss: false,
          kind,
          ...(bar !== undefined ? { bar } : {}),
          ...(percentText !== undefined ? { percentText } : {}),
          ...(counterText !== undefined ? { counterText } : {}),
          ...(statusText !== undefined ? { statusText } : {}),
          actionText: currentAction,
          ...(overrunMinutes !== undefined ? { overrunMinutes } : {}),
          ...(aggregateTokens !== null && aggregateTokens !== undefined ? { aggregateTokens } : {}),
          subagents: subagentBadges(resolved.subagents),
        });
      }
    }

    modelsByLine.set(
      task.lineNumber,
      Object.freeze({
        lineNumber: task.lineNumber,
        status: task.status,
        statusTone: meta.cssTone,
        statusIcon: meta.icon,
        ...(task.priority ? { priority: task.priority } : {}),
        title: task.title,
        ...(task.blockId ? { blockId: task.blockId } : {}),
        showDispatchHandle: task.status !== "CANCELLED",
        isWritebackLine: false,
        ...(progressStrip ? { progressStrip } : {}),
      }),
    );
  });

  return modelsByLine;
}

/**
 * Pure model extractor for CM6 Live Preview and Reading View inline widgets (`M01`, `M18`):
 * - 10-state colored badges & A/B/C priority squares
 * - Row-end `➤` dispatch/drag handle on task lines, `💬` write-back lines, and active cursor paragraph
 * - Live ASCII progress strip beneath active/delegated/review/failed tasks with hover token breakdown
 */
export function collectInlineDecorationsModel(
  path: string,
  markdown: string,
  options: CollectInlineDecorationsOptions = {},
): readonly InlineLineDecorationModel[] {
  const doc = options.parsedDoc ?? parseJournalDocumentCached(path, markdown);
  const lines = markdown.split(/\r?\n/);
  const sessions = options.activeSessions ?? [];
  const jobs = options.dispatchJobs ?? [];
  const m = inlineMessages(options.locale);
  const modelsByLine = collectTaskInlineModels(
    doc,
    sessions,
    jobs,
    m,
    normalizeLocale(options.locale ?? "zh-CN"),
    options.nowMinutes,
  );

  // Also add row-end `➤` dispatch handle on `💬` write-back lines and active cursor paragraph
  for (let i = 0; i < lines.length; i += 1) {
    if (modelsByLine.has(i)) continue;
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const isWriteback = /^[-+*]\s+💬/.test(trimmed) || trimmed.startsWith("💬");
    const isActiveParagraph =
      options.activeCursorLine === i
      && !/^#{1,6}\s/.test(trimmed)
      && !/^---$/.test(trimmed)
      && !METADATA_CHILD_LINE_RE.test(trimmed);
    if (!isWriteback && !isActiveParagraph) continue;
    modelsByLine.set(
      i,
      Object.freeze({
        lineNumber: i,
        title: trimmed.replace(/^[-+*]\s+/, "").replace(/^💬\s*/, "").trim(),
        showDispatchHandle: true,
        isWritebackLine: isWriteback,
      }),
    );
  }

  return Object.freeze(
    [...modelsByLine.values()].sort((a, b) => a.lineNumber - b.lineNumber),
  );
}

function buildHoverBreakdown(
  session: DeduplicatedSession | undefined,
  totalTokens?: number,
  m: KanbanMessages = inlineMessages(),
): string {
  const unavailable = m.t("kanban", "inline.usageUnavailable");
  const parts: string[] = [];
  if (session?.usage.inputTokens !== undefined) {
    parts.push(m.t("kanban", "inline.usageInput", { value: formatMetricTokens(session.usage.inputTokens, unavailable) }));
  }
  if (session?.usage.outputTokens !== undefined) {
    parts.push(m.t("kanban", "inline.usageOutput", { value: formatMetricTokens(session.usage.outputTokens, unavailable) }));
  }
  if (session?.usage.cacheReadTokens !== undefined) {
    parts.push(m.t("kanban", "inline.usageCache", { value: formatMetricTokens(session.usage.cacheReadTokens, unavailable) }));
  }
  if (parts.length === 0 && totalTokens !== undefined) {
    parts.push(m.t("kanban", "inline.usageTotal", { value: formatMetricTokens(totalTokens, unavailable) }));
  }
  return parts.length > 0 ? parts.join(" · ") : unavailable;
}

export interface InlineWidgetsExtensionDependencies {
  readonly getActiveFilePath: () => string | undefined;
  readonly getActiveSessions: () => readonly DeduplicatedSession[];
  readonly getDispatchJobs: () => readonly DispatchJobRecord[];
  readonly getLocale?: () => string;
  readonly onDispatchLine: (payload: TaskDragPayload, shiftKey?: boolean) => void | Promise<void>;
  readonly onCycleStatus?: (
    path: string,
    lineNumber: number,
    currentStatus: V2TaskStatus,
    nextStatus: V2TaskStatus,
  ) => void | Promise<void>;
  readonly onSelectStatus?: (path: string, lineNumber: number, nextStatus: V2TaskStatus) => void | Promise<void>;
  readonly onCancelJob?: (jobId: string) => void;
  readonly onRetryJob?: (jobId: string) => void | Promise<void>;
  readonly onDismissJob?: (jobId: string) => void;
  readonly onSessionDroppedOnLine?: (
    path: string,
    lineNumber: number,
    session: SessionDragPayload,
    altKey: boolean,
  ) => void | Promise<void>;
  readonly onOpenSessionLink?: (sessionId: string) => void;
  readonly onFocusSession?: (sessionId: string) => void;
  readonly getNowMinutes?: () => number;
  readonly journalDocField?: StateField<JournalDocument>;
  readonly livePreviewField?: StateField<boolean>;
  readonly subscribeExternal?: (onChange: () => void) => () => void;
}

interface StatusMenuHandle {
  close(): void;
}

/** The one floating status menu currently attached to `document.body`, if any. */
let activeStatusMenu: StatusMenuHandle | undefined;

function containsNode(container: { contains?: (node: Node | null) => boolean }, node: Node | null): boolean {
  if (typeof container.contains !== "function") return false;
  try {
    return container.contains(node);
  } catch {
    return false;
  }
}

function viewportDimensions(doc: Document): Readonly<{ width: number; height: number }> {
  const defaultView = (doc as Document & {
    defaultView?: { innerWidth?: number; innerHeight?: number } | null;
  }).defaultView;
  const source = defaultView
    ?? (typeof globalThis === "undefined"
      ? undefined
      : (globalThis as { innerWidth?: number; innerHeight?: number }));
  const width = typeof source?.innerWidth === "number" && Number.isFinite(source.innerWidth)
    ? source.innerWidth
    : 0;
  const height = typeof source?.innerHeight === "number" && Number.isFinite(source.innerHeight)
    ? source.innerHeight
    : 0;
  return Object.freeze({ width, height });
}

/**
 * Opens an anchored, dismissible state picker listing every primary task status (v1.7.1).
 * Returns `undefined` in DOM-less/headless environments so the caller can fall back to cycling.
 */
function openStatusMenu(
  doc: Document,
  anchor: HTMLElement,
  current: V2TaskStatus,
  locale: SupportedLocale,
  onChoose: (status: V2TaskStatus) => void,
  onClose?: () => void,
): StatusMenuHandle | undefined {
  const body = doc.body as HTMLElement | undefined;
  if (!body || typeof body.append !== "function") return undefined;
  const messages = inlineWave2aMessages(locale);

  // Only one floating state picker may exist at a time (badge click, editor teardown, re-open).
  activeStatusMenu?.close();

  const menu = doc.createElement("div");
  menu.className = "spiral-day-cm-state-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", messages.t("wave2aInline", "statusMenuLabel"));

  const items: HTMLButtonElement[] = [];
  let activeIndex = Math.max(0, PRIMARY_TASK_STATUSES.indexOf(current));
  const setActive = (index: number): void => {
    if (items.length === 0) return;
    activeIndex = (index + items.length) % items.length;
    for (let i = 0; i < items.length; i += 1) {
      items[i]!.dataset.active = String(i === activeIndex);
    }
    items[activeIndex]?.focus?.();
  };

  for (const status of PRIMARY_TASK_STATUSES) {
    const meta = V2_STATUS_META[status];
    const item = doc.createElement("button");
    item.type = "button";
    item.className = "spiral-day-cm-state-menu__item";
    item.dataset.status = status;
    item.dataset.tone = meta.cssTone;
    item.setAttribute("role", "menuitem");
    item.setAttribute("aria-checked", String(status === current));
    item.dataset.active = String(status === current);
    item.textContent = `${meta.icon} ${status}`;
    item.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      close();
      onChoose(status);
    });
    items.push(item);
    menu.append(item);
  }

  const hint = doc.createElement("div");
  hint.className = "spiral-day-cm-state-menu__hint";
  hint.textContent = messages.t("wave2aInline", "stateMenuHint");
  menu.append(hint);

  const menuKeydown = (event: Event): void => {
    const key = (event as KeyboardEvent).key;
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      anchor.focus?.();
      return;
    }
    if (key === "ArrowDown") {
      event.preventDefault();
      setActive(activeIndex + 1);
      return;
    }
    if (key === "ArrowUp") {
      event.preventDefault();
      setActive(activeIndex - 1);
      return;
    }
    if (key === "Enter" || key === " ") {
      event.preventDefault();
      items[activeIndex]?.click?.();
    }
  };
  const outside = (event: Event): void => {
    const target = (event as MouseEvent).target as Node | null;
    if (target === (menu as unknown as Node) || containsNode(menu, target)) return;
    close();
  };
  const documentKeydown = (event: Event): void => {
    if ((event as KeyboardEvent).key === "Escape") menuKeydown(event);
  };
  let handle: StatusMenuHandle | undefined;
  const close = (): void => {
    doc.removeEventListener?.("mousedown", outside, true);
    doc.removeEventListener?.("keydown", documentKeydown, true);
    menu.remove?.();
    if (activeStatusMenu === handle) activeStatusMenu = undefined;
    onClose?.();
  };

  menu.addEventListener("keydown", menuKeydown);
  doc.addEventListener?.("mousedown", outside, true);
  doc.addEventListener?.("keydown", documentKeydown, true);
  body.append(menu);

  // Viewport-safe placement: flip above the badge when the menu would overflow the bottom,
  // clamp both axes, and let CSS cap the height with internal scrolling.
  const rect = typeof anchor.getBoundingClientRect === "function" ? anchor.getBoundingClientRect() : undefined;
  if (rect && menu.style) {
    const margin = 8;
    const measuredWidth = typeof menu.offsetWidth === "number" && menu.offsetWidth > 0
      ? menu.offsetWidth
      : 180;
    const measuredHeight = typeof menu.offsetHeight === "number" && menu.offsetHeight > 0
      ? menu.offsetHeight
      : items.length * 28 + 34;
    const viewport = viewportDimensions(doc);
    menu.style.position = "fixed";
    if (viewport.height > 0) {
      const availableHeight = Math.max(120, viewport.height - margin * 2);
      const menuHeight = Math.min(measuredHeight, availableHeight);
      let top = rect.bottom + 4;
      if (top + menuHeight + margin > viewport.height) top = rect.top - menuHeight - 4;
      top = Math.max(margin, Math.min(top, Math.max(margin, viewport.height - menuHeight - margin)));
      menu.style.top = `${Math.round(top)}px`;
    } else {
      menu.style.top = `${Math.round(rect.bottom + 4)}px`;
    }
    let left = rect.left;
    if (viewport.width > 0) {
      left = Math.max(margin, Math.min(left, Math.max(margin, viewport.width - measuredWidth - margin)));
    }
    menu.style.left = `${Math.round(left)}px`;
  }

  setActive(activeIndex);
  handle = { close };
  activeStatusMenu = handle;
  return handle;
}

/**
 * Closes any currently open floating inline status picker and removes its document listeners.
 * Called on plugin unload so no floating DOM or capture listeners survive teardown.
 */
export function closeActiveStatusMenu(): void {
  activeStatusMenu?.close();
  activeStatusMenu = undefined;
}

class StatusBadgeWidget extends WidgetType {
  readonly #path: string;
  readonly #lineNumber: number;
  readonly #status: V2TaskStatus;
  readonly #tone: string;
  readonly #icon: string;
  readonly #priority: TaskPriority | undefined;
  readonly #tooltip: string;
  readonly #locale: SupportedLocale;
  readonly #onCycleStatus: InlineWidgetsExtensionDependencies["onCycleStatus"];
  readonly #onSelectStatus: InlineWidgetsExtensionDependencies["onSelectStatus"];
  #openMenu: StatusMenuHandle | undefined;

  constructor(
    path: string,
    lineNumber: number,
    status: V2TaskStatus,
    tone: string,
    icon: string,
    tooltip: string,
    locale: SupportedLocale,
    priority?: TaskPriority,
    onCycleStatus?: InlineWidgetsExtensionDependencies["onCycleStatus"],
    onSelectStatus?: InlineWidgetsExtensionDependencies["onSelectStatus"],
  ) {
    super();
    this.#path = path;
    this.#lineNumber = lineNumber;
    this.#status = status;
    this.#tone = tone;
    this.#icon = icon;
    this.#tooltip = tooltip;
    this.#locale = locale;
    this.#priority = priority;
    this.#onCycleStatus = onCycleStatus;
    this.#onSelectStatus = onSelectStatus;
  }

  override eq(other: StatusBadgeWidget): boolean {
    return (
      other.#path === this.#path
      && other.#lineNumber === this.#lineNumber
      && other.#status === this.#status
      && other.#tone === this.#tone
      && other.#priority === this.#priority
      && other.#tooltip === this.#tooltip
      && other.#locale === this.#locale
    );
  }

  override ignoreEvent(): boolean {
    return true;
  }

  /** CM6/editor teardown must never leave a floating menu or document listeners behind. */
  override destroy(_dom: HTMLElement): void {
    this.#openMenu?.close();
    this.#openMenu = undefined;
  }

  override toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const wrap = doc.createElement("span");
    wrap.className = "spiral-day-cm-badges";

    const statusBadge = doc.createElement("button");
    statusBadge.type = "button";
    statusBadge.className = "spiral-day-cm-status-badge spiral-day-cm-status-badge--interactive";
    statusBadge.setAttribute("role", "button");
    statusBadge.dataset.tone = this.#tone;
    statusBadge.dataset.status = this.#status;
    statusBadge.title = this.#tooltip;
    statusBadge.setAttribute("aria-label", this.#tooltip);
    statusBadge.textContent = `${this.#icon} ${this.#status}`;

    const applyStatus = (nextStatus: V2TaskStatus): void => {
      if (nextStatus === this.#status) return;
      if (this.#onSelectStatus) {
        void this.#onSelectStatus(this.#path, this.#lineNumber, nextStatus);
        return;
      }
      if (this.#onCycleStatus) {
        void this.#onCycleStatus(this.#path, this.#lineNumber, this.#status, nextStatus);
        return;
      }
      const oneBased = this.#lineNumber + 1;
      if (!view.state || oneBased < 1 || oneBased > view.state.doc.lines) return;
      const line = view.state.doc.line(oneBased);
      const tokenMatch = CM_STATUS_TOKEN_RE.exec(line.text);
      if (!tokenMatch?.[1] || !tokenMatch[2]) return;
      const statusStart = line.from + tokenMatch[1].length;
      if (!line.text.slice(tokenMatch[1].length).startsWith(this.#status)) return;
      view.dispatch({
        changes: {
          from: statusStart,
          to: statusStart + this.#status.length,
          insert: nextStatus,
        },
      });
    };

    const triggerClick = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
      if ((event as MouseEvent).shiftKey) {
        const nextStatus = nextCycledTaskStatus(this.#status);
        if (this.#onCycleStatus) {
          void this.#onCycleStatus(this.#path, this.#lineNumber, this.#status, nextStatus);
          return;
        }
        applyStatus(nextStatus);
        return;
      }
      this.#openMenu?.close();
      let opened: StatusMenuHandle | undefined;
      opened = openStatusMenu(doc, statusBadge, this.#status, this.#locale, applyStatus, () => {
        if (this.#openMenu === opened) this.#openMenu = undefined;
      });
      if (opened) this.#openMenu = opened;
      else applyStatus(nextCycledTaskStatus(this.#status));
    };
    statusBadge.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    statusBadge.addEventListener("click", triggerClick);
    statusBadge.draggable = true;
    attachTaskDragSource(statusBadge, {
      path: this.#path,
      lineNumber: this.#lineNumber,
      title: this.#tooltip,
    }, doc, false);
    wrap.append(statusBadge);

    if (this.#priority) {
      const prio = doc.createElement("span");
      prio.className = "spiral-day-cm-priority-badge";
      prio.dataset.priority = this.#priority;
      prio.textContent = this.#priority;
      wrap.append(prio);
    }

    return wrap;
  }
}

/**
 * Wires `SPIRAL_TASK_DRAG_MIME` onto a task handle with a styled floating capsule drag image.
 */
function attachTaskDragSource(
  handle: HTMLElement,
  payload: TaskDragPayload,
  doc: Document,
  stopPropagation: boolean,
): void {
  handle.draggable = true;
  handle.addEventListener("dragstart", (event) => {
    if (stopPropagation) {
      event.stopPropagation();
    }
    const dragEvent = event as DragEvent;
    const transfer = dragEvent.dataTransfer;
    if (!transfer) return;
    transfer.setData(SPIRAL_TASK_DRAG_MIME, encodeTaskDragPayload(payload));
    transfer.setData("text/plain", payload.title);
    const ghost = doc.createElement("div");
    ghost.className = "spiral-day-cm-drag-ghost";
    ghost.textContent = payload.title;
    ghost.setAttribute("aria-hidden", "true");
    const body = doc.body as HTMLElement | undefined;
    if (body && typeof body.append === "function") {
      body.append(ghost);
      try {
        transfer.setDragImage?.(ghost, 14, 14);
      } catch {
        // Headless or unsupported engines simply skip the custom drag image.
      }
    }
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      ghost.remove?.();
    };
    handle.addEventListener("dragend", cleanup, { once: true });
    if (typeof setTimeout === "function") setTimeout(cleanup, 0);
  });
}

class DispatchHandleWidget extends WidgetType {
  readonly #payload: TaskDragPayload;
  readonly #onDispatch: (payload: TaskDragPayload, shiftKey?: boolean) => void | Promise<void>;
  readonly #title: string;
  readonly #ariaLabel: string;

  constructor(
    payload: TaskDragPayload,
    onDispatch: (payload: TaskDragPayload, shiftKey?: boolean) => void | Promise<void>,
    title: string,
    ariaLabel: string,
  ) {
    super();
    this.#payload = payload;
    this.#onDispatch = onDispatch;
    this.#title = title;
    this.#ariaLabel = ariaLabel;
  }

  override eq(other: DispatchHandleWidget): boolean {
    return (
      other.#payload.path === this.#payload.path
      && other.#payload.lineNumber === this.#payload.lineNumber
      && other.#payload.title === this.#payload.title
      && other.#payload.blockId === this.#payload.blockId
      && other.#title === this.#title
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "spiral-day-cm-dispatch-handle";
    btn.textContent = "➤";
    btn.title = this.#title;
    btn.setAttribute("aria-label", this.#ariaLabel);
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.#onDispatch(this.#payload, event.shiftKey);
    });
    attachTaskDragSource(btn, this.#payload, doc, true);
    return btn;
  }
}

/**
 * Hover-revealed left drag grip so the whole task line can be dragged onto an Agent card (Scene 03).
 */
class TaskDragGripWidget extends WidgetType {
  readonly #payload: TaskDragPayload;
  readonly #title: string;

  constructor(payload: TaskDragPayload, title: string) {
    super();
    this.#payload = payload;
    this.#title = title;
  }

  override eq(other: TaskDragGripWidget): boolean {
    return (
      other.#payload.path === this.#payload.path
      && other.#payload.lineNumber === this.#payload.lineNumber
      && other.#payload.title === this.#payload.title
      && other.#payload.blockId === this.#payload.blockId
      && other.#title === this.#title
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const grip = doc.createElement("span");
    grip.className = "spiral-day-cm-drag-grip";
    grip.textContent = "⠿";
    grip.title = this.#title;
    grip.setAttribute("aria-label", this.#title);
    grip.setAttribute("role", "button");
    attachTaskDragSource(grip, this.#payload, doc, true);
    return grip;
  }
}

class DropTargetPillWidget extends WidgetType {
  readonly #label: string;
  readonly #altKey: boolean;

  constructor(label: string, altKey: boolean) {
    super();
    this.#label = label;
    this.#altKey = altKey;
  }

  override eq(other: DropTargetPillWidget): boolean {
    return other.#label === this.#label && other.#altKey === this.#altKey;
  }

  override toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const pill = doc.createElement("span");
    pill.className = "spiral-day-cm-drop-pill";
    pill.dataset.altKey = String(this.#altKey);
    pill.textContent = this.#label;
    return pill;
  }
}

class ProgressStripWidget extends WidgetType {
  readonly #strip: InlineProgressStripModel;
  readonly #cancelLabel: string;
  readonly #retryLabel: string;
  readonly #dismissLabel: string;
  readonly #locale: SupportedLocale;
  readonly #onCancel: ((jobId: string) => void) | undefined;
  readonly #onRetry: ((jobId: string) => void | Promise<void>) | undefined;
  readonly #onDismiss: ((jobId: string) => void) | undefined;
  readonly #onFocusSession: ((sessionId: string) => void) | undefined;

  constructor(
    strip: InlineProgressStripModel,
    cancelLabel: string,
    retryLabel: string,
    dismissLabel: string,
    locale: SupportedLocale,
    onCancel?: (jobId: string) => void,
    onRetry?: (jobId: string) => void | Promise<void>,
    onDismiss?: (jobId: string) => void,
    onFocusSession?: (sessionId: string) => void,
  ) {
    super();
    this.#strip = strip;
    this.#cancelLabel = cancelLabel;
    this.#retryLabel = retryLabel;
    this.#dismissLabel = dismissLabel;
    this.#locale = locale;
    this.#onCancel = onCancel;
    this.#onRetry = onRetry;
    this.#onDismiss = onDismiss;
    this.#onFocusSession = onFocusSession;
  }

  #subagentSignature(): string {
    return (this.#strip.subagents ?? []).map((s) => `${s.sessionId}:${s.title}:${s.status}`).join("|");
  }

  override eq(other: ProgressStripWidget): boolean {
    return (
      other.#strip.text === this.#strip.text
      && other.#strip.status === this.#strip.status
      && other.#strip.jobId === this.#strip.jobId
      && other.#strip.hoverBreakdown === this.#strip.hoverBreakdown
      && other.#strip.kind === this.#strip.kind
      && other.#strip.bar === this.#strip.bar
      && other.#strip.percentText === this.#strip.percentText
      && other.#strip.counterText === this.#strip.counterText
      && other.#strip.statusText === this.#strip.statusText
      && other.#strip.actionText === this.#strip.actionText
      && other.#strip.overrunMinutes === this.#strip.overrunMinutes
      && other.#strip.tokens === this.#strip.tokens
      && other.#subagentSignature() === this.#subagentSignature()
      && other.#cancelLabel === this.#cancelLabel
      && other.#retryLabel === this.#retryLabel
      && other.#dismissLabel === this.#dismissLabel
      && other.#locale === this.#locale
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const messages = inlineWave2aMessages(this.#locale);
    const bar = doc.createElement("div");
    bar.className = "spiral-day-cm-progress-strip";
    bar.dataset.status = this.#strip.status;
    if (this.#strip.kind) bar.dataset.kind = this.#strip.kind;
    if (this.#strip.overrunMinutes !== undefined) bar.dataset.overrun = "true";
    bar.title = this.#strip.hoverBreakdown;

    const inner = doc.createElement("div");
    inner.className = "spiral-day-cm-progress-strip__inner";

    const pill = doc.createElement("span");
    pill.className = "spiral-day-cm-progress-pill";
    pill.dataset.status = this.#strip.status;
    const dot = doc.createElement("span");
    dot.className = "spiral-day-cm-progress-dot";
    dot.setAttribute("aria-hidden", "true");
    const label = doc.createElement("span");
    label.textContent = this.#strip.badgeLabel;
    pill.append(dot, label);
    inner.append(pill);

    if (this.#strip.bar) {
      const barEl = doc.createElement("span");
      barEl.className = "spiral-day-cm-progress-bar";
      barEl.dataset.kind = this.#strip.kind ?? "indeterminate";
      barEl.textContent = this.#strip.bar;
      barEl.setAttribute("aria-hidden", "true");
      inner.append(barEl);
    } else if (this.#strip.kind === "indeterminate" || this.#strip.kind === "job") {
      const shimmer = doc.createElement("span");
      shimmer.className = "spiral-day-cm-progress-bar spiral-day-cm-progress-bar--indeterminate";
      shimmer.dataset.kind = "indeterminate";
      shimmer.textContent = "[   ###   ]";
      shimmer.setAttribute("aria-hidden", "true");
      inner.append(shimmer);
    }

    if (this.#strip.percentText) {
      const percentEl = doc.createElement("span");
      percentEl.className = "spiral-day-cm-progress-percent";
      percentEl.textContent = this.#strip.percentText;
      inner.append(percentEl);
    }

    if (this.#strip.counterText) {
      const counterEl = doc.createElement("span");
      counterEl.className = "spiral-day-cm-progress-counter";
      counterEl.textContent = this.#strip.counterText;
      inner.append(counterEl);
    }

    if (this.#strip.statusText && this.#strip.statusText !== this.#strip.badgeLabel) {
      const statusEl = doc.createElement("span");
      statusEl.className = "spiral-day-cm-progress-status";
      statusEl.textContent = this.#strip.statusText;
      inner.append(statusEl);
    }

    const stepEl = doc.createElement("span");
    stepEl.className = "spiral-day-cm-progress-step";
    stepEl.textContent = this.#strip.actionText ?? this.#strip.step;
    inner.append(stepEl);

    if (this.#strip.overrunMinutes !== undefined) {
      const overrunEl = doc.createElement("span");
      overrunEl.className = "spiral-day-cm-progress-overrun";
      overrunEl.textContent = `· ${messages.t("wave2aInline", "budgetOverrun", { minutes: this.#strip.overrunMinutes })}`;
      inner.append(overrunEl);
    }

    const meter = doc.createElement("span");
    meter.className = "spiral-day-cm-progress-meter";
    let hasMeter = false;

    const subagents = this.#strip.subagents ?? [];
    for (const subagent of subagents) {
      const badge = doc.createElement("button");
      badge.type = "button";
      badge.className = "spiral-day-cm-subagent-badge";
      badge.dataset.subagentId = subagent.sessionId;
      badge.dataset.subagentStatus = subagent.status;
      badge.textContent = "🤖";
      badge.title = messages.t("wave2aInline", "subagentBadgeLabel", {
        title: subagent.title,
        status: subagent.status,
      });
      badge.setAttribute("aria-label", badge.title);
      badge.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.#onFocusSession?.(subagent.sessionId);
      });
      meter.append(badge);
      hasMeter = true;
    }

    const tokenValue = this.#strip.aggregateTokens ?? this.#strip.tokens;
    if (tokenValue !== undefined && tokenValue > 0) {
      const tokEl = doc.createElement("span");
      tokEl.className = "spiral-day-cm-progress-tokens";
      tokEl.textContent = formatMetricTokens(tokenValue);
      meter.append(tokEl);
      hasMeter = true;
    }

    if (this.#strip.cylinders > 0) {
      const cylindersEl = doc.createElement("span");
      cylindersEl.className = "spiral-day-cm-token-cylinders";
      cylindersEl.setAttribute("aria-hidden", "true");
      const count = Math.min(5, this.#strip.cylinders);
      for (let i = 0; i < count; i += 1) {
        const cylinder = doc.createElement("span");
        cylinder.className = "spiral-day-cm-token-cylinder";
        cylindersEl.append(cylinder);
      }
      meter.append(cylindersEl);
      hasMeter = true;
    }

    if (hasMeter) inner.append(meter);

    if (this.#strip.jobId && this.#strip.canCancel && this.#onCancel) {
      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "spiral-day-cm-strip-action";
      cancelBtn.textContent = this.#cancelLabel;
      cancelBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.#onCancel?.(this.#strip.jobId!);
      });
      inner.append(cancelBtn);
    }
    if (this.#strip.jobId && this.#strip.canRetry && this.#onRetry) {
      const retryBtn = doc.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "spiral-day-cm-strip-action";
      retryBtn.textContent = this.#retryLabel;
      retryBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.#onRetry?.(this.#strip.jobId!);
      });
      inner.append(retryBtn);
    }
    if (this.#strip.jobId && this.#strip.canDismiss && this.#onDismiss) {
      const dismissBtn = doc.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "spiral-day-cm-strip-action spiral-day-cm-strip-dismiss";
      dismissBtn.textContent = "×";
      dismissBtn.title = this.#dismissLabel;
      dismissBtn.setAttribute("aria-label", this.#dismissLabel);
      dismissBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.#onDismiss?.(this.#strip.jobId!);
      });
      inner.append(dismissBtn);
    }

    bar.append(inner);
    return bar;
  }
}

const CM_STATUS_TOKEN_RE =
  /^([ \t]*[-+*][ \t]+)((?:TODO|DOING|DELEGATED|NEEDOK\?|HITLIMIT|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)(?:[ \t]+\[#[ABCabc]\])?)(?=[ \t]|$)/;

const READING_STATUS_TOKEN_RE =
  /^(\s*)((?:TODO|DOING|DELEGATED|NEEDOK\?|HITLIMIT|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)(?:[ \t]+\[#[ABCabc]\])?)(?=\s|$)/;

function isObsidianListChrome(el: HTMLElement): boolean {
  return el.classList.contains("list-bullet") || el.classList.contains("list-collapse-indicator");
}

function findLeadingListTextNode(li: HTMLElement): Text | undefined {
  const scanContainer = (container: Node, allowParagraphDescent: boolean): Text | undefined => {
    for (const child of Array.from(container.childNodes)) {
      if (child.nodeType === 3) {
        if ((child.textContent ?? "").trim().length > 0) return child as Text;
        continue;
      }
      if (child.nodeType === 1) {
        const el = child as HTMLElement;
        if (isObsidianListChrome(el)) continue;
        const tag = el.tagName.toUpperCase();
        if (allowParagraphDescent && tag === "P") {
          return scanContainer(el, false);
        }
        // Stop immediately on any inline/block element (e.g. <strong>, <a>, <code>, <ul>)
        // so user formatting like `- **TODO** DOING ...` never strips later user text.
        break;
      }
    }
    return undefined;
  };
  return scanContainer(li, true);
}

function extractLeadingInlineLineText(li: HTMLElement): string {
  const parts: string[] = [];
  const collect = (container: Node): void => {
    for (const child of Array.from(container.childNodes)) {
      if (child.nodeType === 3) {
        parts.push(child.textContent ?? "");
        continue;
      }
      if (child.nodeType === 1) {
        const el = child as HTMLElement;
        // Real Obsidian Reading View renders .list-bullet and .list-collapse-indicator as <div>;
        // skip list chrome BEFORE breaking on block-level <ul>/<ol>/<div>.
        if (isObsidianListChrome(el)) {
          continue;
        }
        const tag = el.tagName.toUpperCase();
        if (tag === "UL" || tag === "OL" || tag === "DIV") break;
        if (tag === "P") {
          collect(el);
          break;
        }
        parts.push(el.textContent ?? "");
      }
    }
  };
  collect(li);
  return parts.join("").split(/\r?\n/)[0]?.trim() ?? "";
}

/**
 * Strips an Obsidian Reading View tagified `[#A]` priority triplet (`Text("[")` + `<a class="tag">#A</a>` + `Text("]")`)
 * immediately following the stripped status keyword so priority badges never duplicate raw `[#A]`.
 */
function stripTagifiedPriorityNodes(leadingTextNode: Text, priority: TaskPriority): void {
  const afterStatus = leadingTextNode.textContent ?? "";
  // Also strip untagified inline `[#A]` that appeared after a leading timestamp (e.g. `09:00 [#A] Standup`)
  const inlinePrioRe = new RegExp(`[ \\t]+\\[#${priority}\\](?=[ \\t]|$)`, "i");
  if (inlinePrioRe.test(afterStatus)) {
    leadingTextNode.textContent = afterStatus.replace(inlinePrioRe, "");
    return;
  }
  const openBracketMatch = /([ \t]*)\[[ \t]*$/.exec(afterStatus);
  if (!openBracketMatch) return;
  const nextEl = leadingTextNode.nextSibling;
  if (!nextEl || nextEl.nodeType !== 1) return;
  const tagEl = nextEl as HTMLElement;
  if (tagEl.tagName.toUpperCase() !== "A" || (tagEl.textContent ?? "").trim().toUpperCase() !== `#${priority}`) return;
  const afterTag = tagEl.nextSibling;
  if (!afterTag || afterTag.nodeType !== 3) return;
  const afterTagText = afterTag.textContent ?? "";
  if (!afterTagText.startsWith("]")) return;
  leadingTextNode.textContent = afterStatus.slice(0, openBracketMatch.index);
  tagEl.remove();
  afterTag.textContent = afterTagText.slice(1);
}

function selectionOverlapsRange(state: EditorState, from: number, to: number): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

function selectionLineSignature(state: EditorState): string {
  return state.selection.ranges
    .map((range) => `${state.doc.lineAt(range.from).number}:${state.doc.lineAt(range.to).number}`)
    .join(",");
}

interface PrecomputedInlineLineEntry {
  readonly lineNumber: number;
  readonly lineFrom: number;
  readonly lineTo: number;
  readonly badgeDecos?: readonly Readonly<{ readonly from: number; readonly to: number; readonly dec: Decoration }>[];
  readonly staticDecos: readonly Readonly<{ readonly from: number; readonly to: number; readonly dec: Decoration }>[];
}

interface CachedInlineBaseModel {
  readonly doc: EditorState["doc"];
  readonly parsedDoc: JournalDocument | undefined;
  readonly path: string;
  readonly sessions: readonly DeduplicatedSession[];
  readonly jobs: readonly DispatchJobRecord[];
  readonly locale: SupportedLocale;
  readonly nowMinutes: number | undefined;
  readonly delegateTitle: string;
  readonly delegateAria: string;
  readonly resendTitle: string;
  readonly dragGripTitle: string;
  readonly coveredLines: ReadonlySet<number>;
  readonly entries: readonly PrecomputedInlineLineEntry[];
}

/**
 * Creates the CodeMirror 6 Live Preview extension for inline status/priority badges,
 * draggable `➤` dispatch handles, live ASCII progress strips, and Deck-to-Editor session drops.
 */
export function createInlineWidgetsExtension(deps: InlineWidgetsExtensionDependencies): Extension {
  const ownDocField = deps.journalDocField ? undefined : createJournalDocField(deps.getActiveFilePath);
  const docField = deps.journalDocField ?? ownDocField!;
  const MAX_CACHED_BASE_PANES = 4;
  const cachedBases = new Map<string, CachedInlineBaseModel>();

  const getOrBuildBase = (state: EditorState, forceRebuild: boolean): CachedInlineBaseModel => {
    const parsedDoc = state.field(docField, false);
    const path = parsedDoc?.path ?? deps.getActiveFilePath() ?? "";
    const sessions = deps.getActiveSessions();
    const jobs = deps.getDispatchJobs();
    const locale = normalizeLocale(deps.getLocale?.() ?? "zh-CN");
    const nowMinutes = deps.getNowMinutes?.() ?? currentMinutesOfDay();
    const existing = cachedBases.get(path);
    if (
      !forceRebuild
      && existing
      && existing.doc === state.doc
      && existing.parsedDoc === parsedDoc
      && existing.path === path
      && existing.sessions === sessions
      && existing.jobs === jobs
      && existing.locale === locale
      && existing.nowMinutes === nowMinutes
    ) {
      return existing;
    }

    const m = inlineMessages(locale);
    const wave2a = inlineWave2aMessages(locale);
    const delegateTitle = m.t("kanban", "inline.delegateTitle");
    const delegateAria = m.t("kanban", "inline.delegateAria");
    const resendTitle = wave2a.t("wave2aInline", "resendTitle");
    const dragGripTitle = wave2a.t("wave2aInline", "dragGripTitle");
    const cancelLabel = m.t("kanban", "inline.cancel");
    const retryLabel = m.t("kanban", "inline.retry");
    const dismissLabel = m.t("kanban", "inline.dismiss");
    const doc = parsedDoc ?? parseJournalDocumentCached(path, state.doc.toString());
    const modelsByLine = collectTaskInlineModels(doc, sessions, jobs, m, locale, nowMinutes);

    // Scan CM6 lines directly (zero doc.toString().split()) for `💬` write-back lines
    const lineCount = state.doc.lines;
    for (let oneBased = 1; oneBased <= lineCount; oneBased += 1) {
      const zeroBased = oneBased - 1;
      if (modelsByLine.has(zeroBased)) continue;
      const lineText = state.doc.line(oneBased).text;
      if (!lineText.includes("💬")) continue;
      const trimmed = lineText.trim();
      if (!(/^[-+*]\s+💬/.test(trimmed) || trimmed.startsWith("💬"))) continue;
      modelsByLine.set(
        zeroBased,
        Object.freeze({
          lineNumber: zeroBased,
          title: trimmed.replace(/^[-+*]\s+/, "").replace(/^💬\s*/, "").trim(),
          showDispatchHandle: true,
          isWritebackLine: true,
        }),
      );
    }

    const sortedModels = [...modelsByLine.values()].sort((a, b) => a.lineNumber - b.lineNumber);
    const entries: PrecomputedInlineLineEntry[] = [];
    const coveredLines = new Set<number>();

    for (const item of sortedModels) {
      const oneBased = item.lineNumber + 1;
      if (oneBased < 1 || oneBased > lineCount) continue;
      const line = state.doc.line(oneBased);
      coveredLines.add(item.lineNumber);

      let badgeDecos: Array<{ readonly from: number; readonly to: number; readonly dec: Decoration }> | undefined;
      if (item.status && item.statusTone && item.statusIcon) {
        const nextStatus = nextCycledTaskStatus(item.status);
        const cycleTooltip = m.t("kanban", "inline.cycleStatusTitle", {
          current: item.status,
          next: nextStatus,
        });
        const tokenMatch = CM_STATUS_TOKEN_RE.exec(line.text);
        if (tokenMatch?.[1] && tokenMatch[2]) {
          const tokenFrom = line.from + tokenMatch[1].length;
          const tokenTo = tokenFrom + tokenMatch[2].length;
          badgeDecos = [
            {
              from: tokenFrom,
              to: tokenTo,
              dec: Decoration.replace({
                widget: new StatusBadgeWidget(
                  path,
                  item.lineNumber,
                  item.status,
                  item.statusTone,
                  item.statusIcon,
                  cycleTooltip,
                  locale,
                  item.priority,
                  deps.onCycleStatus,
                  deps.onSelectStatus,
                ),
              }),
            },
          ];
          if (item.priority && !/\[#[ABCabc]\]/.test(tokenMatch[2])) {
            const rest = line.text.slice(tokenMatch[1].length + tokenMatch[2].length);
            const prioMatch = /([ \t]+)\[#[ABCabc]\](?=[ \t]|$)/.exec(rest);
            if (prioMatch) {
              const prioFrom = tokenTo + prioMatch.index;
              const prioTo = prioFrom + prioMatch[0].length;
              badgeDecos.push({
                from: prioFrom,
                to: prioTo,
                dec: Decoration.replace({}),
              });
            }
          }
        } else {
          badgeDecos = [
            {
              from: line.from,
              to: line.from,
              dec: Decoration.widget({
                widget: new StatusBadgeWidget(
                  path,
                  item.lineNumber,
                  item.status,
                  item.statusTone,
                  item.statusIcon,
                  cycleTooltip,
                  locale,
                  item.priority,
                  deps.onCycleStatus,
                  deps.onSelectStatus,
                ),
                side: -1,
              }),
            },
          ];
        }
        if (item.status === "DONE") {
          badgeDecos.unshift({
            from: line.from,
            to: line.from,
            dec: Decoration.line({ class: "spiral-day-cm-line-done" }),
          });
        }
        // Subtly dim trailing `^block-id` in Live Preview when cursor is away from the line
        if (item.blockId && line.text.includes("^")) {
          const blkMatch = TRAILING_BLOCK_ID_RE.exec(line.text);
          if (blkMatch && blkMatch.index >= 0) {
            const blkFrom = line.from + blkMatch.index;
            const blkTo = blkFrom + blkMatch[0].length;
            const lastTo = badgeDecos[badgeDecos.length - 1]?.to ?? -1;
            if (blkFrom >= lastTo) {
              badgeDecos.push({
                from: blkFrom,
                to: blkTo,
                dec: Decoration.mark({ class: "spiral-day-cm-block-id" }),
              });
            }
          }
        }
      }

      const staticDecos: Array<{ readonly from: number; readonly to: number; readonly dec: Decoration }> = [];
      const payload: TaskDragPayload = Object.freeze({
        path,
        lineNumber: item.lineNumber,
        title: item.title,
        ...(item.blockId ? { blockId: item.blockId } : {}),
      });
      staticDecos.push({
        from: line.from,
        to: line.from,
        dec: Decoration.widget({
          widget: new TaskDragGripWidget(payload, dragGripTitle),
          side: -1,
        }),
      });
      if (item.showDispatchHandle) {
        staticDecos.push({
          from: line.to,
          to: line.to,
          dec: Decoration.widget({
            widget: new DispatchHandleWidget(
              payload,
              deps.onDispatchLine,
              item.status === "DONE" ? resendTitle : delegateTitle,
              delegateAria,
            ),
            side: 1,
          }),
        });
      }
      if (item.progressStrip) {
        staticDecos.push({
          from: line.to,
          to: line.to,
          dec: Decoration.widget({
            widget: new ProgressStripWidget(
              item.progressStrip,
              cancelLabel,
              retryLabel,
              dismissLabel,
              locale,
              deps.onCancelJob,
              deps.onRetryJob,
              deps.onDismissJob,
              deps.onFocusSession,
            ),
            side: 2,
            block: true,
          }),
        });
      }

      entries.push({
        lineNumber: item.lineNumber,
        lineFrom: line.from,
        lineTo: line.to,
        ...(badgeDecos ? { badgeDecos } : {}),
        staticDecos,
      });
    }

    const built: CachedInlineBaseModel = {
      doc: state.doc,
      parsedDoc,
      path,
      sessions,
      jobs,
      locale,
      nowMinutes,
      delegateTitle,
      delegateAria,
      resendTitle,
      dragGripTitle,
      coveredLines,
      entries,
    };
    if (cachedBases.has(path)) {
      cachedBases.delete(path);
    } else if (cachedBases.size >= MAX_CACHED_BASE_PANES) {
      const oldestKey = cachedBases.keys().next().value;
      if (oldestKey !== undefined) cachedBases.delete(oldestKey);
    }
    cachedBases.set(path, built);
    return built;
  };

  const buildDecorations = (state: EditorState, forceRebuild = false): DecorationSet => {
    if (isSourceMode(state, deps.livePreviewField)) {
      return Decoration.none;
    }
    const base = getOrBuildBase(state, forceRebuild);
    const cursorPos = state.selection.main.head;
    const activeCursorLine = state.doc.lineAt(cursorPos).number - 1;
    const ranges: ReturnType<Decoration["range"]>[] = [];

    // Check whether the active cursor line needs an extra paragraph `➤` handle
    let cursorParagraphRange: { readonly from: number; readonly range: ReturnType<Decoration["range"]> } | undefined;
    if (!base.coveredLines.has(activeCursorLine) && activeCursorLine >= 0 && activeCursorLine < state.doc.lines) {
      const cursorLineObj = state.doc.line(activeCursorLine + 1);
      const trimmed = cursorLineObj.text.trim();
      if (
        trimmed
        && !/^#{1,6}\s/.test(trimmed)
        && !/^---$/.test(trimmed)
        && !METADATA_CHILD_LINE_RE.test(trimmed)
      ) {
        const payload: TaskDragPayload = Object.freeze({
          path: base.path,
          lineNumber: activeCursorLine,
          title: trimmed.replace(/^[-+*]\s+/, "").replace(/^💬\s*/, "").trim(),
        });
        cursorParagraphRange = {
          from: cursorLineObj.to,
          range: Decoration.widget({
            widget: new DispatchHandleWidget(payload, deps.onDispatchLine, base.delegateTitle, base.delegateAria),
            side: 1,
          }).range(cursorLineObj.to, cursorLineObj.to),
        };
      }
    }

    let cursorInserted = false;
    for (let i = 0; i < base.entries.length; i += 1) {
      const entry = base.entries[i]!;
      if (cursorParagraphRange && !cursorInserted && cursorParagraphRange.from < entry.lineFrom) {
        ranges.push(cursorParagraphRange.range);
        cursorInserted = true;
      }
      if (entry.badgeDecos && !selectionOverlapsRange(state, entry.lineFrom, entry.lineTo)) {
        for (let b = 0; b < entry.badgeDecos.length; b += 1) {
          const item = entry.badgeDecos[b]!;
          ranges.push(item.dec.range(item.from, item.to));
        }
      }
      for (let s = 0; s < entry.staticDecos.length; s += 1) {
        const item = entry.staticDecos[s]!;
        ranges.push(item.dec.range(item.from, item.to));
      }
    }
    if (cursorParagraphRange && !cursorInserted) {
      ranges.push(cursorParagraphRange.range);
    }

    return Decoration.set(ranges, true);
  };

  const decorationField = StateField.define<DecorationSet>({
    create(state) {
      return buildDecorations(state, true);
    },
    update(decorations, tr) {
      const wasSource = isSourceMode(tr.startState, deps.livePreviewField);
      const nowSource = isSourceMode(tr.state, deps.livePreviewField);
      if (nowSource) {
        return wasSource ? decorations : Decoration.none;
      }
      const needsEffectRefresh =
        wasSource !== nowSource
        || tr.effects.some(
          (effect) =>
            effect.is(refreshInlineWidgetsEffect)
            || effect.is(refreshJournalWidgetsEffect)
            || effect.is(setJournalPathEffect),
        );
      if (tr.docChanged || needsEffectRefresh) {
        return buildDecorations(tr.state, true);
      }
      if (tr.selection) {
        if (selectionLineSignature(tr.startState) !== selectionLineSignature(tr.state)) {
          return buildDecorations(tr.state, false);
        }
      }
      return decorations;
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  const externalBridge = deps.subscribeExternal
    ? [
        ViewPlugin.fromClass(
          class {
            readonly #unsub: () => void;
            #destroyed = false;
            constructor(view: EditorView) {
              this.#unsub = deps.subscribeExternal!(() => {
                if (this.#destroyed) return;
                try {
                  view.dispatch({ effects: refreshInlineWidgetsEffect.of(undefined) });
                } catch {
                  queueMicrotask(() => {
                    if (!this.#destroyed) {
                      try {
                        view.dispatch({ effects: refreshInlineWidgetsEffect.of(undefined) });
                      } catch {
                        // Editor view was detached or destroyed before the queued refresh ran.
                      }
                    }
                  });
                }
              });
            }
            destroy(): void {
              this.#destroyed = true;
              this.#unsub();
            }
          },
        ),
      ]
    : [];

  const dropHandler = EditorView.domEventHandlers({
    dragover(event, view) {
      const types = event.dataTransfer?.types;
      if (!types || !Array.from(types).includes(SPIRAL_SESSION_DRAG_MIME)) return false;
      event.preventDefault();
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos !== null) {
        const lineNumber = view.state.doc.lineAt(pos).number - 1;
        const current = view.state.field(dropTargetLineField, false);
        const locale = normalizeLocale(deps.getLocale?.() ?? "zh-CN");
        if (
          !current
          || current.lineNumber !== lineNumber
          || current.altKey !== event.altKey
          || current.locale !== locale
        ) {
          view.dispatch({
            effects: setDropTargetLineEffect.of({ lineNumber, altKey: event.altKey, locale }),
          });
        }
      }
      return true;
    },
    dragleave(event, view) {
      const related = event.relatedTarget as Node | null;
      if (related && typeof view.dom.contains === "function" && view.dom.contains(related)) return false;
      if (view.state.field(dropTargetLineField, false)) {
        view.dispatch({ effects: setDropTargetLineEffect.of(null) });
      }
      return false;
    },
    dragend(_event, view) {
      if (view.state.field(dropTargetLineField, false)) {
        view.dispatch({ effects: setDropTargetLineEffect.of(null) });
      }
      return false;
    },
    drop(event, view) {
      if (view.state.field(dropTargetLineField, false)) {
        view.dispatch({ effects: setDropTargetLineEffect.of(null) });
      }
      const raw = event.dataTransfer?.getData(SPIRAL_SESSION_DRAG_MIME);
      if (!raw) return false;
      const session = decodeSessionDragPayload(raw);
      const fieldPath = view.state.field(docField, false)?.path;
      const path = fieldPath && fieldPath.length > 0 ? fieldPath : deps.getActiveFilePath();
      if (!session || !path || !deps.onSessionDroppedOnLine) return false;
      event.preventDefault();
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
      const lineNumber = view.state.doc.lineAt(pos).number - 1;
      void deps.onSessionDroppedOnLine(path, lineNumber, session, event.altKey);
      return true;
    },
    click(event, view) {
      if (interceptAgentDeckSessionLink(event, deps.onOpenSessionLink)) return true;
      return interceptLivePreviewSessionLink(event, view, deps.onOpenSessionLink);
    },
  });

  return [
    ...(ownDocField ? [ownDocField] : []),
    decorationField,
    dropTargetLineField,
    ...externalBridge,
    dropHandler,
  ];
}

/**
 * Reading View MarkdownPostProcessor rendering status badges & priority squares read-only
 * by replacing the leading raw `STATUS [#A]` token in-place (preventing keyword duplication
 * and supporting parent `<li>` items that contain nested `<ul>`/`<ol>` children).
 */
export interface InlineWidgetsPostProcessorOptions {
  /** Routes Reading View `agent-deck://session/...` anchor clicks to the Agent Deck. */
  readonly onOpenSessionLink?: (sessionId: string) => void;
}

export function createInlineWidgetsPostProcessor(
  options: InlineWidgetsPostProcessorOptions = {},
): MarkdownPostProcessor {
  return (element) => {
    attachReadingViewSessionLinkHandler(element, options.onOpenSessionLink);
    const doc = element.ownerDocument;
    const listItems = element.querySelectorAll("li");
    for (const li of Array.from(listItems)) {
      const alreadyDecorated = Array.from(li.children).some(
        (c) =>
          c.classList.contains("spiral-day-cm-badges")
          || (c.tagName.toUpperCase() === "P"
            && Array.from(c.children).some((p) => p.classList.contains("spiral-day-cm-badges"))),
      );
      if (alreadyDecorated) continue;
      const leadingTextNode = findLeadingListTextNode(li);
      if (!leadingTextNode || !leadingTextNode.parentNode) continue;
      const currentText = leadingTextNode.textContent ?? "";
      const match = READING_STATUS_TOKEN_RE.exec(currentText);
      if (!match) continue;
      const rawLine = extractLeadingInlineLineText(li);
      const parsed = parseV2ListLine(`- ${rawLine}`);
      if (!parsed?.status) continue;

      const meta = V2_STATUS_META[parsed.status];
      if (parsed.status === "DONE") {
        li.classList?.add("spiral-day-cm-line-done");
      }
      const wrap = doc.createElement("span");
      wrap.className = "spiral-day-cm-badges";
      const badge = doc.createElement("span");
      badge.className = "spiral-day-cm-status-badge";
      badge.dataset.tone = meta.cssTone;
      badge.textContent = `${meta.icon} ${parsed.status}`;
      wrap.append(badge);
      if (parsed.priority) {
        const prio = doc.createElement("span");
        prio.className = "spiral-day-cm-priority-badge";
        prio.dataset.priority = parsed.priority;
        prio.textContent = parsed.priority;
        wrap.append(prio);
      }

      leadingTextNode.textContent = currentText.slice(match[0].length);
      if (parsed.priority) {
        stripTagifiedPriorityNodes(leadingTextNode, parsed.priority);
      }
      leadingTextNode.parentNode.insertBefore(wrap, leadingTextNode);
    }
  };
}
