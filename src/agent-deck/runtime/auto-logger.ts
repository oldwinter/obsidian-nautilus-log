import {
  indentationWidth,
  parseConclusionChild,
  parseQuestionChild,
  parseSessionLinkChild,
  parseStructuredRoundChild,
  parseTimingChild,
  parseV2ListLine,
} from "../../core/grammar-v2";
import { combineTaskSessionMetrics, formatMetricTokens } from "../../core/metrics";
import { formatDurationCompact, formatTimingChildLine } from "../../core/pomo-rail";
import { formatClockHHMM, rewriteLineStatus } from "../../core/task-state";
import { detectLineEnding } from "../../core/text-lines";
import type {
  AgentProviderId,
  JournalTaskNode,
  SessionStatus,
  TimingWriteStyle,
  V2Settings,
  V2TaskStatus,
} from "../../core/v2-types";
import type { BlockWriteQueue, JournalTextPort } from "../../workspace/block-write-queue";
import { parseJournalDocument } from "../../workspace/journal-parser";
import { insertOrUpdateTimingInMarkdown } from "../../workspace/journal-writer";
import type { CollectedRound, CollectedSession } from "../collectors/collector-types";
import { sanitizeSessionTitle } from "../collectors/providers/provider-helpers";

const CIRCLED_NUMBERS = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";
const FOLD_MARKER_RE = /^[ \t]*[-+*][ \t]+…[ \t]+已折叠[ \t]+[0-9]+[ \t]+轮历史记录/;
const MULTI_SUMMARY_MARKER_RE = /^[ \t]*[-+*][ \t]+🤖[ \t]+协作汇总[ \t]*·/;

export interface AutoLoggerOptions {
  readonly verbosity?: "concise" | "standard" | "detailed";
  readonly timingWriteStyle?: TimingWriteStyle;
  readonly maxInlineReplyChars?: number;
  readonly longReplyFolder?: string;
  readonly unboundInsertHeading?: string;
  readonly minutesOfDayFromEpoch?: (epochMs: number) => number;
  /**
   * When true, every round is retained in Markdown and verbosity only controls per-round density
   * (`concise` emits one `- 💬` line per round). Omitted/false preserves legacy folding behavior.
   */
  readonly recordAllRounds?: boolean;
}

export type LiveAutoLoggerSettings = Pick<
  V2Settings,
  | "recordVerbosity"
  | "timingWriteStyle"
  | "maxInlineReplyChars"
  | "longReplyFolder"
  | "unboundInsertHeading"
>;

/**
 * Options for the live passive pipeline: every round stays in Markdown while the user's
 * verbosity setting only controls per-round richness. Integration wires this into
 * `syncSessionToJournal` without changing legacy unit-test defaults.
 */
export function liveAutoLoggerOptions(settings: LiveAutoLoggerSettings): AutoLoggerOptions {
  return Object.freeze({
    verbosity: settings.recordVerbosity,
    timingWriteStyle: settings.timingWriteStyle,
    maxInlineReplyChars: settings.maxInlineReplyChars,
    longReplyFolder: settings.longReplyFolder,
    unboundInsertHeading: settings.unboundInsertHeading,
    recordAllRounds: true,
  });
}

export type AutoLogOutcome =
  | Readonly<{
      readonly ok: true;
      readonly action: "inserted" | "updated" | "unchanged";
      readonly blockId: string;
      readonly offloadedPaths: readonly string[];
    }>
  | Readonly<{
      readonly ok: false;
      readonly code: string;
      readonly detail?: string;
    }>;

function defaultMinutesOfDay(epochMs: number): number {
  const date = new Date(epochMs);
  return date.getHours() * 60 + date.getMinutes();
}

function normalizeDayMinute(minute: number): number {
  const rounded = Math.round(minute);
  return ((rounded % 1440) + 1440) % 1440;
}

function sanitizeSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "reply";
}

function stableShortBlockId(session: CollectedSession): string {
  const clean = session.sessionId.replace(/[^A-Za-z0-9-]/g, "").slice(-10) || "sess";
  const prov = session.provider.replace(/[^A-Za-z0-9]/g, "").slice(0, 6);
  return `ad-${prov}-${clean}`;
}

function providerDisplayLabel(provider: AgentProviderId): string {
  const map: Readonly<Record<string, string>> = {
    claude: "Claude",
    codex: "Codex",
    antigravity: "Antigravity",
    cursor: "Cursor",
    "gemini-cli": "Gemini",
    opencode: "OpenCode",
    hermes: "Hermes",
    "grok-bot": "Grok Bot",
    "t3-code": "T3 Code",
    muse: "Muse",
    "deepseek-harness": "DeepSeek",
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
  };
  return map[provider] ?? (provider.startsWith("acp:") ? provider.slice(4) : provider);
}

function statusFromSession(status: SessionStatus): V2TaskStatus {
  if (status === "waiting-reply") return "NEEDOK?";
  if (status === "rate-limited") return "HITLIMIT";
  if (status === "completed") return "TOREVIEW";
  if (status === "error") return "PAUSED";
  return "DOING";
}

function subagentStatusFromSession(status: SessionStatus): V2TaskStatus {
  if (status === "completed") return "DONE";
  return statusFromSession(status);
}

function shouldAdvanceTaskStatus(current: V2TaskStatus, next: V2TaskStatus): boolean {
  if (current === "DONE" || current === "CANCELLED" || current === "SUSPENDED") return false;
  return current !== next;
}

function roundMarker(roundNumber: number): string {
  if (roundNumber >= 1 && roundNumber <= CIRCLED_NUMBERS.length) {
    return CIRCLED_NUMBERS[roundNumber - 1]!;
  }
  return `#${roundNumber}`;
}

function sanitizeInlineMarkdown(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export function sanitizeLinkTitle(raw: string): string {
  return sanitizeSessionTitle(raw)
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/\s+/g, " ")
    .trim();
}

function deduplicateRounds(rounds: readonly CollectedRound[]): readonly CollectedRound[] {
  const byNumber = new Map<number, CollectedRound>();
  for (const round of rounds) {
    if (!Number.isInteger(round.roundNumber) || round.roundNumber <= 0) continue;
    byNumber.set(round.roundNumber, round);
  }
  return [...byNumber.values()].sort((a, b) => a.roundNumber - b.roundNumber);
}

export interface PassiveSyncSelectionOptions {
  readonly nowEpochMs: number;
  readonly dayWindowStartMs?: number;
  readonly dayWindowEndMs?: number;
  readonly sinceToggleEpochMs?: number;
  readonly maxSessionsPerPass?: number;
  readonly existingBoundSessionIds?: ReadonlySet<string>;
  readonly existingBoundBlockIds?: ReadonlySet<string>;
}

/**
 * Selects a bounded, current-logical-day subset of sessions for passive auto-logging so
 * toggling passive auto-log ON never dumps huge historical backlogs into the Daily Note.
 */
export function selectPassiveSessionsForSync<T extends CollectedSession>(
  sessions: readonly T[],
  options: PassiveSyncSelectionOptions,
): readonly T[] {
  const maxPerPass = Math.max(1, options.maxSessionsPerPass ?? 10);
  const recentWindowStart = options.sinceToggleEpochMs ?? options.nowEpochMs - 30 * 60_000;
  const eligible: Array<{ readonly session: T; readonly priority: number }> = [];

  for (const s of sessions) {
    if (options.dayWindowStartMs !== undefined && s.lastActiveAtEpochMs < options.dayWindowStartMs) {
      continue;
    }
    if (options.dayWindowEndMs !== undefined && s.startedAtEpochMs >= options.dayWindowEndMs) {
      continue;
    }
    const isBound =
      (s.boundBlockId !== undefined && Boolean(options.existingBoundBlockIds?.has(s.boundBlockId)))
      || Boolean(options.existingBoundSessionIds?.has(s.sessionId));
    const isActive = s.status === "running" || s.status === "waiting-reply";
    const isFreshSinceToggle = s.lastActiveAtEpochMs >= recentWindowStart;

    if (isBound) {
      eligible.push({ session: s, priority: 0 });
    } else if (isActive) {
      eligible.push({ session: s, priority: 1 });
    } else if (isFreshSinceToggle) {
      eligible.push({ session: s, priority: 2 });
    }
  }

  eligible.sort(
    (a, b) =>
      a.priority - b.priority
      || b.session.lastActiveAtEpochMs - a.session.lastActiveAtEpochMs,
  );
  return Object.freeze(eligible.slice(0, maxPerPass).map((item) => item.session));
}

function normalizeMatchText(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function flattenTaskTree(tasks: readonly JournalTaskNode[], out: JournalTaskNode[] = []): JournalTaskNode[] {
  for (const task of tasks) {
    out.push(task);
    if (task.children.length > 0) flattenTaskTree(task.children, out);
  }
  return out;
}

function findMatchingTask(
  tasks: readonly JournalTaskNode[],
  session: CollectedSession,
): JournalTaskNode | undefined {
  const allTasks = flattenTaskTree(tasks);

  // 1. Exact ^block-id match across full task tree (including nested subtasks)
  if (session.boundBlockId) {
    const byBlock = allTasks.find((t) => t.blockId === session.boundBlockId);
    if (byBlock) return byBlock;
  }

  // 2. Existing session link match (`agent-deck://session/...` or `?session=...`)
  const byLink = allTasks.find((t) =>
    t.sessionLinks.some(
      (link) =>
        link.sessionId === session.sessionId
        || link.uri.includes(`/${session.sessionId}`)
        || link.uri.includes(`session=${session.sessionId}`),
    ),
  );
  if (byLink) return byLink;

  // 3. Fallback: deterministic stable blockId `ad-<prov>-<id>`
  const generatedId = stableShortBlockId(session);
  const byGenerated = allTasks.find((t) => t.blockId === generatedId);
  if (byGenerated) return byGenerated;

  // 4. Project + title binding match
  const normTitle = normalizeMatchText(session.title);
  const normSanitizedTitle = normalizeMatchText(sanitizeLinkTitle(session.title));
  const normProject = session.projectName ? normalizeMatchText(session.projectName) : "";
  if ((normTitle || normSanitizedTitle) && normProject) {
    return allTasks.find((t) => {
      const candidateTitle = normalizeMatchText(t.title);
      const titleMatches =
        (normTitle !== "" && candidateTitle === normTitle)
        || (normSanitizedTitle !== "" && candidateTitle === normSanitizedTitle);
      return (
        titleMatches
        && t.projectLinks.some((p) => normalizeMatchText(p).includes(normProject))
      );
    });
  }
  return undefined;
}

function formatRoundLine(
  round: CollectedRound,
  providerLabel: string,
  offloadLink: string | undefined,
  verbosity: "concise" | "standard" | "detailed",
  forceProviderBadge = false,
): string {
  const marker = roundMarker(round.roundNumber);
  const taskPart = sanitizeInlineMarkdown(sanitizeSessionTitle(round.taskSummary)) || "执行步骤";
  const maxConc = verbosity === "concise" ? 48 : verbosity === "standard" ? 96 : 220;
  const rawConclusion = sanitizeInlineMarkdown(round.conclusion) || "已完成";
  const conc = rawConclusion.length > maxConc
    ? `${rawConclusion.slice(0, maxConc - 1)}…`
    : rawConclusion;
  const tokenSuffix = round.tokens !== undefined && round.tokens > 0
    ? ` ${formatMetricTokens(round.tokens)} tok`
    : "";
  const offloadSuffix = offloadLink ? ` · ${offloadLink}` : "";
  const prefix = verbosity === "detailed" || forceProviderBadge ? `[${providerLabel}] ` : "";
  // Place offload link BEFORE token suffix so `parseStructuredRoundChild` always parses both cleanly
  return `- ${marker} ${prefix}**任务**：${taskPart}；**结论**：${conc}${offloadSuffix}${tokenSuffix}`;
}

function visibleRoundLimit(verbosity: "concise" | "standard" | "detailed"): number {
  if (verbosity === "concise") return 2;
  if (verbosity === "standard") return 4;
  return Number.POSITIVE_INFINITY;
}

function compactSessionId(session: CollectedSession): string {
  const clean = session.sessionId.replace(/[^A-Za-z0-9]/g, "");
  return clean.slice(-8) || "sub";
}

function subagentBlockId(session: CollectedSession): string {
  return `ad-sub-${compactSessionId(session)}`;
}

function questionBlockId(session: CollectedSession): string {
  const prov = session.provider.replace(/[^A-Za-z0-9]/g, "").slice(0, 6);
  return `ad-q-${prov}-${compactSessionId(session)}`;
}

function boundedConclusionSummary(round: CollectedRound): string {
  const raw = sanitizeInlineMarkdown(round.conclusion)
    || sanitizeInlineMarkdown(round.taskSummary)
    || "已完成";
  return raw.length > 120 ? `${raw.slice(0, 119)}…` : raw;
}

function formatConclusionRoundLine(
  round: CollectedRound,
  providerLabel: string,
  offloadLink: string | undefined,
  forceProviderBadge: boolean,
): string {
  const bounded = boundedConclusionSummary(round);
  const prefix = forceProviderBadge ? `[${providerLabel}] ` : "";
  const offloadSuffix = offloadLink ? ` · ${offloadLink}` : "";
  const tokenSuffix = round.tokens !== undefined && round.tokens > 0
    ? ` ${formatMetricTokens(round.tokens)} tok`
    : "";
  return `- 💬 ${prefix}${bounded}${offloadSuffix}${tokenSuffix}`;
}

function formatQuestionLine(session: CollectedSession): string | undefined {
  if (session.status !== "waiting-reply") return undefined;
  const tool = session.progress?.pendingApprovalTool;
  const target = session.progress?.pendingApprovalTarget;
  const content = tool
    ? `${tool}${target ? `: ${target}` : ""}`
    : "需要确认";
  return `- ❓ ${sanitizeInlineMarkdown(content)} ^${questionBlockId(session)}`;
}

function formatCompletedTimingLine(
  session: CollectedSession,
  startMinutes: number,
  endMinutes: number,
  durationMinutes: number,
  providerLabel: string,
): string {
  let line = formatTimingChildLine(startMinutes, endMinutes, durationMinutes);
  if (session.status !== "completed") return line;
  const tokens = session.usage.totalTokens;
  if (tokens !== undefined && tokens > 0) {
    line += ` · ${formatMetricTokens(tokens)} tok`;
  }
  line += ` · [${providerLabel}](agent-deck://session/${session.provider}/${session.sessionId})`;
  return line;
}

function formatSubagentTimingLine(
  session: CollectedSession,
  startMinutes: number,
  endMinutes: number,
  durationMinutes: number,
): string {
  let line = formatTimingChildLine(startMinutes, endMinutes, durationMinutes);
  const tokens = session.usage.totalTokens;
  if (tokens !== undefined && tokens > 0) {
    line += ` · ${formatMetricTokens(tokens)} tok`;
  }
  return `${line} · 子代理 \`${compactSessionId(session)}\``;
}

function findParentTask(
  tasks: readonly JournalTaskNode[],
  parentSessionId: string,
): JournalTaskNode | undefined {
  const allTasks = flattenTaskTree(tasks);
  const byLink = allTasks.find((task) =>
    task.sessionLinks.some(
      (link) =>
        link.sessionId === parentSessionId
        || link.uri.includes(`/${parentSessionId}`)
        || link.uri.includes(`session=${parentSessionId}`),
    ),
  );
  if (byLink) return byLink;
  const cleanParent = parentSessionId.replace(/[^A-Za-z0-9]/g, "").slice(-10);
  if (!cleanParent) return undefined;
  return allTasks.find((task) => task.blockId?.endsWith(cleanParent));
}

function findSubagentTask(
  tasks: readonly JournalTaskNode[],
  session: CollectedSession,
): JournalTaskNode | undefined {
  const blockId = subagentBlockId(session);
  const shortId = compactSessionId(session);
  return flattenTaskTree(tasks).find(
    (task) =>
      task.blockId === blockId
      || task.sessionLinks.some(
        (link) =>
          (link.isSubagent && link.sessionId === shortId)
          || link.sessionId === session.sessionId
          || link.uri.includes(`/${session.sessionId}`),
      ),
  );
}

/**
 * Orders a batch so parent sessions sync before their child subagents, keeping nested
 * subagent writeback deterministic regardless of collector discovery order.
 */
export function sortSessionsParentFirst<T extends CollectedSession>(
  sessions: readonly T[],
): readonly T[] {
  const batchIds = new Set(sessions.map((session) => session.sessionId));
  const ordered: T[] = [];
  const pending = [...sessions];
  const placed = new Set<string>();
  let progressed = true;
  while (pending.length > 0 && progressed) {
    progressed = false;
    for (let i = 0; i < pending.length;) {
      const session = pending[i]!;
      const parentId = session.parentSessionId;
      const parentPending =
        parentId !== undefined
        && parentId !== session.sessionId
        && batchIds.has(parentId)
        && !placed.has(parentId);
      if (parentPending) {
        i += 1;
        continue;
      }
      ordered.push(session);
      placed.add(session.sessionId);
      pending.splice(i, 1);
      progressed = true;
    }
  }
  ordered.push(...pending);
  return Object.freeze(ordered);
}

/**
 * Syncs a batch of sessions in parent-first order so nested subagents always have their
 * parent task block available in the Daily Note before writeback.
 */
export async function syncSessionsToJournal(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  dailyPath: string,
  sessions: readonly CollectedSession[],
  options: AutoLoggerOptions = {},
): Promise<readonly AutoLogOutcome[]> {
  const outcomes: AutoLogOutcome[] = [];
  for (const session of sortSessionsParentFirst(sessions)) {
    outcomes.push(await syncSessionToJournal(queue, port, dailyPath, session, options));
  }
  return Object.freeze(outcomes);
}

function formatMultiSessionSummaryLine(sessions: readonly CollectedSession[]): string {
  const metrics = combineTaskSessionMetrics(sessions);
  const dur = formatDurationCompact(metrics.dedupActiveMinutes);
  const tok = metrics.totalTokens !== null ? `${formatMetricTokens(metrics.totalTokens)} tok` : "用量未提供";
  const cylinders = metrics.tokenCylinders > 0 ? ` · ${"🟣".repeat(Math.min(5, metrics.tokenCylinders))}` : "";
  return `- 🤖 协作汇总 · 共 ${dur} · 🛢 ${tok}${cylinders} (${metrics.sessionCount} 个会话)`;
}

/**
 * Offloads long assistant replies (`> maxInlineReplyChars`) into standalone vault notes
 * under `Agent Deck/长回复/<slug>.md` through `BlockWriteQueue`.
 */
async function offloadLongReplies(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  session: CollectedSession,
  maxInlineReplyChars: number,
  longReplyFolder: string,
): Promise<Readonly<{ linksByRound: ReadonlyMap<number, string>; offloadedPaths: readonly string[] }>> {
  const links = new Map<number, string>();
  const paths: string[] = [];

  const safeTitle = sanitizeLinkTitle(session.title) || session.sessionId;
  for (const round of deduplicateRounds(session.rounds)) {
    const reply = round.assistantReply;
    if (!reply || reply.length <= maxInlineReplyChars) continue;
    const idSuffix = sanitizeSlug(session.sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(-8));
    const slug = `${sanitizeSlug(safeTitle)}-${idSuffix}-r${round.roundNumber}`;
    const notePath = `${longReplyFolder.replace(/\/+$/, "")}/${slug}.md`;
    const noteContent = [
      "---",
      `session_id: ${session.sessionId}`,
      `provider: ${session.provider}`,
      `round: ${round.roundNumber}`,
      "---",
      `# ${safeTitle} (Round ${round.roundNumber})`,
      "",
      `> 任务：${sanitizeInlineMarkdown(sanitizeSessionTitle(round.taskSummary)) || "执行步骤"}`,
      "",
      reply,
      "",
    ].join("\n");

    const written = await queue.enqueue(notePath, async () => {
      const existing = await port.read(notePath);
      if (existing === undefined) {
        if (!port.create) return false;
        const created = await port.create(notePath, noteContent);
        return created.ok;
      }
      if (existing === noteContent) return true;
      const updated = await port.write(notePath, existing, noteContent);
      return updated.ok;
    });

    if (written) {
      paths.push(notePath);
      const linkTarget = notePath.replace(/\.md$/i, "");
      links.set(round.roundNumber, `[[${linkTarget}|查看完整回复]]`);
    }
  }

  return Object.freeze({ linksByRound: links, offloadedPaths: Object.freeze(paths) });
}

function insertLinesAtHeading(
  lines: string[],
  heading: string,
  blockLines: readonly string[],
): void {
  const trimmedHeading = heading.trim();
  const headingIdx = lines.findIndex((line) => line.trim() === trimmedHeading);
  if (headingIdx < 0) {
    if (lines.length > 0 && lines[lines.length - 1]!.trim() !== "") lines.push("");
    lines.push(trimmedHeading, ...blockLines);
    return;
  }
  let insertAt = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    if (/^#{1,6}[ \t]+/.test(lines[i]!)) {
      insertAt = i;
      break;
    }
  }
  while (insertAt > headingIdx + 1 && lines[insertAt - 1]!.trim() === "") {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, ...blockLines);
}

/**
 * Rebuilds a nested subagent task in place: status transitions, managed `🔗 子代理` link while
 * running, and folded `- ⏱ ... · 子代理` timing on completion. All other child lines survive verbatim.
 */
function applySubagentUpdate(
  lines: string[],
  task: JournalTaskNode,
  session: CollectedSession,
  timingLine: string,
  questionLine: string | undefined,
): void {
  const headerLine = lines[task.lineNumber]!;
  const parsedHeader = parseV2ListLine(headerLine);
  const nextStatus = subagentStatusFromSession(session.status);
  let nextHeader = headerLine;
  if (
    parsedHeader
    && parsedHeader.status !== nextStatus
    && !(parsedHeader.status === "DONE" && nextStatus !== "DONE")
  ) {
    nextHeader = rewriteLineStatus(nextHeader, nextStatus);
  }
  if (!parseV2ListLine(nextHeader)?.blockId) {
    nextHeader = `${nextHeader.trimEnd()} ^${subagentBlockId(session)}`;
  }
  if (nextHeader !== headerLine) lines[task.lineNumber] = nextHeader;

  const parentWs = /^([ \t]*)/.exec(nextHeader)![1]!;
  const childIndent = `${parentWs}  `;
  const metaIndent = `${childIndent}  `;
  const children = lines.slice(task.lineNumber + 1, task.endLineNumber + 1);
  const shortId = compactSessionId(session);
  const managedQuestionId = questionBlockId(session);

  let directChildIndent: number | undefined;
  for (const candidate of children) {
    if (candidate.trim() === "") continue;
    const indent = indentationWidth(/^([ \t]*)/.exec(candidate)![1]!);
    if (indent > task.indent) {
      directChildIndent = directChildIndent === undefined ? indent : Math.min(directChildIndent, indent);
    }
  }

  const preserved: string[] = [];
  for (let idx = 0; idx < children.length; idx += 1) {
    const line = children[idx]!;
    if (line.trim() === "") {
      preserved.push(line);
      continue;
    }
    const indent = indentationWidth(/^([ \t]*)/.exec(line)![1]!);
    if (indent <= task.indent) {
      preserved.push(line);
      continue;
    }
    if (parseV2ListLine(line)) {
      preserved.push(line);
      while (idx + 1 < children.length) {
        const nextLine = children[idx + 1]!;
        const nextIndent = indentationWidth(/^([ \t]*)/.exec(nextLine)![1]!);
        if (nextLine.trim() !== "" && nextIndent <= indent) break;
        preserved.push(nextLine);
        idx += 1;
      }
      continue;
    }
    if (directChildIndent !== undefined && indent > directChildIndent) {
      preserved.push(line);
      continue;
    }
    if (parseTimingChild(line, idx)) continue;
    const link = parseSessionLinkChild(line, idx);
    if (
      link
      && (link.isSubagent
        || link.sessionId === shortId
        || link.sessionId === session.sessionId
        || link.uri.includes(`/${session.sessionId}`))
    ) {
      continue;
    }
    if (parseQuestionChild(line, idx)?.questionId === managedQuestionId) continue;
    preserved.push(line);
  }

  const managed: string[] = [];
  if (session.status === "completed") {
    managed.push(`${metaIndent}${timingLine}`);
  } else {
    managed.push(`${metaIndent}- 🔗 子代理 \`${shortId}\``);
    if (questionLine) managed.push(`${metaIndent}${questionLine}`);
  }

  lines.splice(task.lineNumber + 1, children.length, ...managed, ...preserved);
}

/**
 * Structured Multi-Round Auto-Logger (`M03`, `M08`, `M19`):
 * - Matches existing Daily Note tasks recursively across the full task tree (including nested subtasks)
 *   by `^block-id`, `agent-deck://` session link, or project+title; inserts unbound external sessions
 *   under `unboundInsertHeading`.
 * - Preserves manually edited task titles, explicit inline progress (`25%`, `1/3`, `一半`),
 *   nested subtask subtrees (never hoisting grandchildren!), and sibling providers' rounds.
 * - Updates same-start `- ⏱` timing lines in place and supports cross-midnight spans (`23:45–00:15`).
 * - Routes every vault write through `BlockWriteQueue` for concurrency safety.
 */
export async function syncSessionToJournal(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  dailyPath: string,
  session: CollectedSession,
  options: AutoLoggerOptions = {},
  boundSessionsGroup?: readonly CollectedSession[],
): Promise<AutoLogOutcome> {
  const verbosity = options.verbosity ?? "standard";
  const timingWriteStyle = options.timingWriteStyle ?? "child-block";
  const maxInlineReplyChars = options.maxInlineReplyChars ?? 1_200;
  const longReplyFolder = options.longReplyFolder ?? "Agent Deck/长回复";
  const unboundInsertHeading = options.unboundInsertHeading ?? "### 正在做";
  const toDayMin = options.minutesOfDayFromEpoch ?? defaultMinutesOfDay;
  const recordAllRounds = options.recordAllRounds === true;
  const useConclusionLines = recordAllRounds && verbosity === "concise";

  const { linksByRound, offloadedPaths } = await offloadLongReplies(
    queue,
    port,
    session,
    maxInlineReplyChars,
    longReplyFolder,
  );

  const startMinutes = normalizeDayMinute(toDayMin(session.startedAtEpochMs));
  const rawEndMinutes = normalizeDayMinute(toDayMin(session.lastActiveAtEpochMs));
  const elapsedMs = session.lastActiveAtEpochMs - session.startedAtEpochMs;
  // Support cross-midnight spans (e.g. 23:45 -> 00:15) without clamping to start + 1
  const endMinutes =
    elapsedMs <= 0 || rawEndMinutes === startMinutes
      ? (startMinutes + 1) % 1440
      : rawEndMinutes;
  const durationMinutes = Math.max(1, session.activeMinutes);
  const providerLabel = providerDisplayLabel(session.provider);
  const timingChild = formatCompletedTimingLine(
    session,
    startMinutes,
    endMinutes,
    durationMinutes,
    providerLabel,
  );
  const safeTitle = sanitizeLinkTitle(session.title) || session.sessionId;
  const uniqueRounds = deduplicateRounds(session.rounds);
  const sessionLinkLine = `- 🔗 [${providerLabel}: ${safeTitle}](agent-deck://session/${session.provider}/${session.sessionId})`;
  const questionLine = formatQuestionLine(session);
  const parentSessionId =
    session.parentSessionId !== undefined && session.parentSessionId !== session.sessionId
      ? session.parentSessionId
      : undefined;
  const isSubagentSession = parentSessionId !== undefined;

  const multiGroup =
    boundSessionsGroup && boundSessionsGroup.length >= 2 ? boundSessionsGroup : undefined;
  const multiProvider =
    multiGroup !== undefined
    && new Set(multiGroup.map((s) => s.provider)).size >= 2;

  const limit = recordAllRounds ? Number.POSITIVE_INFINITY : visibleRoundLimit(verbosity);

  const outcome = await queue.mutate<Readonly<{ action: "inserted" | "updated" | "unchanged"; blockId: string }>>(
    port,
    dailyPath,
    (current) => {
      const eol = detectLineEnding(current);
      const doc = parseJournalDocument(dailyPath, current);
      const matched =
        (isSubagentSession ? findSubagentTask(doc.tasks, session) : undefined)
        ?? findMatchingTask(doc.tasks, session);

      if (!matched && isSubagentSession && parentSessionId) {
        const parentTask = findParentTask(doc.tasks, parentSessionId);
        if (parentTask) {
          const lines = current.length === 0 ? [] : current.split(/\r?\n/);
          const parentLine = lines[parentTask.lineNumber] ?? "";
          const parentWs = /^([ \t]*)/.exec(parentLine)![1]!;
          const childIndent = `${parentWs}  `;
          const metaIndent = `${childIndent}  `;
          const blockId = subagentBlockId(session);
          const status = subagentStatusFromSession(session.status);
          const headerLine = `${childIndent}- ${status} ${formatClockHHMM(startMinutes)} 🤖 ${safeTitle} ^${blockId}`;
          const metaLines: string[] = [];
          if (session.status === "completed") {
            metaLines.push(`${metaIndent}${formatSubagentTimingLine(session, startMinutes, endMinutes, durationMinutes)}`);
          } else {
            metaLines.push(`${metaIndent}- 🔗 子代理 \`${compactSessionId(session)}\``);
          }
          if (questionLine) metaLines.push(`${metaIndent}${questionLine}`);
          lines.splice(parentTask.endLineNumber + 1, 0, headerLine, ...metaLines);
          const nextMarkdown = lines.join(eol);
          return Object.freeze({
            ok: true,
            changed: nextMarkdown !== current,
            markdown: nextMarkdown,
            meta: Object.freeze({ action: "inserted" as const, blockId }),
          });
        }
      }

      if (!matched) {
        const blockId = session.boundBlockId ?? stableShortBlockId(session);
        const startClock = formatClockHHMM(startMinutes);
        const status = statusFromSession(session.status);
        const projectSuffix = session.projectName ? ` [[${session.projectName}]]` : "";
        // Scene 04: when every round is recorded (live mode), mark the auto-logged header with
        // the `🤖` cue so grammar-v2 exposes `isAutoRecorded`. Legacy callers that omit
        // `recordAllRounds` keep the historical header format byte-for-byte.
        const autoMarker = recordAllRounds ? " 🤖" : "";
        const headerLine =
          timingWriteStyle === "inline-prefix"
            ? `- ${status} ${formatClockHHMM(startMinutes)}-${formatClockHHMM(endMinutes)}${autoMarker} @${session.provider} ${safeTitle}${projectSuffix} ^${blockId}`
            : `- ${status} ${startClock}${autoMarker} · @${session.provider} ${safeTitle}${projectSuffix} ^${blockId}`;

        const newRoundEntries = uniqueRounds.map((round) => ({
          roundNumber: round.roundNumber,
          line: formatRoundLine(
            round,
            providerLabel,
            linksByRound.get(round.roundNumber),
            verbosity,
            multiProvider,
          ),
        }));
        const visibleRounds =
          newRoundEntries.length > limit
            ? newRoundEntries.slice(newRoundEntries.length - limit)
            : newRoundEntries;
        const foldedCount = Math.max(0, newRoundEntries.length - visibleRounds.length);

        const blockLines: string[] = [headerLine];
        if (timingWriteStyle === "child-block") blockLines.push(`  ${timingChild}`);
        blockLines.push(`  ${sessionLinkLine}`);
        if (questionLine) blockLines.push(`  ${questionLine}`);
        if (multiGroup) blockLines.push(`  ${formatMultiSessionSummaryLine(multiGroup)}`);
        if (foldedCount > 0) blockLines.push(`  - … 已折叠 ${foldedCount} 轮历史记录`);
        if (useConclusionLines) {
          for (const round of uniqueRounds) {
            blockLines.push(
              `  ${formatConclusionRoundLine(round, providerLabel, linksByRound.get(round.roundNumber), multiProvider)}`,
            );
          }
        } else {
          for (const entry of visibleRounds) blockLines.push(`  ${entry.line}`);
        }

        const lines = current.length === 0 ? [] : current.split(/\r?\n/);
        insertLinesAtHeading(lines, unboundInsertHeading, blockLines);
        const nextMarkdown = lines.join(eol);
        return Object.freeze({
          ok: true,
          changed: nextMarkdown !== current,
          markdown: nextMarkdown,
          meta: Object.freeze({ action: "inserted" as const, blockId }),
        });
      }

      // Existing matched task: preserve manually edited title, inline progress, and nested subtasks!
      const blockId = matched.blockId ?? stableShortBlockId(session);

      if (isSubagentSession) {
        const lines = current.length === 0 ? [] : current.split(/\r?\n/);
        applySubagentUpdate(
          lines,
          matched,
          session,
          formatSubagentTimingLine(session, startMinutes, endMinutes, durationMinutes),
          questionLine,
        );
        const nextMarkdown = lines.join(eol);
        const changed = nextMarkdown !== current;
        return Object.freeze({
          ok: true,
          changed,
          markdown: nextMarkdown,
          meta: Object.freeze({
            action: changed ? ("updated" as const) : ("unchanged" as const),
            blockId: matched.blockId ?? subagentBlockId(session),
          }),
        });
      }

      let working = current;

      // 1. Update timing non-destructively (updates same-start `⏱` line in place!)
      const timingRes = insertOrUpdateTimingInMarkdown(
        working,
        matched.blockId ? { blockId: matched.blockId } : { lineNumber: matched.lineNumber },
        timingChild,
        timingWriteStyle,
        startMinutes,
        endMinutes,
      );
      if (timingRes.ok) working = timingRes.markdown;

      // 2. Re-parse working copy to get exact updated subtree bounds
      const doc2 = parseJournalDocument(dailyPath, working);
      const taskNow =
        findMatchingTask(doc2.tasks, session)
        ?? flattenTaskTree(doc2.tasks).find((t) => t.lineNumber === matched.lineNumber);
      if (!taskNow) {
        return Object.freeze({ ok: false, code: "anchor-missing" });
      }

      const lines = working.split(/\r?\n/);
      const parentLine = lines[taskNow.lineNumber]!;
      const parentWs = /^([ \t]*)/.exec(parentLine)![1]!;
      const childIndent = `${parentWs}  `;

      // Update status keyword ONLY (leaves title, manual progress `25%`/`1/3`/`一半`, priority, ^block-id untouched!)
      const nextStatus = statusFromSession(session.status);
      if (shouldAdvanceTaskStatus(taskNow.status, nextStatus)) {
        lines[taskNow.lineNumber] = rewriteLineStatus(parentLine, nextStatus);
      }

      // Partition direct metadata children vs opaque nested subtrees (nested tasks & manual notes with children)
      const childSliceStart = taskNow.lineNumber + 1;
      const childSliceEnd = taskNow.endLineNumber + 1;
      const existingChildren = lines.slice(childSliceStart, childSliceEnd);

      const timingLines: string[] = [];
      const sessionLinkLines: string[] = [];
      const pinnedRounds = new Map<string, Readonly<{ readonly roundNumber: number; readonly line: string }>>();
      const otherProviderRounds = new Map<string, Readonly<{ readonly roundNumber: number; readonly line: string }>>();
      const otherConclusionLines: string[] = [];
      const pinnedConclusionSummaries = new Set<string>();
      const otherManualLines: string[] = [];

      // Compute direct child indent width so deeper grandchildren are NEVER lifted onto the parent
      let directChildIndent: number | undefined;
      for (const candidate of existingChildren) {
        if (candidate.trim() === "") continue;
        const w = indentationWidth(/^([ \t]*)/.exec(candidate)![1]!);
        if (w > taskNow.indent) {
          directChildIndent = directChildIndent === undefined ? w : Math.min(directChildIndent, w);
        }
      }

      // Pre-scan direct session links & badged rounds so unbadged rounds from an existing sibling
      // provider are never wiped when a second provider joins this task.
      const existingDirectLinkProviders = new Set<AgentProviderId>();
      let hasExistingBadgedSelfRound = false;
      for (const candidate of existingChildren) {
        const w = indentationWidth(/^([ \t]*)/.exec(candidate)![1]!);
        if (w <= taskNow.indent) continue;
        if (directChildIndent !== undefined && w > directChildIndent) continue;
        const link = parseSessionLinkChild(candidate, 0);
        if (link?.provider) {
          existingDirectLinkProviders.add(link.provider);
          continue;
        }
        const round = parseStructuredRoundChild(candidate, 0);
        if (round?.provider === session.provider) {
          hasExistingBadgedSelfRound = true;
        }
      }
      const existingSiblingProviders = [...existingDirectLinkProviders].filter(
        (p) => p !== session.provider,
      );

      const backfillRoundProviderBadge = (rawLine: string, owner: AgentProviderId): string => {
        const label = providerDisplayLabel(owner);
        return rawLine.replace(
          /^([ \t]*[-+*][ \t]+(?:[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|#[0-9]{1,4})[ \t]+)(?!\[[^\]]+\][ \t]+)/,
          `$1[${label}] `,
        );
      };

      for (let idx = 0; idx < existingChildren.length; idx += 1) {
        const line = existingChildren[idx]!;
        const lineIndent = indentationWidth(/^([ \t]*)/.exec(line)![1]!);

        if (lineIndent <= taskNow.indent) {
          otherManualLines.push(line);
          continue;
        }

        // Any nested task (e.g. `- DOING 子任务`) + all of its deeper descendants stay 100% intact verbatim!
        const maybeSubtask = parseV2ListLine(line);
        if (maybeSubtask?.status !== undefined || (directChildIndent !== undefined && lineIndent > directChildIndent)) {
          otherManualLines.push(line);
          while (idx + 1 < existingChildren.length) {
            const nextLine = existingChildren[idx + 1]!;
            const nextIndent = indentationWidth(/^([ \t]*)/.exec(nextLine)![1]!);
            if (nextLine.trim() !== "" && nextIndent <= lineIndent) break;
            otherManualLines.push(nextLine);
            idx += 1;
          }
          continue;
        }

        if (FOLD_MARKER_RE.test(line) || MULTI_SUMMARY_MARKER_RE.test(line)) {
          continue; // Regenerated deterministically below
        }
        if (parseTimingChild(line, idx)) {
          timingLines.push(line);
          continue;
        }
        const parsedLink = parseSessionLinkChild(line, idx);
        if (parsedLink) {
          sessionLinkLines.push(line);
          continue;
        }
        const parsedConclusion = parseConclusionChild(line, idx);
        if (parsedConclusion) {
          if (parsedConclusion.provider && parsedConclusion.provider !== session.provider) {
            otherConclusionLines.push(line);
            continue;
          }
          if (parsedConclusion.pinned) {
            pinnedConclusionSummaries.add(normalizeMatchText(parsedConclusion.summary));
            otherConclusionLines.push(line);
            continue;
          }
          if (parsedConclusion.provider === session.provider) {
            continue;
          }
          const normalizedSummary = normalizeMatchText(parsedConclusion.summary);
          const matchesOwnRound = uniqueRounds.some(
            (round) =>
              normalizeMatchText(boundedConclusionSummary(round)) === normalizedSummary
              || normalizeMatchText(round.conclusion) === normalizedSummary
              || normalizeMatchText(round.taskSummary) === normalizedSummary,
          );
          if (matchesOwnRound) continue;
          otherManualLines.push(line);
          continue;
        }
        const parsedQuestion = parseQuestionChild(line, idx);
        if (parsedQuestion) {
          if (parsedQuestion.questionId === questionBlockId(session)) continue;
          otherManualLines.push(line);
          continue;
        }
        const parsedRound = parseStructuredRoundChild(line, idx);
        if (parsedRound) {
          const isUnbadgedSiblingRound =
            parsedRound.provider === undefined
            && existingSiblingProviders.length > 0
            && (!existingDirectLinkProviders.has(session.provider) || hasExistingBadgedSelfRound);
          const inferredOwner = isUnbadgedSiblingRound
            ? (existingSiblingProviders.length === 1 ? existingSiblingProviders[0]! : undefined)
            : parsedRound.provider;
          const roundProviderKey = inferredOwner ?? (isUnbadgedSiblingRound ? "sibling" : session.provider);
          const roundKey = `${roundProviderKey}::${parsedRound.roundNumber}`;
          if (parsedRound.pinned) {
            pinnedRounds.set(roundKey, Object.freeze({ roundNumber: parsedRound.roundNumber, line }));
          } else if (
            (parsedRound.provider && parsedRound.provider !== session.provider)
            || isUnbadgedSiblingRound
          ) {
            // Preserve rounds logged by a sibling provider sharing this task (deduped by provider+round)
            const preservedLine = isUnbadgedSiblingRound && inferredOwner
              ? backfillRoundProviderBadge(line, inferredOwner)
              : line;
            otherProviderRounds.set(
              roundKey,
              Object.freeze({ roundNumber: parsedRound.roundNumber, line: preservedLine }),
            );
          }
          continue;
        }

        // Preserve manual bullet AND any deeper child bullets attached to it
        otherManualLines.push(line);
        while (idx + 1 < existingChildren.length) {
          const nextLine = existingChildren[idx + 1]!;
          const nextIndent = indentationWidth(/^([ \t]*)/.exec(nextLine)![1]!);
          if (nextLine.trim() !== "" && nextIndent <= lineIndent) break;
          otherManualLines.push(nextLine);
          idx += 1;
        }
      }

      const alreadyHasSessionLink = sessionLinkLines.some(
        (l) => l.includes(`/${session.sessionId}`) || l.includes(`session=${session.sessionId}`),
      );
      if (!alreadyHasSessionLink) {
        sessionLinkLines.push(`${childIndent}${sessionLinkLine}`);
      }

      // Determine whether multiple distinct providers share this task
      const linkedProviders = new Set<AgentProviderId>([session.provider]);
      for (const linkLine of sessionLinkLines) {
        const parsed = parseSessionLinkChild(linkLine, 0);
        if (parsed?.provider) linkedProviders.add(parsed.provider);
      }
      if (multiGroup) {
        for (const s of multiGroup) linkedProviders.add(s.provider);
      }
      const badgeMultiProvider = linkedProviders.size >= 2;

      const newRoundEntries = uniqueRounds.map((round) => ({
        roundNumber: round.roundNumber,
        line: formatRoundLine(
          round,
          providerLabel,
          linksByRound.get(round.roundNumber),
          verbosity,
          badgeMultiProvider,
        ),
      }));

      // Build ordered rounds: keep ALL pinned rounds 📌 (keyed by provider::round) + sibling providers' rounds + latest `limit` unpinned rounds
      const unpinnedNew = newRoundEntries.filter(
        (e) => !pinnedRounds.has(`${session.provider}::${e.roundNumber}`),
      );
      const keptUnpinned =
        unpinnedNew.length > limit ? unpinnedNew.slice(unpinnedNew.length - limit) : unpinnedNew;
      const foldedCount = Math.max(0, unpinnedNew.length - keptUnpinned.length);

      const mergedRounds: Array<{ readonly roundNumber: number; readonly line: string }> = [
        ...pinnedRounds.values(),
        ...[...otherProviderRounds.entries()]
          .filter(([key]) => !pinnedRounds.has(key))
          .map(([, entry]) => entry),
        ...keptUnpinned.map((entry) => ({
          roundNumber: entry.roundNumber,
          line: `${childIndent}${entry.line}`,
        })),
      ].sort((a, b) => a.roundNumber - b.roundNumber);

      const conclusionEntries = useConclusionLines
        ? uniqueRounds
            .filter(
              (round) =>
                !pinnedConclusionSummaries.has(normalizeMatchText(round.conclusion))
                && !pinnedRounds.has(`${session.provider}::${round.roundNumber}`),
            )
            .map(
              (round) =>
                `${childIndent}${formatConclusionRoundLine(
                  round,
                  providerLabel,
                  linksByRound.get(round.roundNumber),
                  badgeMultiProvider,
                )}`,
            )
        : [];
      const preservedStructuredLines = useConclusionLines
        ? [
            ...pinnedRounds.values(),
            ...[...otherProviderRounds.entries()]
              .filter(([key]) => !pinnedRounds.has(key))
              .map(([, entry]) => entry),
          ]
            .sort((a, b) => a.roundNumber - b.roundNumber)
            .map((entry) => entry.line)
        : mergedRounds.map((r) => r.line);

      const rebuiltChildren: string[] = [
        ...timingLines,
        ...sessionLinkLines,
        ...(questionLine ? [`${childIndent}${questionLine}`] : []),
        ...(multiGroup ? [`${childIndent}${formatMultiSessionSummaryLine(multiGroup)}`] : []),
        ...(foldedCount > 0 ? [`${childIndent}- … 已折叠 ${foldedCount} 轮历史记录`] : []),
        ...preservedStructuredLines,
        ...conclusionEntries,
        ...otherConclusionLines,
        ...otherManualLines,
      ];

      lines.splice(childSliceStart, childSliceEnd - childSliceStart, ...rebuiltChildren);
      const nextMarkdown = lines.join(eol);
      const changed = nextMarkdown !== current;

      return Object.freeze({
        ok: true,
        changed,
        markdown: nextMarkdown,
        meta: Object.freeze({
          action: changed ? ("updated" as const) : ("unchanged" as const),
          blockId,
        }),
      });
    },
  );

  if (!outcome.ok) {
    return Object.freeze({
      ok: false,
      code: outcome.code,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
    });
  }

  return Object.freeze({
    ok: true,
    action: outcome.meta?.action ?? (outcome.changed ? "updated" : "unchanged"),
    blockId: outcome.meta?.blockId ?? stableShortBlockId(session),
    offloadedPaths,
  });
}
