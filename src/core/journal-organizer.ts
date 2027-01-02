import {
  indentationWidth,
  parseConclusionChild,
  parseStructuredRoundChild,
  parseTimingChild,
  parseV2ListLine,
} from "./grammar-v2";
import { priorityRank, V2_STATUS_META, type OrganizerSection } from "./task-state";
import { detectLineEnding, isFenceClose, matchFenceOpen } from "./text-lines";
import type {
  ArchiveInsertOrder,
  OrganizeGroupMode,
  TaskPriority,
  V2TaskStatus,
} from "./v2-types";

export interface OrganizerSectionHeadings {
  readonly doing: string;
  readonly todo: string;
  readonly done: string;
  readonly attention?: string;
  readonly delegated?: string;
  readonly deepRounds?: string;
  readonly activeRounds?: string;
  readonly noRounds?: string;
}

export const DEFAULT_ORGANIZER_HEADINGS: Readonly<Required<OrganizerSectionHeadings>> = Object.freeze({
  doing: "### 正在做",
  attention: "### 等你确认",
  delegated: "### 已委派",
  todo: "### 待办",
  done: "### 已完成",
  deepRounds: "### 多轮深度对话 (≥3轮)",
  activeRounds: "### 已开展对话 (1–2轮)",
  noRounds: "### 未开始对话",
});

export interface OrganizeJournalOptions {
  readonly headings?: Partial<OrganizerSectionHeadings>;
  readonly groupMode?: OrganizeGroupMode;
}

export interface OrganizeLayoutResult {
  readonly changed: boolean;
  readonly markdown: string;
  readonly counts: Readonly<{ doing: number; todo: number; done: number }>;
  readonly groupMode: OrganizeGroupMode;
  readonly sectionCounts?: Readonly<Record<string, number>>;
}

export interface ArchiveCompletedAiTasksOptions {
  readonly insertOrder?: ArchiveInsertOrder;
}

type DetailedSection = "doing" | "attention" | "delegated" | "todo" | "done";

interface TopLevelTaskBlock {
  readonly startLine: number;
  readonly endLine: number;
  readonly lines: readonly string[];
  readonly status: V2TaskStatus;
  readonly priority?: TaskPriority;
  readonly section: OrganizerSection;
  readonly detailedSection: DetailedSection;
  readonly roundCount: number;
  readonly originalIndex: number;
  readonly blockId?: string;
  readonly isAiLinked: boolean;
}

function findFrontmatterEnd(lines: readonly string[]): number {
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") return i;
  }
  return -1;
}

function buildKnownOrganizerHeadings(headings: Required<OrganizerSectionHeadings>): ReadonlySet<string> {
  return new Set<string>([
    DEFAULT_ORGANIZER_HEADINGS.doing,
    DEFAULT_ORGANIZER_HEADINGS.attention,
    DEFAULT_ORGANIZER_HEADINGS.delegated,
    DEFAULT_ORGANIZER_HEADINGS.todo,
    DEFAULT_ORGANIZER_HEADINGS.done,
    DEFAULT_ORGANIZER_HEADINGS.deepRounds,
    DEFAULT_ORGANIZER_HEADINGS.activeRounds,
    DEFAULT_ORGANIZER_HEADINGS.noRounds,
    headings.doing,
    headings.attention,
    headings.delegated,
    headings.todo,
    headings.done,
    headings.deepRounds,
    headings.activeRounds,
    headings.noRounds,
  ]);
}

function isOrganizerHeading(line: string, knownHeadings: ReadonlySet<string>): boolean {
  return knownHeadings.has(line.trim());
}

const PLAN_REGION_OPEN_RE =
  /^[ \t]*<!--\s*(?:spiral-day:plan:v\d+:start|nautilus-log:plan\/v\d+)\s*-->[ \t]*$/i;
const PLAN_REGION_CLOSE_RE =
  /^[ \t]*<!--\s*(?:spiral-day:plan:v\d+:end|\/nautilus-log:plan)\s*-->[ \t]*$/i;
const ACTIVE_DESCENDANT_STATUSES = new Set<V2TaskStatus>([
  "DOING",
  "NEEDOK?",
  "HITLIMIT",
  "TOREVIEW",
  "DELEGATED",
]);
const ATTENTION_STATUSES = new Set<V2TaskStatus>(["NEEDOK?", "HITLIMIT", "TOREVIEW"]);

function blockHasAiMarkers(
  lines: readonly string[],
  hasMention: boolean,
  isAutoRecorded: boolean,
): boolean {
  if (hasMention || isAutoRecorded) return true;
  let openFence: { char: "`" | "~"; length: number } | undefined;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (openFence) {
      if (isFenceClose(line, openFence.char, openFence.length)) openFence = undefined;
      continue;
    }
    const fence = matchFenceOpen(line);
    if (fence) {
      openFence = { char: fence.char, length: fence.length };
      continue;
    }
    const trimmed = line.trim();
    if (
      /^[-+*][ \t]+(?:🔗|❓|✍️|⬆️|💬|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,4}[ \t])/.test(trimmed)
    ) {
      return true;
    }
    if (/^[-+*][ \t]+⏱/.test(trimmed)) {
      const timing = parseTimingChild(line, i);
      if (timing && (timing.sessionLink !== undefined || timing.subagentId !== undefined)) {
        return true;
      }
    }
  }
  return false;
}

function inspectDescendants(
  lines: readonly string[],
): Readonly<{
  readonly hasActive: boolean;
  readonly hasAttention: boolean;
  readonly hasDoing: boolean;
  readonly hasDelegated: boolean;
  readonly roundCount: number;
}> {
  let openFence: { char: "`" | "~"; length: number } | undefined;
  let hasActive = false;
  let hasAttention = false;
  let hasDoing = false;
  let hasDelegated = false;
  let roundCount = 0;

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (openFence) {
      if (isFenceClose(line, openFence.char, openFence.length)) openFence = undefined;
      continue;
    }
    const fence = matchFenceOpen(line);
    if (fence) {
      openFence = { char: fence.char, length: fence.length };
      continue;
    }
    if (parseStructuredRoundChild(line, i) || parseConclusionChild(line, i)) {
      roundCount += 1;
      continue;
    }
    const parsed = parseV2ListLine(line);
    if (parsed?.status && ACTIVE_DESCENDANT_STATUSES.has(parsed.status)) {
      hasActive = true;
      if (ATTENTION_STATUSES.has(parsed.status)) hasAttention = true;
      else if (parsed.status === "DOING") hasDoing = true;
      else if (parsed.status === "DELEGATED") hasDelegated = true;
    }
  }

  return Object.freeze({ hasActive, hasAttention, hasDoing, hasDelegated, roundCount });
}

function resolveDetailedSection(
  status: V2TaskStatus,
  descendants: Readonly<{
    readonly hasActive: boolean;
    readonly hasAttention: boolean;
    readonly hasDoing: boolean;
    readonly hasDelegated: boolean;
  }>,
): DetailedSection {
  if (ATTENTION_STATUSES.has(status)) return "attention";
  if (status === "DELEGATED") return "delegated";
  if (status === "DOING") return "doing";
  if (V2_STATUS_META[status].organizerSection === "done") return "done";
  if (descendants.hasAttention) return "attention";
  if (descendants.hasDoing) return "doing";
  if (descendants.hasDelegated) return "delegated";
  return "todo";
}

function attentionUrgencyRank(status: V2TaskStatus): number {
  if (status === "NEEDOK?") return 0;
  if (status === "HITLIMIT") return 1;
  if (status === "TOREVIEW") return 2;
  return 3;
}

function extractTopLevelBlocks(
  lines: readonly string[],
  startFrom: number,
): Readonly<{
  readonly tasks: readonly TopLevelTaskBlock[];
  readonly taskLineIndices: ReadonlySet<number>;
  readonly fencedLineIndices: ReadonlySet<number>;
}> {
  const tasks: TopLevelTaskBlock[] = [];
  const taskLineIndices = new Set<number>();
  const fencedLineIndices = new Set<number>();
  let openFence: { char: "`" | "~"; length: number } | undefined;
  let insidePlanRegion = false;
  let i = startFrom;

  while (i < lines.length) {
    const line = lines[i]!;
    if (openFence) {
      fencedLineIndices.add(i);
      if (isFenceClose(line, openFence.char, openFence.length)) {
        openFence = undefined;
      }
      i += 1;
      continue;
    }
    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      openFence = { char: fenceOpen.char, length: fenceOpen.length };
      fencedLineIndices.add(i);
      i += 1;
      continue;
    }
    if (insidePlanRegion) {
      fencedLineIndices.add(i);
      if (PLAN_REGION_CLOSE_RE.test(line)) {
        insidePlanRegion = false;
      }
      i += 1;
      continue;
    }
    if (PLAN_REGION_OPEN_RE.test(line)) {
      insidePlanRegion = true;
      fencedLineIndices.add(i);
      i += 1;
      continue;
    }

    const parsed = parseV2ListLine(line);
    // Organize top-level (indent <= 3) task items:
    // - Open fixed-time schedule entries stay in place alongside prose/schedule context.
    // - Completed tasks with recorded HH:MM-HH:MM completion timestamps ARE organized & archivable.
    if (
      parsed
      && parsed.indent <= 3
      && parsed.status
      && (parsed.status === "DONE" || parsed.isAutoRecorded || !parsed.timeRange)
    ) {
      const startLine = i;
      let endLine = i;
      let j = i + 1;
      let subtreeFence: { char: "`" | "~"; length: number } | undefined;
      while (j < lines.length) {
        const nextLine = lines[j]!;
        if (subtreeFence) {
          endLine = j;
          fencedLineIndices.add(j);
          if (isFenceClose(nextLine, subtreeFence.char, subtreeFence.length)) {
            subtreeFence = undefined;
          }
          j += 1;
          continue;
        }
        if (nextLine.trim() === "") {
          // Keep loose-list indented continuation children attached to their parent block
          let peek = j + 1;
          while (peek < lines.length && lines[peek]!.trim() === "") peek += 1;
          if (peek >= lines.length) break;
          if (PLAN_REGION_OPEN_RE.test(lines[peek]!) || PLAN_REGION_CLOSE_RE.test(lines[peek]!)) {
            break;
          }
          const peekIndent = indentationWidth(/^([ \t]*)/.exec(lines[peek]!)![1]!);
          if (peekIndent > parsed.indent) {
            j = peek;
            continue;
          }
          break;
        }
        if (PLAN_REGION_OPEN_RE.test(nextLine) || PLAN_REGION_CLOSE_RE.test(nextLine)) break;
        const nextIndent = indentationWidth(/^([ \t]*)/.exec(nextLine)![1]!);
        if (nextIndent > parsed.indent) {
          const nestedFence = matchFenceOpen(nextLine);
          if (nestedFence) {
            subtreeFence = { char: nestedFence.char, length: nestedFence.length };
            fencedLineIndices.add(j);
          }
          endLine = j;
          j += 1;
        } else {
          break;
        }
      }
      const blockLines = lines.slice(startLine, endLine + 1);
      for (let k = startLine; k <= endLine; k += 1) taskLineIndices.add(k);
      const descendants = inspectDescendants(blockLines);
      let section = V2_STATUS_META[parsed.status].organizerSection;
      if (section === "todo" && descendants.hasActive) {
        section = "doing";
      }
      const detailedSection = resolveDetailedSection(parsed.status, descendants);
      tasks.push(
        Object.freeze({
          startLine,
          endLine,
          lines: Object.freeze(blockLines),
          status: parsed.status,
          ...(parsed.priority ? { priority: parsed.priority } : {}),
          section,
          detailedSection,
          roundCount: descendants.roundCount,
          originalIndex: tasks.length,
          ...(parsed.blockId ? { blockId: parsed.blockId } : {}),
          isAiLinked: blockHasAiMarkers(blockLines, parsed.mention !== undefined, parsed.isAutoRecorded),
        }),
      );
      i = endLine + 1;
      continue;
    }
    i += 1;
  }

  return Object.freeze({ tasks: Object.freeze(tasks), taskLineIndices, fencedLineIndices });
}

function sortByPriorityStable(blocks: readonly TopLevelTaskBlock[]): readonly TopLevelTaskBlock[] {
  return Object.freeze(
    [...blocks].sort((left, right) => {
      const rankDiff = priorityRank(left.priority) - priorityRank(right.priority);
      if (rankDiff !== 0) return rankDiff;
      return left.originalIndex - right.originalIndex;
    }),
  );
}

function sortAttentionStable(blocks: readonly TopLevelTaskBlock[]): readonly TopLevelTaskBlock[] {
  return Object.freeze(
    [...blocks].sort((left, right) => {
      const rankDiff = priorityRank(left.priority) - priorityRank(right.priority);
      if (rankDiff !== 0) return rankDiff;
      const urgencyDiff = attentionUrgencyRank(left.status) - attentionUrgencyRank(right.status);
      if (urgencyDiff !== 0) return urgencyDiff;
      return left.originalIndex - right.originalIndex;
    }),
  );
}

function sortByRoundsAndPriorityStable(
  blocks: readonly TopLevelTaskBlock[],
): readonly TopLevelTaskBlock[] {
  return Object.freeze(
    [...blocks].sort((left, right) => {
      if (right.roundCount !== left.roundCount) return right.roundCount - left.roundCount;
      const rankDiff = priorityRank(left.priority) - priorityRank(right.priority);
      if (rankDiff !== 0) return rankDiff;
      return left.originalIndex - right.originalIndex;
    }),
  );
}

function isLegacyHeadingsArg(
  arg: OrganizerSectionHeadings | OrganizeJournalOptions,
): arg is OrganizerSectionHeadings {
  return (
    "doing" in arg
    && "todo" in arg
    && "done" in arg
    && typeof arg.doing === "string"
    && typeof arg.todo === "string"
    && typeof arg.done === "string"
  );
}

function resolveOrganizeOptions(
  optionsOrHeadings?: OrganizerSectionHeadings | OrganizeJournalOptions,
): Readonly<{
  readonly headings: Required<OrganizerSectionHeadings>;
  readonly groupMode: OrganizeGroupMode;
}> {
  if (!optionsOrHeadings) {
    return Object.freeze({
      headings: DEFAULT_ORGANIZER_HEADINGS,
      groupMode: "status" as const,
    });
  }
  if (isLegacyHeadingsArg(optionsOrHeadings)) {
    return Object.freeze({
      headings: Object.freeze({ ...DEFAULT_ORGANIZER_HEADINGS, ...optionsOrHeadings }),
      groupMode: "status" as const,
    });
  }
  return Object.freeze({
    headings: Object.freeze({ ...DEFAULT_ORGANIZER_HEADINGS, ...(optionsOrHeadings.headings ?? {}) }),
    groupMode: optionsOrHeadings.groupMode ?? "status",
  });
}

/**
 * M13 One-click Journal Layout Organizer (`整理日志版面`).
 * Supports 3 grouping modes:
 * - `"status"` (default): `正在做 / 待办 / 已完成`
 * - `"status-detailed"`: `正在做 / 等你确认 (NEEDOK?, TOREVIEW, HITLIMIT) / 已委派 / 待办 / 已完成`
 * - `"rounds"`: `多轮深度对话 (≥3轮) / 已开展对话 (1–2轮) / 未开始对话`
 * Preserves every indented subtree, `^block-id`, frontmatter, fixed events, Plan Regions,
 * and non-task prose byte-for-byte, and is idempotent across repeated and cross-mode runs.
 */
export function organizeJournalLayout(
  markdown: string,
  optionsOrHeadings?: OrganizerSectionHeadings | OrganizeJournalOptions,
): OrganizeLayoutResult {
  const { headings, groupMode } = resolveOrganizeOptions(optionsOrHeadings);
  const eol = detectLineEnding(markdown);
  const hadTrailingNewline = markdown.endsWith("\n") || markdown.endsWith("\r\n");
  const rawLines = markdown.split(/\r?\n/);
  if (hadTrailingNewline && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const fmEnd = findFrontmatterEnd(rawLines);
  const scanStart = fmEnd + 1;
  const { tasks, taskLineIndices, fencedLineIndices } = extractTopLevelBlocks(rawLines, scanStart);

  if (tasks.length === 0) {
    return Object.freeze({
      changed: false,
      markdown,
      counts: Object.freeze({ doing: 0, todo: 0, done: 0 }),
      groupMode,
    });
  }

  const baseDoingCount = tasks.filter((b) => b.section === "doing").length;
  const baseTodoCount = tasks.filter((b) => b.section === "todo").length;
  const baseDoneCount = tasks.filter((b) => b.section === "done").length;

  const knownHeadings = buildKnownOrganizerHeadings(headings);
  // Preserve frontmatter + all non-task lines (removing previously generated organizer headings so re-running or switching modes is idempotent)
  const keptLines: string[] = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (taskLineIndices.has(idx)) continue;
    const line = rawLines[idx]!;
    if (idx > fmEnd && !fencedLineIndices.has(idx) && isOrganizerHeading(line, knownHeadings)) continue;
    keptLines.push(line);
  }

  // Collapse excess trailing blank lines from keptLines before appending organized sections
  while (keptLines.length > 0 && keptLines[keptLines.length - 1]!.trim() === "") {
    keptLines.pop();
  }
  // Also collapse 3+ consecutive blank lines introduced by removing moved task blocks
  const normalizedKept: string[] = [];
  let consecutiveBlanks = 0;
  for (const line of keptLines) {
    if (line.trim() === "") {
      consecutiveBlanks += 1;
      if (consecutiveBlanks <= 1) normalizedKept.push("");
    } else {
      consecutiveBlanks = 0;
      normalizedKept.push(line);
    }
  }

  const outputLines: string[] = [...normalizedKept];
  const appendSection = (heading: string, blocks: readonly TopLevelTaskBlock[]): void => {
    if (blocks.length === 0) return;
    if (outputLines.length > 0 && outputLines[outputLines.length - 1] !== "") {
      outputLines.push("");
    }
    outputLines.push(heading);
    for (const block of blocks) {
      outputLines.push(...block.lines);
    }
  };

  let sectionCounts: Readonly<Record<string, number>>;
  if (groupMode === "status-detailed") {
    const doing = sortByPriorityStable(tasks.filter((b) => b.detailedSection === "doing"));
    const attention = sortAttentionStable(tasks.filter((b) => b.detailedSection === "attention"));
    const delegated = sortByPriorityStable(tasks.filter((b) => b.detailedSection === "delegated"));
    const todo = sortByPriorityStable(tasks.filter((b) => b.detailedSection === "todo"));
    const done = tasks.filter((b) => b.detailedSection === "done");

    appendSection(headings.doing, doing);
    appendSection(headings.attention, attention);
    appendSection(headings.delegated, delegated);
    appendSection(headings.todo, todo);
    appendSection(headings.done, done);

    sectionCounts = Object.freeze({
      doing: doing.length,
      attention: attention.length,
      delegated: delegated.length,
      todo: todo.length,
      done: done.length,
    });
  } else if (groupMode === "rounds") {
    const deepRounds = sortByRoundsAndPriorityStable(tasks.filter((b) => b.roundCount >= 3));
    const activeRounds = sortByRoundsAndPriorityStable(
      tasks.filter((b) => b.roundCount >= 1 && b.roundCount < 3),
    );
    const noRounds = sortByPriorityStable(tasks.filter((b) => b.roundCount === 0));

    appendSection(headings.deepRounds, deepRounds);
    appendSection(headings.activeRounds, activeRounds);
    appendSection(headings.noRounds, noRounds);

    sectionCounts = Object.freeze({
      deepRounds: deepRounds.length,
      activeRounds: activeRounds.length,
      noRounds: noRounds.length,
    });
  } else {
    const doing = sortByPriorityStable(tasks.filter((b) => b.section === "doing"));
    const todo = sortByPriorityStable(tasks.filter((b) => b.section === "todo"));
    const done = tasks.filter((b) => b.section === "done");

    appendSection(headings.doing, doing);
    appendSection(headings.todo, todo);
    appendSection(headings.done, done);

    sectionCounts = Object.freeze({
      doing: doing.length,
      todo: todo.length,
      done: done.length,
    });
  }

  const nextMarkdown = outputLines.join(eol) + (hadTrailingNewline ? eol : "");
  return Object.freeze({
    changed: nextMarkdown !== markdown,
    markdown: nextMarkdown,
    counts: Object.freeze({
      doing: baseDoingCount,
      todo: baseTodoCount,
      done: baseDoneCount,
    }),
    groupMode,
    sectionCounts,
  });
}

export interface ArchiveCompletedAiTasksResult {
  readonly archivedCount: number;
  readonly totalMinutes: number;
  readonly totalTokens: number;
  readonly archivedBlockIds: readonly string[];
  readonly nextSourceMarkdown: string;
  readonly nextArchiveMarkdown: string;
}

function estimateBlockMinutes(lines: readonly string[]): number {
  let sum = 0;
  for (const line of lines) {
    const timing = /⏱[ \t]*[0-9]{1,2}:[0-9]{2}[ \t]*[-–][ \t]*[0-9]{1,2}:[0-9]{2}[ \t]*·[ \t]*共[ \t]*(?:([0-9]+)h)?(?:([0-9]+)m)?/.exec(
      line,
    );
    if (timing) {
      sum += (timing[1] ? Number.parseInt(timing[1], 10) * 60 : 0)
        + (timing[2] ? Number.parseInt(timing[2], 10) : 0);
    }
  }
  return sum;
}

function estimateBlockTokens(lines: readonly string[]): number {
  let nonTimingSum = 0;
  let timingSum = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^[ \t]*[-+*][ \t]+⏱/.test(line)) {
      const parsedTiming = parseTimingChild(line, i);
      if (parsedTiming?.tokens !== undefined && Number.isFinite(parsedTiming.tokens)) {
        timingSum += parsedTiming.tokens;
      }
      continue;
    }
    if (i === 0) {
      // On the task title line, require an explicit `tok`/`token` unit so prose like "2M rows" is never miscounted.
      const titleTokenMatch =
        /(?:^|[\s·(])([0-9]+(?:\.[0-9]+)?)\s*([kKmMbB])\s*tok(?:ens?)?(?=$|[\s.,，。；;)📌])/.exec(
          line,
        );
      if (titleTokenMatch?.[1] && titleTokenMatch[2]) {
        const value = Number.parseFloat(titleTokenMatch[1]);
        const unit = titleTokenMatch[2].toLowerCase();
        const mult = unit === "b" ? 1_000_000_000 : unit === "m" ? 1_000_000 : 1_000;
        nonTimingSum += Math.round(value * mult);
      }
      continue;
    }
    const tokenMatch =
      /(?:^|[\s·(])([0-9]+(?:\.[0-9]+)?)(?:([kK]|M|B)(?:\s*tok(?:ens?)?)?|[mb]\s*tok(?:ens?)?)(?=$|[\s.,，。；;)📌])/.exec(
        line,
      );
    if (tokenMatch?.[1]) {
      const value = Number.parseFloat(tokenMatch[1]);
      const unit = (tokenMatch[2] ?? (tokenMatch[0].toLowerCase().includes("b") ? "b" : "m")).toLowerCase();
      const mult = unit === "b" ? 1_000_000_000 : unit === "m" ? 1_000_000 : 1_000;
      nonTimingSum += Math.round(value * mult);
    }
  }
  return nonTimingSum > 0 ? nonTimingSum : timingSum;
}

function archiveContainsBlockIdOutsideFences(archiveMarkdown: string, blockId: string): boolean {
  if (archiveMarkdown.length === 0) return false;
  const lines = archiveMarkdown.split(/\r?\n/);
  const pattern = new RegExp(`(?:^|[ \\t]+)\\^${escapeRegExp(blockId)}[ \\t]*$`);
  let openFence: { char: "`" | "~"; length: number } | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (openFence) {
      if (isFenceClose(line, openFence.char, openFence.length)) {
        openFence = undefined;
      }
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      openFence = { char: opened.char, length: opened.length };
      continue;
    }
    if (pattern.test(line)) return true;
  }
  return false;
}

function formatArchiveDateHeader(
  dateKey: string,
  itemCount: number,
  totalMinutes: number,
  totalTokens: number,
): string {
  const summaryParts = [`共 ${itemCount} 项`];
  if (totalMinutes > 0) summaryParts.push(`${totalMinutes}m`);
  if (totalTokens > 0) {
    const tokLabel = totalTokens >= 1_000_000
      ? `${(totalTokens / 1_000_000).toFixed(1)}M tok`
      : `${Math.round(totalTokens / 1_000)}k tok`;
    summaryParts.push(tokLabel);
  }
  return `## ${dateKey} · ${summaryParts.join(" · ")}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function insertArchivedEntryAtTop(
  existingArchiveMarkdown: string,
  dateKey: string,
  dateHeader: string,
  newTaskLines: readonly string[],
  archiveEol: string,
): string {
  const trimmedArchive = existingArchiveMarkdown.trimEnd();
  if (trimmedArchive.length === 0) {
    const entryText = [dateHeader, ...newTaskLines].join(archiveEol);
    return `# AI 协作归档日志${archiveEol}${archiveEol}${entryText}${archiveEol}`;
  }

  const archiveLines = trimmedArchive.split(/\r?\n/);
  const fmEnd = findFrontmatterEnd(archiveLines);
  let headerLastLine = fmEnd;
  let cursor = fmEnd + 1;
  while (cursor < archiveLines.length && archiveLines[cursor]!.trim() === "") {
    cursor += 1;
  }
  if (cursor < archiveLines.length && /^#[ \t]+\S/.test(archiveLines[cursor]!)) {
    headerLastLine = cursor;
    cursor += 1;
    while (cursor < archiveLines.length && archiveLines[cursor]!.trim() === "") {
      cursor += 1;
    }
  }

  const prefixLines = headerLastLine >= 0 ? archiveLines.slice(0, headerLastLine + 1) : [];
  const restLines = archiveLines.slice(cursor);

  const dateHeadingRe = new RegExp(`^##[ \\t]+${escapeRegExp(dateKey)}(?=$|[ \\t]|·)`);
  const summaryHeadingRe = new RegExp(`^##[ \\t]+${escapeRegExp(dateKey)}[ \\t]*·`);

  const outputLines: string[] = [...prefixLines];
  const pushBlankIfNeeded = (): void => {
    if (outputLines.length > 0 && outputLines[outputLines.length - 1] !== "") {
      outputLines.push("");
    }
  };

  // Find ANY top-level `## <dateKey>` section (outside fenced code blocks), not only the first
  // block, so re-archiving an older date merges into its existing section instead of creating a
  // duplicate date heading.
  let sectionStart = -1;
  {
    let openFence: { char: "`" | "~"; length: number } | undefined;
    for (let i = 0; i < restLines.length; i += 1) {
      const line = restLines[i]!;
      if (openFence) {
        if (isFenceClose(line, openFence.char, openFence.length)) openFence = undefined;
        continue;
      }
      const fence = matchFenceOpen(line);
      if (fence) {
        openFence = { char: fence.char, length: fence.length };
        continue;
      }
      if (dateHeadingRe.test(line)) {
        sectionStart = i;
        break;
      }
    }
  }

  if (sectionStart >= 0) {
    // Find end of this matching top `## <dateKey>` section (outside fenced code blocks)
    let nextSectionIdx = restLines.length;
    let openFence: { char: "`" | "~"; length: number } | undefined;
    for (let i = sectionStart + 1; i < restLines.length; i += 1) {
      const line = restLines[i]!;
      if (openFence) {
        if (isFenceClose(line, openFence.char, openFence.length)) openFence = undefined;
        continue;
      }
      const fence = matchFenceOpen(line);
      if (fence) {
        openFence = { char: fence.char, length: fence.length };
        continue;
      }
      if (/^#{1,2}[ \t]+\S/.test(line)) {
        nextSectionIdx = i;
        break;
      }
    }

    const beforeSection = restLines.slice(0, sectionStart);
    const existingHeading = restLines[sectionStart]!;
    const existingBody = restLines.slice(sectionStart + 1, nextSectionIdx);
    while (existingBody.length > 0 && existingBody[0]!.trim() === "") existingBody.shift();
    while (existingBody.length > 0 && existingBody[existingBody.length - 1]!.trim() === "") {
      existingBody.pop();
    }
    const afterSection = restLines.slice(nextSectionIdx);
    while (afterSection.length > 0 && afterSection[0]!.trim() === "") afterSection.shift();

    const combinedBody = [...newTaskLines, ...existingBody];
    let resolvedHeading = existingHeading;
    if (summaryHeadingRe.test(existingHeading)) {
      const { tasks: combinedTasks } = extractTopLevelBlocks(combinedBody, 0);
      const combinedCount = combinedTasks.length > 0 ? combinedTasks.length : 1;
      const combinedMinutes = combinedTasks.reduce((s, b) => s + estimateBlockMinutes(b.lines), 0);
      const combinedTokens = combinedTasks.reduce((s, b) => s + estimateBlockTokens(b.lines), 0);
      resolvedHeading = formatArchiveDateHeader(dateKey, combinedCount, combinedMinutes, combinedTokens);
    }

    if (beforeSection.length > 0) {
      pushBlankIfNeeded();
      outputLines.push(...beforeSection);
    }
    pushBlankIfNeeded();
    outputLines.push(resolvedHeading, ...combinedBody);
    if (afterSection.length > 0) {
      pushBlankIfNeeded();
      outputLines.push(...afterSection);
    }
  } else {
    pushBlankIfNeeded();
    outputLines.push(dateHeader, ...newTaskLines);
    if (restLines.length > 0) {
      pushBlankIfNeeded();
      outputLines.push(...restLines);
    }
  }

  return `${outputLines.join(archiveEol)}${archiveEol}`;
}

/**
 * M13 Archive Completed AI Tasks (`归档已完成`):
 * Extracts DONE AI-linked task subtrees from a Daily Note and inserts them under
 * `## YYYY-MM-DD` in the archive note (`"top"` or `"bottom"` order) with summary totals,
 * deduplicating by `^block-id`.
 */
export function archiveCompletedAiTasks(
  sourceMarkdown: string,
  dateKey: string,
  existingArchiveMarkdown: string,
  options: ArchiveCompletedAiTasksOptions = {},
): ArchiveCompletedAiTasksResult {
  const insertOrder: ArchiveInsertOrder = options.insertOrder ?? "bottom";
  const eol = detectLineEnding(sourceMarkdown);
  const hadTrailingNewline = sourceMarkdown.endsWith("\n") || sourceMarkdown.endsWith("\r\n");
  const sourceLines = sourceMarkdown.split(/\r?\n/);
  if (hadTrailingNewline && sourceLines[sourceLines.length - 1] === "") {
    sourceLines.pop();
  }

  const fmEnd = findFrontmatterEnd(sourceLines);
  const { tasks } = extractTopLevelBlocks(sourceLines, fmEnd + 1);

  const candidates = tasks.filter((block) => block.status === "DONE" && block.isAiLinked);
  if (candidates.length === 0) {
    return Object.freeze({
      archivedCount: 0,
      totalMinutes: 0,
      totalTokens: 0,
      archivedBlockIds: Object.freeze([]),
      nextSourceMarkdown: sourceMarkdown,
      nextArchiveMarkdown: existingArchiveMarkdown,
    });
  }

  const removeSet = new Set<number>();
  const toArchive: TopLevelTaskBlock[] = [];
  const archivedBlockIds: string[] = [];

  for (const block of candidates) {
    for (let lineIdx = block.startLine; lineIdx <= block.endLine; lineIdx += 1) {
      removeSet.add(lineIdx);
    }
    const alreadyInArchive =
      block.blockId !== undefined
      && archiveContainsBlockIdOutsideFences(existingArchiveMarkdown, block.blockId);
    if (!alreadyInArchive) {
      toArchive.push(block);
      if (block.blockId) archivedBlockIds.push(block.blockId);
    }
  }

  const remainingSourceLines: string[] = [];
  for (let idx = 0; idx < sourceLines.length; idx += 1) {
    if (!removeSet.has(idx)) remainingSourceLines.push(sourceLines[idx]!);
  }
  const nextSourceMarkdown =
    remainingSourceLines.join(eol) + (hadTrailingNewline && remainingSourceLines.length > 0 ? eol : "");

  const totalMinutes = toArchive.reduce((sum, block) => sum + estimateBlockMinutes(block.lines), 0);
  const totalTokens = toArchive.reduce((sum, block) => sum + estimateBlockTokens(block.lines), 0);

  if (toArchive.length === 0) {
    return Object.freeze({
      archivedCount: 0,
      totalMinutes: 0,
      totalTokens: 0,
      archivedBlockIds: Object.freeze([]),
      nextSourceMarkdown,
      nextArchiveMarkdown: existingArchiveMarkdown,
    });
  }

  const archiveEol = existingArchiveMarkdown.length > 0 ? detectLineEnding(existingArchiveMarkdown) : eol;
  const dateHeader = formatArchiveDateHeader(dateKey, toArchive.length, totalMinutes, totalTokens);
  const newTaskLines = toArchive.flatMap((b) => b.lines);

  let nextArchiveMarkdown: string;
  if (insertOrder === "top") {
    nextArchiveMarkdown = insertArchivedEntryAtTop(
      existingArchiveMarkdown,
      dateKey,
      dateHeader,
      newTaskLines,
      archiveEol,
    );
  } else {
    const entryText = [dateHeader, ...newTaskLines].join(archiveEol);
    const trimmedArchive = existingArchiveMarkdown.trimEnd();
    nextArchiveMarkdown = trimmedArchive.length === 0
      ? `# AI 协作归档日志${archiveEol}${archiveEol}${entryText}${archiveEol}`
      : `${trimmedArchive}${archiveEol}${archiveEol}${entryText}${archiveEol}`;
  }

  return Object.freeze({
    archivedCount: toArchive.length,
    totalMinutes,
    totalTokens,
    archivedBlockIds: Object.freeze(archivedBlockIds),
    nextSourceMarkdown,
    nextArchiveMarkdown,
  });
}
