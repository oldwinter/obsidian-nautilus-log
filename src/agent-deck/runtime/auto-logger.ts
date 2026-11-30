import {
  indentationWidth,
  parseSessionLinkChild,
  parseStructuredRoundChild,
  parseTimingChild,
  parseV2ListLine,
} from "../../core/grammar-v2";
import { combineTaskSessionMetrics, formatMetricTokens } from "../../core/metrics";
import { formatDurationCompact, formatTimingChildLine } from "../../core/pomo-rail";
import { formatClockHHMM, rewriteLineStatus } from "../../core/task-state";
import type {
  AgentProviderId,
  JournalTaskNode,
  SessionStatus,
  TimingWriteStyle,
  V2TaskStatus,
} from "../../core/v2-types";
import type { BlockWriteQueue, JournalTextPort } from "../../workspace/block-write-queue";
import { parseJournalDocument } from "../../workspace/journal-parser";
import { insertOrUpdateTimingInMarkdown } from "../../workspace/journal-writer";
import type { CollectedRound, CollectedSession } from "../collectors/collector-types";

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

function detectLineEnding(markdown: string): "\r\n" | "\n" {
  return markdown.includes("\r\n") ? "\r\n" : "\n";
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
  if (status === "completed") return "TOREVIEW";
  if (status === "error") return "PAUSED";
  return "DOING";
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
  const normProject = session.projectName ? normalizeMatchText(session.projectName) : "";
  if (normTitle && normProject) {
    return allTasks.find(
      (t) =>
        normalizeMatchText(t.title) === normTitle
        && t.projectLinks.some((p) => normalizeMatchText(p).includes(normProject)),
    );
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
  const taskPart = round.taskSummary || "执行步骤";
  const maxConc = verbosity === "concise" ? 48 : verbosity === "standard" ? 96 : 220;
  const rawConclusion = round.conclusion || "已完成";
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

  for (const round of session.rounds) {
    const reply = round.assistantReply;
    if (!reply || reply.length <= maxInlineReplyChars) continue;
    const slug = `${sanitizeSlug(session.title)}-${sanitizeSlug(session.sessionId).slice(-8)}-r${round.roundNumber}`;
    const notePath = `${longReplyFolder.replace(/\/+$/, "")}/${slug}.md`;
    const noteContent = [
      "---",
      `session_id: ${session.sessionId}`,
      `provider: ${session.provider}`,
      `round: ${round.roundNumber}`,
      "---",
      `# ${session.title} (Round ${round.roundNumber})`,
      "",
      `> 任务：${round.taskSummary}`,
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
  const timingChild = formatTimingChildLine(startMinutes, endMinutes, durationMinutes);
  const providerLabel = providerDisplayLabel(session.provider);
  const sessionLinkLine = `- 🔗 [${providerLabel}: ${session.title}](agent-deck://session/${session.provider}/${session.sessionId})`;

  const multiGroup =
    boundSessionsGroup && boundSessionsGroup.length >= 2 ? boundSessionsGroup : undefined;
  const multiProvider =
    multiGroup !== undefined
    && new Set(multiGroup.map((s) => s.provider)).size >= 2;

  const limit = visibleRoundLimit(verbosity);

  const outcome = await queue.mutate<Readonly<{ action: "inserted" | "updated" | "unchanged"; blockId: string }>>(
    port,
    dailyPath,
    (current) => {
      const eol = detectLineEnding(current);
      const doc = parseJournalDocument(dailyPath, current);
      const matched = findMatchingTask(doc.tasks, session);

      if (!matched) {
        const blockId = session.boundBlockId ?? stableShortBlockId(session);
        const startClock = formatClockHHMM(startMinutes);
        const status = statusFromSession(session.status);
        const projectSuffix = session.projectName ? ` [[${session.projectName}]]` : "";
        const headerLine =
          timingWriteStyle === "inline-prefix"
            ? `- ${status} ${formatClockHHMM(startMinutes)}-${formatClockHHMM(endMinutes)} @${session.provider} ${session.title}${projectSuffix} ^${blockId}`
            : `- ${status} ${startClock} · @${session.provider} ${session.title}${projectSuffix} ^${blockId}`;

        const newRoundEntries = session.rounds.map((round) => ({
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
        if (multiGroup) blockLines.push(`  ${formatMultiSessionSummaryLine(multiGroup)}`);
        if (foldedCount > 0) blockLines.push(`  - … 已折叠 ${foldedCount} 轮历史记录`);
        for (const entry of visibleRounds) blockLines.push(`  ${entry.line}`);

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
      const pinnedRounds = new Map<number, string>();
      const otherProviderRounds: Array<{ readonly roundNumber: number; readonly line: string }> = [];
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
        const parsedRound = parseStructuredRoundChild(line, idx);
        if (parsedRound) {
          if (parsedRound.pinned) {
            pinnedRounds.set(parsedRound.roundNumber, line);
          } else if (parsedRound.provider && parsedRound.provider !== session.provider) {
            // Preserve rounds logged by a sibling provider sharing this task
            otherProviderRounds.push({ roundNumber: parsedRound.roundNumber, line });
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

      const newRoundEntries = session.rounds.map((round) => ({
        roundNumber: round.roundNumber,
        line: formatRoundLine(
          round,
          providerLabel,
          linksByRound.get(round.roundNumber),
          verbosity,
          badgeMultiProvider,
        ),
      }));

      // Build ordered rounds: keep ALL pinned rounds 📌 + sibling providers' rounds + latest `limit` unpinned rounds
      const unpinnedNew = newRoundEntries.filter((e) => !pinnedRounds.has(e.roundNumber));
      const keptUnpinned =
        unpinnedNew.length > limit ? unpinnedNew.slice(unpinnedNew.length - limit) : unpinnedNew;
      const foldedCount = Math.max(0, unpinnedNew.length - keptUnpinned.length);

      const mergedRounds: Array<{ readonly roundNumber: number; readonly line: string }> = [
        ...[...pinnedRounds.entries()].map(([roundNumber, line]) => ({ roundNumber, line })),
        ...otherProviderRounds,
        ...keptUnpinned.map((entry) => ({
          roundNumber: entry.roundNumber,
          line: `${childIndent}${entry.line}`,
        })),
      ].sort((a, b) => a.roundNumber - b.roundNumber);

      const rebuiltChildren: string[] = [
        ...timingLines,
        ...sessionLinkLines,
        ...(multiGroup ? [`${childIndent}${formatMultiSessionSummaryLine(multiGroup)}`] : []),
        ...(foldedCount > 0 ? [`${childIndent}- … 已折叠 ${foldedCount} 轮历史记录`] : []),
        ...mergedRounds.map((r) => r.line),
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
