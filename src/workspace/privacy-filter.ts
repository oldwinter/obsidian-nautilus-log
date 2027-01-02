import { indentationWidth, parseV2ListLine } from "../core/grammar-v2";
import { findClosedFenceLineRanges } from "../core/text-lines";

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

const PRIVATE_FRONTMATTER_RE =
  /^[ \t]*private[ \t]*:[ \t]*(?:true|"true"|'true')(?=[ \t]*(?:#.*)?$)/im;
const PRIVATE_PATH_SEGMENT_RE = /(?:^|\/)private\//i;
const PRIVATE_TAG_VALUE_RE = /^#?private(?:\/.+)?$/i;
const PRIVATE_TAG_RE = /(?:^|[\s,(（*_~=`"'\[])#private(?:\/[^\s,.)），。；;*_~=!?:、`"'\]>]+)?(?=$|[\s,.)），。；;*_~=!?:、`"'\]>])/i;
const PRIVATE_BLOCK_MARKER_RE = /<!--\s*(?:private|spiral-day:private|encrypted)\s*-->|%%[ \t]*private[ \t]*%%/i;
const AI_CHILD_MARKER_RE =
  /^[ \t]*[-+*][ \t]+(?:🔗|❓|✍️|⬆️|🤖|⏱|…[ \t]+已折叠|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,4}[ \t])/;

function stripInlineCodeSpans(line: string): string {
  if (!line.includes("`")) return line;
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      out += line[i]!;
      i += 1;
      continue;
    }
    let tickEnd = i;
    while (tickEnd < line.length && line[tickEnd] === "`") tickEnd += 1;
    const tickCount = tickEnd - i;
    const delim = "`".repeat(tickCount);
    let close = line.indexOf(delim, tickEnd);
    while (close >= 0) {
      const beforeOk = line[close - 1] !== "`";
      const afterOk = line[close + tickCount] !== "`";
      if (beforeOk && afterOk) break;
      close = line.indexOf(delim, close + 1);
    }
    if (close >= 0) {
      out += " ";
      i = close + tickCount;
    } else {
      out += delim;
      i = tickEnd;
    }
  }
  return out;
}

export function isPrivateLine(line: string): boolean {
  if (PRIVATE_BLOCK_MARKER_RE.test(line)) return true;
  const withoutInlineCode = stripInlineCodeSpans(line);
  return PRIVATE_TAG_RE.test(withoutInlineCode);
}

export function isAiChildMarkerLine(line: string): boolean {
  return AI_CHILD_MARKER_RE.test(line);
}

const PRIVATE_TAG_SUBSTR_RE = /#private/i;

function extractFrontmatterFromLines(
  lines: readonly string[],
): { readonly frontmatter: string; readonly bodyStartLine: number } {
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

function hasFrontmatterStart(content: string): boolean {
  return content.startsWith("---") || content.startsWith("\uFEFF---");
}

function inlineYamlTagsHasPrivate(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  // Bracketed flow list `[work, #private]` — strip comments only after closing `]`
  const bracketMatch = /^\[([^\]]*)\]/.exec(trimmed);
  if (bracketMatch) {
    return (bracketMatch[1] ?? "")
      .split(",")
      .map((part) => part.trim().replace(/^["']|["']$/g, "").trim())
      .some((token) => PRIVATE_TAG_VALUE_RE.test(token));
  }
  // Strip genuine YAML comments (`# ` or trailing bare `#`) without eating `#private` tags
  const withoutComment = trimmed.replace(/[ \t]+#(?:[ \t].*)?$/, "").trim();
  if (!withoutComment) return false;
  // Obsidian supports both comma-separated and space-separated frontmatter `tags:` strings
  return withoutComment
    .split(/[\s,]+/)
    .map((part) => part.trim().replace(/^["']|["']$/g, "").trim())
    .some((token) => PRIVATE_TAG_VALUE_RE.test(token));
}

function hasPrivateFrontmatterTag(frontmatter: string): boolean {
  if (!frontmatter) return false;
  if (PRIVATE_FRONTMATTER_RE.test(frontmatter)) return true;

  const lines = frontmatter.split(/\r?\n/);
  let inTagsList = false;
  let inFlowTagsList = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (inFlowTagsList) {
      const closeIdx = trimmed.indexOf("]");
      const segment = closeIdx >= 0 ? trimmed.slice(0, closeIdx) : trimmed;
      if (
        segment
          .split(",")
          .map((part) => part.trim().replace(/^["']|["']$/g, "").trim())
          .some((token) => PRIVATE_TAG_VALUE_RE.test(token))
      ) {
        return true;
      }
      if (closeIdx >= 0) inFlowTagsList = false;
      continue;
    }
    if (!inTagsList) {
      const inlineMatch = /^tags?[ \t]*:[ \t]*(.*)$/i.exec(trimmed);
      if (inlineMatch) {
        const rest = (inlineMatch[1] ?? "").trim();
        if (inlineYamlTagsHasPrivate(rest)) return true;
        if (rest.startsWith("[") && !rest.includes("]")) {
          const initialSegment = rest.slice(1);
          if (
            initialSegment
              .split(",")
              .map((part) => part.trim().replace(/^["']|["']$/g, "").trim())
              .some((token) => PRIVATE_TAG_VALUE_RE.test(token))
          ) {
            return true;
          }
          inFlowTagsList = true;
        } else if (rest === "" || rest.startsWith("#")) {
          inTagsList = true;
        }
      }
      continue;
    }
    if (/^[ \t]*-[ \t]+/.test(line)) {
      const item = trimmed
        .replace(/^-[ \t]+/, "")
        .replace(/[ \t]+#(?:[ \t].*)?$/, "")
        .replace(/^["']|["']$/g, "")
        .trim();
      if (PRIVATE_TAG_VALUE_RE.test(item)) return true;
    } else if (trimmed.length > 0 && !trimmed.startsWith("#")) {
      inTagsList = false;
      const inlineMatch = /^tags?[ \t]*:[ \t]*(.*)$/i.exec(trimmed);
      if (inlineMatch) {
        const rest = (inlineMatch[1] ?? "").trim();
        if (inlineYamlTagsHasPrivate(rest)) return true;
        if (rest.startsWith("[") && !rest.includes("]")) inFlowTagsList = true;
        else if (rest === "" || rest.startsWith("#")) inTagsList = true;
      }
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
    .replace(/^\/+/, "")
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

function isLineInRanges(lineIndex: number, ranges: readonly Readonly<[number, number]>[]): boolean {
  for (const [start, end] of ranges) {
    if (lineIndex >= start && lineIndex <= end) return true;
  }
  return false;
}

/**
 * Checks whether a note is marked private at the note level (path segment, exclude glob,
 * YAML frontmatter `private: true`/`tags: [private]`, or a non-list body line containing
 * `#private` / a private block marker). Used when inspecting the active Daily Note itself
 * so a single `#private` bullet on an unrelated task does not suppress public tasks while
 * still allowing per-task/per-child `#private` filtering.
 */
export function isNoteLevelPrivate(
  notePath: string,
  content: string,
  excludeGlobs: readonly string[] = [],
): boolean {
  const normalizedPath = notePath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (PRIVATE_PATH_SEGMENT_RE.test(normalizedPath)) return true;
  if (matchesAnyGlob(notePath, excludeGlobs)) return true;

  const hasFm = hasFrontmatterStart(content);
  const mayHavePrivateBody = PRIVATE_TAG_SUBSTR_RE.test(content) || PRIVATE_BLOCK_MARKER_RE.test(content);
  if (!hasFm && !mayHavePrivateBody) return false;

  const lines = content.split(/\r?\n/);
  const { frontmatter, bodyStartLine } = hasFm
    ? extractFrontmatterFromLines(lines)
    : { frontmatter: "", bodyStartLine: 0 };
  if (hasPrivateFrontmatterTag(frontmatter)) return true;
  if (!mayHavePrivateBody) return false;

  const closedFences = findClosedFenceLineRanges(lines, bodyStartLine);
  for (let i = bodyStartLine; i < lines.length; i += 1) {
    if (isLineInRanges(i, closedFences)) continue;
    const line = lines[i]!;
    // List bullets are evaluated at task/subtree scope by the caller
    if (/^[ \t]*[-+*][ \t]+/.test(line)) continue;
    if (isPrivateLine(line)) return true;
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
  const normalizedPath = notePath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (PRIVATE_PATH_SEGMENT_RE.test(normalizedPath)) return true;
  if (matchesAnyGlob(notePath, excludeGlobs)) return true;
  if (PRIVATE_BLOCK_MARKER_RE.test(content)) return true;

  const hasFm = hasFrontmatterStart(content);
  const hasPrivateTagSubstr = PRIVATE_TAG_SUBSTR_RE.test(content);
  if (!hasFm && !hasPrivateTagSubstr) return false;

  const lines = content.split(/\r?\n/);
  const { frontmatter, bodyStartLine } = hasFm
    ? extractFrontmatterFromLines(lines)
    : { frontmatter: "", bodyStartLine: 0 };
  if (hasPrivateFrontmatterTag(frontmatter)) return true;
  if (!hasPrivateTagSubstr) return false;

  // Scan body outside CLOSED code fences for `#private` / `#private/*`
  const closedFences = findClosedFenceLineRanges(lines, bodyStartLine);
  for (let i = bodyStartLine; i < lines.length; i += 1) {
    if (isLineInRanges(i, closedFences)) continue;
    const line = lines[i]!;
    if (!PRIVATE_TAG_SUBSTR_RE.test(line)) continue;
    const withoutInlineCode = stripInlineCodeSpans(line);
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
