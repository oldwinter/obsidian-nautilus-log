import { extractQuickOptions, indentationWidth, parseAnswerChild, parseQuestionChild, parseV2ListLine } from "../../core/grammar-v2";
import { rewriteLineStatus } from "../../core/task-state";
import { detectLineEnding } from "../../core/text-lines";
import type {
  AgentProviderId,
  CustomAcpProviderEntry,
  JournalDocument,
  JournalTaskNode,
} from "../../core/v2-types";
import type { DeduplicatedSession } from "../../core/dedup";
import { resolveTaskSessions } from "../../core/metrics";
import {
  locateAnchoredLine,
  type BlockAnchor,
  type BlockWriteOutcome,
  type BlockWriteQueue,
  type JournalTextPort,
} from "../../workspace/block-write-queue";
import type { LocalHostPort } from "../host/host-port";
import { buildSshInvocation } from "../host/ssh-command";
import type { DispatchInvocationSpec, GuardrailCheckPort } from "./acp-dispatcher";
import { neutralizeLeadingDashOption } from "./cli-argv";

export interface PendingReplyItem {
  readonly id: string;
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly title: string;
  readonly question: string;
  readonly quickOptions: readonly string[];
  readonly sourcePath?: string;
  readonly lineNumber?: number;
  readonly blockId?: string;
  readonly questionLineNumber?: number;
  readonly questionId?: string;
  readonly cwd?: string;
}

export type ReplyActionMode = "record-only" | "send-and-resume";

export interface ReplyRouterDependencies {
  readonly host: LocalHostPort;
  readonly queue: BlockWriteQueue;
  readonly textPort: JournalTextPort;
  readonly guardrails?: GuardrailCheckPort;
  readonly customAcpByProvider?: (provider: AgentProviderId) => CustomAcpProviderEntry | undefined;
  readonly getTimeoutMs?: () => number;
}

export interface ReplyRouteOutcome {
  readonly ok: boolean;
  readonly mode: ReplyActionMode;
  readonly wroteJournal: boolean;
  readonly resumedAgent: boolean;
  readonly error?: string;
}

const KNOWN_FORMAT_TOKENS = [
  "PDF",
  "HTML",
  "JSON",
  "CSV",
  "Markdown",
  "YAML",
  "SQL",
  "PNG",
  "SVG",
  "DOCX",
  "XLSX",
] as const;

/**
 * Extracts clickable quick-choice option pills from an agent question,
 * combining Grammar v2 `extractQuickOptions` with multi-format token detection
 * (e.g. `PDF / HTML / JSON`).
 */
export function extractReplyQuickOptions(question: string): readonly string[] {
  const fromGrammar = extractQuickOptions(question);
  if (fromGrammar.length >= 2) return fromGrammar;

  // Detect Chinese/English enumeration of options like `PDF、HTML 或 JSON` / `PDF, HTML, or CSV`
  const enumMatch =
    /([A-Za-z0-9\u4e00-\u9fff._+-]{2,20})(?:\s*[、,/]\s*([A-Za-z0-9\u4e00-\u9fff._+-]{2,20}))+(?:\s*(?:还是|或者|或|or)\s*([A-Za-z0-9\u4e00-\u9fff._+-]{2,20}))?/i.exec(
      question,
    );
  if (enumMatch) {
    const tokens = enumMatch[0]
      .split(/\s*(?:[、,/]|还是|或者|或|\bor\b)\s*/i)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 24);
    const deduped = [...new Set(tokens)];
    if (deduped.length >= 2 && deduped.length <= 5) {
      return Object.freeze(deduped);
    }
  }

  // Fallback: detect 2+ known format keywords appearing anywhere in the question
  const formatHits: string[] = [];
  for (const token of KNOWN_FORMAT_TOKENS) {
    if (new RegExp(`\\b${token}\\b`, "i").test(question)) {
      formatHits.push(token);
    }
  }
  if (formatHits.length >= 2) {
    return Object.freeze(formatHits);
  }

  return Object.freeze([]);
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

/**
 * Aggregates waiting-reply items across live Agent Deck sessions (`waiting-reply`)
 * and unanswered `❓` blocks in the active Daily Note (`NEEDOK?`).
 */
export function collectPendingReplies(
  sessions: readonly DeduplicatedSession[],
  journalDoc?: JournalDocument,
): readonly PendingReplyItem[] {
  const items: PendingReplyItem[] = [];
  const seenSessions = new Set<string>();
  const taskBySession = new Map<string, JournalTaskNode>();
  const taskByBlock = new Map<string, JournalTaskNode>();

  if (journalDoc) {
    walkTasks(journalDoc.tasks, (task) => {
      if (task.blockId) taskByBlock.set(task.blockId, task);
      for (const link of task.sessionLinks) {
        if (link.sessionId) taskBySession.set(link.sessionId, task);
      }
    });
  }

  for (const session of sessions) {
    if (session.status !== "waiting-reply") continue;
    seenSessions.add(session.sessionId);
    const boundTask =
      taskBySession.get(session.sessionId)
      ?? (session.boundBlockId ? taskByBlock.get(session.boundBlockId) : undefined);
    const unansweredBoundQuestion = boundTask?.questions.find((q, qi) => {
      const nextQLine = boundTask.questions[qi + 1]?.lineNumber ?? Number.POSITIVE_INFINITY;
      return !boundTask.answers.some((ans) => ans.lineNumber > q.lineNumber && ans.lineNumber < nextQLine);
    });
    const lastQuestion =
      unansweredBoundQuestion ?? boundTask?.questions[boundTask.questions.length - 1];
    const lastRound = session.rounds[session.rounds.length - 1];
    const questionText =
      lastQuestion?.question
      ?? lastRound?.assistantReply?.trim()
      ?? lastRound?.conclusion
      ?? session.title;
    const quickOptions = extractReplyQuickOptions(questionText);

    items.push(
      Object.freeze({
        id: `reply-sess-${session.sessionId}`,
        sessionId: session.sessionId,
        provider: session.provider,
        title: boundTask?.title ?? session.title,
        question: questionText,
        quickOptions,
        ...(boundTask?.path
          ? { sourcePath: boundTask.path }
          : session.boundNotePath
            ? { sourcePath: session.boundNotePath }
            : {}),
        ...(boundTask ? { lineNumber: boundTask.lineNumber } : {}),
        ...(boundTask?.blockId
          ? { blockId: boundTask.blockId }
          : session.boundBlockId
            ? { blockId: session.boundBlockId }
            : {}),
        ...(lastQuestion ? { questionLineNumber: lastQuestion.lineNumber } : {}),
        ...(lastQuestion?.questionId ? { questionId: lastQuestion.questionId } : {}),
        ...(session.workspacePath ? { cwd: session.workspacePath } : {}),
      }),
    );
  }

  if (journalDoc) {
    walkTasks(journalDoc.tasks, (task) => {
      if (task.status !== "NEEDOK?" && task.questions.length === 0) return;
      const resolved = resolveTaskSessions(task, sessions);
      if (resolved.matchedSessions.some((s) => seenSessions.has(s.sessionId))) return;

      const unansweredQuestions = task.questions.filter((q, qi) => {
        const nextQLine = task.questions[qi + 1]?.lineNumber ?? Number.POSITIVE_INFINITY;
        return !task.answers.some((ans) => ans.lineNumber > q.lineNumber && ans.lineNumber < nextQLine);
      });
      if (unansweredQuestions.length === 0) return;

      const provider =
        resolved.primarySession?.provider
        ?? task.mention?.provider
        ?? task.sessionLinks[0]?.provider
        ?? "claude";
      const sessionId =
        resolved.primarySession?.sessionId
        ?? task.sessionLinks[0]?.sessionId
        ?? task.blockId
        ?? task.id;
      for (const question of unansweredQuestions) {
        items.push(
          Object.freeze({
            id: `reply-note-${task.path}-${question.lineNumber}`,
            sessionId,
            provider,
            title: task.title,
            question: question.question,
            quickOptions: extractReplyQuickOptions(question.question),
            sourcePath: task.path,
            lineNumber: task.lineNumber,
            ...(task.blockId ? { blockId: task.blockId } : {}),
            questionLineNumber: question.lineNumber,
            ...(question.questionId ? { questionId: question.questionId } : {}),
          }),
        );
      }
    });
  }

  return Object.freeze(items);
}

/**
 * Pure Markdown transform: appends `- ✍️ 答: <answerText>` beneath the anchored task or `❓`
 * line (idempotent if identical answer is already recorded) and transitions `NEEDOK? -> DOING`.
 */
export function writeAnswerInMarkdown(
  markdown: string,
  anchor: BlockAnchor,
  answerText: string,
  questionLineNumber?: number,
): Readonly<
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly markdown: string;
      readonly meta: Readonly<{ readonly answerLineNumber: number; readonly taskLineNumber: number }>;
    }
  | {
      readonly ok: false;
      readonly code: "anchor-missing" | "duplicate-block-id" | "line-out-of-range" | "source-changed" | "invalid-target";
    }
> {
  const trimmedAnswer = answerText.trim();
  if (!trimmedAnswer) {
    return Object.freeze({ ok: false, code: "invalid-target" });
  }
  const located = locateAnchoredLine(markdown, anchor);
  if (!located.ok) return located;

  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  const taskLineIndex = located.lineNumber;
  const taskLine = lines[taskLineIndex]!;
  const parsedTask = parseV2ListLine(taskLine);
  const taskIndent = indentationWidth(/^([ \t]*)/.exec(taskLine)![1]!);

  // Collect the task subtree bounds and all direct/nested question lines within it
  let subtreeEnd = taskLineIndex + 1;
  const questionLines: Array<{ readonly lineNumber: number; readonly ws: string }> = [];
  for (let i = taskLineIndex + 1; i < lines.length; i += 1) {
    const candidate = lines[i]!;
    if (candidate.trim() === "") {
      // Peek ahead for loose-list continuation still indented under the task
      let nextNonEmpty = i + 1;
      while (nextNonEmpty < lines.length && lines[nextNonEmpty]!.trim() === "") nextNonEmpty += 1;
      if (nextNonEmpty >= lines.length) break;
      const peekIndent = indentationWidth(/^([ \t]*)/.exec(lines[nextNonEmpty]!)![1]!);
      if (peekIndent <= taskIndent) break;
      subtreeEnd = i + 1;
      continue;
    }
    const candidateWs = /^([ \t]*)/.exec(candidate)![1]!;
    const candidateIndent = indentationWidth(candidateWs);
    if (candidateIndent <= taskIndent) break;
    subtreeEnd = i + 1;
    if (parseQuestionChild(candidate, i)) {
      questionLines.push({ lineNumber: i, ws: candidateWs });
    }
  }

  let targetQuestionIdx = -1;
  if (questionLineNumber !== undefined) {
    targetQuestionIdx = questionLines.findIndex((q) => q.lineNumber === questionLineNumber);
    if (targetQuestionIdx < 0 && located.relocated && anchor.lineNumber !== undefined) {
      const shiftedQ = questionLineNumber + (located.lineNumber - anchor.lineNumber);
      targetQuestionIdx = questionLines.findIndex((q) => q.lineNumber === shiftedQ);
    }
  }
  if (targetQuestionIdx < 0 && questionLines.length > 0 && questionLineNumber === undefined) {
    targetQuestionIdx = questionLines.length - 1;
  }

  let insertAfter = subtreeEnd - 1;
  let answerIndent = `${/^([ \t]*)/.exec(taskLine)![1]!}  `;
  let checkWindowStart = taskLineIndex + 1;
  let checkWindowEnd = subtreeEnd;

  if (targetQuestionIdx >= 0) {
    const targetQ = questionLines[targetQuestionIdx]!;
    const nextQ = questionLines[targetQuestionIdx + 1];
    insertAfter = targetQ.lineNumber;
    answerIndent = `${targetQ.ws}  `;
    checkWindowStart = targetQ.lineNumber + 1;
    checkWindowEnd = nextQ ? nextQ.lineNumber : subtreeEnd;
  }

  for (let i = checkWindowStart; i < checkWindowEnd; i += 1) {
    const candidate = lines[i]!;
    const existingAnswer = parseAnswerChild(candidate, i);
    if (existingAnswer) {
      if (existingAnswer.answer === trimmedAnswer) {
        let changed = false;
        if (parsedTask?.status === "NEEDOK?") {
          lines[taskLineIndex] = rewriteLineStatus(taskLine, "DOING");
          changed = true;
        }
        return Object.freeze({
          ok: true,
          changed,
          markdown: changed ? lines.join(eol) : markdown,
          meta: Object.freeze({ answerLineNumber: i, taskLineNumber: taskLineIndex }),
        });
      }
      insertAfter = i;
    }
  }

  let changed = false;
  if (parsedTask?.status === "NEEDOK?") {
    lines[taskLineIndex] = rewriteLineStatus(taskLine, "DOING");
    changed = true;
  }

  const formattedAnswer = `${answerIndent}- ✍️ 答: ${trimmedAnswer}`;
  lines.splice(insertAfter + 1, 0, formattedAnswer);
  changed = true;

  return Object.freeze({
    ok: true,
    changed,
    markdown: lines.join(eol),
    meta: Object.freeze({ answerLineNumber: insertAfter + 1, taskLineNumber: taskLineIndex }),
  });
}

export async function writeAnswerToJournal(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  anchor: BlockAnchor,
  answerText: string,
  questionLineNumber?: number,
): Promise<BlockWriteOutcome<Readonly<{ readonly answerLineNumber: number; readonly taskLineNumber: number }>>> {
  return queue.mutate(port, path, (current) =>
    writeAnswerInMarkdown(current, anchor, answerText, questionLineNumber),
  );
}

/**
 * Pure safe (`shell: false`) argv builder for resuming an Agent session with the user's answer.
 */
export function buildAgentResumeInvocation(
  provider: AgentProviderId,
  sessionId: string,
  answerText: string,
  cwd?: string,
  customAcp?: CustomAcpProviderEntry,
  commandOverride?: string,
): DispatchInvocationSpec {
  const safeSessionId = sessionId.trim();
  if (!safeSessionId || safeSessionId.startsWith("-") || /[\r\n\0]/.test(safeSessionId)) {
    throw new Error(`Unsafe or empty resume session ID: ${JSON.stringify(sessionId)}`);
  }
  const positionalAnswer = neutralizeLeadingDashOption(answerText);
  if (provider.startsWith("acp:") && customAcp?.command) {
    const args = [...(customAcp.args ?? []), "--resume", safeSessionId, "--prompt", positionalAnswer];
    if (customAcp.sshHost) {
      const sshInv = buildSshInvocation(customAcp.sshHost, customAcp.command, args);
      return Object.freeze({
        command: sshInv.command,
        args: sshInv.args,
        ...(cwd ? { cwd } : {}),
      });
    }
    return Object.freeze({
      command: customAcp.command,
      args: Object.freeze(args),
      ...(cwd ? { cwd } : {}),
    });
  }

  if (provider === "claude") {
    return Object.freeze({
      command: commandOverride ?? "claude",
      args: Object.freeze(["--resume", sessionId, "-p", positionalAnswer]),
      ...(cwd ? { cwd } : {}),
    });
  }
  if (provider === "codex") {
    return Object.freeze({
      command: commandOverride ?? "codex",
      args: Object.freeze(["exec", "resume", sessionId, positionalAnswer]),
      ...(cwd ? { cwd } : {}),
    });
  }
  if (provider === "antigravity") {
    return Object.freeze({
      command: commandOverride ?? "agy",
      args: Object.freeze(["--resume", sessionId, "-p", positionalAnswer]),
      ...(cwd ? { cwd } : {}),
    });
  }
  if (provider === "gemini-cli") {
    return Object.freeze({
      command: commandOverride ?? "gemini",
      args: Object.freeze(["--resume", sessionId, "-p", positionalAnswer]),
      ...(cwd ? { cwd } : {}),
    });
  }
  if (provider === "opencode") {
    return Object.freeze({
      command: commandOverride ?? "opencode",
      args: Object.freeze(["run", "--session", sessionId, positionalAnswer]),
      ...(cwd ? { cwd } : {}),
    });
  }
  if (provider === "qoder") {
    return Object.freeze({
      command: commandOverride ?? "qoder",
      args: Object.freeze(["--resume", sessionId, "-p", positionalAnswer]),
      ...(cwd ? { cwd } : {}),
    });
  }
  if (provider === "workbuddy") {
    return Object.freeze({
      command: commandOverride ?? "workbuddy",
      args: Object.freeze(["--resume", sessionId, "-p", positionalAnswer]),
      ...(cwd ? { cwd } : {}),
    });
  }
  if (provider === "deepseek-harness") {
    return Object.freeze({
      command: commandOverride ?? "dsh",
      args: Object.freeze(["run", "--resume", sessionId, "--prompt", positionalAnswer]),
      ...(cwd ? { cwd } : {}),
    });
  }
  const cmd = commandOverride ?? (provider.startsWith("acp:") ? provider.slice(4) : provider);
  return Object.freeze({
    command: cmd,
    args: Object.freeze(["--resume", sessionId, positionalAnswer]),
    ...(cwd ? { cwd } : {}),
  });
}

const RESUME_PROMPT_SENTINEL = "__SPIRAL_DAY_RESUME_PROMPT__";
const RESUME_PROMPT_FLAGS = new Set(["-p", "--prompt"]);

/**
 * Terminal-facing resume invocation without the answer prompt, for the
 * `terminal-resume` session-link click action. Derived from the same provider mapping so the
 * two builders can never drift; only the prompt argument (and its flag) is removed.
 */
export function buildAgentResumeOnlyInvocation(
  provider: AgentProviderId,
  sessionId: string,
  cwd?: string,
  customAcp?: CustomAcpProviderEntry,
  commandOverride?: string,
): DispatchInvocationSpec {
  if (provider.startsWith("acp:") && customAcp?.command) {
    const args = [...(customAcp.args ?? []), "--resume", sessionId];
    if (customAcp.sshHost) {
      const sshInv = buildSshInvocation(customAcp.sshHost, customAcp.command, args);
      return Object.freeze({
        command: sshInv.command,
        args: sshInv.args,
        ...(cwd ? { cwd } : {}),
      });
    }
    return Object.freeze({
      command: customAcp.command,
      args: Object.freeze(args),
      ...(cwd ? { cwd } : {}),
    });
  }
  const withPrompt = buildAgentResumeInvocation(
    provider,
    sessionId,
    RESUME_PROMPT_SENTINEL,
    cwd,
    customAcp,
    commandOverride,
  );
  const args = [...withPrompt.args];
  const promptIndex = args.lastIndexOf(RESUME_PROMPT_SENTINEL);
  if (promptIndex >= 0) {
    args.splice(promptIndex, 1);
    const maybeFlag = args[promptIndex - 1];
    if (maybeFlag !== undefined && RESUME_PROMPT_FLAGS.has(maybeFlag)) {
      args.splice(promptIndex - 1, 1);
    }
  }
  return Object.freeze({
    command: withPrompt.command,
    args: Object.freeze(args),
    ...(withPrompt.cwd ? { cwd: withPrompt.cwd } : {}),
  });
}

/**
 * Routes a human reply either to Daily Note only (`先记下回答`) or to Daily Note + live Agent
 * CLI resume (`发回并续跑`), always serializing Markdown mutations via `BlockWriteQueue`.
 */
export async function sendReplyAndResume(
  deps: ReplyRouterDependencies,
  item: PendingReplyItem,
  answerText: string,
  mode: ReplyActionMode,
): Promise<ReplyRouteOutcome> {
  const trimmed = answerText.trim();
  if (!trimmed) {
    return Object.freeze({
      ok: false,
      mode,
      wroteJournal: false,
      resumedAgent: false,
      error: "Reply text cannot be empty.",
    });
  }

  let wroteJournal = false;
  if (item.sourcePath && (item.blockId !== undefined || item.lineNumber !== undefined)) {
    const anchor: BlockAnchor = Object.freeze({
      ...(item.blockId !== undefined ? { blockId: item.blockId } : {}),
      ...(item.lineNumber !== undefined ? { lineNumber: item.lineNumber } : {}),
    });
    const writeOutcome = await writeAnswerToJournal(
      deps.queue,
      deps.textPort,
      item.sourcePath,
      anchor,
      trimmed,
      item.questionLineNumber,
    );
    if (!writeOutcome.ok) {
      return Object.freeze({
        ok: false,
        mode,
        wroteJournal: false,
        resumedAgent: false,
        error: `Journal write conflict: ${writeOutcome.code}`,
      });
    }
    wroteJournal = writeOutcome.changed;
  }

  if (mode === "record-only") {
    return Object.freeze({
      ok: true,
      mode,
      wroteJournal,
      resumedAgent: false,
    });
  }

  if (!deps.host.isDesktop) {
    return Object.freeze({
      ok: false,
      mode,
      wroteJournal,
      resumedAgent: false,
      error: "Sending reply back to local Agent CLI requires Obsidian Desktop.",
    });
  }

  let inv: DispatchInvocationSpec;
  try {
    inv = buildAgentResumeInvocation(
      item.provider,
      item.sessionId,
      trimmed,
      item.cwd,
      deps.customAcpByProvider?.(item.provider),
    );
  } catch (error) {
    return Object.freeze({
      ok: false,
      mode,
      wroteJournal,
      resumedAgent: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (deps.guardrails) {
    const check = await deps.guardrails.evaluateDispatch({
      provider: item.provider,
      command: inv.command,
      args: inv.args,
      ...(inv.cwd ? { cwd: inv.cwd } : {}),
      permissionMode: "manual",
      prompt: trimmed,
    });
    if (!check.allowed) {
      return Object.freeze({
        ok: false,
        mode,
        wroteJournal,
        resumedAgent: false,
        error: check.reason ?? "Blocked by security allowlist guardrail.",
      });
    }
  }

  const timeoutMs = Math.max(5_000, deps.getTimeoutMs?.() ?? 60_000);
  const spawn = await deps.host.spawnLocal(inv.command, inv.args, {
    ...(inv.cwd ? { cwd: inv.cwd } : {}),
    timeoutMs,
  });

  if (!spawn.ok) {
    return Object.freeze({
      ok: false,
      mode,
      wroteJournal,
      resumedAgent: false,
      error: spawn.stderr || spawn.errorCode || `Resume exited with code ${String(spawn.exitCode)}`,
    });
  }

  return Object.freeze({
    ok: true,
    mode,
    wroteJournal,
    resumedAgent: true,
  });
}
