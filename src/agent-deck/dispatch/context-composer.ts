import {
  indentationWidth,
  parseConclusionChild,
  parseV2ListLine,
  parseWikiLinks,
} from "../../core/grammar-v2";
import { redactText } from "../../core/redactor";
import type { JournalTaskNode, MemoryEntry } from "../../core/v2-types";
import { parseJournalDocument } from "../../workspace/journal-parser";
import {
  filterContextNotesForPrivacy,
  isAiChildMarkerLine,
  isNoteLevelPrivate,
  isPrivateLine,
  isPrivateNote,
  type CandidateContextNote,
} from "../../workspace/privacy-filter";

export const MAX_INJECTED_MEMORIES = 5;
export const MAX_PARENT_CONTEXT_CHARS = 2_400;
export const MAX_PARENT_CONTEXT_BLOCKS = 16;

export type ParentContextBlockKind = "note" | "conclusion" | "session";

export interface ParentContextBlock {
  readonly kind: ParentContextBlockKind;
  readonly label: string;
  readonly content: string;
}

export interface VaultNoteLookupPort {
  readNoteByLink(linkTarget: string): Promise<Readonly<{ path: string; content: string }> | undefined>;
  listNotesInFolder?(folder: string): Promise<readonly Readonly<{ path: string; content: string }>[]>;
}

export interface MemoryLookupPort {
  findRelevantMemories(
    query: string,
    projectName?: string,
    limit?: number,
  ): Promise<readonly MemoryEntry[]>;
}

export interface MountedSkill {
  readonly link: string;
  readonly path: string;
  readonly title: string;
  readonly body: string;
}

export interface ComposedDispatchContext {
  readonly taskTitle: string;
  readonly taskLineNumber: number;
  readonly sourcePath: string;
  readonly blockId?: string;
  readonly projectName?: string;
  readonly resolvedCwd?: string;
  readonly parentBreadcrumbs: readonly string[];
  readonly parentContextBlocks?: readonly ParentContextBlock[];
  readonly childBlocks: readonly string[];
  readonly inlineProgressHint?: string;
  readonly mountedSkills: readonly MountedSkill[];
  readonly injectedMemories: readonly MemoryEntry[];
  readonly referencedNotes: readonly Readonly<{ path: string; excerpt: string }>[];
  readonly skippedPrivateCount: number;
  readonly skippedPrivatePaths: readonly string[];
}

export interface ContextComposerOptions {
  readonly vault: VaultNoteLookupPort;
  readonly memoryLookup?: MemoryLookupPort;
  readonly projectPathMap?: Readonly<Record<string, string>>;
  readonly recentProjectPaths?: readonly string[];
  readonly memoryFolder?: string;
  readonly excludeGlobs?: readonly string[];
  readonly maxExcerptChars?: number;
}

function parseFrontmatterField(content: string, keys: readonly string[]): string | undefined {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return undefined;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line === "---" || line === "...") break;
    const match = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.+?)[ \t]*$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    if (keys.includes(match[1].toLowerCase())) {
      return match[2].replace(/^["']|["']$/g, "").trim();
    }
  }
  return undefined;
}

function stripFrontmatterBody(content: string): string {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return content.trim();
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") {
      return lines.slice(i + 1).join("\n").trim();
    }
  }
  return content.trim();
}

function findTaskWithAncestors(
  tasks: readonly JournalTaskNode[],
  predicate: (task: JournalTaskNode) => boolean,
  ancestors: readonly JournalTaskNode[] = [],
): Readonly<{ task: JournalTaskNode; ancestors: readonly JournalTaskNode[] }> | undefined {
  for (const task of tasks) {
    if (predicate(task)) return Object.freeze({ task, ancestors });
    if (task.children.length > 0) {
      const nested = findTaskWithAncestors(task.children, predicate, [...ancestors, task]);
      if (nested) return nested;
    }
  }
  return undefined;
}

function parseDefaultMemoryNote(path: string, content: string): MemoryEntry | undefined {
  if (isPrivateNote(path, content)) return undefined;
  const stateRaw = parseFrontmatterField(content, ["state", "status", "状态"])?.toLowerCase();
  const isValid = stateRaw === "valid" || stateRaw === "有效" || stateRaw === "approved";
  if (!isValid) return undefined;
  const title =
    parseFrontmatterField(content, ["title", "标题"])
    ?? path.split("/").pop()?.replace(/\.md$/i, "")
    ?? path;
  const project = parseFrontmatterField(content, ["project", "项目"]);
  const sourceLink = parseFrontmatterField(content, ["source", "source_link", "来源"]);
  const date = parseFrontmatterField(content, ["date", "日期"]) ?? "";
  const typeRaw = parseFrontmatterField(content, ["type", "类型"]);
  const type: MemoryEntry["type"] =
    typeRaw === "事实" || typeRaw === "偏好" || typeRaw === "待验证规律" ? typeRaw : "项目经验";
  const body = stripFrontmatterBody(content);
  const slug = path.split("/").pop()?.replace(/\.md$/i, "") ?? path;

  return Object.freeze({
    slug,
    path,
    title,
    type,
    state: "有效",
    date,
    ...(project ? { project } : {}),
    ...(sourceLink ? { sourceLink } : {}),
    body,
    fingerprint: `${slug}:${title.toLowerCase()}`,
  });
}

function scoreMemoryRelevance(entry: MemoryEntry, queryTokens: readonly string[], projectName?: string): number {
  let score = 0;
  if (projectName && entry.project && entry.project.toLowerCase().includes(projectName.toLowerCase())) {
    score += 10;
  }
  const haystack = `${entry.title}\n${entry.body}`.toLowerCase();
  for (const token of queryTokens) {
    if (token.length >= 2 && haystack.includes(token)) score += 2;
  }
  return score;
}

/**
 * Default memory reader scanning `记忆/*.md` with `state: valid` / `状态: 有效`
 * (Wave 4 Dreaming engine plugs directly into the same `MemoryLookupPort`).
 */
export function createVaultMemoryLookup(
  vault: VaultNoteLookupPort,
  memoryFolder = "记忆",
): MemoryLookupPort {
  return Object.freeze({
    async findRelevantMemories(
      query: string,
      projectName?: string,
      limit = MAX_INJECTED_MEMORIES,
    ): Promise<readonly MemoryEntry[]> {
      if (!vault.listNotesInFolder) return Object.freeze([]);
      const notes = await vault.listNotesInFolder(memoryFolder);
      const tokens = query
        .toLowerCase()
        .split(/[\s,.;:!?/\\()[\]{}，。；：！？（）【】]+/)
        .filter((t) => t.length >= 2);
      const parsed = notes
        .map((n) => parseDefaultMemoryNote(n.path, n.content))
        .filter((e): e is MemoryEntry => e !== undefined);
      const ranked = parsed
        .map((entry) => ({ entry, score: scoreMemoryRelevance(entry, tokens, projectName) }))
        .filter((item) => item.score > 0 || !projectName)
        .sort((a, b) => b.score - a.score || b.entry.date.localeCompare(a.entry.date))
        .slice(0, Math.min(MAX_INJECTED_MEMORIES, Math.max(1, limit)))
        .map((item) => item.entry);
      return Object.freeze(ranked);
    },
  });
}

/**
 * Composes rich, privacy-filtered context for dispatching a Daily Note task to an Agent:
 * - Project auto-detection (`[[Project]]` frontmatter `cwd`/`repo_path`/`workspace`, settings map, recent fallback)
 * - Parent-child breadcrumb inheritance & child block capture
 * - Skill mounting (`[[技能/...]]` / `[[skills/...]]`)
 * - Up to 5 relevant `state: valid` memories
 * - Explicit manual inline progress continuation hints (`25%`, `1/3`, `一半`)
 */
export async function composeDispatchContext(
  sourcePath: string,
  markdown: string,
  targetLineNumber: number,
  options: ContextComposerOptions,
): Promise<ComposedDispatchContext> {
  const doc = parseJournalDocument(sourcePath, markdown);
  const found = findTaskWithAncestors(doc.tasks, (task) => task.lineNumber === targetLineNumber);
  const lines = markdown.split(/\r?\n/);
  const fallbackRawLine = lines[targetLineNumber] ?? "";

  const task = found?.task;
  const ancestors = found?.ancestors ?? [];
  const sourceIsPrivate =
    isNoteLevelPrivate(sourcePath, markdown, options.excludeGlobs)
    || isPrivateLine(fallbackRawLine)
    || ancestors.some((a) => isPrivateLine(a.rawFirstLine));
  const rawTaskTitle = task?.title ?? fallbackRawLine.replace(/^[ \t]*[-+*][ \t]+/, "").trim();
  const taskTitle = sourceIsPrivate ? redactText(rawTaskTitle) : rawTaskTitle;
  const parentBreadcrumbs = sourceIsPrivate ? [] : ancestors.map((a) => a.title);

  // Gather direct child prose/subtasks from raw markdown beneath the target task,
  // stripping AI auto-logged subtrees (①..⑳, #1..#9999, ⏱, 🔗, ❓, ✍️, ⬆️, 🤖, … 已折叠) and #private bullets.
  const childBlocks: string[] = [];
  let extraPrivateSkips = sourceIsPrivate ? 1 : 0;
  const extraSkippedPaths: string[] = sourceIsPrivate ? [sourcePath] : [];

  if (!sourceIsPrivate && task && task.endLineNumber > task.lineNumber) {
    let skipIndent: number | null = null;
    for (let i = task.lineNumber + 1; i <= task.endLineNumber; i += 1) {
      const childLine = lines[i]!;
      if (childLine.trim().length === 0) {
        continue;
      }
      const indent = indentationWidth(/^([ \t]*)/.exec(childLine)![1]!);
      if (skipIndent !== null) {
        if (indent > skipIndent) continue;
        skipIndent = null;
      }
      if (isAiChildMarkerLine(childLine) || childLine.includes("agent-deck://")) {
        skipIndent = indent;
        continue;
      }
      if (isPrivateLine(childLine)) {
        skipIndent = indent;
        extraPrivateSkips += 1;
        continue;
      }
      childBlocks.push(childLine.trim());
    }
  }

  // Rich subtask parent context: bounded, non-private ancestor notes, latest round conclusions,
  // and linked parent sessions (never leaks `#private` lines or subtrees).
  const parentContextBlocks: ParentContextBlock[] = [];
  let parentContextChars = 0;
  const pushParentBlock = (block: ParentContextBlock): boolean => {
    if (parentContextBlocks.length >= MAX_PARENT_CONTEXT_BLOCKS) return false;
    const content =
      block.content.length > MAX_PARENT_CONTEXT_CHARS
        ? `${block.content.slice(0, MAX_PARENT_CONTEXT_CHARS - 1)}…`
        : block.content;
    const cost = content.length + block.label.length + 8;
    if (parentContextBlocks.length > 0 && parentContextChars + cost > MAX_PARENT_CONTEXT_CHARS) {
      return false;
    }
    parentContextBlocks.push(Object.freeze({ ...block, content }));
    parentContextChars += cost;
    return true;
  };

  if (!sourceIsPrivate && task && task.indent > 0 && ancestors.length > 0) {
    for (const ancestor of ancestors) {
      if (isPrivateLine(ancestor.rawFirstLine)) continue;
      const label = ancestor.title;

      let skipIndent: number | null = null;
      for (let i = ancestor.lineNumber + 1; i <= ancestor.endLineNumber; i += 1) {
        const line = lines[i]!;
        if (line.trim().length === 0) continue;
        const indent = indentationWidth(/^([ \t]*)/.exec(line)![1]!);
        if (skipIndent !== null) {
          if (indent > skipIndent) continue;
          skipIndent = null;
        }
        const parsedBullet = parseV2ListLine(line);
        const isStructuredTaskLine =
          parsedBullet !== undefined && (parsedBullet.status !== undefined || parsedBullet.isCheckbox);
        if (
          isPrivateLine(line)
          || isAiChildMarkerLine(line)
          || parseConclusionChild(line, i) !== undefined
          || isStructuredTaskLine
        ) {
          skipIndent = indent;
          continue;
        }
        const content = line.trim().replace(/^[-+*][ \t]+/, "");
        if (content.length > 0 && !pushParentBlock({ kind: "note", label, content })) break;
      }

      const conclusions = [
        ...ancestor.rounds.map((round) => ({ lineNumber: round.lineNumber, text: round.conclusion })),
        ...(ancestor.conclusions ?? []).map((conclusion) => ({
          lineNumber: conclusion.lineNumber,
          text: conclusion.summary,
        })),
      ]
        .filter((entry) => entry.text.trim().length > 0)
        .sort((a, b) => a.lineNumber - b.lineNumber)
        .slice(-2);
      for (const conclusion of conclusions) {
        pushParentBlock({ kind: "conclusion", label, content: conclusion.text.trim() });
      }

      for (const link of ancestor.sessionLinks.slice(0, 2)) {
        pushParentBlock({
          kind: "session",
          label,
          content: `${link.label}${link.sessionId ? ` · ${link.sessionId}` : ""}`,
        });
      }
    }
  }

  // Combine project & skill wikilinks across task + ancestors (withheld when source note is private)
  const allLinksRaw = sourceIsPrivate
    ? ""
    : [
        ...(task ? [task.rawFirstLine] : [fallbackRawLine]),
        ...ancestors.map((a) => a.rawFirstLine),
        ...childBlocks,
      ].join("\n");
  const { projectLinks, skillLinks } = parseWikiLinks(allLinksRaw);
  // Also catch `[[skills/...]]` English skill path convention
  const extraSkillLinks = projectLinks.filter((l) => /^skills\//i.test(l));
  const pureProjectLinks = projectLinks.filter((l) => !/^skills\//i.test(l));
  const combinedSkills = [...new Set([...skillLinks, ...extraSkillLinks])];

  // Auto-detect project & cwd
  let projectName: string | undefined = pureProjectLinks[0];
  let resolvedCwd: string | undefined;
  const candidateNotes: CandidateContextNote[] = [];

  for (const link of pureProjectLinks) {
    const note = await options.vault.readNoteByLink(link);
    if (!note) continue;
    candidateNotes.push({ path: note.path, content: note.content });
    if (!resolvedCwd && !isPrivateNote(note.path, note.content, options.excludeGlobs)) {
      const fmCwd = parseFrontmatterField(note.content, ["cwd", "repo_path", "workspace", "path"]);
      if (fmCwd) {
        resolvedCwd = fmCwd;
        projectName = link;
      }
    }
  }

  if (!resolvedCwd && projectName && options.projectPathMap?.[projectName]) {
    resolvedCwd = options.projectPathMap[projectName];
  }
  if (!resolvedCwd && options.recentProjectPaths && options.recentProjectPaths.length > 0) {
    resolvedCwd = options.recentProjectPaths[0];
  }

  // Filter referenced project notes through hard privacy gate
  const privacy = filterContextNotesForPrivacy(candidateNotes, {
    ...(options.excludeGlobs ? { excludeGlobs: options.excludeGlobs } : {}),
    stripAiSubtrees: true,
  });
  const maxExcerpt = options.maxExcerptChars ?? 800;
  const referencedNotes = privacy.allowedNotes.map((n) => {
    const body = redactText(stripFrontmatterBody(n.content));
    return Object.freeze({
      path: n.path,
      excerpt: body.length > maxExcerpt ? `${body.slice(0, maxExcerpt - 1)}…` : body,
    });
  });

  // Mount skills (also respecting privacy gate + secret redaction!)
  const mountedSkills: MountedSkill[] = [];
  for (const skillLink of combinedSkills) {
    const note = await options.vault.readNoteByLink(skillLink);
    if (!note) continue;
    if (isPrivateNote(note.path, note.content, options.excludeGlobs)) {
      extraPrivateSkips += 1;
      extraSkippedPaths.push(note.path);
      continue;
    }
    mountedSkills.push(
      Object.freeze({
        link: skillLink,
        path: note.path,
        title: skillLink.split("/").pop() ?? skillLink,
        body: redactText(stripFrontmatterBody(note.content)),
      }),
    );
  }

  // Inject relevant memories (up to 5; never inject private memories & redact secrets)
  const memoryLookup =
    options.memoryLookup ?? createVaultMemoryLookup(options.vault, options.memoryFolder ?? "记忆");
  const rawMemories = await memoryLookup.findRelevantMemories(
    `${taskTitle} ${parentBreadcrumbs.join(" ")} ${childBlocks.join(" ")}`,
    projectName,
    MAX_INJECTED_MEMORIES,
  );
  const injectedMemories = rawMemories
    .filter((mem) => !isPrivateNote(mem.path, mem.body, options.excludeGlobs))
    .map((mem) => Object.freeze({ ...mem, body: redactText(mem.body) }));

  // Explicit continuation hint for manual inline progress (`25%`, `1/3`, `一半`)
  const inlineProgressHint = task?.inlineProgress
    ? `当前已有进度标记「${task.inlineProgress.rawText}」（约 ${task.inlineProgress.percent}%），请直接在此基础上续做，不要从头重复已完成部分。`
    : undefined;

  return Object.freeze({
    taskTitle,
    taskLineNumber: targetLineNumber,
    sourcePath,
    ...(task?.blockId ? { blockId: task.blockId } : {}),
    ...(projectName ? { projectName } : {}),
    ...(resolvedCwd ? { resolvedCwd } : {}),
    parentBreadcrumbs: Object.freeze(parentBreadcrumbs),
    parentContextBlocks: Object.freeze(parentContextBlocks),
    childBlocks: Object.freeze(childBlocks),
    ...(inlineProgressHint ? { inlineProgressHint } : {}),
    mountedSkills: Object.freeze(mountedSkills),
    injectedMemories: Object.freeze(injectedMemories.slice(0, MAX_INJECTED_MEMORIES)),
    referencedNotes: Object.freeze(referencedNotes),
    skippedPrivateCount: privacy.skippedPrivateCount + extraPrivateSkips,
    skippedPrivatePaths: Object.freeze([...privacy.skippedPaths, ...extraSkippedPaths]),
  });
}
