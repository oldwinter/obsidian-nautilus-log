import { parseMirrorEmbed, parseV2ListLine } from "../core/grammar-v2";
import type {
  AgentProviderId,
  JournalTaskNode,
  MirrorRef,
  TaskPriority,
  V2TaskStatus,
} from "../core/v2-types";
import type { BlockWriteOutcome, BlockWriteQueue, JournalTextPort } from "./block-write-queue";
import { parseJournalDocument } from "./journal-parser";
import { updateTaskStatus } from "./journal-writer";

export interface ResolvedMirrorCard {
  readonly ref: MirrorRef;
  readonly resolvedPath: string;
  readonly available: boolean;
  readonly title: string;
  readonly status: V2TaskStatus;
  readonly priority?: TaskPriority;
  readonly conclusion?: string;
  readonly provider?: AgentProviderId;
  readonly sourceLineNumber?: number;
}

export interface MirrorNotePathResolver {
  resolvePath(targetNote: string): string;
}

function defaultResolveNotePath(targetNote: string): string {
  const cleaned = targetNote.trim();
  return cleaned.toLowerCase().endsWith(".md") ? cleaned : `${cleaned}.md`;
}

function findTaskByBlockId(
  tasks: readonly JournalTaskNode[],
  blockId: string,
): JournalTaskNode | undefined {
  for (const task of tasks) {
    if (task.blockId === blockId) return task;
    if (task.children.length > 0) {
      const nested = findTaskByBlockId(task.children, blockId);
      if (nested) return nested;
    }
  }
  return undefined;
}

/**
 * Extracts all cross-note `![[Note#^block-id]]` mirror references inside a markdown block.
 */
export function extractMirrorRefsFromLines(
  lines: readonly string[],
  startLineOffset = 0,
): readonly MirrorRef[] {
  const refs: MirrorRef[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseMirrorEmbed(lines[i]!, startLineOffset + i);
    if (parsed) refs.push(parsed);
  }
  return Object.freeze(refs);
}

/**
 * Resolves a single `![[Note#^block-id]]` mirror embed against the target source note,
 * reading live title, status, conclusion, and agent provider without mutating either note.
 */
export async function resolveMirrorCard(
  port: JournalTextPort,
  ref: MirrorRef,
  resolver?: MirrorNotePathResolver,
): Promise<ResolvedMirrorCard> {
  const resolvedPath = resolver ? resolver.resolvePath(ref.targetNote) : defaultResolveNotePath(ref.targetNote);
  const content = await port.read(resolvedPath);
  if (content === undefined) {
    return Object.freeze({
      ref,
      resolvedPath,
      available: false,
      title: `${ref.targetNote}#^${ref.targetBlockId}`,
      status: "TODO",
    });
  }

  const doc = parseJournalDocument(resolvedPath, content);
  const task = findTaskByBlockId(doc.tasks, ref.targetBlockId);
  if (task) {
    const latestConclusion = task.rounds[task.rounds.length - 1]?.conclusion;
    const provider = task.mention?.provider ?? task.sessionLinks[0]?.provider;
    return Object.freeze({
      ref,
      resolvedPath,
      available: true,
      title: task.title,
      status: task.status,
      ...(task.priority ? { priority: task.priority } : {}),
      ...(latestConclusion ? { conclusion: latestConclusion } : {}),
      ...(provider ? { provider } : {}),
      sourceLineNumber: task.lineNumber,
    });
  }

  // Fallback: single non-task line carrying ^block-id
  const lines = content.split(/\r?\n/);
  const rawIdx = lines.findIndex((l) => l.trimEnd().endsWith(`^${ref.targetBlockId}`));
  if (rawIdx >= 0) {
    const parsed = parseV2ListLine(lines[rawIdx]!);
    return Object.freeze({
      ref,
      resolvedPath,
      available: true,
      title: parsed?.title ?? lines[rawIdx]!.replace(new RegExp(`\\s+\\^${ref.targetBlockId}$`), "").trim(),
      status: parsed?.status ?? "TODO",
      ...(parsed?.priority ? { priority: parsed.priority } : {}),
      ...(parsed?.mention ? { provider: parsed.mention.provider } : {}),
      sourceLineNumber: rawIdx,
    });
  }

  return Object.freeze({
    ref,
    resolvedPath,
    available: false,
    title: `${ref.targetNote}#^${ref.targetBlockId}`,
    status: "TODO",
  });
}

export async function resolveMirrorCards(
  port: JournalTextPort,
  refs: readonly MirrorRef[],
  resolver?: MirrorNotePathResolver,
): Promise<readonly ResolvedMirrorCard[]> {
  const cards = await Promise.all(refs.map((ref) => resolveMirrorCard(port, ref, resolver)));
  return Object.freeze(cards);
}

/**
 * Writes a status transition on a Mirror Card bidirectionally back to the original source note
 * via `BlockWriteQueue`, using `^block-id` anchor relocation and fail-closed conflict checks.
 */
export async function syncMirrorCardStatus(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  card: ResolvedMirrorCard,
  nextStatus: V2TaskStatus,
): Promise<BlockWriteOutcome<Readonly<{ lineNumber: number; relocated: boolean }>>> {
  return updateTaskStatus(
    queue,
    port,
    card.resolvedPath,
    {
      blockId: card.ref.targetBlockId,
      ...(card.sourceLineNumber !== undefined ? { lineNumber: card.sourceLineNumber } : {}),
    },
    nextStatus,
  );
}
