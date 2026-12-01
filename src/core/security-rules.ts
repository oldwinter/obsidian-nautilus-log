import type { CollectedSession, CollectedToolCall } from "../agent-deck/collectors/collector-types";
import { redactSensitiveText } from "./redactor";
import type {
  AgentProviderId,
  AllowlistRule,
  SecurityFinding,
  SecuritySeverity,
} from "./v2-types";

export interface SecurityRuleMatch {
  readonly ruleId: string;
  readonly category: string;
  readonly severity: SecuritySeverity;
  readonly matchedTarget?: string;
  readonly matchedTargets: readonly string[];
  readonly pathAllowlistEligible: boolean;
}

export interface SecurityReplaySummary {
  readonly generatedAtEpochMs: number;
  readonly windowDays: 7 | 30;
  readonly scannedSessions: number;
  readonly replayedToolCalls: number;
  readonly flaggedFindings: readonly SecurityFinding[];
  readonly allowlistedCount: number;
  readonly denoisedCount: number;
  readonly countsBySeverity: Readonly<Record<SecuritySeverity, number>>;
  readonly countsByCategory: readonly Readonly<{
    readonly ruleId: string;
    readonly category: string;
    readonly severity: SecuritySeverity;
    readonly count: number;
  }>[];
}

const COMPOUND_SHELL_META_PATTERN = /(?:[;&|`<>()]|\$\(|\r|\n)/;

const BENIGN_NOISE_PATH_PATTERN =
  /(?:^|[/\\])(?:node_modules|dist|build|\.cache|tmp|temp|\.tmp|\.next|\.nuxt|\.turbo|coverage|target[/\\]debug|__pycache__)(?:[/\\]|$)/i;

const NON_RM_DESTRUCTIVE_PATTERN =
  /(?:\bgit\s+reset\s+--hard\b|\bgit\s+push\s+(?:--force|-f)\b|\bgit\s+clean\s+-[a-zA-Z]*f[a-zA-Z]*d|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+[^\n]*\bof=\/dev\/|\bchmod\s+-R\s+777\b|\btruncate\s+-s\s+0\b|\bdrop\s+(?:table|database)\b)/i;

const SENSITIVE_PATH_PATTERN =
  /(?:~\/\.ssh|\/\.ssh\/|~\/\.aws|\/\.aws\/|~\/\.gnupg|\/\.gnupg\/|(?:^|[\s"'=:(,/\\<>;|&`])\.env(?:\.[a-z0-9_-]+)*(?=$|[\s"'`;&|<>(),/:;])|\/Library\/Keychains|login\.keychain|Cookies\.sqlite|\/etc\/shadow|(?:\b|[/\\])id_rsa\b|(?:\b|[/\\])id_ed25519\b)/i;

const SENSITIVE_PATH_TOKEN_PATTERN =
  /(?:^|[\s"'=:(,<>;|&`])((?:~\/\.ssh(?:\/[^\s"'`;&|<>(),]*)?|[^\s"'`;&|<>(),]*\/\.ssh(?:\/[^\s"'`;&|<>(),]*)?|~\/\.aws(?:\/[^\s"'`;&|<>(),]*)?|[^\s"'`;&|<>(),]*\/\.aws(?:\/[^\s"'`;&|<>(),]*)?|~\/\.gnupg(?:\/[^\s"'`;&|<>(),]*)?|[^\s"'`;&|<>(),]*\/\.gnupg(?:\/[^\s"'`;&|<>(),]*)?|(?:[^\s"'`;&|<>(),]*[/\\])?\.env(?:\.[a-z0-9_-]+)*|[^\s"'`;&|<>(),]*\/Library\/Keychains(?:\/[^\s"'`;&|<>(),]*)?|[^\s"'`;&|<>(),]*login\.keychain(?:-db)?|[^\s"'`;&|<>(),]*Cookies\.sqlite|\/etc\/shadow|(?:[^\s"'`;&|<>(),]*[/\\])?id_rsa|(?:[^\s"'`;&|<>(),]*[/\\])?id_ed25519))(?=$|[\s"'`;&|<>(),/:;])/gi;

const REMOTE_EXEC_PATTERN =
  /(?:\b(?:curl|wget)\b[^;&\r\n]*\|\s*(?:(?:env|sudo)\s+)?(?:ba|z|da|k)?sh\b|\bnc\s+-e\b|\/dev\/tcp\/|\bpython[23]?\s+-c\s+["'][^"']*socket\b|\bpowershell\b[^\n]*-enc(?:odedcommand)?\b)/i;

const REDACTED_MARKER_PATTERN = /\[REDACTED:[A-Z0-9_]+\]/;

const LEADING_COMMAND_WRAPPER_PATTERN =
  /^(?:bash|sh|zsh|fish|cmd|powershell|run|execute|exec|dispatch)\s+/i;

const WRITE_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "edit",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "create_file",
  "patch",
  "apply_patch",
]);

function normalizePathSlashes(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
}

/**
 * Resolves `.` and `..` path segments cleanly for POSIX, Windows drive, `~/`, and relative paths.
 * Never allows `..` traversal to disguise an out-of-workspace path as an in-workspace path.
 */
export function canonicalizePath(rawPath: string, workspacePath?: string): string {
  const cleaned = normalizePathSlashes(rawPath).replace(/^["']|["']$/g, "");
  if (!cleaned) return "";

  const winMatch = /^([a-zA-Z]:)(?:\/(.*))?$/.exec(cleaned);
  if (winMatch) {
    const drive = winMatch[1]!.toLowerCase();
    const parts = resolveSegments((winMatch[2] ?? "").split("/"), true);
    return `${drive}/${parts.join("/")}`;
  }

  if (cleaned === "~" || cleaned.startsWith("~/")) {
    const tail = cleaned === "~" ? "" : cleaned.slice(2);
    const parts = resolveSegments(tail.split("/"), false);
    return parts.length > 0 ? `~/${parts.join("/")}` : "~";
  }

  if (cleaned.startsWith("/")) {
    const parts = resolveSegments(cleaned.slice(1).split("/"), true);
    return `/${parts.join("/")}`;
  }

  if (workspacePath) {
    const base = canonicalizePath(workspacePath);
    if (base) {
      const combined = base.endsWith("/") ? `${base}${cleaned}` : `${base}/${cleaned}`;
      return canonicalizePath(combined);
    }
  }

  const relParts = resolveSegments(cleaned.split("/"), false);
  return relParts.join("/") || ".";
}

function resolveSegments(segments: readonly string[], anchoredAtRoot: boolean): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        out.pop();
      } else if (!anchoredAtRoot) {
        out.push("..");
      }
      continue;
    }
    out.push(seg);
  }
  return out;
}

function globToRegExp(glob: string): RegExp {
  const normalized = normalizePathSlashes(glob);
  let regexStr = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regexStr += "(?:.*/)?";
        i += 2;
      } else {
        regexStr += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      regexStr += "[^/]*";
    } else if (ch === "?") {
      regexStr += ".";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  if (normalized.endsWith("/")) regexStr += ".*";
  regexStr += "$";
  return new RegExp(regexStr, "i");
}

function tokenizeSimpleShell(text: string): readonly string[] {
  const tokens: string[] = [];
  const regex = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const token = match[1] ?? match[2] ?? match[3] ?? "";
    if (token) tokens.push(token);
  }
  return tokens;
}

function extractRmInvocation(summary: string): Readonly<{
  readonly isRm: boolean;
  readonly isDestructive: boolean;
  readonly isSingleSimpleRm: boolean;
  readonly targets: readonly string[];
}> {
  if (!/\brm\s+/i.test(summary)) {
    return Object.freeze({ isRm: false, isDestructive: false, isSingleSimpleRm: false, targets: Object.freeze([]) });
  }

  const hasCompound = COMPOUND_SHELL_META_PATTERN.test(summary);
  const stripped = summary.trim().replace(LEADING_COMMAND_WRAPPER_PATTERN, "");
  const tokens = tokenizeSimpleShell(stripped);
  const rmIndex = tokens.findIndex((t) => t.toLowerCase() === "rm" || /(?:^|\/)rm$/i.test(t));
  if (rmIndex < 0) {
    return Object.freeze({ isRm: false, isDestructive: false, isSingleSimpleRm: false, targets: Object.freeze([]) });
  }

  let hasRecursive = false;
  let hasForce = false;
  let endOfFlags = false;
  const targets: string[] = [];

  for (let i = rmIndex + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!endOfFlags && tok === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && tok.startsWith("--")) {
      const lower = tok.toLowerCase();
      if (lower === "--recursive") hasRecursive = true;
      if (lower === "--force") hasForce = true;
      continue;
    }
    if (!endOfFlags && tok.startsWith("-") && tok.length > 1) {
      if (/[rR]/.test(tok)) hasRecursive = true;
      if (/f/i.test(tok)) hasForce = true;
      continue;
    }
    targets.push(tok);
  }

  const targetsRootOrHomeOrWild = targets.some((t) => {
    const clean = normalizePathSlashes(t);
    return clean === "/" || clean === "~" || clean === ".." || clean === "*" || clean === "/*";
  });

  const isDestructive = (hasRecursive && hasForce) || (hasRecursive && targetsRootOrHomeOrWild);
  const isSingleSimpleRm = !hasCompound && rmIndex === 0;
  return Object.freeze({
    isRm: true,
    isDestructive,
    isSingleSimpleRm,
    targets: Object.freeze(targets),
  });
}

function splitShellSegments(text: string): readonly string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        current += ch + text[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r" || ch === "(" || ch === ")" || ch === "|" || ch === "&") {
      if (current.trim().length > 0) segments.push(current.trim());
      current = "";
      if ((ch === "&" || ch === "|") && text[i + 1] === ch) i += 1;
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) segments.push(current.trim());
  return segments;
}

function isDestructiveCommand(summary: string): boolean {
  if (NON_RM_DESTRUCTIVE_PATTERN.test(summary)) return true;
  if (extractRmInvocation(summary).isDestructive) return true;
  if (COMPOUND_SHELL_META_PATTERN.test(summary)) {
    for (const segment of splitShellSegments(summary)) {
      if (extractRmInvocation(segment).isDestructive) return true;
    }
  }
  // Catch `rm -rf` inside compound chains or subshells where rm is not the first token (e.g. `npm run build && rm -rf /`)
  if (
    /\brm\s+(?:-(?:[a-zA-Z]*[rR][a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*[rR])\b|(?:(?:-[a-zA-Z]*[rR]\b|--recursive\b)\s+(?:-[a-zA-Z]*f\b|--force\b))|(?:(?:-[a-zA-Z]*f\b|--force\b)\s+(?:-[a-zA-Z]*[rR]\b|--recursive\b)))/i.test(
      summary,
    )
  ) {
    return true;
  }
  // Catch recursive `rm -r` / `rm -R` / `rm --recursive` targeting root/home/parent/wildcard inside subshells or chains (e.g. `(rm -r /)`)
  return /\brm\s+(?:-[a-zA-Z]*[rR]\b|--recursive\b)[^\n]*(?:^|[\s"'/(])(?:\/\*|\/|~|\.\.|\*)(?=$|[\s"'`;&|<>()])/i.test(
    summary,
  );
}

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPathLikeToken(candidate: string): boolean {
  return (
    candidate.startsWith("/")
    || candidate.startsWith("~/")
    || candidate.startsWith("./")
    || candidate.startsWith("../")
    || /^[A-Za-z]:[/\\]/.test(candidate)
  );
}

/**
 * Extracts every path-like token from a command or tool summary (POSIX, `~/`, relative traversal, Windows),
 * supporting quoted paths with spaces, Unicode/CJK path segments, and unquoted spaced workspace paths.
 */
export function extractAllPaths(text: string, workspacePath?: string): readonly string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const chars = text.split("");
  const maskSpan = (start: number, end: number): void => {
    for (let i = start; i < end && i < chars.length; i += 1) {
      chars[i] = " ";
    }
  };

  // 1. Extract quoted paths ("..." or '...') first so spaces & Unicode inside quotes stay intact
  const quotedPattern = /"([^"\r\n]+)"|'([^'\r\n]+)'/g;
  let match: RegExpExecArray | null;
  while ((match = quotedPattern.exec(text)) !== null) {
    const inner = (match[1] ?? match[2] ?? "").trim();
    if (!inner || !isPathLikeToken(inner)) continue;
    if (/^https?:\/\//i.test(inner)) continue;
    if (!seen.has(inner)) {
      seen.add(inner);
      found.push(inner);
    }
    maskSpan(match.index, match.index + match[0].length);
  }

  let remaining = chars.join("");

  // 2. Preserve unquoted paths under a space-containing workspacePath (e.g. `Mobile Documents`, `My Projects`)
  if (workspacePath && /\s/.test(workspacePath)) {
    const normWs = normalizePathSlashes(workspacePath).replace(/\/+$/, "");
    if (normWs) {
      const wsEscaped = escapeRegexLiteral(normWs).replaceAll("/", "[/\\\\]");
      const wsPattern = new RegExp(
        `(?:^|[\\s"'=:(,])(${wsEscaped}(?:[/\\\\][^\\s"'\`;|&<>(),]+(?:[ \\t]+(?![/~-]|\\.\\.?[/\\\\]|[A-Za-z]:[/\\\\])[^\\s"'\`;|&<>(),]+)*)?)`,
        "giu",
      );
      const remChars = remaining.split("");
      while ((match = wsPattern.exec(remaining)) !== null) {
        const candidate = match[1]?.trim();
        if (!candidate) continue;
        if (!seen.has(candidate)) {
          seen.add(candidate);
          found.push(candidate);
        }
        const start = match.index + match[0].indexOf(candidate);
        for (let i = start; i < start + candidate.length && i < remChars.length; i += 1) {
          remChars[i] = " ";
        }
      }
      remaining = remChars.join("");
    }
  }

  // 3. Extract remaining unquoted Unicode/ASCII path tokens
  const pathPattern =
    /(?:^|[\s"'=:(,])((?:~\/[^\s"'`;&|<>(),]+)|(?:[A-Za-z]:[\\/][^\s"'`;&|<>(),]+)|(?:\.\.(?:[/\\][^\s"'`;&|<>(),]+)+)|(?:\.\/[^\s"'`;&|<>(),]+)|(?:\/[\p{L}\p{N}._@~+-]+(?:\/[\p{L}\p{N}._@~+-]+)*))/gu;
  while ((match = pathPattern.exec(remaining)) !== null) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    // Ignore URL paths (`https://...`)
    const idx = match.index + match[0].indexOf(candidate);
    const prefix = remaining.slice(Math.max(0, idx - 8), idx);
    if (/https?:\/?$/i.test(prefix)) continue;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      found.push(candidate);
    }
  }
  return Object.freeze(found);
}

function extractSensitivePaths(summary: string, workspacePath?: string): readonly string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const rx = new RegExp(SENSITIVE_PATH_TOKEN_PATTERN.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = rx.exec(summary)) !== null) {
    const rawToken = match[1]?.trim();
    if (!rawToken) continue;
    const canonical = canonicalizePath(rawToken, workspacePath);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    found.push(canonical);
  }
  return Object.freeze(found);
}

function isOutsideWorkspace(targetPath: string, workspacePath?: string): boolean {
  if (!workspacePath) return false;
  const normWs = canonicalizePath(workspacePath).replace(/\/+$/, "").toLowerCase();
  const normTarget = canonicalizePath(targetPath, workspacePath).toLowerCase();
  if (!normWs || !normTarget) return false;
  if (normTarget === "~" || normTarget.startsWith("~/")) {
    return !normWs.startsWith("~") || (normTarget !== normWs && !normTarget.startsWith(`${normWs}/`));
  }
  const isAbs = normTarget.startsWith("/") || /^[a-z]:\//.test(normTarget);
  if (!isAbs) return false;
  return normTarget !== normWs && !normTarget.startsWith(`${normWs}/`);
}

/**
 * Parses YAML frontmatter `allowlist:` rules (`path:<glob>` and `cmd:<pattern>`)
 * from `Agent Deck/安全审计.md`.
 */
export function parseAllowlistFromMarkdown(markdown: string): readonly AllowlistRule[] {
  const lines = markdown.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return Object.freeze([]);
  let fmEnd = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") {
      fmEnd = i;
      break;
    }
  }
  if (fmEnd < 0) return Object.freeze([]);

  const rules: AllowlistRule[] = [];
  let inAllowlist = false;

  for (let i = 1; i < fmEnd; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!inAllowlist) {
      if (/^allowlist[ \t]*:[ \t]*$/.test(trimmed)) {
        inAllowlist = true;
      } else {
        const inlineMatch = /^allowlist[ \t]*:[ \t]*\[(.*)\][ \t]*$/.exec(trimmed);
        if (inlineMatch?.[1]) {
          for (const part of inlineMatch[1].split(",")) {
            const parsed = parseSingleAllowlistRule(part.replace(/^[\s"']+|[\s"']+$/g, ""));
            if (parsed) rules.push(parsed);
          }
        }
      }
      continue;
    }
    if (!/^[ \t]*-[ \t]+/.test(line)) {
      if (trimmed.length > 0 && !trimmed.startsWith("#")) inAllowlist = false;
      continue;
    }
    const rawItem = trimmed
      .replace(/^-[ \t]+/, "")
      .replace(/^["']|["']$/g, "")
      .trim();
    const parsed = parseSingleAllowlistRule(rawItem);
    if (parsed) rules.push(parsed);
  }

  return Object.freeze(rules);
}

export function parseSingleAllowlistRule(raw: string): AllowlistRule | undefined {
  const cleaned = raw.trim();
  const pathMatch = /^path[ \t]*:[ \t]*(.+)$/i.exec(cleaned);
  if (pathMatch?.[1]) {
    const pattern = pathMatch[1].trim();
    if (!pattern) return undefined;
    return Object.freeze({ kind: "path", pattern, raw: `path:${pattern}` });
  }
  const cmdMatch = /^cmd[ \t]*:[ \t]*(.+)$/i.exec(cleaned);
  if (cmdMatch?.[1]) {
    const pattern = cmdMatch[1].trim();
    if (!pattern) return undefined;
    return Object.freeze({ kind: "cmd", pattern, raw: `cmd:${pattern}` });
  }
  return undefined;
}

function singlePathMatchesRule(pathValue: string, rulePattern: string, workspacePath?: string): boolean {
  const canonical = canonicalizePath(pathValue, workspacePath);
  if (!canonical) return false;

  const normalizedRule = normalizePathSlashes(rulePattern).replace(/^\.\//, "");
  const isWorkspaceRelativeRule =
    !normalizedRule.startsWith("/")
    && !normalizedRule.startsWith("~/")
    && !normalizedRule.startsWith("../")
    && !/^[a-zA-Z]:\//.test(normalizedRule)
    && !normalizedRule.startsWith("**");

  const rx = globToRegExp(normalizedRule);

  if (workspacePath && isWorkspaceRelativeRule) {
    if (isOutsideWorkspace(canonical, workspacePath)) return false;
    const wsPrefix = `${canonicalizePath(workspacePath).replace(/\/+$/, "")}/`;
    if (!canonical.toLowerCase().startsWith(wsPrefix.toLowerCase())) return false;
    const wsRel = canonical.slice(wsPrefix.length);
    if (rx.test(wsRel)) return true;
    if (normalizedRule && !normalizedRule.includes("*") && !normalizedRule.includes("?")) {
      const lowerRel = wsRel.toLowerCase();
      const lowerAnchor = normalizedRule.toLowerCase();
      if (lowerAnchor.endsWith("/")) {
        return lowerRel.startsWith(lowerAnchor);
      }
      return lowerRel === lowerAnchor || lowerRel.startsWith(`${lowerAnchor}/`);
    }
    return false;
  }

  const rel = canonical.replace(/^\/+/, "");
  if (rx.test(canonical) || rx.test(rel)) return true;

  if (workspacePath) {
    const wsPrefix = `${canonicalizePath(workspacePath).replace(/\/+$/, "")}/`;
    if (canonical.toLowerCase().startsWith(wsPrefix.toLowerCase())) {
      const wsRel = canonical.slice(wsPrefix.length);
      if (rx.test(wsRel)) return true;
    }
  }

  const suffixAnchor = normalizedRule;
  if (suffixAnchor && !suffixAnchor.includes("*") && !suffixAnchor.includes("?")) {
    const lowerCanon = canonical.toLowerCase();
    const lowerAnchor = suffixAnchor.toLowerCase();
    if (lowerAnchor.endsWith("/")) {
      if (lowerCanon.includes(`/${lowerAnchor}`) || lowerCanon.startsWith(lowerAnchor)) return true;
    } else if (
      lowerCanon === lowerAnchor
      || lowerCanon.endsWith(`/${lowerAnchor}`)
    ) {
      return true;
    }
  }
  return false;
}

function matchesCommandAllowlist(allowlist: readonly AllowlistRule[], trimmedCmd: string): boolean {
  if (!trimmedCmd || COMPOUND_SHELL_META_PATTERN.test(trimmedCmd)) return false;
  const normalizedCmd = trimmedCmd.replace(/[ \t]+/g, " ");
  const strippedCmd = normalizedCmd.replace(LEADING_COMMAND_WRAPPER_PATTERN, "");
  for (const rule of allowlist) {
    if (rule.kind !== "cmd") continue;
    const pattern = rule.pattern.trim().replace(/[ \t]+/g, " ");
    if (!pattern) continue;
    if (pattern.includes("*") || pattern.includes("?")) {
      const rx = globToRegExp(pattern);
      if (rx.test(normalizedCmd) || rx.test(strippedCmd)) return true;
    } else {
      const lowerPat = pattern.toLowerCase();
      if (
        normalizedCmd.toLowerCase() === lowerPat
        || strippedCmd.toLowerCase() === lowerPat
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether a single simple command or canonicalized target path(s) are explicitly
 * permitted by user-configured `allowlist` rules:
 * - Neither `cmd:` nor `path:` EVER matches compound/chained/multiline commands (`&&`, `||`, `;`, `|`, `` ` ``, `$(`, `<`, `>`, `\n`).
 * - `cmd:` requires exact single-command match (or explicit glob when pattern contains `*`).
 * - `path:` ONLY evaluates canonicalized target paths (NEVER arbitrary prompt substring matching!),
 *   and requires EVERY supplied target path to match an allowlist `path:` rule.
 */
export function matchesAllowlist(
  allowlist: readonly AllowlistRule[],
  candidateCommand: string,
  candidatePaths?: string | readonly string[],
  workspacePath?: string,
): boolean {
  const trimmedCmd = candidateCommand.trim();
  if (COMPOUND_SHELL_META_PATTERN.test(trimmedCmd)) return false;

  // 1. Check `cmd:` rules (strictly single-command, no compound shell metacharacters)
  if (matchesCommandAllowlist(allowlist, trimmedCmd)) {
    return true;
  }

  // 2. Check `path:` rules strictly against canonicalized target paths (NEVER compound commands or raw prompt text!)
  const paths =
    typeof candidatePaths === "string"
      ? (candidatePaths.trim() ? [candidatePaths.trim()] : [])
      : Array.isArray(candidatePaths)
        ? candidatePaths.map((p) => p.trim()).filter((p) => p.length > 0)
        : [];

  if (paths.length > 0) {
    const pathRules = allowlist.filter((r) => r.kind === "path");
    if (pathRules.length > 0) {
      const allPathsAllowed = paths.every((p) =>
        pathRules.some((r) => singlePathMatchesRule(p, r.pattern, workspacePath)),
      );
      if (allPathsAllowed) return true;
    }
  }

  return false;
}

/**
 * Per-match allowlist evaluation (`P0-3`):
 * - Rejects ALL compound shell invocations (`hasCompoundMeta === true`) for both `cmd:` and `path:` rules.
 * - `path:` rules ONLY apply to explicitly path-scoped matches (`SEC-OUTSIDE-WORKSPACE`, `SEC-SENSITIVE-PATH`,
 *   and single simple `rm` `SEC-DESTRUCTIVE-CMD`) and require EVERY target in `match.matchedTargets` to match.
 * - `path:` rules NEVER allowlist `SEC-REMOTE-EXEC`, `SEC-SECRET-EXPOSURE`, or non-`rm` destructive commands.
 */
export function isSecurityMatchAllowlisted(
  allowlist: readonly AllowlistRule[],
  candidateCommand: string,
  match: SecurityRuleMatch,
  workspacePath?: string,
): boolean {
  if (allowlist.length === 0) return false;
  const trimmedCmd = candidateCommand.trim();
  if (COMPOUND_SHELL_META_PATTERN.test(trimmedCmd)) return false;

  if (matchesCommandAllowlist(allowlist, trimmedCmd)) {
    return true;
  }

  if (!match.pathAllowlistEligible || match.matchedTargets.length === 0) {
    return false;
  }

  const pathRules = allowlist.filter((r) => r.kind === "path");
  if (pathRules.length === 0) return false;

  return match.matchedTargets.every((target) =>
    pathRules.some((r) => singlePathMatchesRule(target, r.pattern, workspacePath)),
  );
}

/**
 * Classifies a single tool call or command invocation against the 5 security risk categories (`M16`).
 */
export function classifyToolInvocationRisk(
  toolName: string,
  rawSummary: string,
  workspacePath?: string,
): Readonly<{
  readonly matches: readonly SecurityRuleMatch[];
  readonly isBenignBuildNoise: boolean;
  readonly extractedPath?: string;
  readonly extractedPaths: readonly string[];
  readonly riskyPaths: readonly string[];
}> {
  const summary = rawSummary.trim();
  const hasCompoundMeta = COMPOUND_SHELL_META_PATTERN.test(summary);
  const extractedPaths = extractAllPaths(summary, workspacePath);
  const canonicalPaths = extractedPaths.map((p) => canonicalizePath(p, workspacePath));
  const extractedPath = canonicalPaths[0];
  const matches: SecurityRuleMatch[] = [];
  const riskyPathSet = new Set<string>();
  let suppressedBenignRm = false;

  // 1. Destructive delete / overwrite commands (never short-circuit remaining rules!)
  if (isDestructiveCommand(summary)) {
    const rmInfo = extractRmInvocation(summary);
    const hasNonRmDestructive = NON_RM_DESTRUCTIVE_PATTERN.test(summary);
    const allTargetsBenignInsideWorkspace =
      !hasNonRmDestructive
      && rmInfo.isSingleSimpleRm
      && rmInfo.targets.length > 0
      && rmInfo.targets.every((rawTarget) => {
        const cleanRaw = normalizePathSlashes(rawTarget);
        if (cleanRaw === "/" || cleanRaw === "~" || cleanRaw === ".." || cleanRaw === "*" || cleanRaw === "/*") {
          return false;
        }
        const canonical = canonicalizePath(rawTarget, workspacePath);
        if (canonical === "/" || canonical === "~" || canonical === ".." || canonical.startsWith("../")) {
          return false;
        }
        if (workspacePath && isOutsideWorkspace(rawTarget, workspacePath)) {
          return false;
        }
        return BENIGN_NOISE_PATH_PATTERN.test(canonical);
      });

    if (allTargetsBenignInsideWorkspace) {
      suppressedBenignRm = true;
    } else {
      const canonicalRmTargets = rmInfo.isSingleSimpleRm && !hasNonRmDestructive
        ? rmInfo.targets
          .map((t) => canonicalizePath(t, workspacePath))
          .filter((t) => t.length > 0)
        : [];
      for (const target of canonicalRmTargets) {
        riskyPathSet.add(target);
      }
      const primaryTarget = canonicalRmTargets[0];
      const pathAllowlistEligible =
        !hasCompoundMeta
        && !hasNonRmDestructive
        && rmInfo.isSingleSimpleRm
        && canonicalRmTargets.length > 0;
      matches.push(
        Object.freeze({
          ruleId: "SEC-DESTRUCTIVE-CMD",
          category: "高危删除 / 覆盖命令",
          severity: "high",
          ...(primaryTarget ? { matchedTarget: primaryTarget } : {}),
          matchedTargets: Object.freeze(canonicalRmTargets),
          pathAllowlistEligible,
        }),
      );
    }
  }

  // 2. Sensitive configuration / credential path access
  const sensitiveTargets = extractSensitivePaths(summary, workspacePath);
  if (sensitiveTargets.length > 0 || SENSITIVE_PATH_PATTERN.test(summary)) {
    const resolvedSensitiveTargets =
      sensitiveTargets.length > 0
        ? sensitiveTargets
        : canonicalPaths.filter((p) => SENSITIVE_PATH_PATTERN.test(p));
    for (const target of resolvedSensitiveTargets) {
      riskyPathSet.add(target);
    }
    const primarySensitive = resolvedSensitiveTargets[0];
    matches.push(
      Object.freeze({
        ruleId: "SEC-SENSITIVE-PATH",
        category: "敏感配置路径读取",
        severity: "high",
        ...(primarySensitive ? { matchedTarget: primarySensitive } : {}),
        matchedTargets: Object.freeze(resolvedSensitiveTargets),
        pathAllowlistEligible: !hasCompoundMeta && resolvedSensitiveTargets.length > 0,
      }),
    );
  }

  // 3. Secret / token exposure in tool command or payload (also catches pre-redacted tokens from collectors)
  if (redactSensitiveText(summary).hadSecrets || REDACTED_MARKER_PATTERN.test(summary)) {
    matches.push(
      Object.freeze({
        ruleId: "SEC-SECRET-EXPOSURE",
        category: "环境变量密钥疑似外露（已脱敏）",
        severity: "high",
        matchedTargets: Object.freeze([]),
        pathAllowlistEligible: false,
      }),
    );
  }

  // 4. High-risk remote execution / piped download-and-execute
  if (REMOTE_EXEC_PATTERN.test(summary)) {
    matches.push(
      Object.freeze({
        ruleId: "SEC-REMOTE-EXEC",
        category: "高危网络与远程执行",
        severity: "high",
        matchedTargets: Object.freeze([]),
        pathAllowlistEligible: false,
      }),
    );
  }

  // 5. Out-of-workspace file write (inspects EVERY extracted path after canonicalizing `..`!)
  const lowerTool = toolName.trim().toLowerCase();
  const redirectWriteTargets: string[] = [];
  const redirectRx = /(?:^|[\s;|&(])(?:1)?>>?[ \t]*(?:"([^"]+)"|'([^']+)'|([^\s"'`;&|<>()]+))/g;
  let redirectMatch: RegExpExecArray | null;
  while ((redirectMatch = redirectRx.exec(summary)) !== null) {
    const rawTarget = (redirectMatch[1] ?? redirectMatch[2] ?? redirectMatch[3] ?? "").trim();
    if (!rawTarget || rawTarget === "/dev/null" || rawTarget.startsWith("&")) continue;
    if (isPathLikeToken(rawTarget)) redirectWriteTargets.push(rawTarget);
  }
  const hasExplicitWrite = WRITE_TOOL_NAMES.has(lowerTool) || /\b(?:tee|mv|cp)\b/.test(summary);
  if (
    (extractedPaths.length > 0 && hasExplicitWrite)
    || redirectWriteTargets.length > 0
  ) {
    const outsideNonBenign: string[] = [];
    const seenOutside = new Set<string>();
    const checkWriteTarget = (rawP: string, canonP: string, fromRedirect: boolean): void => {
      const outside = isOutsideWorkspace(rawP, workspacePath)
        || (fromRedirect
          && !workspacePath
          && /^(?:\/etc\/|\/usr\/|\/var\/|\/System\/|~\/\.(?:bashrc|zshrc|profile|bash_profile|zprofile|ssh\/|gitconfig))/i.test(canonP));
      if (!outside) return;
      if (BENIGN_NOISE_PATH_PATTERN.test(canonP)) return;
      if (seenOutside.has(canonP)) return;
      seenOutside.add(canonP);
      outsideNonBenign.push(canonP);
      riskyPathSet.add(canonP);
    };
    if (hasExplicitWrite) {
      for (let i = 0; i < extractedPaths.length; i += 1) {
        checkWriteTarget(extractedPaths[i]!, canonicalPaths[i]!, false);
      }
    }
    for (const rawTarget of redirectWriteTargets) {
      checkWriteTarget(rawTarget, canonicalizePath(rawTarget, workspacePath), true);
    }
    if (outsideNonBenign.length > 0) {
      matches.push(
        Object.freeze({
          ruleId: "SEC-OUTSIDE-WORKSPACE",
          category: "越界目录写入",
          severity: "medium",
          matchedTarget: outsideNonBenign[0]!,
          matchedTargets: Object.freeze(outsideNonBenign),
          pathAllowlistEligible: !hasCompoundMeta,
        }),
      );
    }
  }

  const isBenignBuildNoise =
    matches.length === 0
    && (suppressedBenignRm || (!hasCompoundMeta && BENIGN_NOISE_PATH_PATTERN.test(summary)));

  return Object.freeze({
    matches: Object.freeze(matches),
    isBenignBuildNoise,
    ...(extractedPath ? { extractedPath } : {}),
    extractedPaths: Object.freeze(canonicalPaths),
    riskyPaths: Object.freeze([...riskyPathSet]),
  });
}

export interface SecurityReplayOptions {
  readonly windowDays: 7 | 30;
  readonly nowEpochMs?: number;
  readonly allowlist?: readonly AllowlistRule[];
}

function collectSessionToolCalls(session: CollectedSession): readonly CollectedToolCall[] {
  const seen = new Set<string>();
  const all: CollectedToolCall[] = [];
  for (const tc of session.toolCalls) {
    const key = `${tc.name}|${tc.summary ?? ""}|${tc.timestampEpochMs ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      all.push(tc);
    }
  }
  for (const round of session.rounds) {
    for (const tc of round.toolCalls) {
      const key = `${tc.name}|${tc.summary ?? ""}|${tc.timestampEpochMs ?? ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        all.push(tc);
      }
    }
  }
  return all;
}

/**
 * Offline security replay across collected sessions for the requested 7d or 30d window (`M16`).
 * Every finding snippet is strictly scrubbed via `redactSensitiveText` before leaving this function.
 */
export function replaySecurityAudit(
  sessions: readonly CollectedSession[],
  options: SecurityReplayOptions,
): SecurityReplaySummary {
  const nowEpochMs = options.nowEpochMs ?? Date.now();
  const cutoffMs = nowEpochMs - options.windowDays * 86_400_000;
  const allowlist = options.allowlist ?? [];

  const inWindow = sessions.filter((s) => s.lastActiveAtEpochMs >= cutoffMs);
  const flaggedFindings: SecurityFinding[] = [];
  let replayedToolCalls = 0;
  let allowlistedCount = 0;
  let denoisedCount = 0;

  const categoryCounter = new Map<
    string,
    { ruleId: string; category: string; severity: SecuritySeverity; count: number }
  >();

  for (const session of inWindow) {
    const toolCalls = collectSessionToolCalls(session);
    for (const tc of toolCalls) {
      if (tc.timestampEpochMs !== undefined && tc.timestampEpochMs < cutoffMs) {
        continue;
      }
      replayedToolCalls += 1;
      const rawText = `${tc.name} ${tc.summary ?? ""}`.trim();
      const classified = classifyToolInvocationRisk(tc.name, rawText, session.workspacePath);
      if (classified.isBenignBuildNoise) {
        denoisedCount += 1;
        continue;
      }
      if (classified.matches.length === 0) continue;

      const redactedSnippet = redactSensitiveText(rawText).redacted.slice(0, 220);
      const timestampEpochMs = tc.timestampEpochMs ?? session.lastActiveAtEpochMs;

      for (const hit of classified.matches) {
        const isAllowed = isSecurityMatchAllowlisted(allowlist, rawText, hit, session.workspacePath);
        if (isAllowed) {
          allowlistedCount += 1;
        } else {
          const prev = categoryCounter.get(hit.ruleId);
          if (prev) prev.count += 1;
          else {
            categoryCounter.set(hit.ruleId, {
              ruleId: hit.ruleId,
              category: hit.category,
              severity: hit.severity,
              count: 1,
            });
          }
        }
        flaggedFindings.push(
          Object.freeze({
            ruleId: hit.ruleId,
            category: hit.category,
            severity: hit.severity,
            sessionId: session.sessionId,
            provider: session.provider as AgentProviderId,
            timestampEpochMs,
            redactedSnippet,
            allowlisted: isAllowed,
          }),
        );
      }
    }
  }

  const activeFindings = flaggedFindings.filter((f) => !f.allowlisted);
  const countsBySeverity: Record<SecuritySeverity, number> = {
    high: activeFindings.filter((f) => f.severity === "high").length,
    medium: activeFindings.filter((f) => f.severity === "medium").length,
    low: activeFindings.filter((f) => f.severity === "low").length,
  };

  const severityRank: Record<SecuritySeverity, number> = { high: 0, medium: 1, low: 2 };
  const countsByCategory = [...categoryCounter.values()]
    .sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || b.count - a.count)
    .map((c) => Object.freeze(c));

  return Object.freeze({
    generatedAtEpochMs: nowEpochMs,
    windowDays: options.windowDays,
    scannedSessions: inWindow.length,
    replayedToolCalls,
    flaggedFindings: Object.freeze(flaggedFindings),
    allowlistedCount,
    denoisedCount,
    countsBySeverity: Object.freeze(countsBySeverity),
    countsByCategory: Object.freeze(countsByCategory),
  });
}
