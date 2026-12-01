/**
 * Shared pure text/Markdown line helpers (line endings & fenced code blocks).
 */

export interface FenceOpenMatch {
  readonly indent: number;
  readonly char: "`" | "~";
  readonly length: number;
  readonly info: string;
}

const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

/**
 * Detects whether `markdown` predominantly uses CRLF (`\r\n`) or LF (`\n`).
 */
export function detectLineEnding(markdown: string): "\r\n" | "\n" {
  return markdown.includes("\r\n") ? "\r\n" : "\n";
}

function measureLeadingIndent(ws: string): number {
  let width = 0;
  for (let i = 0; i < ws.length; i += 1) {
    width = ws[i] === "\t" ? width + (4 - (width % 4)) : width + 1;
  }
  return width;
}

/**
 * Matches a Markdown fenced code block opener, including fences indented
 * inside list items (`>= 4` spaces or tabs).
 */
export function matchFenceOpen(line: string): FenceOpenMatch | undefined {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return undefined;
  const marker = match[2]!;
  const char = marker[0] as "`" | "~";
  const info = match[3] ?? "";
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return undefined;
  return Object.freeze({
    indent: measureLeadingIndent(match[1]!),
    char,
    length: marker.length,
    info: info.trim(),
  });
}

/**
 * Checks whether `line` closes an open fence of `char` with at least `minLength` markers.
 */
export function isFenceClose(line: string, char: "`" | "~", minLength: number): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  if (!match) return false;
  const marker = match[1]!;
  return marker[0] === char && marker.length >= minLength;
}

/**
 * Computes closed fenced-code-block line ranges starting from `startLine`.
 * Handles both top-level and list-indented fences. Unclosed fences are NOT
 * returned so an unclosed fence can never mask later security/privacy markers.
 */
export function findClosedFenceLineRanges(
  lines: readonly string[],
  startLine = 0,
): readonly Readonly<[number, number]>[] {
  const ranges: Array<readonly [number, number]> = [];
  for (let i = startLine; i < lines.length; i += 1) {
    const open = matchFenceOpen(lines[i]!);
    if (!open) continue;
    let closeLine = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (isFenceClose(lines[j]!, open.char, open.length)) {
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
