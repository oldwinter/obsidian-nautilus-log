import { indentationWidth, parseSessionLinkChild, parseV2ListLine } from "../core/grammar-v2";
import { detectLineEnding } from "../core/text-lines";
import type { AgentProviderId } from "../core/v2-types";
import { providerVisualMeta } from "../ui/planner/inner-tracks";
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

function shortBlockSuffix(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9]/g, "");
  return cleaned.slice(-8) || "session";
}

export type SessionDropMode = "create-new" | "nest-child" | "direct-bind" | "merge-bind";

export type SessionDropPolicy = "merge-default" | "nest-child";

export interface SessionDropOptions {
  readonly altKey?: boolean;
  /**
   * Live Scene 05 UX passes `"merge-default"`: plain drop merges the session into the target task
   * and `Alt+drop` nests a child. Omitted keeps the legacy `nest-child` / `Alt` direct-bind behavior.
   */
  readonly dropPolicy?: SessionDropPolicy;
  readonly startedAtHHMM?: string;
  readonly dedupAutoLoggedTwin?: boolean;
}

export interface SessionDropMeta {
  readonly mode: SessionDropMode;
  readonly blockId: string;
  readonly insertedLineNumber: number;
  readonly mergedLineNumber?: number;
  readonly removedDuplicateBlock?: boolean;
}

const AUTO_LOGGED_CHILD_RE =
  /^[-+*][ \t]+(?:🔗|⏱|❓|✍️|⬆️|🤖|💬|…[ \t]+已折叠|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,4}[ \t]|LOGBOOK::|CLOCK:)/;

const MIGRATABLE_CHILD_RE = /^[-+*][ \t]+(?:[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|💬|⏱)/;

function currentClockHHMM(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

/**
 * Rewrites a `TODO`/`DELEGATED` task header to `DOING <HH:MM>` while preserving priority,
 * title, tags, estimate, and `^blockId`. An existing leading timestamp is kept.
 */
export function promoteTaskLineToDoing(rawLine: string, startedAtHHMM: string): string {
  const match = /^([ \t]*[-+*][ \t]+)(TODO|DELEGATED)((?:[ \t]+\[#[ABCabc]\])?)((?:[ \t]+)?)(.*)$/.exec(rawLine);
  if (!match) return rawLine;
  const [, prefix, , priority = "", spacing = "", rest = ""] = match;
  if (/^[0-9]{1,2}:[0-9]{2}(?=[ \t]|$)/.test(rest)) {
    return `${prefix}DOING${priority}${spacing}${rest}`;
  }
  return `${prefix}DOING${priority} ${startedAtHHMM}${rest ? ` ${rest}` : ""}`;
}

interface DuplicateAutoLogBlock {
  readonly start: number;
  readonly end: number;
  readonly migratable: readonly string[];
}

function findDuplicateAutoLogBlock(
  lines: readonly string[],
  payloadSessionId: string,
  skipStart: number,
  skipEnd: number,
): DuplicateAutoLogBlock | undefined {
  for (let start = 0; start < lines.length; start += 1) {
    if (start >= skipStart && start <= skipEnd) continue;
    const raw = lines[start]!;
    if (raw.trim() === "") continue;
    const indent = indentationWidth(/^([ \t]*)/.exec(raw)![1]!);
    if (indent !== 0) continue;
    const parsed = parseV2ListLine(raw);
    if (!parsed) continue;
    const isAuto = parsed.blockId?.startsWith("ad-") === true || raw.includes("🤖");
    if (!isAuto) continue;

    let end = start;
    for (let i = start + 1; i < lines.length; i += 1) {
      const candidate = lines[i]!;
      if (candidate.trim() === "") continue;
      const candidateIndent = indentationWidth(/^([ \t]*)/.exec(candidate)![1]!);
      if (candidateIndent <= indent) break;
      end = i;
    }

    const linkIds = new Set<string>();
    let linkCount = 0;
    let hasUnknownUserProse = false;
    let migratableCount = 0;
    for (let i = start + 1; i <= end; i += 1) {
      const candidate = lines[i]!;
      if (candidate.trim() === "") continue;
      const link = parseSessionLinkChild(candidate, i);
      if (link) {
        linkCount += 1;
        if (link.sessionId) linkIds.add(link.sessionId);
        else hasUnknownUserProse = true;
        continue;
      }
      const body = candidate.trim().replace(/^[-+*][ \t]+/, "");
      if (AUTO_LOGGED_CHILD_RE.test(candidate.trim())) {
        if (MIGRATABLE_CHILD_RE.test(candidate.trim())) migratableCount += 1;
        continue;
      }
      if (parseV2ListLine(candidate)) {
        // Nested subagent tasks stay in the note rather than being silently deleted.
        hasUnknownUserProse = true;
        break;
      }
      if (body.length > 0) {
        hasUnknownUserProse = true;
        break;
      }
    }

    if (hasUnknownUserProse) continue;
    if (linkCount === 0) continue;
    if (linkIds.size !== 1 || !linkIds.has(payloadSessionId)) continue;

    const migratable: string[] = [];
    if (migratableCount > 0) {
      for (let i = start + 1; i <= end; i += 1) {
        const candidate = lines[i]!;
        if (MIGRATABLE_CHILD_RE.test(candidate.trim())) migratable.push(candidate.trim());
      }
    }
    return Object.freeze({ start, end, migratable: Object.freeze(migratable) });
  }
  return undefined;
}

function targetSubtreeEnd(lines: readonly string[], targetIndex: number, parentIndent: number): number {
  let end = targetIndex;
  for (let i = targetIndex + 1; i < lines.length; i += 1) {
    const candidate = lines[i]!;
    if (candidate.trim() === "") continue;
    if (indentationWidth(/^([ \t]*)/.exec(candidate)![1]!) <= parentIndent) break;
    end = i;
  }
  return end;
}

/**
 * Pure Markdown transform for dropping a Deck session onto a Daily Note editor line (`M02`, Scene 05):
 * - Empty line -> creates a new `DOING @provider <title> ^ad-<id>` task with `- 🔗` link child.
 * - Legacy mode (no `dropPolicy`): plain drop nests a child block, `Alt` performs a 1:1 direct bind.
 * - `dropPolicy: "merge-default"`: plain drop = Merge & Bind (`TODO/DELEGATED -> DOING HH:MM`,
 *   preserving title/priority/tags/estimate, idempotent `- 🔗` link, duplicate auto-log block removal);
 *   `Alt+drop` nests a child.
 */
export function applySessionDropToMarkdown(
  markdown: string,
  lineNumber: number,
  session: SessionDragPayload,
  options: SessionDropOptions = {},
): BlockMutationTransformResult<SessionDropMeta> {
  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  if (!Number.isInteger(lineNumber) || lineNumber < 0 || lineNumber > lines.length) {
    return Object.freeze({ ok: false, code: "line-out-of-range" });
  }
  const targetIndex = Math.min(lineNumber, Math.max(0, lines.length - 1));
  const targetLine = lines[targetIndex] ?? "";
  const linkUri = `agent-deck://session/${session.provider}/${session.sessionId}`;
  const linkBody = `- 🔗 [${providerVisualMeta(session.provider).label}: ${session.title}](${linkUri})`;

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

  const policy = options.dropPolicy;
  const wantsMerge =
    parsedTarget !== undefined
    && (policy === "merge-default" ? !options.altKey : policy === "nest-child" ? options.altKey === true : false);
  const wantsDirectBind = parsedTarget !== undefined && policy === undefined && options.altKey === true;

  // Case 2: Merge & Bind (Scene 05) -> promote TODO/DELEGATED to DOING HH:MM, bind link,
  // and remove a strictly-owned duplicate auto-logged twin in the same transaction.
  if (wantsMerge && parsedTarget) {
    const working = [...lines];
    let blockId = parsedTarget.blockId ?? "";
    let changed = false;
    if (!blockId) {
      blockId = `ad-${shortBlockSuffix(session.sessionId)}`;
      working[targetIndex] = `${working[targetIndex]!.trimEnd()} ^${blockId}`;
      changed = true;
    }
    if (parsedTarget.status === "TODO" || parsedTarget.status === "DELEGATED") {
      const promoted = promoteTaskLineToDoing(
        working[targetIndex]!,
        options.startedAtHHMM ?? currentClockHHMM(),
      );
      if (promoted !== working[targetIndex]) {
        working[targetIndex] = promoted;
        changed = true;
      }
    }
    if (!alreadyLinked) {
      working.splice(targetIndex + 1, 0, `${parentWs}  ${linkBody}`);
      changed = true;
    }

    let removedDuplicateBlock = false;
    if (options.dedupAutoLoggedTwin !== false) {
      const subtreeEndAfterInsert = targetSubtreeEnd(working, targetIndex, parentIndent);
      const duplicate = findDuplicateAutoLogBlock(
        working,
        session.sessionId,
        targetIndex,
        subtreeEndAfterInsert,
      );
      if (duplicate) {
        const existing = new Set(
          working.slice(targetIndex, subtreeEndAfterInsert + 1).map((line) => line.trim()),
        );
        const childIndent = `${parentWs}  `;
        const migrated = duplicate.migratable
          .filter((line) => !existing.has(line))
          .map((line) => `${childIndent}${line}`);
        if (migrated.length > 0) {
          working.splice(subtreeEndAfterInsert + 1, 0, ...migrated);
        }
        let removeStart = duplicate.start;
        let removeEnd = duplicate.end;
        if (migrated.length > 0 && removeStart >= subtreeEndAfterInsert + 1) {
          removeStart += migrated.length;
          removeEnd += migrated.length;
        }
        working.splice(removeStart, removeEnd - removeStart + 1);
        if (
          removeStart > 0
          && working[removeStart - 1]?.trim() === ""
          && working[removeStart]?.trim() === ""
        ) {
          working.splice(removeStart, 1);
        }
        removedDuplicateBlock = true;
        changed = true;
      }
    }

    return Object.freeze({
      ok: true,
      changed,
      markdown: changed ? working.join(eol) : markdown,
      meta: Object.freeze({
        mode: "merge-bind",
        blockId,
        insertedLineNumber: targetIndex,
        mergedLineNumber: targetIndex,
        removedDuplicateBlock,
      }),
    });
  }

  // Case 3: Alt + Drop on a task line -> 1:1 direct bind (preserves manual title & estimate)
  if (wantsDirectBind && parsedTarget) {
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

  // Case 4: Default/legacy drop on an existing task line -> nest as child block (zero parent mutation)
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
  options: SessionDropOptions = {},
): Promise<BlockWriteOutcome<SessionDropMeta>> {
  return queue.mutate(port, path, (current) =>
    applySessionDropToMarkdown(current, lineNumber, session, options),
  );
}
