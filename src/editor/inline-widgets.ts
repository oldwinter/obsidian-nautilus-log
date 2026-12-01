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
import { computeTokenCylinders, formatMetricTokens } from "../core/metrics";
import { V2_STATUS_META } from "../core/task-state";
import type { JournalDocument, JournalTaskNode, TaskPriority, V2TaskStatus } from "../core/v2-types";
import { createMessages } from "../i18n/resolver";
import { normalizeLocale, type SupportedLocale } from "../i18n/types";
import { kanbanNamespace, type KanbanMessages } from "./fractal-kanban";
import { parseJournalDocumentCached } from "../workspace/journal-parser";
import {
  createJournalDocField,
  refreshJournalWidgetsEffect,
  setJournalPathEffect,
} from "./journal-doc-field";

export const refreshInlineWidgetsEffect = StateEffect.define<void>();

export interface InlineProgressStripModel {
  readonly lineNumber: number;
  readonly text: string;
  readonly status: "running" | "waiting-reply" | "review" | "failed";
  readonly step: string;
  readonly tokens?: number;
  readonly cylinders: number;
  readonly hoverBreakdown: string;
  readonly jobId?: string;
  readonly canCancel: boolean;
  readonly canRetry: boolean;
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
}

function collectTaskInlineModels(
  doc: JournalDocument,
  sessions: readonly DeduplicatedSession[],
  jobs: readonly DispatchJobRecord[],
  m: KanbanMessages,
): Map<number, InlineLineDecorationModel> {
  const sessionById = new Map<string, DeduplicatedSession>();
  const sessionByBlock = new Map<string, DeduplicatedSession>();
  for (let i = 0; i < sessions.length; i += 1) {
    const s = sessions[i]!;
    sessionById.set(s.sessionId, s);
    if (s.boundBlockId) sessionByBlock.set(s.boundBlockId, s);
  }
  const jobByBlock = new Map<string, DispatchJobRecord>();
  for (let i = 0; i < jobs.length; i += 1) {
    const j = jobs[i]!;
    if (j.blockId && !jobByBlock.has(j.blockId)) jobByBlock.set(j.blockId, j);
  }

  const modelsByLine = new Map<number, InlineLineDecorationModel>();

  walkTasks(doc.tasks, (task) => {
    const meta = V2_STATUS_META[task.status];
    const linkedSessionId = task.sessionLinks[0]?.sessionId;
    const matchedSession =
      (linkedSessionId ? sessionById.get(linkedSessionId) : undefined)
      ?? (task.blockId ? sessionByBlock.get(task.blockId) : undefined);
    const matchedJob = task.blockId ? jobByBlock.get(task.blockId) : undefined;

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
      const tokens = matchedSession?.usage.totalTokens ?? task.tokens;
      const cylinders = computeTokenCylinders(tokens ?? null);
      const hoverBreakdown = buildHoverBreakdown(matchedSession, tokens, m);
      progressStrip = Object.freeze({
        lineNumber: task.lineNumber,
        text: formatAsciiProgressStripWithMessages(m, stripStatus, step, tokens, cylinders),
        status: stripStatus,
        step,
        ...(tokens !== undefined ? { tokens } : {}),
        cylinders,
        hoverBreakdown,
        jobId: matchedJob.jobId,
        canCancel: matchedJob.state === "running" || matchedJob.state === "queued",
        canRetry: matchedJob.state === "failed" || matchedJob.state === "cancelled",
      });
    } else if (
      matchedSession
      && (matchedSession.status === "running" || matchedSession.status === "waiting-reply" || task.status === "DELEGATED")
    ) {
      const stripStatus = matchedSession.status === "waiting-reply" ? "waiting-reply" : "running";
      const lastRound = matchedSession.rounds[matchedSession.rounds.length - 1];
      const step = lastRound?.taskSummary ?? matchedSession.title;
      const tokens = matchedSession.usage.totalTokens ?? task.tokens;
      const cylinders = computeTokenCylinders(tokens ?? null);
      const hoverBreakdown = buildHoverBreakdown(matchedSession, tokens, m);
      progressStrip = Object.freeze({
        lineNumber: task.lineNumber,
        text: formatAsciiProgressStripWithMessages(m, stripStatus, step, tokens, cylinders),
        status: stripStatus,
        step,
        ...(tokens !== undefined ? { tokens } : {}),
        cylinders,
        hoverBreakdown,
        canCancel: false,
        canRetry: false,
      });
    } else if (task.status === "TOREVIEW" || task.status === "NEEDOK?") {
      const stripStatus = task.status === "NEEDOK?" ? "waiting-reply" : "review";
      const step =
        task.status === "NEEDOK?"
          ? (task.questions[task.questions.length - 1]?.question ?? m.t("kanban", "inline.waitingConfirm"))
          : (task.rounds[task.rounds.length - 1]?.conclusion || m.t("kanban", "inline.waitingReview"));
      const tokens = task.tokens;
      const cylinders = computeTokenCylinders(tokens ?? null);
      progressStrip = Object.freeze({
        lineNumber: task.lineNumber,
        text: formatAsciiProgressStripWithMessages(m, stripStatus, step, tokens, cylinders),
        status: stripStatus,
        step,
        ...(tokens !== undefined ? { tokens } : {}),
        cylinders,
        hoverBreakdown: buildHoverBreakdown(matchedSession, tokens, m),
        canCancel: false,
        canRetry: false,
      });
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
        showDispatchHandle: true,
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
  const modelsByLine = collectTaskInlineModels(doc, sessions, jobs, m);

  // Also add row-end `➤` dispatch handle on `💬` write-back lines and active cursor paragraph
  for (let i = 0; i < lines.length; i += 1) {
    if (modelsByLine.has(i)) continue;
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const isWriteback = /^[-+*]\s+💬/.test(trimmed) || trimmed.startsWith("💬");
    const isActiveParagraph = options.activeCursorLine === i && !/^#{1,6}\s/.test(trimmed) && !/^---$/.test(trimmed);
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
  readonly onCancelJob?: (jobId: string) => void;
  readonly onRetryJob?: (jobId: string) => void | Promise<void>;
  readonly onSessionDroppedOnLine?: (
    path: string,
    lineNumber: number,
    session: SessionDragPayload,
    altKey: boolean,
  ) => void | Promise<void>;
  readonly journalDocField?: StateField<JournalDocument>;
  readonly subscribeExternal?: (onChange: () => void) => () => void;
}

class StatusBadgeWidget extends WidgetType {
  readonly #status: V2TaskStatus;
  readonly #tone: string;
  readonly #icon: string;
  readonly #priority: TaskPriority | undefined;

  constructor(status: V2TaskStatus, tone: string, icon: string, priority?: TaskPriority) {
    super();
    this.#status = status;
    this.#tone = tone;
    this.#icon = icon;
    this.#priority = priority;
  }

  override eq(other: StatusBadgeWidget): boolean {
    return (
      other.#status === this.#status
      && other.#tone === this.#tone
      && other.#priority === this.#priority
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const wrap = doc.createElement("span");
    wrap.className = "spiral-day-cm-badges";

    const statusBadge = doc.createElement("span");
    statusBadge.className = "spiral-day-cm-status-badge";
    statusBadge.dataset.tone = this.#tone;
    statusBadge.textContent = `${this.#icon} ${this.#status}`;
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
    btn.draggable = true;
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.#onDispatch(this.#payload, event.shiftKey);
    });
    btn.addEventListener("dragstart", (event) => {
      event.dataTransfer?.setData(SPIRAL_TASK_DRAG_MIME, encodeTaskDragPayload(this.#payload));
      event.dataTransfer?.setData("text/plain", this.#payload.title);
    });
    return btn;
  }
}

class ProgressStripWidget extends WidgetType {
  readonly #strip: InlineProgressStripModel;
  readonly #cancelLabel: string;
  readonly #retryLabel: string;
  readonly #onCancel: ((jobId: string) => void) | undefined;
  readonly #onRetry: ((jobId: string) => void | Promise<void>) | undefined;

  constructor(
    strip: InlineProgressStripModel,
    cancelLabel: string,
    retryLabel: string,
    onCancel?: (jobId: string) => void,
    onRetry?: (jobId: string) => void | Promise<void>,
  ) {
    super();
    this.#strip = strip;
    this.#cancelLabel = cancelLabel;
    this.#retryLabel = retryLabel;
    this.#onCancel = onCancel;
    this.#onRetry = onRetry;
  }

  override eq(other: ProgressStripWidget): boolean {
    return (
      other.#strip.text === this.#strip.text
      && other.#strip.status === this.#strip.status
      && other.#strip.jobId === this.#strip.jobId
      && other.#cancelLabel === this.#cancelLabel
      && other.#retryLabel === this.#retryLabel
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const bar = doc.createElement("div");
    bar.className = "spiral-day-cm-progress-strip";
    bar.dataset.status = this.#strip.status;
    bar.title = this.#strip.hoverBreakdown;

    const code = doc.createElement("code");
    code.className = "spiral-day-cm-progress-text";
    code.textContent = this.#strip.text;
    bar.append(code);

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
      bar.append(cancelBtn);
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
      bar.append(retryBtn);
    }

    return bar;
  }
}

const CM_STATUS_TOKEN_RE =
  /^([ \t]*[-+*][ \t]+)((?:TODO|DOING|DELEGATED|NEEDOK\?|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)(?:[ \t]+\[#[ABCabc]\])?)(?=[ \t]|$)/;

const READING_STATUS_TOKEN_RE =
  /^(\s*)((?:TODO|DOING|DELEGATED|NEEDOK\?|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)(?:[ \t]+\[#[ABCabc]\])?)(?=\s|$)/;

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
  readonly delegateTitle: string;
  readonly delegateAria: string;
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
  let cachedBase: CachedInlineBaseModel | undefined;

  const getOrBuildBase = (state: EditorState, forceRebuild: boolean): CachedInlineBaseModel => {
    const parsedDoc = state.field(docField, false);
    const path = parsedDoc?.path ?? deps.getActiveFilePath() ?? "";
    const sessions = deps.getActiveSessions();
    const jobs = deps.getDispatchJobs();
    const locale = normalizeLocale(deps.getLocale?.() ?? "zh-CN");
    if (
      !forceRebuild
      && cachedBase
      && cachedBase.doc === state.doc
      && cachedBase.parsedDoc === parsedDoc
      && cachedBase.path === path
      && cachedBase.sessions === sessions
      && cachedBase.jobs === jobs
      && cachedBase.locale === locale
    ) {
      return cachedBase;
    }

    const m = inlineMessages(locale);
    const delegateTitle = m.t("kanban", "inline.delegateTitle");
    const delegateAria = m.t("kanban", "inline.delegateAria");
    const cancelLabel = m.t("kanban", "inline.cancel");
    const retryLabel = m.t("kanban", "inline.retry");
    const doc = parsedDoc ?? parseJournalDocumentCached(path, state.doc.toString());
    const modelsByLine = collectTaskInlineModels(doc, sessions, jobs, m);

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
        const tokenMatch = CM_STATUS_TOKEN_RE.exec(line.text);
        if (tokenMatch?.[1] && tokenMatch[2]) {
          const tokenFrom = line.from + tokenMatch[1].length;
          const tokenTo = tokenFrom + tokenMatch[2].length;
          badgeDecos = [
            {
              from: tokenFrom,
              to: tokenTo,
              dec: Decoration.replace({
                widget: new StatusBadgeWidget(item.status, item.statusTone, item.statusIcon, item.priority),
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
                widget: new StatusBadgeWidget(item.status, item.statusTone, item.statusIcon, item.priority),
                side: -1,
              }),
            },
          ];
        }
      }

      const staticDecos: Array<{ readonly from: number; readonly to: number; readonly dec: Decoration }> = [];
      if (item.showDispatchHandle) {
        const payload: TaskDragPayload = Object.freeze({
          path,
          lineNumber: item.lineNumber,
          title: item.title,
          ...(item.blockId ? { blockId: item.blockId } : {}),
        });
        staticDecos.push({
          from: line.to,
          to: line.to,
          dec: Decoration.widget({
            widget: new DispatchHandleWidget(payload, deps.onDispatchLine, delegateTitle, delegateAria),
            side: 1,
          }),
        });
      }
      if (item.progressStrip) {
        staticDecos.push({
          from: line.to,
          to: line.to,
          dec: Decoration.widget({
            widget: new ProgressStripWidget(item.progressStrip, cancelLabel, retryLabel, deps.onCancelJob, deps.onRetryJob),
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

    cachedBase = {
      doc: state.doc,
      parsedDoc,
      path,
      sessions,
      jobs,
      locale,
      delegateTitle,
      delegateAria,
      coveredLines,
      entries,
    };
    return cachedBase;
  };

  const buildDecorations = (state: EditorState, forceRebuild = false): DecorationSet => {
    const base = getOrBuildBase(state, forceRebuild);
    const cursorPos = state.selection.main.head;
    const activeCursorLine = state.doc.lineAt(cursorPos).number - 1;
    const ranges: ReturnType<Decoration["range"]>[] = [];

    // Check whether the active cursor line needs an extra paragraph `➤` handle
    let cursorParagraphRange: { readonly from: number; readonly range: ReturnType<Decoration["range"]> } | undefined;
    if (!base.coveredLines.has(activeCursorLine) && activeCursorLine >= 0 && activeCursorLine < state.doc.lines) {
      const cursorLineObj = state.doc.line(activeCursorLine + 1);
      const trimmed = cursorLineObj.text.trim();
      if (trimmed && !/^#{1,6}\s/.test(trimmed) && !/^---$/.test(trimmed)) {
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
      const needsEffectRefresh = tr.effects.some(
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
                      view.dispatch({ effects: refreshInlineWidgetsEffect.of(undefined) });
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
    dragover(event) {
      const types = event.dataTransfer?.types;
      if (types && Array.from(types).includes(SPIRAL_SESSION_DRAG_MIME)) {
        event.preventDefault();
        return true;
      }
      return false;
    },
    drop(event, view) {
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
  });

  return [...(ownDocField ? [ownDocField] : []), decorationField, ...externalBridge, dropHandler];
}

/**
 * Reading View MarkdownPostProcessor rendering status badges & priority squares read-only
 * by replacing the leading raw `STATUS [#A]` token in-place (preventing keyword duplication
 * and supporting parent `<li>` items that contain nested `<ul>`/`<ol>` children).
 */
export function createInlineWidgetsPostProcessor(): MarkdownPostProcessor {
  return (element) => {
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
