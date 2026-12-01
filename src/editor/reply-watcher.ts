import type { AgentProviderId, JournalTaskNode } from "../core/v2-types";
import { parseJournalDocument } from "../workspace/journal-parser";

export interface DetectedManualReply {
  /** Stable per-question deduplication key (`path::blockOrLine::question`). */
  readonly key: string;
  readonly path: string;
  readonly parentTaskLineNumber: number;
  readonly parentTaskTitle: string;
  readonly parentBlockId?: string;
  readonly sessionId?: string;
  readonly provider: AgentProviderId;
  readonly questionLineNumber: number;
  readonly question: string;
  readonly answerLineNumber: number;
  readonly answer: string;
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

export function buildManualReplyQuestionKey(
  path: string,
  taskAnchor: string | number,
  question: string,
): string {
  return `${path}::${taskAnchor}::${question.trim()}`;
}

export interface HandledQuestionTarget {
  readonly sourcePath?: string;
  readonly blockId?: string;
  readonly lineNumber?: number;
  readonly question: string;
}

/**
 * Pure scanner detecting `❓` questions paired with subsequent manual `✍️ 答:` / `✍️ Answer:` lines.
 * Keys each reply by `(path, taskAnchor, question)` so incremental typing never produces duplicate keys.
 */
export function detectManualRepliesInMarkdown(
  path: string,
  markdown: string,
): readonly DetectedManualReply[] {
  const doc = parseJournalDocument(path, markdown);
  const detected: DetectedManualReply[] = [];

  walkTasks(doc.tasks, (task) => {
    if (task.questions.length === 0 || task.answers.length === 0) return;
    const provider = task.mention?.provider ?? task.sessionLinks[0]?.provider ?? "claude";
    const sessionId = task.sessionLinks[0]?.sessionId;

    for (let qi = 0; qi < task.questions.length; qi += 1) {
      const q = task.questions[qi]!;
      const nextQLine = task.questions[qi + 1]?.lineNumber ?? Number.POSITIVE_INFINITY;
      const matchingAnswers = task.answers.filter(
        (ans) => ans.lineNumber > q.lineNumber && ans.lineNumber < nextQLine,
      );
      if (matchingAnswers.length === 0) continue;
      // Pick the latest non-empty answer under this question slot
      const latestAnswer = [...matchingAnswers]
        .reverse()
        .find((ans) => ans.answer.trim().length > 0);
      if (!latestAnswer) continue;

      const cleanAnswer = latestAnswer.answer.trim();
      const key = buildManualReplyQuestionKey(path, task.blockId ?? task.lineNumber, q.question);
      detected.push(
        Object.freeze({
          key,
          path,
          parentTaskLineNumber: task.lineNumber,
          parentTaskTitle: task.title,
          ...(task.blockId ? { parentBlockId: task.blockId } : {}),
          ...(sessionId ? { sessionId } : {}),
          provider,
          questionLineNumber: q.lineNumber,
          question: q.question,
          answerLineNumber: latestAnswer.lineNumber,
          answer: cleanAnswer,
        }),
      );
    }
  });

  return Object.freeze(detected);
}

export interface ManualReplyWatcherOptions {
  readonly onNewManualReply: (reply: DetectedManualReply) => void | Promise<void>;
  /**
   * Optional settle delay before dispatching a completed manual reply after the cursor
   * leaves the answer line (defaults to `0` for deterministic unit tests; set e.g. `800` in live UI).
   */
  readonly debounceMs?: number;
}

/**
 * Watches Daily Note edits for newly typed manual `✍️ 答: ...` lines beneath `❓` questions (`M07`).
 * - First observation of a note seeds existing answered questions so historical replies never re-route.
 * - Deduplicates by stable question key `(path, taskAnchor, question)` so edits never spawn duplicate runs.
 * - Buffers any reply while the user's cursor is still on `answerLineNumber` (never fires mid-keystroke!).
 * - Dispatches once the cursor leaves the answer line (or `flushPending()` is called) after debounce settles.
 */
export class ManualReplyWatcher {
  readonly #onNewManualReply: (reply: DetectedManualReply) => void | Promise<void>;
  readonly #debounceMs: number;
  readonly #seededPaths = new Set<string>();
  readonly #seenQuestionKeys = new Set<string>();
  readonly #pendingByKey = new Map<string, DetectedManualReply>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #disposed = false;

  constructor(options: ManualReplyWatcherOptions) {
    this.#onNewManualReply = options.onNewManualReply;
    this.#debounceMs = Math.max(0, options.debounceMs ?? 0);
  }

  seedDocument(path: string, markdown: string): void {
    if (this.#disposed) return;
    this.#seededPaths.add(path);
    for (const item of detectManualRepliesInMarkdown(path, markdown)) {
      this.#clearTimer(item.key);
      this.#pendingByKey.delete(item.key);
      this.#seenQuestionKeys.add(item.key);
    }
  }

  /**
   * Marks a question as already handled by a programmatic Reply Inbox submission
   * (`record-only` or `send-and-resume`) so the resulting vault write never re-triggers
   * manual-reply dispatch. Returns the newly added keys so callers can roll back on write failure.
   */
  markQuestionHandled(target: HandledQuestionTarget): readonly string[] {
    if (this.#disposed || !target.sourcePath) return Object.freeze([]);
    const candidateKeys: string[] = [];
    if (target.blockId) {
      candidateKeys.push(buildManualReplyQuestionKey(target.sourcePath, target.blockId, target.question));
    }
    if (target.lineNumber !== undefined) {
      candidateKeys.push(buildManualReplyQuestionKey(target.sourcePath, target.lineNumber, target.question));
    }
    const newlyAdded: string[] = [];
    for (const key of candidateKeys) {
      this.#clearTimer(key);
      this.#pendingByKey.delete(key);
      if (!this.#seenQuestionKeys.has(key)) {
        this.#seenQuestionKeys.add(key);
        newlyAdded.push(key);
      }
    }
    return Object.freeze(newlyAdded);
  }

  unmarkQuestionKeys(keys: readonly string[]): void {
    if (this.#disposed) return;
    for (const key of keys) {
      this.#seenQuestionKeys.delete(key);
    }
  }

  async onDocumentChanged(
    path: string,
    markdown: string,
    cursorLine?: number,
  ): Promise<readonly DetectedManualReply[]> {
    if (this.#disposed) return Object.freeze([]);
    const found = detectManualRepliesInMarkdown(path, markdown);

    if (!this.#seededPaths.has(path)) {
      this.#seededPaths.add(path);
      for (const item of found) this.#seenQuestionKeys.add(item.key);
      return Object.freeze([]);
    }

    const foundKeys = new Set(found.map((item) => item.key));
    for (const [pendingKey, pendingReply] of [...this.#pendingByKey.entries()]) {
      if (pendingReply.path === path && !foundKeys.has(pendingKey)) {
        this.#clearTimer(pendingKey);
        this.#pendingByKey.delete(pendingKey);
      }
    }

    const emittedNow: DetectedManualReply[] = [];
    for (const item of found) {
      if (this.#seenQuestionKeys.has(item.key)) continue;

      if (cursorLine !== undefined && cursorLine === item.answerLineNumber) {
        // User is still typing on this answer line: buffer latest text and cancel any pending fire
        this.#clearTimer(item.key);
        this.#pendingByKey.set(item.key, item);
        continue;
      }

      if (this.#debounceMs > 0) {
        this.#pendingByKey.set(item.key, item);
        this.#scheduleEmit(item.key);
      } else {
        this.#pendingByKey.delete(item.key);
        this.#clearTimer(item.key);
        this.#seenQuestionKeys.add(item.key);
        emittedNow.push(item);
        await this.#onNewManualReply(item);
      }
    }
    return Object.freeze(emittedNow);
  }

  async onCursorMoved(
    path: string,
    cursorLine: number,
  ): Promise<readonly DetectedManualReply[]> {
    if (this.#disposed) return Object.freeze([]);
    const emittedNow: DetectedManualReply[] = [];

    for (const [key, reply] of [...this.#pendingByKey.entries()]) {
      if (reply.path !== path) continue;
      if (this.#seenQuestionKeys.has(key)) {
        this.#pendingByKey.delete(key);
        this.#clearTimer(key);
        continue;
      }
      if (cursorLine === reply.answerLineNumber) {
        this.#clearTimer(key);
        continue;
      }
      if (this.#debounceMs > 0) {
        this.#scheduleEmit(key);
      } else {
        this.#pendingByKey.delete(key);
        this.#clearTimer(key);
        this.#seenQuestionKeys.add(key);
        emittedNow.push(reply);
        await this.#onNewManualReply(reply);
      }
    }
    return Object.freeze(emittedNow);
  }

  async flushPending(path?: string): Promise<readonly DetectedManualReply[]> {
    if (this.#disposed) return Object.freeze([]);
    const emittedNow: DetectedManualReply[] = [];

    for (const [key, reply] of [...this.#pendingByKey.entries()]) {
      if (path !== undefined && reply.path !== path) continue;
      this.#clearTimer(key);
      this.#pendingByKey.delete(key);
      if (this.#seenQuestionKeys.has(key)) continue;
      this.#seenQuestionKeys.add(key);
      emittedNow.push(reply);
      await this.#onNewManualReply(reply);
    }
    return Object.freeze(emittedNow);
  }

  get pendingCount(): number {
    return this.#pendingByKey.size;
  }

  dispose(): void {
    this.#disposed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#pendingByKey.clear();
    this.#seededPaths.clear();
    this.#seenQuestionKeys.clear();
  }

  #clearTimer(key: string): void {
    const existing = this.#timers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#timers.delete(key);
    }
  }

  #scheduleEmit(key: string): void {
    this.#clearTimer(key);
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      if (this.#disposed) return;
      const reply = this.#pendingByKey.get(key);
      if (!reply) return;
      this.#pendingByKey.delete(key);
      if (this.#seenQuestionKeys.has(key)) return;
      this.#seenQuestionKeys.add(key);
      void Promise.resolve(this.#onNewManualReply(reply)).catch(() => undefined);
    }, this.#debounceMs);
    this.#timers.set(key, timer);
  }
}
