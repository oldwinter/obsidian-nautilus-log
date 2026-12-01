import { indentationWidth, parseV2ListLine } from "./grammar-v2";
import { priorityRank, V2_STATUS_META, type OrganizerSection } from "./task-state";
import { detectLineEnding, isFenceClose, matchFenceOpen } from "./text-lines";
import type { TaskPriority, V2TaskStatus } from "./v2-types";

export interface OrganizerSectionHeadings {
  readonly doing: string;
  readonly todo: string;
  readonly done: string;
}

export const DEFAULT_ORGANIZER_HEADINGS: Readonly<OrganizerSectionHeadings> = Object.freeze({
  doing: "### 正在做",
  todo: "### 待办",
  done: "### 已完成",
});

export interface OrganizeLayoutResult {
  readonly changed: boolean;
  readonly markdown: string;
  readonly counts: Readonly<{ doing: number; todo: number; done: number }>;
}

interface TopLevelTaskBlock {
  readonly startLine: number;
  readonly endLine: number;
  readonly lines: readonly string[];
  readonly status: V2TaskStatus;
  readonly priority?: TaskPriority;
  readonly section: OrganizerSection;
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

function isOrganizerHeading(line: string, headings: OrganizerSectionHeadings): boolean {
  const trimmed = line.trim();
  return trimmed === headings.doing || trimmed === headings.todo || trimmed === headings.done;
}

const PLAN_REGION_OPEN_RE =
  /^[ \t]*<!--\s*(?:spiral-day:plan:v\d+:start|nautilus-log:plan\/v\d+)\s*-->[ \t]*$/i;
const PLAN_REGION_CLOSE_RE =
  /^[ \t]*<!--\s*(?:spiral-day:plan:v\d+:end|\/nautilus-log:plan)\s*-->[ \t]*$/i;
const ACTIVE_DESCENDANT_STATUSES = new Set<V2TaskStatus>([
  "DOING",
  "NEEDOK?",
  "TOREVIEW",
  "DELEGATED",
]);

function blockHasAiMarkers(lines: readonly string[], hasMention: boolean): boolean {
  if (hasMention) return true;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (
      /^[-+*][ \t]+(?:🔗|❓|✍️|⬆️|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,4}[ \t])/.test(trimmed)
    ) {
      return true;
    }
  }
  return false;
}

function blockHasActiveDescendant(lines: readonly string[]): boolean {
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
    const parsed = parseV2ListLine(line);
    if (parsed?.status && ACTIVE_DESCENDANT_STATUSES.has(parsed.status)) {
      return true;
    }
  }
  return false;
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
    if (parsed && parsed.indent <= 3 && parsed.status && (parsed.status === "DONE" || !parsed.timeRange)) {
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
      let section = V2_STATUS_META[parsed.status].organizerSection;
      if (section === "todo" && blockHasActiveDescendant(blockLines)) {
        section = "doing";
      }
      tasks.push(
        Object.freeze({
          startLine,
          endLine,
          lines: Object.freeze(blockLines),
          status: parsed.status,
          ...(parsed.priority ? { priority: parsed.priority } : {}),
          section,
          originalIndex: tasks.length,
          ...(parsed.blockId ? { blockId: parsed.blockId } : {}),
          isAiLinked: blockHasAiMarkers(blockLines, parsed.mention !== undefined),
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

/**
 * M13 One-click Journal Layout Organizer (`整理日志版面`).
 * Reorders top-level tasks into 正在做 -> 待办 -> 已完成, sorted by `[#A] -> [#B] -> [#C]`
 * inside Doing and Todo while preserving every indented subtree, `^block-id`, frontmatter,
 * fixed events, and non-task prose byte-for-byte.
 */
export function organizeJournalLayout(
  markdown: string,
  headings: OrganizerSectionHeadings = DEFAULT_ORGANIZER_HEADINGS,
): OrganizeLayoutResult {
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
    });
  }

  const doing = sortByPriorityStable(tasks.filter((b) => b.section === "doing"));
  const todo = sortByPriorityStable(tasks.filter((b) => b.section === "todo"));
  const done = tasks.filter((b) => b.section === "done");

  // Preserve frontmatter + all non-task lines (removing previously generated organizer headings so re-running is idempotent)
  const keptLines: string[] = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (taskLineIndices.has(idx)) continue;
    const line = rawLines[idx]!;
    if (idx > fmEnd && !fencedLineIndices.has(idx) && isOrganizerHeading(line, headings)) continue;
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

  appendSection(headings.doing, doing);
  appendSection(headings.todo, todo);
  appendSection(headings.done, done);

  const nextMarkdown = outputLines.join(eol) + (hadTrailingNewline ? eol : "");
  return Object.freeze({
    changed: nextMarkdown !== markdown,
    markdown: nextMarkdown,
    counts: Object.freeze({
      doing: doing.length,
      todo: todo.length,
      done: done.length,
    }),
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
  let sum = 0;
  for (const line of lines) {
    if (/^[ \t]*[-+*][ \t]+⏱/.test(line)) continue;
    const tokenMatch =
      /(?:^|[\s·(])([0-9]+(?:\.[0-9]+)?)(?:([kK]|M)(?:\s*tok(?:ens?)?)?|m\s*tok(?:ens?)?)(?=$|[\s.,，。；;)📌])/.exec(
        line,
      );
    if (tokenMatch?.[1]) {
      const value = Number.parseFloat(tokenMatch[1]);
      const unit = (tokenMatch[2] ?? "m").toLowerCase();
      sum += Math.round(value * (unit === "m" ? 1_000_000 : 1_000));
    }
  }
  return sum;
}

/**
 * M13 Archive Completed AI Tasks (`归档已完成`):
 * Extracts DONE AI-linked task subtrees from a Daily Note and appends them under
 * `## YYYY-MM-DD` in the archive note with summary totals, deduplicating by `^block-id`.
 */
export function archiveCompletedAiTasks(
  sourceMarkdown: string,
  dateKey: string,
  existingArchiveMarkdown: string,
): ArchiveCompletedAiTasksResult {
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
      && new RegExp(`\\^${block.blockId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\r?$`, "m").test(
        existingArchiveMarkdown,
      );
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

  const summaryParts = [`共 ${toArchive.length} 项`];
  if (totalMinutes > 0) summaryParts.push(`${totalMinutes}m`);
  if (totalTokens > 0) {
    const tokLabel = totalTokens >= 1_000_000
      ? `${(totalTokens / 1_000_000).toFixed(1)}M tok`
      : `${Math.round(totalTokens / 1_000)}k tok`;
    summaryParts.push(tokLabel);
  }

  const archiveEol = existingArchiveMarkdown.length > 0 ? detectLineEnding(existingArchiveMarkdown) : eol;
  const dateHeader = `## ${dateKey} · ${summaryParts.join(" · ")}`;
  const entryText = [dateHeader, ...toArchive.flatMap((b) => b.lines)].join(archiveEol);
  const trimmedArchive = existingArchiveMarkdown.trimEnd();
  const nextArchiveMarkdown = trimmedArchive.length === 0
    ? `# AI 协作归档日志${archiveEol}${archiveEol}${entryText}${archiveEol}`
    : `${trimmedArchive}${archiveEol}${archiveEol}${entryText}${archiveEol}`;

  return Object.freeze({
    archivedCount: toArchive.length,
    totalMinutes,
    totalTokens,
    archivedBlockIds: Object.freeze(archivedBlockIds),
    nextSourceMarkdown,
    nextArchiveMarkdown,
  });
}
