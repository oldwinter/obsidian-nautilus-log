import type { AgentProviderId, JournalTaskNode } from "../core/v2-types";
import { parseJournalDocument } from "../workspace/journal-parser";

export interface DetectedManualReply {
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

/**
 * Pure scanner detecting `❓` questions paired with subsequent manual `✍️ 答:` / `✍️ Answer:` lines.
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
      for (const ans of matchingAnswers) {
        const cleanAnswer = ans.answer.trim();
        if (!cleanAnswer) continue;
        const key = `${path}::${task.blockId ?? task.lineNumber}::${q.question}::${cleanAnswer}`;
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
            answerLineNumber: ans.lineNumber,
            answer: cleanAnswer,
          }),
        );
      }
    }
  });

  return Object.freeze(detected);
}

export interface ManualReplyWatcherOptions {
  readonly onNewManualReply: (reply: DetectedManualReply) => void | Promise<void>;
}

/**
 * Watches Daily Note edits for newly typed manual `✍️ 答: ...` lines beneath `❓` questions (`M07`).
 * - First observation of a note seeds existing replies so historical answers are never re-routed.
 * - Subsequent edits emit only genuinely new manual answers, deduplicated by stable key.
 */
export class ManualReplyWatcher {
  readonly #onNewManualReply: (reply: DetectedManualReply) => void | Promise<void>;
  readonly #seededPaths = new Set<string>();
  readonly #seenKeys = new Set<string>();
  #disposed = false;

  constructor(options: ManualReplyWatcherOptions) {
    this.#onNewManualReply = options.onNewManualReply;
  }

  seedDocument(path: string, markdown: string): void {
    if (this.#disposed) return;
    this.#seededPaths.add(path);
    for (const item of detectManualRepliesInMarkdown(path, markdown)) {
      this.#seenKeys.add(item.key);
    }
  }

  async onDocumentChanged(path: string, markdown: string): Promise<readonly DetectedManualReply[]> {
    if (this.#disposed) return Object.freeze([]);
    const found = detectManualRepliesInMarkdown(path, markdown);

    if (!this.#seededPaths.has(path)) {
      this.#seededPaths.add(path);
      for (const item of found) this.#seenKeys.add(item.key);
      return Object.freeze([]);
    }

    const fresh: DetectedManualReply[] = [];
    for (const item of found) {
      if (this.#seenKeys.has(item.key)) continue;
      this.#seenKeys.add(item.key);
      fresh.push(item);
      await this.#onNewManualReply(item);
    }
    return Object.freeze(fresh);
  }

  dispose(): void {
    this.#disposed = true;
    this.#seededPaths.clear();
    this.#seenKeys.clear();
  }
}
