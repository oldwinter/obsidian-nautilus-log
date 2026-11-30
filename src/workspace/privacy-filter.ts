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

const PRIVATE_FRONTMATTER_RE = /^[ \t]*private[ \t]*:[ \t]*true(?=[ \t]*(?:#.*)?$)/im;
const PRIVATE_TAG_VALUE_RE = /^#?private(?:\/.+)?$/i;
const PRIVATE_TAG_RE = /(?:^|[\s,(（])#private(?:\/[^\s,.)），。；;]+)?(?=$|[\s,.)），。；;])/i;
const PRIVATE_BLOCK_MARKER_RE = /<!--\s*(?:private|spiral-day:private|encrypted)\s*-->|%%[ \t]*private[ \t]*%%/i;
const AI_CHILD_MARKER_RE =
  /^[ \t]*[-+*][ \t]+(?:🔗|❓|✍️|⬆️|🤖|⏱|…[ \t]+已折叠|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,2}[ \t])/;

function extractFrontmatter(content: string): { readonly frontmatter: string; readonly bodyStartLine: number } {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") {
    return { frontmatter: "", bodyStartLine: 0 };
  }
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") {
      return { frontmatter: lines.slice(1, i).join("\n"), bodyStartLine: i + 1 };
    }
  }
  return { frontmatter: "", bodyStartLine: 0 };
}

function inlineYamlTagsHasPrivate(rawValue: string): boolean {
  const withoutComment = rawValue.replace(/[ \t]+#.*$/, "").trim();
  if (!withoutComment) return false;
  const inner =
    withoutComment.startsWith("[") && withoutComment.endsWith("]")
      ? withoutComment.slice(1, -1)
      : withoutComment;
  return inner
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, "").trim())
    .some((token) => PRIVATE_TAG_VALUE_RE.test(token));
}

function hasPrivateFrontmatterTag(frontmatter: string): boolean {
  if (!frontmatter) return false;
  if (PRIVATE_FRONTMATTER_RE.test(frontmatter)) return true;

  const lines = frontmatter.split(/\r?\n/);
  let inTagsList = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inTagsList) {
      const inlineMatch = /^tags[ \t]*:[ \t]*(.*)$/i.exec(trimmed);
      if (inlineMatch) {
        const rest = (inlineMatch[1] ?? "").trim();
        if (rest === "" || rest.startsWith("#")) {
          inTagsList = true;
        } else if (inlineYamlTagsHasPrivate(rest)) {
          return true;
        }
      }
      continue;
    }
    if (/^[ \t]+-[ \t]+/.test(line)) {
      const item = trimmed
        .replace(/^-[ \t]+/, "")
        .replace(/[ \t]+#.*$/, "")
        .replace(/^["']|["']$/g, "")
        .trim();
      if (PRIVATE_TAG_VALUE_RE.test(item)) return true;
    } else if (trimmed.length > 0 && !trimmed.startsWith("#")) {
      inTagsList = false;
      const inlineMatch = /^tags[ \t]*:[ \t]*(.*)$/i.exec(trimmed);
      if (inlineMatch?.[1] && inlineYamlTagsHasPrivate(inlineMatch[1])) return true;
    }
  }
  return false;
}

const GLOBSTAR_SLASH_TOKEN = "\u0000GLOBSTAR_SLASH\u0000";
const GLOBSTAR_TOKEN = "\u0000GLOBSTAR\u0000";

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .trim()
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**/", GLOBSTAR_SLASH_TOKEN)
    .replaceAll("**", GLOBSTAR_TOKEN)
    .replaceAll("*", "[^/]*")
    .replaceAll("?", ".")
    .replaceAll(GLOBSTAR_SLASH_TOKEN, "(?:.*/)?")
    .replaceAll(GLOBSTAR_TOKEN, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesAnyGlob(notePath: string, globs: readonly string[]): boolean {
  const normalized = notePath.replaceAll("\\", "/").replace(/^\/+/, "");
  return globs.some((g) => g.trim().length > 0 && globToRegExp(g).test(normalized));
}

/**
 * Computes closed fenced-code-block line ranges starting from `startLine`.
 * Unclosed fences are intentionally NOT treated as code fences so an unclosed
 * triple-backtick can never hide `#private` tags later in the note.
 */
function findClosedFenceLineRanges(lines: readonly string[], startLine: number): readonly Readonly<[number, number]>[] {
  const ranges: Array<readonly [number, number]> = [];
  for (let i = startLine; i < lines.length; i += 1) {
    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]!);
    if (!openMatch) continue;
    const fenceChar = openMatch[1]![0]!;
    const fenceLen = openMatch[1]!.length;
    let closeLine = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[j]!);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        closeLine = j;
        break;
      }
    }
    if (closeLine >= 0) {
      ranges.push([i, closeLine]);
      i = closeLine;
    }
  }
  return ranges;
}

function isLineInRanges(lineIndex: number, ranges: readonly Readonly<[number, number]>[]): boolean {
  for (const [start, end] of ranges) {
    if (lineIndex >= start && lineIndex <= end) return true;
  }
  return false;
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
  const { frontmatter, bodyStartLine } = extractFrontmatter(content);
  if (hasPrivateFrontmatterTag(frontmatter)) return true;
  if (PRIVATE_BLOCK_MARKER_RE.test(content)) return true;

  // Scan body outside CLOSED code fences for `#private` / `#private/*`
  const lines = content.split(/\r?\n/);
  const closedFences = findClosedFenceLineRanges(lines, bodyStartLine);
  for (let i = bodyStartLine; i < lines.length; i += 1) {
    if (isLineInRanges(i, closedFences)) continue;
    const withoutInlineCode = lines[i]!.replace(/`[^`]*`/g, " ");
    if (PRIVATE_TAG_RE.test(withoutInlineCode)) return true;
  }
  return false;
}

/**
 * Strips AI auto-logged child subtrees (`🔗`, `①`, `🤖`, `❓`, `✍️`, `⬆️`, `⏱`) from human context notes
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
