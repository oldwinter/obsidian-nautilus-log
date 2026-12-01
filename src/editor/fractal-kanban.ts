import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import type { MarkdownPostProcessor } from "obsidian";
import { indentationWidth, parseV2ListLine } from "../core/grammar-v2";
import { V2_STATUS_META } from "../core/task-state";
import { detectLineEnding } from "../core/text-lines";
import type {
  AgentProviderId,
  JournalDocument,
  JournalTaskNode,
  KanbanLane,
  TaskPriority,
  V2TaskStatus,
} from "../core/v2-types";
import { enKanban, type KanbanCatalog } from "../i18n/locales/en/kanban";
import { zhCNKanban } from "../i18n/locales/zh-CN/kanban";
import { createMessages, defineLocaleNamespace } from "../i18n/resolver";
import type { Messages } from "../i18n/types";
import {
  locateAnchoredLine,
  type BlockAnchor,
  type BlockMutationTransformResult,
  type BlockWriteOutcome,
  type BlockWriteQueue,
  type JournalTextPort,
} from "../workspace/block-write-queue";
import { parseJournalDocumentCached } from "../workspace/journal-parser";
import type { ResolvedMirrorCard } from "../workspace/mirror-sync";
import {
  createJournalDocField,
  refreshJournalWidgetsEffect,
  setJournalPathEffect,
} from "./journal-doc-field";

export const refreshFractalKanbanEffect = StateEffect.define<void>();

export const kanbanNamespace = defineLocaleNamespace("kanban", enKanban, zhCNKanban);
export type KanbanMessages = Messages<{ readonly kanban: KanbanCatalog }>;

export type KanbanGroupBy = "status" | "agent";
export type KanbanZoomLevel = "compact" | "normal" | "large";

export interface KanbanNodeViewState {
  readonly expanded: boolean;
  readonly groupBy: KanbanGroupBy;
  readonly zoom: KanbanZoomLevel;
}

const DEFAULT_KANBAN_STATE: KanbanNodeViewState = Object.freeze({
  expanded: false,
  groupBy: "status",
  zoom: "normal",
});

const MAX_KANBAN_STATE_ENTRIES = 500;

/**
 * Pure ephemeral UI state store for in-place Fractal Kanban boards (`M05`).
 * Opening, collapsing, zooming, or regrouping NEVER mutates Markdown source.
 */
export class KanbanBoardStateStore {
  readonly #state = new Map<string, KanbanNodeViewState>();
  readonly #listeners = new Set<() => void>();

  static keyFor(path: string, node: Pick<JournalTaskNode, "blockId" | "lineNumber">): string {
    return `${path}::${node.blockId ?? `L${node.lineNumber}`}`;
  }

  get(key: string): KanbanNodeViewState {
    return this.#state.get(key) ?? DEFAULT_KANBAN_STATE;
  }

  #setBounded(key: string, value: KanbanNodeViewState): void {
    if (this.#state.has(key)) this.#state.delete(key);
    else if (this.#state.size >= MAX_KANBAN_STATE_ENTRIES) {
      const oldest = this.#state.keys().next().value;
      if (oldest !== undefined) this.#state.delete(oldest);
    }
    this.#state.set(key, value);
  }

  setExpanded(key: string, expanded: boolean): KanbanNodeViewState {
    const next = Object.freeze({ ...this.get(key), expanded });
    this.#setBounded(key, next);
    this.#emit();
    return next;
  }

  toggleExpanded(key: string): KanbanNodeViewState {
    return this.setExpanded(key, !this.get(key).expanded);
  }

  setGroupBy(key: string, groupBy: KanbanGroupBy): KanbanNodeViewState {
    const next = Object.freeze({ ...this.get(key), groupBy });
    this.#setBounded(key, next);
    this.#emit();
    return next;
  }

  setZoom(key: string, zoom: KanbanZoomLevel): KanbanNodeViewState {
    const next = Object.freeze({ ...this.get(key), zoom });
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

export interface KanbanCardModel {
  readonly id: string;
  readonly title: string;
  readonly status: V2TaskStatus;
  readonly lane: KanbanLane;
  readonly priority?: TaskPriority;
  readonly provider?: AgentProviderId;
  readonly batchTag?: "B1" | "B2" | "B3";
  readonly isMirror: boolean;
  readonly sourcePath: string;
  readonly lineNumber?: number;
  readonly rawLine?: string;
  readonly blockId?: string;
  readonly mirrorCard?: ResolvedMirrorCard;
  readonly conclusion?: string;
}

export function laneToTargetStatus(lane: KanbanLane): V2TaskStatus {
  if (lane === "TODO") return "TODO";
  if (lane === "DOING") return "DOING";
  if (lane === "REVIEW") return "TOREVIEW";
  return "DONE";
}

function extractBatchTag(title: string): "B1" | "B2" | "B3" | undefined {
  const match = /\[B([123])\]/.exec(title);
  if (!match?.[1]) return undefined;
  return `B${match[1]}` as "B1" | "B2" | "B3";
}

/**
 * Extracts every task node inside `doc` eligible for in-place Fractal Kanban (`>= 2` children + mirror embeds).
 * Supports fractal nesting across arbitrary depth levels.
 */
export function extractKanbanParentNodes(doc: JournalDocument): readonly JournalTaskNode[] {
  const parents: JournalTaskNode[] = [];
  const visit = (nodes: readonly JournalTaskNode[]): void => {
    for (const node of nodes) {
      if (node.children.length + node.mirrorRefs.length >= 2) {
        parents.push(node);
      }
      if (node.children.length > 0) visit(node.children);
    }
  };
  visit(doc.tasks);
  return Object.freeze(parents);
}

/**
 * Builds normalized Kanban cards combining local child tasks and cross-note resolved Mirror Cards.
 */
export function buildKanbanCards(
  parentNode: JournalTaskNode,
  resolvedMirrors: readonly ResolvedMirrorCard[] = [],
): readonly KanbanCardModel[] {
  const cards: KanbanCardModel[] = [];

  for (const child of parentNode.children) {
    const provider = child.mention?.provider ?? child.sessionLinks[0]?.provider;
    const batchTag = extractBatchTag(child.title);
    const conclusion = child.rounds[child.rounds.length - 1]?.conclusion;
    cards.push(
      Object.freeze({
        id: child.id,
        title: child.title,
        status: child.status,
        lane: V2_STATUS_META[child.status].kanbanLane,
        ...(child.priority ? { priority: child.priority } : {}),
        ...(provider ? { provider } : {}),
        ...(batchTag ? { batchTag } : {}),
        isMirror: false,
        sourcePath: child.path,
        lineNumber: child.lineNumber,
        rawLine: child.rawFirstLine,
        ...(child.blockId ? { blockId: child.blockId } : {}),
        ...(conclusion ? { conclusion } : {}),
      }),
    );
  }

  for (const mirror of resolvedMirrors) {
    const batchTag = extractBatchTag(mirror.title);
    cards.push(
      Object.freeze({
        id: `mirror-${mirror.resolvedPath}-${mirror.ref.targetBlockId}`,
        title: mirror.title,
        status: mirror.status,
        lane: V2_STATUS_META[mirror.status].kanbanLane,
        ...(mirror.priority ? { priority: mirror.priority } : {}),
        ...(mirror.provider ? { provider: mirror.provider } : {}),
        ...(batchTag ? { batchTag } : {}),
        isMirror: true,
        sourcePath: mirror.resolvedPath,
        ...(mirror.sourceLineNumber !== undefined ? { lineNumber: mirror.sourceLineNumber } : {}),
        blockId: mirror.ref.targetBlockId,
        mirrorCard: mirror,
        ...(mirror.conclusion ? { conclusion: mirror.conclusion } : {}),
      }),
    );
  }

  return Object.freeze(cards);
}

/**
 * Pure Markdown transform: inserts a new child card `- TODO [@provider] <title>` beneath `parentAnchor`.
 */
export function appendKanbanChildInMarkdown(
  markdown: string,
  parentAnchor: BlockAnchor,
  title: string,
  provider?: AgentProviderId,
): BlockMutationTransformResult<Readonly<{ readonly insertedLineNumber: number }>> {
  const cleanTitle = title.trim();
  if (!cleanTitle) return Object.freeze({ ok: false, code: "invalid-target" });
  const located = locateAnchoredLine(markdown, parentAnchor);
  if (!located.ok) return located;

  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  const parentLine = lines[located.lineNumber]!;
  const parsedParent = parseV2ListLine(parentLine);
  if (!parsedParent) return Object.freeze({ ok: false, code: "invalid-target" });

  const parentWs = /^([ \t]*)/.exec(parentLine)![1]!;
  const childIndent = `${parentWs}  `;
  let insertAt = located.lineNumber + 1;
  for (let i = located.lineNumber + 1; i < lines.length; i += 1) {
    const candidate = lines[i]!;
    if (candidate.trim() === "") break;
    if (indentationWidth(/^([ \t]*)/.exec(candidate)![1]!) <= parsedParent.indent) break;
    insertAt = i + 1;
  }

  const mentionToken = provider ? `@${provider} ` : "";
  lines.splice(insertAt, 0, `${childIndent}- TODO ${mentionToken}${cleanTitle}`);
  return Object.freeze({
    ok: true,
    changed: true,
    markdown: lines.join(eol),
    meta: Object.freeze({ insertedLineNumber: insertAt }),
  });
}

export async function appendKanbanChild(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  parentAnchor: BlockAnchor,
  title: string,
  provider?: AgentProviderId,
): Promise<BlockWriteOutcome<Readonly<{ readonly insertedLineNumber: number }>>> {
  return queue.mutate(port, path, (current) =>
    appendKanbanChildInMarkdown(current, parentAnchor, title, provider),
  );
}

export interface RenderFractalKanbanOptions {
  readonly path: string;
  readonly parentNode: JournalTaskNode;
  readonly resolvedMirrors?: readonly ResolvedMirrorCard[];
  readonly stateStore: KanbanBoardStateStore;
  readonly locale?: string;
  readonly readOnly?: boolean;
  readonly availableProviders?: readonly AgentProviderId[];
  readonly onMoveCardStatus?: (card: KanbanCardModel, nextStatus: V2TaskStatus) => void | Promise<void>;
  readonly onQuickAddChild?: (
    parentNode: JournalTaskNode,
    title: string,
    provider?: AgentProviderId,
  ) => void | Promise<void>;
  readonly onBulkUpdateStatus?: (
    cards: readonly KanbanCardModel[],
    nextStatus: V2TaskStatus,
  ) => void | Promise<void>;
  readonly onOpenWorkbench?: (parentNode: JournalTaskNode) => void | Promise<void>;
  readonly onJumpToCard?: (card: KanbanCardModel) => void | Promise<void>;
}

const KANBAN_LANES: readonly Readonly<{
  readonly lane: KanbanLane;
  readonly key: "kanban.laneTodo" | "kanban.laneDoing" | "kanban.laneReview" | "kanban.laneDone";
}>[] = Object.freeze([
  Object.freeze({ lane: "TODO", key: "kanban.laneTodo" }),
  Object.freeze({ lane: "DOING", key: "kanban.laneDoing" }),
  Object.freeze({ lane: "REVIEW", key: "kanban.laneReview" }),
  Object.freeze({ lane: "DONE", key: "kanban.laneDone" }),
]);

/**
 * Pure DOM renderer for an in-place Fractal Kanban toggle pill & expandable 4-column board (`M05`).
 * Zero Markdown mutations on toggle/regroup/zoom; writes only on explicit card drag, quick-add, or bulk update.
 */
export function renderFractalKanbanBoard(
  doc: Document,
  options: RenderFractalKanbanOptions,
): HTMLElement {
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { kanban: kanbanNamespace },
  }) as unknown as KanbanMessages;
  const key = KanbanBoardStateStore.keyFor(options.path, options.parentNode);
  const state = options.stateStore.get(key);
  const cards = buildKanbanCards(options.parentNode, options.resolvedMirrors ?? []);
  const pendingMirrorCount = Math.max(
    0,
    options.parentNode.mirrorRefs.length - (options.resolvedMirrors?.length ?? 0),
  );
  const doneCount = cards.filter((c) => c.lane === "DONE").length;
  const pct = cards.length > 0 ? Math.round((doneCount / cards.length) * 100) : 0;

  const container = doc.createElement("div");
  container.className = "spiral-day-kanban";
  container.dataset.expanded = String(state.expanded);
  container.dataset.zoom = state.zoom;
  container.dataset.groupBy = state.groupBy;

  // Inline toggle pill
  const toggleBtn = doc.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "spiral-day-kanban__toggle-pill";
  toggleBtn.dataset.kanbanAction = "toggle";
  toggleBtn.textContent = state.expanded
    ? messages.t("kanban", "kanban.backToOutline")
    : messages.t("kanban", "kanban.toggleBoard", { count: cards.length + pendingMirrorCount });
  toggleBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    options.stateStore.toggleExpanded(key);
  });
  container.append(toggleBtn);

  if (!state.expanded) return container;

  const board = doc.createElement("div");
  board.className = "spiral-day-kanban__board";

  // Header toolbar
  const header = doc.createElement("div");
  header.className = "spiral-day-kanban__header";

  const progressWrap = doc.createElement("div");
  progressWrap.className = "spiral-day-kanban__progress";
  const progressText = doc.createElement("span");
  progressText.className = "spiral-day-kanban__progress-label";
  progressText.textContent = `${doneCount}/${cards.length} · ${pct}%`;
  const progressTrack = doc.createElement("div");
  progressTrack.className = "spiral-day-kanban__progress-track";
  const progressFill = doc.createElement("div");
  progressFill.className = "spiral-day-kanban__progress-fill";
  progressFill.style.width = `${pct}%`;
  progressTrack.append(progressFill);
  progressWrap.append(progressText, progressTrack);
  header.append(progressWrap);

  const controls = doc.createElement("div");
  controls.className = "spiral-day-kanban__controls";

  const groupBtn = doc.createElement("button");
  groupBtn.type = "button";
  groupBtn.className = "spiral-day-kanban__ctrl-btn";
  groupBtn.dataset.kanbanAction = "group-toggle";
  groupBtn.textContent = messages.t(
    "kanban",
    state.groupBy === "status" ? "kanban.groupByStatus" : "kanban.groupByAgent",
  );
  groupBtn.addEventListener("click", () => {
    options.stateStore.setGroupBy(key, state.groupBy === "status" ? "agent" : "status");
  });
  controls.append(groupBtn);

  const zoomLevels: readonly KanbanZoomLevel[] = ["compact", "normal", "large"];
  for (const level of zoomLevels) {
    const zBtn = doc.createElement("button");
    zBtn.type = "button";
    zBtn.className = "spiral-day-kanban__ctrl-btn";
    zBtn.dataset.kanbanZoom = level;
    zBtn.dataset.active = String(state.zoom === level);
    zBtn.textContent = level === "compact" ? "S" : level === "normal" ? "M" : "L";
    zBtn.addEventListener("click", () => {
      options.stateStore.setZoom(key, level);
    });
    controls.append(zBtn);
  }

  if (!options.readOnly && options.onBulkUpdateStatus) {
    const bulkDoneBtn = doc.createElement("button");
    bulkDoneBtn.type = "button";
    bulkDoneBtn.className = "spiral-day-kanban__ctrl-btn";
    bulkDoneBtn.dataset.kanbanAction = "bulk-done";
    bulkDoneBtn.textContent = messages.t("kanban", "kanban.bulkDone");
    bulkDoneBtn.addEventListener("click", () => {
      const openCards = cards.filter((c) => c.lane !== "DONE");
      if (openCards.length > 0) void options.onBulkUpdateStatus?.(openCards, "DONE");
    });
    controls.append(bulkDoneBtn);
  }

  if (!options.readOnly && options.onOpenWorkbench) {
    const squadBtn = doc.createElement("button");
    squadBtn.type = "button";
    squadBtn.className = "spiral-day-kanban__ctrl-btn";
    squadBtn.dataset.kanbanAction = "open-squad";
    squadBtn.textContent = messages.t("kanban", "kanban.squadSplit");
    squadBtn.addEventListener("click", () => {
      void options.onOpenWorkbench?.(options.parentNode);
    });
    controls.append(squadBtn);
  }

  header.append(controls);
  board.append(header);

  // Columns grid
  const columns = doc.createElement("div");
  columns.className = "spiral-day-kanban__columns";

  const renderCard = (card: KanbanCardModel): HTMLElement => {
    const cardEl = doc.createElement("article");
    cardEl.className = "spiral-day-kanban__card";
    cardEl.dataset.cardId = card.id;
    cardEl.dataset.status = card.status;
    cardEl.dataset.mirror = String(card.isMirror);
    if (!options.readOnly) {
      cardEl.draggable = true;
      cardEl.addEventListener("dragstart", (event) => {
        const dt = (event as unknown as { dataTransfer?: DataTransfer }).dataTransfer;
        dt?.setData("application/x-spiral-kanban-card", card.id);
      });
    }

    const metaRow = doc.createElement("div");
    metaRow.className = "spiral-day-kanban__card-meta";
    if (card.priority) {
      const prio = doc.createElement("span");
      prio.className = "spiral-day-cm-priority-badge";
      prio.dataset.priority = card.priority;
      prio.textContent = card.priority;
      metaRow.append(prio);
    }
    if (card.batchTag) {
      const batch = doc.createElement("span");
      batch.className = "spiral-day-kanban__batch-badge";
      batch.textContent = card.batchTag;
      metaRow.append(batch);
    }
    if (card.provider) {
      const agent = doc.createElement("span");
      agent.className = "spiral-day-kanban__agent-chip";
      agent.textContent = `@${card.provider}`;
      metaRow.append(agent);
    }
    if (card.isMirror) {
      const mirrorBadge = doc.createElement("span");
      mirrorBadge.className = "spiral-day-kanban__mirror-badge";
      mirrorBadge.textContent = messages.t("kanban", "kanban.mirrorBadge");
      mirrorBadge.title = `${card.sourcePath}#^${card.blockId ?? ""}`;
      metaRow.append(mirrorBadge);
    }

    const titleEl = doc.createElement("div");
    titleEl.className = "spiral-day-kanban__card-title";
    titleEl.textContent = card.title;
    titleEl.addEventListener("click", () => {
      void options.onJumpToCard?.(card);
    });

    cardEl.append(metaRow, titleEl);

    if (card.conclusion && state.zoom !== "compact") {
      const concl = doc.createElement("p");
      concl.className = "spiral-day-kanban__card-conclusion";
      concl.textContent = card.conclusion;
      cardEl.append(concl);
    }

    return cardEl;
  };

  const cardsById = new Map(cards.map((c) => [c.id, c]));

  if (state.groupBy === "status") {
    for (const laneDef of KANBAN_LANES) {
      const col = doc.createElement("div");
      col.className = "spiral-day-kanban__column";
      col.dataset.lane = laneDef.lane;

      const laneCards = cards.filter((c) => c.lane === laneDef.lane);
      const colHeader = doc.createElement("div");
      colHeader.className = "spiral-day-kanban__column-header";
      colHeader.textContent = `${messages.t("kanban", laneDef.key)} (${laneCards.length})`;

      const body = doc.createElement("div");
      body.className = "spiral-day-kanban__column-body";
      for (const card of laneCards) body.append(renderCard(card));

      if (!options.readOnly && options.onMoveCardStatus) {
        col.addEventListener("dragover", (event) => {
          event.preventDefault();
        });
        col.addEventListener("drop", (event) => {
          event.preventDefault();
          const dt = (event as unknown as { dataTransfer?: DataTransfer }).dataTransfer;
          const cardId = dt?.getData("application/x-spiral-kanban-card");
          if (!cardId) return;
          const card = cardsById.get(cardId);
          if (!card) return;
          const nextStatus = laneToTargetStatus(laneDef.lane);
          if (card.status !== nextStatus) {
            void options.onMoveCardStatus?.(card, nextStatus);
          }
        });
      }

      col.append(colHeader, body);
      columns.append(col);
    }
  } else {
    const byAgent = new Map<string, KanbanCardModel[]>();
    for (const card of cards) {
      const agentKey = card.provider ? `@${card.provider}` : messages.t("kanban", "kanban.unassignedAgent");
      const list = byAgent.get(agentKey) ?? [];
      list.push(card);
      byAgent.set(agentKey, list);
    }
    for (const [agentLabel, groupCards] of byAgent.entries()) {
      const col = doc.createElement("div");
      col.className = "spiral-day-kanban__column";
      col.dataset.agentGroup = agentLabel;
      const colHeader = doc.createElement("div");
      colHeader.className = "spiral-day-kanban__column-header";
      colHeader.textContent = `${agentLabel} (${groupCards.length})`;
      const body = doc.createElement("div");
      body.className = "spiral-day-kanban__column-body";
      for (const card of groupCards) body.append(renderCard(card));
      col.append(colHeader, body);
      columns.append(col);
    }
  }
  board.append(columns);

  // Quick-add child row
  if (!options.readOnly && options.onQuickAddChild) {
    const quickAdd = doc.createElement("div");
    quickAdd.className = "spiral-day-kanban__quick-add";

    const input = doc.createElement("input");
    input.type = "text";
    input.className = "spiral-day-kanban__quick-input";
    input.placeholder = messages.t("kanban", "kanban.quickAddPlaceholder");

    const providerSelect = doc.createElement("select");
    providerSelect.className = "spiral-day-kanban__quick-select";
    const noneOpt = doc.createElement("option");
    noneOpt.value = "";
    noneOpt.textContent = messages.t("kanban", "kanban.noAgentOption");
    providerSelect.append(noneOpt);
    for (const provider of options.availableProviders ?? ["claude", "codex", "antigravity"]) {
      const opt = doc.createElement("option");
      opt.value = provider;
      opt.textContent = `@${provider}`;
      providerSelect.append(opt);
    }

    const addBtn = doc.createElement("button");
    addBtn.type = "button";
    addBtn.className = "spiral-day-kanban__quick-btn";
    addBtn.dataset.kanbanAction = "quick-add";
    addBtn.textContent = messages.t("kanban", "kanban.quickAddButton");
    const submitQuickAdd = (): void => {
      const val = input.value.trim();
      if (!val) return;
      const chosen = providerSelect.value ? (providerSelect.value as AgentProviderId) : undefined;
      input.value = "";
      void options.onQuickAddChild?.(options.parentNode, val, chosen);
    };
    input.addEventListener("keydown", (event) => {
      const kbEvent = event as unknown as { key?: string; isComposing?: boolean; preventDefault(): void };
      if (kbEvent.key === "Enter" && !kbEvent.isComposing) {
        kbEvent.preventDefault();
        submitQuickAdd();
      }
    });
    addBtn.addEventListener("click", submitQuickAdd);

    quickAdd.append(input, providerSelect, addBtn);
    board.append(quickAdd);
  }

  container.append(board);
  return container;
}

export interface FractalKanbanExtensionDependencies {
  readonly stateStore: KanbanBoardStateStore;
  readonly getActiveFilePath: () => string | undefined;
  readonly getLocale: () => string;
  readonly getAvailableProviders?: () => readonly AgentProviderId[];
  readonly getResolvedMirrors?: (parentNode: JournalTaskNode) => readonly ResolvedMirrorCard[];
  readonly onMoveCardStatus: (card: KanbanCardModel, nextStatus: V2TaskStatus) => void | Promise<void>;
  readonly onQuickAddChild: (
    parentNode: JournalTaskNode,
    title: string,
    provider?: AgentProviderId,
  ) => void | Promise<void>;
  readonly onBulkUpdateStatus: (
    cards: readonly KanbanCardModel[],
    nextStatus: V2TaskStatus,
  ) => void | Promise<void>;
  readonly onOpenWorkbench?: (parentNode: JournalTaskNode) => void | Promise<void>;
  readonly onJumpToCard?: (card: KanbanCardModel) => void | Promise<void>;
  readonly journalDocField?: StateField<JournalDocument>;
}

class FractalKanbanWidget extends WidgetType {
  readonly #options: RenderFractalKanbanOptions;
  readonly #signature: string;

  constructor(options: RenderFractalKanbanOptions, signature: string) {
    super();
    this.#options = options;
    this.#signature = signature;
  }

  override eq(other: FractalKanbanWidget): boolean {
    return other.#signature === this.#signature;
  }

  override toDOM(view: EditorView): HTMLElement {
    return renderFractalKanbanBoard(view.dom.ownerDocument, this.#options);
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

function computeKanbanChildReplaceRange(
  state: EditorState,
  parentNode: JournalTaskNode,
): Readonly<{ readonly from: number; readonly to: number }> | undefined {
  let minLine = Number.POSITIVE_INFINITY;
  let maxLine = -1;
  for (const child of parentNode.children) {
    if (child.lineNumber < minLine) minLine = child.lineNumber;
    if (child.endLineNumber > maxLine) maxLine = child.endLineNumber;
  }
  for (const mirror of parentNode.mirrorRefs) {
    if (mirror.lineNumber < minLine) minLine = mirror.lineNumber;
    if (mirror.lineNumber > maxLine) maxLine = mirror.lineNumber;
  }
  if (!Number.isFinite(minLine) || maxLine < minLine || minLine <= parentNode.lineNumber) {
    return undefined;
  }
  if (minLine + 1 > state.doc.lines || maxLine + 1 > state.doc.lines) {
    return undefined;
  }
  // Never overlap any direct parent round lines so RecordViewsExtension stays strictly disjoint.
  if (parentNode.rounds.some((round) => round.lineNumber >= minLine && round.lineNumber <= maxLine)) {
    return undefined;
  }
  return Object.freeze({
    from: state.doc.line(minLine + 1).from,
    to: state.doc.line(maxLine + 1).to,
  });
}

export function createFractalKanbanExtension(deps: FractalKanbanExtensionDependencies): Extension {
  const ownDocField = deps.journalDocField ? undefined : createJournalDocField(deps.getActiveFilePath);
  const docField = deps.journalDocField ?? ownDocField!;

  interface KanbanFieldState {
    readonly decorations: DecorationSet;
    readonly replaceRanges: readonly Readonly<{ readonly from: number; readonly to: number }>[];
  }

  const buildDecorations = (state: EditorState): KanbanFieldState => {
    const journalDoc =
      state.field(docField, false)
      ?? parseJournalDocumentCached(deps.getActiveFilePath() ?? "", state.doc.toString());
    const path = journalDoc.path;
    const parents = [...extractKanbanParentNodes(journalDoc)].sort((a, b) => a.lineNumber - b.lineNumber);
    const widgets: Array<{ from: number; to: number; dec: Decoration }> = [];
    const replaceRanges: Array<Readonly<{ readonly from: number; readonly to: number }>> = [];
    let coveredUntil = -1;

    for (const parentNode of parents) {
      const oneBased = parentNode.lineNumber + 1;
      if (oneBased < 1 || oneBased > state.doc.lines) continue;
      const line = state.doc.line(oneBased);
      if (line.from <= coveredUntil) continue;
      const key = KanbanBoardStateStore.keyFor(path, parentNode);
      const st = deps.stateStore.get(key);
      const mirrors = deps.getResolvedMirrors?.(parentNode) ?? [];
      const locale = deps.getLocale();
      const mirrorSig = mirrors
        .map((m) => `${m.resolvedPath}:${m.ref.targetBlockId}:${m.status}:${m.title}:${m.available ? 1 : 0}:${m.priority ?? ""}:${m.provider ?? ""}`)
        .join(",");
      const sig = `${key}|L${parentNode.lineNumber}|${parentNode.title}|${locale}|${st.expanded}|${st.groupBy}|${st.zoom}|${parentNode.children.length}|${parentNode.mirrorRefs.length}|${mirrors.length}|${parentNode.children.map((c) => `L${c.lineNumber}:${c.status}:${c.priority ?? ""}:${c.mention?.provider ?? ""}:${c.title}`).join(",")}|${mirrorSig}`;
      const renderOpts: RenderFractalKanbanOptions = {
        path,
        parentNode,
        resolvedMirrors: mirrors,
        stateStore: deps.stateStore,
        locale,
        ...(deps.getAvailableProviders ? { availableProviders: deps.getAvailableProviders() } : {}),
        onMoveCardStatus: deps.onMoveCardStatus,
        onQuickAddChild: deps.onQuickAddChild,
        onBulkUpdateStatus: deps.onBulkUpdateStatus,
        ...(deps.onOpenWorkbench ? { onOpenWorkbench: deps.onOpenWorkbench } : {}),
        ...(deps.onJumpToCard ? { onJumpToCard: deps.onJumpToCard } : {}),
      };

      const replaceRange = st.expanded ? computeKanbanChildReplaceRange(state, parentNode) : undefined;
      if (replaceRange) replaceRanges.push(replaceRange);
      if (st.expanded && replaceRange && !selectionOverlapsRange(state, replaceRange.from, replaceRange.to)) {
        // Transform child outline lines in-place into the 4-column board with zero raw-line duplication;
        // moving the cursor or selection into those lines automatically restores the raw Markdown lines.
        widgets.push({
          from: replaceRange.from,
          to: replaceRange.to,
          dec: Decoration.replace({
            widget: new FractalKanbanWidget(renderOpts, sig),
            block: true,
          }),
        });
        coveredUntil = Math.max(coveredUntil, replaceRange.to);
      } else {
        widgets.push({
          from: line.to,
          to: line.to,
          dec: Decoration.widget({
            widget: new FractalKanbanWidget(renderOpts, sig),
            side: 3,
            block: st.expanded,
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

  const decorationField = StateField.define<KanbanFieldState>({
    create(state) {
      return buildDecorations(state);
    },
    update(prev, tr) {
      const shouldRefresh =
        tr.docChanged
        || tr.effects.some(
          (effect) =>
            effect.is(refreshFractalKanbanEffect)
            || effect.is(refreshJournalWidgetsEffect)
            || effect.is(setJournalPathEffect),
        );
      if (shouldRefresh) return buildDecorations(tr.state);
      if (
        tr.selection
        && prev.replaceRanges.length > 0
        && selectionLineSignature(tr.startState) !== selectionLineSignature(tr.state)
      ) {
        // Only rebuild decorations if cursor movement enters or exits an expanded Kanban replace range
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
            view.dispatch({ effects: refreshFractalKanbanEffect.of(undefined) });
          } catch {
            queueMicrotask(() => {
              if (!this.#destroyed) {
                view.dispatch({ effects: refreshFractalKanbanEffect.of(undefined) });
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

/**
 * Reading View MarkdownPostProcessor rendering read-only Kanban summary widgets strictly
 * for parent task nodes whose source line falls within the rendered section `[lineStart, lineEnd]`.
 */
export function createFractalKanbanPostProcessor(
  stateStore: KanbanBoardStateStore,
  getLocale: () => string,
  getResolvedMirrors?: (parentNode: JournalTaskNode) => readonly ResolvedMirrorCard[],
): MarkdownPostProcessor {
  return (element, ctx) => {
    const section = ctx.getSectionInfo(element);
    if (!section) return;
    const doc = parseJournalDocumentCached(ctx.sourcePath, section.text);
    const hasBounds = Number.isInteger(section.lineStart) && Number.isInteger(section.lineEnd);
    const parents = extractKanbanParentNodes(doc).filter(
      (node) => !hasBounds || (node.lineNumber >= section.lineStart && node.lineNumber <= section.lineEnd),
    );
    if (parents.length === 0) return;
    const locale = getLocale();
    for (const parentNode of parents) {
      const board = renderFractalKanbanBoard(element.ownerDocument, {
        path: ctx.sourcePath,
        parentNode,
        ...(getResolvedMirrors ? { resolvedMirrors: getResolvedMirrors(parentNode) } : {}),
        stateStore,
        locale,
        readOnly: true,
      });
      element.append(board);
    }
  };
}
