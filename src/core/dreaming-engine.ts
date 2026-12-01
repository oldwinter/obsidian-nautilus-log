import type { MemoryLookupPort } from "../agent-deck/dispatch/context-composer";
import { computeContentHash } from "../workspace/block-write-queue";
import { parseJournalDocumentCached } from "../workspace/journal-parser";
import { isPrivateNote, stripAiAutoLogSubtrees } from "../workspace/privacy-filter";
import type {
  JournalDocument,
  JournalTaskNode,
  MemoryEntry,
  MemoryState,
  MemoryType,
} from "./v2-types";

const INLINE_PRIVATE_TAG_RE = /(?:^|\s)#private(?:\s|$)/i;

export const MAX_DREAMING_INJECTED_MEMORIES = 5;

export interface DreamingSourceNote {
  readonly path: string;
  readonly date: string;
  readonly content: string;
}

export interface DreamingDistillOptions {
  readonly existingMemories?: readonly MemoryEntry[];
  readonly rejectedFingerprints?: ReadonlySet<string>;
  readonly memoryFolder?: string;
  readonly excludeGlobs?: readonly string[];
  readonly parsedDocs?: ReadonlyMap<string, JournalDocument>;
}

export interface DreamingDistillResult {
  readonly candidates: readonly MemoryEntry[];
  readonly skippedPrivateNotes: number;
  readonly skippedRejectedCount: number;
  readonly skippedDuplicateCount: number;
}

export type MemoryHealthIssueKind =
  | "missing-source"
  | "pending-review"
  | "duplicate"
  | "superseded-conflict";

export interface MemoryHealthIssue {
  readonly kind: MemoryHealthIssueKind;
  readonly memoryPath: string;
  readonly title: string;
  readonly detail: string;
  readonly sourceLink?: string;
}

export interface MemoryHealthReport {
  readonly totalMemories: number;
  readonly validCount: number;
  readonly pendingCount: number;
  readonly rejectedCount: number;
  readonly supersededCount: number;
  readonly issues: readonly MemoryHealthIssue[];
}

function normalizeForFingerprint(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s\u3000]+/g, " ")
    .replace(/[^\p{L}\p{N} ]+/gu, "")
    .trim();
}

export function computeMemoryFingerprint(type: MemoryType, statement: string, project?: string): string {
  const norm = `${type}|${(project ?? "").toLowerCase().trim()}|${normalizeForFingerprint(statement)}`;
  return computeContentHash(norm);
}

export function slugifyMemoryTitle(title: string, fingerprint: string): string {
  const base = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  return `${base || "memory"}-${fingerprint.slice(0, 6)}`;
}

function classifyMemoryType(text: string): MemoryType {
  if (/(?:偏好|习惯|prefer|always use|风格|不要|禁止|务必)/i.test(text)) return "偏好";
  if (/(?:端口|路径|版本|配置|endpoint|schema|协议|位于|默认)/i.test(text)) return "事实";
  if (/(?:规律|似乎|可能|待验证|假设|observe|hypothesis)/i.test(text)) return "待验证规律";
  return "项目经验";
}

function formatSourceLink(notePath: string, blockId?: string): string {
  const noExt = notePath.replace(/\.md$/i, "");
  return blockId ? `[[${noExt}#^${blockId}]]` : `[[${noExt}]]`;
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
 * Distills candidate memories (`state: 待审阅`) from Daily Notes:
 * - Confirmed AI task rounds (`DONE` / `TOREVIEW` with conclusions)
 * - Q&A decisions (`❓ ...` + `✍️ 答: ...`)
 * - Completed priority tasks with durable takeaways
 *
 * Strictly filters out `private: true` / `#private` notes and suppresses any fingerprint
 * already existing or previously rejected (`state === "拒绝"`).
 */
export function distillMemoriesFromNotes(
  notes: readonly DreamingSourceNote[],
  options: DreamingDistillOptions = {},
): DreamingDistillResult {
  const memoryFolder = (options.memoryFolder ?? "记忆").replace(/\/+$/, "");
  const existing = options.existingMemories ?? [];

  const knownFingerprints = new Set<string>();
  const rejectedFingerprints = new Set<string>(options.rejectedFingerprints ?? []);
  for (const entry of existing) {
    knownFingerprints.add(entry.fingerprint);
    if (entry.state === "拒绝") rejectedFingerprints.add(entry.fingerprint);
  }

  const candidates: MemoryEntry[] = [];
  let skippedPrivateNotes = 0;
  let skippedRejectedCount = 0;
  let skippedDuplicateCount = 0;

  const tryAddCandidate = (params: {
    readonly title: string;
    readonly body: string;
    readonly type: MemoryType;
    readonly date: string;
    readonly project?: string;
    readonly sourceLink: string;
  }): void => {
    const cleanTitle = params.title.trim().slice(0, 72);
    const cleanBody = params.body.trim();
    if (cleanTitle.length < 4 || cleanBody.length < 4) return;
    const fingerprint = computeMemoryFingerprint(params.type, cleanBody, params.project);

    if (rejectedFingerprints.has(fingerprint)) {
      skippedRejectedCount += 1;
      return;
    }
    if (knownFingerprints.has(fingerprint)) {
      skippedDuplicateCount += 1;
      return;
    }
    knownFingerprints.add(fingerprint);

    const slug = slugifyMemoryTitle(cleanTitle, fingerprint);
    candidates.push(
      Object.freeze({
        slug,
        path: `${memoryFolder}/${slug}.md`,
        title: cleanTitle,
        type: params.type,
        state: "待审阅" as MemoryState,
        date: params.date,
        ...(params.project ? { project: params.project } : {}),
        sourceLink: params.sourceLink,
        body: cleanBody,
        fingerprint,
      }),
    );
  };

  for (const note of notes) {
    if (isPrivateNote(note.path, note.content, options.excludeGlobs)) {
      skippedPrivateNotes += 1;
      continue;
    }
    const doc = options.parsedDocs?.get(note.path) ?? parseJournalDocumentCached(note.path, note.content);
    walkTasks(doc.tasks, (task) => {
      // Skip any task explicitly tagged `#private` inline
      if (task.rawFirstLine.includes("#") && INLINE_PRIVATE_TAG_RE.test(task.rawFirstLine)) return;
      const project = task.projectLinks[0];
      const sourceLink = formatSourceLink(note.path, task.blockId);

      // 1. Confirmed / completed AI rounds with durable conclusions (especially pinned rounds)
      if (task.status === "DONE" || task.status === "TOREVIEW") {
        for (const round of task.rounds) {
          if (!round.conclusion || round.conclusion.trim().length < 6) continue;
          const statement = `${task.title}：${round.conclusion.trim()}`;
          tryAddCandidate({
            title: round.pinned ? `关键经验：${task.title}` : `${task.title}（${round.conclusion.slice(0, 24)}）`,
            body: statement,
            type: classifyMemoryType(statement),
            date: note.date,
            ...(project ? { project } : {}),
            sourceLink,
          });
        }
      }

      // 2. Q&A human resolutions (`❓` + `✍️ 答:`)
      if (task.questions.length > 0 && task.answers.length > 0) {
        for (let qi = 0; qi < task.questions.length; qi += 1) {
          const q = task.questions[qi]!;
          const nextQLine = task.questions[qi + 1]?.lineNumber ?? Number.POSITIVE_INFINITY;
          const ans = task.answers.find((a) => a.lineNumber > q.lineNumber && a.lineNumber < nextQLine);
          if (!ans) continue;
          const statement = `决策（${q.question}）：${ans.answer}`;
          tryAddCandidate({
            title: `决策：${task.title}`,
            body: statement,
            type: classifyMemoryType(`${q.question} ${ans.answer}`),
            date: note.date,
            ...(project ? { project } : {}),
            sourceLink,
          });
        }
      }

      // 3. Completed high-priority `[#A]` tasks without AI rounds (manual insights)
      if (
        task.status === "DONE"
        && task.priority === "A"
        && task.rounds.length === 0
        && task.questions.length === 0
      ) {
        const cleanBody = stripAiAutoLogSubtrees(task.title).trim();
        if (cleanBody.length >= 6) {
          tryAddCandidate({
            title: cleanBody,
            body: cleanBody,
            type: classifyMemoryType(cleanBody),
            date: note.date,
            ...(project ? { project } : {}),
            sourceLink,
          });
        }
      }
    });
  }

  return Object.freeze({
    candidates: Object.freeze(candidates),
    skippedPrivateNotes,
    skippedRejectedCount,
    skippedDuplicateCount,
  });
}

function tokenizeQuery(raw: string): readonly string[] {
  const lowered = raw.toLowerCase();
  const words = lowered
    .split(/[\s,.;:!?/\\()[\]{}"'`，。；：！？（）【】、]+/)
    .filter((w) => w.length >= 2);
  // Also generate 2-char CJK bigrams for accurate Chinese keyword scoring
  const cjkBigrams: string[] = [];
  const cjkRuns = lowered.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      cjkBigrams.push(run.slice(i, i + 2));
    }
  }
  return Object.freeze([...new Set([...words, ...cjkBigrams])]);
}

/**
 * Ranks `state === "有效"` memories by project attribution and keyword/bigram overlap,
 * returning at most Top 5 relevant entries for Context Composer injection (`M14`).
 */
export function rankRelevantMemories(
  memories: readonly MemoryEntry[],
  query: string,
  projectName?: string,
  limit = MAX_DREAMING_INJECTED_MEMORIES,
): readonly MemoryEntry[] {
  const validOnly = memories.filter((m) => m.state === "有效");
  if (validOnly.length === 0) return Object.freeze([]);

  const tokens = tokenizeQuery(query);
  const projectLower = projectName?.trim().toLowerCase();
  const cap = Math.min(MAX_DREAMING_INJECTED_MEMORIES, Math.max(1, limit));

  const scored = validOnly.map((entry) => {
    let score = 0;
    if (projectLower && entry.project && entry.project.toLowerCase() === projectLower) {
      score += 12;
    } else if (projectLower && entry.project && entry.project.toLowerCase().includes(projectLower)) {
      score += 8;
    }
    const titleLower = entry.title.toLowerCase();
    const bodyLower = entry.body.toLowerCase();
    for (const token of tokens) {
      if (titleLower.includes(token)) score += 3;
      else if (bodyLower.includes(token)) score += 1.5;
    }
    return { entry, score };
  });

  return Object.freeze(
    scored
      .filter((item) => item.score > 0 || tokens.length === 0)
      .sort((a, b) => b.score - a.score || b.entry.date.localeCompare(a.entry.date) || a.entry.slug.localeCompare(b.entry.slug))
      .slice(0, cap)
      .map((item) => item.entry),
  );
}

/**
 * Adapter plugging the Dreaming 2.0 memory store directly into Wave 3's `MemoryLookupPort`.
 */
export function createDreamingMemoryLookup(
  loadMemories: () => Promise<readonly MemoryEntry[]> | readonly MemoryEntry[],
): MemoryLookupPort {
  return Object.freeze({
    async findRelevantMemories(
      query: string,
      projectName?: string,
      limit = MAX_DREAMING_INJECTED_MEMORIES,
    ): Promise<readonly MemoryEntry[]> {
      const all = await loadMemories();
      return rankRelevantMemories(all, query, projectName, limit);
    },
  });
}

function extractSourceNoteTarget(sourceLink: string): string {
  const match = /\[\[([^\]|#]+)/.exec(sourceLink);
  return (match?.[1] ?? sourceLink).trim();
}

/**
 * Runs a structural health audit over all stored memories (`Memory: 健康检查`):
 * - Missing / broken `source` wikilinks
 * - Unreviewed pending memories (`待审阅`)
 * - Duplicate fingerprints or normalized titles
 * - Active conflicts where an identical normalized title is both `有效` and `已被替代`
 */
export function runMemoryHealthCheck(
  memories: readonly MemoryEntry[],
  existingNotePaths: ReadonlySet<string>,
): MemoryHealthReport {
  const normalizedPaths = new Set<string>();
  for (const p of existingNotePaths) {
    normalizedPaths.add(p.toLowerCase());
    normalizedPaths.add(p.replace(/\.md$/i, "").toLowerCase());
  }

  const issues: MemoryHealthIssue[] = [];
  const byFingerprint = new Map<string, MemoryEntry[]>();
  const byTitle = new Map<string, MemoryEntry[]>();

  let validCount = 0;
  let pendingCount = 0;
  let rejectedCount = 0;
  let supersededCount = 0;

  for (const mem of memories) {
    if (mem.state === "有效") validCount += 1;
    else if (mem.state === "待审阅") pendingCount += 1;
    else if (mem.state === "拒绝") rejectedCount += 1;
    else supersededCount += 1;

    // Pending review
    if (mem.state === "待审阅") {
      issues.push(
        Object.freeze({
          kind: "pending-review",
          memoryPath: mem.path,
          title: mem.title,
          detail: "记忆尚未审阅，确认后才会注入上下文",
          ...(mem.sourceLink ? { sourceLink: mem.sourceLink } : {}),
        }),
      );
    }

    // Missing / broken source link
    if (!mem.sourceLink) {
      issues.push(
        Object.freeze({
          kind: "missing-source",
          memoryPath: mem.path,
          title: mem.title,
          detail: "缺少来源链接（source）",
        }),
      );
    } else {
      const target = extractSourceNoteTarget(mem.sourceLink).toLowerCase();
      if (target && !normalizedPaths.has(target) && !normalizedPaths.has(`${target}.md`)) {
        issues.push(
          Object.freeze({
            kind: "missing-source",
            memoryPath: mem.path,
            title: mem.title,
            detail: `来源笔记不存在：${mem.sourceLink}`,
            sourceLink: mem.sourceLink,
          }),
        );
      }
    }

    const fpList = byFingerprint.get(mem.fingerprint) ?? [];
    fpList.push(mem);
    byFingerprint.set(mem.fingerprint, fpList);

    const normTitle = normalizeForFingerprint(mem.title);
    const titleList = byTitle.get(normTitle) ?? [];
    titleList.push(mem);
    byTitle.set(normTitle, titleList);
  }

  for (const [fp, list] of byFingerprint.entries()) {
    if (list.length > 1) {
      for (const mem of list.slice(1)) {
        issues.push(
          Object.freeze({
            kind: "duplicate",
            memoryPath: mem.path,
            title: mem.title,
            detail: `与 ${list[0]!.path} 指纹重复 (${fp.slice(0, 8)})`,
            ...(mem.sourceLink ? { sourceLink: mem.sourceLink } : {}),
          }),
        );
      }
    }
  }

  for (const list of byTitle.values()) {
    if (list.length < 2) continue;
    const hasValid = list.some((m) => m.state === "有效");
    const hasSuperseded = list.some((m) => m.state === "已被替代");
    if (hasValid && hasSuperseded) {
      const validEntry = list.find((m) => m.state === "有效")!;
      issues.push(
        Object.freeze({
          kind: "superseded-conflict",
          memoryPath: validEntry.path,
          title: validEntry.title,
          detail: "存在同名「有效」与「已被替代」条目，请确认保留最新版本",
          ...(validEntry.sourceLink ? { sourceLink: validEntry.sourceLink } : {}),
        }),
      );
    }
  }

  return Object.freeze({
    totalMemories: memories.length,
    validCount,
    pendingCount,
    rejectedCount,
    supersededCount,
    issues: Object.freeze(issues),
  });
}
