import { indentationWidth, parseV2ListLine } from "../core/grammar-v2";

export interface CandidateContextNote {
  readonly path: string;
  readonly content: string;
}

export interface PrivacyFilterOptions {
  readonly excludeGlobs?: readonly string[];
  readonly stripAiSubtrees?: boolean;
}

export interface FilteredContextNote {
  readonly path: string;
  readonly content: string;
}

export interface PrivacyFilterResult {
  readonly allowedNotes: readonly FilteredContextNote[];
  readonly skippedPrivateCount: number;
  readonly skippedPaths: readonly string[];
}

const PRIVATE_FRONTMATTER_RE = /^[ \t]*private[ \t]*:[ \t]*true[ \t]*$/im;
const PRIVATE_TAG_RE = /(?:^|[\s,(（])#private(?=$|[\s,.)），。；;])/i;
const PRIVATE_BLOCK_MARKER_RE = /<!--\s*(?:private|spiral-day:private|encrypted)\s*-->|%%[ \t]*private[ \t]*%%/i;
const AI_CHILD_MARKER_RE =
  /^[ \t]*[-+*][ \t]+(?:🔗|❓|✍️|⬆️|🤖|…[ \t]+已折叠|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,2}[ \t])/;

function extractFrontmatter(content: string): string {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return "";
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") {
      return lines.slice(1, i).join("\n");
    }
  }
  return "";
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .trim()
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**/", "(?:.*/)?")
    .replaceAll("**", ".*")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", ".");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesAnyGlob(notePath: string, globs: readonly string[]): boolean {
  const normalized = notePath.replaceAll("\\", "/").replace(/^\/+/, "");
  return globs.some((g) => g.trim().length > 0 && globToRegExp(g).test(normalized));
}

/**
 * Checks whether a Markdown note must be excluded by the hard privacy gate.
 */
export function isPrivateNote(
  notePath: string,
  content: string,
  excludeGlobs: readonly string[] = [],
): boolean {
  if (matchesAnyGlob(notePath, excludeGlobs)) return true;
  const fm = extractFrontmatter(content);
  if (fm && PRIVATE_FRONTMATTER_RE.test(fm)) return true;
  if (PRIVATE_BLOCK_MARKER_RE.test(content)) return true;

  // Scan body outside code fences for `#private`
  const lines = content.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  for (const line of lines) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence[1]![0]!;
      } else if (fence[1]![0] === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;
    if (PRIVATE_TAG_RE.test(line)) return true;
  }
  return false;
}

/**
 * Strips AI auto-logged child subtrees (`🔗`, `①`, `🤖`, `❓`, `✍️`, `⬆️`) from human context notes
 * so dispatched prompts contain clean human intent without stale AI log echo.
 */
export function stripAiAutoLogSubtrees(content: string): string {
  const lines = content.split(/\r?\n/);
  const kept: string[] = [];
  let skipIndent: number | null = null;

  for (const line of lines) {
    if (line.trim() === "") {
      skipIndent = null;
      kept.push(line);
      continue;
    }
    const indent = indentationWidth(/^([ \t]*)/.exec(line)![1]!);
    if (skipIndent !== null) {
      if (indent > skipIndent) continue;
      skipIndent = null;
    }
    if (AI_CHILD_MARKER_RE.test(line)) {
      skipIndent = indent;
      continue;
    }
    // Also skip tasks solely created as auto-logged mirror/archive summaries if requested?
    // Keep human tasks intact, stripping only AI auto-log child records.
    const parsed = parseV2ListLine(line);
    if (parsed && parsed.indent > 0 && line.includes("agent-deck://")) {
      skipIndent = indent;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

/**
 * Hard privacy filter for context composition before any Agent dispatch.
 */
export function filterContextNotesForPrivacy(
  notes: readonly CandidateContextNote[],
  options: PrivacyFilterOptions = {},
): PrivacyFilterResult {
  const excludeGlobs = options.excludeGlobs ?? [];
  const stripAi = options.stripAiSubtrees ?? true;
  const allowed: FilteredContextNote[] = [];
  const skippedPaths: string[] = [];

  for (const note of notes) {
    if (isPrivateNote(note.path, note.content, excludeGlobs)) {
      skippedPaths.push(note.path);
      continue;
    }
    const cleaned = stripAi ? stripAiAutoLogSubtrees(note.content) : note.content;
    allowed.push(Object.freeze({ path: note.path, content: cleaned }));
  }

  return Object.freeze({
    allowedNotes: Object.freeze(allowed),
    skippedPrivateCount: skippedPaths.length,
    skippedPaths: Object.freeze(skippedPaths),
  });
}
