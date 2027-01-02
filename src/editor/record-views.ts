import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import type { MarkdownPostProcessor, MarkdownRenderChild } from "obsidian";
import { parseStructuredRoundChild } from "../core/grammar-v2";
import { formatMetricTokens } from "../core/metrics";
import { detectLineEnding } from "../core/text-lines";
import type {
  JournalConclusionRecord,
  JournalDocument,
  JournalRoundRecord,
  JournalTaskNode,
  RecordViewMode,
} from "../core/v2-types";
import { kanbanNamespace, type KanbanMessages, type ReadingViewRenderChildFactory } from "./fractal-kanban";
import {
  createJournalDocField,
  refreshJournalWidgetsEffect,
  setJournalPathEffect,
} from "./journal-doc-field";
import { createMessages } from "../i18n/resolver";
import type {
  BlockMutationTransformResult,
  BlockWriteOutcome,
  BlockWriteQueue,
  JournalTextPort,
} from "../workspace/block-write-queue";
import { parseJournalDocumentCached } from "../workspace/journal-parser";

export const refreshRecordViewsEffect = StateEffect.define<void>();

export type RecordExportFormat = "markdown" | "html" | "json" | "csv" | "pdf-print-html";

export interface RecordBlockViewState {
  readonly mode: RecordViewMode;
  readonly collapsed: boolean;
}

export interface RecordViewStateStoreOptions {
  readonly defaultMode?: RecordViewMode;
  /**
   * When `true`, tasks with more than one round start collapsed to the latest conclusion plus
   * pinned rounds (v1.7.1). Defaults to `false` so existing callers keep the expanded view.
   */
  readonly defaultCollapsed?: boolean;
}

const MAX_RECORD_VIEW_STATE_ENTRIES = 500;

/**
 * Pure ephemeral UI state store for per-block 4-View Record Display & Collapse (`M09`).
 * Switching between `outline / table / cards / timeline` or collapsing NEVER mutates Markdown.
 */
export class RecordViewStateStore {
  readonly #state = new Map<string, RecordBlockViewState>();
  readonly #listeners = new Set<() => void>();
  #defaultMode: RecordViewMode;
  #defaultCollapsed: boolean;

  constructor(init: RecordViewMode | RecordViewStateStoreOptions = "outline") {
    if (typeof init === "string") {
      this.#defaultMode = init;
      this.#defaultCollapsed = false;
    } else {
      this.#defaultMode = init.defaultMode ?? "outline";
      this.#defaultCollapsed = init.defaultCollapsed ?? false;
    }
  }

  static keyFor(path: string, node: Pick<JournalTaskNode, "blockId" | "lineNumber">): string {
    return `${path}::rec::${node.blockId ?? `L${node.lineNumber}`}`;
  }

  get defaultCollapsed(): boolean {
    return this.#defaultCollapsed;
  }

  setDefaultMode(mode: RecordViewMode): void {
    this.#defaultMode = mode;
    this.#emit();
  }

  setDefaultCollapsed(collapsed: boolean): void {
    this.#defaultCollapsed = collapsed;
    this.#emit();
  }

  get(key: string): RecordBlockViewState {
    return this.#state.get(key) ?? Object.freeze({ mode: this.#defaultMode, collapsed: false });
  }

  /**
   * Resolves view state with the default-collapsed policy applied for tasks with multiple rounds.
   */
  getForTask(
    key: string,
    task: Pick<JournalTaskNode, "rounds"> & Partial<Pick<JournalTaskNode, "conclusions">>,
  ): RecordBlockViewState {
    const existing = this.#state.get(key);
    if (existing) return existing;
    const historyCount = task.rounds.length + (task.conclusions?.length ?? 0);
    const initial: RecordBlockViewState = Object.freeze({
      mode: this.#defaultMode,
      collapsed: this.#defaultCollapsed && historyCount > 1,
    });
    this.#setBounded(key, initial);
    return initial;
  }

  #setBounded(key: string, value: RecordBlockViewState): void {
    if (this.#state.has(key)) this.#state.delete(key);
    else if (this.#state.size >= MAX_RECORD_VIEW_STATE_ENTRIES) {
      const oldest = this.#state.keys().next().value;
      if (oldest !== undefined) this.#state.delete(oldest);
    }
    this.#state.set(key, value);
  }

  setMode(key: string, mode: RecordViewMode): RecordBlockViewState {
    const next = Object.freeze({ ...this.get(key), mode });
    this.#setBounded(key, next);
    this.#emit();
    return next;
  }

  toggleCollapsed(key: string): RecordBlockViewState {
    const current = this.get(key);
    const next = Object.freeze({ ...current, collapsed: !current.collapsed });
    this.#setBounded(key, next);
    this.#emit();
    return next;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  clear(): void {
    this.#state.clear();
    this.#listeners.clear();
  }

  #emit(): void {
    for (const fn of [...this.#listeners]) fn();
  }
}

/**
 * Returns the rounds visible under the current collapse toggle:
 * - Expanded -> all rounds
 * - Collapsed -> all `📌` pinned rounds PLUS the latest round (preserving chronological order)
 */
export function visibleRoundsForCollapsedState(
  rounds: readonly JournalRoundRecord[],
  collapsed: boolean,
): readonly JournalRoundRecord[] {
  if (!collapsed || rounds.length <= 1) return rounds;
  const lastIndex = rounds.length - 1;
  return Object.freeze(
    rounds.filter((round, idx) => round.pinned || idx === lastIndex),
  );
}

/**
 * Collapsed view keeps latest `- 💬` conclusion plus pinned ones, mirroring round visibility.
 */
export function visibleConclusionsForCollapsedState(
  conclusions: readonly JournalConclusionRecord[],
  collapsed: boolean,
): readonly JournalConclusionRecord[] {
  if (!collapsed || conclusions.length <= 1) return conclusions;
  const lastIndex = conclusions.length - 1;
  return Object.freeze(
    conclusions.filter((conclusion, idx) => conclusion.pinned || idx === lastIndex),
  );
}

export interface TaskSessionChip {
  readonly sessionId: string;
  readonly provider: string;
  readonly label: string;
}

/**
 * Deduplicated, user-facing session chips for tasks bound to two or more sessions.
 */
export function taskSessionChips(task: Pick<JournalTaskNode, "sessionLinks">): readonly TaskSessionChip[] {
  const seen = new Set<string>();
  const chips: TaskSessionChip[] = [];
  for (const link of task.sessionLinks) {
    const key = link.sessionId ?? link.uri;
    if (seen.has(key)) continue;
    seen.add(key);
    chips.push(Object.freeze({
      sessionId: link.sessionId ?? link.uri,
      provider: link.provider,
      label: link.label || link.provider,
    }));
  }
  return Object.freeze(chips);
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeCsvCell(raw: string): string {
  const neutralized = /^[\s\t\r\n]*[=+\-@]|^[\t\r]/.test(raw) ? `'${raw}` : raw;
  const escaped = neutralized.replaceAll('"', '""');
  return /[",\n\r]/.test(escaped) ? `"${escaped}"` : escaped;
}

function sanitizeMarkdownTableCell(raw: string): string {
  return raw.replace(/\r?\n/g, "<br>").replaceAll("|", "\\|");
}

function exportMessages(locale?: string): KanbanMessages {
  return createMessages({
    locale: locale ?? "zh-CN",
    namespaces: { kanban: kanbanNamespace },
  }) as unknown as KanbanMessages;
}

export function exportRoundsAsMarkdown(task: JournalTaskNode, locale?: string): string {
  const m = exportMessages(locale);
  const lines = [
    `# ${task.title}`,
    "",
    `| ${m.t("kanban", "records.colRound")} | ${m.t("kanban", "records.colTask")} | ${m.t("kanban", "records.colConclusion")} | ${m.t("kanban", "records.colTokens")} | ${m.t("kanban", "records.colPinned")} |`,
    "| --- | --- | --- | --- | --- |",
    ...task.rounds.map((r) =>
      `| #${r.roundNumber} | ${sanitizeMarkdownTableCell(r.taskSummary)} | ${sanitizeMarkdownTableCell(r.conclusion)} | ${r.tokens !== undefined ? formatMetricTokens(r.tokens) : "—"} | ${r.pinned ? "📌" : ""} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

export function exportRoundsAsJson(task: JournalTaskNode): string {
  return JSON.stringify(
    {
      taskTitle: task.title,
      path: task.path,
      blockId: task.blockId ?? null,
      status: task.status,
      rounds: task.rounds.map((r) => ({
        roundNumber: r.roundNumber,
        provider: r.provider ?? task.mention?.provider ?? null,
        taskSummary: r.taskSummary,
        conclusion: r.conclusion,
        pinned: r.pinned,
        tokens: r.tokens ?? null,
      })),
    },
    null,
    2,
  );
}

export function exportRoundsAsCsv(task: JournalTaskNode): string {
  const header = "round,provider,task,conclusion,tokens,pinned";
  const rows = task.rounds.map((r) =>
    [
      String(r.roundNumber),
      r.provider ?? task.mention?.provider ?? "",
      r.taskSummary,
      r.conclusion,
      r.tokens !== undefined ? String(r.tokens) : "",
      r.pinned ? "true" : "false",
    ]
      .map(escapeCsvCell)
      .join(","),
  );
  return `${[header, ...rows].join("\n")}\n`;
}

export function exportRoundsAsHtml(task: JournalTaskNode, locale?: string): string {
  const m = exportMessages(locale);
  const lang = (locale ?? "zh-CN").toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  const rows = task.rounds
    .map(
      (r) =>
        `<tr><td>#${r.roundNumber}</td><td>${escapeHtml(r.taskSummary)}</td><td>${escapeHtml(r.conclusion)}</td><td>${r.tokens !== undefined ? escapeHtml(formatMetricTokens(r.tokens)) : "—"}</td><td>${r.pinned ? "📌" : ""}</td></tr>`,
    )
    .join("");
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${escapeHtml(task.title)}</title></head><body><h1>${escapeHtml(task.title)}</h1><table><thead><tr><th>${escapeHtml(m.t("kanban", "records.colRound"))}</th><th>${escapeHtml(m.t("kanban", "records.colTask"))}</th><th>${escapeHtml(m.t("kanban", "records.colConclusion"))}</th><th>${escapeHtml(m.t("kanban", "records.colTokens"))}</th><th>${escapeHtml(m.t("kanban", "records.colPinned"))}</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;
}

export function exportRoundsAsPrintablePdfHtml(task: JournalTaskNode, locale?: string): string {
  const m = exportMessages(locale);
  const lang = (locale ?? "zh-CN").toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  const rows = task.rounds
    .map(
      (r) =>
        `<tr><td>#${r.roundNumber}</td><td>${escapeHtml(r.taskSummary)}</td><td>${escapeHtml(r.conclusion)}</td><td>${r.tokens !== undefined ? escapeHtml(formatMetricTokens(r.tokens)) : "—"}</td><td>${r.pinned ? "📌" : ""}</td></tr>`,
    )
    .join("");
  return [
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${escapeHtml(task.title)}</title>`,
    `<style>body{font-family:system-ui,sans-serif;padding:24px;color:#111}table{width:100%;border-collapse:collapse}th,td{border:1px solid #d4d4d8;padding:8px;text-align:left}@media print{body{padding:0}}</style>`,
    `</head><body><h1>${escapeHtml(task.title)}</h1><table><thead><tr><th>${escapeHtml(m.t("kanban", "records.colRound"))}</th><th>${escapeHtml(m.t("kanban", "records.colTask"))}</th><th>${escapeHtml(m.t("kanban", "records.colConclusion"))}</th><th>${escapeHtml(m.t("kanban", "records.colTokens"))}</th><th>${escapeHtml(m.t("kanban", "records.colPinned"))}</th></tr></thead><tbody>${rows}</tbody></table></body></html>`,
  ].join("");
}

export function exportRoundsByFormat(
  task: JournalTaskNode,
  format: RecordExportFormat,
  locale?: string,
): string {
  if (format === "markdown") return exportRoundsAsMarkdown(task, locale);
  if (format === "json") return exportRoundsAsJson(task);
  if (format === "csv") return exportRoundsAsCsv(task);
  if (format === "html") return exportRoundsAsHtml(task, locale);
  return exportRoundsAsPrintablePdfHtml(task, locale);
}

/**
 * Pure Markdown transform: toggles `📌` on a structured round record line (`① ...`).
 */
export function toggleRoundPinInMarkdown(
  markdown: string,
  roundLineNumber: number,
  expectedLineText?: string,
): BlockMutationTransformResult<Readonly<{ readonly pinned: boolean }>> {
  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  if (!Number.isInteger(roundLineNumber) || roundLineNumber < 0 || roundLineNumber >= lines.length) {
    return Object.freeze({ ok: false, code: "line-out-of-range" });
  }
  const raw = lines[roundLineNumber]!;
  if (expectedLineText !== undefined && raw !== expectedLineText) {
    return Object.freeze({ ok: false, code: "source-changed" });
  }
  const parsed = parseStructuredRoundChild(raw, roundLineNumber);
  if (!parsed) return Object.freeze({ ok: false, code: "invalid-target" });

  const blockMatch = /([ \t]+\^[A-Za-z0-9-]+)?[ \t]*$/.exec(raw);
  const blockSuffix = blockMatch?.[1] ?? "";
  const bodyPart = raw.slice(0, raw.length - (blockMatch?.[0].length ?? 0)).trimEnd();

  let nextLine: string;
  let pinned: boolean;
  if (parsed.pinned) {
    const strippedTrailing = bodyPart.replace(/[ \t]+📌$/, "");
    const nextBody =
      strippedTrailing !== bodyPart
        ? strippedTrailing.trimEnd()
        : bodyPart
            .replace(
              /[ \t]+📌(?=[ \t]+(?:(?:·[ \t]+)?(?:[0-9]+(?:\.[0-9]+)?[kKmM](?:[ \t]*tok(?:ens?)?)?|\[\[[^\]]+\]\])[ \t]*)+$)/,
              "",
            )
            .trimEnd();
    nextLine = `${nextBody}${blockSuffix}`;
    pinned = false;
  } else {
    nextLine = `${bodyPart} 📌${blockSuffix}`;
    pinned = true;
  }
  lines[roundLineNumber] = nextLine;
  return Object.freeze({
    ok: true,
    changed: nextLine !== raw,
    markdown: lines.join(eol),
    meta: Object.freeze({ pinned }),
  });
}

export async function toggleRoundPin(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  roundLineNumber: number,
  expectedLineText?: string,
): Promise<BlockWriteOutcome<Readonly<{ readonly pinned: boolean }>>> {
  return queue.mutate(port, path, (current) =>
    toggleRoundPinInMarkdown(current, roundLineNumber, expectedLineText),
  );
}

export interface RenderRecordViewOptions {
  readonly path: string;
  readonly task: JournalTaskNode;
  readonly stateStore: RecordViewStateStore;
  readonly locale?: string;
  readonly readOnly?: boolean;
  readonly toolbarOnly?: boolean;
  readonly onTogglePin?: (round: JournalRoundRecord) => void | Promise<void>;
  readonly onDelegateRound?: (task: JournalTaskNode, round: JournalRoundRecord) => void | Promise<void>;
  readonly onOpenSession?: (task: JournalTaskNode) => void | Promise<void>;
  readonly onFocusSession?: (sessionId: string) => void;
  readonly onExport?: (format: RecordExportFormat, content: string, task: JournalTaskNode) => void | Promise<void>;
}

const VIEW_MODES: readonly Readonly<{
  readonly mode: RecordViewMode;
  readonly key: "records.viewOutline" | "records.viewTable" | "records.viewCards" | "records.viewTimeline";
}>[] = Object.freeze([
  Object.freeze({ mode: "outline", key: "records.viewOutline" }),
  Object.freeze({ mode: "table", key: "records.viewTable" }),
  Object.freeze({ mode: "cards", key: "records.viewCards" }),
  Object.freeze({ mode: "timeline", key: "records.viewTimeline" }),
]);

const EXPORT_FORMATS: readonly Readonly<{
  readonly format: RecordExportFormat;
  readonly label: string;
}>[] = Object.freeze([
  Object.freeze({ format: "markdown", label: "Markdown" }),
  Object.freeze({ format: "html", label: "HTML" }),
  Object.freeze({ format: "json", label: "JSON" }),
  Object.freeze({ format: "csv", label: "CSV" }),
  Object.freeze({ format: "pdf-print-html", label: "PDF" }),
]);

/**
 * Pure DOM renderer for the 4-View Record Display (`outline / table / cards / timeline`),
 * collapse bar preserving latest + `📌` pinned rounds, 5-format exporter, and round actions (`M09`).
 */
export function renderRecordViewWidget(
  doc: Document,
  options: RenderRecordViewOptions,
): HTMLElement {
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { kanban: kanbanNamespace },
  }) as unknown as KanbanMessages;
  const key = RecordViewStateStore.keyFor(options.path, options.task);
  const state = options.stateStore.getForTask(key, options.task);
  const visibleRounds = visibleRoundsForCollapsedState(options.task.rounds, state.collapsed);
  const visibleConclusions = visibleConclusionsForCollapsedState(
    options.task.conclusions ?? [],
    state.collapsed,
  );
  const sessionChips = taskSessionChips(options.task);

  const root = doc.createElement("div");
  root.className = "spiral-day-records";
  root.dataset.viewMode = state.mode;
  root.dataset.collapsed = String(state.collapsed);

  // Toolbar
  const toolbar = doc.createElement("div");
  toolbar.className = "spiral-day-records__toolbar";

  const modeGroup = doc.createElement("div");
  modeGroup.className = "spiral-day-records__modes";
  for (const def of VIEW_MODES) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "spiral-day-records__mode-btn";
    btn.dataset.recordMode = def.mode;
    btn.dataset.active = String(state.mode === def.mode);
    btn.textContent = messages.t("kanban", def.key);
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      options.stateStore.setMode(key, def.mode);
    });
    modeGroup.append(btn);
  }
  toolbar.append(modeGroup);

  if (sessionChips.length >= 2) {
    const chipGroup = doc.createElement("div");
    chipGroup.className = "spiral-day-records__session-chips";
    for (const chip of sessionChips) {
      const chipEl = doc.createElement("button");
      chipEl.type = "button";
      chipEl.className = "spiral-day-records__session-chip";
      chipEl.dataset.sessionChip = chip.sessionId;
      chipEl.dataset.provider = chip.provider;
      chipEl.textContent = chip.label;
      chipEl.title = chip.label;
      chipEl.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        options.onFocusSession?.(chip.sessionId);
      });
      chipGroup.append(chipEl);
    }
    toolbar.append(chipGroup);
  }

  const collapseBtn = doc.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = "spiral-day-records__collapse-btn";
  collapseBtn.dataset.recordAction = "collapse-toggle";
  const historyCount = options.task.rounds.length + (options.task.conclusions?.length ?? 0);
  collapseBtn.textContent = state.collapsed
    ? messages.t("kanban", "records.expandCount", { count: historyCount })
    : messages.t("kanban", "records.collapseCount", { count: historyCount });
  collapseBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    options.stateStore.toggleCollapsed(key);
  });
  toolbar.append(collapseBtn);

  if (options.onExport) {
    const exportBar = doc.createElement("div");
    exportBar.className = "spiral-day-records__exports";
    for (const fmt of EXPORT_FORMATS) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "spiral-day-records__export-btn";
      btn.dataset.exportFormat = fmt.format;
      btn.textContent = fmt.label;
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const content = exportRoundsByFormat(options.task, fmt.format, options.locale);
        void options.onExport?.(fmt.format, content, options.task);
      });
      exportBar.append(btn);
    }
    toolbar.append(exportBar);
  }
  root.append(toolbar);

  if (options.toolbarOnly) {
    root.dataset.toolbarOnly = "true";
    return root;
  }

  const makeRoundActions = (round: JournalRoundRecord): HTMLElement => {
    const actions = doc.createElement("span");
    actions.className = "spiral-day-records__round-actions";

    if (!options.readOnly && options.onTogglePin) {
      const pinBtn = doc.createElement("button");
      pinBtn.type = "button";
      pinBtn.className = "spiral-day-records__action-btn";
      pinBtn.dataset.roundAction = "pin";
      pinBtn.dataset.pinned = String(round.pinned);
      pinBtn.textContent = "📌";
      pinBtn.title = messages.t("kanban", "records.actionPin");
      pinBtn.addEventListener("click", () => void options.onTogglePin?.(round));
      actions.append(pinBtn);
    }
    if (!options.readOnly && options.onDelegateRound) {
      const delBtn = doc.createElement("button");
      delBtn.type = "button";
      delBtn.className = "spiral-day-records__action-btn";
      delBtn.dataset.roundAction = "delegate";
      delBtn.textContent = "✈️";
      delBtn.title = messages.t("kanban", "records.actionDelegate");
      delBtn.addEventListener("click", () => void options.onDelegateRound?.(options.task, round));
      actions.append(delBtn);
    }
    if (options.onOpenSession) {
      const openBtn = doc.createElement("button");
      openBtn.type = "button";
      openBtn.className = "spiral-day-records__action-btn";
      openBtn.dataset.roundAction = "open-session";
      openBtn.textContent = "↗";
      openBtn.title = messages.t("kanban", "records.actionOpenSession");
      openBtn.addEventListener("click", () => void options.onOpenSession?.(options.task));
      actions.append(openBtn);
    }
    return actions;
  };

function appendPlainTextNode(doc: Document, parent: HTMLElement, text: string): void {
  if (!text) return;
  if (typeof doc.createTextNode === "function") {
    parent.append(doc.createTextNode(text));
    return;
  }
  const span = doc.createElement("span");
  span.textContent = text;
  parent.append(span);
}

/**
 * Safely renders inline backtick code spans (`` `foo` ``) using real DOM text nodes and `<code>` elements.
 * Zero `innerHTML` usage.
 */
function appendInlineFormattedText(doc: Document, parent: HTMLElement, text: string): void {
  if (!text.includes("`")) {
    appendPlainTextNode(doc, parent, text);
    return;
  }
  const pattern = /`([^`\r\n]+)`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendPlainTextNode(doc, parent, text.slice(lastIndex, match.index));
    }
    const code = doc.createElement("code");
    code.className = "spiral-day-records__inline-code";
    code.textContent = match[1]!;
    parent.append(code);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    appendPlainTextNode(doc, parent, text.slice(lastIndex));
  }
}

  // View body
  const hasRowActions =
    (!options.readOnly && Boolean(options.onTogglePin || options.onDelegateRound))
    || Boolean(options.onOpenSession);

  if (state.mode === "table") {
    const table = doc.createElement("table");
    table.className = "spiral-day-records__table";
    const thead = doc.createElement("thead");
    const htr = doc.createElement("tr");
    const headers = [
      messages.t("kanban", "records.colIndex"),
      messages.t("kanban", "records.colTask"),
      messages.t("kanban", "records.colConclusion"),
      messages.t("kanban", "records.colTokens"),
      ...(hasRowActions ? [messages.t("kanban", "records.colActions")] : []),
    ];
    for (const h of headers) {
      const th = doc.createElement("th");
      th.textContent = h;
      htr.append(th);
    }
    thead.append(htr);
    const tbody = doc.createElement("tbody");
    for (const round of visibleRounds) {
      const tr = doc.createElement("tr");
      tr.dataset.roundNumber = String(round.roundNumber);
      tr.dataset.pinned = String(round.pinned);
      const tdNum = doc.createElement("td");
      tdNum.textContent = `#${round.roundNumber}${round.pinned ? " 📌" : ""}`;
      const tdTask = doc.createElement("td");
      appendInlineFormattedText(doc, tdTask, round.taskSummary);
      const tdConcl = doc.createElement("td");
      appendInlineFormattedText(doc, tdConcl, round.conclusion || "—");
      const tdTok = doc.createElement("td");
      tdTok.textContent = round.tokens !== undefined ? formatMetricTokens(round.tokens) : "—";
      if (hasRowActions) {
        const tdAct = doc.createElement("td");
        tdAct.append(makeRoundActions(round));
        tr.append(tdNum, tdTask, tdConcl, tdTok, tdAct);
      } else {
        tr.append(tdNum, tdTask, tdConcl, tdTok);
      }
      tbody.append(tr);
    }
    for (const conclusion of visibleConclusions) {
      const tr = doc.createElement("tr");
      tr.dataset.conclusion = "true";
      tr.dataset.pinned = String(conclusion.pinned);
      const tdNum = doc.createElement("td");
      tdNum.textContent = `💬${conclusion.pinned ? " 📌" : ""}`;
      const tdTask = doc.createElement("td");
      tdTask.textContent = conclusion.provider ? `@${conclusion.provider}` : "—";
      const tdConcl = doc.createElement("td");
      appendInlineFormattedText(doc, tdConcl, conclusion.summary || "—");
      const tdTok = doc.createElement("td");
      tdTok.textContent = conclusion.tokens !== undefined ? formatMetricTokens(conclusion.tokens) : "—";
      if (hasRowActions) {
        tr.append(tdNum, tdTask, tdConcl, tdTok, doc.createElement("td"));
      } else {
        tr.append(tdNum, tdTask, tdConcl, tdTok);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    root.append(table);
  } else if (state.mode === "cards") {
    const grid = doc.createElement("div");
    grid.className = "spiral-day-records__cards";
    for (const round of visibleRounds) {
      const card = doc.createElement("article");
      card.className = "spiral-day-records__card";
      card.dataset.roundNumber = String(round.roundNumber);
      card.dataset.pinned = String(round.pinned);
      const head = doc.createElement("div");
      head.className = "spiral-day-records__card-head";
      const headMeta = doc.createElement("span");
      headMeta.className = "spiral-day-records__card-meta";
      const badge = doc.createElement("strong");
      badge.textContent = `#${round.roundNumber}${round.pinned ? " 📌" : ""}`;
      headMeta.append(badge);
      if (round.tokens !== undefined) {
        const tokPill = doc.createElement("span");
        tokPill.className = "spiral-day-records__token-pill";
        tokPill.textContent = formatMetricTokens(round.tokens);
        headMeta.append(tokPill);
      }
      head.append(headMeta, makeRoundActions(round));
      const taskP = doc.createElement("div");
      taskP.className = "spiral-day-records__card-task";
      appendInlineFormattedText(doc, taskP, round.taskSummary);
      const conclP = doc.createElement("div");
      conclP.className = "spiral-day-records__card-conclusion";
      appendInlineFormattedText(doc, conclP, round.conclusion || "—");
      card.append(head, taskP, conclP);
      grid.append(card);
    }
    for (const conclusion of visibleConclusions) {
      const card = doc.createElement("article");
      card.className = "spiral-day-records__card spiral-day-records__card--conclusion";
      card.dataset.conclusion = "true";
      card.dataset.pinned = String(conclusion.pinned);
      const head = doc.createElement("div");
      head.className = "spiral-day-records__card-head";
      const headMeta = doc.createElement("span");
      headMeta.className = "spiral-day-records__card-meta";
      const badge = doc.createElement("strong");
      badge.textContent = `💬${conclusion.pinned ? " 📌" : ""}`;
      headMeta.append(badge);
      if (conclusion.provider) {
        const provPill = doc.createElement("span");
        provPill.className = "spiral-day-records__token-pill";
        provPill.textContent = `@${conclusion.provider}`;
        headMeta.append(provPill);
      }
      if (conclusion.tokens !== undefined) {
        const tokPill = doc.createElement("span");
        tokPill.className = "spiral-day-records__token-pill";
        tokPill.textContent = formatMetricTokens(conclusion.tokens);
        headMeta.append(tokPill);
      }
      head.append(headMeta);
      const summary = doc.createElement("div");
      summary.className = "spiral-day-records__card-conclusion";
      appendInlineFormattedText(doc, summary, conclusion.summary || "—");
      card.append(head, summary);
      grid.append(card);
    }
    root.append(grid);
  } else if (state.mode === "timeline") {
    const list = doc.createElement("ol");
    list.className = "spiral-day-records__timeline";
    for (const round of visibleRounds) {
      const li = doc.createElement("li");
      li.className = "spiral-day-records__timeline-item";
      li.dataset.roundNumber = String(round.roundNumber);
      li.dataset.pinned = String(round.pinned);
      const dot = doc.createElement("span");
      dot.className = "spiral-day-records__timeline-dot";
      const content = doc.createElement("div");
      content.className = "spiral-day-records__timeline-body";
      const prefix = doc.createElement("strong");
      prefix.className = "spiral-day-records__timeline-num";
      prefix.textContent = `#${round.roundNumber}${round.pinned ? " 📌" : ""} `;
      content.append(prefix);
      appendInlineFormattedText(doc, content, round.taskSummary);
      if (round.conclusion) {
        appendPlainTextNode(doc, content, " → ");
        appendInlineFormattedText(doc, content, round.conclusion);
      }
      if (round.tokens !== undefined) {
        const tokPill = doc.createElement("span");
        tokPill.className = "spiral-day-records__token-pill";
        tokPill.textContent = formatMetricTokens(round.tokens);
        appendPlainTextNode(doc, content, " ");
        content.append(tokPill);
      }
      li.append(dot, content, makeRoundActions(round));
      list.append(li);
    }
    for (const conclusion of visibleConclusions) {
      const li = doc.createElement("li");
      li.className = "spiral-day-records__timeline-item spiral-day-records__timeline-item--conclusion";
      li.dataset.conclusion = "true";
      li.dataset.pinned = String(conclusion.pinned);
      const dot = doc.createElement("span");
      dot.className = "spiral-day-records__timeline-dot";
      const content = doc.createElement("div");
      content.className = "spiral-day-records__timeline-body";
      const prefix = doc.createElement("strong");
      prefix.className = "spiral-day-records__timeline-num";
      prefix.textContent = `💬${conclusion.pinned ? " 📌" : ""} `;
      content.append(prefix);
      if (conclusion.provider) {
        appendPlainTextNode(doc, content, `@${conclusion.provider} `);
      }
      appendInlineFormattedText(doc, content, conclusion.summary || "—");
      if (conclusion.tokens !== undefined) {
        const tokPill = doc.createElement("span");
        tokPill.className = "spiral-day-records__token-pill";
        tokPill.textContent = formatMetricTokens(conclusion.tokens);
        appendPlainTextNode(doc, content, " ");
        content.append(tokPill);
      }
      li.append(dot, content);
      list.append(li);
    }
    root.append(list);
  } else {
    const ul = doc.createElement("ul");
    ul.className = "spiral-day-records__outline";
    for (const round of visibleRounds) {
      const li = doc.createElement("li");
      li.className = "spiral-day-records__outline-item";
      li.dataset.roundNumber = String(round.roundNumber);
      li.dataset.pinned = String(round.pinned);
      const text = doc.createElement("span");
      appendPlainTextNode(doc, text, `#${round.roundNumber}${round.pinned ? " 📌" : ""} `);
      appendInlineFormattedText(doc, text, round.taskSummary);
      if (round.conclusion) {
        appendPlainTextNode(doc, text, " — ");
        appendInlineFormattedText(doc, text, round.conclusion);
      }
      if (round.tokens !== undefined) {
        const tokPill = doc.createElement("span");
        tokPill.className = "spiral-day-records__token-pill";
        tokPill.textContent = formatMetricTokens(round.tokens);
        appendPlainTextNode(doc, text, " ");
        text.append(tokPill);
      }
      li.append(text, makeRoundActions(round));
      ul.append(li);
    }
    for (const conclusion of visibleConclusions) {
      const li = doc.createElement("li");
      li.className = "spiral-day-records__outline-item spiral-day-records__outline-item--conclusion";
      li.dataset.conclusion = "true";
      li.dataset.pinned = String(conclusion.pinned);
      const text = doc.createElement("span");
      appendPlainTextNode(doc, text, `💬${conclusion.pinned ? " 📌" : ""} `);
      if (conclusion.provider) {
        appendPlainTextNode(doc, text, `@${conclusion.provider} `);
      }
      appendInlineFormattedText(doc, text, conclusion.summary || "—");
      if (conclusion.tokens !== undefined) {
        const tokPill = doc.createElement("span");
        tokPill.className = "spiral-day-records__token-pill";
        tokPill.textContent = formatMetricTokens(conclusion.tokens);
        appendPlainTextNode(doc, text, " ");
        text.append(tokPill);
      }
      li.append(text);
      ul.append(li);
    }
    root.append(ul);
  }

  return root;
}

export interface RecordViewsExtensionDependencies {
  readonly stateStore: RecordViewStateStore;
  readonly getActiveFilePath: () => string | undefined;
  readonly getLocale: () => string;
  readonly onTogglePin: (path: string, round: JournalRoundRecord) => void | Promise<void>;
  readonly onDelegateRound?: (task: JournalTaskNode, round: JournalRoundRecord) => void | Promise<void>;
  readonly onOpenSession?: (task: JournalTaskNode) => void | Promise<void>;
  readonly onFocusSession?: (sessionId: string) => void;
  readonly onExport?: (format: RecordExportFormat, content: string, task: JournalTaskNode) => void | Promise<void>;
  readonly journalDocField?: StateField<JournalDocument>;
  readonly livePreviewField?: StateField<boolean>;
}

function isRecordViewSourceMode(state: EditorState, livePreviewField?: StateField<boolean>): boolean {
  if (!livePreviewField) return false;
  return state.field(livePreviewField, false) === false;
}

class RecordViewWidget extends WidgetType {
  readonly #options: RenderRecordViewOptions;
  readonly #signature: string;

  constructor(options: RenderRecordViewOptions, signature: string) {
    super();
    this.#options = options;
    this.#signature = signature;
  }

  override eq(other: RecordViewWidget): boolean {
    return other.#signature === this.#signature;
  }

  override toDOM(view: EditorView): HTMLElement {
    return renderRecordViewWidget(view.dom.ownerDocument, this.#options);
  }
}

function walkTasksWithRounds(
  tasks: readonly JournalTaskNode[],
  out: JournalTaskNode[],
): void {
  for (const task of tasks) {
    // Concise mode writes conclusion-only histories (`- 💬`), so those tasks must mount too.
    if (task.rounds.length > 0 || (task.conclusions?.length ?? 0) > 0) out.push(task);
    if (task.children.length > 0) walkTasksWithRounds(task.children, out);
  }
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

function computeContiguousRoundsReplaceRange(
  state: EditorState,
  task: JournalTaskNode,
): Readonly<{ readonly from: number; readonly to: number }> | undefined {
  // Concise mode writes conclusion-only histories (`- 💬`), so both record kinds share the
  // replace range; a non-contiguous block keeps the point-widget fallback.
  const lineNumbers = [
    ...task.rounds.map((round) => round.lineNumber),
    ...(task.conclusions ?? []).map((conclusion) => conclusion.lineNumber),
  ];
  if (lineNumbers.length === 0) return undefined;
  const uniqueLines = [...new Set(lineNumbers)].sort((a, b) => a - b);
  const firstLine = uniqueLines[0]!;
  const lastLine = uniqueLines[uniqueLines.length - 1]!;
  if (firstLine <= task.lineNumber) return undefined;
  if (lastLine - firstLine + 1 !== uniqueLines.length) return undefined;
  if (firstLine + 1 > state.doc.lines || lastLine + 1 > state.doc.lines) return undefined;
  return Object.freeze({
    from: state.doc.line(firstLine + 1).from,
    to: state.doc.line(lastLine + 1).to,
  });
}

export function createRecordViewsExtension(deps: RecordViewsExtensionDependencies): Extension {
  const ownDocField = deps.journalDocField ? undefined : createJournalDocField(deps.getActiveFilePath);
  const docField = deps.journalDocField ?? ownDocField!;

  interface RecordViewsFieldState {
    readonly decorations: DecorationSet;
    readonly replaceRanges: readonly Readonly<{ readonly from: number; readonly to: number }>[];
  }

  const buildDecorations = (state: EditorState): RecordViewsFieldState => {
    if (isRecordViewSourceMode(state, deps.livePreviewField)) {
      return { decorations: Decoration.none, replaceRanges: [] };
    }
    const doc =
      state.field(docField, false)
      ?? parseJournalDocumentCached(deps.getActiveFilePath() ?? "", state.doc.toString());
    const path = doc.path;
    const tasksWithRounds: JournalTaskNode[] = [];
    walkTasksWithRounds(doc.tasks, tasksWithRounds);

    const widgets: Array<{ from: number; to: number; dec: Decoration }> = [];
    const replaceRanges: Array<Readonly<{ readonly from: number; readonly to: number }>> = [];
    for (const task of tasksWithRounds) {
      const oneBased = task.lineNumber + 1;
      if (oneBased < 1 || oneBased > state.doc.lines) continue;
      const line = state.doc.line(oneBased);
      const key = RecordViewStateStore.keyFor(path, task);
      const st = deps.stateStore.getForTask(key, task);
      // In expanded Outline mode, show only the compact toolbar directly above the first round line
      // so the toolbar stays anchored in one spot (below ⏱/🔗) across all mode switches.
      // In Table/Cards/Timeline or Collapsed mode, replace the raw ①/②/③ round lines in-place when cursor is away.
      const locale = deps.getLocale();
      const toolbarOnly = !st.collapsed && st.mode === "outline";
      const sig = `${key}|L${task.lineNumber}|${locale}|${st.mode}|${st.collapsed}|${toolbarOnly}|${task.rounds.map((r) => `L${r.lineNumber}:${r.roundNumber}:${r.pinned}:${r.tokens ?? ""}:${r.taskSummary}:${r.conclusion}`).join("|")}|${(task.conclusions ?? []).map((c) => `C${c.lineNumber}:${c.pinned}:${c.tokens ?? ""}:${c.summary}`).join("|")}|${task.sessionLinks.map((link) => `${link.provider}:${link.sessionId ?? link.uri}`).join("|")}`;
      const renderOpts: RenderRecordViewOptions = {
        path,
        task,
        stateStore: deps.stateStore,
        locale,
        ...(toolbarOnly ? { toolbarOnly: true } : {}),
        onTogglePin: (round) => deps.onTogglePin(path, round),
        ...(deps.onDelegateRound ? { onDelegateRound: deps.onDelegateRound } : {}),
        ...(deps.onOpenSession ? { onOpenSession: deps.onOpenSession } : {}),
        ...(deps.onFocusSession ? { onFocusSession: deps.onFocusSession } : {}),
        ...(deps.onExport ? { onExport: deps.onExport } : {}),
      };

      const roundRange = computeContiguousRoundsReplaceRange(state, task);
      const replaceRange = !toolbarOnly ? roundRange : undefined;
      if (replaceRange) replaceRanges.push(replaceRange);
      if (!toolbarOnly && replaceRange && !selectionOverlapsRange(state, replaceRange.from, replaceRange.to)) {
        widgets.push({
          from: replaceRange.from,
          to: replaceRange.to,
          dec: Decoration.replace({
            widget: new RecordViewWidget(renderOpts, sig),
            block: true,
          }),
        });
      } else if (roundRange) {
        widgets.push({
          from: roundRange.from,
          to: roundRange.from,
          dec: Decoration.widget({
            widget: new RecordViewWidget(renderOpts, sig),
            side: -1,
            block: true,
          }),
        });
      } else {
        widgets.push({
          from: line.to,
          to: line.to,
          dec: Decoration.widget({
            widget: new RecordViewWidget(renderOpts, sig),
            side: 4,
            block: true,
          }),
        });
      }
    }

    widgets.sort((a, b) => a.from - b.from || a.to - b.to);
    return {
      decorations: Decoration.set(widgets.map((w) => w.dec.range(w.from, w.to)), true),
      replaceRanges,
    };
  };

  const decorationField = StateField.define<RecordViewsFieldState>({
    create(state) {
      return buildDecorations(state);
    },
    update(prev, tr) {
      const wasSource = isRecordViewSourceMode(tr.startState, deps.livePreviewField);
      const nowSource = isRecordViewSourceMode(tr.state, deps.livePreviewField);
      if (nowSource) {
        return wasSource ? prev : { decorations: Decoration.none, replaceRanges: [] };
      }
      const shouldRefresh =
        wasSource !== nowSource
        || tr.docChanged
        || tr.effects.some(
          (effect) =>
            effect.is(refreshRecordViewsEffect)
            || effect.is(refreshJournalWidgetsEffect)
            || effect.is(setJournalPathEffect),
        );
      if (shouldRefresh) return buildDecorations(tr.state);
      if (
        tr.selection
        && prev.replaceRanges.length > 0
        && selectionLineSignature(tr.startState) !== selectionLineSignature(tr.state)
      ) {
        for (let i = 0; i < prev.replaceRanges.length; i += 1) {
          const r = prev.replaceRanges[i]!;
          if (selectionOverlapsRange(tr.startState, r.from, r.to) !== selectionOverlapsRange(tr.state, r.from, r.to)) {
            return buildDecorations(tr.state);
          }
        }
      }
      return prev;
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });

  const storeBridge = ViewPlugin.fromClass(
    class {
      readonly #unsub: () => void;
      #destroyed = false;
      constructor(view: EditorView) {
        this.#unsub = deps.stateStore.subscribe(() => {
          if (this.#destroyed) return;
          try {
            view.dispatch({ effects: refreshRecordViewsEffect.of(undefined) });
          } catch {
            queueMicrotask(() => {
              if (!this.#destroyed) {
                try {
                  view.dispatch({ effects: refreshRecordViewsEffect.of(undefined) });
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
  );

  return [...(ownDocField ? [ownDocField] : []), decorationField, storeBridge];
}

const READING_ROUND_PREFIX_RE = /^(?:[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,4}[ \t]|💬[ \t])/;

function isInsideNestedEmbedEl(node: HTMLElement, root: HTMLElement): boolean {
  let cur = node.parentElement;
  while (cur && cur !== root) {
    if (
      cur.classList?.contains("internal-embed")
      || cur.classList?.contains("markdown-embed")
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function leadingTextOfLi(li: Element): string {
  const parts: string[] = [];
  for (const child of Array.from(li.childNodes ?? [])) {
    if (child.nodeType === 3) {
      parts.push(child.textContent ?? "");
    } else if (child.nodeType === 1) {
      const el = child as HTMLElement;
      const tag = el.tagName?.toUpperCase?.() ?? "";
      if (el.classList?.contains("list-bullet") || el.classList?.contains("list-collapse-indicator")) {
        continue;
      }
      if (tag === "UL" || tag === "OL" || tag === "DIV") break;
      parts.push(el.textContent ?? "");
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function findMatchingRecordTaskLi(
  root: HTMLElement,
  task: JournalTaskNode,
  lineStart: number,
  usedLis: Set<HTMLElement>,
): HTMLElement | undefined {
  if (typeof root.querySelectorAll !== "function") return undefined;
  const listItems = Array.from(root.querySelectorAll("li")).filter(
    (li) => !usedLis.has(li) && !isInsideNestedEmbedEl(li, root),
  );
  if (listItems.length === 0) return undefined;

  for (const li of listItems) {
    if (typeof li.getAttribute !== "function") break;
    const dataLine = li.getAttribute("data-line");
    if (dataLine === null) continue;
    const parsedLine = Number.parseInt(dataLine, 10);
    if (parsedLine === task.lineNumber || parsedLine === task.lineNumber - lineStart) {
      usedLis.add(li);
      return li;
    }
  }

  const needle = task.title.trim().toLowerCase();
  if (!needle) return undefined;
  for (const li of listItems) {
    const leading = leadingTextOfLi(li).toLowerCase();
    if (leading.includes(needle)) {
      usedLis.add(li);
      return li;
    }
  }
  return undefined;
}

function findRoundListItems(parentLi: HTMLElement | undefined): {
  readonly childList?: Element;
  readonly firstRoundLi?: Element;
  readonly roundLis: readonly Element[];
} {
  if (!parentLi) return { roundLis: [] };
  const roundLis: Element[] = [];
  let childList: Element | undefined;
  let firstRoundLi: Element | undefined;
  for (const child of Array.from(parentLi.children ?? [])) {
    if (child.tagName?.toUpperCase?.() !== "UL") continue;
    for (const li of Array.from(child.children ?? [])) {
      if (li.tagName?.toUpperCase?.() !== "LI") continue;
      if (READING_ROUND_PREFIX_RE.test(leadingTextOfLi(li))) {
        if (!childList) childList = child;
        if (!firstRoundLi) firstRoundLi = li;
        roundLis.push(li);
      }
    }
  }
  return {
    ...(childList ? { childList } : {}),
    ...(firstRoundLi ? { firstRoundLi } : {}),
    roundLis,
  };
}

function setRecordHostChild(host: HTMLElement, nextChild: HTMLElement): void {
  for (const existing of Array.from(host.childNodes ?? [])) {
    (existing as unknown as { remove?: () => void }).remove?.();
  }
  host.append(nextChild);
}

/**
 * Reading View MarkdownPostProcessor rendering live-interactive 4-View record widgets
 * anchored directly inside each owning task `<li>` (above its round bullets, below `⏱`/`🔗`).
 */
export function createRecordViewsPostProcessor(
  stateStore: RecordViewStateStore,
  getLocale: () => string,
  createRenderChild?: ReadingViewRenderChildFactory,
  onExport?: (format: RecordExportFormat, content: string, task: JournalTaskNode) => void | Promise<void>,
  subscribeLocale?: (listener: () => void) => () => void,
  onFocusSession?: (sessionId: string) => void,
): MarkdownPostProcessor {
  return (element, ctx) => {
    const section = ctx.getSectionInfo(element);
    if (!section) return;
    const doc = parseJournalDocumentCached(ctx.sourcePath, section.text);
    const allTasksWithRounds: JournalTaskNode[] = [];
    walkTasksWithRounds(doc.tasks, allTasksWithRounds);
    const hasBounds = Number.isInteger(section.lineStart) && Number.isInteger(section.lineEnd);
    const matchedTasks = allTasksWithRounds.filter(
      (task) => !hasBounds || (task.lineNumber >= section.lineStart && task.lineNumber <= section.lineEnd),
    );
    if (matchedTasks.length === 0) return;

    const usedLis = new Set<HTMLElement>();
    for (const task of matchedTasks) {
      const matchedLi = findMatchingRecordTaskLi(element, task, section.lineStart ?? 0, usedLis);
      const { childList, firstRoundLi, roundLis } = findRoundListItems(matchedLi);
      const host = element.ownerDocument.createElement("div");
      host.className = "spiral-day-rv-records-host";

      if (childList && firstRoundLi && typeof childList.insertBefore === "function") {
        childList.insertBefore(host, firstRoundLi);
      } else if (matchedLi) {
        matchedLi.append(host);
      } else {
        element.append(host);
      }

      const key = RecordViewStateStore.keyFor(ctx.sourcePath, task);
      const renderIntoHost = (): void => {
        const st = stateStore.getForTask(key, task);
        const hasRawRoundLis = roundLis.length > 0;
        const toolbarOnly = hasRawRoundLis && !st.collapsed && st.mode === "outline";
        const widget = renderRecordViewWidget(element.ownerDocument, {
          path: ctx.sourcePath,
          task,
          stateStore,
          locale: getLocale(),
          readOnly: true,
          ...(toolbarOnly ? { toolbarOnly: true } : {}),
          ...(onExport ? { onExport } : {}),
          ...(onFocusSession ? { onFocusSession } : {}),
        });
        setRecordHostChild(host, widget);
        const hideRawRounds = !toolbarOnly;
        for (const rLi of roundLis) {
          if (hideRawRounds) rLi.classList?.add("spiral-day-rv-hidden");
          else rLi.classList?.remove("spiral-day-rv-hidden");
        }
      };

      renderIntoHost();
      if (typeof ctx.addChild === "function") {
        let unsubStore: (() => void) | undefined;
        let unsubLocale: (() => void) | undefined;
        const onLoad = (): void => {
          unsubStore?.();
          unsubLocale?.();
          unsubStore = stateStore.subscribe(renderIntoHost);
          unsubLocale = subscribeLocale?.(renderIntoHost);
        };
        const onUnload = (): void => {
          unsubStore?.();
          unsubLocale?.();
          unsubStore = undefined;
          unsubLocale = undefined;
        };
        if (createRenderChild) {
          ctx.addChild(createRenderChild(host, onLoad, onUnload));
        } else {
          onLoad();
          ctx.addChild({
            containerEl: host,
            onload: onLoad,
            onunload: onUnload,
            load: onLoad,
            unload: onUnload,
          } as unknown as MarkdownRenderChild);
        }
      }
    }
  };
}
