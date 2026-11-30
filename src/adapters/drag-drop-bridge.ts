import { indentationWidth, parseSessionLinkChild, parseV2ListLine } from "../core/grammar-v2";
import type { AgentProviderId } from "../core/v2-types";
import type {
  BlockMutationTransformResult,
  BlockWriteOutcome,
  BlockWriteQueue,
  JournalTextPort,
} from "../workspace/block-write-queue";

export const SPIRAL_TASK_DRAG_MIME = "application/x-spiral-day-task";
export const SPIRAL_SESSION_DRAG_MIME = "application/x-spiral-day-session";

export interface TaskDragPayload {
  readonly path: string;
  readonly lineNumber: number;
  readonly title: string;
  readonly blockId?: string;
}

export interface SessionDragPayload {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly title: string;
  readonly workspacePath?: string;
}

export function encodeTaskDragPayload(payload: TaskDragPayload): string {
  return JSON.stringify(payload);
}

export function decodeTaskDragPayload(raw: string): TaskDragPayload | undefined {
  if (!raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.path !== "string"
      || typeof parsed.lineNumber !== "number"
      || !Number.isInteger(parsed.lineNumber)
      || typeof parsed.title !== "string"
    ) {
      return undefined;
    }
    return Object.freeze({
      path: parsed.path,
      lineNumber: parsed.lineNumber,
      title: parsed.title,
      ...(typeof parsed.blockId === "string" && parsed.blockId.length > 0
        ? { blockId: parsed.blockId }
        : {}),
    });
  } catch {
    return undefined;
  }
}

export function encodeSessionDragPayload(payload: SessionDragPayload): string {
  return JSON.stringify(payload);
}

export function decodeSessionDragPayload(raw: string): SessionDragPayload | undefined {
  if (!raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.sessionId !== "string"
      || typeof parsed.provider !== "string"
      || typeof parsed.title !== "string"
    ) {
      return undefined;
    }
    return Object.freeze({
      sessionId: parsed.sessionId,
      provider: parsed.provider as AgentProviderId,
      title: parsed.title,
      ...(typeof parsed.workspacePath === "string" && parsed.workspacePath.length > 0
        ? { workspacePath: parsed.workspacePath }
        : {}),
    });
  } catch {
    return undefined;
  }
}

export interface TaskDropOnAgentHandlers {
  readonly dispatchImmediate: (payload: TaskDragPayload, provider: AgentProviderId) => void | Promise<void>;
  readonly openDispatchModal: (payload: TaskDragPayload, provider: AgentProviderId) => void | Promise<void>;
}

/**
 * Handles dragging a Daily Note task onto an Agent card in the Agents Matrix (`M02`):
 * - Normal drop: immediate dispatch with composed context & default permission mode.
 * - `Shift` + drop: opens the Dispatch Confirmation Modal so the user can adjust destination/mode/draft.
 */
export async function handleTaskDroppedOnAgent(
  payload: TaskDragPayload,
  provider: AgentProviderId,
  options: Readonly<{ readonly shiftKey: boolean }>,
  handlers: TaskDropOnAgentHandlers,
): Promise<"modal" | "immediate"> {
  if (options.shiftKey) {
    await handlers.openDispatchModal(payload, provider);
    return "modal";
  }
  await handlers.dispatchImmediate(payload, provider);
  return "immediate";
}

function detectLineEnding(markdown: string): "\r\n" | "\n" {
  return markdown.includes("\r\n") ? "\r\n" : "\n";
}

function shortBlockSuffix(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9]/g, "");
  return cleaned.slice(-8) || "session";
}

export type SessionDropMode = "create-new" | "nest-child" | "direct-bind";

/**
 * Pure Markdown transform for dropping a Deck session onto a Daily Note editor line (`M02`):
 * - Empty line -> creates a new `DOING @provider <title> ^ad-<id>` task with `- 🔗` link child.
 * - Existing task line (default, `altKey: false`) -> nests the session as a child task block
 *   without touching parent title, estimate, or manual markers.
 * - Existing task line (`altKey: true`) -> 1:1 direct bind onto the target task (attaches `^blockId`
 *   if absent and inserts `- 🔗` link child while preserving all manual text/estimates).
 */
export function applySessionDropToMarkdown(
  markdown: string,
  lineNumber: number,
  session: SessionDragPayload,
  options: Readonly<{ readonly altKey?: boolean }> = {},
): BlockMutationTransformResult<Readonly<{ readonly mode: SessionDropMode; readonly blockId: string; readonly insertedLineNumber: number }>> {
  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  if (!Number.isInteger(lineNumber) || lineNumber < 0 || lineNumber > lines.length) {
    return Object.freeze({ ok: false, code: "line-out-of-range" });
  }
  const targetIndex = Math.min(lineNumber, Math.max(0, lines.length - 1));
  const targetLine = lines[targetIndex] ?? "";
  const linkUri = `agent-deck://session/${session.provider}/${session.sessionId}`;
  const linkBody = `- 🔗 [${session.provider}: ${session.title}](${linkUri})`;

  // Case 1: Empty / blank line -> create brand-new bound task
  if (targetLine.trim() === "") {
    const blockId = `ad-${shortBlockSuffix(session.sessionId)}`;
    const taskLine = `- DOING @${session.provider} ${session.title} ^${blockId}`;
    const childLink = `  ${linkBody}`;
    lines.splice(targetIndex, 1, taskLine, childLink);
    return Object.freeze({
      ok: true,
      changed: true,
      markdown: lines.join(eol),
      meta: Object.freeze({ mode: "create-new", blockId, insertedLineNumber: targetIndex }),
    });
  }

  const parsedTarget = parseV2ListLine(targetLine);
  const parentWs = /^([ \t]*)/.exec(targetLine)![1]!;
  const parentIndent = indentationWidth(parentWs);

  // Find end of target task subtree & check existing links
  let subtreeEnd = targetIndex;
  let alreadyLinked = false;
  for (let i = targetIndex + 1; i < lines.length; i += 1) {
    const candidate = lines[i]!;
    if (candidate.trim() === "") break;
    const candidateIndent = indentationWidth(/^([ \t]*)/.exec(candidate)![1]!);
    if (candidateIndent <= parentIndent) break;
    if (parseSessionLinkChild(candidate, i)?.sessionId === session.sessionId) {
      alreadyLinked = true;
    }
    subtreeEnd = i;
  }

  // Case 2: Alt + Drop on a task line -> 1:1 direct bind (preserves manual title & estimate)
  if (options.altKey && parsedTarget) {
    let blockId = parsedTarget.blockId;
    let changed = false;
    if (!blockId) {
      blockId = `ad-${shortBlockSuffix(session.sessionId)}`;
      lines[targetIndex] = `${targetLine.trimEnd()} ^${blockId}`;
      changed = true;
    }
    if (!alreadyLinked) {
      lines.splice(targetIndex + 1, 0, `${parentWs}  ${linkBody}`);
      changed = true;
    }
    return Object.freeze({
      ok: true,
      changed,
      markdown: changed ? lines.join(eol) : markdown,
      meta: Object.freeze({ mode: "direct-bind", blockId, insertedLineNumber: targetIndex }),
    });
  }

  // Case 3: Default drop on an existing task line -> nest as child block (zero mutation of parent!)
  const childBlockId = `ad-${shortBlockSuffix(session.sessionId)}`;
  if (alreadyLinked) {
    return Object.freeze({
      ok: true,
      changed: false,
      markdown,
      meta: Object.freeze({ mode: "nest-child", blockId: childBlockId, insertedLineNumber: subtreeEnd }),
    });
  }
  const childIndent = `${parentWs}  `;
  const grandChildIndent = `${childIndent}  `;
  const childTaskLine = `${childIndent}- DOING @${session.provider} ${session.title} ^${childBlockId}`;
  const grandChildLink = `${grandChildIndent}${linkBody}`;
  lines.splice(subtreeEnd + 1, 0, childTaskLine, grandChildLink);

  return Object.freeze({
    ok: true,
    changed: true,
    markdown: lines.join(eol),
    meta: Object.freeze({
      mode: "nest-child",
      blockId: childBlockId,
      insertedLineNumber: subtreeEnd + 1,
    }),
  });
}

export async function handleSessionDroppedOnEditorLine(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  path: string,
  lineNumber: number,
  session: SessionDragPayload,
  options: Readonly<{ readonly altKey?: boolean }> = {},
): Promise<BlockWriteOutcome<Readonly<{ readonly mode: SessionDropMode; readonly blockId: string; readonly insertedLineNumber: number }>>> {
  return queue.mutate(port, path, (current) =>
    applySessionDropToMarkdown(current, lineNumber, session, options),
  );
}
