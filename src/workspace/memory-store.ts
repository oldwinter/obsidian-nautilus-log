import { computeMemoryFingerprint } from "../core/dreaming-engine";
import { indentationWidth, parseMemoryBacklinkChild, parseV2ListLine } from "../core/grammar-v2";
import { detectLineEnding } from "../core/text-lines";
import type { MemoryEntry, MemoryState, MemoryType } from "../core/v2-types";
import {
  locateAnchoredLine,
  type BlockAnchor,
  type BlockMutationTransformResult,
  type BlockWriteOutcome,
  type BlockWriteQueue,
  type JournalTextPort,
} from "./block-write-queue";

export const DEFAULT_MEMORY_BASE_FILENAME = "记忆.base";

function escapeYamlScalar(value: string): string {
  if (/[:#[\]{}&*!|>'"%@`,\n\r]/.test(value) || value.trim() !== value || value.length === 0) {
    return JSON.stringify(value);
  }
  return value;
}

/**
 * Renders one-file-per-memory Markdown note with canonical YAML frontmatter (`M14`).
 */
export function renderMemoryNoteMarkdown(entry: MemoryEntry): string {
  const lines: string[] = [
    "---",
    `title: ${escapeYamlScalar(entry.title)}`,
    `type: ${escapeYamlScalar(entry.type)}`,
    `state: ${escapeYamlScalar(entry.state)}`,
    `date: ${escapeYamlScalar(entry.date)}`,
    ...(entry.project ? [`project: ${escapeYamlScalar(entry.project)}`] : []),
    ...(entry.sourceLink ? [`source: ${escapeYamlScalar(entry.sourceLink)}`] : []),
    `fingerprint: ${escapeYamlScalar(entry.fingerprint)}`,
    "---",
    "",
    `# ${entry.title}`,
    "",
    entry.body.trim(),
    "",
  ];
  return lines.join("\n");
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      if (trimmed.startsWith('"')) return JSON.parse(trimmed) as string;
    } catch {
      // fall through
    }
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeMemoryType(raw?: string): MemoryType {
  if (raw === "事实" || raw === "偏好" || raw === "待验证规律" || raw === "项目经验") return raw;
  return "项目经验";
}

function normalizeMemoryState(raw?: string): MemoryState {
  const lowered = raw?.trim().toLowerCase();
  if (raw === "有效" || lowered === "valid" || lowered === "approved") return "有效";
  if (raw === "拒绝" || lowered === "rejected") return "拒绝";
  if (raw === "已被替代" || lowered === "superseded") return "已被替代";
  return "待审阅";
}

/**
 * Parses a memory Markdown note into a strongly typed `MemoryEntry`.
 */
export function parseMemoryNoteMarkdown(path: string, markdown: string): MemoryEntry | undefined {
  const lines = markdown.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return undefined;
  let fmEnd = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") {
      fmEnd = i;
      break;
    }
  }
  if (fmEnd < 0) return undefined;

  const fields = new Map<string, string>();
  for (let i = 1; i < fmEnd; i += 1) {
    const match = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(lines[i]!);
    if (match?.[1]) fields.set(match[1].toLowerCase(), unquoteYaml(match[2] ?? ""));
  }

  const slug = path.split("/").pop()?.replace(/\.md$/i, "") ?? path;
  const bodyRaw = lines
    .slice(fmEnd + 1)
    .join("\n")
    .replace(/^\n*#[ \t]+[^\n]+\n+/, "")
    .trim();
  const title = fields.get("title") || slug;
  const type = normalizeMemoryType(fields.get("type"));
  const state = normalizeMemoryState(fields.get("state") ?? fields.get("status"));
  const date = fields.get("date") ?? "";
  const project = fields.get("project");
  const sourceLink = fields.get("source") ?? fields.get("source_link");
  const body = bodyRaw || title;
  const fingerprint =
    fields.get("fingerprint") || computeMemoryFingerprint(type, body, project || undefined);

  return Object.freeze({
    slug,
    path,
    title,
    type,
    state,
    date,
    ...(project ? { project } : {}),
    ...(sourceLink ? { sourceLink } : {}),
    body,
    fingerprint,
  });
}

/**
 * Generates valid Obsidian Bases YAML (`记忆.base`) defining views for
 * `全部记忆`, `待审阅`, and `有效记忆` with columns `title`, `type`, `state`, `date`.
 */
export function renderMemoryBaseYaml(memoryFolder = "记忆"): string {
  const cleanFolder = memoryFolder.replace(/\/+$/, "");
  return [
    "filters:",
    "  and:",
    `    - file.inFolder(${JSON.stringify(cleanFolder)})`,
    '    - file.ext == "md"',
    "properties:",
    "  note.title:",
    "    displayName: 标题",
    "  note.type:",
    "    displayName: 类型",
    "  note.state:",
    "    displayName: 状态",
    "  note.date:",
    "    displayName: 日期",
    "  note.project:",
    "    displayName: 项目",
    "views:",
    "  - type: table",
    "    name: 全部记忆",
    "    order:",
    "      - title",
    "      - type",
    "      - state",
    "      - date",
    "  - type: table",
    "    name: 待审阅",
    "    filters:",
    "      and:",
    '        - state == "待审阅"',
    "    order:",
    "      - title",
    "      - type",
    "      - state",
    "      - date",
    "  - type: table",
    "    name: 有效记忆",
    "    filters:",
    "      and:",
    '        - state == "有效"',
    "    order:",
    "      - title",
    "      - type",
    "      - state",
    "      - date",
    "",
  ].join("\n");
}

function parseSourceLinkRef(sourceLink: string): Readonly<{ readonly notePath: string; readonly blockId?: string }> | undefined {
  const match = /\[\[([^\]|#]+)(?:#\^([A-Za-z0-9-]+))?(?:\|[^\]]+)?\]\]/.exec(sourceLink);
  if (!match?.[1]) return undefined;
  const rawNote = match[1].trim();
  const notePath = rawNote.toLowerCase().endsWith(".md") ? rawNote : `${rawNote}.md`;
  return Object.freeze({
    notePath,
    ...(match[2] ? { blockId: match[2] } : {}),
  });
}

/**
 * Pure Markdown transform: appends idempotent backlink `- ⬆️ [[记忆/<slug>|<title>]]`
 * beneath the originating task line without duplicating existing backlinks.
 */
export function insertMemoryBacklinkInMarkdown(
  markdown: string,
  anchor: BlockAnchor,
  memoryTargetNoExt: string,
  memoryTitle: string,
): BlockMutationTransformResult<Readonly<{ readonly insertedLineNumber: number }>> {
  const located = locateAnchoredLine(markdown, anchor);
  if (!located.ok) return located;

  const eol = detectLineEnding(markdown);
  const lines = markdown.split(/\r?\n/);
  const taskLine = lines[located.lineNumber]!;
  const parsed = parseV2ListLine(taskLine);
  const parentWs = /^([ \t]*)/.exec(taskLine)![1]!;
  const parentIndent = parsed?.indent ?? indentationWidth(parentWs);
  const childIndent = `${parentWs}  `;
  const cleanTarget = memoryTargetNoExt.replace(/\.md$/i, "");

  let insertAt = located.lineNumber + 1;
  for (let i = located.lineNumber + 1; i < lines.length; i += 1) {
    const candidate = lines[i]!;
    if (candidate.trim() === "") break;
    const candidateIndent = indentationWidth(/^([ \t]*)/.exec(candidate)![1]!);
    if (candidateIndent <= parentIndent) break;
    const existing = parseMemoryBacklinkChild(candidate, i);
    if (existing && existing.target.replace(/\.md$/i, "") === cleanTarget) {
      return Object.freeze({
        ok: true,
        changed: false,
        markdown,
        meta: Object.freeze({ insertedLineNumber: i }),
      });
    }
    insertAt = i + 1;
  }

  lines.splice(insertAt, 0, `${childIndent}- ⬆️ [[${cleanTarget}|${memoryTitle}]]`);
  return Object.freeze({
    ok: true,
    changed: true,
    markdown: lines.join(eol),
    meta: Object.freeze({ insertedLineNumber: insertAt }),
  });
}

/**
 * Patches managed YAML frontmatter keys (`title`, `type`, `state`, `date`, `project`, `source`,
 * `fingerprint`) inside an existing memory note while preserving custom user frontmatter
 * properties (`aliases`, `tags`, etc.), custom formatting, and existing line endings (`P2-1`).
 */
export function mergeMemoryNoteMarkdown(existing: string, entry: MemoryEntry): string {
  const eol = detectLineEnding(existing);
  const lines = existing.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") {
    return renderMemoryNoteMarkdown(entry).replace(/\n/g, eol);
  }
  let fmEnd = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") {
      fmEnd = i;
      break;
    }
  }
  if (fmEnd < 0) {
    return renderMemoryNoteMarkdown(entry).replace(/\n/g, eol);
  }

  const managedEntries: Array<readonly [string, string]> = [
    ["title", escapeYamlScalar(entry.title)],
    ["type", escapeYamlScalar(entry.type)],
    ["state", escapeYamlScalar(entry.state)],
    ["date", escapeYamlScalar(entry.date)],
    ...(entry.project ? [["project", escapeYamlScalar(entry.project)] as const] : []),
    ...(entry.sourceLink ? [["source", escapeYamlScalar(entry.sourceLink)] as const] : []),
    ["fingerprint", escapeYamlScalar(entry.fingerprint)],
  ];
  const managedMap = new Map(managedEntries);
  const seenManaged = new Set<string>();
  const nextFmLines: string[] = [lines[0]!];

  for (let i = 1; i < fmEnd; i += 1) {
    const line = lines[i]!;
    const match = /^([A-Za-z0-9_-]+)[ \t]*:(.*)$/.exec(line);
    if (match?.[1]) {
      const lower = match[1].toLowerCase();
      if (managedMap.has(lower)) {
        if (!seenManaged.has(lower)) {
          nextFmLines.push(`${lower}: ${managedMap.get(lower)!}`);
          seenManaged.add(lower);
        }
        // Skip any indented continuation lines of this managed key
        while (i + 1 < fmEnd && /^[ \t]+/.test(lines[i + 1]!)) {
          i += 1;
        }
        continue;
      }
    }
    nextFmLines.push(line);
  }

  for (const [key, value] of managedEntries) {
    if (!seenManaged.has(key)) {
      nextFmLines.push(`${key}: ${value}`);
    }
  }
  nextFmLines.push(lines[fmEnd]!);

  const existingParsed = parseMemoryNoteMarkdown(entry.path, existing);
  const bodyUnchanged =
    existingParsed !== undefined && existingParsed.body.trim() === entry.body.trim();
  const bodyLines = bodyUnchanged
    ? lines.slice(fmEnd + 1)
    : ["", `# ${entry.title}`, "", entry.body.trim(), ""];

  return [...nextFmLines, ...bodyLines].join(eol);
}

/**
 * Persists a single memory Markdown note under `<memoryFolder>/<slug>.md` via `BlockWriteQueue`.
 * When updating an existing note, patches managed frontmatter in place while preserving user fields.
 */
export async function saveMemoryNote(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  entry: MemoryEntry,
): Promise<boolean> {
  return queue.enqueue(entry.path, async () => {
    const existing = await port.read(entry.path);
    if (existing === undefined) {
      if (!port.create) return false;
      const content = renderMemoryNoteMarkdown(entry);
      const res = await port.create(entry.path, content);
      return res.ok;
    }
    const nextContent = mergeMemoryNoteMarkdown(existing, entry);
    if (existing === nextContent) return true;
    const res = await port.write(entry.path, existing, nextContent);
    return res.ok;
  });
}

/**
 * Ensures `记忆.base` exists when missing (`create-if-missing`), preserving any user-customized
 * Obsidian Bases views, filters, or columns once the file exists (`P2-1`).
 */
export async function ensureMemoryBaseFile(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  memoryFolder = "记忆",
  basePath = DEFAULT_MEMORY_BASE_FILENAME,
): Promise<boolean> {
  const content = renderMemoryBaseYaml(memoryFolder);
  return queue.enqueue(basePath, async () => {
    const existing = await port.read(basePath);
    if (existing !== undefined) return true;
    if (!port.create) return false;
    const res = await port.create(basePath, content);
    return res.ok;
  });
}

/**
 * Applies a human review decision (`有效` / `拒绝` / `已被替代`) to a memory note, updates `记忆.base`,
 * and on approval (`有效`) writes the idempotent backlink `⬆️ [[记忆/<slug>|<title>]]`
 * into the originating Daily Note task via `BlockWriteQueue`.
 */
export async function applyMemoryReviewDecision(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  entry: MemoryEntry,
  decision: Exclude<MemoryState, "待审阅">,
  options: Readonly<{ readonly memoryFolder?: string; readonly basePath?: string }> = {},
): Promise<Readonly<{
  readonly updated: MemoryEntry;
  readonly noteSaved: boolean;
  readonly baseUpdated: boolean;
  readonly backlinkOutcome?: BlockWriteOutcome<Readonly<{ readonly insertedLineNumber: number }>>;
}>> {
  const updated: MemoryEntry = Object.freeze({ ...entry, state: decision });
  const noteSaved = await saveMemoryNote(queue, port, updated);
  const baseUpdated = await ensureMemoryBaseFile(
    queue,
    port,
    options.memoryFolder ?? "记忆",
    options.basePath ?? DEFAULT_MEMORY_BASE_FILENAME,
  );

  let backlinkOutcome: BlockWriteOutcome<Readonly<{ readonly insertedLineNumber: number }>> | undefined;
  if (noteSaved && decision === "有效" && updated.sourceLink) {
    const parsedSource = parseSourceLinkRef(updated.sourceLink);
    if (parsedSource?.blockId) {
      const targetNoExt = updated.path.replace(/\.md$/i, "");
      backlinkOutcome = await queue.mutate(port, parsedSource.notePath, (current) =>
        insertMemoryBacklinkInMarkdown(
          current,
          { blockId: parsedSource.blockId! },
          targetNoExt,
          updated.title,
        ),
      );
    }
  }

  return Object.freeze({
    updated,
    noteSaved,
    baseUpdated,
    ...(backlinkOutcome ? { backlinkOutcome } : {}),
  });
}
