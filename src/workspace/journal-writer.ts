import { indentationWidth, parseTimingChild, parseV2ListLine } from "../core/grammar-v2";
import {
  archiveCompletedAiTasks,
  DEFAULT_ORGANIZER_HEADINGS,
  organizeJournalLayout,
  type ArchiveCompletedAiTasksResult,
  type OrganizeLayoutResult,
  type OrganizerSectionHeadings,
} from "../core/journal-organizer";
import {
  formatClockHHMM,
  normalizeFuzzyPriorityLine,
  rewriteLinePriority,
  rewriteLineStatus,
  transitionLineToDoneWithRange,
  type NormalizeFuzzyPriorityOptions,
} from "../core/task-state";
import { detectLineEnding, isFenceClose, matchFenceOpen } from "../core/text-lines";
import type { TaskPriority, TimingWriteStyle, V2TaskStatus } from "../core/v2-types";
import {
  computeContentHash,
  locateAnchoredLine,
  normalizeQueuePath,
  type BlockAnchor,
  type BlockMutationTransformResult,
  type BlockWriteOutcome,
  type BlockWriteQueue,
  type JournalTextPort,
} from "./block-write-queue";

function replacePrefixTimeRange(line: string, startMinutes: number, endMinutes: number): string {
  const range = `${formatClockHHMM(startMinutes)}-${formatClockHHMM(endMinutes)}`;
  const kwMatch =
    /^([ \t]*[-+*][ \t]+(?:TODO|DOING|DELEGATED|NEEDOK\?|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)[ \t]+)(?:[0-9]{1,2}:[0-9]{2}[-–][0-9]{1,2}:[0-9]{2}[ \t]+)?(.*)$/.exec(
      line,
    );
  if (kwMatch) {
    return `${kwMatch[1]}${range} ${kwMatch[2]}`;
  }
  const cbMatch =
    /^([ \t]*[-+*][ \t]+\[[ xX]\][ \t]+)(?:[0-9]{1,2}:[0-9]{2}[-–][0-9]{1,2}:[0-9]{2}[ \t]+)?(.*)$/.exec(
      line,
    );
  if (cbMatch) {
    return `${cbMatch[1]}${range} ${cbMatch[2]}`;
  }
  const bulletMatch =
    /^([ \t]*[-+*][ \t]+)(?:[0-9]{1,2}:[0-9]{2}[-–][0-9]{1,2}:[0-9]{2}[ \t]+)?(.*)$/.exec(line);
  if (bulletMatch) {
    return `${bulletMatch[1]}${range} ${bulletMatch[2]}`;
  }
  return line;
}

/**
 * Pure transform: writes Pomodoro/focus actual timing back to a task.
 * - `child-block` (default): inserts indented `- ⏱ HH:MM–HH:MM · 共 Xm` beneath the task,
 *   never overwriting the parent task's estimate (e.g. `30m`).
 * - `inline-prefix` (optional setting): updates/inserts leading `HH:MM-HH:MM` on the task line.
 */
export function insertOrUpdateTimingInMarkdown(
  markdown: string,
  anchor: BlockAnchor,
  timingLine: string,
  style: TimingWriteStyle,
  startMinutes: number,
  endMinutes: number,
): BlockMutationTransformResult<Readonly<{ lineNumber: number; relocated: boolean }>> {
  const located = locateAnchoredLine(markdown, anchor);
  if (!located.ok) return located;

  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  const targetLine = lines[located.lineNumber]!;
  const parsed = parseV2ListLine(targetLine);
  if (!parsed) return Object.freeze({ ok: false, code: "invalid-target" });

  if (style === "inline-prefix") {
    const nextLine = replacePrefixTimeRange(targetLine, startMinutes, endMinutes);
    if (nextLine === targetLine) {
      return Object.freeze({
        ok: true,
        changed: false,
        markdown,
        meta: Object.freeze({ lineNumber: located.lineNumber, relocated: located.relocated }),
      });
    }
    lines[located.lineNumber] = nextLine;
    return Object.freeze({
      ok: true,
      changed: true,
      markdown: lines.join(eol),
      meta: Object.freeze({ lineNumber: located.lineNumber, relocated: located.relocated }),
    });
  }

  // `child-block`: determine child indent, update existing same-start `⏱` line in place,
  // or insert after any consecutive existing `⏱` children
  const parentWs = /^([ \t]*)/.exec(targetLine)![1]!;
  let childIndentPrefix = `${parentWs}  `;
  let insertAt = located.lineNumber + 1;

  for (let i = located.lineNumber + 1; i < lines.length; i += 1) {
    const candidate = lines[i]!;
    if (candidate.trim() === "") break;
    const candidateWs = /^([ \t]*)/.exec(candidate)![1]!;
    if (indentationWidth(candidateWs) <= parsed.indent) break;
    if (i === located.lineNumber + 1) childIndentPrefix = candidateWs;
    const existingTiming = parseTimingChild(candidate, i);
    if (existingTiming) {
      childIndentPrefix = candidateWs;
      if (existingTiming.startMinutes === startMinutes) {
        const updatedLine = `${candidateWs}${timingLine.trim()}`;
        const changed = updatedLine !== candidate;
        if (changed) lines[i] = updatedLine;
        return Object.freeze({
          ok: true,
          changed,
          markdown: changed ? lines.join(eol) : markdown,
          meta: Object.freeze({ lineNumber: located.lineNumber, relocated: located.relocated }),
        });
      }
      insertAt = i + 1;
    } else {
      break;
    }
  }

  const normalizedTiming = `${childIndentPrefix}${timingLine.trim()}`;
  // Avoid duplicate identical timing line immediately adjacent
  if (insertAt > located.lineNumber + 1 && lines[insertAt - 1] === normalizedTiming) {
    return Object.freeze({
      ok: true,
      changed: false,
      markdown,
      meta: Object.freeze({ lineNumber: located.lineNumber, relocated: located.relocated }),
    });
  }

  lines.splice(insertAt, 0, normalizedTiming);
  return Object.freeze({
    ok: true,
    changed: true,
    markdown: lines.join(eol),
    meta: Object.freeze({ lineNumber: located.lineNumber, relocated: located.relocated }),
  });
}

/**
 * Pure transform: transitions `TOREVIEW` (or active) task line to `DONE HH:MM-HH:MM ...`,
 * preserving manual title, manual inline progress, priority, child records, and `^block-id`.
 */
export function confirmReviewTaskInMarkdown(
  markdown: string,
  anchor: BlockAnchor,
  startMinutes: number,
  endMinutes: number,
): BlockMutationTransformResult<Readonly<{ lineNumber: number; relocated: boolean }>> {
  const located = locateAnchoredLine(markdown, anchor);
  if (!located.ok) return located;

  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  const targetLine = lines[located.lineNumber]!;
  const parsed = parseV2ListLine(targetLine);
  if (!parsed?.status) return Object.freeze({ ok: false, code: "invalid-target" });

  const nextLine = transitionLineToDoneWithRange(targetLine, startMinutes, endMinutes);
  const changed = nextLine !== targetLine;
  if (changed) lines[located.lineNumber] = nextLine;

  return Object.freeze({
    ok: true,
    changed,
    markdown: changed ? lines.join(eol) : markdown,
    meta: Object.freeze({ lineNumber: located.lineNumber, relocated: located.relocated }),
  });
}

export function setTaskStatusInMarkdown(
  markdown: string,
  anchor: BlockAnchor,
  nextStatus: V2TaskStatus,
): BlockMutationTransformResult<Readonly<{ lineNumber: number; relocated: boolean }>> {
  const located = locateAnchoredLine(markdown, anchor);
  if (!located.ok) return located;

  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  const targetLine = lines[located.lineNumber]!;
  const parsed = parseV2ListLine(targetLine);
  if (!parsed) return Object.freeze({ ok: false, code: "invalid-target" });

  const nextLine = rewriteLineStatus(targetLine, nextStatus);
  const changed = nextLine !== targetLine;
  if (changed) lines[located.lineNumber] = nextLine;

  return Object.freeze({
    ok: true,
    changed,
    markdown: changed ? lines.join(eol) : markdown,
    meta: Object.freeze({ lineNumber: located.lineNumber, relocated: located.relocated }),
  });
}

export function setTaskPriorityInMarkdown(
  markdown: string,
  anchor: BlockAnchor,
  priority: TaskPriority | null,
): BlockMutationTransformResult<Readonly<{ lineNumber: number; relocated: boolean }>> {
  const located = locateAnchoredLine(markdown, anchor);
  if (!located.ok) return located;

  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  const targetLine = lines[located.lineNumber]!;
  const parsed = parseV2ListLine(targetLine);
  if (!parsed) return Object.freeze({ ok: false, code: "invalid-target" });

  const nextLine = rewriteLinePriority(targetLine, priority);
  const changed = nextLine !== targetLine;
  if (changed) lines[located.lineNumber] = nextLine;

  return Object.freeze({
    ok: true,
    changed,
    markdown: changed ? lines.join(eol) : markdown,
    meta: Object.freeze({ lineNumber: located.lineNumber, relocated: located.relocated }),
  });
}

function findFrontmatterEndLine(lines: readonly string[]): number {
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") return i;
  }
  return -1;
}

function isLineInsideFence(lines: readonly string[], startFrom: number, targetLine: number): boolean {
  let openFence: { char: "`" | "~"; length: number } | undefined;
  for (let i = startFrom; i <= targetLine && i < lines.length; i += 1) {
    const line = lines[i]!;
    if (openFence) {
      if (i === targetLine) return true;
      if (isFenceClose(line, openFence.char, openFence.length)) {
        openFence = undefined;
      }
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      openFence = { char: opened.char, length: opened.length };
      if (i === targetLine) return true;
    }
  }
  return false;
}

export function normalizeFuzzyPriorityInMarkdown(
  markdown: string,
  lineNumber: number,
  options: NormalizeFuzzyPriorityOptions = {},
): BlockMutationTransformResult<Readonly<{ priority?: TaskPriority }>> {
  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  if (!Number.isInteger(lineNumber) || lineNumber < 0 || lineNumber >= lines.length) {
    return Object.freeze({ ok: false, code: "line-out-of-range" });
  }
  const currentLine = lines[lineNumber]!;
  if (options.expectedLineText !== undefined && currentLine !== options.expectedLineText) {
    return Object.freeze({ ok: false, code: "source-changed" });
  }
  const fmEnd = findFrontmatterEndLine(lines);
  if (fmEnd >= 0 && lineNumber <= fmEnd) {
    return Object.freeze({ ok: true, changed: false, markdown });
  }
  if (isLineInsideFence(lines, fmEnd + 1, lineNumber)) {
    return Object.freeze({ ok: true, changed: false, markdown });
  }
  const result = normalizeFuzzyPriorityLine(currentLine, options);
  if (!result.changed) {
    return Object.freeze({ ok: true, changed: false, markdown });
  }
  lines[lineNumber] = result.line;
  return Object.freeze({
    ok: true,
    changed: true,
    markdown: lines.join(eol),
    meta: Object.freeze({ ...(result.priority ? { priority: result.priority } : {}) }),
  });
}

export async function writePomodoroTiming(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  anchor: BlockAnchor,
  timingLine: string,
  style: TimingWriteStyle,
  startMinutes: number,
  endMinutes: number,
): Promise<BlockWriteOutcome<Readonly<{ lineNumber: number; relocated: boolean }>>> {
  return queue.mutate(port, path, (current) =>
    insertOrUpdateTimingInMarkdown(current, anchor, timingLine, style, startMinutes, endMinutes),
  );
}

export async function confirmTaskUnderReview(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  anchor: BlockAnchor,
  startMinutes: number,
  endMinutes: number,
): Promise<BlockWriteOutcome<Readonly<{ lineNumber: number; relocated: boolean }>>> {
  return queue.mutate(port, path, (current) =>
    confirmReviewTaskInMarkdown(current, anchor, startMinutes, endMinutes),
  );
}

export async function updateTaskStatus(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  anchor: BlockAnchor,
  nextStatus: V2TaskStatus,
): Promise<BlockWriteOutcome<Readonly<{ lineNumber: number; relocated: boolean }>>> {
  return queue.mutate(port, path, (current) =>
    setTaskStatusInMarkdown(current, anchor, nextStatus),
  );
}

export async function updateTaskPriority(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  anchor: BlockAnchor,
  priority: TaskPriority | null,
): Promise<BlockWriteOutcome<Readonly<{ lineNumber: number; relocated: boolean }>>> {
  return queue.mutate(port, path, (current) =>
    setTaskPriorityInMarkdown(current, anchor, priority),
  );
}

export async function applyOrganizeJournalLayout(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  headings: OrganizerSectionHeadings = DEFAULT_ORGANIZER_HEADINGS,
): Promise<BlockWriteOutcome<OrganizeLayoutResult>> {
  return queue.mutate(port, path, (current) => {
    const organized = organizeJournalLayout(current, headings);
    return Object.freeze({
      ok: true as const,
      changed: organized.changed,
      markdown: organized.markdown,
      meta: organized,
    });
  });
}

export type ArchiveTransactionOutcome =
  | Readonly<{
      readonly ok: true;
      readonly archivedCount: number;
      readonly totalMinutes: number;
      readonly totalTokens: number;
      readonly archivedBlockIds: readonly string[];
    }>
  | Readonly<{
      readonly ok: false;
      readonly code: "file-missing" | "source-changed" | "write-failed";
      readonly detail?: string;
    }>;

/**
 * Crash-safe two-file archive transaction:
 * 1. Read source & archive notes and compute deduplicated archive diff.
 * 2. Write archive note FIRST (idempotent by `^block-id`), creating it if missing.
 * 3. Strip archived tasks from source note ONLY if source hash is unchanged.
 * Guarantees zero task loss even if interrupted between steps 2 and 3.
 */
export async function applyArchiveCompletedAiTasks(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  sourcePath: string,
  archivePath: string,
  dateKey: string,
): Promise<ArchiveTransactionOutcome> {
  const normalizedSource = normalizeQueuePath(sourcePath);
  const normalizedArchive = normalizeQueuePath(archivePath);
  if (normalizedSource === normalizedArchive) {
    return Object.freeze({
      ok: false,
      code: "write-failed",
      detail: "Source and archive paths must differ",
    });
  }

  // Acquire both file locks in deterministic lexicographical order (using normalized keys) to prevent AB/BA deadlocks
  const [firstPath, secondPath] =
    normalizedSource.localeCompare(normalizedArchive) < 0
      ? [normalizedSource, normalizedArchive]
      : [normalizedArchive, normalizedSource];

  return queue.enqueue(firstPath, () =>
    queue.enqueue(secondPath, async () => {
      const sourceText = await port.read(sourcePath);
      if (sourceText === undefined) {
        return Object.freeze({ ok: false, code: "file-missing" as const });
      }
      const sourceHash = computeContentHash(sourceText);

      const existingArchive = await port.read(archivePath);
      const computed: ArchiveCompletedAiTasksResult = archiveCompletedAiTasks(
        sourceText,
        dateKey,
        existingArchive ?? "",
      );
      if (computed.archivedCount === 0 && computed.nextSourceMarkdown === sourceText) {
        return Object.freeze({
          ok: true,
          archivedCount: 0,
          totalMinutes: 0,
          totalTokens: 0,
          archivedBlockIds: Object.freeze([]),
        });
      }

      if (computed.archivedCount > 0) {
        if (existingArchive === undefined) {
          if (!port.create) {
            return Object.freeze({
              ok: false as const,
              code: "file-missing" as const,
              detail: "Archive note does not exist and port cannot create files",
            });
          }
          const created = await port.create(archivePath, computed.nextArchiveMarkdown);
          if (!created.ok) return created;
        } else if (computed.nextArchiveMarkdown !== existingArchive) {
          const written = await port.write(archivePath, existingArchive, computed.nextArchiveMarkdown);
          if (!written.ok) return written;
        }
      }

      const latestSource = await port.read(sourcePath);
      if (latestSource === undefined) {
        return Object.freeze({ ok: false, code: "file-missing" as const });
      }
      if (computeContentHash(latestSource) !== sourceHash) {
        return Object.freeze({ ok: false, code: "source-changed" as const });
      }
      if (computed.nextSourceMarkdown !== latestSource) {
        const stripOutcome = await port.write(sourcePath, latestSource, computed.nextSourceMarkdown);
        if (!stripOutcome.ok) return stripOutcome;
      }

      return Object.freeze({
        ok: true,
        archivedCount: computed.archivedCount,
        totalMinutes: computed.totalMinutes,
        totalTokens: computed.totalTokens,
        archivedBlockIds: computed.archivedBlockIds,
      });
    }),
  );
}
