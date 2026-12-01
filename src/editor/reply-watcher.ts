import type { AgentProviderId, JournalTaskNode } from "../core/v2-types";
import { parseJournalDocumentCached } from "../workspace/journal-parser";

const MAX_SEEDED_PATHS = 200;
const MAX_TRACKED_REPLY_KEYS = 1_000;

function addBoundedSet(set: Set<string>, value: string, maxSize: number): void {
  if (set.has(value)) set.delete(value);
  else if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function setBoundedMap(map: Map<string, string>, key: string, value: string, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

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

export function buildManualReplyContentKey(
  path: string,
  title: string,
  question: string,
  answer: string,
): string {
  return `${path}::title:${title.trim()}::q:${question.trim()}::a:${answer.trim()}`;
}

export function buildManualReplySlotKey(
  path: string,
  blockId: string | undefined,
  title: string,
  question: string,
): string {
  return blockId
    ? `${path}::${blockId}::${question.trim()}`
    : `${path}::title:${title.trim()}::q:${question.trim()}`;
}

export interface HandledQuestionTarget {
  readonly sourcePath?: string;
  readonly blockId?: string;
  readonly lineNumber?: number;
  readonly title?: string;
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
  // Fast substring gate: skip parsing completely unless both question & answer glyphs appear
  if (!markdown.includes("❓") || !markdown.includes("✍️")) {
    return Object.freeze([]);
  }
  const doc = parseJournalDocumentCached(path, markdown);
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
      const key = task.blockId
        ? buildManualReplyQuestionKey(path, task.blockId, q.question)
        : buildManualReplyContentKey(path, task.title, q.question, cleanAnswer);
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
  readonly onNewManualReply: (reply: DetectedManualReply) => void | boolean | Promise<void | boolean>;
  /**
   * Optional settle delay before dispatching a completed manual reply after the cursor
   * leaves the answer line (defaults to `0` for deterministic unit tests; set e.g. `800` in live UI).
   */
  readonly debounceMs?: number;
}

/**
 * Watches Daily Note edits for newly typed manual `✍️ 答: ...` lines beneath `❓` questions (`M07`).
 * - First observation of a note seeds existing answered questions so historical replies never re-route.
 * - Uses `^block-id` when present and stable content identity (`path::title::q::a`) when absent so
 *   inserting/deleting lines above an answered task never causes spurious re-dispatch.
 * - Tracks `#inFlightKeys` separately from `#seenQuestionKeys` and commits to `#seenQuestionKeys`
 *   only after `onNewManualReply` succeeds, allowing transient failures to be retried by editing.
 * - Buffers any reply while the user's cursor is still on `answerLineNumber` (never fires mid-keystroke!).
 * - Dispatches once the cursor leaves the answer line (or `flushPending()` is called) after debounce settles.
 */
export class ManualReplyWatcher {
  readonly #onNewManualReply: (reply: DetectedManualReply) => void | boolean | Promise<void | boolean>;
  readonly #debounceMs: number;
  readonly #seededPaths = new Set<string>();
  readonly #seenQuestionKeys = new Set<string>();
  readonly #handledSlotKeys = new Set<string>();
  readonly #inFlightKeys = new Set<string>();
  readonly #failedAnswerBySlot = new Map<string, string>();
  readonly #pendingByKey = new Map<string, DetectedManualReply>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #disposed = false;

  constructor(options: ManualReplyWatcherOptions) {
    this.#onNewManualReply = options.onNewManualReply;
    this.#debounceMs = Math.max(0, options.debounceMs ?? 0);
  }

  #slotKeyFor(reply: DetectedManualReply): string {
    return buildManualReplySlotKey(reply.path, reply.parentBlockId, reply.parentTaskTitle, reply.question);
  }

  #isSuppressed(reply: DetectedManualReply): boolean {
    if (this.#seenQuestionKeys.has(reply.key)) return true;
    const slotKey = this.#slotKeyFor(reply);
    if (this.#handledSlotKeys.has(slotKey)) return true;
    if (this.#inFlightKeys.has(reply.key) || this.#inFlightKeys.has(slotKey)) return true;
    return false;
  }

  seedDocument(path: string, markdown: string): void {
    if (this.#disposed) return;
    addBoundedSet(this.#seededPaths, path, MAX_SEEDED_PATHS);
    for (const item of detectManualRepliesInMarkdown(path, markdown)) {
      this.#clearTimer(item.key);
      this.#pendingByKey.delete(item.key);
      addBoundedSet(this.#seenQuestionKeys, item.key, MAX_TRACKED_REPLY_KEYS);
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
    const slotKey =
      target.blockId
        ? buildManualReplyQuestionKey(target.sourcePath, target.blockId, target.question)
        : target.title !== undefined
          ? buildManualReplySlotKey(target.sourcePath, undefined, target.title, target.question)
          : undefined;

    const newlyAdded: string[] = [];
    for (const key of candidateKeys) {
      this.#clearTimer(key);
      this.#pendingByKey.delete(key);
      if (!this.#seenQuestionKeys.has(key)) {
        addBoundedSet(this.#seenQuestionKeys, key, MAX_TRACKED_REPLY_KEYS);
        newlyAdded.push(key);
      }
    }
    if (slotKey && !this.#handledSlotKeys.has(slotKey)) {
      addBoundedSet(this.#handledSlotKeys, slotKey, MAX_TRACKED_REPLY_KEYS);
      newlyAdded.push(`slot::${slotKey}`);
    }
    return Object.freeze(newlyAdded);
  }

  unmarkQuestionKeys(keys: readonly string[]): void {
    if (this.#disposed) return;
    for (const key of keys) {
      if (key.startsWith("slot::")) {
        this.#handledSlotKeys.delete(key.slice("slot::".length));
      } else {
        this.#seenQuestionKeys.delete(key);
      }
    }
  }

  async #dispatchReply(reply: DetectedManualReply): Promise<boolean> {
    if (this.#disposed) return false;
    const slotKey = this.#slotKeyFor(reply);
    if (this.#isSuppressed(reply)) return false;

    this.#inFlightKeys.add(reply.key);
    this.#inFlightKeys.add(slotKey);
    try {
      const result = await this.#onNewManualReply(reply);
      if (result === false) {
        setBoundedMap(this.#failedAnswerBySlot, slotKey, reply.answer, MAX_TRACKED_REPLY_KEYS);
        return false;
      }
      this.#failedAnswerBySlot.delete(slotKey);
      addBoundedSet(this.#seenQuestionKeys, reply.key, MAX_TRACKED_REPLY_KEYS);
      return true;
    } catch {
      setBoundedMap(this.#failedAnswerBySlot, slotKey, reply.answer, MAX_TRACKED_REPLY_KEYS);
      return false;
    } finally {
      this.#inFlightKeys.delete(reply.key);
      this.#inFlightKeys.delete(slotKey);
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
      addBoundedSet(this.#seededPaths, path, MAX_SEEDED_PATHS);
      for (const item of found) addBoundedSet(this.#seenQuestionKeys, item.key, MAX_TRACKED_REPLY_KEYS);
      return Object.freeze([]);
    }

    const foundKeys = new Set(found.map((item) => item.key));
    const foundSlots = new Set(found.map((item) => this.#slotKeyFor(item)));
    for (const [pendingKey, pendingReply] of [...this.#pendingByKey.entries()]) {
      if (pendingReply.path === path && !foundKeys.has(pendingKey)) {
        this.#clearTimer(pendingKey);
        this.#pendingByKey.delete(pendingKey);
      }
    }
    for (const [slotKey] of [...this.#failedAnswerBySlot.entries()]) {
      if (slotKey.startsWith(`${path}::`) && !foundSlots.has(slotKey)) {
        this.#failedAnswerBySlot.delete(slotKey);
      }
    }

    const emittedNow: DetectedManualReply[] = [];
    for (const item of found) {
      if (this.#isSuppressed(item)) continue;
      const slotKey = this.#slotKeyFor(item);
      const lastFailedAnswer = this.#failedAnswerBySlot.get(slotKey);
      if (lastFailedAnswer !== undefined && lastFailedAnswer === item.answer) {
        continue;
      }
      if (lastFailedAnswer !== undefined && lastFailedAnswer !== item.answer) {
        this.#failedAnswerBySlot.delete(slotKey);
      }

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
        const ok = await this.#dispatchReply(item);
        if (ok) emittedNow.push(item);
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
      if (this.#isSuppressed(reply)) {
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
        const ok = await this.#dispatchReply(reply);
        if (ok) emittedNow.push(reply);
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
      if (this.#isSuppressed(reply)) continue;
      const ok = await this.#dispatchReply(reply);
      if (ok) emittedNow.push(reply);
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
    this.#handledSlotKeys.clear();
    this.#inFlightKeys.clear();
    this.#failedAnswerBySlot.clear();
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
      if (this.#isSuppressed(reply)) return;
      void this.#dispatchReply(reply).catch(() => undefined);
    }, this.#debounceMs);
    this.#timers.set(key, timer);
  }
}
