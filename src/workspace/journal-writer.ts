import {
  indentationWidth,
  parseConclusionChild,
  parseSessionLinkChild,
  parseStructuredRoundChild,
  parseTimingChild,
  parseV2ListLine,
} from "../core/grammar-v2";
import {
  archiveCompletedAiTasks,
  DEFAULT_ORGANIZER_HEADINGS,
  organizeJournalLayout,
  type ArchiveCompletedAiTasksOptions,
  type ArchiveCompletedAiTasksResult,
  type OrganizeJournalOptions,
  type OrganizeLayoutResult,
  type OrganizerSectionHeadings,
} from "../core/journal-organizer";
import { formatMetricTokens } from "../core/metrics";
import {
  formatClockHHMM,
  normalizeFuzzyPriorityLine,
  rewriteLinePriority,
  rewriteLineStatus,
  transitionLineToDoneWithRange,
  type NormalizeFuzzyPriorityOptions,
} from "../core/task-state";
import { detectLineEnding, isFenceClose, matchFenceOpen } from "../core/text-lines";
import type {
  AgentProviderId,
  SessionLinkRef,
  TaskPriority,
  TimingBlock,
  TimingWriteStyle,
  V2TaskStatus,
} from "../core/v2-types";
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

const JOURNAL_STATUS_RE =
  /^([ \t]*[-+*][ \t]+(?:TODO|DOING|DELEGATED|NEEDOK\?|HITLIMIT|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)[ \t]+)(?:[0-9]{1,2}:[0-9]{2}[-–][0-9]{1,2}:[0-9]{2}[ \t]+)?(.*)$/;

function replacePrefixTimeRange(line: string, startMinutes: number, endMinutes: number): string {
  const range = `${formatClockHHMM(startMinutes)}-${formatClockHHMM(endMinutes)}`;
  const kwMatch = JOURNAL_STATUS_RE.exec(line);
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

export interface ConfirmReviewTaskOptions {
  readonly foldSessionLinks?: boolean;
  readonly totalTokens?: number | null;
  readonly providerLabel?: string;
  readonly sessionUri?: string;
}

const PROVIDER_DISPLAY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  "gemini-cli": "Gemini CLI",
  opencode: "OpenCode",
  hermes: "Hermes",
  "grok-bot": "Grok",
  "t3-code": "T3 Code",
  muse: "Muse",
  "deepseek-harness": "DeepSeek Harness",
  "minimax-code": "MiniMax",
  qwenwork: "QwenWork",
  qoder: "Qoder",
  workbuddy: "WorkBuddy",
  "kimi-code": "Kimi",
  "doubao-work": "Doubao",
  teleagent: "TeleAgent",
  cindy: "Cindy",
  orca: "Orca",
  trae: "Trae",
});

function resolveProviderLinkLabel(provider: AgentProviderId, rawLabel?: string): string {
  const known = PROVIDER_DISPLAY_LABELS[provider];
  if (known) return known;
  if (rawLabel) {
    const colonPrefix = /^([^:：]+)[:：]/.exec(rawLabel.trim());
    if (colonPrefix?.[1]) return colonPrefix[1].trim();
    if (rawLabel.trim().length > 0) return rawLabel.trim();
  }
  return provider.startsWith("acp:") ? provider.slice(4) : provider;
}

function formatCompactDurationZh(durationMinutes: number): string {
  const mins = Math.max(0, Math.round(durationMinutes));
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hours}h${rem}m` : `${hours}h`;
  }
  return `${mins}m`;
}

/**
 * Pure transform: transitions `TOREVIEW` (or active) task line to `DONE HH:MM-HH:MM ...`,
 * preserving manual title, manual inline progress, priority, child records, and `^block-id`.
 * When completed live `- 🔗` session links are present (or `options.foldSessionLinks` is true),
 * folds them cleanly into `- ⏱ HH:MM–HH:MM · 共 Xm [· <tok> tok] · [<Provider>](<uri>)`
 * while keeping completed indented subagent children intact.
 */
export function confirmReviewTaskInMarkdown(
  markdown: string,
  anchor: BlockAnchor,
  startMinutes: number,
  endMinutes: number,
  options: ConfirmReviewTaskOptions = {},
): BlockMutationTransformResult<Readonly<{ lineNumber: number; relocated: boolean }>> {
  const located = locateAnchoredLine(markdown, anchor);
  if (!located.ok) return located;

  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  const targetLine = lines[located.lineNumber]!;
  const parsed = parseV2ListLine(targetLine);
  if (!parsed?.status) return Object.freeze({ ok: false, code: "invalid-target" });

  const nextLine = transitionLineToDoneWithRange(targetLine, startMinutes, endMinutes);
  let changed = nextLine !== targetLine;
  if (changed) lines[located.lineNumber] = nextLine;

  if (options.foldSessionLinks !== false) {
    const parentWs = /^([ \t]*)/.exec(targetLine)![1]!;
    let childIndentPrefix = `${parentWs}  `;
    let childIndentFound = false;

    const directLiveLinks: Array<{ readonly lineIndex: number; readonly link: SessionLinkRef }> = [];
    const directTimings: Array<{ readonly lineIndex: number; readonly timing: TimingBlock }> = [];
    let inferredTokens = 0;

    let openFence: { char: "`" | "~"; length: number } | undefined;
    let nestedSubtaskIndent: number | undefined;

    for (let i = located.lineNumber + 1; i < lines.length; i += 1) {
      const candidate = lines[i]!;
      if (openFence) {
        if (isFenceClose(candidate, openFence.char, openFence.length)) openFence = undefined;
        continue;
      }
      if (candidate.trim() === "") {
        // Peek ahead for loose-list continuation
        let peek = i + 1;
        while (peek < lines.length && lines[peek]!.trim() === "") peek += 1;
        if (peek >= lines.length) break;
        const peekIndent = indentationWidth(/^([ \t]*)/.exec(lines[peek]!)![1]!);
        if (peekIndent <= parsed.indent) break;
        continue;
      }
      const candidateWs = /^([ \t]*)/.exec(candidate)![1]!;
      const candidateIndent = indentationWidth(candidateWs);
      if (candidateIndent <= parsed.indent) break;

      const fence = matchFenceOpen(candidate);
      if (fence) {
        openFence = { char: fence.char, length: fence.length };
        continue;
      }

      if (nestedSubtaskIndent !== undefined) {
        if (candidateIndent > nestedSubtaskIndent) continue;
        nestedSubtaskIndent = undefined;
      }

      if (!childIndentFound) {
        childIndentPrefix = candidateWs;
        childIndentFound = true;
      }

      const childTask = parseV2ListLine(candidate);
      if (childTask?.status !== undefined) {
        // Preserve nested subtask / subagent children and their entire subtrees intact
        nestedSubtaskIndent = candidateIndent;
        continue;
      }

      const link = parseSessionLinkChild(candidate, i);
      if (link && !link.isSubagent && link.uri.length > 0) {
        directLiveLinks.push({ lineIndex: i, link });
        continue;
      }

      const timing = parseTimingChild(candidate, i);
      if (timing && !timing.subagentId) {
        directTimings.push({ lineIndex: i, timing });
        continue;
      }

      const round = parseStructuredRoundChild(candidate, i);
      if (round?.tokens !== undefined && Number.isFinite(round.tokens)) {
        inferredTokens += round.tokens;
        continue;
      }

      const conclusion = parseConclusionChild(candidate, i);
      if (conclusion?.tokens !== undefined && Number.isFinite(conclusion.tokens)) {
        inferredTokens += conclusion.tokens;
      }
    }

    const shouldFoldNow =
      directLiveLinks.length > 0
      || options.foldSessionLinks === true;

    if (shouldFoldNow) {
      const durationMinutes =
        endMinutes >= startMinutes
          ? endMinutes - startMinutes
          : 1440 - startMinutes + endMinutes;
      const existingTiming = directTimings[0]?.timing;
      const explicitTokens =
        options.totalTokens !== undefined
          ? options.totalTokens
          : inferredTokens > 0
            ? inferredTokens
            : existingTiming?.tokens ?? null;
      const tokensText =
        explicitTokens !== null && Number.isFinite(explicitTokens) && explicitTokens > 0
          ? `${formatMetricTokens(explicitTokens)} tok`
          : undefined;

      const linkSegments: string[] = [];
      if (options.sessionUri) {
        const label =
          options.providerLabel
          ?? (directLiveLinks[0]
            ? resolveProviderLinkLabel(directLiveLinks[0].link.provider, directLiveLinks[0].link.label)
            : existingTiming?.sessionLink
              ? resolveProviderLinkLabel(existingTiming.sessionLink.provider, existingTiming.sessionLink.label)
              : "Agent");
        linkSegments.push(`[${label}](${options.sessionUri})`);
      } else if (directLiveLinks.length > 0) {
        const seenUris = new Set<string>();
        for (const item of directLiveLinks) {
          if (seenUris.has(item.link.uri)) continue;
          seenUris.add(item.link.uri);
          const label =
            directLiveLinks.length === 1 && options.providerLabel
              ? options.providerLabel
              : resolveProviderLinkLabel(item.link.provider, item.link.label);
          linkSegments.push(`[${label}](${item.link.uri})`);
        }
      } else if (existingTiming?.sessionLink && existingTiming.sessionLink.uri.length > 0) {
        const label =
          options.providerLabel
          ?? resolveProviderLinkLabel(existingTiming.sessionLink.provider, existingTiming.sessionLink.label);
        linkSegments.push(`[${label}](${existingTiming.sessionLink.uri})`);
      }

      const parts = [
        `${formatClockHHMM(startMinutes)}–${formatClockHHMM(endMinutes)}`,
        `共 ${formatCompactDurationZh(durationMinutes)}`,
      ];
      if (tokensText) parts.push(tokensText);
      for (const seg of linkSegments) parts.push(seg);
      const foldedLine = `${childIndentPrefix}- ⏱ ${parts.join(" · ")}`;

      if (directTimings[0]) {
        if (lines[directTimings[0].lineIndex] !== foldedLine) {
          lines[directTimings[0].lineIndex] = foldedLine;
          changed = true;
        }
        // Remove folded direct live session links in reverse index order
        for (let k = directLiveLinks.length - 1; k >= 0; k -= 1) {
          lines.splice(directLiveLinks[k]!.lineIndex, 1);
          changed = true;
        }
      } else {
        // Remove folded direct live session links in reverse index order, then insert folded timing line at top of children
        for (let k = directLiveLinks.length - 1; k >= 0; k -= 1) {
          lines.splice(directLiveLinks[k]!.lineIndex, 1);
          changed = true;
        }
        lines.splice(located.lineNumber + 1, 0, foldedLine);
        changed = true;
      }
    }
  }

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
  options?: ConfirmReviewTaskOptions,
): Promise<BlockWriteOutcome<Readonly<{ lineNumber: number; relocated: boolean }>>> {
  return queue.mutate(port, path, (current) =>
    confirmReviewTaskInMarkdown(current, anchor, startMinutes, endMinutes, options),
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
  optionsOrHeadings: OrganizerSectionHeadings | OrganizeJournalOptions = DEFAULT_ORGANIZER_HEADINGS,
): Promise<BlockWriteOutcome<OrganizeLayoutResult>> {
  return queue.mutate(port, path, (current) => {
    const organized = organizeJournalLayout(current, optionsOrHeadings);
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
  options?: ArchiveCompletedAiTasksOptions,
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
        options,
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
